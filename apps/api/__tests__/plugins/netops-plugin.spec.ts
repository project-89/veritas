import type { ModuleRef } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import {
  AnalysisModule,
  ClaimVerificationService,
  GlobalEventAggregationService,
  type EvidenceAdapter,
} from '@veritas/analysis';
import { IngestionService, WebSearchService } from '@veritas/ingestion';
import {
  analyzeCountryRoutingHealth,
  CloudflareRadarSignalAdapter,
  InfraPivotEvidenceAdapter,
  IodaSignalAdapter,
  mapCloudflareAnomalies,
  mapCloudflareOutages,
  mapIodaAlerts,
  mapRipeStatCountryAnomaly,
  NETOPS_CAPABILITY_PROVIDER,
  NETOPS_EVIDENCE_ADAPTERS,
  NETOPS_SIGNAL_ADAPTERS,
  NetOpsHttpClient,
  NetOpsTtlCache,
  RipeStatEvidenceAdapter,
  RipeStatSignalAdapter,
  summarizeCrtShRecords,
  summarizeRdapRecord,
  assertSafeHttpsUrl,
  extractNetOpsTargets,
  isPublicIp,
  normalizeAsn,
  normalizeDomain,
} from '@veritas/plugin-netops/backend';
import { SourceRateLimiter } from '@veritas/shared/utils';
import {
  PLUGIN_CAPABILITY_PROVIDERS,
  PLUGIN_EVIDENCE_ADAPTERS,
  validateTelemetryProvenance,
} from '@veritas/shared/types';
import mongoose from 'mongoose';
import { GlobalEventModel } from '../../../../libs/ingestion/src/lib/schemas/global-event.schema';
import {
  CAPABILITY_PROVIDER_TIMEOUT_MS,
  CapabilitiesController,
} from '../../src/app/controllers/capabilities.controller';
import {
  GENERATED_PLUGIN_CAPABILITY_PROVIDERS,
  GENERATED_PLUGIN_EVIDENCE_ADAPTERS,
  GENERATED_PLUGIN_SIGNAL_ADAPTERS,
} from '../../src/app/generated-plugin-backend';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/json', ...headers }),
    body: null,
    text: async () => text,
    json: async () => JSON.parse(text),
  } as unknown as Response;
}

function fastLimiter(): SourceRateLimiter {
  return new SourceRateLimiter({
    ioda: { minIntervalMs: 0, maxConcurrent: 4 },
    'cloudflare-radar': { minIntervalMs: 0, maxConcurrent: 4 },
    ripestat: { minIntervalMs: 0, maxConcurrent: 4 },
    crtsh: { minIntervalMs: 0, maxConcurrent: 4 },
    rdap: { minIntervalMs: 0, maxConcurrent: 4 },
  });
}

describe('VF-07 NetOps Plugin Pack (@veritas/plugin-netops)', () => {
  const originalCfToken = process.env['CLOUDFLARE_RADAR_API_TOKEN'];

  afterEach(() => {
    if (originalCfToken === undefined) {
      delete process.env['CLOUDFLARE_RADAR_API_TOKEN'];
    } else {
      process.env['CLOUDFLARE_RADAR_API_TOKEN'] = originalCfToken;
    }
    jest.restoreAllMocks();
  });

  describe('Input validation & SSRF guards', () => {
    it('validates ASNs, public vs private IPs, domains, and HTTPS URLs', () => {
      expect(normalizeAsn('AS14593')).toBe('14593');
      expect(normalizeAsn(13335)).toBe('13335');
      expect(normalizeAsn('AS0')).toBeNull();
      expect(normalizeAsn('AS4294967296')).toBeNull();

      expect(isPublicIp('1.1.1.1')).toBe(true);
      expect(isPublicIp('2606:4700:4700::1111')).toBe(true);
      expect(isPublicIp('127.0.0.1')).toBe(false);
      expect(isPublicIp('10.0.0.1')).toBe(false);
      expect(isPublicIp('192.168.1.5')).toBe(false);
      expect(isPublicIp('169.254.169.254')).toBe(false);
      expect(isPublicIp('100.64.0.1')).toBe(false);
      expect(isPublicIp('::1')).toBe(false);
      expect(isPublicIp('fe80::1')).toBe(false);
      expect(isPublicIp('fc00::1')).toBe(false);
      expect(isPublicIp('::ffff:127.0.0.1')).toBe(false);

      expect(normalizeDomain('https://Sub.Example.COM/path')).toBe('sub.example.com');
      expect(normalizeDomain('localhost')).toBeNull();
      expect(normalizeDomain('api.internal')).toBeNull();
      expect(normalizeDomain('index.ts')).toBeNull();
      expect(normalizeDomain('1.1.1.1')).toBeNull();

      expect(() => assertSafeHttpsUrl('http://rdap.org/ip/1.1.1.1')).toThrow(/HTTPS/);
      expect(() => assertSafeHttpsUrl('https://127.0.0.1/secret')).toThrow(/IPv4/);
      expect(() => assertSafeHttpsUrl('https://[::1]/secret')).toThrow(/IPv6/);
      expect(() => assertSafeHttpsUrl('https://localhost/secret')).toThrow(/reserved/);
      expect(() => assertSafeHttpsUrl('https://rdap.arin.net:8443/autnum/14593')).toThrow(/port/);
      expect(assertSafeHttpsUrl('https://rdap.arin.net/registry/autnum/14593').hostname).toBe(
        'rdap.arin.net',
      );

      const targets = extractNetOpsTargets(
        'Outage on AS14593 affecting 1.1.1.1, 10.0.0.5, index.js and starlink.com in Iran',
        ['DE'],
      );
      expect(targets.asns).toEqual(['14593']);
      expect(targets.ips).toEqual(['1.1.1.1']);
      expect(targets.domains).toEqual(['starlink.com']);
      expect(targets.countryCodes).toEqual(expect.arrayContaining(['DE', 'IR']));
    });
  });

  describe('NetOpsHttpClient rate limiting, caching, coalescing & redirect safety', () => {
    it('routes fetches through SourceRateLimiter, caches responses, and avoids caching errors', async () => {
      const limiter = fastLimiter();
      const scheduleSpy = jest.spyOn(limiter, 'schedule');
      const notifySpy = jest.spyOn(limiter, 'notifyRateLimited');
      let now = 1_000;
      const cache = new NetOpsTtlCache(16, () => now);
      let callCount = 0;

      const fetchFn = jest.fn(async (url: string | URL | Request) => {
        callCount += 1;
        if (String(url).includes('limited')) {
          return jsonResponse({ error: 'too many' }, 429, { 'retry-after': '5' });
        }
        return jsonResponse({ ok: true, n: callCount });
      }) as unknown as typeof fetch;

      const client = new NetOpsHttpClient({ fetchFn, rateLimiter: limiter, cache, nowFn: () => now });

      const first = await client.getJson<{ ok: boolean; n: number }>({
        platform: 'ioda',
        url: 'https://api.ioda.inetintel.cc.gatech.edu/v2/outages/alerts',
        cacheKey: 'k1',
        cacheTtlMs: 10_000,
      });
      const second = await client.getJson<{ ok: boolean; n: number }>({
        platform: 'ioda',
        url: 'https://api.ioda.inetintel.cc.gatech.edu/v2/outages/alerts',
        cacheKey: 'k1',
        cacheTtlMs: 10_000,
      });
      expect(first).toEqual({ ok: true, n: 1 });
      expect(second).toEqual({ ok: true, n: 1 });
      expect(callCount).toBe(1);
      expect(scheduleSpy).toHaveBeenCalledTimes(1);
      expect(scheduleSpy).toHaveBeenCalledWith('ioda', expect.any(Function));

      // After TTL expiry, fetches fresh.
      now += 11_000;
      const third = await client.getJson<{ ok: boolean; n: number }>({
        platform: 'ioda',
        url: 'https://api.ioda.inetintel.cc.gatech.edu/v2/outages/alerts',
        cacheKey: 'k1',
        cacheTtlMs: 10_000,
      });
      expect(third).toEqual({ ok: true, n: 2 });

      // 429 notifies rate limiter and does not cache the error.
      await expect(
        client.getJson({
          platform: 'crtsh',
          url: 'https://crt.sh/?q=limited',
          cacheKey: 'k-err',
          cacheTtlMs: 10_000,
        }),
      ).rejects.toThrow(/429/);
      expect(notifySpy).toHaveBeenCalledWith('crtsh', 5000);
      expect(cache.get('k-err')).toBeUndefined();
    });

    it('coalesces concurrent identical fetches without one caller abort canceling another', async () => {
      let resolveFetch!: (r: Response) => void;
      const fetchFn = jest.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          }),
      ) as unknown as typeof fetch;
      const client = new NetOpsHttpClient({ fetchFn, rateLimiter: fastLimiter() });

      const ac1 = new AbortController();
      const p1 = client.getJson<{ ok: boolean }>({
        platform: 'ripestat',
        url: 'https://stat.ripe.net/data/network-info/data.json?resource=1.1.1.1',
        cacheKey: 'shared',
        cacheTtlMs: 60_000,
        signal: ac1.signal,
      });
      const p2 = client.getJson<{ ok: boolean }>({
        platform: 'ripestat',
        url: 'https://stat.ripe.net/data/network-info/data.json?resource=1.1.1.1',
        cacheKey: 'shared',
        cacheTtlMs: 60_000,
      });

      ac1.abort();
      await expect(p1).rejects.toMatchObject({ name: 'AbortError' });

      resolveFetch(jsonResponse({ ok: true }));
      await expect(p2).resolves.toEqual({ ok: true });
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });

    it('follows safe HTTPS redirects while stripping Authorization cross-origin and blocking SSRF targets', async () => {
      const seenHeaders: Array<Record<string, string>> = [];
      const fetchFn = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
        seenHeaders.push((init?.headers ?? {}) as Record<string, string>);
        const s = String(url);
        if (s === 'https://rdap.org/autnum/14593') {
          return jsonResponse('', 302, {
            location: 'https://rdap.arin.net/registry/autnum/14593',
          });
        }
        if (s === 'https://rdap.org/ip/1.1.1.1') {
          return jsonResponse('', 302, { location: 'https://169.254.169.254/latest/meta-data/' });
        }
        return jsonResponse({ objectClassName: 'autnum', handle: 'AS14593' });
      }) as unknown as typeof fetch;

      const client = new NetOpsHttpClient({ fetchFn, rateLimiter: fastLimiter() });
      const res = await client.getJson<{ handle: string }>({
        platform: 'rdap',
        url: 'https://rdap.org/autnum/14593',
        headers: { Authorization: 'Bearer super-secret-token-123' },
        maxRedirects: 2,
      });
      expect(res.handle).toBe('AS14593');
      expect(seenHeaders[0]?.['Authorization']).toBe('Bearer super-secret-token-123');
      expect(seenHeaders[1]?.['Authorization']).toBeUndefined();

      await expect(
        client.getJson({
          platform: 'rdap',
          url: 'https://rdap.org/ip/1.1.1.1',
          maxRedirects: 2,
        }),
      ).rejects.toThrow(/IPv4/);
    });

    it('rejects oversized crt.sh responses cleanly', async () => {
      const bigBody = 'x'.repeat(200);
      const fetchFn = jest.fn(async () => jsonResponse(bigBody)) as unknown as typeof fetch;
      const client = new NetOpsHttpClient({ fetchFn, rateLimiter: fastLimiter() });
      await expect(
        client.getJson({
          platform: 'crtsh',
          url: 'https://crt.sh/?q=big.example&output=json',
          maxBytes: 100,
        }),
      ).rejects.toThrow(/byte limit/);
    });
  });

  describe('IODA SignalAdapter', () => {
    const frozenIodaAlerts = [
      {
        datasource: 'merit-nt',
        entity: { code: 'DE', name: 'Germany', type: 'country', attrs: {} },
        time: 1798350300,
        level: 'critical',
        condition: '< 0.25',
        value: 76,
        historyValue: 373,
      },
      {
        datasource: 'merit-nt',
        entity: { code: 'DE', name: 'Germany', type: 'country', attrs: {} },
        time: 1798350960,
        level: 'normal',
        condition: 'normal',
        value: 232,
        historyValue: 373,
      },
      {
        datasource: 'bgp',
        entity: { code: '14593', name: 'AS14593 (SPACEX-STARLINK)', type: 'asn', attrs: {} },
        time: 1798351000,
        level: 'warning',
        condition: '< 0.8',
        value: 60,
        historyValue: 100,
      },
      {
        datasource: 'bgp',
        entity: { code: '999999', name: 'AS999999 (UNKNOWN)', type: 'asn', attrs: {} },
        time: 1798351000,
        level: 'critical',
        condition: '< 0.5',
        value: 1,
        historyValue: 10,
      },
    ];

    it('filters normal recoveries, resolves country/ASN coords, skips unlocated ASNs, and attaches valid provenance', () => {
      const mapped = mapIodaAlerts(frozenIodaAlerts, '2026-12-28T05:40:00.000Z');
      expect(mapped).toHaveLength(2);
      expect(mapped[0]).toMatchObject({
        source: 'IODA (Georgia Tech)',
        metadata: {
          category: 'network',
          countryCode: 'DE',
          iodaLevel: 'critical',
          dropPct: 79.6,
        },
      });
      expect(mapped[1]).toMatchObject({
        metadata: {
          category: 'network',
          countryCode: 'US',
          asn: '14593',
          iodaLevel: 'warning',
          dropPct: 40,
        },
      });
      for (const s of mapped) {
        expect(validateTelemetryProvenance(s.metadata['provenance']).ok).toBe(true);
      }
    });

    it('fetches country and ASN alert feeds through NetOpsHttpClient', async () => {
      const fetchFn = jest.fn(async (url: string | URL | Request) => {
        if (String(url).includes('entityType=country')) {
          return jsonResponse({ data: [frozenIodaAlerts[0], frozenIodaAlerts[1]] });
        }
        return jsonResponse({ data: [frozenIodaAlerts[2], frozenIodaAlerts[3]] });
      }) as unknown as typeof fetch;

      const adapter = new IodaSignalAdapter({
        http: new NetOpsHttpClient({ fetchFn, rateLimiter: fastLimiter() }),
        nowFn: () => Date.parse('2026-12-28T05:40:00.000Z'),
      });
      const signals = await adapter.fetchSignals({
        keywords: [],
        startDate: '2026-12-28T00:00:00.000Z',
        endDate: '2026-12-28T05:40:00.000Z',
      });
      expect(signals).toHaveLength(2);
      expect(fetchFn).toHaveBeenCalledTimes(2);
    });
  });

  describe('Cloudflare Radar SignalAdapter', () => {
    it('degrades cleanly to unavailable with zero fetch calls when token is unset or whitespace', async () => {
      delete process.env['CLOUDFLARE_RADAR_API_TOKEN'];
      const fetchFn = jest.fn() as unknown as typeof fetch;
      const adapter = new CloudflareRadarSignalAdapter({
        http: new NetOpsHttpClient({ fetchFn, rateLimiter: fastLimiter() }),
      });

      expect(adapter.isAvailable()).toBe(false);
      await expect(
        adapter.fetchSignals({
          keywords: [],
          startDate: '2026-12-27T00:00:00Z',
          endDate: '2026-12-28T00:00:00Z',
        }),
      ).resolves.toEqual([]);
      expect(fetchFn).not.toHaveBeenCalled();

      process.env['CLOUDFLARE_RADAR_API_TOKEN'] = '   ';
      expect(adapter.isAvailable()).toBe(false);
    });

    it('maps frozen outage annotations and verified traffic anomalies with valid provenance', async () => {
      const outages = mapCloudflareOutages(
        [
          {
            id: 'ann-1',
            description: 'Nationwide telecom disruption reported.',
            startDate: '2026-12-28T01:00:00Z',
            locationsDetails: [{ code: 'IR', name: 'Iran' }],
            outage: { outageType: 'NATIONWIDE', outageCause: 'GOVERNMENT_DIRECTED' },
          },
        ],
        '2026-12-28T05:40:00.000Z',
      );
      expect(outages).toHaveLength(1);
      expect(outages[0]?.metadata['countryCode']).toBe('IR');
      expect(outages[0]?.magnitude).toBe(0.92);
      expect(validateTelemetryProvenance(outages[0]?.metadata['provenance']).ok).toBe(true);

      const anomalies = mapCloudflareAnomalies(
        [
          {
            uuid: 'anom-1',
            startDate: '2026-12-28T02:00:00Z',
            status: 'VERIFIED',
            type: 'ASN',
            asnDetails: { asn: 14593, name: 'SpaceX Starlink', locations: { alpha2: 'US' } },
          },
        ],
        '2026-12-28T05:40:00.000Z',
      );
      expect(anomalies).toHaveLength(1);
      expect(anomalies[0]?.metadata['asn']).toBe('14593');
      expect(validateTelemetryProvenance(anomalies[0]?.metadata['provenance']).ok).toBe(true);
    });

    it('sends bearer auth when token is set and redacts token on errors', async () => {
      process.env['CLOUDFLARE_RADAR_API_TOKEN'] = 'cf-secret-token-xyz123';
      const fetchFn = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
        expect((init?.headers as Record<string, string>)['Authorization']).toBe(
          'Bearer cf-secret-token-xyz123',
        );
        if (String(url).includes('annotations/outages')) {
          return jsonResponse({
            success: true,
            result: {
              annotations: [
                {
                  id: 'ann-2',
                  startDate: '2026-12-28T03:00:00Z',
                  locations: ['SD'],
                  outage: { outageType: 'REGIONAL' },
                },
              ],
            },
          });
        }
        throw new Error('upstream echoed cf-secret-token-xyz123');
      }) as unknown as typeof fetch;

      const warnSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const adapter = new CloudflareRadarSignalAdapter({
        http: new NetOpsHttpClient({ fetchFn, rateLimiter: fastLimiter() }),
      });
      expect(adapter.isAvailable()).toBe(true);
      const signals = await adapter.fetchSignals({
        keywords: [],
        startDate: '2026-12-27T00:00:00Z',
        endDate: '2026-12-28T00:00:00Z',
      });
      expect(signals).toHaveLength(1);
      expect(JSON.stringify(signals)).not.toContain('cf-secret-token-xyz123');
      warnSpy.mockRestore();
    });
  });

  describe('RIPEstat SignalAdapter & EvidenceAdapter', () => {
    const makeStats = (latestPrefixes: number, latestAsns: number, count = 12) => {
      const stats = [];
      for (let i = 0; i < count; i++) {
        const isLast = i === count - 1;
        stats.push({
          timeline: [{ starttime: `2026-12-27T${String(i).padStart(2, '0')}:00:00` }],
          v4_prefixes_ris: isLast ? latestPrefixes : 8000,
          asns_ris: isLast ? latestAsns : 500,
        });
      }
      return stats;
    };

    it('detects BGP prefix drops and maps anomalies vs stable baselines', () => {
      const dropHealth = analyzeCountryRoutingHealth('IR', makeStats(6000, 420));
      expect(dropHealth?.isAnomaly).toBe(true);
      expect(dropHealth?.prefixDropPct).toBe(25);
      const signal = mapRipeStatCountryAnomaly(dropHealth!, '2026-12-28T05:40:00.000Z');
      expect(signal?.metadata['category']).toBe('network');
      expect(signal?.metadata['ripestatV4Prefixes']).toBe(6000);
      expect(validateTelemetryProvenance(signal?.metadata['provenance']).ok).toBe(true);

      const stableHealth = analyzeCountryRoutingHealth('IR', makeStats(7990, 500));
      expect(stableHealth?.isAnomaly).toBe(false);
      expect(mapRipeStatCountryAnomaly(stableHealth!)).toBeNull();
    });

    it('returns grounded EvidenceSource records for ASN, IP, and country outage claims', async () => {
      const fetchFn = jest.fn(async (url: string | URL | Request) => {
        const s = String(url);
        if (s.includes('as-overview')) {
          return jsonResponse({
            data: {
              resource: '14593',
              holder: 'SPACEX-STARLINK',
              announced: true,
              block: { resource: '13312-15359', desc: 'Assigned by ARIN' },
            },
          });
        }
        if (s.includes('announced-prefixes')) {
          return jsonResponse({ data: { prefixes: [{ prefix: '138.84.40.0/24' }] } });
        }
        if (s.includes('network-info')) {
          return jsonResponse({ data: { asns: ['13335'], prefix: '1.1.1.0/24' } });
        }
        if (s.includes('country-routing-stats')) {
          const resource = new URL(s).searchParams.get('resource');
          return jsonResponse({
            data: {
              stats: resource === 'IR' ? makeStats(5000, 350) : makeStats(8000, 500),
            },
          });
        }
        return jsonResponse({}, 404);
      }) as unknown as typeof fetch;

      const http = new NetOpsHttpClient({ fetchFn, rateLimiter: fastLimiter() });
      const evAdapter = new RipeStatEvidenceAdapter({ http });
      const sigAdapter = new RipeStatSignalAdapter({
        http,
        watchlist: () => ['IR', 'DE'],
      });

      const sigs = await sigAdapter.fetchSignals({
        keywords: [],
        startDate: '2026-12-21T00:00:00Z',
        endDate: '2026-12-28T00:00:00Z',
      });
      expect(sigs).toHaveLength(1);
      expect(sigs[0]?.metadata['countryCode']).toBe('IR');

      expect(evAdapter.canVerify('AS14593 routed prefix 1.1.1.1', [])).toBe(true);
      expect(evAdapter.canVerify('Election held in Germany', [])).toBe(false);
      expect(evAdapter.canVerify('Major internet outage in Iran', [])).toBe(true);

      const ev = await evAdapter.fetchEvidence({
        claim: 'Internet outage reported in Iran affecting AS14593 and 1.1.1.1',
        entities: ['DE'],
      });
      expect(ev.length).toBeGreaterThanOrEqual(3);
      expect(ev.every((e) => e.sourceType === 'network')).toBe(true);
      expect(ev.find((e) => e.source === 'RIPEstat Country Routing: IR')?.stance).toBe('supports');
      expect(ev.find((e) => e.source === 'RIPEstat Country Routing: DE')?.stance).toBe(
        'contradicts',
      );
    });
  });

  describe('InfraPivotEvidenceAdapter (RIPEstat + crt.sh + RDAP)', () => {
    it('summarizes crt.sh CT records and RDAP responses accurately', () => {
      const crt = summarizeCrtShRecords('example.com', [
        {
          issuer_name: "C=US, O=Let's Encrypt, CN=R10",
          common_name: '*.example.com',
          name_value: 'api.example.com\nwww.example.com',
          not_before: '2026-01-01T00:00:00',
          not_after: '2026-04-01T00:00:00',
        },
      ]);
      expect(crt.certificateCount).toBe(1);
      expect(crt.subdomains).toEqual(['api.example.com', 'example.com', 'www.example.com']);
      expect(crt.issuers).toEqual(["C=US, O=Let's Encrypt, CN=R10"]);

      const rdap = summarizeRdapRecord({
        objectClassName: 'domain',
        handle: '2336799_DOMAIN_COM-VRSN',
        ldhName: 'EXAMPLE.COM',
        status: ['client delete prohibited'],
        events: [
          { eventAction: 'registration', eventDate: '1995-08-14T04:00:00Z' },
          { eventAction: 'expiration', eventDate: '2027-08-13T04:00:00Z' },
        ],
        entities: [
          {
            roles: ['registrar'],
            vcardArray: ['vcard', [['fn', {}, 'text', 'RESERVED-IANA']]],
          },
        ],
        links: [{ rel: 'self', href: 'https://rdap.verisign.com/com/v1/domain/example.com' }],
      });
      expect(rdap.registrarOrOrg).toBe('RESERVED-IANA');
      expect(rdap.registeredAt).toBe('1995-08-14T04:00:00.000Z');
      expect(rdap.selfUrl).toBe('https://rdap.verisign.com/com/v1/domain/example.com');
    });

    it('gracefully degrades when crt.sh returns HTML 502 while preserving RDAP and RIPEstat pivots', async () => {
      const fetchFn = jest.fn(async (url: string | URL | Request) => {
        const s = String(url);
        if (s.includes('crt.sh')) {
          return jsonResponse('<html>502 Bad Gateway</html>', 502, {
            'content-type': 'text/html',
          });
        }
        if (s.includes('rdap.org/domain/')) {
          return jsonResponse({
            objectClassName: 'domain',
            ldhName: 'EXAMPLE.COM',
            entities: [{ roles: ['registrar'], vcardArray: ['vcard', [['fn', {}, 'text', 'IANA']]] }],
          });
        }
        if (s.includes('rdap.org/ip/')) {
          return jsonResponse({
            objectClassName: 'ip network',
            name: 'APNIC-LABS',
            country: 'AU',
            startAddress: '1.1.1.0',
            endAddress: '1.1.1.255',
          });
        }
        if (s.includes('network-info')) {
          return jsonResponse({ data: { asns: ['13335'], prefix: '1.1.1.0/24' } });
        }
        return jsonResponse({}, 404);
      }) as unknown as typeof fetch;

      const adapter = new InfraPivotEvidenceAdapter({
        http: new NetOpsHttpClient({ fetchFn, rateLimiter: fastLimiter() }),
      });

      const evidence = await adapter.fetchEvidence({
        claim: 'Investigate example.com and 1.1.1.1',
        entities: ['10.0.0.1'],
      });
      expect(evidence).toHaveLength(2);
      const domEv = evidence.find((e) => e.source === 'Infra Pivot (Domain): example.com');
      expect(domEv).toBeDefined();
      expect(domEv?.data['crtsh']).toBeNull();
      expect((domEv?.data['provenance'] as { degradedMode: boolean }).degradedMode).toBe(true);
      const ipEv = evidence.find((e) => e.source === 'Infra Pivot (IP): 1.1.1.1');
      expect(ipEv?.excerpt).toContain('1.1.1.0/24');
      expect(ipEv?.excerpt).toContain('APNIC-LABS');
    });
  });

  describe('NestJS DI, CapabilitiesController, Mongoose schema & ClaimVerificationService', () => {
    it('wires generated NetOps exports through AnalysisModule.forRoot(), surfaces dynamic capabilities, and validates GlobalEvent schema', async () => {
      delete process.env['CLOUDFLARE_RADAR_API_TOKEN'];

      const throwingAdapter: EvidenceAdapter = {
        name: 'Broken Plugin Adapter',
        sourceType: 'network',
        claimDomains: ['test'],
        canVerify: () => {
          throw new Error('boom');
        },
        fetchEvidence: async () => [],
      };

      const moduleRef = await Test.createTestingModule({
        imports: [
          AnalysisModule.forRoot({
            pluginSignalAdapters: GENERATED_PLUGIN_SIGNAL_ADAPTERS,
            pluginEvidenceAdapters: [...GENERATED_PLUGIN_EVIDENCE_ADAPTERS, throwingAdapter],
          }),
        ],
        controllers: [CapabilitiesController],
        providers: [
          {
            provide: IngestionService,
            useValue: { getConnectorCapability: () => [] },
          },
          {
            provide: WebSearchService,
            useValue: { providers: [] },
          },
          {
            provide: ConfigService,
            useValue: { get: () => undefined },
          },
          {
            provide: PLUGIN_CAPABILITY_PROVIDERS,
            useValue: GENERATED_PLUGIN_CAPABILITY_PROVIDERS,
          },
          {
            provide: CAPABILITY_PROVIDER_TIMEOUT_MS,
            useValue: 500,
          },
        ],
      }).compile();

      try {
        expect(GENERATED_PLUGIN_SIGNAL_ADAPTERS).toHaveLength(NETOPS_SIGNAL_ADAPTERS.length);
        expect(GENERATED_PLUGIN_EVIDENCE_ADAPTERS).toHaveLength(NETOPS_EVIDENCE_ADAPTERS.length);
        expect(GENERATED_PLUGIN_CAPABILITY_PROVIDERS[0]?.pluginId).toBe(
          NETOPS_CAPABILITY_PROVIDER.pluginId,
        );

        const boundEv = moduleRef.get<EvidenceAdapter[]>(PLUGIN_EVIDENCE_ADAPTERS);
        expect(boundEv.length).toBe(NETOPS_EVIDENCE_ADAPTERS.length + 1);

        const ctrl = moduleRef.get(CapabilitiesController);
        const caps = await ctrl.getCapabilities();
        expect(caps.plugins['netops-ioda']).toMatchObject({ available: true, status: 'live' });
        expect(caps.plugins['netops-ripestat']).toMatchObject({ available: true, status: 'live' });
        expect(caps.plugins['netops-infra-pivot']).toMatchObject({
          available: true,
          status: 'live',
        });
        expect(caps.plugins['netops-cloudflare-radar']).toMatchObject({
          available: false,
          status: 'unavailable',
          missingEnv: ['CLOUDFLARE_RADAR_API_TOKEN'],
        });
        expect(caps.signals.filter((s) => 'pluginId' in s && s.pluginId === 'veritas.plugin.netops')).toHaveLength(3);

        // Toggle token on and verify dynamic capability flip.
        process.env['CLOUDFLARE_RADAR_API_TOKEN'] = 'live-test-token-12345';
        const capsLive = await ctrl.getCapabilities();
        expect(capsLive.plugins['netops-cloudflare-radar']).toMatchObject({
          available: true,
          status: 'live',
        });

        // Verify normalized IODA signal satisfies real Mongoose GlobalEventModel validation.
        const agg = new GlobalEventAggregationService(
          { get: jest.fn() } as unknown as ModuleRef,
          undefined,
          undefined,
          [],
          undefined,
          GENERATED_PLUGIN_SIGNAL_ADAPTERS,
        );
        const mapped = mapIodaAlerts([
          {
            datasource: 'bgp',
            entity: { code: 'DE', name: 'Germany', type: 'country' },
            time: 1798350300,
            level: 'critical',
            condition: '< 0.25',
            value: 50,
            historyValue: 200,
          },
        ])[0]!;
        const normalized = (
          agg as unknown as {
            normalizePluginSignal: (p: { name: string }, s: unknown) => Record<string, unknown>;
          }
        ).normalizePluginSignal({ name: 'IODA Outages' }, mapped);
        const testModel =
          (mongoose.models['NetOpsSchemaTest'] as mongoose.Model<Record<string, unknown>>) ??
          mongoose.model('NetOpsSchemaTest', GlobalEventModel as unknown as mongoose.Schema);
        const doc = new testModel({
          ...normalized,
          eventId: normalized['id'],
          expiresAt: new Date(Date.now() + 86_400_000),
          timestamp: new Date(String(normalized['timestamp'])),
        });
        expect(doc.validateSync()).toBeUndefined();

        // ClaimVerificationService isolates throwing plugin adapter without crashing.
        const verifier = new ClaimVerificationService(
          { get: () => undefined } as unknown as ConfigService,
          undefined,
          undefined,
          [throwingAdapter],
        );
        jest.spyOn(verifier, 'searchWikipedia').mockResolvedValue([]);
        jest.spyOn(verifier, 'searchGdelt').mockResolvedValue([]);
        const res = await verifier.verifySingleClaim({
          claim: 'Test claim with broken adapter',
          type: 'factual',
          verifiability: 'verifiable',
          sources: [],
          firstSeen: '2026-12-28T00:00:00.000Z',
          frequency: 1,
        });
        expect(res.status).toBe('unverified');
      } finally {
        await moduleRef.close();
      }
    });
  });
});
