import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { ModuleRef } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import {
  AnalysisModule,
  ClaimVerificationService,
  GlobalEventAggregationService,
  type EvidenceAdapter,
} from '@veritas/analysis';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  DEFAULT_MAX_RECENT_HYDRATED_BYTES,
  EventMetadataTooDeepError,
  EventPayloadTooLargeError,
  FoldJournalController,
  FoldJournalRepository,
  GlobalEventClosureModel,
  GlobalEventFoldOutboxModel,
  GlobalEventModel,
  GlobalEventRepository,
  IngestionService,
  InvestigationConcurrentModificationError,
  InvestigationController,
  InvestigationModel,
  InvestigationNotFoundError,
  InvestigationPayloadTooLargeError,
  InvestigationRepository,
  MAX_EVENT_ID_BYTES,
  MAX_EVENT_LOCATION_COUNTRY_BYTES,
  MAX_EVENT_LOCATION_LABEL_BYTES,
  MAX_EVENT_LOCATION_REGION_BYTES,
  MAX_EVENT_SOURCE_BYTES,
  MAX_EVENT_TITLE_BYTES,
  MAX_PERSISTED_EVENT_BSON_BYTES,
  MAX_PERSISTED_INVESTIGATION_BYTES,
  MAX_SIDECAR_EVENT_BYTES,
  MAX_SIDECAR_METADATA_BYTES,
  MAX_SIDECAR_SEED_ENTITIES,
  measurePersistedBsonBytes,
  SIDECAR_NODES_CONFIG,
  sidecarEventItemSchema,
  sidecarEvidenceSeedItemSchema,
  SidecarIngestService,
  WebSearchService,
} from '@veritas/ingestion';
import {
  ISO_COUNTRY_CENTROIDS,
  analyzeCountryRoutingHealth,
  assertSafeHttpsUrl,
  buildNetOpsCapabilities,
  CloudflareRadarSignalAdapter,
  createPinnedDispatcher,
  extractMentionedCountryCodes,
  extractNetOpsTargets,
  extractRegistrableDomain,
  infraPivotEvidenceAdapter,
  InfraPivotEvidenceAdapter,
  IodaSignalAdapter,
  ipInCidr,
  ipInRange,
  isPublicIp,
  isRipeStatOk,
  mapCloudflareAnomalies,
  mapCloudflareOutages,
  mapIodaAlerts,
  mapRipeStatCountryAnomaly,
  NETOPS_CAPABILITY_PROVIDER,
  NETOPS_EVIDENCE_ADAPTERS,
  NETOPS_SIGNAL_ADAPTERS,
  NetOpsHttpClient,
  NetOpsTtlCache,
  netopsPluginManifest,
  normalizeAsn,
  normalizeDomain,
  resolveCountryCentroid,
  ripeStatEvidenceAdapter,
  RipeStatEvidenceAdapter,
  RipeStatSignalAdapter,
  selectActiveIodaAlerts,
  summarizeCrtShRecords,
  summarizeRdapRecord,
} from '@veritas/plugin-netops/backend';
import {
  isOngoingEventActive,
  MAX_CANONICAL_METADATA_DEPTH,
  normalizeEventLifecycleMetadata,
  PLUGIN_CAPABILITY_PROVIDERS,
  PLUGIN_EVIDENCE_ADAPTERS,
  readEventLifecycleState,
  resolveOngoingEventUntilMs,
  selectBoundedEventsWithOngoingReserve,
  shouldAcceptEventRevision,
  shouldPreferCrossIdDuplicateEvent,
  validateTelemetryProvenance,
} from '@veritas/shared/types';
import { RateLimitCooldownError, resolveCountryIso2, SourceRateLimiter } from '@veritas/shared/utils';
import mongoose from 'mongoose';
import {
  CAPABILITY_PROVIDER_TIMEOUT_MS,
  CapabilitiesController,
} from '../../src/app/controllers/capabilities.controller';
import { EventsController } from '../../src/app/controllers/events.controller';
import { SidecarIngestController } from '../../src/app/controllers/sidecar-ingest.controller';
import { SidecarNodeAuthGuard } from '../../src/app/guards/sidecar-node-auth.guard';
import { GlobalExceptionFilter } from '../../src/filters/global-exception.filter';
import {
  GENERATED_PLUGIN_CAPABILITY_PROVIDERS,
  GENERATED_PLUGIN_EVIDENCE_ADAPTERS,
  GENERATED_PLUGIN_SIGNAL_ADAPTERS,
} from '../../src/app/generated-plugin-backend';

const FIXED_NOW_MS = Date.parse('2026-12-28T05:40:00.000Z');
const fixedNowFn = () => FIXED_NOW_MS;

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const cancelSpy = jest.fn().mockResolvedValue(undefined);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/json', ...headers }),
    body: {
      cancel: cancelSpy,
    } as unknown as ReadableStream<Uint8Array>,
    text: async () => text,
    json: async () => JSON.parse(text),
  } as unknown as Response;
}

function streamResponse(
  chunks: string[],
  options: { status?: number; headers?: Record<string, string>; onChunk?: () => Promise<void> } = {},
): { response: Response; cancelSpy: jest.Mock } {
  const cancelSpy = jest.fn().mockResolvedValue(undefined);
  const encoder = new TextEncoder();
  let idx = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (idx === 0 && options.onChunk) await options.onChunk();
      if (idx >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(chunks[idx++]));
    },
    cancel(reason) {
      cancelSpy(reason);
    },
  });
  const status = options.status ?? 200;
  return {
    cancelSpy,
    response: {
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers({ 'content-type': 'application/json', ...(options.headers ?? {}) }),
      body: stream,
      text: async () => chunks.join(''),
      json: async () => JSON.parse(chunks.join('')),
    } as unknown as Response,
  };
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
  const originalGeminiKey = process.env['GEMINI_API_KEY'];
  let unexpectedFetchSpy: jest.SpyInstance;

  beforeEach(() => {
    delete process.env['GEMINI_API_KEY'];
    unexpectedFetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      throw new Error(`Unexpected unmocked global fetch: ${String(url)}`);
    });
  });

  afterEach(() => {
    if (originalCfToken === undefined) {
      delete process.env['CLOUDFLARE_RADAR_API_TOKEN'];
    } else {
      process.env['CLOUDFLARE_RADAR_API_TOKEN'] = originalCfToken;
    }
    if (originalGeminiKey === undefined) {
      delete process.env['GEMINI_API_KEY'];
    } else {
      process.env['GEMINI_API_KEY'] = originalGeminiKey;
    }
    try {
      expect(unexpectedFetchSpy).not.toHaveBeenCalled();
    } finally {
      jest.restoreAllMocks();
    }
  });

  describe('Input validation & SSRF guards', () => {
    it('validates ASNs, public vs private/special IPv4 & IPv6, domains, registrable domains, and HTTPS URLs', () => {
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
      // Claude R1 P2-1: IPv4-compatible, NAT64, 6to4, site-local, Teredo
      expect(isPublicIp('::7f00:1')).toBe(false);
      expect(isPublicIp('64:ff9b::a9fe:a9fe')).toBe(false);
      expect(isPublicIp('2002:7f00:1::')).toBe(false);
      expect(isPublicIp('fec0::1')).toBe(false);
      expect(isPublicIp('2001:0000::1')).toBe(false);
      expect(isPublicIp('3fff::1')).toBe(false);
      expect(isPublicIp('192.88.99.1')).toBe(false);

      expect(normalizeDomain('https://Sub.Example.COM/path')).toBe('sub.example.com');
      expect(normalizeDomain('https://crt.sh/', { fromUrl: true })).toBe('crt.sh');
      expect(normalizeDomain('https://docs.example.md/', { fromUrl: true })).toBe('docs.example.md');
      expect(normalizeDomain('xn--e1afmkfd.xn--p1ai')).toBe('xn--e1afmkfd.xn--p1ai');
      expect(normalizeDomain('localhost')).toBeNull();
      expect(normalizeDomain('api.internal')).toBeNull();
      expect(normalizeDomain('printer.lan')).toBeNull();
      expect(normalizeDomain('kubernetes.default.svc')).toBeNull();
      expect(normalizeDomain('127.0.0.1.nip.io')).toBeNull();
      expect(normalizeDomain('index.ts')).toBeNull();
      expect(normalizeDomain('index.html')).toBeNull();
      expect(normalizeDomain('setup.exe')).toBeNull();
      expect(normalizeDomain('down.the')).toBeNull();
      expect(normalizeDomain('main.go')).toBeNull();
      expect(normalizeDomain('app.rs')).toBeNull();
      expect(normalizeDomain('1.1.1.1')).toBeNull();

      expect(extractRegistrableDomain('www.example.com')).toBe('example.com');
      expect(extractRegistrableDomain('a.b.example.co.uk')).toBe('example.co.uk');
      expect(extractRegistrableDomain('www.example.co.id')).toBe('example.co.id');
      expect(extractRegistrableDomain('shop.example.com.ve')).toBe('example.com.ve');
      expect(extractRegistrableDomain('ioda.inetintel.cc.gatech.edu')).toBe('gatech.edu');

      // Country disambiguation & ISO territory coverage (R3)
      expect(extractMentionedCountryCodes('Nationwide internet blackout in South Sudan')).toEqual(['SS']);
      expect(extractMentionedCountryCodes('Outage reported in DR Congo')).toEqual(['CD']);
      expect(extractMentionedCountryCodes('Fiber cut in Papua New Guinea')).toEqual(['PG']);
      expect(extractMentionedCountryCodes('Shutdown in Equatorial Guinea')).toEqual(['GQ']);
      expect(extractMentionedCountryCodes('Outage in New Jersey, New Mexico, Northern Ireland, and Atlanta, Georgia')).toEqual([]);
      expect(extractMentionedCountryCodes('Outage in Republic of Georgia')).toEqual(['GE']);
      expect(extractMentionedCountryCodes("Iran's nationwide internet shutdown continues")).toEqual(['IR']);
      expect(extractMentionedCountryCodes('Iran\u2019s nationwide internet shutdown continues')).toEqual(['IR']);
      expect(extractMentionedCountryCodes('Internet blackout in T\u00fcrkiye')).toEqual(['TR']);
      expect(extractMentionedCountryCodes("C\u00f4te d'Ivoire's outage")).toEqual(['CI']);
      expect(extractMentionedCountryCodes('Outage reported in Tbilisi, Georgia')).toEqual(['GE']);
      expect(extractMentionedCountryCodes('Power outage in Jersey City')).toEqual([]);
      expect(extractMentionedCountryCodes("Belarus' nationwide internet shutdown is ongoing")).toEqual(['BY']);
      expect(extractMentionedCountryCodes('Honduras\u2019 internet outage continues')).toEqual(['HN']);
      expect(extractMentionedCountryCodes('An Iran-wide internet shutdown is ongoing')).toEqual(['IR']);
      expect(extractMentionedCountryCodes("'Iran is under internet blackout'")).toEqual(['IR']);
      expect(extractMentionedCountryCodes('Outage reported in UAE')).toEqual(['AE']);
      expect(extractMentionedCountryCodes('Iran-Iraq internet outage')).toEqual(
        expect.arrayContaining(['IR', 'IQ']),
      );
      expect(extractMentionedCountryCodes('Iran-Iraq internet outage')).toHaveLength(2);
      expect(extractMentionedCountryCodes('U.S. Virgin Islands internet outage')).toEqual(['VI']);
      expect(extractMentionedCountryCodes('Guinea-Bissau internet outage')).toEqual(['GW']);
      expect(extractMentionedCountryCodes('Timor-Leste internet outage')).toEqual(['TL']);
      // Repeated adjacent multi-word countries & sentinel-masked ambiguous phrases.
      expect(extractMentionedCountryCodes('South Sudan, South Sudan')).toEqual(['SS']);
      expect(extractMentionedCountryCodes('South Sudan. South Sudan officials confirm outage')).toEqual(['SS']);
      expect(extractMentionedCountryCodes('Guinea-Bissau/Guinea-Bissau')).toEqual(['GW']);
      expect(extractMentionedCountryCodes('Guinea-Bissau (Guinea-Bissau)')).toEqual(['GW']);
      expect(extractMentionedCountryCodes('Papua New Guinea (Papua New Guinea)')).toEqual(['PG']);
      expect(extractMentionedCountryCodes('New Jersey. New Jersey internet outage')).toEqual([]);
      expect(extractMentionedCountryCodes('United New Jersey States internet outage')).toEqual([]);
      expect(extractMentionedCountryCodes('\u2057'.repeat(17_000) + ' Iran')).toEqual([]);
      expect(resolveCountryCentroid('T\u00fcrkiye')?.code).toBe('TR');
      expect(resolveCountryCentroid('UAE')?.code).toBe('AE');
      for (const cc of ['AQ', 'BV', 'GS', 'HM', 'SJ', 'TF', 'UM']) {
        expect(resolveCountryCentroid(cc)).not.toBeNull();
      }

      // Linear-time host candidate, quote, NFKD expansion, backtick, colon, and oversized entity extraction.
      const advStart = Date.now();
      const advTargets = extractNetOpsTargets(`${'a.'.repeat(16_000)}com`, []);
      expect(extractNetOpsTargets('x'.repeat(50_000), []).domains).toEqual([]);
      expect(extractNetOpsTargets(`a${'.'.repeat(65_000)}a`, []).domains).toEqual([]);
      expect(extractNetOpsTargets(`a${'.'.repeat(40_000)}com`, []).domains).toEqual([]);
      expect(extractNetOpsTargets(`http://a${'.'.repeat(65_000)}a`, []).domains).toEqual([]);
      expect(extractNetOpsTargets('check', [`x/a${'.'.repeat(150_000)}a`]).domains).toEqual([]);
      expect(extractNetOpsTargets(`a${"'".repeat(65_000)}b`, []).countryCodes).toEqual([]);
      expect(extractMentionedCountryCodes(`a${'\u2057'.repeat(65_000)}b`)).toEqual([]);
      expect(extractMentionedCountryCodes(`a${'`'.repeat(65_000)}b`)).toEqual([]);
      expect(extractNetOpsTargets(`a${':'.repeat(65_000)}b`, []).ips).toEqual([]);
      expect(
        extractNetOpsTargets(
          'check',
          Array.from({ length: 100 }, () => `https://example.com/${')'.repeat(2_000)}`),
        ).domains,
      ).toEqual(['example.com']);
      expect(extractNetOpsTargets('('.repeat(65_000), []).domains).toEqual([]);
      expect(
        extractNetOpsTargets(
          'a'.repeat(65_536),
          Array.from({ length: 100 }, () => 'a'.repeat(512)),
        ).domains,
      ).toEqual([]);
      expect(Date.now() - advStart).toBeLessThan(2000);
      expect(advTargets.domains).toEqual([]);
      expect(extractNetOpsTargets('Report from bbc.co.uk about outages', []).countryCodes).toEqual([]);

      // Entity truncation & cap guards must never manufacture partial targets or exceed bounds.
      expect(extractNetOpsTargets('check', [`${'x'.repeat(500)}/example.com.au`]).domains).toEqual([]);
      expect(extractNetOpsTargets('check', [`${'x'.repeat(504)}/AS12345678`]).asns).toEqual([]);
      expect(extractNetOpsTargets('check', [`https://example.com/${'a'.repeat(2100)}`]).domains).toEqual([]);
      expect(extractNetOpsTargets(`${' '.repeat(65_526)}example.com.au`, []).domains).toEqual([]);
      expect(extractNetOpsTargets(`${'a '.repeat(33_000)}example.com`, []).domains).toEqual([]);
      expect(extractNetOpsTargets('check', [...Array(100).fill('noise'), 'example.com']).domains).toEqual([]);
      expect(extractNetOpsTargets('check', [...Array(99).fill('noise'), 'example.com']).domains).toEqual(['example.com']);
      expect(extractNetOpsTargets('check', [`${'x'.repeat(513)} Iran`]).countryCodes).toEqual([]);

      // Free-text IPv6 extraction (bare, bracketed+port, URL, trailing dot) and masking of non-public IPv6 / timestamps.
      expect(extractNetOpsTargets('An outage affected 2606:4700:4700::1111', []).ips).toEqual([
        '2606:4700:4700::1111',
      ]);
      expect(extractNetOpsTargets('Check [2606:4700:4700::1111]:443 now', []).ips).toEqual([
        '2606:4700:4700::1111',
      ]);
      expect(extractNetOpsTargets('Status at https://[2606:4700:4700::1111]/status', []).ips).toEqual([
        '2606:4700:4700::1111',
      ]);
      expect(extractNetOpsTargets('Reached 2606:4700:4700::1111.', []).ips).toEqual([
        '2606:4700:4700::1111',
      ]);
      expect(extractNetOpsTargets('Ignore ::ffff:1.1.1.1 and 2001:db8::1.1.1.1 at 12:34:56', []).ips).toEqual([]);
      // IPv6 labels, unbalanced brackets, zone IDs, and RFC 5952 canonicalization.
      expect(extractNetOpsTargets('IPv6:2606:4700:4700::1111', []).ips).toEqual([
        '2606:4700:4700::1111',
      ]);
      expect(extractNetOpsTargets('node:2606:4700:4700::1111', []).ips).toEqual([
        '2606:4700:4700::1111',
      ]);
      expect(extractNetOpsTargets('IPv6:[::ffff:1.1.1.1]', []).ips).toEqual([]);
      expect(extractNetOpsTargets('[2606:4700:4700::1111, 2001:4860:4860::8888]', []).ips).toEqual([
        '2606:4700:4700::1111',
        '2001:4860:4860::8888',
      ]);
      expect(extractNetOpsTargets('[see 2606:4700:4700::1111]', []).ips).toEqual([
        '2606:4700:4700::1111',
      ]);
      expect(extractNetOpsTargets('[see ::ffff:8.8.8.8]', []).ips).toEqual([]);
      expect(extractNetOpsTargets('::ffff:8.8.8.8%eth0', []).ips).toEqual([]);
      expect(
        extractNetOpsTargets(
          '2606:4700:4700:0000:0000:0000:0000:1111 and 2606:4700:4700::1111',
          [],
        ).ips,
      ).toEqual(['2606:4700:4700::1111']);

      // URL path/query/fragment ASN & IP extraction (plus masking of non-public IPv6 inside URLs).
      const cfUrlTargets = extractNetOpsTargets('https://radar.cloudflare.com/routing/as13335', []);
      expect(cfUrlTargets.asns).toEqual(['13335']);
      expect(cfUrlTargets.domains).toEqual(['radar.cloudflare.com']);
      const shodanTargets = extractNetOpsTargets('https://www.shodan.io/host/8.8.8.8', []);
      expect(shodanTargets.ips).toEqual(['8.8.8.8']);
      expect(shodanTargets.domains).toEqual(['www.shodan.io']);
      const rdapV4Targets = extractNetOpsTargets('https://rdap.org/ip/8.8.8.8', []);
      expect(rdapV4Targets.ips).toEqual(['8.8.8.8']);
      expect(rdapV4Targets.domains).toEqual(['rdap.org']);
      expect(extractNetOpsTargets('https://rdap.org/ip/2606:4700:4700::1111', []).ips).toEqual([
        '2606:4700:4700::1111',
      ]);
      const heTargets = extractNetOpsTargets('https://bgp.he.net/AS13335', []);
      expect(heTargets.asns).toEqual(['13335']);
      expect(heTargets.domains).toEqual(['bgp.he.net']);
      expect(extractNetOpsTargets('https://example.com/host/::ffff:8.8.8.8', []).ips).toEqual([]);

      // URLs followed or wrapped by common prose/markdown punctuation retain their domains.
      for (const punctuated of [
        'https://example.com;',
        'https://example.com!',
        '\u201chttps://example.com\u201d',
        '`https://example.com`',
        '**https://example.com**',
      ]) {
        expect(extractNetOpsTargets(punctuated, []).domains).toEqual(['example.com']);
      }
      expect(extractNetOpsTargets('https://a.com,https://b.com', []).domains).toEqual([
        'a.com',
        'b.com',
      ]);
      for (const extraPunct of [
        'https://example.com\u2014which',
        'https://example.com\u2026',
        '_https://example.com_',
        '~~https://example.com~~',
        '|https://example.com|',
      ]) {
        expect(extractNetOpsTargets(extraPunct, []).domains).toEqual(['example.com']);
      }
      expect(extractNetOpsTargets('https://a.com;https://b.com', []).domains).toEqual([
        'a.com',
        'b.com',
      ]);

      // Host-only bracketed IPv6 URLs, trailing dot, and terminal :: compression.
      expect(extractNetOpsTargets('https://[2606:4700:4700::1111]', []).ips).toEqual([
        '2606:4700:4700::1111',
      ]);
      expect(extractNetOpsTargets('https://[2606:4700:4700::1111].', []).ips).toEqual([
        '2606:4700:4700::1111',
      ]);
      const termTargets = extractNetOpsTargets('https://example.org/ip/2606:4700::', []);
      expect(termTargets.domains).toEqual(['example.org']);
      expect(termTargets.ips).toEqual(['2606:4700::']);

      // Symmetric markdown/prose IPv6 wrappers, hyphen ranges, chained = labels, and encoded brackets.
      for (const wrappedV6 of [
        '**2606:4700:4700::1111**',
        '*2606:4700:4700::1111*',
        '_2606:4700:4700::1111_',
        '{2606:4700:4700::1111}',
        '|2606:4700:4700::1111|',
        '#2606:4700:4700::1111',
        '2606:4700:4700::1111\u2014down',
        '2606:4700:4700::1111\u2026',
        'host=2606:4700:4700::1111',
      ]) {
        expect(extractNetOpsTargets(wrappedV6, []).ips).toEqual(['2606:4700:4700::1111']);
      }
      expect(
        extractNetOpsTargets('2606:4700:4700::1111-2606:4700:4700::1112', []).ips,
      ).toEqual(['2606:4700:4700::1111', '2606:4700:4700::1112']);
      expect(extractNetOpsTargets('**::ffff:8.8.8.8**', []).ips).toEqual([]);
      expect(extractNetOpsTargets('x=y=::ffff:8.8.8.8', []).ips).toEqual([]);
      expect(
        extractNetOpsTargets('https://example.org/?ip=%5B2606%3A4700%3A4700%3A%3A1111%5D', []).ips,
      ).toEqual(['2606:4700:4700::1111']);
      expect(
        extractNetOpsTargets('https://example.org/?ip=%5B%3A%3Affff%3A8.8.8.8%5D', []).ips,
      ).toEqual([]);

      // %3A decoding, query/fragment extraction, CIDR validity, and zone-ID non-publicity.
      expect(
        extractNetOpsTargets(
          'https://stat.ripe.net/data/network-info/data.json?resource=2606%3A4700%3A4700%3A%3A1111',
          [],
        ).ips,
      ).toEqual(['2606:4700:4700::1111']);
      const queryTargets = extractNetOpsTargets(
        'https://example.org/check?asn=AS13335&ip=8.8.8.8',
        [],
      );
      expect(queryTargets.asns).toEqual(['13335']);
      expect(queryTargets.ips).toEqual(['8.8.8.8']);
      const fragTargets = extractNetOpsTargets('https://example.org/page#AS14593-9.9.9.9', []);
      expect(fragTargets.asns).toEqual(['14593']);
      expect(fragTargets.ips).toEqual(['9.9.9.9']);
      expect(extractNetOpsTargets('', ['2606:4700:4700::/48']).ips).toEqual(['2606:4700:4700::']);
      expect(extractNetOpsTargets('Prefix 2606:4700:4700::/999', []).ips).toEqual([]);
      expect(extractNetOpsTargets('2606:4700:4700::/999.', []).ips).toEqual([]);
      expect(extractNetOpsTargets('**2606:4700:4700::/999**', []).ips).toEqual([]);
      expect(extractNetOpsTargets('Block ::ffff:8.8.8.8/999 now', []).ips).toEqual([]);
      expect(extractNetOpsTargets('2001:db8::1.1.1.1/129', []).ips).toEqual([]);
      expect(extractNetOpsTargets('::ffff:8.8.8.8:443', []).ips).toEqual([]);
      expect(extractNetOpsTargets('@::ffff:8.8.8.8', []).ips).toEqual([]);
      expect(extractNetOpsTargets('https://example.org/?ip=%7B::ffff:8.8.8.8%7D', []).ips).toEqual([]);
      expect(extractNetOpsTargets('Local 2606:4700:4700::1111%eth0 link', []).ips).toEqual([]);

      // Safe percent-decoding (%20), balanced URL delimiters, URL-tail masking, and token-boundary entity skip.
      expect(
        extractNetOpsTargets('https://www.google.com/search?q=whois%208.8.8.8', []).ips,
      ).toEqual(['8.8.8.8']);
      expect(
        extractNetOpsTargets('https://www.google.com/search?q=whois%20AS13335', []).asns,
      ).toEqual(['13335']);
      expect(
        extractNetOpsTargets('See https://en.wikipedia.org/wiki/Example_(topic) today', []).domains,
      ).toEqual(['en.wikipedia.org']);
      expect(extractNetOpsTargets('See (https://example.com) today', []).domains).toEqual([
        'example.com',
      ]);
      const semiCountry = extractNetOpsTargets('Network outage https://example.com/x;iran', []);
      expect(semiCountry.domains).toEqual(['example.com']);
      expect(semiCountry.countryCodes).toEqual([]);
      expect(extractNetOpsTargets('https://example.com/a;host=foo.net', []).domains).toEqual([
        'example.com',
      ]);
      expect(extractNetOpsTargets('Iranian internet shutdown', ['Iran']).countryCodes).toEqual([
        'IR',
      ]);

      // Authority/delimiter boundaries preserve hosts and adjacent targets (Claude P1-4).
      const commaAsn = extractNetOpsTargets('https://example.com,AS13335 is down', []);
      expect(commaAsn.domains).toEqual(['example.com']);
      expect(commaAsn.asns).toEqual(['13335']);
      expect(infraPivotEvidenceAdapter.canVerify('https://example.com,AS13335 is down', [])).toBe(true);

      const mdLink = extractNetOpsTargets('[https://example.com](https://example.com)', []);
      expect(mdLink.domains).toEqual(['example.com']);
      expect(infraPivotEvidenceAdapter.canVerify('[https://example.com](https://example.com)', [])).toBe(true);

      const parenPair = extractNetOpsTargets('(https://example.com),(https://cloudflare.com)', []);
      expect(parenPair.domains).toEqual(['example.com', 'cloudflare.com']);
      expect(infraPivotEvidenceAdapter.canVerify('(https://example.com),(https://cloudflare.com)', [])).toBe(true);

      const v6CommaV4 = extractNetOpsTargets('https://[2606:4700:4700::1111],8.8.8.8', []);
      expect(v6CommaV4.ips).toEqual(['2606:4700:4700::1111', '8.8.8.8']);

      const emDashCountry = extractNetOpsTargets('https://example.com\u2014Iran outage', []);
      expect(emDashCountry.domains).toEqual(['example.com']);
      expect(emDashCountry.countryCodes).toEqual(['IR']);

      const pipeTargets = extractNetOpsTargets('https://example.com/x|AS13335|8.8.8.8', []);
      expect(pipeTargets.domains).toEqual(['example.com']);
      expect(pipeTargets.asns).toEqual(['13335']);
      expect(pipeTargets.ips).toEqual(['8.8.8.8']);

      const pipeUrls = extractNetOpsTargets('https://example.com|https://cloudflare.com', []);
      expect(pipeUrls.domains).toEqual(['example.com', 'cloudflare.com']);

      // Bracketed/encoded CIDR validation, lossy UTF-8 decoding, +, unmatched ]/}, leading IPv6 punctuation, :123456, #x.
      expect(extractNetOpsTargets('Check [2606:4700:4700::]/999 now', []).ips).toEqual([]);
      expect(extractNetOpsTargets('Check [2606:4700:4700::]/48 now', []).ips).toEqual([
        '2606:4700:4700::',
      ]);
      expect(
        extractNetOpsTargets('https://example.org/?prefix=2606:4700:4700::%2F999', []).ips,
      ).toEqual([]);
      expect(
        extractNetOpsTargets('https://example.org/?prefix=2606:4700:4700::%2F48', []).ips,
      ).toEqual(['2606:4700:4700::']);
      expect(extractNetOpsTargets('https://example.org/ip/2606:4700:4700::/999', []).ips).toEqual(
        [],
      );
      expect(extractNetOpsTargets('https://example.org/?q=%FF%3A%3Affff%3A8.8.8.8', []).ips).toEqual(
        [],
      );
      expect(extractNetOpsTargets('https://example.org/?q=%FF%208.8.8.8', []).ips).toEqual([
        '8.8.8.8',
      ]);
      expect(extractNetOpsTargets('https://example.org/?q=whois+8.8.8.8', []).ips).toEqual([
        '8.8.8.8',
      ]);
      expect(extractNetOpsTargets('', ['https://example.com/path]']).domains).toEqual([
        'example.com',
      ]);
      expect(extractNetOpsTargets('', ['https://example.com/path}']).domains).toEqual([
        'example.com',
      ]);
      for (const maskedV6 of [
        '$::ffff:8.8.8.8',
        '\u2022::ffff:8.8.8.8',
        '+::ffff:8.8.8.8',
        '::ffff:8.8.8.8:123456',
        '[::ffff:8.8.8.8]:123456',
        '::ffff:8.8.8.8#x',
      ]) {
        expect(extractNetOpsTargets(maskedV6, []).ips).toEqual([]);
      }
      // Independently supplied country-code entity is retained when not a URL/ticker fragment.
      expect(extractNetOpsTargets('Network outage', ['IT']).countryCodes).toEqual(['IT']);

      // IDN, percent-encoded, and underscore URL authorities (Codex P2-6, Claude P1-1).
      const idnBucher = extractNetOpsTargets('https://b\u00fccher.de/Iran', []);
      expect(idnBucher.domains).toEqual(['xn--bcher-kva.de']);
      expect(idnBucher.countryCodes).toEqual([]);
      const pctHost = extractNetOpsTargets('https://%65xample.org/Iran', []);
      expect(pctHost.domains).toEqual(['example.org']);
      expect(pctHost.countryCodes).toEqual([]);
      expect(extractNetOpsTargets('https://m\u00fcnchen.de is down', []).domains).toEqual([
        'xn--mnchen-3ya.de',
      ]);
      expect(extractNetOpsTargets('https://caf\u00e9bbc.co.uk outage', []).domains).toEqual([
        'xn--cafbbc-dva.co.uk',
      ]);
      expect(extractNetOpsTargets('https://ex%61mple.com/ down', []).domains).toEqual([
        'example.com',
      ]);
      expect(extractNetOpsTargets('https://\u043f\u0440\u0438\u043c\u0435\u0440.\u0440\u0444/ is down', []).domains).toEqual([
        'xn--e1afmkfd.xn--p1ai',
      ]);
      expect(extractNetOpsTargets('https://my_host.example.com/config.io/evil.com', []).domains).toEqual([]);

      // $TICKER spans masked before free-text country scanning & 2-char entity guard (Codex P2-7, Claude P2-4).
      for (const tickerClaim of [
        'Network outage $UK',
        'Network outage $USA',
        'Network outage $UAE',
        '$PERU routing outage',
        '$CUBA network outage',
      ]) {
        expect(extractNetOpsTargets(tickerClaim, []).countryCodes).toEqual([]);
      }
      expect(extractNetOpsTargets('$IT network outage', ['IT']).countryCodes).toEqual([]);
      expect(ripeStatEvidenceAdapter.canVerify('$PERU routing outage', [])).toBe(false);

      // Malformed IPv6 bracket/port/delimiter masking & URL path /443/x preservation (Codex P2-8, Claude P2-3, P2-5).
      for (const badV6 of [
        '[::ffff:8.8.8.8]:https',
        '[::ffff:8.8.8.8]:443:',
        'https://example.org/a/%5B::ffff:8.8.8.8%5D%3Aabc',
        '::ffff:8.8.8.8=x',
        '::ffff:8.8.8.8@x',
        '::ffff:8.8.8.8?x',
        '::ffff:8.8.8.8&x',
        '::ffff:8.8.8.8\\x',
        '::ffff:8.8.8.8:https',
        '[2606:4700:4700::1111]:70000',
      ]) {
        expect(extractNetOpsTargets(badV6, []).ips).toEqual([]);
      }
      expect(extractNetOpsTargets('[2606:4700:4700::1111]:65535', []).ips).toEqual([
        '2606:4700:4700::1111',
      ]);
      expect(
        extractNetOpsTargets('https://bgp.he.net/ip/2606:4700:4700::1111/443/x', []).ips,
      ).toEqual(['2606:4700:4700::1111']);

      // NetOps mutant killers: deterministic entity dedupe, comma-in-path, unbalanced }/), userinfo @, bracketed port, $a timing.
      const dedupeTargets = extractNetOpsTargets(
        'x'.repeat(20_000),
        [...Array.from({ length: 99 }, () => 'q'.repeat(500)), 'Iran'],
      );
      expect(dedupeTargets.countryCodes).toEqual(['IR']);
      expect(
        extractNetOpsTargets('https://example.com/path,https://cloudflare.com', []).domains,
      ).toEqual(['example.com', 'cloudflare.com']);
      const braceTargets = extractNetOpsTargets('{https://example.com/path}AS13335', []);
      expect(braceTargets.domains).toEqual(['example.com']);
      expect(braceTargets.asns).toEqual(['13335']);
      const parenTargets = extractNetOpsTargets('(https://example.com/path)AS13335', []);
      expect(parenTargets.domains).toEqual(['example.com']);
      expect(parenTargets.asns).toEqual(['13335']);
      expect(extractNetOpsTargets('https://user@example.com/path', []).domains).toEqual([
        'example.com',
      ]);
      expect(
        extractNetOpsTargets('https://[2606:4700:4700::1111]:443/status', []).ips,
      ).toEqual(['2606:4700:4700::1111']);
      const dollarStart = Date.now();
      expect(
        extractNetOpsTargets(
          '$a'.repeat(32_768),
          Array.from({ length: 100 }, (_, i) => `a${i}${'a'.repeat(200)}`),
        ).countryCodes,
      ).toEqual([]);
      expect(Date.now() - dollarStart).toBeLessThan(2000);

      // Full round-trip over all 249 ISO_COUNTRY_CENTROIDS entries (Claude P1-1).
      for (const [code, entry] of Object.entries(ISO_COUNTRY_CENTROIDS)) {
        expect(resolveCountryCentroid(entry.name)?.code).toBe(code);
        expect(resolveCountryIso2(entry.name)).toBe(code.toLowerCase());
      }

      // CJK/Unicode/symbol URL authority delimiters (Claude P2-2).
      for (const delimitedUrl of [
        'https://example.com\uff0c\u7136\u540e',
        'https://example.com\uff09',
        'https://example.com\u300d',
        'https://example.com\uff1a8443',
        'https://example.com\u00bb',
        'https://example.com\u2192down',
        'https://example.com\u2022',
        'https://example.com$BTC',
        'https://example.com&foo',
        'https://example.com=down',
        'https://example.com%2Fpath',
      ]) {
        expect(extractNetOpsTargets(delimitedUrl, []).domains).toEqual(['example.com']);
      }
      expect(
        extractNetOpsTargets('https://example.com\u3001https://cloudflare.com', []).domains,
      ).toEqual(['example.com', 'cloudflare.com']);

      // Userinfo before bracketed IPv6, bracketed IPv6 URL paths, multi-suffix IPv6 masking, and ASN variants.
      const userinfoV6 = extractNetOpsTargets('https://user@[2606:4700::1]/$IT', []);
      expect(userinfoV6.ips).toEqual(['2606:4700::1']);
      expect(userinfoV6.countryCodes).toEqual([]);

      for (const bracketPath of [
        'https://example.com/[2606:4700::1]/AS133',
        'https://example.com/%5B2606:4700::1%5D/AS133',
      ]) {
        const bp = extractNetOpsTargets(bracketPath, []);
        expect(bp.ips).toEqual(['2606:4700::1']);
        expect(bp.asns).toEqual(['133']);
      }
      expect(extractNetOpsTargets('[2606:4700::1111]:443/x', []).ips).toEqual(['2606:4700::1111']);
      for (const multiSuffixV6 of [
        '::ffff:8.8.8.8:443:foo',
        '::ffff:8.8.8.8:443:443',
        '::ffff:8.8.8.8%',
      ]) {
        expect(extractNetOpsTargets(multiSuffixV6, []).ips).toEqual([]);
      }
      for (const asnVariant of ['AS 13335', 'ASN13335', 'ASN 13335']) {
        expect(extractNetOpsTargets(asnVariant, []).asns).toEqual(['13335']);
      }
      expect(extractNetOpsTargets('reported as 2024 data', []).asns).toEqual([]);

      // Substring-budget exhaustion fails closed (Codex P2-10, Claude P2-5, P2-8).
      expect(extractNetOpsTargets('xiran '.repeat(10), ['Iran', 'Iraq']).countryCodes).toEqual([
        'IR',
        'IQ',
      ]);
      expect(extractNetOpsTargets('xiran '.repeat(2050), ['Iran', 'Iraq']).countryCodes).toEqual([]);
      expect(extractNetOpsTargets(`${'$ITx '.repeat(2048)}$IT`, ['IT']).countryCodes).toEqual([]);
      const exhaustStart = Date.now();
      expect(
        extractNetOpsTargets(
          '$a'.repeat(32_768),
          [...Array.from({ length: 99 }, (_, i) => `a${i}${'a'.repeat(200)}`), 'Iran'],
        ).countryCodes,
      ).toEqual([]);
      expect(Date.now() - exhaustStart).toBeLessThan(2000);

      // Shared free-text country extraction parity (Codex P2-6, Claude P2-3 & Minor).
      expect(extractNetOpsTargets('Outage in Republic of China', []).countryCodes).toEqual(['TW']);
      expect(extractNetOpsTargets('Outage in Congo-Kinshasa', []).countryCodes).toEqual(['CD']);
      expect(extractNetOpsTargets('Outage in Bosnia & Herzegovina', []).countryCodes).toEqual(['BA']);
      expect(extractNetOpsTargets('Outage in St. Lucia', []).countryCodes).toEqual(['LC']);
      expect(extractNetOpsTargets('Outage in Trinidad & Tobago', []).countryCodes).toEqual(['TT']);
      expect(extractNetOpsTargets('Outage in State of Georgia', []).countryCodes).toEqual([]);
      expect(resolveCountryCentroid('State of Georgia')).toBeNull();

      // RFC 3986 userinfo '!', Unicode symbol IDN host, and full-width semicolon path break (Codex P2-7).
      const bangUserinfo = extractNetOpsTargets('https://a!b@example.com/Iran/$IT', []);
      expect(bangUserinfo.domains).toEqual(['example.com']);
      expect(bangUserinfo.countryCodes).toEqual([]);
      const symbolIdn = extractNetOpsTargets('https://\u2603.net/$IT', []);
      expect(symbolIdn.domains).toEqual(['xn--n3h.net']);
      expect(symbolIdn.countryCodes).toEqual([]);
      expect(
        extractNetOpsTargets('https://example.com/a\uFF1Bhttps://site.net/path', []).domains,
      ).toEqual(['example.com', 'site.net']);

      // All-caps headlines: per-match local context avoids both false ASNs and dropped real ASNs (Codex P2-10, Claude P2-5).
      for (const headline of [
        'OUTAGES RISE AS 2024 ENDS',
        'OUTAGES RISE AS 2024 ENDS @netblocks',
        'OUTAGES RISE AS 2024 ENDS - Reuters',
        'IRAN BGP OUTAGE AS 90 MILLION LOSE ACCESS',
        'INTERNET DOWN AS 100 MILLION LOSE ACCESS',
        'AS 9 PEOPLE DIED',
      ]) {
        expect(extractNetOpsTargets(headline, []).asns).toEqual([]);
      }
      expect(extractNetOpsTargets('OUTAGES RISE AS 2024 ENDS', ['Reuters']).asns).toEqual([]);
      expect(extractNetOpsTargets('BGP HIJACK ON AS 13335', []).asns).toEqual(['13335']);
      expect(extractNetOpsTargets('AS 13335', []).asns).toEqual(['13335']);
      expect(extractNetOpsTargets('OUTAGES ON AS13335', []).asns).toEqual(['13335']);
      expect(extractNetOpsTargets('OUTAGE ON AS 13335 IN IRAN', []).asns).toEqual(['13335']);
      expect(extractNetOpsTargets('AS 13335 (US)', []).asns).toEqual(['13335']);
      expect(extractNetOpsTargets('AS 13335 HIJACKED', []).asns).toEqual(['13335']);
      expect(extractNetOpsTargets('ROUTES WITHDRAWN BY AS 13335', []).asns).toEqual(['13335']);
      expect(extractNetOpsTargets('PEERS OF AS 13335 AND AS 15169 LOST ROUTES', []).asns).toEqual([
        '13335',
        '15169',
      ]);
      expect(extractNetOpsTargets('AS 13335 OUTAGE', []).asns).toEqual(['13335']);

      // Trailing emojis/symbols stop bare-host URLs (Claude P2-4); internal apostrophes stay inside paths (Codex P2-9).
      expect(extractNetOpsTargets('https://example.com\u{1F6A8}', []).domains).toEqual(['example.com']);
      expect(extractNetOpsTargets('https://1.1.1.1\u{1F6A8}', []).ips).toEqual(['1.1.1.1']);
      const emojiCheck = extractNetOpsTargets('https://example.com\u2705Iran outage', []);
      expect(emojiCheck.domains).toEqual(['example.com']);
      expect(emojiCheck.countryCodes).toEqual(['IR']);
      expect(
        extractNetOpsTargets('https://reuters.com\u{1F449}https://site.net', []).domains,
      ).toEqual(['reuters.com', 'site.net']);
      for (const apostropheUrl of [
        "https://example.org/O'Reilly/Iran/$IT",
        'https://example.org/O%27Reilly/Iran/$IT',
      ]) {
        const res = extractNetOpsTargets(apostropheUrl, []);
        expect(res.domains).toEqual(['example.org']);
        expect(res.countryCodes).toEqual([]);
      }

      expect(() => assertSafeHttpsUrl('http://rdap.org/ip/1.1.1.1')).toThrow(/HTTPS/);
      expect(() => assertSafeHttpsUrl('https://127.0.0.1/secret')).toThrow(/IPv4/);
      expect(() => assertSafeHttpsUrl('https://[::1]/secret')).toThrow(/IPv6/);
      expect(() => assertSafeHttpsUrl('https://[::7f00:1]/secret')).toThrow(/IPv6/);
      expect(() => assertSafeHttpsUrl('https://[64:ff9b::a9fe:a9fe]/secret')).toThrow(/IPv6/);
      expect(() => assertSafeHttpsUrl('https://[2002:7f00:1::]/secret')).toThrow(/IPv6/);
      expect(() => assertSafeHttpsUrl('https://[fec0::1]/secret')).toThrow(/IPv6/);
      expect(() => assertSafeHttpsUrl('https://localhost/secret')).toThrow(/reserved/);
      expect(() => assertSafeHttpsUrl('https://intranet/secret')).toThrow(/single-label/);
      expect(() => assertSafeHttpsUrl('https://127.0.0.1.nip.io/secret')).toThrow(/local\/internal/);
      expect(() => assertSafeHttpsUrl('https://kubernetes.default.svc/secret')).toThrow(/local\/internal/);
      expect(() => assertSafeHttpsUrl('https://printer.lan/secret')).toThrow(/local\/internal/);
      expect(() => assertSafeHttpsUrl('https://rdap.arin.net:8443/autnum/14593')).toThrow(/port/);
      expect(assertSafeHttpsUrl('https://rdap.arin.net/registry/autnum/14593').hostname).toBe(
        'rdap.arin.net',
      );

      const targets = extractNetOpsTargets(
        'Outage on AS14593 affecting 1.1.1.1, 10.0.0.5, index.html, setup.exe, left.Then, down.the, main.go, app.rs, https://crt.sh/, xn--e1afmkfd.xn--p1ai and starlink.com in Iran',
        ['DE'],
      );
      expect(targets.asns).toEqual(['14593']);
      expect(targets.ips).toEqual(['1.1.1.1']);
      expect(targets.domains).toEqual(expect.arrayContaining(['crt.sh', 'xn--e1afmkfd.xn--p1ai', 'starlink.com']));
      expect(targets.domains).not.toEqual(expect.arrayContaining(['down.the', 'main.go', 'app.rs']));
      expect(targets.countryCodes).toEqual(expect.arrayContaining(['DE', 'IR']));
    });
  });

  describe('NetOpsHttpClient & SourceRateLimiter hardening', () => {
    it('routes fetches through SourceRateLimiter, caches responses, fails fast on long cooldowns, and skips errors', async () => {
      const limiter = fastLimiter();
      const scheduleSpy = jest.spyOn(limiter, 'schedule');
      const notifySpy = jest.spyOn(limiter, 'notifyRateLimited');
      let now = 1_000;
      const cache = new NetOpsTtlCache(16, () => now);
      let callCount = 0;

      const fetchFn = jest.fn(async (url: string | URL | Request) => {
        callCount += 1;
        if (String(url).includes('limited')) {
          return jsonResponse({ error: 'too many' }, 429, { 'retry-after': '600' });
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

      // After TTL expiry, fetches fresh.
      now += 11_000;
      const third = await client.getJson<{ ok: boolean; n: number }>({
        platform: 'ioda',
        url: 'https://api.ioda.inetintel.cc.gatech.edu/v2/outages/alerts',
        cacheKey: 'k1',
        cacheTtlMs: 10_000,
      });
      expect(third).toEqual({ ok: true, n: 2 });

      // 429 triggers 600s cooldown; subsequent request fails fast instead of stalling!
      await expect(
        client.getJson({
          platform: 'crtsh',
          url: 'https://crt.sh/?q=limited',
          cacheKey: 'k-err',
          cacheTtlMs: 10_000,
        }),
      ).rejects.toThrow(/429/);
      expect(notifySpy).toHaveBeenCalledWith('crtsh', 600_000);
      expect(cache.get('k-err')).toBeUndefined();

      const startMs = Date.now();
      await expect(
        client.getJson({
          platform: 'crtsh',
          url: 'https://crt.sh/?q=after-429',
          maxWaitMs: 50,
        }),
      ).rejects.toBeInstanceOf(RateLimitCooldownError);
      expect(Date.now() - startMs).toBeLessThan(2000);
    });

    it('rejects already-aborted signals immediately and cancels queued limiter waiters', async () => {
      const fetchFn = jest.fn(async () => jsonResponse({ ok: true })) as unknown as typeof fetch;
      const limiter = new SourceRateLimiter({ ripestat: { minIntervalMs: 0, maxConcurrent: 1 } });
      const client = new NetOpsHttpClient({ fetchFn, rateLimiter: limiter });

      const aborted = new AbortController();
      aborted.abort();
      await expect(
        client.getJson({
          platform: 'ripestat',
          url: 'https://stat.ripe.net/data/network-info/data.json?resource=1.1.1.1',
          signal: aborted.signal,
        }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(fetchFn).not.toHaveBeenCalled();

      let releaseFirst!: () => void;
      const p1 = limiter.schedule(
        'ripestat',
        () => new Promise<string>((resolve) => { releaseFirst = () => resolve('first'); }),
      );
      const qAbort = new AbortController();
      const queuedFn = jest.fn(async () => 'should-not-run');
      const p2 = limiter.schedule('ripestat', queuedFn, { signal: qAbort.signal });
      qAbort.abort();
      await expect(p2).rejects.toMatchObject({ name: 'AbortError' });
      releaseFirst();
      await expect(p1).resolves.toBe('first');
      expect(queuedFn).not.toHaveBeenCalled();
    });

    it('holds rate-limiter slot until streamed response body finishes and cancels oversize/unused bodies', async () => {
      const events: string[] = [];
      let releaseStream1!: () => void;
      const limiter = new SourceRateLimiter({ crtsh: { minIntervalMs: 0, maxConcurrent: 1 } });

      const fetchFn = jest.fn(async (url: string | URL | Request) => {
        const s = String(url);
        if (s.includes('first')) {
          events.push('fetch1');
          return streamResponse(['{"ok":1}'], {
            onChunk: () =>
              new Promise<void>((resolve) => {
                releaseStream1 = () => {
                  events.push('stream1-end');
                  resolve();
                };
              }),
          }).response;
        }
        if (s.includes('oversize')) {
          return streamResponse(['x'.repeat(80), 'y'.repeat(80)]).response;
        }
        if (s.includes('second')) {
          events.push('fetch2');
          return streamResponse(['{"ok":2}']).response;
        }
        return jsonResponse('', 302, { location: 'https://rdap.arin.net/registry/autnum/14593' });
      }) as unknown as typeof fetch;

      const client = new NetOpsHttpClient({ fetchFn, rateLimiter: limiter });
      const p1 = client.getJson<{ ok: number }>({
        platform: 'crtsh',
        url: 'https://crt.sh/?q=first',
      });
      // Give p1 a tick to acquire the slot and enter stream pull.
      await new Promise((resolve) => setTimeout(resolve, 10));
      const p2 = client.getJson<{ ok: number }>({
        platform: 'crtsh',
        url: 'https://crt.sh/?q=second',
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(events).toEqual(['fetch1']);

      releaseStream1();
      await expect(p1).resolves.toEqual({ ok: 1 });
      await expect(p2).resolves.toEqual({ ok: 2 });
      expect(events).toEqual(['fetch1', 'stream1-end', 'fetch2']);

      // Oversized stream cancels body reader and rejects.
      const oversizeRes = streamResponse(['a'.repeat(80), 'b'.repeat(80)]);
      (fetchFn as jest.Mock).mockResolvedValueOnce(oversizeRes.response);
      await expect(
        client.getJson({
          platform: 'crtsh',
          url: 'https://crt.sh/?q=oversize',
          maxBytes: 50,
        }),
      ).rejects.toThrow(/byte limit/);
      expect(oversizeRes.cancelSpy).toHaveBeenCalled();

      // Redirect unused body is canceled.
      const redirRes = jsonResponse('unused', 302, {
        location: 'https://rdap.arin.net/registry/autnum/14593',
      });
      (fetchFn as jest.Mock)
        .mockResolvedValueOnce(redirRes)
        .mockResolvedValueOnce(jsonResponse({ handle: 'AS14593' }));
      await expect(
        client.getJson<{ handle: string }>({
          platform: 'rdap',
          url: 'https://rdap.org/autnum/14593',
          maxRedirects: 2,
        }),
      ).resolves.toEqual({ handle: 'AS14593' });
      expect(redirRes.body?.cancel).toHaveBeenCalled();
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

    it('rejects timed-out open streams without caching, retries cleanly after sole-waiter abort, and bounds queue wait time', async () => {
      // 1) Stream emits valid JSON then hangs until timeout -> must throw and NOT cache.
      const hangingStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"ok":true}'));
          // never close
        },
      });
      const cache = new NetOpsTtlCache(16);
      const streamClient = new NetOpsHttpClient({
        cache,
        rateLimiter: fastLimiter(),
        fetchFn: jest.fn(async () => ({
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: hangingStream,
        })) as unknown as typeof fetch,
      });
      await expect(
        streamClient.getJson({
          platform: 'ioda',
          url: 'https://api.ioda.inetintel.cc.gatech.edu/v2/outages/alerts',
          cacheKey: 'hang-json',
          cacheTtlMs: 60_000,
          timeoutMs: 40,
        }),
      ).rejects.toThrow();
      expect(cache.get('hang-json')).toBeUndefined();

      // 2) Immediate retry after an in-flight sole waiter aborts starts a fresh request and succeeds.
      let attempt = 0;
      let releaseFirst!: (r: Response) => void;
      let markFirstStarted!: () => void;
      const firstStarted = new Promise<void>((resolve) => {
        markFirstStarted = resolve;
      });
      const retryClient = new NetOpsHttpClient({
        rateLimiter: fastLimiter(),
        fetchFn: jest.fn(() => {
          attempt += 1;
          if (attempt === 1) {
            markFirstStarted();
            return new Promise<Response>((resolve) => {
              releaseFirst = resolve;
            });
          }
          return Promise.resolve(jsonResponse({ ok: 'fresh' }));
        }) as unknown as typeof fetch,
      });
      const ac2 = new AbortController();
      const sole = retryClient.getJson({
        platform: 'ripestat',
        url: 'https://stat.ripe.net/data/network-info/data.json?resource=8.8.8.8',
        cacheKey: 'sole-key',
        signal: ac2.signal,
      });
      await firstStarted;
      ac2.abort();
      await expect(sole).rejects.toMatchObject({ name: 'AbortError' });
      await expect(
        retryClient.getJson({
          platform: 'ripestat',
          url: 'https://stat.ripe.net/data/network-info/data.json?resource=8.8.8.8',
          cacheKey: 'sole-key',
        }),
      ).resolves.toEqual({ ok: 'fresh' });
      releaseFirst?.(jsonResponse({ ok: 'stale' }));
      expect(attempt).toBe(2);

      // 3) Queue wait counts against maxWaitMs on concurrency=1 limiter.
      const tightLimiter = new SourceRateLimiter({ rdap: { minIntervalMs: 0, maxConcurrent: 1 } });
      let releaseHolder!: () => void;
      const holder = tightLimiter.schedule(
        'rdap',
        () => new Promise<void>((resolve) => { releaseHolder = resolve; }),
      );
      const t0 = Date.now();
      await expect(
        tightLimiter.schedule('rdap', async () => 'late', { maxWaitMs: 40 }),
      ).rejects.toBeInstanceOf(RateLimitCooldownError);
      expect(Date.now() - t0).toBeLessThan(2000);
      releaseHolder();
      await holder;
    });
  });

  describe('IODA SignalAdapter', () => {
    const frozenIodaAlerts = [
      {
        datasource: 'merit-nt',
        entity: { code: 'DE', name: 'Germany', type: 'country', attrs: {} },
        time: 1798434000,
        level: 'critical',
        condition: '< 0.25',
        value: 76,
        historyValue: 373,
      },
      {
        // Subsequent normal closes DE/merit-nt.
        datasource: 'merit-nt',
        entity: { code: 'DE', name: 'Germany', type: 'country', attrs: {} },
        time: 1798435200,
        level: 'normal',
        condition: 'normal',
        value: 232,
        historyValue: 373,
      },
      {
        // Tiny dip (1.3%) labeled critical by IODA should stay low magnitude.
        datasource: 'bgp',
        entity: { code: 'CD', name: 'Democratic Republic of the Congo', type: 'country', attrs: {} },
        time: 1798434600,
        level: 'critical',
        condition: '< 0.99',
        value: 461,
        historyValue: 467,
      },
      {
        datasource: 'bgp',
        entity: { code: '14593', name: 'AS14593 (SPACEX-STARLINK)', type: 'asn', attrs: {} },
        time: 1798435800,
        level: 'warning',
        condition: '< 0.8',
        value: 60,
        historyValue: 100,
      },
      {
        datasource: 'bgp',
        entity: { code: '262663', name: 'AS262663 ()', type: 'asn', attrs: {} },
        time: 1798435800,
        level: 'critical',
        condition: '< 0.5',
        value: 10,
        historyValue: 100,
      },
    ];

    it('closes recovered alerts, scales tiny dips down, and attaches valid provenance', () => {
      const active = selectActiveIodaAlerts(frozenIodaAlerts);
      expect(active.map((a) => `${a.entity?.type}:${a.entity?.code}`)).toEqual([
        'country:CD',
        'asn:14593',
        'asn:262663',
      ]);

      const mapped = mapIodaAlerts(frozenIodaAlerts, '2026-12-28T05:40:00.000Z', {
        '262663': 'BR',
      });
      expect(mapped).toHaveLength(3);
      const cd = mapped.find((s) => s.metadata['countryCode'] === 'CD')!;
      expect(cd.magnitude).toBeLessThan(0.5);
      const starlink = mapped.find((s) => s.metadata['asn'] === '14593')!;
      expect(starlink.metadata['countryCode']).toBe('US');
      expect(starlink.magnitude).toBeGreaterThanOrEqual(0.75);
      const br = mapped.find((s) => s.metadata['asn'] === '262663')!;
      expect(br.metadata['countryCode']).toBe('BR');
      expect(br.magnitude).toBeGreaterThanOrEqual(0.9);
      for (const s of mapped) {
        expect(validateTelemetryProvenance(s.metadata['provenance']).ok).toBe(true);
      }
    });

    it('paginates oldest-first alerts, resolves ASN country via RIPEstat, stops on abort, and marks health degraded on total failure', async () => {
      const requestedCountryPages: string[] = [];
      const fetchFn = jest.fn(async (url: string | URL | Request) => {
        const u = new URL(String(url));
        if (u.hostname === 'stat.ripe.net') {
          return jsonResponse({
            status: 'ok',
            status_code: 200,
            data: { located_resources: [{ resource: '262663', location: 'BR' }] },
          });
        }
        const entityType = u.searchParams.get('entityType');
        const page = u.searchParams.get('page') ?? '0';
        if (entityType === 'country') {
          requestedCountryPages.push(page);
          if (page === '0') {
            return jsonResponse({ data: [frozenIodaAlerts[0], frozenIodaAlerts[2]] });
          }
          if (page === '1') {
            // Includes recovery row for IR from page 0 + a full page to force page=2.
            return jsonResponse({
              data: [
                frozenIodaAlerts[1],
                {
                  datasource: 'bgp',
                  entity: { code: 'UA', name: 'Ukraine', type: 'country' },
                  time: 1798436100,
                  level: 'critical',
                  condition: '< 0.25',
                  value: 50,
                  historyValue: 200,
                },
              ],
            });
          }
          return jsonResponse({ data: [] });
        }
        return jsonResponse({ data: page === '0' ? [frozenIodaAlerts[3], frozenIodaAlerts[4]] : [] });
      }) as unknown as typeof fetch;

      const adapter = new IodaSignalAdapter({
        http: new NetOpsHttpClient({ fetchFn, rateLimiter: fastLimiter() }),
        nowFn: () => Date.parse('2026-12-28T05:40:00.000Z'),
        pageLimit: 2,
        maxPages: 3,
      });
      const signals = await adapter.fetchSignals({
        keywords: [],
        startDate: '2026-12-28T00:00:00.000Z',
        endDate: '2026-12-28T05:40:00.000Z',
      });
      expect(requestedCountryPages).toEqual(['0', '1', '2']);
      expect(signals.map((s) => s.metadata['countryCode']).sort()).toEqual(['BR', 'CD', 'UA', 'US']);
      expect(adapter.getHealth().degraded).toBe(false);

      // Reaching maxPages with a full last page marks health degraded due to truncation.
      const truncAdapter = new IodaSignalAdapter({
        http: new NetOpsHttpClient({
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            const u = new URL(String(url));
            if (u.searchParams.get('entityType') === 'country') {
              return jsonResponse({ data: [frozenIodaAlerts[0], frozenIodaAlerts[2]] });
            }
            return jsonResponse({ data: [] });
          }) as unknown as typeof fetch,
        }),
        nowFn: () => Date.parse('2026-12-28T05:40:00.000Z'),
        pageLimit: 2,
        maxPages: 2,
      });
      await truncAdapter.fetchSignals({
        keywords: [],
        startDate: '2026-12-28T00:00:00.000Z',
        endDate: '2026-12-28T05:40:00.000Z',
      });
      expect(truncAdapter.getHealth().degraded).toBe(true);
      expect(truncAdapter.getHealth().lastError).toMatch(/pagination limit/i);

      // Already-aborted poll makes zero calls.
      const beforeAbort = (fetchFn as jest.Mock).mock.calls.length;
      const ac = new AbortController();
      ac.abort();
      await expect(
        adapter.fetchSignals({
          keywords: [],
          startDate: '2026-12-28T00:00:00.000Z',
          endDate: '2026-12-28T05:40:00.000Z',
          signal: ac.signal,
        }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect((fetchFn as jest.Mock).mock.calls.length).toBe(beforeAbort);

      // Total failure throws and sets degraded health.
      const failAdapter = new IodaSignalAdapter({
        nowFn: fixedNowFn,
        http: new NetOpsHttpClient({
          nowFn: fixedNowFn,
          fetchFn: jest.fn(async () => jsonResponse({}, 503)) as unknown as typeof fetch,
          rateLimiter: fastLimiter(),
        }),
      });
      await expect(
        failAdapter.fetchSignals({
          keywords: [],
          startDate: '2026-12-28T00:00:00.000Z',
          endDate: '2026-12-28T05:40:00.000Z',
        }),
      ).rejects.toThrow(/503/);
      expect(failAdapter.getHealth().degraded).toBe(true);

      // HTTP 200 application-level error envelope fails validation, is not cached, and degrades health.
      const appErrCache = new NetOpsTtlCache(16);
      const appErrAdapter = new IodaSignalAdapter({
        nowFn: fixedNowFn,
        http: new NetOpsHttpClient({
          nowFn: fixedNowFn,
          cache: appErrCache,
          fetchFn: jest.fn(async () =>
            jsonResponse({ error: 'upstream failed', data: null }, 200),
          ) as unknown as typeof fetch,
          rateLimiter: fastLimiter(),
        }),
      });
      await expect(
        appErrAdapter.fetchSignals({
          keywords: [],
          startDate: '2026-12-28T00:00:00.000Z',
          endDate: '2026-12-28T05:40:00.000Z',
        }),
      ).rejects.toThrow(/upstream failed/);
      expect(appErrAdapter.getHealth().degraded).toBe(true);
      expect(appErrCache.size).toBe(0);

      // Cached ASN resolution does not burn maxAsnLookups across polls, and enrichment timeout still returns located alerts.
      let ripeCalls = 0;
      const cacheAsnNow = () => Date.parse('2026-12-28T05:40:00.000Z');
      const cacheAsnAdapter = new IodaSignalAdapter({
        nowFn: cacheAsnNow,
        maxAsnLookups: 1,
        enrichmentBudgetMs: 80,
        http: new NetOpsHttpClient({
          nowFn: cacheAsnNow,
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            const u = new URL(String(url));
            if (u.hostname === 'stat.ripe.net') {
              ripeCalls += 1;
              const resource = u.searchParams.get('resource') ?? '';
              const asnNum = resource.replace(/^AS/i, '');
              return jsonResponse({
                status: 'ok',
                status_code: 200,
                data: { located_resources: [{ resource: asnNum, location: asnNum === '262663' ? 'BR' : 'DE' }] },
              });
            }
            if (u.searchParams.get('entityType') === 'country') {
              return jsonResponse({ data: [frozenIodaAlerts[2]] });
            }
            return jsonResponse({
              data: [
                frozenIodaAlerts[4],
                {
                  datasource: 'bgp',
                  entity: { code: '24940', name: 'AS24940', type: 'asn', attrs: {} },
                  time: 1798435800,
                  level: 'critical',
                  value: 10,
                  historyValue: 100,
                },
                {
                  datasource: 'bgp',
                  entity: { code: '12345', name: 'AS12345', type: 'asn', attrs: {} },
                  time: 1798435800,
                  level: 'critical',
                  value: 10,
                  historyValue: 100,
                },
              ],
            });
          }) as unknown as typeof fetch,
        }),
      });
      await cacheAsnAdapter.fetchSignals({
        keywords: [],
        startDate: '2026-12-28T00:00:00.000Z',
        endDate: '2026-12-28T05:40:00.000Z',
      });
      expect(ripeCalls).toBe(1);
      await cacheAsnAdapter.fetchSignals({
        keywords: [],
        startDate: '2026-12-28T00:00:00.000Z',
        endDate: '2026-12-28T05:40:00.000Z',
      });
      // Poll 2 should look up AS12345 instead of re-spending its 1-lookup cap on AS262663.
      expect(ripeCalls).toBe(2);

      // Malformed HTTP 200 { status_code: 500, data: {} } is NOT cached; negative/positive TTLs expire properly.
      let simNow = Date.parse('2026-12-28T05:40:00.000Z');
      let asnAttempt = 0;
      const ttlAdapter = new IodaSignalAdapter({
        nowFn: () => simNow,
        http: new NetOpsHttpClient({
          nowFn: () => simNow,
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            const u = new URL(String(url));
            if (u.hostname === 'stat.ripe.net') {
              asnAttempt += 1;
              if (asnAttempt === 1) {
                return jsonResponse({ status_code: 500, data: {} });
              }
              if (asnAttempt === 2) {
                return jsonResponse({ status: 'ok', status_code: 200, data: { located_resources: [] } });
              }
              return jsonResponse({
                status: 'ok',
                status_code: 200,
                data: { located_resources: [{ resource: '99999', location: 'DE' }] },
              });
            }
            if (u.searchParams.get('entityType') === 'country') {
              return jsonResponse({ data: [] });
            }
            return jsonResponse({
              data: [
                {
                  datasource: 'bgp',
                  entity: { code: '99999', name: 'AS99999', type: 'asn', attrs: {} },
                  time: Number(u.searchParams.get('until')) - 60,
                  level: 'critical',
                  value: 10,
                  historyValue: 100,
                },
              ],
            });
          }) as unknown as typeof fetch,
        }),
      });
      await ttlAdapter.fetchSignals({ keywords: [], startDate: '2026-12-28T00:00:00Z', endDate: '2026-12-28T05:40:00Z' });
      expect(asnAttempt).toBe(1);
      expect(ttlAdapter.getHealth().degraded).toBe(true);
      // Advance 10m (past IODA 5m alert cache): malformed response must retry immediately.
      simNow += 10 * 60 * 1000;
      await ttlAdapter.fetchSignals({ keywords: [], startDate: '2026-12-28T00:00:00Z', endDate: '2026-12-28T05:50:00Z' });
      expect(asnAttempt).toBe(2);
      expect(ttlAdapter.getHealth().degraded).toBe(false);
      // Advance 30m: legitimate negative cache (1h TTL) still hits.
      simNow += 30 * 60 * 1000;
      await ttlAdapter.fetchSignals({ keywords: [], startDate: '2026-12-28T00:00:00Z', endDate: '2026-12-28T06:20:00Z' });
      expect(asnAttempt).toBe(2);
      // Advance 40m more (70m total): negative TTL expired -> retries and resolves DE.
      simNow += 40 * 60 * 1000;
      const resolvedAfterNeg = await ttlAdapter.fetchSignals({
        keywords: [],
        startDate: '2026-12-28T00:00:00Z',
        endDate: '2026-12-28T07:00:00Z',
      });
      expect(asnAttempt).toBe(3);
      expect(resolvedAfterNeg.map((s) => s.metadata['countryCode'])).toEqual(['DE']);
      // Advance 25h: positive TTL (24h) expired -> re-queries.
      simNow += 25 * 60 * 60 * 1000;
      await ttlAdapter.fetchSignals({
        keywords: [],
        startDate: '2026-12-29T02:00:00Z',
        endDate: '2026-12-29T08:00:00Z',
      });
      expect(asnAttempt).toBe(4);

      // Single-owner negative cache expires at exactly 1h even when initial lookup took 400ms.
      let exactNow = Date.parse('2026-12-28T08:00:00.000Z');
      let exactCalls = 0;
      const exactNegAdapter = new IodaSignalAdapter({
        nowFn: () => exactNow,
        http: new NetOpsHttpClient({
          nowFn: () => exactNow,
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            const u = new URL(String(url));
            if (u.hostname === 'stat.ripe.net') {
              exactCalls += 1;
              if (exactCalls === 1) exactNow += 400;
              return jsonResponse({ status: 'ok', status_code: 200, data: { located_resources: [] } });
            }
            if (u.searchParams.get('entityType') === 'country') return jsonResponse({ data: [] });
            return jsonResponse({
              data: [
                {
                  datasource: 'bgp',
                  entity: { code: '77777', name: 'AS77777', type: 'asn', attrs: {} },
                  time: 1798435800,
                  level: 'critical',
                  value: 10,
                  historyValue: 100,
                },
              ],
            });
          }) as unknown as typeof fetch,
        }),
      });
      await exactNegAdapter.fetchSignals({ keywords: [], startDate: '2026-12-28T02:00:00Z', endDate: '2026-12-28T08:00:00Z' });
      expect(exactCalls).toBe(1);
      exactNow += 60 * 60 * 1000 + 1;
      await exactNegAdapter.fetchSignals({ keywords: [], startDate: '2026-12-28T03:00:00Z', endDate: '2026-12-28T09:00:00Z' });
      expect(exactCalls).toBe(2);

      // Malformed located_resources entries ([null], mismatched ASN, bogus country code, missing status_code) fail validation without caching.
      for (const badPayload of [
        { status: 'ok', status_code: 200, data: { located_resources: [null] } },
        { status: 'ok', status_code: 200, data: { located_resources: [{ resource: 'AS99999', location: 'US' }] } },
        { status: 'ok', status_code: 200, data: { located_resources: [{ resource: 'AS61001', location: 'bogus' }] } },
        { status: 'ok', data: { located_resources: [] } },
      ]) {
        let badCalls = 0;
        const badAsnAdapter = new IodaSignalAdapter({
          nowFn: fixedNowFn,
          http: new NetOpsHttpClient({
            nowFn: fixedNowFn,
            rateLimiter: fastLimiter(),
            fetchFn: jest.fn(async (url: string | URL | Request) => {
              const u = new URL(String(url));
              if (u.hostname === 'stat.ripe.net') {
                badCalls += 1;
                return jsonResponse(badPayload);
              }
              if (u.searchParams.get('entityType') === 'country') return jsonResponse({ data: [] });
              return jsonResponse({
                data: [
                  {
                    datasource: 'bgp',
                    entity: { code: '61001', name: 'AS61001', type: 'asn', attrs: {} },
                    time: 1798435800,
                    level: 'critical',
                    value: 10,
                    historyValue: 100,
                  },
                ],
              });
            }) as unknown as typeof fetch,
          }),
        });
        const out = await badAsnAdapter.fetchSignals({
          keywords: [],
          startDate: '2026-12-28T00:00:00Z',
          endDate: '2026-12-28T05:40:00Z',
        });
        expect(out).toEqual([]);
        expect(badAsnAdapter.getHealth().degraded).toBe(true);
        // Second poll retries because invalid response was not cached.
        await badAsnAdapter.fetchSignals({
          keywords: [],
          startDate: '2026-12-28T00:00:00Z',
          endDate: '2026-12-28T05:40:00Z',
        });
        expect(badCalls).toBe(2);
      }

      // Persistently failing ASNs are deprioritized so fresh ASNs still get resolved.
      const deprioCalls: string[] = [];
      const deprioAdapter = new IodaSignalAdapter({
        nowFn: fixedNowFn,
        maxAsnLookups: 1,
        http: new NetOpsHttpClient({
          nowFn: fixedNowFn,
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            const u = new URL(String(url));
            if (u.hostname === 'stat.ripe.net') {
              const asnNum = (u.searchParams.get('resource') ?? '').replace(/^AS/i, '');
              deprioCalls.push(asnNum);
              if (asnNum === '62001') return jsonResponse({ status: 'error', status_code: 500, data: {} });
              return jsonResponse({
                status: 'ok',
                status_code: 200,
                data: { located_resources: [{ resource: asnNum, location: 'DE' }] },
              });
            }
            if (u.searchParams.get('entityType') === 'country') return jsonResponse({ data: [] });
            return jsonResponse({
              data: ['62001', '62002'].map((code) => ({
                datasource: 'bgp',
                entity: { code, name: `AS${code}`, type: 'asn', attrs: {} },
                time: 1798435800,
                level: 'critical',
                value: 10,
                historyValue: 100,
              })),
            });
          }) as unknown as typeof fetch,
        }),
      });
      await deprioAdapter.fetchSignals({ keywords: [], startDate: '2026-12-28T00:00:00Z', endDate: '2026-12-28T05:40:00Z' });
      const deprioSecond = await deprioAdapter.fetchSignals({ keywords: [], startDate: '2026-12-28T00:00:00Z', endDate: '2026-12-28T05:40:00Z' });
      expect(deprioCalls).toEqual(['62001', '62002']);
      expect(deprioSecond).toHaveLength(1);
      expect(deprioSecond[0]?.metadata['asn']).toBe('62002');

      // pollBudgetMs bounds slow alert pagination and preserves already-fetched country alerts.
      const slowPageAdapter = new IodaSignalAdapter({
        nowFn: fixedNowFn,
        pollBudgetMs: 30,
        http: new NetOpsHttpClient({
          nowFn: fixedNowFn,
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
            const u = new URL(String(url));
            if (u.searchParams.get('entityType') === 'country') {
              return jsonResponse({ data: [frozenIodaAlerts[2]] });
            }
            return await new Promise<Response>((_, reject) => {
              init?.signal?.addEventListener('abort', () =>
                reject(new DOMException('budget', 'AbortError')),
              );
            });
          }) as unknown as typeof fetch,
        }),
      });
      const slowStart = Date.now();
      const slowRes = await slowPageAdapter.fetchSignals({
        keywords: [],
        startDate: '2026-12-28T00:00:00Z',
        endDate: '2026-12-28T05:40:00Z',
      });
      expect(Date.now() - slowStart).toBeLessThan(2000);
      expect(slowRes.map((s) => s.metadata['countryCode'])).toEqual(['CD']);
      expect(slowPageAdapter.getHealth().degraded).toBe(true);
      expect(slowPageAdapter.getHealth().lastError).toMatch(/poll budget/i);

      // Healthy backfill keeps degraded=false when >=1 ASN resolves before budget, and backgroundBackfill drains remainder.
      const backfillAsns = ['61001', '61002', '61003'];
      const backfillAdapter = new IodaSignalAdapter({
        nowFn: fixedNowFn,
        maxAsnLookups: 1,
        backgroundBackfill: true,
        http: new NetOpsHttpClient({
          nowFn: fixedNowFn,
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            const u = new URL(String(url));
            if (u.hostname === 'stat.ripe.net') {
              const asnNum = (u.searchParams.get('resource') ?? '').replace(/^AS/i, '');
              return jsonResponse({
                status: 'ok',
                status_code: 200,
                data: { located_resources: [{ resource: asnNum, location: 'DE' }] },
              });
            }
            if (u.searchParams.get('entityType') === 'country') return jsonResponse({ data: [] });
            return jsonResponse({
              data: backfillAsns.map((code) => ({
                datasource: 'bgp',
                entity: { code, name: `AS${code}`, type: 'asn', attrs: {} },
                time: 1798435800,
                level: 'critical',
                value: 10,
                historyValue: 100,
              })),
            });
          }) as unknown as typeof fetch,
        }),
      });
      const bfFirst = await backfillAdapter.fetchSignals({
        keywords: [],
        startDate: '2026-12-28T00:00:00Z',
        endDate: '2026-12-28T05:40:00Z',
      });
      expect(bfFirst).toHaveLength(1);
      expect(backfillAdapter.getHealth().degraded).toBe(false);
      expect(backfillAdapter.getHealth().backfillPending).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 40));
      // backfillPending clears automatically once background work finishes (before next poll).
      expect(backfillAdapter.getHealth().backfillPending).toBe(false);
      expect(backfillAdapter.getHealth().degraded).toBe(false);
      const bfSecond = await backfillAdapter.fetchSignals({
        keywords: [],
        startDate: '2026-12-28T00:00:00Z',
        endDate: '2026-12-28T05:40:00Z',
      });
      backfillAdapter.stopBackgroundBackfill();
      expect(bfSecond).toHaveLength(3);
      expect(backfillAdapter.getHealth().backfillPending).toBe(false);

      // Background backfill failure marks degraded=true, sets lastError, and clears backfillPending.
      const bfFailAdapter = new IodaSignalAdapter({
        nowFn: fixedNowFn,
        maxAsnLookups: 1,
        backgroundBackfill: true,
        http: new NetOpsHttpClient({
          nowFn: fixedNowFn,
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            const u = new URL(String(url));
            if (u.hostname === 'stat.ripe.net') {
              const asnNum = (u.searchParams.get('resource') ?? '').replace(/^AS/i, '');
              if (asnNum === '61012') return jsonResponse({}, 503);
              return jsonResponse({
                status: 'ok',
                status_code: 200,
                data: { located_resources: [{ resource: asnNum, location: 'DE' }] },
              });
            }
            if (u.searchParams.get('entityType') === 'country') return jsonResponse({ data: [] });
            return jsonResponse({
              data: ['61011', '61012'].map((code) => ({
                datasource: 'bgp',
                entity: { code, name: `AS${code}`, type: 'asn', attrs: {} },
                time: 1798435800,
                level: 'critical',
                value: 10,
                historyValue: 100,
              })),
            });
          }) as unknown as typeof fetch,
        }),
      });
      await bfFailAdapter.fetchSignals({
        keywords: [],
        startDate: '2026-12-28T00:00:00Z',
        endDate: '2026-12-28T05:40:00Z',
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
      bfFailAdapter.stopBackgroundBackfill();
      expect(bfFailAdapter.getHealth().backfillPending).toBe(false);
      expect(bfFailAdapter.getHealth().degraded).toBe(true);
      expect(bfFailAdapter.getHealth().lastError).toMatch(/503/);

      // Parent abort during ASN enrichment preserves already-located country alerts and marks health degraded.
      const enrichAbortController = new AbortController();
      const enrichAbortAdapter = new IodaSignalAdapter({
        nowFn: fixedNowFn,
        enrichmentBudgetMs: 5_000,
        http: new NetOpsHttpClient({
          nowFn: fixedNowFn,
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
            const u = new URL(String(url));
            if (u.hostname === 'stat.ripe.net') {
              enrichAbortController.abort();
              return await new Promise<Response>((_, reject) => {
                init?.signal?.addEventListener('abort', () =>
                  reject(new DOMException('aborted', 'AbortError')),
                );
              });
            }
            if (u.searchParams.get('entityType') === 'country') {
              return jsonResponse({ data: [frozenIodaAlerts[2]] });
            }
            return jsonResponse({ data: [frozenIodaAlerts[4]] });
          }) as unknown as typeof fetch,
        }),
      });
      const enrichAbortSignals = await enrichAbortAdapter.fetchSignals({
        keywords: [],
        startDate: '2026-12-28T00:00:00Z',
        endDate: '2026-12-28T05:40:00Z',
        signal: enrichAbortController.signal,
      });
      expect(enrichAbortSignals.map((s) => s.metadata['countryCode'])).toEqual(['CD']);
      expect(enrichAbortAdapter.getHealth().degraded).toBe(true);

      // Individual ASN TimeoutError before enrichment budget expires marks health degraded and continues.
      let timeoutAsnCalls = 0;
      const singleTimeoutAdapter = new IodaSignalAdapter({
        nowFn: fixedNowFn,
        enrichmentBudgetMs: 5_000,
        http: new NetOpsHttpClient({
          nowFn: fixedNowFn,
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            const u = new URL(String(url));
            if (u.hostname === 'stat.ripe.net') {
              timeoutAsnCalls += 1;
              const asnNum = (u.searchParams.get('resource') ?? '').replace(/^AS/i, '');
              if (timeoutAsnCalls === 1) {
                throw new DOMException('request timeout', 'TimeoutError');
              }
              return jsonResponse({
                status: 'ok',
                status_code: 200,
                data: { located_resources: [{ resource: asnNum, location: 'DE' }] },
              });
            }
            if (u.searchParams.get('entityType') === 'country') {
              return jsonResponse({ data: [] });
            }
            return jsonResponse({
              data: [
                frozenIodaAlerts[4],
                {
                  datasource: 'bgp',
                  entity: { code: '99998', name: 'AS99998', type: 'asn', attrs: {} },
                  time: 1798435800,
                  level: 'critical',
                  value: 10,
                  historyValue: 100,
                },
              ],
            });
          }) as unknown as typeof fetch,
        }),
      });
      const singleTimeoutSignals = await singleTimeoutAdapter.fetchSignals({
        keywords: [],
        startDate: '2026-12-28T00:00:00Z',
        endDate: '2026-12-28T05:40:00Z',
      });
      expect(timeoutAsnCalls).toBe(2);
      expect(singleTimeoutSignals.map((s) => s.metadata['countryCode'])).toEqual(['DE']);
      expect(singleTimeoutAdapter.getHealth().degraded).toBe(true);

      // Invalid/empty IODA attrs ({ country: '' } / { cc: 'ZZ' }) must fall through to RIPEstat enrichment.
      for (const badAttrs of [{ country: '' }, { cc: 'ZZ' }]) {
        const attrFallbackAdapter = new IodaSignalAdapter({
          nowFn: fixedNowFn,
          http: new NetOpsHttpClient({
            nowFn: fixedNowFn,
            rateLimiter: fastLimiter(),
            fetchFn: jest.fn(async (url: string | URL | Request) => {
              const u = new URL(String(url));
              if (u.hostname === 'stat.ripe.net') {
                return jsonResponse({
                  status: 'ok',
                  status_code: 200,
                  data: { located_resources: [{ resource: '61001', location: 'CA' }] },
                });
              }
              if (u.searchParams.get('entityType') === 'country') return jsonResponse({ data: [] });
              return jsonResponse({
                data: [
                  {
                    datasource: 'bgp',
                    entity: { code: '61001', name: 'AS61001', type: 'asn', attrs: badAttrs },
                    time: 1798435800,
                    level: 'critical',
                    value: 10,
                    historyValue: 100,
                  },
                ],
              });
            }) as unknown as typeof fetch,
          }),
        });
        const attrOut = await attrFallbackAdapter.fetchSignals({
          keywords: [],
          startDate: '2026-12-28T00:00:00Z',
          endDate: '2026-12-28T05:40:00Z',
        });
        expect(attrOut).toHaveLength(1);
        expect(attrOut[0]?.metadata['countryCode']).toBe('CA');
        expect(attrFallbackAdapter.getHealth().unlocatedCount).toBe(0);
        expect(attrFallbackAdapter.getHealth().degraded).toBe(false);
      }

      // Official RIR regional codes EU and AP stay healthy and use the 1h negative cache.
      const regionalCalls: string[] = [];
      const regionalAdapter = new IodaSignalAdapter({
        nowFn: fixedNowFn,
        http: new NetOpsHttpClient({
          nowFn: fixedNowFn,
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            const u = new URL(String(url));
            if (u.hostname === 'stat.ripe.net') {
              const asnNum = (u.searchParams.get('resource') ?? '').replace(/^AS/i, '');
              regionalCalls.push(asnNum);
              const loc = asnNum === '248' ? 'EU' : 'AP';
              return jsonResponse({
                status: 'ok',
                status_code: 200,
                data: { located_resources: [{ resource: asnNum, location: loc }] },
              });
            }
            if (u.searchParams.get('entityType') === 'country') return jsonResponse({ data: [] });
            return jsonResponse({
              data: ['248', '136209'].map((code) => ({
                datasource: 'bgp',
                entity: { code, name: `AS${code}`, type: 'asn', attrs: {} },
                time: 1798435800,
                level: 'critical',
                value: 10,
                historyValue: 100,
              })),
            });
          }) as unknown as typeof fetch,
        }),
      });
      for (let i = 0; i < 4; i++) {
        const regOut = await regionalAdapter.fetchSignals({
          keywords: [],
          startDate: '2026-12-28T00:00:00Z',
          endDate: '2026-12-28T05:40:00Z',
        });
        expect(regOut).toEqual([]);
        expect(regionalAdapter.getHealth().degraded).toBe(false);
        expect(regionalAdapter.getHealth().unlocatedCount).toBe(2);
      }
      expect(regionalCalls.sort()).toEqual(['136209', '248']);

      // Live RIPEstat empty location "" (e.g. AS1017) stays healthy and uses the 1h negative cache across 4 polls.
      const emptyLocCalls: string[] = [];
      const emptyLocAdapter = new IodaSignalAdapter({
        nowFn: fixedNowFn,
        http: new NetOpsHttpClient({
          nowFn: fixedNowFn,
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            const u = new URL(String(url));
            if (u.hostname === 'stat.ripe.net') {
              const asnNum = (u.searchParams.get('resource') ?? '').replace(/^AS/i, '');
              emptyLocCalls.push(asnNum);
              const loc = asnNum === '1017' ? '' : 'DE';
              return jsonResponse({
                status: 'ok',
                status_code: 200,
                data: { located_resources: [{ resource: asnNum, location: loc }] },
              });
            }
            if (u.searchParams.get('entityType') === 'country') return jsonResponse({ data: [] });
            return jsonResponse({
              data: ['1017', '61001'].map((code) => ({
                datasource: 'bgp',
                entity: { code, name: `AS${code}`, type: 'asn', attrs: {} },
                time: 1798435800,
                level: 'critical',
                value: 10,
                historyValue: 100,
              })),
            });
          }) as unknown as typeof fetch,
        }),
      });
      for (let i = 0; i < 4; i++) {
        const out = await emptyLocAdapter.fetchSignals({
          keywords: [],
          startDate: '2026-12-28T00:00:00Z',
          endDate: '2026-12-28T05:40:00Z',
        });
        expect(out.map((s) => s.metadata['asn'])).toEqual(['61001']);
        expect(emptyLocAdapter.getHealth().degraded).toBe(false);
        expect(emptyLocAdapter.getHealth().unlocatedCount).toBe(1);
      }
      expect(emptyLocCalls.filter((a) => a === '1017')).toHaveLength(1);

      // Missing or non-string location remains rejected as malformed.
      for (const badLoc of [undefined, 42]) {
        const badLocAdapter = new IodaSignalAdapter({
          nowFn: fixedNowFn,
          http: new NetOpsHttpClient({
            nowFn: fixedNowFn,
            rateLimiter: fastLimiter(),
            fetchFn: jest.fn(async (url: string | URL | Request) => {
              const u = new URL(String(url));
              if (u.hostname === 'stat.ripe.net') {
                return jsonResponse({
                  status: 'ok',
                  status_code: 200,
                  data: { located_resources: [{ resource: '61002', location: badLoc }] },
                });
              }
              if (u.searchParams.get('entityType') === 'country') return jsonResponse({ data: [] });
              return jsonResponse({
                data: [
                  {
                    datasource: 'bgp',
                    entity: { code: '61002', name: 'AS61002', type: 'asn', attrs: {} },
                    time: 1798435800,
                    level: 'critical',
                    value: 10,
                    historyValue: 100,
                  },
                ],
              });
            }) as unknown as typeof fetch,
          }),
        });
        expect(
          await badLocAdapter.fetchSignals({
            keywords: [],
            startDate: '2026-12-28T00:00:00Z',
            endDate: '2026-12-28T05:40:00Z',
          }),
        ).toEqual([]);
        expect(badLocAdapter.getHealth().degraded).toBe(true);
      }

      // Already-cached background backfill batch must never permanently lock backfillInFlight.
      let cachedBatchPoll = 0;
      let syncLockNow = Date.parse('2026-12-28T05:40:00.000Z');
      const syncLockFetchedAsns: string[] = [];
      const syncLockAdapter: IodaSignalAdapter = new IodaSignalAdapter({
        maxAsnLookups: 1,
        backgroundBackfill: true,
        nowFn: () => syncLockNow,
        http: new NetOpsHttpClient({
          nowFn: () => syncLockNow,
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            const u = new URL(String(url));
            if (u.hostname === 'stat.ripe.net') {
              const asnNum = (u.searchParams.get('resource') ?? '').replace(/^AS/i, '');
              syncLockFetchedAsns.push(asnNum);
              if (asnNum === '64001') {
                // Simulate an overlapping backfill resolving 64002 before Poll 1 launches its own backfill.
                (
                  syncLockAdapter as unknown as {
                    rememberAsnCountry: (asn: string, cc: string | null, ms: number) => void;
                  }
                ).rememberAsnCountry('64002', 'DE', syncLockNow);
              }
              return jsonResponse({
                status: 'ok',
                status_code: 200,
                data: { located_resources: [{ resource: asnNum, location: 'DE' }] },
              });
            }
            if (u.searchParams.get('entityType') === 'country') return jsonResponse({ data: [] });
            const list = cachedBatchPoll === 0 ? ['64001', '64002'] : ['64001', '64003', '64004'];
            return jsonResponse({
              data: list.map((code) => ({
                datasource: 'bgp',
                entity: { code, name: `AS${code}`, type: 'asn', attrs: {} },
                time: 1798435800,
                level: 'critical',
                value: 10,
                historyValue: 100,
              })),
            });
          }) as unknown as typeof fetch,
        }),
      });
      await syncLockAdapter.fetchSignals({
        keywords: [],
        startDate: '2026-12-28T00:00:00Z',
        endDate: '2026-12-28T05:40:00Z',
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(syncLockAdapter.getHealth().backfillPending).toBe(false);
      cachedBatchPoll = 1;
      syncLockNow += 10 * 60 * 1000;
      await syncLockAdapter.fetchSignals({
        keywords: [],
        startDate: '2026-12-28T00:10:00Z',
        endDate: '2026-12-28T05:50:00Z',
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
      // Verify Poll 2's background backfill actually ran and cleared backfillPending BEFORE Poll 3 runs.
      expect(syncLockAdapter.getHealth().backfillPending).toBe(false);
      expect(syncLockFetchedAsns).toContain('64004');
      syncLockNow += 10 * 60 * 1000;
      const syncLockFinal = await syncLockAdapter.fetchSignals({
        keywords: [],
        startDate: '2026-12-28T00:20:00Z',
        endDate: '2026-12-28T06:00:00Z',
      });
      syncLockAdapter.stopBackgroundBackfill();
      expect(syncLockAdapter.getHealth().backfillPending).toBe(false);
      expect(syncLockFinal.map((s) => s.metadata['asn']).sort()).toEqual(['64001', '64003', '64004']);

      // Background backfill failure must call markAsnFailed so fresh ASNs take precedence on next poll.
      const bgDeprioCalls: string[] = [];
      let bgDeprioPoll = 0;
      let bgDeprioNow = Date.parse('2026-12-28T05:40:00.000Z');
      const bgDeprioAdapter = new IodaSignalAdapter({
        maxAsnLookups: 1,
        backgroundBackfill: true,
        nowFn: () => bgDeprioNow,
        http: new NetOpsHttpClient({
          nowFn: () => bgDeprioNow,
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            const u = new URL(String(url));
            if (u.hostname === 'stat.ripe.net') {
              const asnNum = (u.searchParams.get('resource') ?? '').replace(/^AS/i, '');
              bgDeprioCalls.push(asnNum);
              if (asnNum === '63002') {
                return jsonResponse({ status: 'error', status_code: 500, data: {} });
              }
              return jsonResponse({
                status: 'ok',
                status_code: 200,
                data: { located_resources: [{ resource: asnNum, location: 'DE' }] },
              });
            }
            if (u.searchParams.get('entityType') === 'country') return jsonResponse({ data: [] });
            const list = bgDeprioPoll === 0 ? ['63001', '63002'] : ['63002', '63003'];
            return jsonResponse({
              data: list.map((code) => ({
                datasource: 'bgp',
                entity: { code, name: `AS${code}`, type: 'asn', attrs: {} },
                time: 1798435800,
                level: 'critical',
                value: 10,
                historyValue: 100,
              })),
            });
          }) as unknown as typeof fetch,
        }),
      });
      await bgDeprioAdapter.fetchSignals({
        keywords: [],
        startDate: '2026-12-28T00:00:00Z',
        endDate: '2026-12-28T05:40:00Z',
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
      bgDeprioPoll = 1;
      bgDeprioNow += 10 * 60 * 1000;
      const bgDeprioSecond = await bgDeprioAdapter.fetchSignals({
        keywords: [],
        startDate: '2026-12-28T00:10:00Z',
        endDate: '2026-12-28T05:50:00Z',
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
      bgDeprioAdapter.stopBackgroundBackfill();
      expect(bgDeprioCalls.slice(0, 3)).toEqual(['63001', '63002', '63003']);
      expect(bgDeprioSecond.map((s) => s.metadata['asn'])).toEqual(['63003']);
    });
  });

  describe('Cloudflare Radar SignalAdapter', () => {
    it('degrades cleanly to unavailable with zero fetch calls when token is unset or whitespace', async () => {
      delete process.env['CLOUDFLARE_RADAR_API_TOKEN'];
      const fetchFn = jest.fn() as unknown as typeof fetch;
      const cfFixtureNow = () => Date.parse('2026-12-28T05:40:00.000Z');
      const adapter = new CloudflareRadarSignalAdapter({
        nowFn: cfFixtureNow,
        http: new NetOpsHttpClient({ nowFn: cfFixtureNow, fetchFn, rateLimiter: fastLimiter() }),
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

      // Configured adapter aborted before start marks health degraded.
      const configured = new CloudflareRadarSignalAdapter({
        nowFn: fixedNowFn,
        getToken: () => 'cf-secret-token-xyz123',
        http: new NetOpsHttpClient({ nowFn: fixedNowFn, fetchFn, rateLimiter: fastLimiter() }),
      });
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(
        configured.fetchSignals({
          keywords: [],
          startDate: '2026-12-27T00:00:00Z',
          endDate: '2026-12-28T00:00:00Z',
          signal: preAborted.signal,
        }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(configured.getHealth().degraded).toBe(true);
    });

    it('maps documented singular location.code, AS anomaly type, and multi-country outages', () => {
      const outages = mapCloudflareOutages(
        [
          {
            id: 'ann-multi',
            description: 'Regional fiber cut across East Africa.',
            startDate: '2026-12-28T01:00:00Z',
            locationsDetails: [
              { code: 'KE', name: 'Kenya' },
              { code: 'TZ', name: 'Tanzania' },
              { code: 'UG', name: 'Uganda' },
            ],
            outage: { outageType: 'REGIONAL', outageCause: 'CABLE_CUT' },
          },
          {
            id: 'ann-asn-only',
            startDate: '2026-12-28T01:30:00Z',
            asnsDetails: [{ asn: '5384', name: 'EMIRATES-INTERNET', location: { code: 'AE', name: 'United Arab Emirates' } }],
            outage: { outageType: 'NETWORK' },
          },
        ],
        '2026-12-28T05:40:00.000Z',
      );
      expect(outages).toHaveLength(4);
      expect(outages.map((o) => o.metadata['countryCode'])).toEqual(['KE', 'TZ', 'UG', 'AE']);
      expect(new Set(outages.map((o) => o.id)).size).toBe(4);
      for (const o of outages) {
        expect(validateTelemetryProvenance(o.metadata['provenance']).ok).toBe(true);
      }

      const anomalies = mapCloudflareAnomalies(
        [
          {
            uuid: 'anom-as-1',
            startDate: '2026-12-28T02:00:00Z',
            status: 'VERIFIED',
            type: 'AS',
            asnDetails: {
              asn: '5384',
              name: 'EMIRATES-INTERNET',
              location: { code: 'AE', name: 'United Arab Emirates' },
            },
          },
        ],
        '2026-12-28T05:40:00.000Z',
      );
      expect(anomalies).toHaveLength(1);
      expect(anomalies[0]?.metadata['countryCode']).toBe('AE');
      expect(anomalies[0]?.metadata['asn']).toBe('5384');
      expect(validateTelemetryProvenance(anomalies[0]?.metadata['provenance']).ok).toBe(true);

      // Round 34: multi-country outages attribute ASNs per matching country rather than copying the first ASN (Codex P2-7).
      const multiPerCountry = mapCloudflareOutages(
        [
          {
            id: 'multi-asn-match',
            startDate: '2026-01-01T00:00:00.000Z',
            locations: ['US', 'DE'],
            asnsDetails: [
              { asn: 13335, name: 'Cloudflare', location: { code: 'US' } },
              { asn: 3320, name: 'DTAG', location: { code: 'DE' } },
            ],
          },
          {
            id: 'multi-asn-partial',
            startDate: '2026-01-01T00:00:00.000Z',
            locations: ['US', 'DE'],
            asnsDetails: [{ asn: 13335, name: 'Cloudflare', location: { code: 'US' } }],
          },
          {
            id: 'multi-asn-unattributed',
            startDate: '2026-01-01T00:00:00.000Z',
            locations: ['US', 'DE'],
            asnsDetails: [{ asn: 64512, name: 'Unlocated Net' }],
          },
          {
            id: 'single-country-unlocated',
            startDate: '2026-01-01T00:00:00.000Z',
            locations: ['DE'],
            asnsDetails: [{ asn: 3320, name: 'DTAG' }],
          },
        ],
        '2026-01-01T00:10:00.000Z',
      );
      const matchUs = multiPerCountry.find((s) => s.id === 'cf-outage-multi-asn-match-US')!;
      const matchDe = multiPerCountry.find((s) => s.id === 'cf-outage-multi-asn-match-DE')!;
      expect(matchUs.metadata['asn']).toBe('13335');
      expect(matchUs.metadata['place']).toContain('Cloudflare (AS13335');
      expect(matchDe.metadata['asn']).toBe('3320');
      expect(matchDe.metadata['place']).toContain('DTAG (AS3320');

      const partialUs = multiPerCountry.find((s) => s.id === 'cf-outage-multi-asn-partial-US')!;
      const partialDe = multiPerCountry.find((s) => s.id === 'cf-outage-multi-asn-partial-DE')!;
      expect(partialUs.metadata['asn']).toBe('13335');
      expect(partialDe.metadata['asn']).toBeUndefined();
      expect(partialDe.metadata['place']).toBe('Germany');

      const unattrUs = multiPerCountry.find((s) => s.id === 'cf-outage-multi-asn-unattributed-US')!;
      const unattrDe = multiPerCountry.find((s) => s.id === 'cf-outage-multi-asn-unattributed-DE')!;
      expect(unattrUs.metadata['asn']).toBeUndefined();
      expect(unattrDe.metadata['asn']).toBeUndefined();

      const singleDe = multiPerCountry.find((s) => s.id === 'cf-outage-single-country-unlocated-DE')!;
      expect(singleDe.metadata['asn']).toBe('3320');
      expect(singleDe.metadata['place']).toContain('DTAG (AS3320');

      // Round 35: duplicate ASN detail entries merge location/name regardless of order (Codex P2-2),
      // and repeated ASNs across multiple countries retain every explicit country (Claude P2-3).
      const mergedAsns = mapCloudflareOutages(
        [
          {
            id: 'dup-unlocated-first',
            startDate: '2026-01-01T00:00:00Z',
            asnsDetails: [
              { asn: 64512 },
              { asn: 64512, name: 'Example', location: { code: 'DE' } },
            ],
          },
          {
            id: 'dup-located-first',
            startDate: '2026-01-01T00:00:00Z',
            asnsDetails: [
              { asn: 64512, name: 'Example', location: { code: 'DE' } },
              { asn: 64512 },
            ],
          },
          {
            id: 'dup-override-inferred',
            startDate: '2026-01-01T00:00:00Z',
            asnsDetails: [
              { asn: 13335 },
              { asn: 13335, name: 'CF', location: { code: 'DE' } },
            ],
          },
          {
            id: 'multi-country-same-asn-explicit',
            startDate: '2026-01-01T00:00:00Z',
            locations: ['US', 'DE'],
            asnsDetails: [
              { asn: 13335, name: 'CF', location: { code: 'US' } },
              { asn: 13335, name: 'CF', location: { code: 'DE' } },
            ],
          },
          {
            id: 'multi-country-same-asn-implicit',
            startDate: '2026-01-01T00:00:00Z',
            asnsDetails: [
              { asn: 13335, name: 'CF', location: { code: 'US' } },
              { asn: 13335, name: 'CF', location: { code: 'DE' } },
            ],
          },
        ],
        '2026-01-01T00:10:00.000Z',
      );
      for (const id of ['cf-outage-dup-unlocated-first-DE', 'cf-outage-dup-located-first-DE']) {
        const s = mergedAsns.find((x) => x.id === id)!;
        expect(s.metadata['countryCode']).toBe('DE');
        expect(s.metadata['asn']).toBe('64512');
        expect(s.metadata['place']).toContain('Example (AS64512');
      }
      const overridden = mergedAsns.find((x) => x.id === 'cf-outage-dup-override-inferred-DE')!;
      expect(overridden.metadata['countryCode']).toBe('DE');
      expect(overridden.metadata['asn']).toBe('13335');
      expect(overridden.metadata['place']).toContain('CF (AS13335');

      for (const prefix of ['cf-outage-multi-country-same-asn-explicit', 'cf-outage-multi-country-same-asn-implicit']) {
        const us = mergedAsns.find((x) => x.id === `${prefix}-US`)!;
        const de = mergedAsns.find((x) => x.id === `${prefix}-DE`)!;
        expect(us.metadata['asn']).toBe('13335');
        expect(us.metadata['place']).toContain('CF (AS13335');
        expect(de.metadata['asn']).toBe('13335');
        expect(de.metadata['place']).toContain('CF (AS13335');
      }

      // Round 36: preserve original asnsDetails order and never fall back to a foreign explicit-location ASN (Claude P2-2).
      const singleCountryOrder = mapCloudflareOutages(
        [
          {
            id: 'ir-local-first',
            startDate: '2026-01-01T00:00:00Z',
            locations: ['IR'],
            asnsDetails: [
              { asn: 64512, name: 'Local ISP' },
              { asn: 3320, name: 'DTAG', location: { code: 'DE' } },
            ],
          },
          {
            id: 'ir-foreign-first',
            startDate: '2026-01-01T00:00:00Z',
            locations: ['IR'],
            asnsDetails: [
              { asn: 3320, name: 'DTAG', location: { code: 'DE' } },
              { asn: 64512, name: 'Local ISP' },
            ],
          },
          {
            id: 'ir-only-foreign',
            startDate: '2026-01-01T00:00:00Z',
            locations: ['IR'],
            asnsDetails: [{ asn: 3320, name: 'DTAG', location: { code: 'DE' } }],
          },
        ],
        '2026-01-01T00:10:00.000Z',
      );
      for (const id of ['cf-outage-ir-local-first-IR', 'cf-outage-ir-foreign-first-IR']) {
        const s = singleCountryOrder.find((x) => x.id === id)!;
        expect(s.metadata['asn']).toBe('64512');
        expect(s.metadata['place']).toBe('Local ISP (AS64512, Iran)');
      }
      const onlyForeign = singleCountryOrder.find((x) => x.id === 'cf-outage-ir-only-foreign-IR')!;
      expect(onlyForeign.metadata['asn']).toBeUndefined();
      expect(onlyForeign.metadata['place']).toBe('Iran');

      // Round 37: 4-tier ASN selection (explicit match > inferred match > unlocated > inferred-foreign) (Claude P2-4).
      const tieredOrder = mapCloudflareOutages(
        [
          {
            id: 'de-explicit-beats-inferred',
            startDate: '2026-01-01T00:00:00Z',
            locations: ['DE'],
            asnsDetails: [
              { asn: 3320, name: 'DTAG' },
              { asn: 64512, name: 'Explicit DE', location: { code: 'DE' } },
            ],
          },
          {
            id: 'ir-unlocated-beats-inferred-foreign',
            startDate: '2026-01-01T00:00:00Z',
            locations: ['IR'],
            asnsDetails: [
              { asn: 3320, name: 'DTAG' },
              { asn: 64512, name: 'Local ISP' },
            ],
          },
        ],
        '2026-01-01T00:10:00.000Z',
      );
      const deExplicit = tieredOrder.find((x) => x.id === 'cf-outage-de-explicit-beats-inferred-DE')!;
      expect(deExplicit.metadata['asn']).toBe('64512');
      expect(deExplicit.metadata['place']).toBe('Explicit DE (AS64512, Germany)');
      const irUnlocated = tieredOrder.find((x) => x.id === 'cf-outage-ir-unlocated-beats-inferred-foreign-IR')!;
      expect(irUnlocated.metadata['asn']).toBe('64512');
      expect(irUnlocated.metadata['place']).toBe('Local ISP (AS64512, Iran)');

      // Round 38: blank location.code does not mask a valid location.alpha2 (Codex P2-9).
      const blankCodeOrder = mapCloudflareOutages(
        [
          {
            id: 'ir-blank-code-alpha2-fr',
            startDate: '2026-01-01T00:00:00Z',
            locations: ['IR'],
            asnsDetails: [{ asn: 3320, name: 'Test', location: { code: '', alpha2: 'FR' } }],
          },
          {
            id: 'de-fr-blank-code-alpha2-fr',
            startDate: '2026-01-01T00:00:00Z',
            locations: ['DE', 'FR'],
            asnsDetails: [{ asn: 3320, name: 'Test', location: { code: '', alpha2: 'FR' } }],
          },
        ],
        '2026-01-01T00:10:00.000Z',
      );
      const irBlank = blankCodeOrder.find((x) => x.id === 'cf-outage-ir-blank-code-alpha2-fr-IR')!;
      expect(irBlank.metadata['asn']).toBeUndefined();
      expect(irBlank.metadata['place']).toBe('Iran');
      const deBlank = blankCodeOrder.find((x) => x.id === 'cf-outage-de-fr-blank-code-alpha2-fr-DE')!;
      expect(deBlank.metadata['asn']).toBeUndefined();
      const frBlank = blankCodeOrder.find((x) => x.id === 'cf-outage-de-fr-blank-code-alpha2-fr-FR')!;
      expect(frBlank.metadata['asn']).toBe('3320');
      expect(frBlank.metadata['place']).toBe('Test (AS3320, France)');

      // Round 39: singular location resolves completely before plural locations fallback (Codex P2-9, Claude P2-6).
      const singularWinsOrder = mapCloudflareOutages(
        [
          {
            id: 'de-fr-singular-name-france',
            startDate: '2026-01-01T00:00:00Z',
            locations: ['DE', 'FR'],
            asnsDetails: [
              { asn: 3320, name: 'Test', location: { name: 'France' }, locations: { code: 'DE' } },
            ],
          },
          {
            id: 'de-only-singular-name-france',
            startDate: '2026-01-01T00:00:00Z',
            locations: ['DE'],
            asnsDetails: [
              { asn: 3320, name: 'Test', location: { name: 'France' }, locations: { code: 'DE' } },
            ],
          },
          {
            id: 'ir-only-singular-name-iran',
            startDate: '2026-01-01T00:00:00Z',
            locations: ['IR'],
            asnsDetails: [
              { asn: 64512, name: 'T', location: { name: 'Iran' }, locations: { code: 'FR' } },
            ],
          },
          {
            id: 'ir-fr-singular-name-iran',
            startDate: '2026-01-01T00:00:00Z',
            locations: ['IR', 'FR'],
            asnsDetails: [
              { asn: 64512, name: 'T', location: { name: 'Iran' }, locations: { code: 'FR' } },
            ],
          },
        ],
        '2026-01-01T00:10:00.000Z',
      );
      expect(singularWinsOrder.find((x) => x.id === 'cf-outage-de-fr-singular-name-france-DE')!.metadata['asn']).toBeUndefined();
      expect(singularWinsOrder.find((x) => x.id === 'cf-outage-de-fr-singular-name-france-FR')!.metadata['asn']).toBe('3320');
      expect(singularWinsOrder.find((x) => x.id === 'cf-outage-de-only-singular-name-france-DE')!.metadata['asn']).toBeUndefined();
      expect(singularWinsOrder.find((x) => x.id === 'cf-outage-ir-only-singular-name-iran-IR')!.metadata['asn']).toBe('64512');
      expect(singularWinsOrder.find((x) => x.id === 'cf-outage-ir-fr-singular-name-iran-IR')!.metadata['asn']).toBe('64512');
      expect(singularWinsOrder.find((x) => x.id === 'cf-outage-ir-fr-singular-name-iran-FR')!.metadata['asn']).toBeUndefined();

      const singularWinsAnom = mapCloudflareAnomalies(
        [
          {
            uuid: 'anom-singular-name-iran',
            startDate: '2026-01-01T00:00:00Z',
            status: 'VERIFIED',
            type: 'AS',
            asnDetails: {
              asn: 64512,
              name: 'T',
              location: { name: 'Iran' },
              locations: { code: 'FR' },
            },
          },
        ],
        '2026-01-01T00:10:00.000Z',
      );
      expect(singularWinsAnom).toHaveLength(1);
      expect(singularWinsAnom[0]?.metadata['countryCode']).toBe('IR');

      // Round 40: LOCATION anomalies exclude explicitly foreign ASNs and prioritize target country (Codex P2-8, Claude P2-5).
      const anomalyForeignExcluded = mapCloudflareAnomalies(
        [
          {
            uuid: 'anom-loc-de-foreign-fr',
            type: 'LOCATION',
            status: 'VERIFIED',
            startDate: '2026-01-01T00:00:00Z',
            locationDetails: { code: 'DE', name: 'Germany' },
            asnDetails: {
              asn: 3320,
              name: 'Test',
              location: { name: 'France' },
              locations: { code: 'DE' },
            },
          },
          {
            uuid: 'anom-loc-name-iran-foreign-fr',
            type: 'LOCATION',
            status: 'VERIFIED',
            startDate: '2026-01-01T00:00:00Z',
            locationDetails: { name: 'Iran' },
            asnDetails: {
              asn: 3215,
              name: 'T',
              location: { code: 'FR' },
            },
          },
          {
            uuid: 'anom-loc-code-ir-foreign-fr',
            type: 'LOCATION',
            status: 'VERIFIED',
            startDate: '2026-01-01T00:00:00Z',
            locationDetails: { code: 'IR' },
            asnDetails: {
              asn: 3215,
              name: 'T',
              location: { code: 'FR' },
            },
          },
        ],
        '2026-01-01T00:10:00.000Z',
      );
      const aDe = anomalyForeignExcluded.find((x) => x.id === 'cf-anomaly-anom-loc-de-foreign-fr')!;
      expect(aDe.metadata['countryCode']).toBe('DE');
      expect(aDe.metadata['place']).toBe('Germany');
      expect(aDe.metadata['asn']).toBeUndefined();
      const aIrName = anomalyForeignExcluded.find((x) => x.id === 'cf-anomaly-anom-loc-name-iran-foreign-fr')!;
      expect(aIrName.metadata['countryCode']).toBe('IR');
      expect(aIrName.metadata['place']).toBe('Iran');
      expect(aIrName.metadata['asn']).toBeUndefined();
      const aIrCode = anomalyForeignExcluded.find((x) => x.id === 'cf-anomaly-anom-loc-code-ir-foreign-fr')!;
      expect(aIrCode.metadata['countryCode']).toBe('IR');
      expect(aIrCode.metadata['place']).toBe('Iran');
      expect(aIrCode.metadata['asn']).toBeUndefined();

      // Round 41: keep ASN on AS anomalies (Claude P2-5), avoid conflicting locName (Codex P2-11), preserve non-country sub-regions.
      const round41Anomalies = mapCloudflareAnomalies(
        [
          {
            type: 'AS',
            status: 'VERIFIED',
            startDate: '2026-01-01T00:00:00Z',
            locationDetails: { code: 'DE', name: 'Germany' },
            asnDetails: { asn: 13335, name: 'Cloudflare', location: { code: 'US' } },
          },
          {
            type: 'AS',
            status: 'VERIFIED',
            startDate: '2026-01-01T00:00:00Z',
            locationDetails: { code: 'DE', name: 'Germany' },
            asnDetails: { asn: 15169, name: 'Google', location: { code: 'US' } },
          },
          {
            uuid: 'anom-loc-de-bad-name-fr',
            type: 'LOCATION',
            status: 'VERIFIED',
            startDate: '2026-01-01T00:00:00Z',
            locationDetails: { code: 'DE', name: 'France' },
            asnDetails: { asn: 3215, name: 'Orange', location: { code: 'FR' } },
          },
          {
            uuid: 'anom-as-de-bad-name-fr',
            type: 'AS',
            status: 'VERIFIED',
            startDate: '2026-01-01T00:00:00Z',
            locationDetails: { code: 'DE', name: 'France' },
            asnDetails: { asn: 3215, location: { code: 'FR' } },
          },
          {
            uuid: 'anom-loc-ir-tehran',
            type: 'LOCATION',
            status: 'VERIFIED',
            startDate: '2026-01-01T00:00:00Z',
            locationDetails: { code: 'IR', name: 'Tehran' },
          },
        ],
        '2026-01-01T00:10:00.000Z',
      );
      const r41As1 = round41Anomalies.find((x) => x.metadata['asn'] === '13335')!;
      const r41As2 = round41Anomalies.find((x) => x.metadata['asn'] === '15169')!;
      expect(r41As1.metadata['countryCode']).toBe('DE');
      expect(r41As1.metadata['place']).toBe('Cloudflare (AS13335, Germany)');
      expect(r41As1.id).not.toBe(r41As2.id);
      const r41BadLoc = round41Anomalies.find((x) => x.id === 'cf-anomaly-anom-loc-de-bad-name-fr')!;
      expect(r41BadLoc.metadata['countryCode']).toBe('DE');
      expect(r41BadLoc.metadata['asn']).toBeUndefined();
      expect(r41BadLoc.metadata['place']).toBe('Germany');
      expect(r41BadLoc.title).toContain('Germany');
      expect(r41BadLoc.title).not.toContain('France');
      expect(r41BadLoc.description).toContain('Germany');
      expect(r41BadLoc.description).not.toContain('France');
      const r41BadAs = round41Anomalies.find((x) => x.id === 'cf-anomaly-anom-as-de-bad-name-fr')!;
      expect(r41BadAs.metadata['countryCode']).toBe('DE');
      expect(r41BadAs.metadata['asn']).toBe('3215');
      expect(r41BadAs.metadata['place']).toBe('Germany');
      expect(r41BadAs.title).toContain('Germany');
      expect(r41BadAs.title).not.toContain('France');
      expect(r41BadAs.description).toContain('Germany');
      expect(r41BadAs.description).not.toContain('France');
      const r41Tehran = round41Anomalies.find((x) => x.id === 'cf-anomaly-anom-loc-ir-tehran')!;
      expect(r41Tehran.metadata['countryCode']).toBe('IR');
      expect(r41Tehran.metadata['place']).toBe('Tehran');

      // Round 42: UUID-less anomalies sharing country, ASN, and timestamp keep distinct fallback IDs across types (Codex P2-6).
      const round42FallbackIds = mapCloudflareAnomalies(
        [
          {
            type: 'AS',
            status: 'VERIFIED',
            startDate: '2026-01-01T00:00:00Z',
            locationDetails: { code: 'DE' },
            asnDetails: { asn: 13335, location: { code: 'US' } },
          },
          {
            type: 'LOCATION',
            status: 'VERIFIED',
            startDate: '2026-01-01T00:00:00Z',
            locationDetails: { code: 'DE' },
            asnDetails: { asn: 13335 },
          },
        ],
        '2026-01-01T00:10:00.000Z',
      );
      expect(round42FallbackIds).toHaveLength(2);
      expect(round42FallbackIds[0]?.id).toBe('cf-anomaly-as-DE-13335-2026-01-01T00:00:00.000Z');
      expect(round42FallbackIds[1]?.id).toBe('cf-anomaly-location-DE-13335-2026-01-01T00:00:00.000Z');

      // Round 43: UUID-less LOCATION anomalies distinguish subnational names and excluded foreign ASNs (Codex P2-7, Claude P2-7).
      const round43FallbackIds = mapCloudflareAnomalies(
        [
          {
            type: 'LOCATION',
            status: 'VERIFIED',
            startDate: '2026-01-01T00:00:00Z',
            locationDetails: { code: 'IR', name: 'Tehran' },
          },
          {
            type: 'LOCATION',
            status: 'VERIFIED',
            startDate: '2026-01-01T00:00:00Z',
            locationDetails: { code: 'IR', name: 'Shiraz' },
          },
          {
            type: 'LOCATION',
            status: 'VERIFIED',
            startDate: '2026-01-01T00:00:00Z',
            locationDetails: { code: 'DE', name: 'Germany' },
            asnDetails: { asn: 13335, name: 'Cloudflare', location: { code: 'US' } },
          },
          {
            type: 'LOCATION',
            status: 'VERIFIED',
            startDate: '2026-01-01T00:00:00Z',
            locationDetails: { code: 'DE', name: 'Germany' },
            asnDetails: { asn: 15169, name: 'Google', location: { code: 'US' } },
          },
        ],
        '2026-01-01T00:10:00.000Z',
      );
      expect(round43FallbackIds).toHaveLength(4);
      expect(round43FallbackIds[0]?.id).toBe('cf-anomaly-location-IR-tehran-loc-2026-01-01T00:00:00.000Z');
      expect(round43FallbackIds[1]?.id).toBe('cf-anomaly-location-IR-shiraz-loc-2026-01-01T00:00:00.000Z');
      expect(round43FallbackIds[2]?.id).toBe('cf-anomaly-location-DE-rawas13335-2026-01-01T00:00:00.000Z');
      expect(round43FallbackIds[3]?.id).toBe('cf-anomaly-location-DE-rawas15169-2026-01-01T00:00:00.000Z');
      expect(round43FallbackIds[2]?.metadata['asn']).toBeUndefined();
      expect(round43FallbackIds[3]?.metadata['asn']).toBeUndefined();

      // Round 44: mixed-script location names must produce distinct fallback IDs (Codex P2-5, Claude non-blocking #1).
      const round44MixedScriptIds = mapCloudflareAnomalies(
        [
          {
            type: 'LOCATION',
            status: 'VERIFIED',
            startDate: '2026-01-01T00:00:00Z',
            locationDetails: { code: 'JP', name: '大阪府 (JP)' },
          },
          {
            type: 'LOCATION',
            status: 'VERIFIED',
            startDate: '2026-01-01T00:00:00Z',
            locationDetails: { code: 'JP', name: '東京都 (JP)' },
          },
          {
            type: 'LOCATION',
            status: 'VERIFIED',
            startDate: '2026-01-01T00:00:00Z',
            locationDetails: { code: 'JP', name: '東京 1' },
          },
          {
            type: 'LOCATION',
            status: 'VERIFIED',
            startDate: '2026-01-01T00:00:00Z',
            locationDetails: { code: 'JP', name: '大阪 1' },
          },
        ],
        '2026-01-01T00:10:00.000Z',
      );
      expect(round44MixedScriptIds).toHaveLength(4);
      expect(new Set(round44MixedScriptIds.map((s) => s.id)).size).toBe(4);
    });

    it('sends bearer auth and redacts token in Logger warnings', async () => {
      const secret = 'cf-secret-token-xyz123';
      process.env['CLOUDFLARE_RADAR_API_TOKEN'] = secret;
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const fetchFn = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
        expect((init?.headers as Record<string, string>)['Authorization']).toBe(`Bearer ${secret}`);
        if (String(url).includes('annotations/outages')) {
          return jsonResponse({
            success: true,
            result: {
              annotations: [
                {
                  id: 'ann-2',
                  startDate: '2026-12-27T18:00:00Z',
                  locations: ['SD'],
                  outage: { outageType: 'REGIONAL' },
                },
              ],
            },
          });
        }
        throw new Error(`upstream echoed ${secret}`);
      }) as unknown as typeof fetch;

      const cfFixtureNow = () => Date.parse('2026-12-28T05:40:00.000Z');
      const adapter = new CloudflareRadarSignalAdapter({
        nowFn: cfFixtureNow,
        http: new NetOpsHttpClient({ nowFn: cfFixtureNow, fetchFn, rateLimiter: fastLimiter() }),
      });
      const signals = await adapter.fetchSignals({
        keywords: [],
        startDate: '2026-12-27T00:00:00Z',
        endDate: '2026-12-28T00:00:00Z',
      });
      expect(signals).toHaveLength(1);
      expect(warnSpy).toHaveBeenCalled();
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(secret);
      expect(JSON.stringify(signals)).not.toContain(secret);
      expect(adapter.getHealth().degraded).toBe(true);

      // HTTP 200 { success: false } envelope marks degraded and throws without caching.
      const cfBadCache = new NetOpsTtlCache(16);
      const cfBad = new CloudflareRadarSignalAdapter({
        nowFn: fixedNowFn,
        getToken: () => secret,
        http: new NetOpsHttpClient({
          nowFn: fixedNowFn,
          cache: cfBadCache,
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async () => jsonResponse({ success: false, errors: [{}] })) as unknown as typeof fetch,
        }),
      });
      await expect(
        cfBad.fetchSignals({
          keywords: [],
          startDate: '2026-12-27T00:00:00Z',
          endDate: '2026-12-28T00:00:00Z',
        }),
      ).rejects.toThrow(/invalid or unsuccessful/);
      expect(cfBad.getHealth().degraded).toBe(true);
      expect(cfBadCache.size).toBe(0);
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

    it('detects BGP prefix drops, rejects error envelopes, and emits factual neutral telemetry', async () => {
      expect(isRipeStatOk({ status: 'error', data: {} })).toBe(false);
      expect(isRipeStatOk({ status: 'ok', status_code: 200, data: { stats: [] } })).toBe(true);

      const dropHealth = analyzeCountryRoutingHealth('IR', makeStats(6000, 420))!;
      expect(dropHealth.isAnomaly).toBe(true);
      expect(dropHealth.prefixDropPct).toBe(25);
      const signal = mapRipeStatCountryAnomaly(dropHealth, '2026-12-28T05:40:00.000Z');
      expect(signal?.metadata['category']).toBe('network');
      expect(validateTelemetryProvenance(signal?.metadata['provenance']).ok).toBe(true);

      const stableHealth = analyzeCountryRoutingHealth('IR', makeStats(7990, 500))!;
      expect(stableHealth.isAnomaly).toBe(false);
      expect(mapRipeStatCountryAnomaly(stableHealth)).toBeNull();

      // Reversed input order and duplicate timestamps yield deterministic chronological results (Codex P2-11).
      const chronoStats = [
        { timeline: [{ starttime: '2026-12-27T00:00:00Z' }], v4_prefixes_ris: 100, asns_ris: 10 },
        { timeline: [{ starttime: '2026-12-27T01:00:00Z' }], v4_prefixes_ris: 100, asns_ris: 10 },
        { timeline: [{ starttime: '2026-12-27T02:00:00Z' }], v4_prefixes_ris: 100, asns_ris: 10 },
        { timeline: [{ starttime: '2026-12-27T03:00:00Z' }], v4_prefixes_ris: 30, asns_ris: 10 },
      ];
      const forwardHealth = analyzeCountryRoutingHealth('IR', chronoStats)!;
      const reversedHealth = analyzeCountryRoutingHealth('IR', [...chronoStats].reverse())!;
      expect(forwardHealth.prefixDropPct).toBe(70);
      expect(reversedHealth.prefixDropPct).toBe(70);
      expect(reversedHealth.isAnomaly).toBe(true);
      expect(reversedHealth.latestObservedAt).toBe(forwardHealth.latestObservedAt);
      const dupHealth = analyzeCountryRoutingHealth('IR', [
        ...chronoStats.slice(0, 3),
        { timeline: [{ starttime: '2026-12-27T03:00:00Z' }], v4_prefixes_ris: 95, asns_ris: 10 },
        { timeline: [{ starttime: '2026-12-27T03:00:00Z' }], v4_prefixes_ris: 30, asns_ris: 10 },
      ])!;
      expect(dupHealth.sampleCount).toBe(4);
      expect(dupHealth.latestV4Prefixes).toBe(30);

      // Out-of-range IODA timestamp is discarded individually without aborting valid alerts (Codex P2-12).
      const mixedIoda = mapIodaAlerts([
        {
          datasource: 'bgp',
          entity: { type: 'country', code: 'IR', name: 'Iran' },
          level: 'critical',
          time: 1e14,
          value: 10,
          historyValue: 100,
        },
        {
          datasource: 'bgp',
          entity: { type: 'country', code: 'IR', name: 'Iran' },
          level: 'critical',
          time: 1_766_800_000,
          value: 10,
          historyValue: 100,
        },
      ]);
      expect(mixedIoda).toHaveLength(1);
      expect(mixedIoda[0]?.id).toContain('1766800000');

      // Evidence adapter always emits stance: 'neutral' with explicit anomaly status in excerpt,
      // regardless of affirmative, denial, reported, or multi-country claim phrasing.
      const fixtureNow = () => Date.parse('2026-12-28T05:40:00.000Z');
      const telemetryAdapter = new RipeStatEvidenceAdapter({
        nowFn: fixtureNow,
        http: new NetOpsHttpClient({
          nowFn: fixtureNow,
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async () =>
            jsonResponse({ status: 'ok', status_code: 200, data: { stats: makeStats(5000, 350) } }),
          ) as unknown as typeof fetch,
        }),
      });
      for (const claim of [
        'Iran has an internet outage',
        'Claims that Iran is experiencing an internet outage are incorrect',
        'Officials refuted reports that Iran is experiencing an internet outage',
        'Internet outage reported in Iran',
        'South Sudan is experiencing an internet blackout, neighbouring Sudan stays online',
      ]) {
        const res = await telemetryAdapter.fetchEvidence({ claim, entities: [] });
        expect(res.length).toBeGreaterThan(0);
        for (const item of res) {
          expect(item.stance).toBe('neutral');
          expect(item.data['isAnomaly']).toBe(true);
          expect(item.excerpt).toContain('BGP anomaly detected');
        }
      }
    });

    it('uses ris-prefixes counts, marks failed prefix lookups unavailable instead of 0, and stops loops on abort', async () => {
      const fetchFn = jest.fn(async (url: string | URL | Request) => {
        const s = String(url);
        if (s.includes('as-overview')) {
          const resource = new URL(s).searchParams.get('resource')?.replace(/^AS/i, '') ?? '';
          return jsonResponse({
            status: 'ok',
            status_code: 200,
            data: {
              resource,
              holder: resource === '14593' ? 'SPACEX-STARLINK' : 'AMAZON-02',
              announced: true,
            },
          });
        }
        if (s.includes('ris-prefixes')) {
          if (s.includes('AS14593')) {
            return jsonResponse({
              status: 'ok',
              status_code: 200,
              data: { counts: { v4: { originating: 2400 }, v6: { originating: 1061 } } },
            });
          }
          return jsonResponse({}, 503);
        }
        if (s.includes('network-info')) {
          return jsonResponse({
            status: 'ok',
            status_code: 200,
            data: { asns: ['13335'], prefix: '1.1.1.0/24' },
          });
        }
        if (s.includes('country-routing-stats')) {
          const resource = new URL(s).searchParams.get('resource');
          if (resource === 'XX') {
            return jsonResponse({ status: 'error', data: {} });
          }
          return jsonResponse({
            status: 'ok',
            status_code: 200,
            data: { stats: resource === 'IR' ? makeStats(5000, 350) : makeStats(8000, 500) },
          });
        }
        return jsonResponse({}, 404);
      }) as unknown as typeof fetch;

      const evNow = () => Date.parse('2026-12-28T05:40:00.000Z');
      const http = new NetOpsHttpClient({ nowFn: evNow, fetchFn, rateLimiter: fastLimiter() });
      const evAdapter = new RipeStatEvidenceAdapter({ nowFn: evNow, http });

      // Tight trigger rejects off-topic claims.
      expect(evAdapter.canVerify('Russia blocked Telegram and WhatsApp', [])).toBe(false);
      expect(evAdapter.canVerify('Ukraine internet startups raised record funding', [])).toBe(false);
      expect(evAdapter.canVerify('Oil exports drop sharply in Iran', [])).toBe(false);
      expect(evAdapter.canVerify('Iran has an internet outage', [])).toBe(true);
      expect(evAdapter.canVerify('Iran is experiencing widespread internet outages', [])).toBe(true);
      expect(evAdapter.canVerify("Belarus' nationwide internet shutdown is ongoing", [])).toBe(true);
      expect(evAdapter.canVerify('Honduras\u2019 internet outage continues', [])).toBe(true);
      expect(evAdapter.canVerify('An Iran-wide internet shutdown is ongoing', [])).toBe(true);
      expect(evAdapter.canVerify("'Iran is under internet blackout'", [])).toBe(true);
      expect(evAdapter.canVerify('AS16509 routing check', [])).toBe(true);

      const ev = await evAdapter.fetchEvidence({
        claim: 'Internet outage reported in Iran affecting AS14593 and 1.1.1.1',
        entities: ['DE'],
      });
      const starlinkEv = ev.find((e) => e.source === 'RIPEstat: AS14593')!;
      expect(starlinkEv.data['announcedPrefixCount']).toBe(3461);
      expect(starlinkEv.excerpt).toContain('3461 visible originating prefixes');
      expect((starlinkEv.data['provenance'] as { degradedMode: boolean }).degradedMode).toBe(false);

      const irEv = ev.find((e) => e.source === 'RIPEstat Country Routing: IR')!;
      expect(irEv.stance).toBe('neutral');
      expect(irEv.data['isAnomaly']).toBe(true);
      expect(irEv.excerpt).toContain('BGP anomaly detected');
      const deEv = ev.find((e) => e.source === 'RIPEstat Country Routing: DE')!;
      expect(deEv.stance).toBe('neutral');
      expect(deEv.data['isAnomaly']).toBe(false);
      expect(deEv.excerpt).toContain('within baseline');

      // Failed prefix lookup (503) uses a fresh limiter so it does not trip IR/DE assertions above.
      const degradedEvAdapter = new RipeStatEvidenceAdapter({
        nowFn: evNow,
        http: new NetOpsHttpClient({ nowFn: evNow, fetchFn, rateLimiter: fastLimiter() }),
      });
      const degradedEv = await degradedEvAdapter.fetchEvidence({
        claim: 'Check AS16509 routing',
        entities: [],
      });
      const asEv = degradedEv.find((e) => e.source === 'RIPEstat: AS16509')!;
      expect(asEv.data['announcedPrefixCount']).toBeNull();
      expect(asEv.excerpt).toContain('prefix count unavailable');
      expect(asEv.excerpt).not.toContain('0 visible');
      expect((asEv.data['provenance'] as { degradedMode: boolean }).degradedMode).toBe(true);

      // Signal adapter aborts immediately without scheduling remaining countries.
      const sigFetch = jest.fn(async () => {
        throw new DOMException('aborted', 'AbortError');
      }) as unknown as typeof fetch;
      const sigAdapter = new RipeStatSignalAdapter({
        nowFn: fixedNowFn,
        http: new NetOpsHttpClient({ nowFn: fixedNowFn, fetchFn: sigFetch, rateLimiter: fastLimiter() }),
        watchlist: () => ['IR', 'UA', 'DE'],
      });
      const ac = new AbortController();
      ac.abort();
      await expect(
        sigAdapter.fetchSignals({
          keywords: [],
          startDate: '2026-12-21T00:00:00Z',
          endDate: '2026-12-28T00:00:00Z',
          signal: ac.signal,
        }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(sigFetch).not.toHaveBeenCalled();

      // Preserves accumulated anomalies when aborted mid-watchlist AND when pollBudgetMs expires.
      const midAbort = new AbortController();
      const partialSigAdapter = new RipeStatSignalAdapter({
        nowFn: evNow,
        watchlist: () => ['IR', 'DE'],
        http: new NetOpsHttpClient({
          nowFn: evNow,
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
            const cc = new URL(String(url)).searchParams.get('resource');
            if (cc === 'IR') {
              return jsonResponse({ status: 'ok', status_code: 200, data: { stats: makeStats(5000, 350) } });
            }
            midAbort.abort();
            return await new Promise<Response>((_, reject) => {
              init?.signal?.addEventListener('abort', () =>
                reject(new DOMException('aborted', 'AbortError')),
              );
            });
          }) as unknown as typeof fetch,
        }),
      });
      const partialSignals = await partialSigAdapter.fetchSignals({
        keywords: [],
        startDate: '2026-12-21T00:00:00Z',
        endDate: '2026-12-28T00:00:00Z',
        signal: midAbort.signal,
      });
      expect(partialSignals.map((s) => s.metadata['countryCode'])).toEqual(['IR']);
      expect(partialSigAdapter.getHealth().degraded).toBe(true);

      const budgetSigAdapter = new RipeStatSignalAdapter({
        nowFn: evNow,
        watchlist: () => ['IR', 'DE'],
        pollBudgetMs: 40,
        http: new NetOpsHttpClient({
          nowFn: evNow,
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
            const cc = new URL(String(url)).searchParams.get('resource');
            if (cc === 'IR') {
              return jsonResponse({ status: 'ok', status_code: 200, data: { stats: makeStats(5000, 350) } });
            }
            return await new Promise<Response>((_, reject) => {
              init?.signal?.addEventListener('abort', () =>
                reject(new DOMException('budget', 'AbortError')),
              );
            });
          }) as unknown as typeof fetch,
        }),
      });
      const budgetSignals = await budgetSigAdapter.fetchSignals({
        keywords: [],
        startDate: '2026-12-21T00:00:00Z',
        endDate: '2026-12-28T00:00:00Z',
      });
      expect(budgetSignals.map((s) => s.metadata['countryCode'])).toEqual(['IR']);
      expect(budgetSigAdapter.getHealth().degraded).toBe(true);
      expect(budgetSigAdapter.getHealth().lastError).toMatch(/budget elapsed/i);

      // Total upstream HTTP 500 failure on evidence adapter reports degraded=true with lastError.
      const totalFailRipe = new RipeStatEvidenceAdapter({
        nowFn: fixedNowFn,
        http: new NetOpsHttpClient({
          nowFn: fixedNowFn,
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async () => jsonResponse({}, 500)) as unknown as typeof fetch,
        }),
      });
      expect(await totalFailRipe.fetchEvidence({ claim: 'Check 1.1.1.1', entities: [] })).toEqual([]);
      expect(totalFailRipe.getHealth().degraded).toBe(true);
      expect(totalFailRipe.getHealth().lastError).toBeTruthy();

      // Legitimate empty HTTP 200 (IP & ASN) stays healthy with no placeholder evidence.
      const emptyOkRipe = new RipeStatEvidenceAdapter({
        nowFn: fixedNowFn,
        http: new NetOpsHttpClient({
          nowFn: fixedNowFn,
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async () => jsonResponse({ status: 'ok', status_code: 200, data: {} })) as unknown as typeof fetch,
        }),
      });
      expect(await emptyOkRipe.fetchEvidence({ claim: 'Check 1.1.1.1 and AS12345', entities: [] })).toEqual([]);
      expect(emptyOkRipe.getHealth().degraded).toBe(false);
    });
  });

  describe('InfraPivotEvidenceAdapter (RIPEstat + crt.sh + RDAP)', () => {
    it('filters invalid crt.sh names, counts before slicing, and validates RDAP self URLs', () => {
      const manyNames = Array.from({ length: 30 }, (_, i) => `h${i}.example.com`).join('\n');
      const crt = summarizeCrtShRecords(
        'example.com',
        [
          {
            issuer_name: "C=US, O=Let's Encrypt, CN=R10",
            common_name: '*.example.com',
            name_value: `${manyNames}\nuser@example.com\nas207960 test intermediate - example.com\nevil.com`,
            not_before: '2026-01-01T00:00:00',
            not_after: '2035-01-01T00:00:00',
          },
        ],
        Date.parse('2026-12-28T05:40:00.000Z'),
      );
      expect(crt.certificateCount).toBe(1);
      expect(crt.uniqueHostnameCount).toBe(31); // example.com + h0..h29
      expect(crt.subdomains).toHaveLength(25);
      expect(crt.subdomains.some((h) => h.includes('@') || h.includes(' ') || h === 'evil.com')).toBe(
        false,
      );

      const safeRdap = summarizeRdapRecord({
        objectClassName: 'domain',
        ldhName: 'EXAMPLE.COM',
        links: [{ rel: 'self', href: 'javascript:alert(1)' }],
      });
      expect(safeRdap.selfUrl).toBeNull();
    });

    it('uses registrable domain for RDAP, handles 404 without degrading, never sets future observedAt, and rejects RIPEstat error envelopes', async () => {
      const requestedUrls: string[] = [];
      const fetchFn = jest.fn(async (url: string | URL | Request) => {
        const s = String(url);
        requestedUrls.push(s);
        if (s.includes('crt.sh')) {
          return jsonResponse([
            {
              issuer_name: 'CA',
              common_name: 'www.example.com',
              not_before: '2026-01-01T00:00:00',
              not_after: '2035-01-01T00:00:00',
            },
          ]);
        }
        if (s.includes('rdap.org/domain/example.com')) {
          return jsonResponse({}, 404);
        }
        if (s.includes('network-info')) {
          return jsonResponse({ status: 'error', data: {} });
        }
        if (s.includes('rdap.org/ip/1.1.1.1')) {
          return jsonResponse({
            objectClassName: 'ip network',
            name: 'APNIC-LABS',
            country: 'AU',
            startAddress: '1.1.1.0',
            endAddress: '1.1.1.255',
            links: [{ rel: 'self', href: 'javascript:alert(1)' }],
          });
        }
        return jsonResponse({}, 404);
      }) as unknown as typeof fetch;

      const fixedNow = '2026-12-28T05:40:00.000Z';
      const adapter = new InfraPivotEvidenceAdapter({
        http: new NetOpsHttpClient({ fetchFn, rateLimiter: fastLimiter() }),
        nowFn: () => Date.parse(fixedNow),
      });

      const evidence = await adapter.fetchEvidence({
        claim: 'Investigate www.example.com and 1.1.1.1',
        entities: [],
      });
      expect(requestedUrls.some((u) => u.includes('rdap.org/domain/example.com'))).toBe(true);

      const domEv = evidence.find((e) => e.source === 'Infra Pivot (crt.sh): www.example.com')!;
      expect((domEv.data['provenance'] as { observedAt: string }).observedAt).toBe(fixedNow);
      expect((domEv.data['provenance'] as { degradedMode: boolean }).degradedMode).toBe(false);
      expect(domEv.data['rdapNotFound']).toBe(true);
      expect(domEv.url).toBe('https://crt.sh/?q=www.example.com');

      const ipEv = evidence.find((e) => e.source === 'Infra Pivot (RDAP IP): 1.1.1.1')!;
      expect(ipEv.data['provider']).toBe('rdap');
      expect((ipEv.data['provenance'] as { degradedMode: boolean }).degradedMode).toBe(false);
      expect(adapter.getHealth().degraded).toBe(true);
      expect(ipEv.url).toBe('https://rdap.org/ip/1.1.1.1');
      expect(evidence.find((e) => e.source === 'Infra Pivot (RIPEstat IP): 1.1.1.1')).toBeUndefined();

      // Malformed RDAP entities: [null] must not throw, and RDAP 404 on IP/ASN must not degrade when RIPEstat succeeds.
      expect(
        summarizeRdapRecord({
          objectClassName: 'domain',
          ldhName: 'EXAMPLE.COM',
          entities: [null],
          events: [null],
          nameservers: [null],
          links: [null],
        }).registrarOrOrg,
      ).toBeNull();

      const okRipe404Rdap = new InfraPivotEvidenceAdapter({
        nowFn: () => Date.parse(fixedNow),
        http: new NetOpsHttpClient({
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            const s = String(url);
            if (s.includes('network-info')) {
              return jsonResponse({ status: 'ok', status_code: 200, data: { asns: ['13335'], prefix: '1.1.1.0/24' } });
            }
            if (s.includes('as-overview')) {
              return jsonResponse({ status: 'ok', status_code: 200, data: { resource: '13335', holder: 'CLOUDFLARENET', announced: true } });
            }
            return jsonResponse({}, 404);
          }) as unknown as typeof fetch,
        }),
      });
      const nonDegraded = await okRipe404Rdap.fetchEvidence({
        claim: 'Check 1.1.1.1 and AS13335',
        entities: [],
      });
      expect(nonDegraded).toHaveLength(2);
      for (const item of nonDegraded) {
        expect(item.data['rdapNotFound']).toBe(true);
        expect((item.data['provenance'] as { degradedMode: boolean }).degradedMode).toBe(false);
      }
      expect(okRipe404Rdap.getHealth().degraded).toBe(false);

      // Separate per-provider records prevent cross-provider URL attribution (Codex P2-7).
      const noSelfRdapDomainPivot = new InfraPivotEvidenceAdapter({
        nowFn: () => Date.parse(fixedNow),
        http: new NetOpsHttpClient({
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            const s = String(url);
            if (s.includes('crt.sh')) return jsonResponse({}, 500);
            return jsonResponse({ objectClassName: 'domain', ldhName: 'EXAMPLE.COM', handle: 'DOM-1' });
          }) as unknown as typeof fetch,
        }),
      });
      const noSelfOut = await noSelfRdapDomainPivot.fetchEvidence({ claim: 'Check example.com', entities: [] });
      expect(noSelfOut).toHaveLength(1);
      expect(noSelfOut[0]?.source).toBe('Infra Pivot (RDAP Domain): example.com');
      expect(noSelfOut[0]?.url).toBe('https://rdap.org/domain/example.com');
      expect(noSelfOut[0]?.url).not.toContain('crt.sh');

      const bothDomainPivot = new InfraPivotEvidenceAdapter({
        nowFn: () => Date.parse(fixedNow),
        http: new NetOpsHttpClient({
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            const s = String(url);
            if (s.includes('crt.sh')) {
              return jsonResponse([{ issuer_name: 'CA', common_name: 'example.com', not_before: '2026-01-01T00:00:00', not_after: '2035-01-01T00:00:00' }]);
            }
            return jsonResponse({ objectClassName: 'domain', ldhName: 'EXAMPLE.COM', handle: 'DOM-1' });
          }) as unknown as typeof fetch,
        }),
      });
      const bothOut = await bothDomainPivot.fetchEvidence({ claim: 'Check example.com', entities: [] });
      expect(bothOut.map((e) => e.source)).toEqual([
        'Infra Pivot (RDAP Domain): example.com',
        'Infra Pivot (crt.sh): example.com',
      ]);
      expect(bothOut[0]?.url).toBe('https://rdap.org/domain/example.com');
      expect(bothOut[1]?.url).toBe('https://crt.sh/?q=example.com');

      // Total upstream failure (HTTP 500 on both RIPEstat and RDAP) reports degraded=true and non-null lastError.
      const allDownPivot = new InfraPivotEvidenceAdapter({
        nowFn: () => Date.parse(fixedNow),
        http: new NetOpsHttpClient({
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async () => jsonResponse({}, 500)) as unknown as typeof fetch,
        }),
      });
      expect(await allDownPivot.fetchEvidence({ claim: 'Check 1.1.1.1', entities: [] })).toEqual([]);
      expect(allDownPivot.getHealth().degraded).toBe(true);
      expect(allDownPivot.getHealth().lastError).toBeTruthy();

      // RDAP HTTP 200 returning array [] fails validation and degrades health (never becomes registrar/org=unknown).
      const badRdapPivot = new InfraPivotEvidenceAdapter({
        nowFn: () => Date.parse(fixedNow),
        http: new NetOpsHttpClient({
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            if (String(url).includes('rdap.org')) return jsonResponse([]);
            return jsonResponse([]);
          }) as unknown as typeof fetch,
        }),
      });
      const badRdapRes = await badRdapPivot.fetchEvidence({ claim: 'Check example.com', entities: [] });
      expect(badRdapRes).toHaveLength(1);
      expect(badRdapRes[0]?.data['provider']).toBe('crtsh');
      expect((badRdapRes[0]?.data['provenance'] as { degradedMode: boolean }).degradedMode).toBe(false);
      expect(badRdapPivot.getHealth().degraded).toBe(true);

      // Unallocated ASN ({ holder: '', announced: false } + RDAP 404) produces non-empty excerpt and healthy status.
      const unallocPivot = new InfraPivotEvidenceAdapter({
        nowFn: () => Date.parse(fixedNow),
        http: new NetOpsHttpClient({
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            if (String(url).includes('as-overview')) {
              return jsonResponse({ status: 'ok', status_code: 200, data: { holder: '', announced: false } });
            }
            return jsonResponse({}, 404);
          }) as unknown as typeof fetch,
        }),
      });
      const unallocRes = await unallocPivot.fetchEvidence({ claim: 'Check AS64512', entities: [] });
      expect(unallocRes).toHaveLength(1);
      expect(unallocRes[0]?.excerpt).toContain('unassigned/unknown holder');
      expect(unallocRes[0]?.excerpt).toContain('announced=false');
      expect(unallocPivot.getHealth().degraded).toBe(false);

      // RDAP HTTP 200 {} fails validation & degrades health; { errorCode: 404 } maps to rdapNotFound without degrading.
      const emptyObjRdap = new InfraPivotEvidenceAdapter({
        nowFn: () => Date.parse(fixedNow),
        http: new NetOpsHttpClient({
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            if (String(url).includes('rdap.org')) return jsonResponse({});
            return jsonResponse({ status: 'ok', status_code: 200, data: { holder: 'TEST', announced: true } });
          }) as unknown as typeof fetch,
        }),
      });
      const emptyObjRes = await emptyObjRdap.fetchEvidence({ claim: 'Check AS12345', entities: [] });
      expect(emptyObjRes).toHaveLength(1);
      expect(emptyObjRes[0]?.data['provider']).toBe('ripestat');
      expect(emptyObjRdap.getHealth().degraded).toBe(true);

      const err404Rdap = new InfraPivotEvidenceAdapter({
        nowFn: () => Date.parse(fixedNow),
        http: new NetOpsHttpClient({
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            if (String(url).includes('rdap.org')) return jsonResponse({ errorCode: 404, title: 'Not Found' });
            return jsonResponse({ status: 'ok', status_code: 200, data: { holder: 'TEST', announced: true } });
          }) as unknown as typeof fetch,
        }),
      });
      const err404Res = await err404Rdap.fetchEvidence({ claim: 'Check AS12345', entities: [] });
      expect(err404Res).toHaveLength(1);
      expect(err404Res[0]?.data['provider']).toBe('ripestat');
      expect(err404Res[0]?.data['rdapNotFound']).toBe(true);
      expect(err404Rdap.getHealth().degraded).toBe(false);

      // Placeholder/empty RDAP objects ({ links: [null] }, { events: [{}] }, { nameservers: [{}] }, { objectClassName: 'autnum' })
      // fail validation before caching, emit no placeholder evidence, and degrade health.
      for (const placeholderRdap of [
        { links: [null] },
        { events: [{}] },
        { nameservers: [{}] },
        { objectClassName: 'autnum' },
      ]) {
        let rdapCalls = 0;
        const placeholderAdapter = new InfraPivotEvidenceAdapter({
          nowFn: () => Date.parse(fixedNow),
          http: new NetOpsHttpClient({
            rateLimiter: fastLimiter(),
            fetchFn: jest.fn(async (url: string | URL | Request) => {
              if (String(url).includes('rdap.org')) {
                rdapCalls += 1;
                return jsonResponse(placeholderRdap);
              }
              return jsonResponse({ status: 'ok', status_code: 200, data: {} });
            }) as unknown as typeof fetch,
          }),
        });
        expect(await placeholderAdapter.fetchEvidence({ claim: 'Check AS61001', entities: [] })).toEqual([]);
        expect(placeholderAdapter.getHealth().degraded).toBe(true);
        await placeholderAdapter.fetchEvidence({ claim: 'Check AS61001', entities: [] });
        expect(rdapCalls).toBe(2);
      }

      // Malformed RIPEstat field types (non-array asns, non-string holder) must not discard valid RDAP evidence or throw.
      const malformedRipePivot = new InfraPivotEvidenceAdapter({
        nowFn: () => Date.parse(fixedNow),
        http: new NetOpsHttpClient({
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            const s = String(url);
            if (s.includes('network-info')) {
              return jsonResponse({ status: 'ok', status_code: 200, data: { prefix: '1.1.1.0/24', asns: '13335' } });
            }
            if (s.includes('as-overview')) {
              return jsonResponse({ status: 'ok', status_code: 200, data: { holder: 5, announced: true } });
            }
            if (s.includes('rdap.org/ip/')) {
              return jsonResponse({ objectClassName: 'ip network', name: 'APNIC-LABS', handle: 'NET-1-1-1-0-1' });
            }
            return jsonResponse({ objectClassName: 'autnum', name: 'CLOUDFLARENET', handle: 'AS13335' });
          }) as unknown as typeof fetch,
        }),
      });
      const malformedPivotOut = await malformedRipePivot.fetchEvidence({
        claim: 'Check 1.1.1.1 and AS13335',
        entities: [],
      });
      expect(malformedPivotOut).toHaveLength(4);
      expect(malformedPivotOut.find((e) => e.source === 'Infra Pivot (RDAP IP): 1.1.1.1')?.excerpt).toContain('RDAP: APNIC-LABS');
      expect(malformedPivotOut.find((e) => e.source === 'Infra Pivot (RDAP ASN): AS13335')?.excerpt).toContain('RDAP: CLOUDFLARENET');
      expect(malformedRipePivot.getHealth().degraded).toBe(false);

      const malformedRipeEv = new RipeStatEvidenceAdapter({
        nowFn: () => Date.parse(fixedNow),
        http: new NetOpsHttpClient({
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            const s = String(url);
            if (s.includes('network-info')) {
              return jsonResponse({ status: 'ok', status_code: 200, data: { prefix: '1.1.1.0/24', asns: '13335' } });
            }
            if (s.includes('as-overview')) {
              return jsonResponse({ status: 'ok', status_code: 200, data: { holder: 5, announced: true } });
            }
            return jsonResponse({ status: 'ok', status_code: 200, data: { counts: { v4: { originating: 1 } } } });
          }) as unknown as typeof fetch,
        }),
      });
      const malformedRipeOut = await malformedRipeEv.fetchEvidence({
        claim: 'Check 1.1.1.1 and AS13335',
        entities: [],
      });
      expect(malformedRipeOut).toHaveLength(2);
      expect(malformedRipeOut.find((e) => e.source === 'RIPEstat: AS13335')?.excerpt).toContain('Unknown holder');

      // Malformed `announced` object alongside valid holder and non-string `prefix` must normalize cleanly.
      const badAnnouncedHttp = new NetOpsHttpClient({
        rateLimiter: fastLimiter(),
        fetchFn: jest.fn(async (url: string | URL | Request) => {
          const s = String(url);
          if (s.includes('network-info')) {
            return jsonResponse({ status: 'ok', status_code: 200, data: { prefix: 123, asns: ['13335'] } });
          }
          if (s.includes('as-overview')) {
            return jsonResponse({ status: 'ok', status_code: 200, data: { holder: 'CLOUDFLARENET', announced: { bad: true } } });
          }
          if (s.includes('ris-prefixes')) {
            return jsonResponse({ status: 'ok', status_code: 200, data: { counts: { v4: { originating: 1 } } } });
          }
          return jsonResponse({}, 404);
        }) as unknown as typeof fetch,
      });
      const badAnnRipe = new RipeStatEvidenceAdapter({ http: badAnnouncedHttp, nowFn: () => Date.parse(fixedNow) });
      const badAnnPivot = new InfraPivotEvidenceAdapter({ http: badAnnouncedHttp, nowFn: () => Date.parse(fixedNow) });
      const badAnnRipeOut = await badAnnRipe.fetchEvidence({ claim: 'Check 1.1.1.1 and AS13335', entities: [] });
      const badAnnRipeAsn = badAnnRipeOut.find((e) => e.source === 'RIPEstat: AS13335')!;
      expect(badAnnRipeAsn.data['announced']).toBeNull();
      expect(badAnnRipeAsn.excerpt).toContain('announced=unknown');
      expect(badAnnRipeAsn.excerpt).not.toContain('[object Object]');
      const badAnnRipeIp = badAnnRipeOut.find((e) => e.source === 'RIPEstat: 1.1.1.1')!;
      expect(badAnnRipeIp.data['prefix']).toBeNull();
      expect(badAnnRipeIp.excerpt).toContain('prefix unknown');

      const badAnnPivotOut = await badAnnPivot.fetchEvidence({ claim: 'Check 1.1.1.1 and AS13335', entities: [] });
      const badAnnPivotAsn = badAnnPivotOut.find((e) => e.source === 'Infra Pivot (RIPEstat ASN): AS13335')!;
      expect((badAnnPivotAsn.data['ripestat'] as { announced?: unknown }).announced).toBeUndefined();
      expect(badAnnPivotAsn.excerpt).toContain('announced=unknown');
      const badAnnPivotIp = badAnnPivotOut.find((e) => e.source === 'Infra Pivot (RIPEstat IP): 1.1.1.1')!;
      expect((badAnnPivotIp.data['ripestat'] as { prefix?: unknown }).prefix).toBeUndefined();
      expect(badAnnPivotIp.excerpt).toContain('prefix unknown');

      // End-to-end URL path ASN extraction through ClaimVerificationService.
      const urlAsnHttp = new NetOpsHttpClient({
        rateLimiter: fastLimiter(),
        fetchFn: jest.fn(async (url: string | URL | Request) => {
          const s = String(url);
          if (s.includes('as-overview')) {
            return jsonResponse({ status: 'ok', status_code: 200, data: { holder: 'CLOUDFLARENET', announced: true } });
          }
          if (s.includes('ris-prefixes')) {
            return jsonResponse({ status: 'ok', status_code: 200, data: { counts: { v4: { originating: 2000 } } } });
          }
          return jsonResponse({}, 404);
        }) as unknown as typeof fetch,
      });
      const urlAsnRipe = new RipeStatEvidenceAdapter({ http: urlAsnHttp, nowFn: () => Date.parse(fixedNow) });
      const urlAsnPivot = new InfraPivotEvidenceAdapter({ http: urlAsnHttp, nowFn: () => Date.parse(fixedNow) });
      const urlAsnVerifier = new ClaimVerificationService(
        { get: () => undefined } as unknown as ConfigService,
        undefined,
        undefined,
        [urlAsnRipe, urlAsnPivot],
      );
      // Restrict to NetOps adapters so built-in GitHub/Wayback adapters never call unmocked global fetch.
      (urlAsnVerifier as unknown as { evidenceAdapters: EvidenceAdapter[] }).evidenceAdapters = [
        urlAsnRipe,
        urlAsnPivot,
      ];
      jest.spyOn(urlAsnVerifier, 'searchWikipedia').mockResolvedValue([]);
      jest.spyOn(urlAsnVerifier, 'searchGdelt').mockResolvedValue([]);
      const urlAsnRes = await urlAsnVerifier.verifySingleClaim({
        claim: 'See https://radar.cloudflare.com/routing/as13335 for routing status',
        type: 'factual',
        verifiability: 'verifiable',
        sources: [],
        firstSeen: fixedNow,
        frequency: 1,
      });
      expect(urlAsnRes.evidenceSources?.map((e) => e.source)).toEqual(
        expect.arrayContaining(['RIPEstat: AS13335', 'Infra Pivot (RIPEstat ASN): AS13335']),
      );

      // End-to-end masking through ClaimVerificationService (claim-substring org/repo fragments must not leak).
      const maskingCases: Array<{ claim: string; expectedResources: string[] }> = [
        { claim: 'Network outage in South Sudan/South Sudan', expectedResources: ['SS'] },
        { claim: 'Network outage in New Jersey/New Jersey', expectedResources: [] },
        { claim: 'Block ::ffff:8.8.8.8/96 now', expectedResources: [] },
        { claim: '::ffff:8.8.8.8/128', expectedResources: [] },
        { claim: 'Docs use 2001:db8::1.1.1.1/64 only', expectedResources: [] },
        { claim: 'Network outage reported at https://bbc.co.uk/news/iran/turkey', expectedResources: [] },
        { claim: 'Reported **::ffff:1.1.1.1** outage', expectedResources: [] },
        { claim: 'Reported **2606:4700:4700::1111** outage', expectedResources: ['2606:4700:4700::1111'] },
        { claim: 'Network outage at https://example.org/wiki/Example_(topic)/iran/turkey', expectedResources: [] },
        { claim: 'Block ::ffff:8.8.8.8/999 now', expectedResources: [] },
        { claim: 'Check 2606:4700:4700::/999.', expectedResources: [] },
        { claim: 'See https://www.google.com/search?q=whois%208.8.8.8', expectedResources: ['8.8.8.8'] },
        { claim: 'Network outage https://example.org/a/$IT', expectedResources: [] },
        { claim: 'Network outage https://example.org/a/$US', expectedResources: [] },
        { claim: 'Network outage https://example.org/a/$IR', expectedResources: [] },
        { claim: 'Check [2606:4700:4700::]/999 now', expectedResources: [] },
        { claim: 'https://example.org/?prefix=2606:4700:4700::%2F999', expectedResources: [] },
        { claim: 'https://example.org/?q=%FF%3A%3Affff%3A8.8.8.8', expectedResources: [] },
        { claim: 'https://example.org/?prefix=2606:4700:4700::%2F48', expectedResources: ['2606:4700:4700::'] },
      ];
      for (const mc of maskingCases) {
        const seenResources: string[] = [];
        const maskRipe = new RipeStatEvidenceAdapter({
          nowFn: () => Date.parse(fixedNow),
          http: new NetOpsHttpClient({
            rateLimiter: fastLimiter(),
            fetchFn: jest.fn(async (url: string | URL | Request) => {
              const resParam = new URL(String(url)).searchParams.get('resource');
              if (resParam) seenResources.push(resParam);
              return jsonResponse({ status: 'ok', status_code: 200, data: {} });
            }) as unknown as typeof fetch,
          }),
        });
        const maskVerifier = new ClaimVerificationService(
          { get: () => undefined } as unknown as ConfigService,
          undefined,
          undefined,
          [maskRipe],
        );
        (maskVerifier as unknown as { evidenceAdapters: EvidenceAdapter[] }).evidenceAdapters = [
          maskRipe,
        ];
        jest.spyOn(maskVerifier, 'searchWikipedia').mockResolvedValue([]);
        jest.spyOn(maskVerifier, 'searchGdelt').mockResolvedValue([]);
        await maskVerifier.verifySingleClaim({
          claim: mc.claim,
          type: 'factual',
          verifiability: 'verifiable',
          sources: [],
          firstSeen: fixedNow,
          frequency: 1,
        });
        expect(seenResources).toEqual(mc.expectedResources);
      }

      // Manifest adapter names stay aligned with registered backend adapter exports.
      expect(netopsPluginManifest.backend?.signalAdapters).toEqual(
        NETOPS_SIGNAL_ADAPTERS.map((a) => a.name),
      );
      expect(netopsPluginManifest.backend?.evidenceAdapters).toEqual(
        NETOPS_EVIDENCE_ADAPTERS.map((a) => a.name),
      );

      // IPv6-only claim reaches both NetOps evidence adapters, and RDAP preserves literal colons per RFC 9082.
      const ipv6Claim = 'An outage affected 2606:4700:4700::1111';
      const ipv6Urls: string[] = [];
      const ipv6Http = new NetOpsHttpClient({
        rateLimiter: fastLimiter(),
        fetchFn: jest.fn(async (url: string | URL | Request) => {
          const s = String(url);
          ipv6Urls.push(s);
          if (s.includes('network-info')) {
            return jsonResponse({
              status: 'ok',
              status_code: 200,
              data: { prefix: '2606:4700::/32', asns: ['13335'] },
            });
          }
          if (s.includes('rdap.org/ip/')) {
            return jsonResponse({
              objectClassName: 'ip network',
              name: 'CLOUDFLARENET',
              startAddress: '2606:4700::',
              endAddress: '2606:4700:ffff:ffff:ffff:ffff:ffff:ffff',
            });
          }
          return jsonResponse({}, 404);
        }) as unknown as typeof fetch,
      });
      const ipv6Ripe = new RipeStatEvidenceAdapter({ http: ipv6Http, nowFn: () => Date.parse(fixedNow) });
      const ipv6Pivot = new InfraPivotEvidenceAdapter({ http: ipv6Http, nowFn: () => Date.parse(fixedNow) });
      expect(ipv6Ripe.canVerify(ipv6Claim, [])).toBe(true);
      expect(ipv6Pivot.canVerify(ipv6Claim, [])).toBe(true);
      const ipv6Verifier = new ClaimVerificationService(
        { get: () => undefined } as unknown as ConfigService,
        undefined,
        undefined,
        [ipv6Ripe, ipv6Pivot],
      );
      (ipv6Verifier as unknown as { evidenceAdapters: EvidenceAdapter[] }).evidenceAdapters = [
        ipv6Ripe,
        ipv6Pivot,
      ];
      jest.spyOn(ipv6Verifier, 'searchWikipedia').mockResolvedValue([]);
      jest.spyOn(ipv6Verifier, 'searchGdelt').mockResolvedValue([]);
      const ipv6Res = await ipv6Verifier.verifySingleClaim({
        claim: ipv6Claim,
        type: 'factual',
        verifiability: 'verifiable',
        sources: [],
        firstSeen: fixedNow,
        frequency: 1,
      });
      expect(ipv6Res.sourcesChecked).toEqual(
        expect.arrayContaining([ipv6Ripe.name, ipv6Pivot.name]),
      );
      expect(ipv6Res.evidenceSources?.map((e) => e.source)).toEqual(
        expect.arrayContaining([
          'RIPEstat: 2606:4700:4700::1111',
          'Infra Pivot (RIPEstat IP): 2606:4700:4700::1111',
          'Infra Pivot (RDAP IP): 2606:4700:4700::1111',
        ]),
      );
      expect(ipv6Urls).toContain('https://rdap.org/ip/2606:4700:4700::1111');
      expect(ipv6Urls.some((u) => u.includes('rdap.org/ip/') && /%3a/i.test(u))).toBe(false);

      // buildNetOpsCapabilities surfaces degraded evidence-adapter health.
      const ripeHealthSpy = jest
        .spyOn(ripeStatEvidenceAdapter, 'getHealth')
        .mockReturnValue({ degraded: true, lastError: 'HTTP 500', lastSuccessAt: null });
      const pivotHealthSpy = jest
        .spyOn(infraPivotEvidenceAdapter, 'getHealth')
        .mockReturnValue({ degraded: true, lastError: 'HTTP 500', lastSuccessAt: null });
      try {
        const caps = buildNetOpsCapabilities();
        expect(caps.find((c) => c.key === 'netops-ripestat')?.status).toBe('degraded');
        expect(caps.find((c) => c.key === 'netops-infra-pivot')?.status).toBe('degraded');
      } finally {
        ripeHealthSpy.mockRestore();
        pivotHealthSpy.mockRestore();
      }
    });
  });

  describe('NestJS DI, CapabilitiesController, Mongoose schema & ClaimVerificationService', () => {
    it('wires NetOps exports, isolates sync-throwing fetchEvidence, and keeps neutral evidence out of supporting list', async () => {
      delete process.env['CLOUDFLARE_RADAR_API_TOKEN'];

      const syncThrowAdapter: EvidenceAdapter = {
        name: 'Sync Throw Plugin Adapter',
        sourceType: 'network',
        claimDomains: ['test'],
        canVerify: () => true,
        fetchEvidence: () => {
          throw new Error('sync boom');
        },
      };
      const neutralAdapter: EvidenceAdapter = {
        name: 'Neutral Network Adapter',
        sourceType: 'network',
        claimDomains: ['test'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'RDAP: example.com',
            sourceType: 'network',
            credibilityScore: 0.9,
            data: {},
            excerpt: 'Registration context only.',
            relevance: 0.8,
            freshness: 0.9,
            stance: 'neutral',
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };

      const moduleRef = await Test.createTestingModule({
        imports: [
          AnalysisModule.forRoot({
            pluginSignalAdapters: GENERATED_PLUGIN_SIGNAL_ADAPTERS,
            pluginEvidenceAdapters: [...GENERATED_PLUGIN_EVIDENCE_ADAPTERS, syncThrowAdapter],
          }),
        ],
        controllers: [CapabilitiesController],
        providers: [
          { provide: IngestionService, useValue: { getConnectorCapability: () => [] } },
          { provide: WebSearchService, useValue: { providers: [] } },
          { provide: ConfigService, useValue: { get: () => undefined } },
          { provide: PLUGIN_CAPABILITY_PROVIDERS, useValue: GENERATED_PLUGIN_CAPABILITY_PROVIDERS },
          { provide: CAPABILITY_PROVIDER_TIMEOUT_MS, useValue: 500 },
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
        expect(caps.plugins['netops-cloudflare-radar']).toMatchObject({
          available: false,
          status: 'unavailable',
          missingEnv: ['CLOUDFLARE_RADAR_API_TOKEN'],
        });

        // Mongoose schema validation for normalized IODA signal.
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
            time: 1798434000,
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

        // Sync-throwing fetchEvidence is isolated, and neutral evidence stays out of supporting[].
        const verifier = new ClaimVerificationService(
          { get: () => undefined } as unknown as ConfigService,
          undefined,
          undefined,
          [syncThrowAdapter, neutralAdapter],
        );
        (verifier as unknown as { evidenceAdapters: EvidenceAdapter[] }).evidenceAdapters = [
          syncThrowAdapter,
          neutralAdapter,
        ];
        jest.spyOn(verifier, 'searchWikipedia').mockResolvedValue([]);
        jest.spyOn(verifier, 'searchGdelt').mockResolvedValue([]);
        const res = await verifier.verifySingleClaim({
          claim: 'Test claim with sync throw and neutral evidence',
          type: 'factual',
          verifiability: 'verifiable',
          sources: [],
          firstSeen: '2026-12-28T00:00:00.000Z',
          frequency: 1,
        });
        expect(res.status).toBe('unverified');
        expect(res.evidence.supporting).toHaveLength(0);
        expect(res.evidence.contradicting).toHaveLength(0);
        expect(res.evidenceSources).toHaveLength(1);
        expect(res.evidenceSources?.[0]?.stance).toBe('neutral');

        // LLM grounding allows neutral snippets to ground verbatim citations, while blocking opposite-stance citations.
        const groundingCheck = (
          verifier as unknown as {
            applyGroundingCheck: (
              r: Record<string, unknown>,
              snippets: Array<{ text: string; source: string; credibility: 'high'; stance?: 'neutral' | 'supports' | 'contradicts' }>,
            ) => { status: string; evidence: { supporting: unknown[]; contradicting: unknown[] }; droppedUngroundedCitations: number };
          }
        ).applyGroundingCheck(
          {
            claim: 'Iran has an internet outage',
            status: 'verified',
            confidence: 0.9,
            analysisMode: 'llm',
            evidence: {
              supporting: [
                { source: 'RIPEstat', excerpt: 'Iran routing health is stable.', credibility: 'high' },
                { source: 'RIPEstat', excerpt: 'Contrary observation.', credibility: 'high' },
              ],
              contradicting: [
                { source: 'RIPEstat', excerpt: 'Supporting observation.', credibility: 'high' },
              ],
            },
            reasoning: 'mixed stance citations',
            caveats: [],
            sourcesChecked: ['RIPEstat'],
          },
          [
            { text: 'Iran routing health is stable.', source: 'RIPEstat', credibility: 'high', stance: 'neutral' },
            { text: 'Contrary observation.', source: 'RIPEstat', credibility: 'high', stance: 'contradicts' },
            { text: 'Supporting observation.', source: 'RIPEstat', credibility: 'high', stance: 'supports' },
          ],
        );
        expect(groundingCheck.status).toBe('verified');
        expect(groundingCheck.evidence.supporting).toHaveLength(1);
        expect(groundingCheck.evidence.contradicting).toHaveLength(0);
        expect(groundingCheck.droppedUngroundedCitations).toBe(2);

        // Cooperative two-stage timeout preserves completed partial evidence from real RipeStatEvidenceAdapter.
        const partialRipe = new RipeStatEvidenceAdapter({
          nowFn: fixedNowFn,
          http: new NetOpsHttpClient({
            nowFn: fixedNowFn,
            rateLimiter: fastLimiter(),
            fetchFn: jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
              const s = String(url);
              if (s.includes('1.1.1.1')) {
                return jsonResponse({
                  status: 'ok',
                  status_code: 200,
                  data: { asns: ['13335'], prefix: '1.1.1.0/24' },
                });
              }
              return await new Promise<Response>((_, reject) => {
                init?.signal?.addEventListener('abort', () =>
                  reject(new DOMException('aborted', 'AbortError')),
                );
              });
            }) as unknown as typeof fetch,
          }),
        });
        const nonCooperative: EvidenceAdapter = {
          name: 'Hanging Adapter',
          sourceType: 'network',
          claimDomains: ['test'],
          canVerify: () => true,
          fetchEvidence: () => new Promise(() => undefined),
        };
        const timeoutVerifier = new ClaimVerificationService(
          { get: () => undefined } as unknown as ConfigService,
          undefined,
          undefined,
          [partialRipe, nonCooperative],
        );
        (timeoutVerifier as unknown as { evidenceAdapters: EvidenceAdapter[] }).evidenceAdapters = [
          partialRipe,
          nonCooperative,
        ];
        (timeoutVerifier as unknown as { adapterTimeoutMs: number; adapterGraceMs: number }).adapterTimeoutMs = 150;
        (timeoutVerifier as unknown as { adapterTimeoutMs: number; adapterGraceMs: number }).adapterGraceMs = 60;
        jest.spyOn(timeoutVerifier, 'searchWikipedia').mockResolvedValue([]);
        jest.spyOn(timeoutVerifier, 'searchGdelt').mockResolvedValue([]);
        const partialRes = await timeoutVerifier.verifySingleClaim({
          claim: 'Check 1.1.1.1 and 8.8.8.8 routing',
          type: 'factual',
          verifiability: 'verifiable',
          sources: [],
          firstSeen: '2026-12-28T00:00:00.000Z',
          frequency: 1,
        });
        expect(partialRes.evidenceSources?.map((e) => e.source)).toEqual(['RIPEstat: 1.1.1.1']);
        expect(partialRipe.getHealth().degraded).toBe(true);

        // applyPlatformCredibilityWeighting ignores neutral evidence completely.
        const credVerifier = new ClaimVerificationService(
          { get: () => undefined } as unknown as ConfigService,
          { getPlatformScore: () => 0.5 } as never,
        );
        const blended = (
          credVerifier as unknown as {
            applyPlatformCredibilityWeighting: (c: number, ev: unknown[]) => number;
          }
        ).applyPlatformCredibilityWeighting(0.1, [
          {
            source: 'RDAP',
            sourceType: 'network',
            credibilityScore: 0.95,
            data: {},
            excerpt: 'Registration info',
            relevance: 0.9,
            freshness: 0.9,
            stance: 'neutral',
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ]);
        expect(blended).toBe(0.1);

      // NetOpsHttpClient resolves globalThis.fetch dynamically at call time (not constructor capture).
      const prevFetch = globalThis.fetch;
      const sentinelFetch = jest.fn(async () => {
        throw new Error('Sentinel fetch should not be captured at construction');
      }) as unknown as typeof fetch;
      const dynamicFetch = jest.fn(async () => jsonResponse({ dynamic: true })) as unknown as typeof fetch;
      try {
        globalThis.fetch = sentinelFetch;
        const dynamicClient = new NetOpsHttpClient({ rateLimiter: fastLimiter() });
        globalThis.fetch = dynamicFetch;
        const payload = await dynamicClient.getJson<{ dynamic: boolean }>({
          platform: 'ripestat',
          url: 'https://stat.ripe.net/data/network-info/data.json?resource=1.1.1.1',
        });
        expect(payload).toEqual({ dynamic: true });
        expect(sentinelFetch).not.toHaveBeenCalled();
        expect(dynamicFetch).toHaveBeenCalledTimes(1);
      } finally {
        globalThis.fetch = prevFetch;
      }
      } finally {
        await moduleRef.close();
      }
    });

    it('enforces Round 16 validation, resource reconciliation, crt.sh filtering, epoch bounds, verified CF anomalies, and HTTP cache revalidation', async () => {
      // 1. ASN verb cues, grouped/decimal false-positive guards, Unicode IDN and percent-encoded domain extraction (Codex P2-8; Claude P2-5, P2-8).
      expect(extractNetOpsTargets('AS 13335 ANNOUNCES NEW PREFIXES', []).asns).toEqual(['13335']);
      expect(extractNetOpsTargets('AS 13335 IS DOWN', []).asns).toEqual(['13335']);
      expect(extractNetOpsTargets('MARKETS FALL AS 1,000 JOBS CUT', []).asns).toEqual([]);
      expect(extractNetOpsTargets('INTERNET DOWN AS 1,000 PROTEST', []).asns).toEqual([]);
      expect(extractNetOpsTargets('AS 100,000 LOSE ACCESS', []).asns).toEqual([]);
      expect(extractNetOpsTargets('IRAN OUTAGE AS 2.5M OFFLINE', []).asns).toEqual([]);
      expect(extractNetOpsTargets('m\u00fcnchen.de outage', []).domains).toEqual(['xn--mnchen-3ya.de']);
      expect(extractNetOpsTargets('https://EXAMPLE.com%2Fevil.com', []).domains).toEqual(['example.com']);

      // 2. RIPEstat data.resource mismatch rejected & not cached, partial/non-integer ris-prefixes handled accurately (Codex P1-5, P2-10).
      const mismatchFetch = jest.fn(async (url: string | URL | Request) => {
        const s = String(url);
        if (s.includes('as-overview')) {
          return jsonResponse({ status: 'ok', status_code: 200, data: { resource: '16509', holder: 'AMAZON-02', announced: true } });
        }
        if (s.includes('ris-prefixes')) {
          return jsonResponse({ status: 'ok', status_code: 200, data: { resource: '16509', counts: { v4: { originating: 280 }, v6: { originating: 20 } } } });
        }
        return jsonResponse({}, 404);
      }) as unknown as typeof fetch;
      const mismatchRipe = new RipeStatEvidenceAdapter({
        nowFn: fixedNowFn,
        http: new NetOpsHttpClient({ nowFn: fixedNowFn, fetchFn: mismatchFetch, rateLimiter: fastLimiter() }),
      });
      expect(await mismatchRipe.fetchEvidence({ claim: 'Check AS14593', entities: [] })).toEqual([]);
      expect(mismatchRipe.getHealth().degraded).toBe(true);

      const mismatchPivot = new InfraPivotEvidenceAdapter({
        nowFn: fixedNowFn,
        http: new NetOpsHttpClient({ nowFn: fixedNowFn, fetchFn: mismatchFetch, rateLimiter: fastLimiter() }),
      });
      expect(await mismatchPivot.fetchEvidence({ claim: 'Check AS14593', entities: [] })).toEqual([]);
      expect(mismatchPivot.getHealth().degraded).toBe(true);

      const partialPrefixAdapter = new RipeStatEvidenceAdapter({
        nowFn: fixedNowFn,
        http: new NetOpsHttpClient({
          nowFn: fixedNowFn,
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            const s = String(url);
            if (s.includes('as-overview')) {
              return jsonResponse({ status: 'ok', status_code: 200, data: { resource: '13335', holder: 'CLOUDFLARENET', announced: true } });
            }
            if (s.includes('ris-prefixes')) {
              return jsonResponse({ status: 'ok', status_code: 200, data: { resource: '13335', counts: { v4: { originating: 280 }, v6: { originating: null } } } });
            }
            return jsonResponse({}, 404);
          }) as unknown as typeof fetch,
        }),
      });
      const partialRes = await partialPrefixAdapter.fetchEvidence({ claim: 'Check AS13335', entities: [] });
      expect(partialRes).toHaveLength(1);
      expect(partialRes[0]?.excerpt).toContain('v4=280, v6=unknown');
      expect(partialRes[0]?.excerpt).not.toContain('v6=0');
      expect(partialPrefixAdapter.getHealth().degraded).toBe(true);

      const invalidPrefixAdapter = new RipeStatEvidenceAdapter({
        nowFn: fixedNowFn,
        http: new NetOpsHttpClient({
          nowFn: fixedNowFn,
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            const s = String(url);
            if (s.includes('as-overview')) {
              return jsonResponse({ status: 'ok', status_code: 200, data: { resource: '13335', holder: 'CLOUDFLARENET', announced: true } });
            }
            if (s.includes('ris-prefixes')) {
              return jsonResponse({ status: 'ok', status_code: 200, data: { resource: '13335', counts: { v4: { originating: -1 }, v6: { originating: 2.5 } } } });
            }
            return jsonResponse({}, 404);
          }) as unknown as typeof fetch,
        }),
      });
      const invalidRes = await invalidPrefixAdapter.fetchEvidence({ claim: 'Check AS13335', entities: [] });
      expect(invalidRes[0]?.excerpt).toContain('prefix count unavailable');
      expect(invalidRes[0]?.data['announcedPrefixCount']).toBeNull();

      // 3. crt.sh excludes null, empty, unrelated, and expired certs; RDAP domain label uses registrableDomain (Codex P2-11; Claude P2-7).
      const fixedNowMs = Date.parse('2026-12-28T05:00:00.000Z');
      const filteredCrt = summarizeCrtShRecords(
        'example.com',
        [
          null as never,
          {},
          { issuer_name: 'OtherCA', common_name: 'different.org', not_before: '2025-01-01T00:00:00', not_after: '2035-01-01T00:00:00' },
          { issuer_name: 'ExpiredCA', common_name: 'old.example.com', not_before: '2016-01-01T00:00:00', not_after: '2018-01-01T00:00:00' },
          { issuer_name: 'ActiveCA', common_name: 'api.example.com', not_before: '2026-01-01T00:00:00', not_after: '2035-01-01T00:00:00' },
        ],
        fixedNowMs,
      );
      expect(filteredCrt.certificateCount).toBe(1);
      expect(filteredCrt.issuers).toEqual(['ActiveCA']);
      expect(filteredCrt.subdomains).toEqual(['api.example.com']);

      const subPivot = new InfraPivotEvidenceAdapter({
        nowFn: () => fixedNowMs,
        http: new NetOpsHttpClient({
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            if (String(url).includes('crt.sh')) return jsonResponse([], 500);
            return jsonResponse({ objectClassName: 'domain', ldhName: 'EXAMPLE.COM', handle: 'DOM-1' });
          }) as unknown as typeof fetch,
        }),
      });
      const subRes = await subPivot.fetchEvidence({ claim: 'Check www.example.com', entities: [] });
      expect(subRes[0]?.source).toBe('Infra Pivot (RDAP Domain): example.com');
      expect((subRes[0]?.data['provenance'] as { degradedMode: boolean }).degradedMode).toBe(false);
      expect(subPivot.getHealth().degraded).toBe(true);

      // 4. IODA rejects millisecond timestamps so they never evict valid second-resolution alerts (Codex P2-9; Claude P2-6).
      const validSec = 1766800000;
      const activeIoda = selectActiveIodaAlerts(
        [
          { datasource: 'bgp', entity: { type: 'country', code: 'IR', name: 'Iran' }, time: validSec, level: 'critical' },
          { datasource: 'bgp', entity: { type: 'country', code: 'IR', name: 'Iran' }, time: 1766900000000, level: 'normal' },
          { datasource: 'bgp', entity: { type: 'country', code: 'IQ', name: 'Iraq' }, time: 1766800000000, level: 'critical' },
        ],
        { maxEpochSec: validSec + 60 },
      );
      expect(activeIoda).toHaveLength(1);
      expect(activeIoda[0]?.entity?.code).toBe('IR');
      expect(activeIoda[0]?.time).toBe(validSec);

      // 5. Cloudflare anomalies skip UNVERIFIED entries while accepting VERIFIED and omitted statuses (Codex P2-12).
      const cfMapped = mapCloudflareAnomalies(
        [
          { uuid: 'u1', type: 'LOCATION', status: 'UNVERIFIED', startDate: '2026-12-28T04:00:00Z', locationDetails: { code: 'IR', name: 'Iran' } },
          { uuid: 'v1', type: 'LOCATION', status: 'VERIFIED', startDate: '2026-12-28T04:00:00Z', locationDetails: { code: 'IR', name: 'Iran' } },
          { uuid: 'n1', type: 'LOCATION', startDate: '2026-12-28T04:00:00Z', locationDetails: { code: 'DE', name: 'Germany' } },
        ],
        '2026-12-28T05:00:00.000Z',
      );
      expect(cfMapped.map((s) => s.id)).toEqual(['cf-anomaly-v1', 'cf-anomaly-n1']);

      // 6. NetOpsHttpClient runs caller validate on both cache hits and coalesced in-flight callers (Codex P2-13).
      let resolveDeferred!: (res: Response) => void;
      let markStarted!: () => void;
      const deferredStarted = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const deferredFetch = jest.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveDeferred = resolve;
            markStarted();
          }),
      ) as unknown as typeof fetch;
      const validatingClient = new NetOpsHttpClient({ fetchFn: deferredFetch, rateLimiter: fastLimiter() });
      const firstInFlight = validatingClient.getJson<{ resource: string }>({
        platform: 'ripestat',
        url: 'https://stat.ripe.net/data/as-overview/data.json?resource=AS14593',
        cacheKey: 'shared-validate-key',
        cacheTtlMs: 60_000,
      });
      const secondInFlight = validatingClient.getJson<{ resource: string }>({
        platform: 'ripestat',
        url: 'https://stat.ripe.net/data/as-overview/data.json?resource=AS14593',
        cacheKey: 'shared-validate-key',
        cacheTtlMs: 60_000,
        validate: (p) => {
          if (p.resource !== '14593') throw new Error('in-flight mismatch');
        },
      });
      await deferredStarted;
      resolveDeferred(jsonResponse({ resource: '16509' }));
      await expect(firstInFlight).resolves.toEqual({ resource: '16509' });
      await expect(secondInFlight).rejects.toThrow('in-flight mismatch');
      await expect(
        validatingClient.getJson<{ resource: string }>({
          platform: 'ripestat',
          url: 'https://stat.ripe.net/data/as-overview/data.json?resource=AS14593',
          cacheKey: 'shared-validate-key',
          cacheTtlMs: 60_000,
          validate: (p) => {
            if (p.resource !== '14593') throw new Error('cache mismatch');
          },
        }),
      ).rejects.toThrow('cache mismatch');
    });

    it('enforces Round 17 script-aware domain scanning, ASN comma/prose guards, IP/country/RDAP reconciliation, active crt.sh dates, and IODA bounds', async () => {
      // 1. Script-aware domain extraction and ASN comma/prose guards (Claude P2-7, P2-8).
      expect(extractNetOpsTargets('\u8bbf\u95eeexample.com\u5931\u8d25', []).domains).toEqual(['example.com']);
      expect(extractNetOpsTargets('\u0441\u0430\u0439\u0442example.com', []).domains).toEqual(['example.com']);
      expect(extractNetOpsTargets('see example.com%', []).domains).toEqual(['example.com']);
      expect(extractNetOpsTargets('AS13335,15169 leaked', []).asns).toEqual(['13335']);
      expect(extractNetOpsTargets('STRIKE AS 5000 WERE AFFECTED BY LAYOFFS', []).asns).toEqual([]);

      // 2. IP CIDR / range helpers (IPv4 & IPv6).
      expect(ipInCidr('1.1.1.1', '1.1.1.0/24')).toBe(true);
      expect(ipInCidr('8.8.8.8', '1.1.1.0/24')).toBe(false);
      expect(ipInCidr('2606:4700:4700::1111', '2606:4700::/32')).toBe(true);
      expect(ipInCidr('2001:4860:4860::8888', '2606:4700::/32')).toBe(false);
      expect(ipInRange('1.1.1.5', '1.1.1.0', '1.1.1.255')).toBe(true);
      expect(ipInRange('8.8.8.8', '1.1.1.0', '1.1.1.255')).toBe(false);

      // 3. RIPEstat network-info mismatch rejected & not cached in both adapters (Codex P1-6).
      const mismatchedIpFetch = jest.fn(async () =>
        jsonResponse({ status: 'ok', status_code: 200, data: { resource: '1.1.1.1', prefix: '1.1.1.0/24', asns: ['13335'] } }),
      ) as unknown as typeof fetch;
      const ripeIpMismatch = new RipeStatEvidenceAdapter({
        nowFn: fixedNowFn,
        http: new NetOpsHttpClient({ nowFn: fixedNowFn, fetchFn: mismatchedIpFetch, rateLimiter: fastLimiter() }),
      });
      expect(await ripeIpMismatch.fetchEvidence({ claim: 'Check 8.8.8.8', entities: [] })).toEqual([]);
      expect(ripeIpMismatch.getHealth().degraded).toBe(true);

      const pivotIpMismatch = new InfraPivotEvidenceAdapter({
        nowFn: fixedNowFn,
        http: new NetOpsHttpClient({ nowFn: fixedNowFn, fetchFn: mismatchedIpFetch, rateLimiter: fastLimiter() }),
      });
      expect(await pivotIpMismatch.fetchEvidence({ claim: 'Check 8.8.8.8', entities: [] })).toEqual([]);
      expect(pivotIpMismatch.getHealth().degraded).toBe(true);

      // 4. RIPEstat country resource mismatch (string 'IQ' and non-string ['IQ']) rejected in both Signal & Evidence adapters (Claude P2-10, P2-13).
      const sampleStats = Array.from({ length: 6 }, (_, idx) => ({
        timeline: [{ endtime: new Date(Date.parse('2026-12-22T00:00:00Z') + idx * 86_400_000).toISOString() }],
        v4_prefixes_ris: 5000,
        asns_ris: 350,
      }));
      for (const badResource of ['IQ', ['IQ']]) {
        const badCcFetch = jest.fn(async () =>
          jsonResponse({ status: 'ok', status_code: 200, data: { resource: badResource, stats: sampleStats } }),
        ) as unknown as typeof fetch;
        const badCcSig = new RipeStatSignalAdapter({
          nowFn: fixedNowFn,
          http: new NetOpsHttpClient({ nowFn: fixedNowFn, fetchFn: badCcFetch, rateLimiter: fastLimiter() }),
          watchlist: () => ['IR'],
        });
        await expect(
          badCcSig.fetchSignals({ keywords: [], startDate: '2026-12-21T00:00:00Z', endDate: '2026-12-28T00:00:00Z' }),
        ).rejects.toThrow(/resource mismatch/);
        expect(badCcSig.getHealth().degraded).toBe(true);

        const badCcEv = new RipeStatEvidenceAdapter({
          nowFn: fixedNowFn,
          http: new NetOpsHttpClient({ nowFn: fixedNowFn, fetchFn: badCcFetch, rateLimiter: fastLimiter() }),
        });
        expect(await badCcEv.fetchEvidence({ claim: 'Internet outage in Iran', entities: [] })).toEqual([]);
        expect(badCcEv.getHealth().degraded).toBe(true);
      }

      // 5. Empty { status: 'ok', data: {} } for ris-prefixes reports "not reported" (never "lookup degraded") with degradedMode=false (Claude P2-10).
      const emptyCountsRipe = new RipeStatEvidenceAdapter({
        nowFn: fixedNowFn,
        http: new NetOpsHttpClient({
          nowFn: fixedNowFn,
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            if (String(url).includes('as-overview')) {
              return jsonResponse({ status: 'ok', status_code: 200, data: { resource: '13335', holder: 'CLOUDFLARENET', announced: true } });
            }
            return jsonResponse({ status: 'ok', status_code: 200, data: {} });
          }) as unknown as typeof fetch,
        }),
      });
      const emptyCountsOut = await emptyCountsRipe.fetchEvidence({ claim: 'Check AS13335', entities: [] });
      expect(emptyCountsOut[0]?.excerpt).toContain('prefix count not reported');
      expect(emptyCountsOut[0]?.excerpt).not.toContain('lookup degraded');
      expect((emptyCountsOut[0]?.data['provenance'] as { degradedMode: boolean }).degradedMode).toBe(false);

      // 6. RDAP domain / autnum / IP mismatches rejected before caching (Claude P2-11).
      const badRdapAll = new InfraPivotEvidenceAdapter({
        nowFn: fixedNowFn,
        http: new NetOpsHttpClient({
          nowFn: fixedNowFn,
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            const s = String(url);
            if (s.includes('rdap.org/domain/example.com')) {
              return jsonResponse({ objectClassName: 'domain', ldhName: 'EVIL.ORG', handle: 'BAD-1' });
            }
            if (s.includes('rdap.org/autnum/13335')) {
              return jsonResponse({ objectClassName: 'autnum', startAutnum: 999, endAutnum: 999, handle: 'AS999' });
            }
            if (s.includes('rdap.org/ip/1.1.1.1')) {
              return jsonResponse({ objectClassName: 'ip network', startAddress: '8.8.8.0', endAddress: '8.8.8.255', name: 'WRONG' });
            }
            return jsonResponse({}, 404);
          }) as unknown as typeof fetch,
        }),
      });
      expect(await badRdapAll.fetchEvidence({ claim: 'Check example.com AS13335 1.1.1.1', entities: [] })).toEqual([]);
      expect(badRdapAll.getHealth().degraded).toBe(true);

      // 7. crt.sh excludes undated, invalid-date, and not-yet-valid certs (Codex P2-9; Claude P2-9, P2-13).
      const fixedNowMs = Date.parse('2026-12-28T05:00:00.000Z');
      const strictCrt = summarizeCrtShRecords(
        'example.com',
        [
          { issuer_name: 'NoAfter', common_name: 'a.example.com', not_after: null as never },
          { issuer_name: 'BadDate', common_name: 'b.example.com', not_before: 'bad', not_after: 'bad' },
          { issuer_name: 'FutureCert', common_name: 'c.example.com', not_before: '2030-01-01T00:00:00', not_after: '2035-01-01T00:00:00' },
          { issuer_name: 'ValidCA', common_name: 'ok.example.com', not_before: '2026-01-01T00:00:00', not_after: '2035-01-01T00:00:00' },
        ],
        fixedNowMs,
      );
      expect(strictCrt.certificateCount).toBe(1);
      expect(strictCrt.subdomains).toEqual(['ok.example.com']);

      // 8. IODA min-epoch and future-skew bounds (Claude P2-13).
      const nowSec = Math.floor(fixedNowMs / 1000);
      expect(
        selectActiveIodaAlerts(
          [
            { datasource: 'bgp', entity: { type: 'country', code: 'IR', name: 'Iran' }, time: 100, level: 'critical' },
            { datasource: 'bgp', entity: { type: 'country', code: 'IQ', name: 'Iraq' }, time: nowSec + 600, level: 'critical' },
            { datasource: 'bgp', entity: { type: 'country', code: 'DE', name: 'Germany' }, time: nowSec, level: 'critical' },
          ],
          { maxEpochSec: nowSec },
        ).map((a) => a.entity?.code),
      ).toEqual(['DE']);
    });

    it('enforces Round 18 non-Latin IDNs, ASN comma-grouping guards, isolated RDAP/RIPEstat mutant killers, strict calendar dates, and IODA wall-clock bounds', async () => {
      // 1. Non-Latin IDN free-text extraction alongside glued script transitions (Codex P2-10; Claude P1-3).
      for (const [text, expectedDomain] of [
        ['outage at \u044f\u043d\u0434\u0435\u043a\u0441.\u0440\u0444 today', 'xn--d1acpjx3f.xn--p1ai'],
        ['\u4f8b\u3048.jp is down', 'xn--r8jz45g.jp'],
        ['see \u043f\u0440\u0438\u043c\u0435\u0440.com now', 'xn--e1afmkfd.com'],
        ['\u043f\u0440\u0438\u043c\u0435\u0440.\u0440\u0444', 'xn--e1afmkfd.xn--p1ai'],
        ['\u4f8b\u5b50.cn', 'xn--fsqu00a.cn'],
        ['\u4e2d\u56fd.cn unreachable', 'xn--fiqs8s.cn'],
        ['\u03b5\u03bb\u03bb\u03ac\u03b4\u03b1.gr down', 'xn--hxakic4aa.gr'],
        ['\u8bbf\u95eeexample.com\u5931\u8d25', 'example.com'],
        ['\u0441\u0430\u0439\u0442example.com', 'example.com'],
        ['see example.com%', 'example.com'],
      ] as const) {
        expect(extractNetOpsTargets(text, []).domains).toEqual([expectedDomain]);
      }

      // 2. ASN comma-grouping rejection vs comma-separated ASN list (Codex P2-9; Claude P2-1).
      for (const grouped of [
        'ASN: 13,335 leaked',
        'ASN:13,335',
        'AS13,335 leaked',
        'AS-13,335 leaked',
        'AS 13,335 leaked',
      ]) {
        expect(extractNetOpsTargets(grouped, []).asns).toEqual([]);
      }
      expect(extractNetOpsTargets('AS 13335,15169 leaked', []).asns).toEqual(['13335']);

      // 3. Isolated RIPEstat prefix containment mutant killer (matching resource, wrong prefix).
      const prefixOnlyMismatchFetch = jest.fn(async () =>
        jsonResponse({ status: 'ok', status_code: 200, data: { resource: '1.1.1.1', prefix: '8.8.8.0/24', asns: ['13335'] } }),
      ) as unknown as typeof fetch;
      const ripePrefixMismatch = new RipeStatEvidenceAdapter({
        nowFn: fixedNowFn,
        http: new NetOpsHttpClient({ nowFn: fixedNowFn, fetchFn: prefixOnlyMismatchFetch, rateLimiter: fastLimiter() }),
      });
      expect(await ripePrefixMismatch.fetchEvidence({ claim: 'Check 1.1.1.1', entities: [] })).toEqual([]);
      expect(ripePrefixMismatch.getHealth().degraded).toBe(true);

      const pivotPrefixMismatch = new InfraPivotEvidenceAdapter({
        nowFn: fixedNowFn,
        http: new NetOpsHttpClient({ nowFn: fixedNowFn, fetchFn: prefixOnlyMismatchFetch, rateLimiter: fastLimiter() }),
      });
      expect(await pivotPrefixMismatch.fetchEvidence({ claim: 'Check 1.1.1.1', entities: [] })).toEqual([]);
      expect(pivotPrefixMismatch.getHealth().degraded).toBe(true);

      // 4. Isolated RDAP domain / IP / autnum validation mutant killers (Codex P1-5; Claude P2-6).
      const rdapRejectCases: Array<{ label: string; claim: string; body: Record<string, unknown> }> = [
        {
          label: 'domain wrong objectClassName with matching ldhName',
          claim: 'Check example.com',
          body: { objectClassName: 'entity', ldhName: 'EXAMPLE.COM', handle: 'DOM-1' },
        },
        {
          label: 'domain matching ldhName with conflicting self link',
          claim: 'Check example.com',
          body: {
            objectClassName: 'domain',
            ldhName: 'EXAMPLE.COM',
            links: [{ rel: 'self', href: 'https://rdap.org/domain/different.org' }],
          },
        },
        {
          label: 'ip wrong objectClassName with matching range',
          claim: 'Check 1.1.1.1',
          body: { objectClassName: 'domain', startAddress: '1.1.1.0', endAddress: '1.1.1.255', name: 'NET' },
        },
        {
          label: 'ip partial startAddress without endAddress',
          claim: 'Check 1.1.1.1',
          body: { objectClassName: 'ip network', startAddress: '8.8.8.0', name: 'PARTIAL' },
        },
        {
          label: 'ip cidr0_cidrs-only mismatch',
          claim: 'Check 1.1.1.1',
          body: { objectClassName: 'ip network', cidr0_cidrs: [{ v4prefix: '8.8.8.0', length: 24 }], name: 'NET' },
        },
        {
          label: 'ip handle-CIDR-only mismatch',
          claim: 'Check 1.1.1.1',
          body: { objectClassName: 'ip network', handle: '8.8.8.0/24', name: 'NET' },
        },
        {
          label: 'ip matching range with conflicting self link',
          claim: 'Check 1.1.1.1',
          body: {
            objectClassName: 'ip network',
            startAddress: '1.1.1.0',
            endAddress: '1.1.1.255',
            links: [{ rel: 'self', href: 'https://rdap.org/ip/8.8.8.0/24' }],
          },
        },
        {
          label: 'autnum wrong objectClassName with matching range',
          claim: 'Check AS13335',
          body: { objectClassName: 'entity', startAutnum: 13335, endAutnum: 13335, handle: 'AS13335' },
        },
        {
          label: 'autnum handle-only mismatch',
          claim: 'Check AS13335',
          body: { objectClassName: 'autnum', handle: 'AS999', name: 'WRONG' },
        },
        {
          label: 'autnum matching range with conflicting handle',
          claim: 'Check AS13335',
          body: { objectClassName: 'autnum', startAutnum: 13335, endAutnum: 13335, handle: 'AS999' },
        },
        {
          label: 'autnum matching range with conflicting self link',
          claim: 'Check AS13335',
          body: {
            objectClassName: 'autnum',
            startAutnum: 13335,
            endAutnum: 13335,
            links: [{ rel: 'self', href: 'https://rdap.org/autnum/999' }],
          },
        },
      ];
      for (const tc of rdapRejectCases) {
        const adp = new InfraPivotEvidenceAdapter({
          nowFn: fixedNowFn,
          http: new NetOpsHttpClient({
            nowFn: fixedNowFn,
            rateLimiter: fastLimiter(),
            fetchFn: jest.fn(async (url: string | URL | Request) => {
              if (String(url).includes('rdap.org/')) return jsonResponse(tc.body);
              return jsonResponse({ status: 'ok', status_code: 200, data: {} });
            }) as unknown as typeof fetch,
          }),
        });
        const res = await adp.fetchEvidence({ claim: tc.claim, entities: [] });
        expect({ label: tc.label, res, degraded: adp.getHealth().degraded }).toEqual({
          label: tc.label,
          res: [],
          degraded: true,
        });
      }

      // 5. crt.sh invalid not_before with valid future not_after and rollover calendar dates (Codex P2-11; Claude P2-6).
      const fixedNowMs = Date.parse('2026-12-28T05:00:00.000Z');
      const strictDatesCrt = summarizeCrtShRecords(
        'example.com',
        [
          { issuer_name: 'BadBefore', common_name: 'a.example.com', not_before: 'bad', not_after: '2035-01-01T00:00:00' },
          { issuer_name: 'Rollover', common_name: 'b.example.com', not_before: '2026-01-01T00:00:00', not_after: '2030-02-31T00:00:00' },
          { issuer_name: 'ValidCA', common_name: 'ok.example.com', not_before: '2026-01-01T00:00:00', not_after: '2035-01-01T00:00:00' },
        ],
        fixedNowMs,
      );
      expect(strictDatesCrt.certificateCount).toBe(1);
      expect(strictDatesCrt.subdomains).toEqual(['ok.example.com']);

      // 6. IODA fetchSignals enforces wall-clock nowSec even when caller passes a far-future endDate (Codex P2-12).
      const nowSec = Math.floor(fixedNowMs / 1000);
      const future2030Sec = Math.floor(Date.parse('2030-01-01T00:00:00Z') / 1000);
      const iodaFutureAdapter = new IodaSignalAdapter({
        nowFn: () => fixedNowMs,
        http: new NetOpsHttpClient({
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            if (new URL(String(url)).searchParams.get('entityType') === 'country') {
              return jsonResponse({
                data: [
                  {
                    datasource: 'bgp',
                    entity: { code: 'IR', name: 'Iran', type: 'country' },
                    time: future2030Sec,
                    level: 'critical',
                    value: 10,
                    historyValue: 100,
                  },
                  {
                    datasource: 'bgp',
                    entity: { code: 'DE', name: 'Germany', type: 'country' },
                    time: nowSec,
                    level: 'critical',
                    value: 10,
                    historyValue: 100,
                  },
                ],
              });
            }
            return jsonResponse({ data: [] });
          }) as unknown as typeof fetch,
        }),
      });
      const iodaFutureSignals = await iodaFutureAdapter.fetchSignals({
        keywords: [],
        startDate: '2026-12-28T00:00:00.000Z',
        endDate: '2035-01-01T00:00:00.000Z',
      });
      expect(iodaFutureSignals.map((s) => s.metadata['countryCode'])).toEqual(['DE']);
    });

    it('enforces Round 19 ASN lists, live ARIN/AFRINIC RDAP shapes, role filtering, cache/window isolation, strict dates, IODA case-insensitive clearance, and Cloudflare row isolation', async () => {
      // 1. Unambiguous ASN lists extract cleanly while ambiguous thousands-grouped integers fail closed.
      expect(extractNetOpsTargets('AS174,701,1299 leaked', []).asns).toEqual(['174']);
      expect(extractNetOpsTargets('AS701, 702 leaked routes', []).asns).toEqual(['701']);
      expect(extractNetOpsTargets('AS701, AS702 leaked routes', []).asns).toEqual(['701', '702']);
      expect(extractNetOpsTargets('AS13,335 leaked', []).asns).toEqual([]);
      expect(extractNetOpsTargets('ASN: 13,335 leaked', []).asns).toEqual([]);

      // 2. Live ARIN & AFRINIC RDAP record shapes accepted with degraded: false (Claude P1-1).
      const realRdapCases: Array<{ claim: string; expectedSource: string; body: Record<string, unknown> }> = [
        {
          claim: '8.8.8.8 is down',
          expectedSource: 'Infra Pivot (RDAP IP): 8.8.8.8',
          body: {
            objectClassName: 'ip network',
            startAddress: '8.8.8.0',
            endAddress: '8.8.8.255',
            name: 'GOGL',
            links: [{ rel: 'self', href: 'https://rdap.arin.net/registry/ip/8.8.8.0' }],
          },
        },
        {
          claim: '2001:4860:4860::8888 is down',
          expectedSource: 'Infra Pivot (RDAP IP): 2001:4860:4860::8888',
          body: {
            objectClassName: 'ip network',
            startAddress: '2001:4860::',
            endAddress: '2001:4860:ffff:ffff:ffff:ffff:ffff:ffff',
            name: 'GOOGLE-IPV6',
            links: [{ rel: 'self', href: 'https://rdap.arin.net/registry/ip/2001:4860::' }],
          },
        },
        {
          claim: '196.216.2.1 is down',
          expectedSource: 'Infra Pivot (RDAP IP): 196.216.2.1',
          body: {
            objectClassName: 'ip network',
            startAddress: '196.216.2.0',
            endAddress: '196.216.3.255',
            name: 'AFRINIC-ZA',
            links: [{ rel: 'self', href: 'https://rdap.afrinic.net/rdap/ip/196.216.2.0 - 196.216.3.255' }],
          },
        },
        {
          claim: 'Check AS722',
          expectedSource: 'Infra Pivot (RDAP ASN): AS722',
          body: {
            objectClassName: 'autnum',
            startAutnum: 721,
            endAutnum: 726,
            handle: 'AS721',
            name: 'ARIN-BLOCK',
            links: [{ rel: 'self', href: 'https://rdap.arin.net/registry/autnum/721' }],
          },
        },
      ];
      for (const tc of realRdapCases) {
        const adp = new InfraPivotEvidenceAdapter({
          nowFn: fixedNowFn,
          http: new NetOpsHttpClient({
            nowFn: fixedNowFn,
            rateLimiter: fastLimiter(),
            fetchFn: jest.fn(async (url: string | URL | Request) => {
              if (String(url).includes('rdap.org/')) return jsonResponse(tc.body);
              return jsonResponse({ status: 'ok', status_code: 200, data: {} });
            }) as unknown as typeof fetch,
          }),
        });
        const out = await adp.fetchEvidence({ claim: tc.claim, entities: [] });
        expect({ source: out[0]?.source, degraded: adp.getHealth().degraded }).toEqual({
          source: tc.expectedSource,
          degraded: false,
        });
      }

      // 3. RDAP abuse-only entity is never presented as registrar/org (Codex P2-11).
      const abuseOnlySummary = summarizeRdapRecord({
        objectClassName: 'domain',
        ldhName: 'EXAMPLE.COM',
        entities: [
          {
            roles: ['abuse'],
            vcardArray: ['vcard', [['fn', {}, 'text', 'Abuse Desk']]],
          },
        ],
      });
      expect(abuseOnlySummary.registrarOrOrg).toBeNull();
      const abusePivot = new InfraPivotEvidenceAdapter({
        nowFn: fixedNowFn,
        http: new NetOpsHttpClient({
          nowFn: fixedNowFn,
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            if (String(url).includes('rdap.org/')) {
              return jsonResponse({
                objectClassName: 'domain',
                ldhName: 'EXAMPLE.COM',
                entities: [{ roles: ['abuse'], vcardArray: ['vcard', [['fn', {}, 'text', 'Abuse Desk']]] }],
              });
            }
            return jsonResponse({}, 404);
          }) as unknown as typeof fetch,
        }),
      });
      const abuseOut = await abusePivot.fetchEvidence({ claim: 'Check example.com', entities: [] });
      expect(abuseOut[0]?.excerpt).toContain('registrar/org=unknown');
      expect(abuseOut[0]?.excerpt).not.toContain('Abuse Desk');

      // 4. RIPEstat distinct request windows do not share cached telemetry and reject rollover dates (Codex P2-7, P2-8).
      const ripeNowMs = Date.parse('2026-12-28T11:00:00.000Z');
      let ripeFetchCount = 0;
      const ripeWindowAdapter = new RipeStatEvidenceAdapter({
        nowFn: () => ripeNowMs,
        http: new NetOpsHttpClient({
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async () => {
            ripeFetchCount += 1;
            return jsonResponse({
              status: 'ok',
              status_code: 200,
              data: {
                resource: 'IR',
                stats: [
                  { timeline: [{ endtime: '2026-12-28T09:50:00Z' }], v4_prefixes_ris: 1000, asns_ris: 100 },
                  { timeline: [{ endtime: '2026-12-28T10:00:00Z' }], v4_prefixes_ris: 1000, asns_ris: 100 },
                  { timeline: [{ endtime: '2026-12-28T10:55:00Z' }], v4_prefixes_ris: 300, asns_ris: 30 },
                  { timeline: [{ endtime: '2030-02-31T00:00:00Z' }], v4_prefixes_ris: 100, asns_ris: 10 },
                ],
              },
            });
          }) as unknown as typeof fetch,
        }),
      });
      const ev1055 = await ripeWindowAdapter.fetchEvidence({
        claim: 'Internet outage in Iran',
        entities: [],
        timeRange: { start: '2026-12-28T09:00:00Z', end: '2026-12-28T10:55:00Z' },
      });
      const ev1005 = await ripeWindowAdapter.fetchEvidence({
        claim: 'Internet outage in Iran',
        entities: [],
        timeRange: { start: '2026-12-28T09:00:00Z', end: '2026-12-28T10:05:00Z' },
      });
      expect(ripeFetchCount).toBe(2);
      expect(ev1055[0]?.excerpt).toContain('2026-12-28T10:55:00.000Z');
      expect(ev1055[0]?.excerpt).not.toContain('2030-');
      expect(ev1005[0]?.excerpt).toContain('2026-12-28T10:00:00.000Z');
      expect(ev1005[0]?.data['isAnomaly']).toBe(false);
      expect(
        analyzeCountryRoutingHealth('IR', [
          { timeline: [{ endtime: '2026-12-28T10:00:00Z' }], v4_prefixes_ris: 1000, asns_ris: 100 },
          { timeline: [{ endtime: '2030-02-31T00:00:00Z' }], v4_prefixes_ris: 100, asns_ris: 10 },
        ]),
      ).toBeNull();

      // 5. IODA distinct request windows & case-insensitive clearance (Codex P2-7, P2-10).
      const t1003 = Math.floor(Date.parse('2026-12-28T10:03:00Z') / 1000);
      const t1002 = Math.floor(Date.parse('2026-12-28T10:02:00Z') / 1000);
      expect(
        selectActiveIodaAlerts([
          { datasource: 'bgp', entity: { type: 'country', code: 'IR', name: 'Iran' }, time: t1002, level: 'critical' },
          { datasource: 'bgp', entity: { type: 'country', code: 'ir', name: 'Iran' }, time: t1002 + 50, level: 'normal' },
        ]),
      ).toEqual([]);

      let iodaFetchCount = 0;
      const iodaWindowAdapter = new IodaSignalAdapter({
        nowFn: () => Date.parse('2026-12-28T10:10:00Z'),
        http: new NetOpsHttpClient({
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            iodaFetchCount += 1;
            if (new URL(String(url)).searchParams.get('entityType') === 'country') {
              return jsonResponse({
                data: [
                  { datasource: 'bgp', entity: { type: 'country', code: 'IR', name: 'Iran' }, time: t1003, level: 'critical', value: 10, historyValue: 100 },
                ],
              });
            }
            return jsonResponse({ data: [] });
          }) as unknown as typeof fetch,
        }),
      });
      const ioda1004 = await iodaWindowAdapter.fetchSignals({
        keywords: [],
        startDate: '2026-12-28T09:00:00Z',
        endDate: '2026-12-28T10:04:00Z',
      });
      const ioda1001 = await iodaWindowAdapter.fetchSignals({
        keywords: [],
        startDate: '2026-12-28T09:00:00Z',
        endDate: '2026-12-28T10:01:00Z',
      });
      expect(iodaFetchCount).toBe(4);
      expect(ioda1004).toHaveLength(1);
      expect(ioda1001).toHaveLength(0);

      // 6. Cloudflare Radar isolates malformed rows, rejects rollover/future dates, and sets lastSuccessAt after mapping (Codex P2-8, P2-9).
      const cfOut = mapCloudflareOutages(
        [
          { id: 'de-ok', startDate: '2026-12-28T04:00:00Z', locations: ['DE'], outage: { outageType: 'REGIONAL' } },
          { id: 'ir-bad', startDate: '2026-12-28T04:00:00Z', locations: ['IR'], eventType: 3 as unknown as string },
          { id: 'rollover', startDate: '2030-02-31T00:00:00Z', locations: ['US'], outage: { outageType: 'REGIONAL' } },
        ],
        '2026-12-28T05:00:00.000Z',
      );
      expect(cfOut.map((s) => s.id)).toEqual(['cf-outage-de-ok-DE']);

      const cfAdapter = new CloudflareRadarSignalAdapter({
        getToken: () => 'cf-secret-token-xyz123',
        nowFn: () => Date.parse('2026-12-28T05:00:00.000Z'),
        http: new NetOpsHttpClient({
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            if (String(url).includes('annotations/outages')) {
              return jsonResponse({
                success: true,
                result: {
                  annotations: [
                    { id: 'de-ok', startDate: '2026-12-28T04:00:00Z', locations: ['DE'], outage: { outageType: 'REGIONAL' } },
                    { id: 'ir-bad', startDate: '2026-12-28T04:00:00Z', locations: ['IR'], eventType: 3 },
                  ],
                },
              });
            }
            return jsonResponse({ success: true, result: { trafficAnomalies: [] } });
          }) as unknown as typeof fetch,
        }),
      });
      const cfSignals = await cfAdapter.fetchSignals({
        keywords: [],
        startDate: '2026-12-27T00:00:00Z',
        endDate: '2026-12-28T05:00:00Z',
      });
      expect(cfSignals.map((s) => s.id)).toEqual(['cf-outage-de-ok-DE']);
      expect(cfAdapter.getHealth().degraded).toBe(false);
    });

    it('Round 20: multi-interval RIPEstat weighting, origin ASN normalization, RDAP CIDR self-links, IODA bounds/levels, Cloudflare nulls/merge, ASN commas, and U.S. targeting', async () => {
      // 1. RIPEstat multi-interval timeline expansion & duration-weighted median (Claude P1-5).
      // Repeat outage returning to an earlier count & recovery returning to an earlier baseline.
      const recoveredHealth = analyzeCountryRoutingHealth('IR', [
        {
          v4_prefixes_ris: 1000,
          asns_ris: 100,
          timeline: [
            { starttime: '2026-12-21T00:00:00Z', endtime: '2026-12-24T00:00:00Z' },
            { starttime: '2026-12-25T00:00:00Z', endtime: '2026-12-28T00:00:00Z' },
          ],
        },
        {
          v4_prefixes_ris: 300,
          asns_ris: 30,
          timeline: [
            { starttime: '2026-12-24T00:00:00Z', endtime: '2026-12-25T00:00:00Z' },
          ],
        },
      ])!;
      expect(recoveredHealth.sampleCount).toBe(3);
      expect(recoveredHealth.latestObservedAt).toBe('2026-12-28T00:00:00.000Z');
      expect(recoveredHealth.latestV4Prefixes).toBe(1000);
      expect(recoveredHealth.isAnomaly).toBe(false);

      // 7-day stable entry collapsed into 1 row + 5 hourly outage entries -> duration-weighted baseline stays 1000!
      const weightedOutage = analyzeCountryRoutingHealth('IR', [
        {
          v4_prefixes_ris: 1000,
          asns_ris: 100,
          timeline: [{ starttime: '2026-12-21T00:00:00Z', endtime: '2026-12-28T00:00:00Z' }],
        },
        {
          v4_prefixes_ris: 300,
          asns_ris: 30,
          timeline: [
            { starttime: '2026-12-28T00:00:00Z', endtime: '2026-12-28T01:00:00Z' },
            { starttime: '2026-12-28T01:00:00Z', endtime: '2026-12-28T02:00:00Z' },
            { starttime: '2026-12-28T02:00:00Z', endtime: '2026-12-28T03:00:00Z' },
            { starttime: '2026-12-28T03:00:00Z', endtime: '2026-12-28T04:00:00Z' },
            { starttime: '2026-12-28T04:00:00Z', endtime: '2026-12-28T05:00:00Z' },
          ],
        },
      ])!;
      expect(weightedOutage.baselineV4Prefixes).toBe(1000);
      expect(weightedOutage.prefixDropPct).toBe(70);
      expect(weightedOutage.isAnomaly).toBe(true);

      // Single constant multi-day entry returns healthy baseline; single point-only returns null.
      const singleSpan = analyzeCountryRoutingHealth('IR', [
        {
          v4_prefixes_ris: 1000,
          asns_ris: 100,
          timeline: [{ starttime: '2026-12-21T00:00:00Z', endtime: '2026-12-28T00:00:00Z' }],
        },
      ])!;
      expect(singleSpan).toMatchObject({
        sampleCount: 1,
        baselineV4Prefixes: 1000,
        latestV4Prefixes: 1000,
        prefixDropPct: 0,
        isAnomaly: false,
      });
      expect(
        analyzeCountryRoutingHealth('IR', [
          { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ starttime: '2026-12-28T00:00:00Z' }] },
        ]),
      ).toBeNull();

      // Lower and upper observation bounds (Codex P2-10, Claude P2-9).
      const bounded = analyzeCountryRoutingHealth(
        'IR',
        [
          { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ endtime: '2026-12-20T00:00:00Z' }] },
          { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ endtime: '2026-12-22T00:00:00Z' }] },
          { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ endtime: '2026-12-23T00:00:00Z' }] },
          { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ endtime: '2026-12-24T00:00:00Z' }] },
          { v4_prefixes_ris: 200, asns_ris: 20, timeline: [{ endtime: '2026-12-25T00:00:00Z' }] },
          { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ endtime: '2026-12-29T00:00:00Z' }] },
        ],
        {
          minObservedMs: Date.parse('2026-12-21T00:00:00Z'),
          maxObservedMs: Date.parse('2026-12-28T00:00:00Z'),
        },
      )!;
      expect(bounded.sampleCount).toBe(4);
      expect(bounded.latestObservedAt).toBe('2026-12-25T00:00:00.000Z');
      expect(bounded.isAnomaly).toBe(true);

      const ripeBoundedSig = new RipeStatSignalAdapter({
        watchlist: () => ['IR'],
        nowFn: () => Date.parse('2027-01-10T00:00:00Z'),
        http: new NetOpsHttpClient({
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async () =>
            jsonResponse({
              status: 'ok',
              status_code: 200,
              data: {
                resource: 'IR',
                stats: [
                  { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ endtime: '2026-12-21T00:00:00Z' }] },
                  { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ endtime: '2026-12-22T00:00:00Z' }] },
                  { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ endtime: '2026-12-23T00:00:00Z' }] },
                  { v4_prefixes_ris: 100, asns_ris: 10, timeline: [{ endtime: '2027-01-04T00:00:00Z' }] },
                ],
              },
            }),
          ) as unknown as typeof fetch,
        }),
      });
      expect(
        await ripeBoundedSig.fetchSignals({
          keywords: [],
          startDate: '2026-12-21T00:00:00Z',
          endDate: '2026-12-28T00:00:00Z',
        }),
      ).toEqual([]);

      // 2. RIPEstat & InfraPivot network-info origin ASN normalization/dedupe (Codex P2-8).
      const netInfoPayload = {
        status: 'ok',
        status_code: 200,
        data: {
          resource: '8.8.8.8',
          prefix: '8.8.8.0/24',
          asns: ['AS15169', '15169', 'unknown', -1, 0, 4294967296],
        },
      };
      const ripeIpEv = new RipeStatEvidenceAdapter({
        nowFn: fixedNowFn,
        http: new NetOpsHttpClient({
          nowFn: fixedNowFn,
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async () => jsonResponse(netInfoPayload)) as unknown as typeof fetch,
        }),
      });
      const ipEvidence = await ripeIpEv.fetchEvidence({ claim: 'Check 8.8.8.8', entities: ['8.8.8.8'] });
      expect(ipEvidence[0]?.data['originAsns']).toEqual(['15169']);
      expect(ipEvidence[0]?.excerpt).toContain('AS15169');
      expect(ipEvidence[0]?.excerpt).not.toContain('ASAS');
      expect(ipEvidence[0]?.excerpt).not.toContain('unknown');

      // 3. RDAP self-link CIDR filtering (Codex P2-7) & uppercase role case-folding (Claude P2-9).
      const rdapSummary = summarizeRdapRecord({
        objectClassName: 'ip network',
        handle: 'NET-8',
        entities: [{ roles: ['REGISTRANT'], vcardArray: ['vcard', [['fn', {}, 'text', 'Example Org']]] }],
      });
      expect(rdapSummary.registrarOrOrg).toBe('Example Org');

      const badSelfPivot = new InfraPivotEvidenceAdapter({
        nowFn: fixedNowFn,
        http: new NetOpsHttpClient({
          nowFn: fixedNowFn,
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            if (String(url).includes('stat.ripe.net')) {
              return jsonResponse(netInfoPayload);
            }
            return jsonResponse({
              objectClassName: 'ip network',
              startAddress: '8.8.8.0',
              endAddress: '8.8.8.255',
              cidr0_cidrs: [
                { v4prefix: '8.8.8.0', length: 24 },
                { v4prefix: '1.1.1.0', length: 24 },
              ],
              links: [{ rel: 'self', href: 'https://rdap.arin.net/registry/ip/1.1.1.0' }],
            });
          }) as unknown as typeof fetch,
        }),
      });
      const badSelfOut = await badSelfPivot.fetchEvidence({ claim: 'Check 8.8.8.8', entities: ['8.8.8.8'] });
      const badSelfRipe = badSelfOut.find((e) => e.source.includes('RIPEstat'));
      expect(((badSelfRipe?.data['ripestat'] as { asns?: string[] } | undefined)?.asns) ?? []).toEqual(['15169']);
      expect(badSelfRipe?.excerpt).toContain('AS15169');
      expect(badSelfRipe?.excerpt).not.toContain('ASAS');
      expect(badSelfOut.some((e) => e.source.includes('RDAP'))).toBe(false);

      const goodSelfPivot = new InfraPivotEvidenceAdapter({
        nowFn: fixedNowFn,
        http: new NetOpsHttpClient({
          nowFn: fixedNowFn,
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            if (String(url).includes('stat.ripe.net')) {
              return jsonResponse(netInfoPayload);
            }
            return jsonResponse({
              objectClassName: 'ip network',
              startAddress: '8.8.8.0',
              endAddress: '8.8.8.255',
              cidr0_cidrs: [{ v4prefix: '8.8.8.0', length: 24 }],
              links: [{ rel: 'self', href: 'https://rdap.arin.net/registry/ip/8.8.8.0' }],
            });
          }) as unknown as typeof fetch,
        }),
      });
      const goodSelfOut = await goodSelfPivot.fetchEvidence({ claim: 'Check 8.8.8.8', entities: ['8.8.8.8'] });
      expect(goodSelfOut.some((e) => e.source.includes('RDAP'))).toBe(true);

      // 4. IODA malformed level, windowStartSec, ASN/datasource normalization, and enrichment window (Codex P2-9, P2-10; Claude P2-4, P2-9).
      const t0800 = Math.floor(Date.parse('2026-12-28T08:00:00Z') / 1000);
      const t0930 = Math.floor(Date.parse('2026-12-28T09:30:00Z') / 1000);
      const t1030 = Math.floor(Date.parse('2026-12-28T10:30:00Z') / 1000);
      expect(
        selectActiveIodaAlerts([
          { datasource: 'BGP', entity: { type: 'country', code: 'IR', name: 'Iran' }, time: t0930, level: 'critical' },
          { datasource: 'bgp', entity: { type: 'country', code: 'IR', name: 'Iran' }, time: t0930 + 60, level: 'bogus' as 'normal' },
        ]),
      ).toHaveLength(1);
      expect(
        selectActiveIodaAlerts([
          { datasource: 'BGP', entity: { type: 'asn', code: 'AS13335', name: 'AS13335' }, time: t0930, level: 'critical' },
          { datasource: 'bgp', entity: { type: 'asn', code: '13335', name: 'AS13335' }, time: t0930 + 60, level: 'normal' },
        ]),
      ).toEqual([]);
      expect(
        selectActiveIodaAlerts(
          [{ datasource: 'bgp', entity: { type: 'country', code: 'IR', name: 'Iran' }, time: t0800, level: 'critical' }],
          { windowStartSec: Math.floor(Date.parse('2026-12-28T09:00:00Z') / 1000) },
        ),
      ).toEqual([]);

      let ripeLookupCount = 0;
      const iodaEnrichWin = new IodaSignalAdapter({
        nowFn: () => Date.parse('2026-12-28T11:00:00Z'),
        http: new NetOpsHttpClient({
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            const u = new URL(String(url));
            if (u.hostname === 'stat.ripe.net') {
              ripeLookupCount += 1;
              return jsonResponse({
                status: 'ok',
                status_code: 200,
                data: { located_resources: [{ resource: '55555', location: 'DE' }] },
              });
            }
            if (u.searchParams.get('entityType') === 'asn') {
              return jsonResponse({
                data: [
                  { datasource: 'bgp', entity: { type: 'asn', code: '55555', name: 'AS55555' }, time: t0930, level: 'critical', value: 10, historyValue: 100 },
                  { datasource: 'bgp', entity: { type: 'asn', code: '55555', name: 'AS55555' }, time: t1030, level: 'normal', value: 100, historyValue: 100 },
                ],
              });
            }
            return jsonResponse({ data: [] });
          }) as unknown as typeof fetch,
        }),
      });
      const enrichWinSignals = await iodaEnrichWin.fetchSignals({
        keywords: [],
        startDate: '2026-12-28T09:00:00Z',
        endDate: '2026-12-28T10:00:00Z',
      });
      expect(ripeLookupCount).toBe(1);
      expect(enrichWinSignals.map((s) => s.metadata['countryCode'])).toEqual(['DE']);

      // 5. Cloudflare Radar null optional fields, locations merging, anomaly future-date guard, & succeeded ordering (Codex P2-11; Claude P2-3, P2-9).
      const cfMergedAndNull = mapCloudflareOutages(
        [
          {
            id: 'merge-1',
            startDate: '2026-12-28T04:00:00Z',
            locationsDetails: [{ code: 'DE', name: 'Germany' }],
            locations: ['DE', 'FR'],
            eventType: null as unknown as string,
            outage: { outageType: null as unknown as string },
          },
        ],
        '2026-12-28T05:00:00.000Z',
      );
      expect(cfMergedAndNull.map((s) => s.metadata['countryCode']).sort()).toEqual(['DE', 'FR']);

      const cfAnom = mapCloudflareAnomalies(
        [
          { uuid: 'null-type', startDate: '2026-12-28T04:00:00Z', locationDetails: { code: 'DE' }, type: null as unknown as string, status: 'VERIFIED' },
          { uuid: 'future-anom', startDate: '2026-12-29T04:00:00Z', locationDetails: { code: 'FR' }, status: 'VERIFIED' },
        ],
        '2026-12-28T05:00:00.000Z',
      );
      expect(cfAnom.map((s) => s.id)).toEqual(['cf-anomaly-null-type']);

      const cfMapThrowHttp = new NetOpsHttpClient({ rateLimiter: fastLimiter() });
      const throwingRow = Object.defineProperty({}, 'startDate', {
        get() {
          throw new Error('boom during map');
        },
      });
      jest.spyOn(cfMapThrowHttp, 'getJson').mockImplementation(async () => ({
        success: true,
        result: {
          annotations: [throwingRow],
          trafficAnomalies: [throwingRow],
        },
      }));
      const cfMapThrow = new CloudflareRadarSignalAdapter({
        getToken: () => 'cf-secret-token-xyz123',
        nowFn: () => Date.parse('2026-12-28T05:00:00.000Z'),
        http: cfMapThrowHttp,
      });
      await expect(
        cfMapThrow.fetchSignals({
          keywords: [],
          startDate: '2026-12-27T00:00:00Z',
          endDate: '2026-12-28T05:00:00Z',
        }),
      ).rejects.toThrow(/boom during map/i);
      expect(cfMapThrow.getHealth().degraded).toBe(true);
      expect(cfMapThrow.getHealth().lastSuccessAt).toBeNull();

      // 6. ASN thousands-grouping comma punctuation (Codex P2-12, Claude P2-2).
      expect(extractNetOpsTargets('AS1,000,000, according to the report', []).asns).toEqual([]);
      expect(extractNetOpsTargets('AS 10,000, users', []).asns).toEqual([]);
      expect(extractNetOpsTargets('AS13,335, which is Cloudflare, leaked', []).asns).toEqual([]);
      expect(extractNetOpsTargets('ASN 15,169, Google', []).asns).toEqual([]);
      expect(extractNetOpsTargets('AS174,701,1299 leaked routes', []).asns).toEqual(['174']);

      // 7. RIPEstat canVerify recognizes U.S. and uppercase US (Codex P2-13).
      expect(ripeStatEvidenceAdapter.canVerify('Internet outage in the U.S.', [])).toBe(true);
      expect(ripeStatEvidenceAdapter.canVerify('Internet outage in the US', [])).toBe(true);
    });

    it('Round 21: upper-bound interval clipping, 1h resolution weighting, multi-country slice cap, and US suffix/punctuation guards', async () => {
      // 1. Interval crossing upper window boundary is clipped instead of dropped (Codex P1-1).
      const clippedUpper = analyzeCountryRoutingHealth(
        'IR',
        [
          {
            v4_prefixes_ris: 1000,
            asns_ris: 100,
            timeline: [{ starttime: '2026-12-20T00:00:00Z', endtime: '2026-12-25T00:00:00Z' }],
          },
          {
            v4_prefixes_ris: 100,
            asns_ris: 10,
            timeline: [{ starttime: '2026-12-25T00:00:00Z', endtime: '2026-12-27T00:00:00Z' }],
          },
        ],
        {
          minObservedMs: Date.parse('2026-12-20T00:00:00Z'),
          maxObservedMs: Date.parse('2026-12-26T00:00:00Z'),
        },
      )!;
      expect(clippedUpper.sampleCount).toBe(2);
      expect(clippedUpper.latestObservedAt).toBe('2026-12-26T00:00:00.000Z');
      expect(clippedUpper.prefixDropPct).toBe(90);
      expect(clippedUpper.isAnomaly).toBe(true);

      // 2. Live-shaped 1h resolution payload: 152 point-like normal rows + 16h flat outage span (Claude P1-1).
      const liveShapedStats: Array<{
        v4_prefixes_ris: number;
        asns_ris: number;
        timeline: Array<{ starttime: string; endtime: string }>;
      }> = [];
      const startEpoch = Date.parse('2026-12-21T00:00:00Z');
      for (let h = 0; h < 152; h++) {
        const ts = new Date(startEpoch + h * 3_600_000).toISOString();
        liveShapedStats.push({
          v4_prefixes_ris: 2500 + (h % 5),
          asns_ris: 500 + (h % 3),
          timeline: [{ starttime: ts, endtime: ts }],
        });
      }
      liveShapedStats.push({
        v4_prefixes_ris: 750,
        asns_ris: 150,
        timeline: [
          {
            starttime: new Date(startEpoch + 152 * 3_600_000).toISOString(),
            endtime: new Date(startEpoch + 166 * 3_600_000).toISOString(),
          },
        ],
      });
      liveShapedStats.push({
        v4_prefixes_ris: 751,
        asns_ris: 150,
        timeline: [
          {
            starttime: new Date(startEpoch + 167 * 3_600_000).toISOString(),
            endtime: new Date(startEpoch + 167 * 3_600_000).toISOString(),
          },
        ],
      });
      const flatOutageHealth = analyzeCountryRoutingHealth('IR', liveShapedStats, {
        resolution: '1h',
      })!;
      expect(flatOutageHealth.baselineV4Prefixes).toBeGreaterThanOrEqual(2500);
      expect(flatOutageHealth.prefixDropPct).toBeGreaterThanOrEqual(69);
      expect(flatOutageHealth.isAnomaly).toBe(true);

      const flatOutageSigAdapter = new RipeStatSignalAdapter({
        watchlist: () => ['IR'],
        nowFn: () => startEpoch + 168 * 3_600_000,
        http: new NetOpsHttpClient({
          nowFn: () => startEpoch + 168 * 3_600_000,
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async () =>
            jsonResponse({
              status: 'ok',
              status_code: 200,
              data: { resource: 'IR', resolution: '1h', stats: liveShapedStats },
            }),
          ) as unknown as typeof fetch,
        }),
      });
      const flatOutageSignals = await flatOutageSigAdapter.fetchSignals({
        keywords: [],
        startDate: new Date(startEpoch).toISOString(),
        endDate: new Date(startEpoch + 168 * 3_600_000).toISOString(),
      });
      expect(flatOutageSignals).toHaveLength(1);
      expect(flatOutageSignals[0]?.metadata['countryCode']).toBe('IR');

      // 3. Multi-country claim still queries IR beyond the first two mentioned countries (Claude P2-8).
      const queriedCountries: string[] = [];
      const multiCountryAdapter = new RipeStatEvidenceAdapter({
        nowFn: () => Date.parse('2026-12-28T05:40:00.000Z'),
        http: new NetOpsHttpClient({
          nowFn: () => Date.parse('2026-12-28T05:40:00.000Z'),
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            const cc = new URL(String(url)).searchParams.get('resource') ?? '';
            queriedCountries.push(cc);
            return jsonResponse({
              status: 'ok',
              status_code: 200,
              data: {
                resource: cc,
                resolution: '1h',
                stats:
                  cc === 'IR'
                    ? liveShapedStats
                    : [
                        {
                          v4_prefixes_ris: 8000,
                          asns_ris: 500,
                          timeline: [
                            {
                              starttime: new Date(startEpoch).toISOString(),
                              endtime: new Date(startEpoch + 167 * 3_600_000).toISOString(),
                            },
                          ],
                        },
                      ],
              },
            });
          }) as unknown as typeof fetch,
        }),
      });
      const multiEv = await multiCountryAdapter.fetchEvidence({
        claim: 'US and Israel say Iran suffered an internet outage',
        entities: [],
      });
      expect(queriedCountries).toContain('IR');
      expect(multiEv.some((e) => e.source === 'RIPEstat Country Routing: IR')).toBe(true);

      // 4. US punctuation and case-insensitive suffix exclusions via extractNetOpsTargets (Codex P2-4, Claude P2-7).
      expect(extractNetOpsTargets('Internet outage in the US.', []).countryCodes).toEqual(['US']);
      expect(extractNetOpsTargets('Internet outage in US Virgin Islands', []).countryCodes).toEqual(['VI']);
      expect(extractNetOpsTargets('Internet outage cost 50 million US Dollars', []).countryCodes).toEqual([]);
      expect(extractNetOpsTargets('Internet outage, US GDP unchanged', []).countryCodes).toEqual([]);
      // Round 22: RIPEstat timeline-compression invariance (Codex P1-5) & dotted U.S. currency guard.
      const baseMs = Date.parse('2026-12-27T00:00:00Z');
      const expanded24 = [990, 1000, 1010, ...Array.from({ length: 21 }, () => 100)].map((v4, h) => ({
        v4_prefixes_ris: v4,
        asns_ris: Math.round(v4 / 10),
        timeline: [{ starttime: new Date(baseMs + h * 3_600_000).toISOString(), endtime: new Date(baseMs + h * 3_600_000).toISOString() }],
      }));
      const compressed4 = [
        ...[990, 1000, 1010].map((v4, h) => ({
          v4_prefixes_ris: v4,
          asns_ris: Math.round(v4 / 10),
          timeline: [{ starttime: new Date(baseMs + h * 3_600_000).toISOString(), endtime: new Date(baseMs + h * 3_600_000).toISOString() }],
        })),
        {
          v4_prefixes_ris: 100,
          asns_ris: 10,
          timeline: [{ starttime: new Date(baseMs + 3 * 3_600_000).toISOString(), endtime: new Date(baseMs + 23 * 3_600_000).toISOString() }],
        },
      ];
      const expandedHealth = analyzeCountryRoutingHealth('IR', expanded24, { resolution: '1h' })!;
      const compressedHealth = analyzeCountryRoutingHealth('IR', compressed4, { resolution: '1h' })!;
      expect(expandedHealth.baselineV4Prefixes).toBe(100);
      expect(compressedHealth.baselineV4Prefixes).toBe(100);
      expect(compressedHealth.prefixDropPct).toBe(0);
      expect(compressedHealth.isAnomaly).toBe(false);
      // Round 23: compression invariance without explicit resolution (Codex P2-5) & clipped window.
      const expanded5NoRes = [1000, 1000, 100, 100, 100].map((v4, h) => ({
        v4_prefixes_ris: v4,
        asns_ris: Math.round(v4 / 10),
        timeline: [
          {
            starttime: new Date(baseMs + h * 3_600_000).toISOString(),
            endtime: new Date(baseMs + h * 3_600_000).toISOString(),
          },
        ],
      }));
      const compressed2NoRes = [
        {
          v4_prefixes_ris: 1000,
          asns_ris: 100,
          timeline: [
            {
              starttime: new Date(baseMs).toISOString(),
              endtime: new Date(baseMs + 1 * 3_600_000).toISOString(),
            },
          ],
        },
        {
          v4_prefixes_ris: 100,
          asns_ris: 10,
          timeline: [
            {
              starttime: new Date(baseMs + 2 * 3_600_000).toISOString(),
              endtime: new Date(baseMs + 4 * 3_600_000).toISOString(),
            },
          ],
        },
      ];
      const expanded5Health = analyzeCountryRoutingHealth('IR', expanded5NoRes)!;
      const compressed2Health = analyzeCountryRoutingHealth('IR', compressed2NoRes)!;
      expect(expanded5Health.baselineV4Prefixes).toBe(550);
      expect(expanded5Health.prefixDropPct).toBe(81.8);
      expect(expanded5Health.isAnomaly).toBe(true);
      expect(compressed2Health.baselineV4Prefixes).toBe(550);
      expect(compressed2Health.prefixDropPct).toBe(81.8);
      expect(compressed2Health.isAnomaly).toBe(true);
      const clippedNoRes = analyzeCountryRoutingHealth('IR', compressed2NoRes, {
        minObservedMs: baseMs + 30 * 60_000,
        maxObservedMs: baseMs + 4 * 3_600_000,
      })!;
      expect(clippedNoRes.baselineV4Prefixes).toBe(100);
      expect(clippedNoRes.isAnomaly).toBe(false);
      // Round 24: discrete grid snapping for clipped spans (Codex P1-3), jitter-robust cadence (Claude P2-4),
      // and bare loopback wildcard host blocking (Claude P2-5).
      const clipInd = [1000, 1000, 1000, 870, 870, 870].map((v4, h) => ({
        v4_prefixes_ris: v4,
        asns_ris: 100,
        timeline: [
          {
            starttime: new Date(baseMs + h * 3_600_000).toISOString(),
            endtime: new Date(baseMs + h * 3_600_000).toISOString(),
          },
        ],
      }));
      const clipCmp = [
        {
          v4_prefixes_ris: 1000,
          asns_ris: 100,
          timeline: [
            {
              starttime: new Date(baseMs).toISOString(),
              endtime: new Date(baseMs + 2 * 3_600_000).toISOString(),
            },
          ],
        },
        {
          v4_prefixes_ris: 870,
          asns_ris: 100,
          timeline: [
            {
              starttime: new Date(baseMs + 3 * 3_600_000).toISOString(),
              endtime: new Date(baseMs + 5 * 3_600_000).toISOString(),
            },
          ],
        },
      ];
      for (const opts of [
        { minObservedMs: baseMs + 30 * 60_000, maxObservedMs: baseMs + 5 * 3_600_000 },
        { minObservedMs: baseMs + 30 * 60_000, maxObservedMs: baseMs + 5 * 3_600_000, resolution: '1h' },
      ]) {
        const indH = analyzeCountryRoutingHealth('IR', clipInd, opts)!;
        const cmpH = analyzeCountryRoutingHealth('IR', clipCmp, opts)!;
        expect(indH.baselineV4Prefixes).toBe(935);
        expect(indH.prefixDropPct).toBe(7);
        expect(indH.isAnomaly).toBe(false);
        expect(cmpH.baselineV4Prefixes).toBe(935);
        expect(cmpH.prefixDropPct).toBe(7);
        expect(cmpH.isAnomaly).toBe(false);
      }
      const jitterStats = [
        {
          v4_prefixes_ris: 100,
          asns_ris: 10,
          timeline: [
            {
              starttime: new Date(baseMs).toISOString(),
              endtime: new Date(baseMs + 1 * 3_600_000).toISOString(),
            },
          ],
        },
        ...([
          [2 * 3_600_000 + 60_000, 1000],
          [3 * 3_600_000, 1000],
          [4 * 3_600_000, 1000],
          [5 * 3_600_000, 1000],
          [6 * 3_600_000, 1000],
          [7 * 3_600_000, 100],
        ] as const).map(([offset, v4]) => ({
          v4_prefixes_ris: v4,
          asns_ris: Math.round(v4 / 10),
          timeline: [
            {
              starttime: new Date(baseMs + offset).toISOString(),
              endtime: new Date(baseMs + offset).toISOString(),
            },
          ],
        })),
      ];
      const jitterHealth = analyzeCountryRoutingHealth('IR', jitterStats)!;
      expect(jitterHealth.baselineV4Prefixes).toBe(1000);
      expect(jitterHealth.prefixDropPct).toBe(90);
      expect(jitterHealth.isAnomaly).toBe(true);
      expect(() => assertSafeHttpsUrl('https://lvh.me')).toThrow(/Blocked/i);
      expect(() => assertSafeHttpsUrl('https://localtest.me')).toThrow(/Blocked/i);
      expect(() => assertSafeHttpsUrl('https://nip.io')).toThrow(/Blocked/i);
      expect(normalizeDomain('lvh.me')).toBeNull();
      expect(normalizeDomain('localtest.me')).toBeNull();
      // Round 25: overlapping intervals last-write-wins (Codex P1-3), 1m/5m/10m jitter robustness (Codex P1-4, Claude P2-4),
      // and single-sample clipped span returning null (Codex P2-6).
      const overlapCmp = [
        {
          v4_prefixes_ris: 1000,
          asns_ris: 100,
          timeline: [{ starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs + 2 * 3_600_000).toISOString() }],
        },
        {
          v4_prefixes_ris: 870,
          asns_ris: 100,
          timeline: [{ starttime: new Date(baseMs + 2 * 3_600_000).toISOString(), endtime: new Date(baseMs + 4 * 3_600_000).toISOString() }],
        },
      ];
      const overlapExp = [1000, 1000, 870, 870, 870].map((v4, h) => ({
        v4_prefixes_ris: v4,
        asns_ris: 100,
        timeline: [{ starttime: new Date(baseMs + h * 3_600_000).toISOString(), endtime: new Date(baseMs + h * 3_600_000).toISOString() }],
      }));
      const overlapCmpHealth = analyzeCountryRoutingHealth('IR', overlapCmp, { resolution: '1h' })!;
      const overlapExpHealth = analyzeCountryRoutingHealth('IR', overlapExp, { resolution: '1h' })!;
      expect(overlapCmpHealth.baselineV4Prefixes).toBe(935);
      expect(overlapCmpHealth.prefixDropPct).toBe(7);
      expect(overlapCmpHealth.isAnomaly).toBe(false);
      expect(overlapExpHealth.baselineV4Prefixes).toBe(935);
      expect(overlapExpHealth.prefixDropPct).toBe(7);
      expect(overlapExpHealth.isAnomaly).toBe(false);

      const jitterSpanStats = [
        {
          v4_prefixes_ris: 1000,
          asns_ris: 100,
          timeline: [{ starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs + 60 * 60_000).toISOString() }],
        },
        {
          v4_prefixes_ris: 100,
          asns_ris: 10,
          timeline: [{ starttime: new Date(baseMs + 121 * 60_000).toISOString(), endtime: new Date(baseMs + 241 * 60_000).toISOString() }],
        },
      ];
      const jitterSpanHealth = analyzeCountryRoutingHealth('IR', jitterSpanStats)!;
      expect(jitterSpanHealth.baselineV4Prefixes).toBe(550);
      expect(jitterSpanHealth.prefixDropPct).toBe(81.8);
      expect(jitterSpanHealth.isAnomaly).toBe(true);
      expect(jitterSpanHealth.latestObservedAt).toBe(new Date(baseMs + 241 * 60_000).toISOString());

      for (const jitterMin of [5, 10]) {
        const jStats = [
          {
            v4_prefixes_ris: 100,
            asns_ris: 10,
            timeline: [{ starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs + 3_600_000).toISOString() }],
          },
          ...([
            [2 * 3_600_000 + jitterMin * 60_000, 1000],
            [3 * 3_600_000, 1000],
            [4 * 3_600_000, 1000],
            [5 * 3_600_000, 1000],
            [6 * 3_600_000, 1000],
            [7 * 3_600_000, 100],
          ] as const).map(([offset, v4]) => ({
            v4_prefixes_ris: v4,
            asns_ris: Math.round(v4 / 10),
            timeline: [{ starttime: new Date(baseMs + offset).toISOString(), endtime: new Date(baseMs + offset).toISOString() }],
          })),
        ];
        const jHealth = analyzeCountryRoutingHealth('IR', jStats)!;
        expect(jHealth.baselineV4Prefixes).toBe(1000);
        expect(jHealth.prefixDropPct).toBe(90);
        expect(jHealth.isAnomaly).toBe(true);
      }

      const singleHourSpan = [
        {
          v4_prefixes_ris: 1000,
          asns_ris: 100,
          timeline: [{ starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs + 3_600_000).toISOString() }],
        },
      ];
      expect(analyzeCountryRoutingHealth('IR', singleHourSpan, { minObservedMs: baseMs + 3_600_000 })).toBeNull();
      expect(analyzeCountryRoutingHealth('IR', singleHourSpan, { minObservedMs: baseMs + 3_600_000, resolution: '1h' })).toBeNull();
      expect(extractNetOpsTargets('Internet outage cost 50 million U.S. dollars', []).countryCodes).toEqual([]);

      // Round 26: connectivity loss regex (Codex P2-5), sparse hourly cadence inference (Codex P1-2),
      // abutting multi-hour spans capped at 1h (Claude P2-4), and uniform single/duplicate clipped span snapping (Codex P2-4).
      expect(ripeStatEvidenceAdapter.canVerify('Iran experienced connectivity loss', [])).toBe(true);
      expect(ripeStatEvidenceAdapter.canVerify('Iran experienced connectivity losses', [])).toBe(true);
      expect(ripeStatEvidenceAdapter.canVerify('Iran experienced connectivity losse', [])).toBe(false);

      const sparseHourlyStats4 = [
        {
          v4_prefixes_ris: 1000,
          asns_ris: 100,
          timeline: [{ starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs + 3 * 3_600_000).toISOString() }],
        },
        ...([7, 11, 15, 16] as const).map((h) => ({
          v4_prefixes_ris: 100,
          asns_ris: 10,
          timeline: [{ starttime: new Date(baseMs + h * 3_600_000).toISOString(), endtime: new Date(baseMs + h * 3_600_000).toISOString() }],
        })),
      ];
      const sparseHealth4 = analyzeCountryRoutingHealth('IR', sparseHourlyStats4)!;
      expect(sparseHealth4.baselineV4Prefixes).toBe(1000);
      expect(sparseHealth4.prefixDropPct).toBe(90);
      expect(sparseHealth4.isAnomaly).toBe(true);

      const sparseHourlyStats3 = sparseHourlyStats4.slice(0, 4);
      const sparseHealth3 = analyzeCountryRoutingHealth('IR', sparseHourlyStats3)!;
      expect(sparseHealth3.baselineV4Prefixes).toBe(1000);
      expect(sparseHealth3.isAnomaly).toBe(true);

      const abutting12h = [
        {
          v4_prefixes_ris: 1000,
          asns_ris: 100,
          timeline: [{ starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs + 12 * 3_600_000).toISOString() }],
        },
        {
          v4_prefixes_ris: 100,
          asns_ris: 10,
          timeline: [{ starttime: new Date(baseMs + 12 * 3_600_000).toISOString(), endtime: new Date(baseMs + 24 * 3_600_000).toISOString() }],
        },
      ];
      const abuttingNoRes = analyzeCountryRoutingHealth('IR', abutting12h)!;
      expect(abuttingNoRes.baselineV4Prefixes).toBe(550);
      expect(abuttingNoRes.prefixDropPct).toBe(81.8);
      expect(abuttingNoRes.isAnomaly).toBe(true);

      const clippedSingleOpts = { minObservedMs: baseMs + 30 * 60_000 };
      const dupSingleHourSpan = [...singleHourSpan, ...singleHourSpan];
      expect(analyzeCountryRoutingHealth('IR', singleHourSpan, clippedSingleOpts)).toBeNull();
      expect(analyzeCountryRoutingHealth('IR', dupSingleHourSpan, clippedSingleOpts)).toBeNull();

      for (const s of [singleHourSpan, dupSingleHourSpan]) {
        const unclipped = analyzeCountryRoutingHealth('IR', s)!;
        expect(unclipped.baselineV4Prefixes).toBe(1000);
        expect(unclipped.isAnomaly).toBe(false);
      }

      // Round 27: short-gap jitter protection (Codex P1-1, Claude P1-2), >6h sparse hourly (Claude P2-2),
      // daily DST jitter protection, and occupied grid endpoint for overlap subtraction (Codex P2-5).
      const codexShortGapStats = [
        ...([0, 60, 120, 121, 180] as const).map((m) => ({
          v4_prefixes_ris: 1000,
          asns_ris: 100,
          timeline: [{ starttime: new Date(baseMs + m * 60_000).toISOString(), endtime: new Date(baseMs + m * 60_000).toISOString() }],
        })),
        {
          v4_prefixes_ris: 100,
          asns_ris: 10,
          timeline: [{ starttime: new Date(baseMs + 240 * 60_000).toISOString(), endtime: new Date(baseMs + 360 * 60_000).toISOString() }],
        },
      ];
      const codexShortGapHealth = analyzeCountryRoutingHealth('IR', codexShortGapStats)!;
      expect(codexShortGapHealth.baselineV4Prefixes).toBe(1000);
      expect(codexShortGapHealth.prefixDropPct).toBe(90);
      expect(codexShortGapHealth.isAnomaly).toBe(true);

      for (const gapMin of [1, 5, 10] as const) {
        const claudeFalseAnomalyStats = [
          {
            v4_prefixes_ris: 1000,
            asns_ris: 100,
            timeline: [{ starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs + 3_600_000).toISOString() }],
          },
          ...([2 * 60, 3 * 60, 4 * 60, 5 * 60, 6 * 60, 6 * 60 + gapMin, 7 * 60] as const).map((m) => ({
            v4_prefixes_ris: 100,
            asns_ris: 10,
            timeline: [{ starttime: new Date(baseMs + m * 60_000).toISOString(), endtime: new Date(baseMs + m * 60_000).toISOString() }],
          })),
        ];
        const h = analyzeCountryRoutingHealth('IR', claudeFalseAnomalyStats)!;
        expect(h.baselineV4Prefixes).toBe(100);
        expect(h.isAnomaly).toBe(false);
      }

      const claudeMissedOutageStats = [
        {
          v4_prefixes_ris: 100,
          asns_ris: 10,
          timeline: [{ starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs + 3_600_000).toISOString() }],
        },
        ...([2 * 60, 3 * 60, 4 * 60, 5 * 60, 6 * 60, 6 * 60 + 1] as const).map((m) => ({
          v4_prefixes_ris: 1000,
          asns_ris: 100,
          timeline: [{ starttime: new Date(baseMs + m * 60_000).toISOString(), endtime: new Date(baseMs + m * 60_000).toISOString() }],
        })),
        {
          v4_prefixes_ris: 100,
          asns_ris: 10,
          timeline: [{ starttime: new Date(baseMs + 7 * 3_600_000).toISOString(), endtime: new Date(baseMs + 7 * 3_600_000).toISOString() }],
        },
      ];
      const claudeMissedOutageHealth = analyzeCountryRoutingHealth('IR', claudeMissedOutageStats)!;
      expect(claudeMissedOutageHealth.baselineV4Prefixes).toBe(1000);
      expect(claudeMissedOutageHealth.isAnomaly).toBe(true);

      const sparse8hStats = [
        {
          v4_prefixes_ris: 1000,
          asns_ris: 100,
          timeline: [{ starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs + 3 * 3_600_000).toISOString() }],
        },
        ...([11, 19, 27, 35] as const).map((h) => ({
          v4_prefixes_ris: 100,
          asns_ris: 10,
          timeline: [{ starttime: new Date(baseMs + h * 3_600_000).toISOString(), endtime: new Date(baseMs + h * 3_600_000).toISOString() }],
        })),
      ];
      const sparse8hHealth = analyzeCountryRoutingHealth('IR', sparse8hStats)!;
      expect(sparse8hHealth.baselineV4Prefixes).toBe(1000);
      expect(sparse8hHealth.prefixDropPct).toBe(90);
      expect(sparse8hHealth.isAnomaly).toBe(true);

      const dailyDstStats = [
        {
          v4_prefixes_ris: 1000,
          asns_ris: 100,
          timeline: [{ starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs + 24 * 3_600_000).toISOString() }],
        },
        ...([47, 71, 96, 120] as const).map((h) => ({
          v4_prefixes_ris: 100,
          asns_ris: 10,
          timeline: [{ starttime: new Date(baseMs + h * 3_600_000).toISOString(), endtime: new Date(baseMs + h * 3_600_000).toISOString() }],
        })),
      ];
      const dailyDstHealth = analyzeCountryRoutingHealth('IR', dailyDstStats)!;
      expect(dailyDstHealth.baselineV4Prefixes).toBe(100);
      expect(dailyDstHealth.isAnomaly).toBe(false);

      const offGridOverlapStats = [
        {
          v4_prefixes_ris: 1000,
          asns_ris: 100,
          timeline: [{ starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs).toISOString() }],
        },
        {
          v4_prefixes_ris: 100,
          asns_ris: 10,
          timeline: [{ starttime: new Date(baseMs + 60 * 60_000).toISOString(), endtime: new Date(baseMs + 89 * 60_000).toISOString() }],
        },
        {
          v4_prefixes_ris: 100,
          asns_ris: 10,
          timeline: [{ starttime: new Date(baseMs + 75 * 60_000).toISOString(), endtime: new Date(baseMs + 75 * 60_000).toISOString() }],
        },
      ];
      const offGridOverlapHealth = analyzeCountryRoutingHealth('IR', offGridOverlapStats, { resolution: '1h' })!;
      expect(offGridOverlapHealth.baselineV4Prefixes).toBe(100);
      expect(offGridOverlapHealth.prefixDropPct).toBe(0);
      expect(offGridOverlapHealth.isAnomaly).toBe(false);

      // Round 28: short-span fallback guard (Codex P1-1), jittered sparse hourly (Codex P1-2),
      // 8h/12h/daily+11h jitter precision (Claude P2-1), exact AP overlap subtraction (Codex P1-3),
      // and observedEndMs ordering for off-grid overlapping spans (Claude P2-3).
      for (const durMin of [1, 5, 10] as const) {
        const shortFalseStats = [
          {
            v4_prefixes_ris: 1000,
            asns_ris: 100,
            timeline: [{ starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs + 60 * 60_000).toISOString() }],
          },
          {
            v4_prefixes_ris: 100,
            asns_ris: 10,
            timeline: [{ starttime: new Date(baseMs + 120 * 60_000).toISOString(), endtime: new Date(baseMs + (120 + durMin) * 60_000).toISOString() }],
          },
          ...([180, 240, 300, 360] as const).map((m) => ({
            v4_prefixes_ris: 100,
            asns_ris: 10,
            timeline: [{ starttime: new Date(baseMs + m * 60_000).toISOString(), endtime: new Date(baseMs + m * 60_000).toISOString() }],
          })),
        ];
        const shortFalseHealth = analyzeCountryRoutingHealth('IR', shortFalseStats)!;
        expect(shortFalseHealth.baselineV4Prefixes).toBe(100);
        expect(shortFalseHealth.prefixDropPct).toBe(0);
        expect(shortFalseHealth.isAnomaly).toBe(false);

        const shortMissedStats = [
          {
            v4_prefixes_ris: 100,
            asns_ris: 10,
            timeline: [{ starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs + 60 * 60_000).toISOString() }],
          },
          {
            v4_prefixes_ris: 1000,
            asns_ris: 100,
            timeline: [{ starttime: new Date(baseMs + 120 * 60_000).toISOString(), endtime: new Date(baseMs + (120 + durMin) * 60_000).toISOString() }],
          },
          ...([180, 240, 300] as const).map((m) => ({
            v4_prefixes_ris: 1000,
            asns_ris: 100,
            timeline: [{ starttime: new Date(baseMs + m * 60_000).toISOString(), endtime: new Date(baseMs + m * 60_000).toISOString() }],
          })),
          {
            v4_prefixes_ris: 100,
            asns_ris: 10,
            timeline: [{ starttime: new Date(baseMs + 360 * 60_000).toISOString(), endtime: new Date(baseMs + 360 * 60_000).toISOString() }],
          },
        ];
        const shortMissedHealth = analyzeCountryRoutingHealth('IR', shortMissedStats)!;
        expect(shortMissedHealth.baselineV4Prefixes).toBe(1000);
        expect(shortMissedHealth.prefixDropPct).toBe(90);
        expect(shortMissedHealth.isAnomaly).toBe(true);
      }

      const jitteredSparseStats = [
        {
          v4_prefixes_ris: 1000,
          asns_ris: 100,
          timeline: [{ starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs + 180 * 60_000).toISOString() }],
        },
        ...([600, 1080, 1501, 1980] as const).map((m) => ({
          v4_prefixes_ris: 100,
          asns_ris: 10,
          timeline: [{ starttime: new Date(baseMs + m * 60_000).toISOString(), endtime: new Date(baseMs + m * 60_000).toISOString() }],
        })),
      ];
      const jitteredSparseHealth = analyzeCountryRoutingHealth('IR', jitteredSparseStats)!;
      expect(jitteredSparseHealth.baselineV4Prefixes).toBe(1000);
      expect(jitteredSparseHealth.prefixDropPct).toBe(90);
      expect(jitteredSparseHealth.isAnomaly).toBe(true);

      const eightHourJitterStats = [
        {
          v4_prefixes_ris: 1000,
          asns_ris: 100,
          timeline: [{ starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs + 16 * 3_600_000).toISOString() }],
        },
        ...([24, 32, 39, 48, 56, 64] as const).map((h) => ({
          v4_prefixes_ris: 500,
          asns_ris: 50,
          timeline: [{ starttime: new Date(baseMs + h * 3_600_000).toISOString(), endtime: new Date(baseMs + h * 3_600_000).toISOString() }],
        })),
      ];
      const eightHourJitterHealth = analyzeCountryRoutingHealth('IR', eightHourJitterStats)!;
      expect(eightHourJitterHealth.baselineV4Prefixes).toBe(500);
      expect(eightHourJitterHealth.isAnomaly).toBe(false);

      const dailyPlus11hStats = [
        {
          v4_prefixes_ris: 1000,
          asns_ris: 100,
          timeline: [{ starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs + 24 * 3_600_000).toISOString() }],
        },
        ...([48, 59, 72, 96] as const).map((h) => ({
          v4_prefixes_ris: 100,
          asns_ris: 10,
          timeline: [{ starttime: new Date(baseMs + h * 3_600_000).toISOString(), endtime: new Date(baseMs + h * 3_600_000).toISOString() }],
        })),
      ];
      const dailyPlus11hHealth = analyzeCountryRoutingHealth('IR', dailyPlus11hStats)!;
      expect(dailyPlus11hHealth.baselineV4Prefixes).toBe(100);
      expect(dailyPlus11hHealth.isAnomaly).toBe(false);

      const interiorPtA = [
        { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs).toISOString() }] },
        { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ starttime: new Date(baseMs + 75 * 60_000).toISOString(), endtime: new Date(baseMs + 75 * 60_000).toISOString() }] },
        { v4_prefixes_ris: 100, asns_ris: 10, timeline: [{ starttime: new Date(baseMs + 60 * 60_000).toISOString(), endtime: new Date(baseMs + 120 * 60_000).toISOString() }] },
        { v4_prefixes_ris: 100, asns_ris: 10, timeline: [{ starttime: new Date(baseMs + 180 * 60_000).toISOString(), endtime: new Date(baseMs + 180 * 60_000).toISOString() }] },
      ];
      const interiorPtB = [interiorPtA[0]!, interiorPtA[2]!, interiorPtA[1]!, interiorPtA[3]!];
      for (const arr of [interiorPtA, interiorPtB]) {
        const h = analyzeCountryRoutingHealth('IR', arr, { resolution: '1h' })!;
        expect(h.baselineV4Prefixes).toBe(550);
        expect(h.prefixDropPct).toBe(81.8);
        expect(h.isAnomaly).toBe(true);
      }

      const offGridLatestStats = [
        { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs).toISOString() }] },
        { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ starttime: new Date(baseMs + 75 * 60_000).toISOString(), endtime: new Date(baseMs + 75 * 60_000).toISOString() }] },
        { v4_prefixes_ris: 100, asns_ris: 10, timeline: [{ starttime: new Date(baseMs + 60 * 60_000).toISOString(), endtime: new Date(baseMs + 89 * 60_000).toISOString() }] },
      ];
      const offGridLatestHealth = analyzeCountryRoutingHealth('IR', offGridLatestStats, { resolution: '1h' })!;
      expect(offGridLatestHealth.latestObservedAt).toBe(new Date(baseMs + 89 * 60_000).toISOString());
      expect(offGridLatestHealth.latestV4Prefixes).toBe(100);
      expect(offGridLatestHealth.baselineV4Prefixes).toBe(1000);
      expect(offGridLatestHealth.isAnomaly).toBe(true);

      // Round 29: mixed short spans in sparse hourly (Codex P1-2), jittered 8h/12h compressed spans (Codex P1-3),
      // slightly short spans losing last sample (Claude P1-2), sparse non-hourly 30m/2h (Claude P2-1),
      // and slightly shifted republished span overlap subtraction (Claude P2-2).
      for (const durMin of [1, 5, 10] as const) {
        const mixedSparseStats = [
          { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs + 180 * 60_000).toISOString() }] },
          { v4_prefixes_ris: 100, asns_ris: 10, timeline: [{ starttime: new Date(baseMs + 600 * 60_000).toISOString(), endtime: new Date(baseMs + (600 + durMin) * 60_000).toISOString() }] },
          ...([1080, 1501, 1980] as const).map((m) => ({
            v4_prefixes_ris: 100,
            asns_ris: 10,
            timeline: [{ starttime: new Date(baseMs + m * 60_000).toISOString(), endtime: new Date(baseMs + m * 60_000).toISOString() }],
          })),
        ];
        const mh = analyzeCountryRoutingHealth('IR', mixedSparseStats)!;
        expect(mh.baselineV4Prefixes).toBe(1000);
        expect(mh.prefixDropPct).toBe(90);
        expect(mh.isAnomaly).toBe(true);
      }

      for (const hStep of [8, 12] as const) {
        const compJitterStats = [
          { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs + (hStep - 1) * 3_600_000).toISOString() }] },
          ...([2, 3, 4, 5] as const).map((k) => ({
            v4_prefixes_ris: 100,
            asns_ris: 10,
            timeline: [{ starttime: new Date(baseMs + k * hStep * 3_600_000).toISOString(), endtime: new Date(baseMs + k * hStep * 3_600_000).toISOString() }],
          })),
        ];
        const ch = analyzeCountryRoutingHealth('IR', compJitterStats)!;
        expect(ch.baselineV4Prefixes).toBe(100);
        expect(ch.prefixDropPct).toBe(0);
        expect(ch.isAnomaly).toBe(false);
      }

      const shortHourlyStats = [
        { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs + 179 * 60_000).toISOString() }] },
        ...([4, 5, 6, 7, 8] as const).map((h) => ({
          v4_prefixes_ris: 100,
          asns_ris: 10,
          timeline: [{ starttime: new Date(baseMs + h * 3_600_000).toISOString(), endtime: new Date(baseMs + h * 3_600_000).toISOString() }],
        })),
      ];
      for (const opts of [{}, { resolution: '1h' }]) {
        const sh = analyzeCountryRoutingHealth('IR', shortHourlyStats, opts)!;
        expect(sh.baselineV4Prefixes).toBe(550);
        expect(sh.prefixDropPct).toBe(81.8);
        expect(sh.isAnomaly).toBe(true);
      }

      for (const [hStep, spanH, res] of [
        [8, 15, '8h'],
        [12, 23, '12h'],
        [24, 47, '1d'],
      ] as const) {
        const shortMultiStats = [
          { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs + spanH * 3_600_000).toISOString() }] },
          ...([3, 4, 5, 6] as const).map((k) => ({
            v4_prefixes_ris: 100,
            asns_ris: 10,
            timeline: [{ starttime: new Date(baseMs + k * hStep * 3_600_000).toISOString(), endtime: new Date(baseMs + k * hStep * 3_600_000).toISOString() }],
          })),
        ];
        for (const opts of [{}, { resolution: res }]) {
          const sm = analyzeCountryRoutingHealth('IR', shortMultiStats, opts)!;
          expect(sm.isAnomaly).toBe(true);
        }
      }

      const sparse30mStats = [
        { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs + 150 * 60_000).toISOString() }] },
        { v4_prefixes_ris: 100, asns_ris: 10, timeline: [{ starttime: new Date(baseMs + 330 * 60_000).toISOString(), endtime: new Date(baseMs + 360 * 60_000).toISOString() }] },
        { v4_prefixes_ris: 100, asns_ris: 10, timeline: [{ starttime: new Date(baseMs + 540 * 60_000).toISOString(), endtime: new Date(baseMs + 540 * 60_000).toISOString() }] },
        { v4_prefixes_ris: 100, asns_ris: 10, timeline: [{ starttime: new Date(baseMs + 720 * 60_000).toISOString(), endtime: new Date(baseMs + 720 * 60_000).toISOString() }] },
      ];
      const s30 = analyzeCountryRoutingHealth('IR', sparse30mStats)!;
      expect(s30.baselineV4Prefixes).toBe(1000);
      expect(s30.prefixDropPct).toBe(90);
      expect(s30.isAnomaly).toBe(true);

      const sparse2hStats = [
        { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs + 12 * 3_600_000).toISOString() }] },
        { v4_prefixes_ris: 100, asns_ris: 10, timeline: [{ starttime: new Date(baseMs + 18 * 3_600_000).toISOString(), endtime: new Date(baseMs + 20 * 3_600_000).toISOString() }] },
        ...([28, 36, 44] as const).map((h) => ({
          v4_prefixes_ris: 100,
          asns_ris: 10,
          timeline: [{ starttime: new Date(baseMs + h * 3_600_000).toISOString(), endtime: new Date(baseMs + h * 3_600_000).toISOString() }],
        })),
      ];
      const s2h = analyzeCountryRoutingHealth('IR', sparse2hStats)!;
      expect(s2h.baselineV4Prefixes).toBe(1000);
      expect(s2h.prefixDropPct).toBe(90);
      expect(s2h.isAnomaly).toBe(true);

      const shiftedRepublishStats = [
        { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs + 600 * 60_000).toISOString() }] },
        { v4_prefixes_ris: 100, asns_ris: 10, timeline: [{ starttime: new Date(baseMs + 1 * 60_000).toISOString(), endtime: new Date(baseMs + 601 * 60_000).toISOString() }] },
        { v4_prefixes_ris: 100, asns_ris: 10, timeline: [{ starttime: new Date(baseMs + 660 * 60_000).toISOString(), endtime: new Date(baseMs + 660 * 60_000).toISOString() }] },
      ];
      const sr = analyzeCountryRoutingHealth('IR', shiftedRepublishStats, { resolution: '1h' })!;
      expect(sr.baselineV4Prefixes).toBe(100);
      expect(sr.prefixDropPct).toBe(0);
      expect(sr.isAnomaly).toBe(false);

      // Round 30: cap jitter-extended spans at maxObservedMs (Codex P1-1), exact point-vs-point overlap (Codex P1-2),
      // avoid tolerance-extended spans erasing real neighbors (Claude P2-1), jittered sparse 30m recovery (Codex P2-7),
      // and daily majority-backed cadence vs single off-grid point (Codex P2-8).
      const cutoffUnclipped = [
        { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs).toISOString() }] },
        { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ starttime: new Date(baseMs + 60 * 60_000).toISOString(), endtime: new Date(baseMs + 60 * 60_000).toISOString() }] },
        { v4_prefixes_ris: 100, asns_ris: 10, timeline: [{ starttime: new Date(baseMs + 120 * 60_000).toISOString(), endtime: new Date(baseMs + 299 * 60_000).toISOString() }] },
      ];
      const cutoffClipped = [
        ...cutoffUnclipped.slice(0, 2),
        { v4_prefixes_ris: 100, asns_ris: 10, timeline: [{ starttime: new Date(baseMs + 120 * 60_000).toISOString(), endtime: new Date(baseMs + 300 * 60_000).toISOString() }] },
      ];
      for (const arr of [cutoffUnclipped, cutoffClipped]) {
        const ch = analyzeCountryRoutingHealth('IR', arr, {
          resolution: '1h',
          maxObservedMs: baseMs + 299 * 60_000,
        })!;
        expect(ch.baselineV4Prefixes).toBe(550);
        expect(ch.prefixDropPct).toBe(81.8);
        expect(ch.isAnomaly).toBe(true);
      }

      const ptOverlapA = [
        { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs).toISOString() }] },
        { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ starttime: new Date(baseMs + 60 * 60_000).toISOString(), endtime: new Date(baseMs + 60 * 60_000).toISOString() }] },
        { v4_prefixes_ris: 100, asns_ris: 10, timeline: [{ starttime: new Date(baseMs + 121 * 60_000).toISOString(), endtime: new Date(baseMs + 121 * 60_000).toISOString() }] },
        { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ starttime: new Date(baseMs + 120 * 60_000).toISOString(), endtime: new Date(baseMs + 120 * 60_000).toISOString() }] },
      ];
      const ptOverlapB = [ptOverlapA[0]!, ptOverlapA[1]!, ptOverlapA[3]!, ptOverlapA[2]!];
      for (const arr of [ptOverlapA, ptOverlapB]) {
        const ph = analyzeCountryRoutingHealth('IR', arr, { resolution: '1h' })!;
        expect(ph.baselineV4Prefixes).toBe(1000);
        expect(ph.prefixDropPct).toBe(90);
        expect(ph.isAnomaly).toBe(true);
      }

      const neighborFalseA = [
        {
          v4_prefixes_ris: 1000,
          asns_ris: 100,
          timeline: [
            { starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs + 179 * 60_000).toISOString() },
            { starttime: new Date(baseMs + 360 * 60_000).toISOString(), endtime: new Date(baseMs + 360 * 60_000).toISOString() },
          ],
        },
        {
          v4_prefixes_ris: 100,
          asns_ris: 10,
          timeline: [{ starttime: new Date(baseMs + 180 * 60_000).toISOString(), endtime: new Date(baseMs + 359 * 60_000).toISOString() }],
        },
      ];
      const neighborFalseB = [neighborFalseA[1]!, neighborFalseA[0]!];
      for (const arr of [neighborFalseA, neighborFalseB]) {
        const nh = analyzeCountryRoutingHealth('IR', arr, { resolution: '1h' })!;
        expect(nh.latestV4Prefixes).toBe(1000);
        expect(nh.isAnomaly).toBe(false);
      }

      const neighborMissedA = [
        {
          v4_prefixes_ris: 100,
          asns_ris: 10,
          timeline: [
            { starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs + 59 * 60_000).toISOString() },
            { starttime: new Date(baseMs + 300 * 60_000).toISOString(), endtime: new Date(baseMs + 300 * 60_000).toISOString() },
          ],
        },
        {
          v4_prefixes_ris: 1000,
          asns_ris: 100,
          timeline: [{ starttime: new Date(baseMs + 60 * 60_000).toISOString(), endtime: new Date(baseMs + 299 * 60_000).toISOString() }],
        },
      ];
      const neighborMissedB = [neighborMissedA[1]!, neighborMissedA[0]!];
      for (const arr of [neighborMissedA, neighborMissedB]) {
        const nm = analyzeCountryRoutingHealth('IR', arr, { resolution: '1h' })!;
        expect(nm.latestV4Prefixes).toBe(100);
        expect(nm.prefixDropPct).toBe(90);
        expect(nm.isAnomaly).toBe(true);
      }

      const jitteredSparse30m = [
        { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs + 120 * 60_000).toISOString() }] },
        { v4_prefixes_ris: 100, asns_ris: 10, timeline: [{ starttime: new Date(baseMs + 300 * 60_000).toISOString(), endtime: new Date(baseMs + 330 * 60_000).toISOString() }] },
        ...([510, 691, 870, 1050] as const).map((m) => ({
          v4_prefixes_ris: 100,
          asns_ris: 10,
          timeline: [{ starttime: new Date(baseMs + m * 60_000).toISOString(), endtime: new Date(baseMs + m * 60_000).toISOString() }],
        })),
      ];
      for (const opts of [{}, { resolution: '30m' }]) {
        const j30 = analyzeCountryRoutingHealth('IR', jitteredSparse30m, opts)!;
        expect(j30.baselineV4Prefixes).toBe(550);
        expect(j30.prefixDropPct).toBe(81.8);
        expect(j30.isAnomaly).toBe(true);
      }

      const dailyOffGrid5h = [
        { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs + 24 * 3_600_000).toISOString() }] },
        ...([48, 53, 72, 96, 120, 144, 168] as const).map((h) => ({
          v4_prefixes_ris: 100,
          asns_ris: 10,
          timeline: [{ starttime: new Date(baseMs + h * 3_600_000).toISOString(), endtime: new Date(baseMs + h * 3_600_000).toISOString() }],
        })),
      ];
      for (const opts of [{}, { resolution: '1d' }]) {
        const d5 = analyzeCountryRoutingHealth('IR', dailyOffGrid5h, opts)!;
        expect(d5.baselineV4Prefixes).toBe(100);
        expect(d5.prefixDropPct).toBe(0);
        expect(d5.isAnomaly).toBe(false);
      }

      // Round 31: disjoint compressed spans never subtract each other regardless of input order (Codex P1-1).
      const disjointA = [
        { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs + 60 * 60_000).toISOString() }] },
        { v4_prefixes_ris: 100, asns_ris: 10, timeline: [{ starttime: new Date(baseMs + 61 * 60_000).toISOString(), endtime: new Date(baseMs + 181 * 60_000).toISOString() }] },
      ];
      const disjointB = [disjointA[1]!, disjointA[0]!];
      const disjointExpanded = ([
        [0, 1000],
        [60, 1000],
        [61, 100],
        [121, 100],
        [181, 100],
      ] as const).map(([m, v4]) => ({
        v4_prefixes_ris: v4,
        asns_ris: Math.round(v4 / 10),
        timeline: [{ starttime: new Date(baseMs + m * 60_000).toISOString(), endtime: new Date(baseMs + m * 60_000).toISOString() }],
      }));
      for (const arr of [disjointA, disjointB, disjointExpanded]) {
        const dh = analyzeCountryRoutingHealth('IR', arr, { resolution: '1h' })!;
        expect(dh.baselineV4Prefixes).toBe(550);
        expect(dh.prefixDropPct).toBe(81.8);
        expect(dh.isAnomaly).toBe(true);
      }

      // Round 32: inferred cadence ignores 1m inter-span boundary offsets between hourly spans (Codex P1-1).
      const inferredDisjoint3 = [
        { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ starttime: new Date(baseMs - 60 * 60_000).toISOString(), endtime: new Date(baseMs - 60 * 60_000).toISOString() }] },
        ...disjointA,
      ];
      const inferredDisjoint3Exp = ([
        [-60, 1000],
        [0, 1000],
        [60, 1000],
        [61, 100],
        [121, 100],
        [181, 100],
      ] as const).map(([m, v4]) => ({
        v4_prefixes_ris: v4,
        asns_ris: Math.round(v4 / 10),
        timeline: [{ starttime: new Date(baseMs + m * 60_000).toISOString(), endtime: new Date(baseMs + m * 60_000).toISOString() }],
      }));
      for (const [arr, opts] of [
        [inferredDisjoint3, {}],
        [inferredDisjoint3, { resolution: '1h' }],
        [inferredDisjoint3Exp, { resolution: '1h' }],
      ] as const) {
        const ih = analyzeCountryRoutingHealth('IR', arr, opts)!;
        expect(ih.baselineV4Prefixes).toBe(1000);
        expect(ih.prefixDropPct).toBe(90);
        expect(ih.isAnomaly).toBe(true);
      }
      const inferredDisjoint2 = analyzeCountryRoutingHealth('IR', disjointA, {})!;
      expect(inferredDisjoint2.baselineV4Prefixes).toBe(550);
      expect(inferredDisjoint2.prefixDropPct).toBe(81.8);
      expect(inferredDisjoint2.isAnomaly).toBe(true);

      // Round 33: genuine 5m and 10m cadences are not discarded by tiny boundary-offset filtering (Codex P1-1, Claude P2-2).
      const cadence5m = [
        { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs + 30 * 60_000).toISOString() }] },
        ...([35, 40, 45, 50] as const).map((m) => ({
          v4_prefixes_ris: 100,
          asns_ris: 10,
          timeline: [{ starttime: new Date(baseMs + m * 60_000).toISOString(), endtime: new Date(baseMs + m * 60_000).toISOString() }],
        })),
      ];
      for (const opts of [{}, { resolution: '5m' }]) {
        const h5 = analyzeCountryRoutingHealth('IR', cadence5m, opts)!;
        expect(h5.baselineV4Prefixes).toBe(1000);
        expect(h5.prefixDropPct).toBe(90);
        expect(h5.isAnomaly).toBe(true);
      }
      const cadence10m = [
        { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ starttime: new Date(baseMs).toISOString(), endtime: new Date(baseMs + 40 * 60_000).toISOString() }] },
        { v4_prefixes_ris: 500, asns_ris: 50, timeline: [{ starttime: new Date(baseMs + 50 * 60_000).toISOString(), endtime: new Date(baseMs + 130 * 60_000).toISOString() }] },
      ];
      for (const opts of [{}, { resolution: '10m' }]) {
        const h10 = analyzeCountryRoutingHealth('IR', cadence10m, opts)!;
        expect(h10.baselineV4Prefixes).toBe(500);
        expect(h10.prefixDropPct).toBe(0);
        expect(h10.isAnomaly).toBe(false);
      }

      // Round 34: consecutive 1m boundary offsets (Codex P1-1) and 3-10m boundary offsets (Claude P2-2).
      const consec1mBase = Date.parse('2026-01-01T00:00:00Z');
      const consec1mStats = [
        { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ starttime: new Date(consec1mBase).toISOString(), endtime: new Date(consec1mBase + 60 * 60_000).toISOString() }] },
        { v4_prefixes_ris: 900, asns_ris: 90, timeline: [{ starttime: new Date(consec1mBase + 61 * 60_000).toISOString(), endtime: new Date(consec1mBase + 121 * 60_000).toISOString() }] },
        { v4_prefixes_ris: 100, asns_ris: 10, timeline: [{ starttime: new Date(consec1mBase + 122 * 60_000).toISOString(), endtime: new Date(consec1mBase + 302 * 60_000).toISOString() }] },
      ];
      const consec1mExp = ([
        [0, 1000],
        [60, 1000],
        [61, 900],
        [121, 900],
        [122, 100],
        [182, 100],
        [242, 100],
        [302, 100],
      ] as const).map(([m, v4]) => ({
        v4_prefixes_ris: v4,
        asns_ris: Math.round(v4 / 10),
        timeline: [{ starttime: new Date(consec1mBase + m * 60_000).toISOString(), endtime: new Date(consec1mBase + m * 60_000).toISOString() }],
      }));
      for (const [arr, opts] of [
        [consec1mStats, {}],
        [consec1mStats, { resolution: '1h' }],
        [consec1mExp, { resolution: '1h' }],
      ] as const) {
        const ch = analyzeCountryRoutingHealth('IR', arr, opts)!;
        expect(ch.baselineV4Prefixes).toBe(900);
        expect(ch.prefixDropPct).toBe(88.9);
        expect(ch.isAnomaly).toBe(true);
      }

      for (const endMin of [117, 115, 110] as const) {
        const offsetStats = [
          { v4_prefixes_ris: 500, asns_ris: 50, timeline: [{ starttime: new Date(consec1mBase).toISOString(), endtime: new Date(consec1mBase + endMin * 60_000).toISOString() }] },
          { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ starttime: new Date(consec1mBase + 120 * 60_000).toISOString(), endtime: new Date(consec1mBase + 180 * 60_000).toISOString() }] },
          { v4_prefixes_ris: 500, asns_ris: 50, timeline: [{ starttime: new Date(consec1mBase + 240 * 60_000).toISOString(), endtime: new Date(consec1mBase + 240 * 60_000).toISOString() }] },
        ];
        const inferred = analyzeCountryRoutingHealth('IR', offsetStats, {})!;
        const explicit = analyzeCountryRoutingHealth('IR', offsetStats, { resolution: '60m' })!;
        expect(inferred.baselineV4Prefixes).toBe(750);
        expect(inferred.isAnomaly).toBe(true);
        expect(inferred.baselineV4Prefixes).toBe(explicit.baselineV4Prefixes);
        expect(inferred.prefixDropPct).toBe(explicit.prefixDropPct);
        expect(inferred.isAnomaly).toBe(explicit.isAnomaly);
      }

      const offset8hStats = [
        { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ starttime: new Date(consec1mBase).toISOString(), endtime: new Date(consec1mBase + 470 * 60_000).toISOString() }] },
        { v4_prefixes_ris: 500, asns_ris: 50, timeline: [{ starttime: new Date(consec1mBase + 480 * 60_000).toISOString(), endtime: new Date(consec1mBase + 960 * 60_000).toISOString() }] },
        { v4_prefixes_ris: 100, asns_ris: 10, timeline: [{ starttime: new Date(consec1mBase + 1440 * 60_000).toISOString(), endtime: new Date(consec1mBase + 1440 * 60_000).toISOString() }] },
      ];
      const inf8h = analyzeCountryRoutingHealth('IR', offset8hStats, {})!;
      const exp8h = analyzeCountryRoutingHealth('IR', offset8hStats, { resolution: '8h' })!;
      expect(inf8h.baselineV4Prefixes).toBe(exp8h.baselineV4Prefixes);
      expect(inf8h.prefixDropPct).toBe(exp8h.prefixDropPct);
      expect(inf8h.isAnomaly).toBe(exp8h.isAnomaly);

      const shifted5mStats = [
        { v4_prefixes_ris: 1000, asns_ris: 100, timeline: [{ starttime: new Date(consec1mBase).toISOString(), endtime: new Date(consec1mBase + 60 * 60_000).toISOString() }] },
        { v4_prefixes_ris: 900, asns_ris: 90, timeline: [{ starttime: new Date(consec1mBase + 65 * 60_000).toISOString(), endtime: new Date(consec1mBase + 125 * 60_000).toISOString() }] },
        { v4_prefixes_ris: 100, asns_ris: 10, timeline: [{ starttime: new Date(consec1mBase + 185 * 60_000).toISOString(), endtime: new Date(consec1mBase + 185 * 60_000).toISOString() }] },
      ];
      const infShifted = analyzeCountryRoutingHealth('IR', shifted5mStats, {})!;
      const expShifted = analyzeCountryRoutingHealth('IR', shifted5mStats, { resolution: '1h' })!;
      expect(infShifted.baselineV4Prefixes).toBe(950);
      expect(infShifted.isAnomaly).toBe(true);
      expect(infShifted.baselineV4Prefixes).toBe(expShifted.baselineV4Prefixes);
      expect(infShifted.prefixDropPct).toBe(expShifted.prefixDropPct);
      expect(infShifted.isAnomaly).toBe(expShifted.isAnomaly);

      // Round 35: repeated 5m/10m sampling gaps with a later missing-data interval (Codex P1-3)
      // and contiguous exact-grid 5m/10m series (Claude P2-2).
      const expandPoints = (pairs: ReadonlyArray<readonly [number, number]>) =>
        pairs.map(([m, v4]) => ({
          v4_prefixes_ris: v4,
          asns_ris: Math.round(v4 / 10),
          timeline: [{ starttime: new Date(consec1mBase + m * 60_000).toISOString(), endtime: new Date(consec1mBase + m * 60_000).toISOString() }],
        }));
      const spanSeries = (rows: ReadonlyArray<readonly [number, number, number]>) =>
        rows.map(([startM, endM, v4]) => ({
          v4_prefixes_ris: v4,
          asns_ris: Math.round(v4 / 10),
          timeline: [{ starttime: new Date(consec1mBase + startM * 60_000).toISOString(), endtime: new Date(consec1mBase + endM * 60_000).toISOString() }],
        }));
      const expandRange = (rows: ReadonlyArray<readonly [number, number, number]>, stepM: number) => {
        const pts: Array<readonly [number, number]> = [];
        for (const [s, e, v4] of rows) {
          for (let m = s; m <= e; m += stepM) pts.push([m, v4]);
        }
        return expandPoints(pts);
      };
      for (const [rows, stepM, res] of [
        [[[0, 60, 1000], [65, 125, 900], [130, 310, 100], [370, 370, 100]], 5, '5m'],
        [[[0, 60, 1000], [70, 130, 900], [140, 320, 100], [380, 380, 100]], 10, '10m'],
      ] as const) {
        const inf = analyzeCountryRoutingHealth('IR', spanSeries(rows), {})!;
        const exp = analyzeCountryRoutingHealth('IR', spanSeries(rows), { resolution: res })!;
        const pts = analyzeCountryRoutingHealth('IR', expandRange(rows, stepM), {})!;
        expect(inf.baselineV4Prefixes).toBe(100);
        expect(inf.prefixDropPct).toBe(0);
        expect(inf.isAnomaly).toBe(false);
        expect(inf).toEqual(exp);
        expect(inf.baselineV4Prefixes).toBe(pts.baselineV4Prefixes);
        expect(inf.prefixDropPct).toBe(pts.prefixDropPct);
        expect(inf.isAnomaly).toBe(pts.isAnomaly);
        expect(inf.latestV4Prefixes).toBe(pts.latestV4Prefixes);
        expect(inf.latestAsns).toBe(pts.latestAsns);
        expect(inf.latestObservedAt).toBe(pts.latestObservedAt);
      }
      for (const [rows, stepM, res] of [
        [[[0, 55, 1000], [60, 120, 500]], 5, '5m'],
        [[[0, 50, 1000], [60, 120, 500]], 10, '10m'],
        [[[0, 60, 1000], [65, 180, 500]], 5, '5m'],
        [[[0, 120, 1000], [130, 360, 500]], 10, '10m'],
      ] as const) {
        const inf = analyzeCountryRoutingHealth('IR', spanSeries(rows), {})!;
        const exp = analyzeCountryRoutingHealth('IR', spanSeries(rows), { resolution: res })!;
        const pts = analyzeCountryRoutingHealth('IR', expandRange(rows, stepM), {})!;
        expect(inf.baselineV4Prefixes).toBe(exp.baselineV4Prefixes);
        expect(inf.prefixDropPct).toBe(exp.prefixDropPct);
        expect(inf.isAnomaly).toBe(exp.isAnomaly);
        expect(inf.baselineV4Prefixes).toBe(pts.baselineV4Prefixes);
        expect(inf.prefixDropPct).toBe(pts.prefixDropPct);
        expect(inf.isAnomaly).toBe(pts.isAnomaly);
      }

      // Round 36: repeated consistent 5m/10m sampling gaps landing on a coarse grid still preserve cadence (Codex P1-1).
      for (const [rows, stepM, res] of [
        [[[0, 55, 1000], [60, 115, 900], [120, 235, 100], [295, 295, 100]], 5, '5m'],
        [[[0, 50, 1000], [60, 110, 900], [120, 230, 100], [290, 290, 100]], 10, '10m'],
      ] as const) {
        const inf = analyzeCountryRoutingHealth('IR', spanSeries(rows), {})!;
        const exp = analyzeCountryRoutingHealth('IR', spanSeries(rows), { resolution: res })!;
        const pts = analyzeCountryRoutingHealth('IR', expandRange(rows, stepM), {})!;
        expect(inf.baselineV4Prefixes).toBe(500);
        expect(inf.prefixDropPct).toBe(80);
        expect(inf.isAnomaly).toBe(true);
        expect(inf).toEqual(exp);
        expect(inf.baselineV4Prefixes).toBe(pts.baselineV4Prefixes);
        expect(inf.prefixDropPct).toBe(pts.prefixDropPct);
        expect(inf.isAnomaly).toBe(pts.isAnomaly);
      }

      // Round 37: corroborated repeated 5m/10m sampling gaps survive even when missing-data intervals outnumber them (Codex P1).
      for (const [rows, stepM, res] of [
        [[[0, 55, 1000], [60, 115, 900], [120, 235, 100], [295, 295, 100], [355, 355, 1000], [415, 415, 100]], 5, '5m'],
        [[[0, 50, 1000], [60, 110, 900], [120, 230, 100], [290, 290, 100], [350, 350, 1000], [410, 410, 100]], 10, '10m'],
      ] as const) {
        const inf = analyzeCountryRoutingHealth('IR', spanSeries(rows), {})!;
        const exp = analyzeCountryRoutingHealth('IR', spanSeries(rows), { resolution: res })!;
        const pts = analyzeCountryRoutingHealth('IR', expandRange(rows, stepM), {})!;
        expect(inf.baselineV4Prefixes).toBe(500);
        expect(inf.prefixDropPct).toBe(80);
        expect(inf.isAnomaly).toBe(true);
        expect(inf).toEqual(exp);
        expect(inf.baselineV4Prefixes).toBe(pts.baselineV4Prefixes);
        expect(inf.prefixDropPct).toBe(pts.prefixDropPct);
        expect(inf.isAnomaly).toBe(pts.isAnomaly);
      }

      // Round 38: corroborated cadence >= 15m (Codex P1-3, Claude P2-7) and sub-minute jitter tolerance (Codex P2-4, Claude P2-7).
      const base15m: ReadonlyArray<readonly [number, number, number]> = [
        [0, 60, 1000],
        [75, 135, 900],
        [150, 330, 100],
        [390, 390, 1000],
        [450, 450, 1000],
        [510, 510, 100],
      ];
      for (const [scale, stepM, res] of [
        [1, 15, '15m'],
        [2, 30, '30m'],
        [4, 60, '1h'],
        [32, 480, '8h'],
      ] as const) {
        const rows = base15m.map(([s, e, v4]) => [s * scale, e * scale, v4] as const);
        const inf = analyzeCountryRoutingHealth('IR', spanSeries(rows), {})!;
        const exp = analyzeCountryRoutingHealth('IR', spanSeries(rows), { resolution: res })!;
        const pts = analyzeCountryRoutingHealth('IR', expandRange(rows, stepM), {})!;
        expect(inf.baselineV4Prefixes).toBe(100);
        expect(inf.prefixDropPct).toBe(0);
        expect(inf.isAnomaly).toBe(false);
        expect(inf).toEqual(exp);
        expect(inf.baselineV4Prefixes).toBe(pts.baselineV4Prefixes);
        expect(inf.prefixDropPct).toBe(pts.prefixDropPct);
        expect(inf.isAnomaly).toBe(pts.isAnomaly);
      }
      for (const [rows, stepM, res] of [
        [[[0, 240, 800], [255, 615, 100], [735, 855, 900], [975, 975, 800], [1095, 1215, 800], [1230, 1590, 100]], 15, '15m'],
        [[[0, 240, 800], [360, 720, 100], [840, 1080, 900], [1200, 1200, 1000], [1230, 1230, 900], [1260, 1620, 100]], 30, '30m'],
        [[[0, 0, 900], [480, 1440, 100], [1920, 1920, 800], [1980, 1980, 900], [2040, 2040, 800], [2520, 2520, 100]], 60, '1h'],
      ] as const) {
        const inf = analyzeCountryRoutingHealth('IR', spanSeries(rows), {})!;
        const exp = analyzeCountryRoutingHealth('IR', spanSeries(rows), { resolution: res })!;
        const pts = analyzeCountryRoutingHealth('IR', expandRange(rows, stepM), {})!;
        expect(inf.baselineV4Prefixes).toBe(100);
        expect(inf.prefixDropPct).toBe(0);
        expect(inf.isAnomaly).toBe(false);
        expect(inf).toEqual(exp);
        expect(inf.baselineV4Prefixes).toBe(pts.baselineV4Prefixes);
        expect(inf.prefixDropPct).toBe(pts.prefixDropPct);
        expect(inf.isAnomaly).toBe(pts.isAnomaly);
      }
      for (const [rows, res] of [
        [[[0, 55, 1000], [60, 115, 900], [120, 235, 100], [295 + 1 / 60, 295 + 1 / 60, 100], [355, 355, 1000], [415, 415, 100]], '5m'],
        [[[0, 55.05, 1000], [60, 115, 900], [120, 235, 100], [295, 295, 100], [355, 355, 1000], [415, 415, 100]], '5m'],
        [[[0, 50, 1000], [60, 110, 900], [120, 230, 100], [290 + 1 / 60, 290 + 1 / 60, 100], [350, 350, 1000], [410, 410, 100]], '10m'],
      ] as const) {
        const inf = analyzeCountryRoutingHealth('IR', spanSeries(rows), {})!;
        const exp = analyzeCountryRoutingHealth('IR', spanSeries(rows), { resolution: res })!;
        expect(inf.baselineV4Prefixes).toBe(500);
        expect(inf.prefixDropPct).toBe(80);
        expect(inf.isAnomaly).toBe(true);
        expect(inf.baselineV4Prefixes).toBe(exp.baselineV4Prefixes);
        expect(inf.prefixDropPct).toBe(exp.prefixDropPct);
        expect(inf.isAnomaly).toBe(exp.isAnomaly);
      }

      // Round 39: require >= 2 exact gap hits for corroborated cadence (Codex P1-1, Claude P2-5)
      // and handle opposing +-6s endpoint jitter (Codex P2-4).
      for (const offsetM of [15, 30, 60, 120, 180, 240]) {
        const dailyOffRows: ReadonlyArray<readonly [number, number, number]> = [
          [0, 1440, 1000],
          [2880, 2880, 100],
          [2880 + offsetM, 2880 + offsetM, 100],
          [4320, 4320, 100],
          [5760, 5760, 100],
          [7200, 7200, 100],
          [8640, 8640, 100],
          [10080, 10080, 100],
        ];
        const inf = analyzeCountryRoutingHealth('IR', spanSeries(dailyOffRows), {})!;
        const exp = analyzeCountryRoutingHealth('IR', spanSeries(dailyOffRows), { resolution: '1d' })!;
        expect(inf.baselineV4Prefixes).toBe(100);
        expect(inf.prefixDropPct).toBe(0);
        expect(inf.isAnomaly).toBe(false);
        expect(inf).toEqual(exp);
      }
      for (const rows of [
        [[0, 0, 100], [480, 480, 800], [960, 1860, 900], [1920, 1920, 800]],
        [[0, 5220, 1000], [6720, 6720, 900], [7200, 12900, 100], [12960, 12960, 800]],
      ] as const) {
        const inf = analyzeCountryRoutingHealth('IR', spanSeries(rows), {})!;
        const exp = analyzeCountryRoutingHealth('IR', spanSeries(rows), { resolution: '8h' })!;
        expect(inf).toEqual(exp);
      }
      for (const [unitM, res] of [
        [5, '5m'],
        [10, '10m'],
        [15, '15m'],
        [30, '30m'],
        [60, '1h'],
        [480, '8h'],
      ] as const) {
        const jitterRows: ReadonlyArray<readonly [number, number, number]> = [
          [0, 4 * unitM, 1000],
          [5 * unitM, 9 * unitM, 900],
          [10 * unitM, 22 * unitM, 100],
          [26 * unitM + 0.1, 26 * unitM + 0.1, 1000],
          [30 * unitM - 0.1, 30 * unitM - 0.1, 1000],
          [34 * unitM, 34 * unitM, 100],
        ];
        const inf = analyzeCountryRoutingHealth('IR', spanSeries(jitterRows), {})!;
        const exp = analyzeCountryRoutingHealth('IR', spanSeries(jitterRows), { resolution: res })!;
        expect(inf.baselineV4Prefixes).toBe(100);
        expect(inf.prefixDropPct).toBe(0);
        expect(inf.isAnomaly).toBe(false);
        expect(inf.baselineV4Prefixes).toBe(exp.baselineV4Prefixes);
        expect(inf.prefixDropPct).toBe(exp.prefixDropPct);
        expect(inf.isAnomaly).toBe(exp.isAnomaly);
      }

      // Round 40: collapse isolated off-grid singletons (Codex P1-4, Claude P2-6)
      // while allowing non-grid single exact cadence gaps >= 15m (Claude P1-4).
      const daily8hSplit: ReadonlyArray<readonly [number, number, number]> = [
        [0, 2880, 1000],
        [4320, 4320, 100],
        [4800, 4800, 100],
        [5760, 5760, 100],
        [7200, 7200, 100],
        [8640, 8640, 100],
        [10080, 10080, 100],
      ];
      {
        const inf = analyzeCountryRoutingHealth('IR', spanSeries(daily8hSplit), {})!;
        const exp = analyzeCountryRoutingHealth('IR', spanSeries(daily8hSplit), { resolution: '1d' })!;
        expect(inf.baselineV4Prefixes).toBe(100);
        expect(inf.prefixDropPct).toBe(0);
        expect(inf.isAnomaly).toBe(false);
        expect(inf).toEqual(exp);
      }
      const hourly20mSplit: ReadonlyArray<readonly [number, number, number]> = [
        [0, 0, 1000],
        [60, 60, 800],
        [80, 80, 800],
        [120, 300, 1000],
        [360, 420, 900],
        [480, 540, 900],
      ];
      {
        const inf = analyzeCountryRoutingHealth('IR', spanSeries(hourly20mSplit), {})!;
        const exp = analyzeCountryRoutingHealth('IR', spanSeries(hourly20mSplit), { resolution: '1h' })!;
        expect(inf.isAnomaly).toBe(false);
        expect(inf.baselineV4Prefixes).toBe(exp.baselineV4Prefixes);
        expect(inf.prefixDropPct).toBe(exp.prefixDropPct);
        expect(inf.isAnomaly).toBe(exp.isAnomaly);
      }
      for (const [rows, stepM, res] of [
        [[[0, 480, 100], [960, 1440, 900], [1500, 1980, 800], [2460, 3420, 100]], 60, '1h'],
        [[[0, 1440, 800], [1500, 4380, 900], [5820, 8700, 100], [10140, 13020, 100]], 60, '1h'],
        [[[0, 210, 100], [315, 525, 900], [540, 750, 800], [960, 1275, 100]], 15, '15m'],
        [[[0, 0, 1000], [2400, 7200, 800], [7680, 7680, 1000], [12480, 19680, 900], [22080, 29280, 100], [31680, 38880, 100]], 480, '8h'],
      ] as const) {
        const inf = analyzeCountryRoutingHealth('IR', spanSeries(rows), {})!;
        const exp = analyzeCountryRoutingHealth('IR', spanSeries(rows), { resolution: res })!;
        const pts = analyzeCountryRoutingHealth('IR', expandRange(rows, stepM), {})!;
        expect(inf.baselineV4Prefixes).toBe(100);
        expect(inf.prefixDropPct).toBe(0);
        expect(inf.isAnomaly).toBe(false);
        expect(inf).toEqual(exp);
        expect(inf.baselineV4Prefixes).toBe(pts.baselineV4Prefixes);
        expect(inf.prefixDropPct).toBe(pts.prefixDropPct);
        expect(inf.isAnomaly).toBe(pts.isAnomaly);
      }

      // Round 41: preserve repeated genuine cadence gaps (Codex P1-1), collapse asymmetric off-grid singletons
      // with sparse coarse observations (Codex P1-2), snap sub-minute jitter before thresholds (Codex P1-3),
      // and avoid letting a single stray sample hide a real drop (Claude P2-4).
      for (const [scale, stepM, res] of [
        [0.5, 30, '30m'],
        [1, 60, '1h'],
        [4, 240, '4h'],
        [8, 480, '8h'],
      ] as const) {
        const rows: ReadonlyArray<readonly [number, number, number]> = [
          [0, 720 * scale, 1000],
          ...([840, 900, 960, 1020, 1080, 1140, 1200, 1320, 1440, 1560] as const).map(
            (m) => [m * scale, m * scale, 100] as const,
          ),
        ];
        const inf = analyzeCountryRoutingHealth('IR', spanSeries(rows), {})!;
        const exp = analyzeCountryRoutingHealth('IR', spanSeries(rows), { resolution: res })!;
        const pts = analyzeCountryRoutingHealth('IR', expandRange(rows, stepM), {})!;
        expect(inf.baselineV4Prefixes).toBe(1000);
        expect(inf.prefixDropPct).toBe(90);
        expect(inf.isAnomaly).toBe(true);
        expect(inf).toEqual(exp);
        expect(inf.baselineV4Prefixes).toBe(pts.baselineV4Prefixes);
        expect(inf.prefixDropPct).toBe(pts.prefixDropPct);
        expect(inf.isAnomaly).toBe(pts.isAnomaly);
      }
      for (const [rows, stepM, res] of [
        [
          [
            [0, 120, 1000],
            [180, 180, 100],
            [195, 195, 100],
            [240, 240, 100],
            [360, 360, 100],
            [480, 480, 100],
            [600, 600, 100],
          ],
          60,
          '1h',
        ],
        [
          [
            [0, 2880, 1000],
            [4320, 4320, 100],
            [4800, 4800, 100],
            [5760, 5760, 100],
            [8640, 8640, 100],
            [11520, 11520, 100],
            [14400, 14400, 100],
          ],
          1440,
          '1d',
        ],
      ] as const) {
        const inf = analyzeCountryRoutingHealth('IR', spanSeries(rows), {})!;
        const exp = analyzeCountryRoutingHealth('IR', spanSeries(rows), { resolution: res })!;
        const pts = analyzeCountryRoutingHealth('IR', expandRange(rows, stepM), {})!;
        expect(inf.baselineV4Prefixes).toBe(100);
        expect(inf.prefixDropPct).toBe(0);
        expect(inf.isAnomaly).toBe(false);
        expect(inf).toEqual(exp);
        expect(inf.baselineV4Prefixes).toBe(pts.baselineV4Prefixes);
        expect(inf.prefixDropPct).toBe(pts.prefixDropPct);
        expect(inf.isAnomaly).toBe(pts.isAnomaly);
      }
      for (const shiftM of [-1 / 60, 0, 1 / 60] as const) {
        const jitter15mRows: ReadonlyArray<readonly [number, number, number]> = [
          [0, 120, 100],
          [240, 360, 900],
          [375 + shiftM, 495 + shiftM, 800],
          [615 + shiftM, 855 + shiftM, 100],
        ];
        const inf = analyzeCountryRoutingHealth('IR', spanSeries(jitter15mRows), {})!;
        const exp = analyzeCountryRoutingHealth('IR', spanSeries(jitter15mRows), { resolution: '15m' })!;
        expect(inf.baselineV4Prefixes).toBe(100);
        expect(inf.prefixDropPct).toBe(0);
        expect(inf.isAnomaly).toBe(false);
        expect(inf).toEqual(exp);
      }
      for (const [rows, res] of [
        [[[0, 2880, 100], [4320, 8640, 800], [10050, 10050, 800], [10080, 12960, 100]], '1d'],
        [[[0, 480, 800], [540, 540, 800], [960, 1920, 100], [2400, 2400, 100]], '8h'],
      ] as const) {
        const inf = analyzeCountryRoutingHealth('IR', spanSeries(rows), {})!;
        const exp = analyzeCountryRoutingHealth('IR', spanSeries(rows), { resolution: res })!;
        expect(inf.baselineV4Prefixes).toBe(450);
        expect(inf.prefixDropPct).toBe(77.8);
        expect(inf.isAnomaly).toBe(true);
        expect(inf).toEqual(exp);
      }

      // Round 42: collapse isolated exact-midpoint samples (Codex P1-1) without collapsing on-grid
      // multi-cadence series (Claude P2-2).
      for (const [scale, stepM, res] of [
        [1, 60, '1h'],
        [2, 120, '2h'],
        [4, 240, '4h'],
        [8, 480, '8h'],
        [24, 1440, '1d'],
      ] as const) {
        const midpointRows: ReadonlyArray<readonly [number, number, number]> = [
          [0, 120 * scale, 1000],
          [180 * scale, 180 * scale, 100],
          [210 * scale, 210 * scale, 100],
          [240 * scale, 240 * scale, 100],
          [300 * scale, 300 * scale, 100],
          [360 * scale, 360 * scale, 100],
          [420 * scale, 420 * scale, 100],
        ];
        const inf = analyzeCountryRoutingHealth('IR', spanSeries(midpointRows), {})!;
        const exp = analyzeCountryRoutingHealth('IR', spanSeries(midpointRows), { resolution: res })!;
        const pts = analyzeCountryRoutingHealth('IR', expandRange(midpointRows, stepM), {})!;
        expect(inf.baselineV4Prefixes).toBe(100);
        expect(inf.prefixDropPct).toBe(0);
        expect(inf.isAnomaly).toBe(false);
        expect(inf).toEqual(exp);
        expect(inf.baselineV4Prefixes).toBe(pts.baselineV4Prefixes);
        expect(inf.prefixDropPct).toBe(pts.prefixDropPct);
        expect(inf.isAnomaly).toBe(pts.isAnomaly);
      }
      for (const [rows, stepM, res, baseline, dropPct, isAnomaly] of [
        [[[0, 120, 1000], [240, 240, 100], [300, 300, 100], [480, 480, 100], [600, 600, 100]], 60, '1h', 550, 81.8, true],
        [[[0, 60, 1000], [150, 150, 100], [180, 180, 100], [240, 240, 100], [300, 300, 100]], 30, '30m', 550, 81.8, true],
        [[[0, 0, 1000], [30, 30, 1000], [90, 90, 500], [180, 270, 500]], 30, '30m', 500, 0, false],
      ] as const) {
        const inf = analyzeCountryRoutingHealth('IR', spanSeries(rows), {})!;
        const exp = analyzeCountryRoutingHealth('IR', spanSeries(rows), { resolution: res })!;
        const pts = analyzeCountryRoutingHealth('IR', expandRange(rows, stepM), {})!;
        expect(inf.baselineV4Prefixes).toBe(baseline);
        expect(inf.prefixDropPct).toBe(dropPct);
        expect(inf.isAnomaly).toBe(isAnomaly);
        expect(inf).toEqual(exp);
        expect(inf.baselineV4Prefixes).toBe(pts.baselineV4Prefixes);
        expect(inf.prefixDropPct).toBe(pts.prefixDropPct);
        expect(inf.isAnomaly).toBe(pts.isAnomaly);
      }

      // Round 43: multi-step off-grid split (Codex P1-1), span-corroborated sparse split (Claude P2-6),
      // and O(N) performance guard on 4,000 consecutive 1m observations (Codex P2-8).
      for (const [rows, stepM, res, baseline, dropPct, isAnomaly] of [
        [
          [
            [0, 120, 1000],
            [180, 180, 100],
            [195, 195, 100],
            [300, 300, 100],
            [360, 360, 100],
            [420, 420, 100],
            [480, 480, 100],
          ],
          60,
          '1h',
          100,
          0,
          false,
        ],
        [
          [
            [0, 0, 1000],
            [120, 180, 1000],
            [195, 195, 1000],
            [240, 420, 100],
          ],
          60,
          '1h',
          1000,
          90,
          true,
        ],
      ] as const) {
        const inf = analyzeCountryRoutingHealth('IR', spanSeries(rows), {})!;
        const exp = analyzeCountryRoutingHealth('IR', spanSeries(rows), { resolution: res })!;
        expect(inf.baselineV4Prefixes).toBe(baseline);
        expect(inf.prefixDropPct).toBe(dropPct);
        expect(inf.isAnomaly).toBe(isAnomaly);
        expect(inf).toEqual(exp);
        if (!isAnomaly) {
          const pts = analyzeCountryRoutingHealth('IR', expandRange(rows, stepM), {})!;
          expect(inf.baselineV4Prefixes).toBe(pts.baselineV4Prefixes);
          expect(inf.prefixDropPct).toBe(pts.prefixDropPct);
          expect(inf.isAnomaly).toBe(pts.isAnomaly);
        }
      }
      {
        const perfBase = Date.parse('2026-01-01T00:00:00Z');
        const perfStats = [
          {
            v4_prefixes_ris: 1000,
            asns_ris: 100,
            timeline: [
              {
                starttime: new Date(perfBase).toISOString(),
                endtime: new Date(perfBase + 60 * 60_000).toISOString(),
              },
            ],
          },
          ...Array.from({ length: 4000 }, (_, k) => {
            const ts = new Date(perfBase + (61 + k) * 60_000).toISOString();
            return {
              v4_prefixes_ris: 100,
              asns_ris: 10,
              timeline: [{ starttime: ts, endtime: ts }],
            };
          }),
        ];
        const t0 = Date.now();
        analyzeCountryRoutingHealth('IR', perfStats, {});
        expect(Date.now() - t0).toBeLessThan(2000);
      }

      // Round 44: sub-hour (15m/30m) corroborated singleton collapse + boundary-offset guard (Codex P1-3).
      for (const [rows, stepM, res, baseline, dropPct, isAnomaly] of [
        [
          [
            [0, 60, 1000],
            [90, 90, 100],
            [100, 100, 100],
            [150, 150, 100],
            [180, 180, 100],
            [210, 210, 100],
            [240, 240, 100],
          ],
          30,
          '30m',
          100,
          0,
          false,
        ],
        [
          [
            [0, 30, 1000],
            [45, 45, 100],
            [50, 50, 100],
            [75, 75, 100],
            [90, 90, 100],
            [105, 105, 100],
            [120, 120, 100],
          ],
          15,
          '15m',
          100,
          0,
          false,
        ],
        [
          [
            [0, 30, 1000],
            [60, 60, 100],
            [66, 66, 100],
            [90, 90, 100],
            [120, 120, 100],
            [150, 150, 100],
          ],
          30,
          '30m',
          100,
          0,
          false,
        ],
        [
          [
            [0, 15, 1000],
            [30, 30, 100],
            [33, 33, 100],
            [45, 45, 100],
            [60, 60, 100],
            [75, 75, 100],
          ],
          15,
          '15m',
          100,
          0,
          false,
        ],
        [
          [
            [0, 60, 1000],
            [120, 120, 100],
            [132, 132, 100],
            [240, 240, 100],
            [300, 300, 100],
            [360, 360, 100],
          ],
          60,
          '1h',
          100,
          0,
          false,
        ],
        // Isolated exact-midpoint sample at 30m collapses to 30m (matching Round 42 1h midpoint rule).
        [
          [
            [0, 60, 1000],
            [90, 90, 100],
            [105, 105, 100],
            [120, 120, 100],
            [150, 150, 100],
            [180, 180, 100],
          ],
          30,
          '30m',
          100,
          0,
          false,
        ],
        // Genuine 15m half-step inside multi-step 30m gap (g1=45m, g2=45m) must NOT collapse.
        [
          [
            [0, 60, 1000],
            [90, 90, 100],
            [135, 135, 100],
            [180, 180, 100],
            [210, 210, 100],
            [240, 240, 100],
          ],
          15,
          '15m',
          1000,
          90,
          true,
        ],
        // Repeated 5m cadence inside 15m series must NOT collapse.
        [
          [
            [0, 30, 1000],
            [45, 45, 100],
            [50, 50, 100],
            [60, 60, 100],
            [65, 65, 100],
            [75, 75, 100],
            [90, 90, 100],
          ],
          5,
          '5m',
          1000,
          90,
          true,
        ],
      ] as const) {
        const inf = analyzeCountryRoutingHealth('IR', spanSeries(rows), {})!;
        const exp = analyzeCountryRoutingHealth('IR', spanSeries(rows), { resolution: res })!;
        expect(inf.baselineV4Prefixes).toBe(baseline);
        expect(inf.prefixDropPct).toBe(dropPct);
        expect(inf.isAnomaly).toBe(isAnomaly);
        expect(inf).toEqual(exp);
        if (!isAnomaly) {
          const pts = analyzeCountryRoutingHealth('IR', expandRange(rows, stepM), {})!;
          expect(inf.baselineV4Prefixes).toBe(pts.baselineV4Prefixes);
          expect(inf.prefixDropPct).toBe(pts.prefixDropPct);
          expect(inf.isAnomaly).toBe(pts.isAnomaly);
        }
      }

      // Round 44: grouped interleaved timelines must stay fast (Codex P2-4).
      {
        const perfBase = Date.parse('2026-01-01T00:00:00Z');
        const makePointTl = (parity: 0 | 1, count: number) =>
          Array.from({ length: count }, (_, k) => {
            const ts = new Date(perfBase + (k * 2 + parity) * 60_000).toISOString();
            return { starttime: ts, endtime: ts };
          });
        const groupedPoints = [
          { v4_prefixes_ris: 1000, asns_ris: 100, timeline: makePointTl(0, 8000) },
          { v4_prefixes_ris: 1000, asns_ris: 100, timeline: makePointTl(1, 8000) },
        ];
        const t0 = Date.now();
        const ptRes = analyzeCountryRoutingHealth('IR', groupedPoints, {})!;
        expect(Date.now() - t0).toBeLessThan(2000);
        expect(ptRes.baselineV4Prefixes).toBe(1000);
        expect(ptRes.isAnomaly).toBe(false);

        const makeSpanTl = (parity: 0 | 1, count: number) =>
          Array.from({ length: count }, (_, k) => {
            const s = perfBase + (k * 2 + parity) * 60 * 60_000;
            return {
              starttime: new Date(s).toISOString(),
              endtime: new Date(s + 30 * 60_000).toISOString(),
            };
          });
        const groupedSpans = [
          { v4_prefixes_ris: 1000, asns_ris: 100, timeline: makeSpanTl(0, 2000) },
          { v4_prefixes_ris: 1000, asns_ris: 100, timeline: makeSpanTl(1, 2000) },
        ];
        const t1 = Date.now();
        const spRes = analyzeCountryRoutingHealth('IR', groupedSpans, {})!;
        expect(Date.now() - t1).toBeLessThan(2000);
        expect(spRes.baselineV4Prefixes).toBe(1000);
        expect(spRes.isAnomaly).toBe(false);
      }

      // Round 44: malformed country stats payload must not be cached or advance lastSuccessAt (Codex P2-7).
      {
        const fixedNow = () => Date.parse('2026-12-28T10:00:00Z');
        const badStatsFetch = jest.fn(async () =>
          jsonResponse({ status: 'ok', status_code: 200, data: { resource: 'IR', stats: 'unavailable' } }),
        ) as unknown as typeof fetch;
        const badSig = new RipeStatSignalAdapter({
          nowFn: fixedNow,
          http: new NetOpsHttpClient({ nowFn: fixedNow, fetchFn: badStatsFetch, rateLimiter: fastLimiter() }),
          watchlist: () => ['IR'],
        });
        await expect(
          badSig.fetchSignals({ keywords: [], startDate: '2026-12-21T00:00:00Z', endDate: '2026-12-28T00:00:00Z' }),
        ).rejects.toThrow(/malformed country stats/);
        expect(badSig.getHealth().degraded).toBe(true);
        expect(badSig.getHealth().lastSuccessAt).toBeNull();
        await expect(
          badSig.fetchSignals({ keywords: [], startDate: '2026-12-21T00:00:00Z', endDate: '2026-12-28T00:00:00Z' }),
        ).rejects.toThrow(/malformed country stats/);
        expect(badStatsFetch).toHaveBeenCalledTimes(2);

        const badEvFetch = jest.fn(async () =>
          jsonResponse({ status: 'ok', status_code: 200, data: { resource: 'IR', stats: 'unavailable' } }),
        ) as unknown as typeof fetch;
        const badEv = new RipeStatEvidenceAdapter({
          nowFn: fixedNow,
          http: new NetOpsHttpClient({ nowFn: fixedNow, fetchFn: badEvFetch, rateLimiter: fastLimiter() }),
        });
        expect(await badEv.fetchEvidence({ claim: 'Internet outage in Iran', entities: [] })).toEqual([]);
        expect(badEv.getHealth().degraded).toBe(true);
        expect(badEv.getHealth().lastSuccessAt).toBeNull();
        expect(await badEv.fetchEvidence({ claim: 'Internet outage in Iran', entities: [] })).toEqual([]);
        expect(badEvFetch).toHaveBeenCalledTimes(2);

        const emptyStatsFetch = jest.fn(async () =>
          jsonResponse({ status: 'ok', status_code: 200, data: { resource: 'IR', stats: [] } }),
        ) as unknown as typeof fetch;
        const emptySig = new RipeStatSignalAdapter({
          nowFn: fixedNow,
          http: new NetOpsHttpClient({ nowFn: fixedNow, fetchFn: emptyStatsFetch, rateLimiter: fastLimiter() }),
          watchlist: () => ['IR'],
        });
        expect(
          await emptySig.fetchSignals({ keywords: [], startDate: '2026-12-21T00:00:00Z', endDate: '2026-12-28T00:00:00Z' }),
        ).toEqual([]);
        expect(emptySig.getHealth().degraded).toBe(false);
        expect(emptySig.getHealth().lastSuccessAt).not.toBeNull();
        expect(
          await emptySig.fetchSignals({ keywords: [], startDate: '2026-12-21T00:00:00Z', endDate: '2026-12-28T00:00:00Z' }),
        ).toEqual([]);
        expect(emptyStatsFetch).toHaveBeenCalledTimes(1);

        const emptyEvFetch = jest.fn(async () =>
          jsonResponse({ status: 'ok', status_code: 200, data: { resource: 'IR', stats: [] } }),
        ) as unknown as typeof fetch;
        const emptyEv = new RipeStatEvidenceAdapter({
          nowFn: fixedNow,
          http: new NetOpsHttpClient({ nowFn: fixedNow, fetchFn: emptyEvFetch, rateLimiter: fastLimiter() }),
        });
        expect(await emptyEv.fetchEvidence({ claim: 'Internet outage in Iran', entities: [] })).toEqual([]);
        expect(emptyEv.getHealth().degraded).toBe(false);
        expect(emptyEv.getHealth().lastSuccessAt).not.toBeNull();
        expect(await emptyEv.fetchEvidence({ claim: 'Internet outage in Iran', entities: [] })).toEqual([]);
        expect(emptyEvFetch).toHaveBeenCalledTimes(1);
      }

      // Round 45: Cloudflare Radar observation window enforcement, upstream query alignment, and cache isolation (Codex P2-6).
      {
        const cfNow = () => Date.parse('2026-12-28T05:40:00.000Z');
        const seenUrls: string[] = [];
        const cfWindowFetch = jest.fn(async (url: string | URL | Request) => {
          const u = String(url);
          seenUrls.push(u);
          if (u.includes('annotations/outages')) {
            return jsonResponse({
              success: true,
              result: {
                annotations: [
                  { id: 'out-in', startDate: '2026-12-27T12:00:00Z', locations: ['IR'], outage: { outageType: 'REGIONAL' } },
                  { id: 'out-after', startDate: '2026-12-28T03:00:00Z', locations: ['SD'], outage: { outageType: 'REGIONAL' } },
                ],
              },
            });
          }
          return jsonResponse({
            success: true,
            result: {
              trafficAnomalies: [
                {
                  uuid: 'anom-before',
                  type: 'LOCATION',
                  status: 'VERIFIED',
                  startDate: '2026-12-26T03:00:00Z',
                  locationDetails: { code: 'IR', name: 'Iran' },
                },
                {
                  uuid: 'anom-in',
                  type: 'LOCATION',
                  status: 'VERIFIED',
                  startDate: '2026-12-27T12:00:00Z',
                  locationDetails: { code: 'IR', name: 'Iran' },
                },
              ],
            },
          });
        }) as unknown as typeof fetch;
        const cfWindowAdapter = new CloudflareRadarSignalAdapter({
          nowFn: cfNow,
          getToken: () => 'cf-window-token-123456',
          http: new NetOpsHttpClient({ nowFn: cfNow, fetchFn: cfWindowFetch, rateLimiter: fastLimiter() }),
        });
        const win1 = await cfWindowAdapter.fetchSignals({
          keywords: [],
          startDate: '2026-12-27T00:00:00Z',
          endDate: '2026-12-28T00:00:00Z',
        });
        expect(win1.map((s) => s.id).sort()).toEqual(['cf-anomaly-anom-in', 'cf-outage-out-in-IR']);
        expect(seenUrls).toHaveLength(2);
        for (const rawUrl of seenUrls) {
          const parsed = new URL(rawUrl);
          expect(parsed.searchParams.get('dateRange')).toBeNull();
          expect(parsed.searchParams.get('dateStart')).toBe('2026-12-27T00:00:00.000Z');
          expect(parsed.searchParams.get('dateEnd')).toBe('2026-12-28T00:00:00.000Z');
        }
        // A distinct window must bypass the prior window's cache and call upstream again.
        await cfWindowAdapter.fetchSignals({
          keywords: [],
          startDate: '2026-12-27T06:00:00Z',
          endDate: '2026-12-28T00:00:00Z',
        });
        expect(cfWindowFetch).toHaveBeenCalledTimes(4);
      }

      // Round 45: RIPEstat block-rebalancing under fragmentation and indexed jitter coverage (Codex P2-5, Claude P2-3).
      {
        const perfBase = Date.parse('2026-01-01T00:00:00Z');
        const fragStats = [
          {
            v4_prefixes_ris: 1000,
            asns_ris: 100,
            timeline: [
              {
                starttime: new Date(perfBase).toISOString(),
                endtime: new Date(perfBase + 24_000 * 15_000).toISOString(),
              },
            ],
          },
          {
            v4_prefixes_ris: 500,
            asns_ris: 50,
            timeline: Array.from({ length: 12_000 }, (_, k) => {
              const ts = new Date(perfBase + (k * 2 + 1) * 15_000).toISOString();
              return { starttime: ts, endtime: ts };
            }),
          },
        ];
        const tFrag = Date.now();
        const fragRes = analyzeCountryRoutingHealth('IR', fragStats, { resolution: '15s' })!;
        expect(Date.now() - tFrag).toBeLessThan(2000);
        expect(fragRes.baselineV4Prefixes).toBe(750);
        expect(fragRes.prefixDropPct).toBe(-33.3);
        expect(fragRes.isAnomaly).toBe(false);

        const jitter14s = [
          {
            v4_prefixes_ris: 1000,
            asns_ris: 100,
            timeline: Array.from({ length: 12_000 }, (_, k) => ({
              starttime: new Date(perfBase + k * 45_000).toISOString(),
              endtime: new Date(perfBase + k * 45_000 + 14_000).toISOString(),
            })),
          },
        ];
        const tJ14 = Date.now();
        const j14Res = analyzeCountryRoutingHealth('IR', jitter14s, { resolution: '15s' })!;
        expect(Date.now() - tJ14).toBeLessThan(2000);
        expect(j14Res.baselineV4Prefixes).toBe(1000);
        expect(j14Res.isAnomaly).toBe(false);

        const jitter59m = [
          {
            v4_prefixes_ris: 1000,
            asns_ris: 100,
            timeline: Array.from({ length: 8_000 }, (_, k) => ({
              starttime: new Date(perfBase + k * 180 * 60_000).toISOString(),
              endtime: new Date(perfBase + (k * 180 + 59) * 60_000).toISOString(),
            })),
          },
        ];
        const tJ59 = Date.now();
        const j59Res = analyzeCountryRoutingHealth('IR', jitter59m, { resolution: '1h' })!;
        expect(Date.now() - tJ59).toBeLessThan(2000);
        expect(j59Res.baselineV4Prefixes).toBe(1000);
        expect(j59Res.isAnomaly).toBe(false);
      }

      // Round 46: Cloudflare future/inverted windows & ongoing outages, RIPEstat fractional counts & mixed point/span perf, IODA canonical IDs.
      {
        // Cloudflare Radar (Codex P2-4, Claude P2-4).
        const cfNow = () => Date.parse('2026-12-28T05:40:00.000Z');
        const cfEmptyFetch = jest.fn(async () => jsonResponse({ success: true, result: {} })) as unknown as typeof fetch;
        const cfEmptyAdapter = new CloudflareRadarSignalAdapter({
          nowFn: cfNow,
          getToken: () => 'cf-r46-token-123456',
          http: new NetOpsHttpClient({ nowFn: cfNow, fetchFn: cfEmptyFetch, rateLimiter: fastLimiter() }),
        });
        expect(
          await cfEmptyAdapter.fetchSignals({
            keywords: [],
            startDate: '2026-12-29T00:00:00Z',
            endDate: '2026-12-30T00:00:00Z',
          }),
        ).toEqual([]);
        expect(
          await cfEmptyAdapter.fetchSignals({
            keywords: [],
            startDate: '2026-12-28T00:00:00Z',
            endDate: '2026-12-27T00:00:00Z',
          }),
        ).toEqual([]);
        expect(cfEmptyFetch).toHaveBeenCalledTimes(0);

        const clampUrls: string[] = [];
        const cfClampFetch = jest.fn(async (url: string | URL | Request) => {
          const u = String(url);
          clampUrls.push(u);
          if (u.includes('annotations/outages')) {
            return jsonResponse({
              success: true,
              result: {
                annotations: [
                  {
                    id: 'out-future-skew',
                    startDate: '2026-12-28T05:42:00Z',
                    locations: ['IR'],
                    outage: { outageType: 'REGIONAL' },
                  },
                  {
                    id: 'out-ongoing',
                    startDate: '2026-12-26T00:00:00Z',
                    endDate: null,
                    locations: ['IR'],
                    outage: { outageType: 'REGIONAL' },
                  },
                  {
                    id: 'out-overlap-closed',
                    startDate: '2026-12-26T00:00:00Z',
                    endDate: '2026-12-27T06:00:00Z',
                    locations: ['IR'],
                    outage: { outageType: 'REGIONAL' },
                  },
                  {
                    id: 'out-prior-closed',
                    startDate: '2026-12-25T00:00:00Z',
                    endDate: '2026-12-26T12:00:00Z',
                    locations: ['IR'],
                    outage: { outageType: 'REGIONAL' },
                  },
                ],
              },
            });
          }
          return jsonResponse({
            success: true,
            result: {
              trafficAnomalies: [
                {
                  uuid: 'anom-undef-prior',
                  type: 'LOCATION',
                  status: 'VERIFIED',
                  startDate: '2026-12-26T00:00:00Z',
                  locationDetails: { code: 'IR', name: 'Iran' },
                },
                {
                  uuid: 'anom-future-skew',
                  type: 'LOCATION',
                  status: 'VERIFIED',
                  startDate: '2026-12-28T05:42:00Z',
                  locationDetails: { code: 'IR', name: 'Iran' },
                },
                {
                  uuid: 'anom-ongoing',
                  type: 'LOCATION',
                  status: 'VERIFIED',
                  startDate: '2026-12-26T00:00:00Z',
                  endDate: null,
                  locationDetails: { code: 'IR', name: 'Iran' },
                },
              ],
            },
          });
        }) as unknown as typeof fetch;
        const cfClampAdapter = new CloudflareRadarSignalAdapter({
          nowFn: cfNow,
          getToken: () => 'cf-r46-token-123456',
          http: new NetOpsHttpClient({ nowFn: cfNow, fetchFn: cfClampFetch, rateLimiter: fastLimiter() }),
        });
        const clampSignals = await cfClampAdapter.fetchSignals({
          keywords: [],
          startDate: '2026-12-27T00:00:00Z',
          endDate: '2026-12-29T00:00:00Z',
        });
        expect(clampSignals.map((s) => s.id).sort()).toEqual([
          'cf-anomaly-anom-ongoing',
          'cf-outage-out-ongoing-IR',
          'cf-outage-out-overlap-closed-IR',
        ]);
        for (const rawUrl of clampUrls) {
          expect(new URL(rawUrl).searchParams.get('dateEnd')).toBe('2026-12-28T05:40:00.000Z');
        }

        // RIPEstat fractional aggregates retained and outage detected (Claude P1-1).
        const fracBase = Date.parse('2026-01-01T00:00:00Z');
        const makeFracSeries = (lastV4: number, lastAsns: number) => [
          ...Array.from({ length: 10 }, (_, i) => ({
            v4_prefixes_ris: 8450,
            asns_ris: 562.5,
            timeline: [
              {
                starttime: new Date(fracBase + i * 3_600_000).toISOString(),
                endtime: new Date(fracBase + i * 3_600_000).toISOString(),
              },
            ],
          })),
          ...Array.from({ length: 2 }, (_, i) => ({
            v4_prefixes_ris: lastV4,
            asns_ris: lastAsns,
            timeline: [
              {
                starttime: new Date(fracBase + (10 + i) * 3_600_000).toISOString(),
                endtime: new Date(fracBase + (10 + i) * 3_600_000).toISOString(),
              },
            ],
          })),
          // Invalid non-finite / negative entries remain ignored.
          {
            v4_prefixes_ris: -10,
            asns_ris: 100,
            timeline: [
              {
                starttime: new Date(fracBase + 12 * 3_600_000).toISOString(),
                endtime: new Date(fracBase + 12 * 3_600_000).toISOString(),
              },
            ],
          },
          {
            v4_prefixes_ris: Number.NaN,
            asns_ris: 100,
            timeline: [
              {
                starttime: new Date(fracBase + 13 * 3_600_000).toISOString(),
                endtime: new Date(fracBase + 13 * 3_600_000).toISOString(),
              },
            ],
          },
        ];
        const fracAsnOutage = analyzeCountryRoutingHealth('IR', makeFracSeries(4000, 300.5), {
          resolution: '1h',
        })!;
        expect(fracAsnOutage.isAnomaly).toBe(true);
        expect(fracAsnOutage.latestV4Prefixes).toBe(4000);
        expect(fracAsnOutage.prefixDropPct).toBeCloseTo(52.7, 1);

        const fracPrefixOutage = analyzeCountryRoutingHealth('IR', makeFracSeries(4000.5, 300), {
          resolution: '1h',
        })!;
        expect(fracPrefixOutage.isAnomaly).toBe(true);
        expect(fracPrefixOutage.latestV4Prefixes).toBe(4000.5);
        expect(fracPrefixOutage.prefixDropPct).toBeCloseTo(52.7, 1);

        // RIPEstat mixed point/span removal perf guard (Codex P2-5).
        const nMix = 6_000;
        const disjointMix = [
          {
            v4_prefixes_ris: 1000,
            asns_ris: 100,
            timeline: [
              ...Array.from({ length: nMix }, (_, i) => {
                const ts = new Date(fracBase + (-nMix - 1 - i) * 15_000).toISOString();
                return { starttime: ts, endtime: ts };
              }),
              {
                starttime: new Date(fracBase + 10 * nMix * 15_000).toISOString(),
                endtime: new Date(fracBase + 10 * nMix * 15_000).toISOString(),
              },
            ],
          },
          {
            v4_prefixes_ris: 1000,
            asns_ris: 100,
            timeline: Array.from({ length: nMix }, (_, i) => ({
              starttime: new Date(fracBase + i * 15_000).toISOString(),
              endtime: new Date(fracBase + (i + nMix + 1) * 15_000).toISOString(),
            })),
          },
        ];
        const tDisjoint = Date.now();
        const disjointRes = analyzeCountryRoutingHealth('IR', disjointMix, { resolution: '15s' })!;
        expect(Date.now() - tDisjoint).toBeLessThan(2000);
        expect(disjointRes.baselineV4Prefixes).toBe(1000);
        expect(disjointRes.isAnomaly).toBe(false);

        const overlapMix = [
          {
            v4_prefixes_ris: 500,
            asns_ris: 50,
            timeline: Array.from({ length: nMix }, (_, i) => {
              const ts = new Date(fracBase + (nMix - 1 - i) * 15_000).toISOString();
              return { starttime: ts, endtime: ts };
            }),
          },
          {
            v4_prefixes_ris: 1000,
            asns_ris: 100,
            timeline: [
              ...Array.from({ length: nMix }, (_, i) => ({
                starttime: new Date(fracBase + i * 15_000).toISOString(),
                endtime: new Date(fracBase + (i + nMix + 1) * 15_000).toISOString(),
              })),
              {
                starttime: new Date(fracBase + 10 * nMix * 15_000).toISOString(),
                endtime: new Date(fracBase + 10 * nMix * 15_000).toISOString(),
              },
            ],
          },
        ];
        const tOverlap = Date.now();
        const overlapRes = analyzeCountryRoutingHealth('IR', overlapMix, { resolution: '15s' })!;
        expect(Date.now() - tOverlap).toBeLessThan(2000);
        expect(overlapRes.baselineV4Prefixes).toBe(1000);
        expect(overlapRes.prefixDropPct).toBe(0);
        expect(overlapRes.isAnomaly).toBe(false);

        // IODA canonical alert IDs across polling cycles (Codex P2-8).
        const iodaTs = 1798350300;
        const iodaNow = '2026-12-28T05:00:00.000Z';
        const iodaPoll1 = mapIodaAlerts(
          [
            {
              entity: { type: 'country', code: 'IR', name: 'Iran' },
              datasource: 'BGP',
              time: iodaTs,
              level: 'critical',
              value: 10,
              historyValue: 100,
            },
            {
              entity: { type: 'asn', code: 'AS13335', name: 'Cloudflare' },
              datasource: 'MERIT-NT',
              time: iodaTs,
              level: 'warning',
              value: 20,
              historyValue: 100,
            },
          ],
          iodaNow,
          { '13335': 'US' },
        );
        const iodaPoll2 = mapIodaAlerts(
          [
            {
              entity: { type: 'COUNTRY', code: 'ir', name: 'Iran' },
              datasource: 'bgp',
              time: iodaTs,
              level: 'critical',
              value: 10,
              historyValue: 100,
            },
            {
              entity: { type: 'ASN', code: '13335', name: 'Cloudflare' },
              datasource: 'merit-nt',
              time: iodaTs,
              level: 'warning',
              value: 20,
              historyValue: 100,
            },
          ],
          iodaNow,
          { '13335': 'US' },
        );
        expect(iodaPoll1.map((s) => s.id).sort()).toEqual([
          `ioda-asn-13335-merit-nt-${iodaTs}-warning`,
          `ioda-country-ir-bgp-${iodaTs}-critical`,
        ]);
        expect(iodaPoll2.map((s) => s.id).sort()).toEqual(iodaPoll1.map((s) => s.id).sort());
      }

      // Round 47: RDAP Accept header, RIPEstat/IODA inverted windows, IODA country aliases, Cloudflare reversed intervals, RIPEstat scaling, and ongoing event repo integration.
      {
        const r47Now = () => Date.parse('2026-12-28T05:40:00.000Z');
        const r47Base = Date.parse('2026-01-01T00:00:00Z');

        // 1. RDAP Accept header preserved across cross-origin redirect (Claude P2-1).
        const seenRdapAccepts: Array<{ url: string; accept: string | null }> = [];
        const rdapFetch = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
          const u = String(url);
          const hdrs = new Headers(init?.headers);
          if (u.startsWith('https://rdap.org/')) {
            seenRdapAccepts.push({ url: u, accept: hdrs.get('accept') });
            const target = u.includes('/domain/')
              ? 'https://rdap.verisign.com/com/v1/domain/example.com'
              : u.includes('/ip/')
                ? 'https://rdap.lacnic.net/rdap/ip/200.160.2.3'
                : 'https://rdap.lacnic.net/rdap/autnum/28573';
            return new Response(null, { status: 302, headers: { location: target } });
          }
          if (u.includes('rdap.')) {
            seenRdapAccepts.push({ url: u, accept: hdrs.get('accept') });
            if (u.includes('/domain/')) {
              return jsonResponse({
                objectClassName: 'domain',
                ldhName: 'example.com',
                links: [{ rel: 'self', href: u }],
              });
            }
            if (u.includes('/ip/')) {
              return jsonResponse({
                objectClassName: 'ip network',
                startAddress: '200.160.2.0',
                endAddress: '200.160.2.255',
                name: 'LACNIC-TEST',
                links: [{ rel: 'self', href: u }],
              });
            }
            return jsonResponse({
              objectClassName: 'autnum',
              startAutnum: 28573,
              endAutnum: 28573,
              name: 'CLARO',
              links: [{ rel: 'self', href: u }],
            });
          }
          if (u.includes('crt.sh')) return jsonResponse([]);
          if (u.includes('network-info')) {
            return jsonResponse({
              status: 'ok',
              status_code: 200,
              data: { resource: '200.160.2.3', prefix: '200.160.2.0/24', asns: ['28573'] },
            });
          }
          return jsonResponse({
            status: 'ok',
            status_code: 200,
            data: { resource: '28573', holder: 'CLARO', announced: true },
          });
        }) as unknown as typeof fetch;
        const rdapPivot = new InfraPivotEvidenceAdapter({
          nowFn: r47Now,
          http: new NetOpsHttpClient({ nowFn: r47Now, fetchFn: rdapFetch, rateLimiter: fastLimiter() }),
        });
        await rdapPivot.fetchEvidence({ claim: 'example.com outage', entities: [] });
        await rdapPivot.fetchEvidence({ claim: '200.160.2.3 outage', entities: [] });
        await rdapPivot.fetchEvidence({ claim: 'AS28573 outage', entities: [] });
        expect(seenRdapAccepts).toHaveLength(6);
        for (const entry of seenRdapAccepts) {
          expect(entry.accept).toBe('application/rdap+json, application/json');
        }

        // 2. RIPEstat & IODA inverted and future-only windows short-circuit before cache/HTTP (Codex P2-7).
        const noCallFetch = jest.fn(async () => jsonResponse({})) as unknown as typeof fetch;
        const cacheReadSpy = jest.fn(async () => null);
        const ripeInvAdapter = new RipeStatSignalAdapter({
          nowFn: r47Now,
          http: new NetOpsHttpClient({ nowFn: r47Now, fetchFn: noCallFetch, rateLimiter: fastLimiter() }),
          watchlist: () => ['IR'],
        });
        const iodaInvAdapter = new IodaSignalAdapter({
          nowFn: r47Now,
          http: new NetOpsHttpClient({ nowFn: r47Now, fetchFn: noCallFetch, rateLimiter: fastLimiter() }),
          cacheStore: {
            findGlobalCache: cacheReadSpy,
            findQueryCache: jest.fn(async () => null),
            saveSignals: jest.fn(async () => undefined),
          },
        });
        for (const [startDate, endDate] of [
          ['2026-12-28T00:00:00Z', '2026-12-27T02:00:00Z'],
          ['2026-12-29T00:00:00Z', '2026-12-30T00:00:00Z'],
        ] as const) {
          expect(await ripeInvAdapter.fetchSignals({ keywords: [], startDate, endDate })).toEqual([]);
          expect(await iodaInvAdapter.fetchSignals({ keywords: [], startDate, endDate })).toEqual([]);
        }
        expect(noCallFetch).toHaveBeenCalledTimes(0);
        expect(cacheReadSpy).toHaveBeenCalledTimes(0);

        // 3. IODA country aliases share clearance key and canonical ISO-2 ID (Codex P2-8).
        const iodaTs47 = 1798350300;
        const iodaNow47 = '2026-12-28T05:00:00.000Z';
        expect(
          mapIodaAlerts(
            [
              { entity: { type: 'country', code: 'IR', name: 'Iran' }, datasource: 'bgp', time: iodaTs47, level: 'critical', value: 10, historyValue: 100 },
              { entity: { type: 'country', code: 'IRN', name: 'Iran' }, datasource: 'bgp', time: iodaTs47 + 60, level: 'normal', value: 100, historyValue: 100 },
              { entity: { type: 'country', code: 'GB', name: 'United Kingdom' }, datasource: 'bgp', time: iodaTs47, level: 'critical', value: 10, historyValue: 100 },
              { entity: { type: 'country', code: 'UK', name: 'United Kingdom' }, datasource: 'bgp', time: iodaTs47 + 60, level: 'normal', value: 100, historyValue: 100 },
            ],
            iodaNow47,
          ),
        ).toEqual([]);
        const dedupedAliases = mapIodaAlerts(
          [
            { entity: { type: 'country', code: 'IR', name: 'Iran' }, datasource: 'BGP', time: iodaTs47, level: 'critical', value: 10, historyValue: 100 },
            { entity: { type: 'country', code: 'IRN', name: 'Iran' }, datasource: 'bgp', time: iodaTs47, level: 'critical', value: 10, historyValue: 100 },
          ],
          iodaNow47,
        );
        expect(dedupedAliases.map((s) => s.id)).toEqual([`ioda-country-ir-bgp-${iodaTs47}-critical`]);

        // 4. Cloudflare rejects reversed and malformed non-null endDate inside window (Codex P2-9).
        const cfWin = {
          minObservedMs: Date.parse('2026-12-28T00:00:00Z'),
          maxObservedMs: Date.parse('2026-12-28T02:30:00Z'),
        };
        expect(
          mapCloudflareOutages(
            [
              {
                id: 'rev-out',
                startDate: '2026-12-28T01:40:00Z',
                endDate: '2026-12-28T00:50:00Z',
                locations: ['IR'],
                outage: { outageType: 'REGIONAL' },
              },
              {
                id: 'bad-end-out',
                startDate: '2026-12-28T01:00:00Z',
                endDate: 'not-a-date',
                locations: ['IR'],
                outage: { outageType: 'REGIONAL' },
              },
            ],
            '2026-12-28T05:40:00.000Z',
            cfWin,
          ),
        ).toEqual([]);
        expect(
          mapCloudflareAnomalies(
            [
              {
                uuid: 'rev-anom',
                type: 'LOCATION',
                status: 'VERIFIED',
                startDate: '2026-12-28T01:40:00Z',
                endDate: '2026-12-28T00:50:00Z',
                locationDetails: { code: 'IR', name: 'Iran' },
              },
            ],
            '2026-12-28T05:40:00.000Z',
            cfWin,
          ),
        ).toEqual([]);

        // 5. RIPEstat disjoint-span scaling guard via max-segment-tree (Codex P2-10).
        const makeDisjointSpans = (count: number) => [
          {
            v4_prefixes_ris: 1000,
            asns_ris: 100,
            timeline: Array.from({ length: count }, (_, i) => ({
              starttime: new Date(r47Base + i * 45_000).toISOString(),
              endtime: new Date(r47Base + i * 45_000 + 15_000).toISOString(),
            })),
          },
        ];
        analyzeCountryRoutingHealth('IR', makeDisjointSpans(3_000), { resolution: '15s' });
        const t12k = Date.now();
        const res12k = analyzeCountryRoutingHealth('IR', makeDisjointSpans(12_000), { resolution: '15s' })!;
        const d12k = Date.now() - t12k;
        expect(d12k).toBeLessThan(2000);
        expect(res12k.baselineV4Prefixes).toBe(1000);
        expect(res12k.isAnomaly).toBe(false);

        // 6. Cloudflare ongoing outage/anomaly persisted and retrieved via GlobalEventRepository overlap query (Codex P1-5).
        const cfOngoingFetch = jest.fn(async (url: string | URL | Request) => {
          const u = String(url);
          if (u.includes('annotations/outages')) {
            return jsonResponse({
              success: true,
              result: {
                annotations: [
                  {
                    id: 'ongoing-out',
                    startDate: '2026-12-26T00:00:00Z',
                    endDate: null,
                    locations: ['IR'],
                    outage: { outageType: 'REGIONAL' },
                  },
                ],
              },
            });
          }
          return jsonResponse({
            success: true,
            result: {
              trafficAnomalies: [
                {
                  uuid: 'ongoing-anom',
                  type: 'LOCATION',
                  status: 'VERIFIED',
                  startDate: '2026-12-26T00:00:00Z',
                  endDate: null,
                  locationDetails: { code: 'IR', name: 'Iran' },
                },
              ],
            },
          });
        }) as unknown as typeof fetch;
        const cfOngoingAdapter = new CloudflareRadarSignalAdapter({
          nowFn: r47Now,
          getToken: () => 'cf-r47-token-123456',
          http: new NetOpsHttpClient({ nowFn: r47Now, fetchFn: cfOngoingFetch, rateLimiter: fastLimiter() }),
        });
        const ongoingSignals = await cfOngoingAdapter.fetchSignals({
          keywords: [],
          startDate: '2026-12-27T05:40:00Z',
          endDate: '2026-12-28T05:40:00Z',
        });
        expect(ongoingSignals.map((s) => s.id).sort()).toEqual([
          'cf-anomaly-ongoing-anom',
          'cf-outage-ongoing-out-IR',
        ]);
        for (const sig of ongoingSignals) {
          expect(sig.timestamp).toBe('2026-12-26T00:00:00.000Z');
          expect(sig.metadata['ongoing']).toBe(true);
          expect(sig.metadata['endDate']).toBeNull();
        }
        const storedDocs: Array<Record<string, unknown>> = [];
        const seenQueryFilters: Array<Record<string, unknown>> = [];
        const matchesClause = (
          doc: Record<string, unknown>,
          clause: Record<string, unknown>,
        ): boolean => {
          for (const [k, cond] of Object.entries(clause)) {
            if (k === '$or') {
              const orClauses = cond as Array<Record<string, unknown>>;
              if (!orClauses.some((sub) => matchesClause(doc, sub))) return false;
              continue;
            }
            const val = doc[k];
            if (cond && typeof cond === 'object') {
              const ops = cond as Record<string, unknown>;
              if ('$in' in ops && Array.isArray(ops['$in']) && !ops['$in'].includes(val)) return false;
              if ('$gte' in ops) {
                if (!(val instanceof Date) || val.getTime() < (ops['$gte'] as Date).getTime()) return false;
              }
              if ('$gt' in ops) {
                if (!(val instanceof Date) || val.getTime() <= (ops['$gt'] as Date).getTime()) return false;
              }
            } else if (val !== cond) {
              return false;
            }
          }
          return true;
        };
        const fakeDbRepo = {
          findOne: jest.fn(async () => null),
          create: jest.fn(async (doc: Record<string, unknown>) => {
            storedDocs.push(doc);
            return doc;
          }),
          updateById: jest.fn(async () => null),
          find: jest.fn(async (filter: Record<string, unknown>, opts?: { limit?: number; sort?: Record<string, number> }) => {
            seenQueryFilters.push(filter);
            let res = storedDocs.filter((doc) => matchesClause(doc, filter));
            if (opts?.sort?.['timestamp'] === -1) {
              res = [...res].sort(
                (a, b) => (b['timestamp'] as Date).getTime() - (a['timestamp'] as Date).getTime(),
              );
            }
            if (typeof opts?.limit === 'number') {
              res = res.slice(0, opts.limit);
            }
            return res;
          }),
        };
        const noopRepo = {
          findOne: jest.fn(async () => null),
          create: jest.fn(async (doc: Record<string, unknown>) => doc),
          createMany: jest.fn(async () => []),
          updateById: jest.fn(async () => null),
          find: jest.fn(async () => []),
        };
        const fakeDbService = {
          registerModel: jest.fn(),
          getRepository: jest.fn((name: string) => (name === 'GlobalEvent' ? fakeDbRepo : noopRepo)),
        };
        const repo = new GlobalEventRepository(fakeDbService as never);
        await repo.onModuleInit();
        for (const sig of ongoingSignals) {
          await repo.upsertEvent({
            id: sig.id,
            source: sig.source,
            category: 'network',
            severity: 'high',
            title: sig.title,
            description: sig.description,
            timestamp: sig.timestamp,
            location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
            magnitude: sig.magnitude,
            metadata: sig.metadata,
            expiresAt: '2027-01-04T05:40:00.000Z',
          });
        }
        // Also persist closed-prior and unknown-end-prior events; the 24h overlap query must exclude them.
        await repo.upsertEvent({
          id: 'cf-outage-closed-prior',
          source: 'Cloudflare Radar',
          category: 'network',
          severity: 'high',
          title: 'Closed prior',
          description: 'Closed before window',
          timestamp: '2026-12-26T00:00:00.000Z',
          location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
          magnitude: 0.78,
          metadata: { ongoing: false, endDate: '2026-12-26T12:00:00.000Z' },
          expiresAt: '2027-01-04T05:40:00.000Z',
        });
        await repo.upsertEvent({
          id: 'cf-anomaly-unknown-prior',
          source: 'Cloudflare Radar',
          category: 'network',
          severity: 'high',
          title: 'Unknown prior',
          description: 'Unknown end before window',
          timestamp: '2026-12-26T00:00:00.000Z',
          location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
          magnitude: 0.72,
          metadata: {},
          expiresAt: '2027-01-04T05:40:00.000Z',
        });
        const sinceIso = '2026-12-27T05:40:00.000Z';
        const nowIso = '2026-12-28T05:40:00.000Z';
        const recent = await repo.getRecentEvents({ category: 'network', since: sinceIso, now: nowIso });
        expect(recent.map((e) => e.id).sort()).toEqual([
          'cf-anomaly-ongoing-anom',
          'cf-outage-ongoing-out-IR',
        ]);
        expect(
          storedDocs
            .slice(0, 2)
            .every(
              (d) =>
                d['ongoing'] === true &&
                d['endTimestamp'] === null &&
                d['ongoingUntil'] instanceof Date,
            ),
        ).toBe(true);
        expect(seenQueryFilters[0]?.['$or']).toEqual([
          { timestamp: { $gte: new Date(sinceIso) } },
          { ongoing: true, ongoingUntil: { $gt: new Date(nowIso) } },
          { endTimestamp: { $gte: new Date(sinceIso) } },
        ]);
      }
    });

    it('handles R48 outage lifecycle, dedup identity, RIPEstat drop-start stability, and IODA fractional-second bounds', async () => {
      const makeMemoryRepo = () => {
        const docs: Array<Record<string, unknown>> = [];
        let nextId = 1;
        const matches = (doc: Record<string, unknown>, filter: Record<string, unknown>): boolean => {
          for (const [k, cond] of Object.entries(filter)) {
            if (k === '$or') {
              const orClauses = cond as Array<Record<string, unknown>>;
              if (!orClauses.some((sub) => matches(doc, sub))) return false;
              continue;
            }
            const val = doc[k];
            if (cond && typeof cond === 'object') {
              const ops = cond as Record<string, unknown>;
              if ('$in' in ops && Array.isArray(ops['$in']) && !ops['$in'].includes(val)) return false;
              if ('$gte' in ops) {
                if (!(val instanceof Date) || val.getTime() < (ops['$gte'] as Date).getTime()) return false;
              }
              if ('$gt' in ops) {
                if (!(val instanceof Date) || val.getTime() <= (ops['$gt'] as Date).getTime()) return false;
              }
            } else if (val !== cond) {
              return false;
            }
          }
          return true;
        };
        const dbRepo = {
          findOne: jest.fn(async (q: Record<string, unknown>) =>
            docs.find((d) => matches(d, q)) ?? null,
          ),
          create: jest.fn(async (doc: Record<string, unknown>) => {
            const row = { _id: String(nextId++), ...doc };
            docs.push(row);
            return row;
          }),
          updateById: jest.fn(async (id: string, update: Record<string, unknown>) => {
            const idx = docs.findIndex((d) => d['_id'] === id);
            if (idx === -1) return null;
            docs[idx] = { ...docs[idx], ...update };
            return docs[idx]!;
          }),
          find: jest.fn(async (filter: Record<string, unknown>, opts?: { limit?: number; sort?: Record<string, number> }) => {
            let res = docs.filter((d) => matches(d, filter));
            if (opts?.sort?.['timestamp'] === -1) {
              res = [...res].sort(
                (a, b) => (b['timestamp'] as Date).getTime() - (a['timestamp'] as Date).getTime(),
              );
            }
            if (typeof opts?.limit === 'number') {
              res = res.slice(0, opts.limit);
            }
            return res;
          }),
        };
        const noopRepo = {
          findOne: jest.fn(async () => null),
          create: jest.fn(async (doc: Record<string, unknown>) => doc),
          createMany: jest.fn(async () => []),
          updateById: jest.fn(async () => null),
          find: jest.fn(async () => []),
        };
        const fakeDbService = {
          registerModel: jest.fn(),
          getRepository: jest.fn((name: string) => (name === 'GlobalEvent' ? dbRepo : noopRepo)),
        };
        return { docs, repo: new GlobalEventRepository(fakeDbService as never) };
      };

      // 1. GlobalEventAggregationService allows substantive same-ID updates while deduping identical polls (Codex P1-1, Claude P2-1).
      {
        const { docs, repo } = makeMemoryRepo();
        await repo.onModuleInit();
        const agg = new GlobalEventAggregationService(
          { get: jest.fn() } as unknown as ModuleRef,
          repo as never,
          undefined,
          [],
          undefined,
          [],
        );
        const emitted: Array<{ id: string; metadata: Record<string, unknown> }> = [];
        const sub = agg.events$.subscribe((ev) => emitted.push({ id: ev.id, metadata: ev.metadata }));
        const baseEvent = {
          id: 'cf-outage-r48-IR',
          source: 'Cloudflare Radar',
          category: 'network' as const,
          severity: 'high' as const,
          title: 'Cloudflare Radar REGIONAL: Iran',
          description: 'Ongoing regional outage',
          timestamp: '2026-12-28T00:00:00.000Z',
          location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
          magnitude: 0.78,
          metadata: { ongoing: true, endDate: null },
          expiresAt: '2027-01-04T00:00:00.000Z',
          provenance: {
            sourceTier: 'tier-1' as const,
            observationType: 'sensor' as const,
            observedAt: '2026-12-28T00:00:00.000Z',
            ingestedAt: '2026-12-28T00:10:00.000Z',
            degradedMode: false,
          },
        };
        const r1 = await agg.ingestExternalEvents([baseEvent]);
        expect(r1).toEqual({ accepted: 1, deduplicated: 0 });
        const r2 = await agg.ingestExternalEvents([
          {
            ...baseEvent,
            provenance: { ...baseEvent.provenance, ingestedAt: '2026-12-28T00:20:00.000Z' },
          },
        ]);
        expect(r2).toEqual({ accepted: 0, deduplicated: 1 });
        const r3 = await agg.ingestExternalEvents([
          {
            ...baseEvent,
            metadata: { ongoing: false, endDate: '2026-12-28T00:55:00.000Z' },
            provenance: { ...baseEvent.provenance, ingestedAt: '2026-12-28T01:00:00.000Z' },
          },
        ]);
        expect(r3).toEqual({ accepted: 1, deduplicated: 0 });
        sub.unsubscribe();
        expect(emitted).toHaveLength(2);
        expect(emitted[1]!.metadata['ongoing']).toBe(false);
        expect(emitted[1]!.metadata['endDate']).toBe('2026-12-28T00:55:00.000Z');
        expect(docs).toHaveLength(1);
        expect(docs[0]!['ongoing']).toBe(false);
        expect(docs[0]!['endTimestamp']).toEqual(new Date('2026-12-28T00:55:00.000Z'));
        expect(docs[0]!['ongoingUntil']).toBeNull();
      }

      // 2. Cloudflare ASN fallback in place + network-event dedup identity + country-qualified ID stability (Codex P1-2, P2-6).
      {
        const cfDistinct = mapCloudflareOutages(
          [
            {
              id: 'A',
              startDate: '2026-12-28T01:00:00Z',
              locations: ['US'],
              asns: [13335],
              outage: { outageType: 'REGIONAL' },
            },
            {
              id: 'B',
              startDate: '2026-12-28T01:00:00Z',
              locations: ['US'],
              asns: [15169],
              outage: { outageType: 'REGIONAL' },
            },
          ],
          '2026-12-28T01:05:00.000Z',
        );
        expect(cfDistinct.find((s) => s.id === 'cf-outage-A-US')!.metadata['place']).toBe('AS13335 (United States)');
        expect(cfDistinct.find((s) => s.id === 'cf-outage-B-US')!.metadata['place']).toBe('AS15169 (United States)');

        const { repo } = makeMemoryRepo();
        await repo.onModuleInit();
        for (const sig of cfDistinct) {
          await repo.upsertEvent({
            id: sig.id,
            source: sig.source,
            category: 'network',
            severity: 'high',
            title: 'Identical title for dedup check',
            description: sig.description,
            timestamp: sig.timestamp,
            location: { lat: 37.1, lng: -95.7, label: 'United States', countryCode: 'US' },
            magnitude: sig.magnitude,
            metadata: sig.metadata,
            expiresAt: '2027-01-04T01:05:00.000Z',
          });
        }
        const kept = await repo.getRecentEvents({ category: 'network' });
        expect(kept.map((e) => e.id).sort()).toEqual(['cf-outage-A-US', 'cf-outage-B-US']);

        const single = mapCloudflareOutages(
          [{ id: '42', startDate: '2026-12-28T01:00:00Z', locations: ['IR'], outage: { outageType: 'REGIONAL' } }],
          '2026-12-28T01:05:00.000Z',
        );
        const expanded = mapCloudflareOutages(
          [{ id: '42', startDate: '2026-12-28T01:00:00Z', locations: ['IR', 'IQ'], outage: { outageType: 'REGIONAL' } }],
          '2026-12-28T01:10:00.000Z',
        );
        expect(single.map((s) => s.id)).toEqual(['cf-outage-42-IR']);
        expect(expanded.map((s) => s.id).sort()).toEqual(['cf-outage-42-IQ', 'cf-outage-42-IR']);
      }

      // 3. GlobalEventRepository explicit field clearing, 24h staleness cap, and 200+ flood protection (Codex P2-7, Claude P2-2, P2-4).
      {
        const { docs, repo } = makeMemoryRepo();
        await repo.onModuleInit();
        const t0 = Date.parse('2026-12-20T00:00:00.000Z');
        const t0Iso = new Date(t0).toISOString();
        const ttlIso = new Date(t0 + 7 * 24 * 60 * 60 * 1000).toISOString();
        await repo.upsertEvent({
          id: 'life-1',
          source: 'Cloudflare Radar',
          category: 'network',
          severity: 'high',
          title: 'Ongoing life test',
          description: 'Ongoing',
          timestamp: t0Iso,
          location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
          magnitude: 0.8,
          metadata: { ongoing: true, endDate: null },
          expiresAt: ttlIso,
          provenance: {
            sourceTier: 'tier-1',
            observationType: 'sensor',
            observedAt: t0Iso,
            ingestedAt: t0Iso,
            degradedMode: false,
          },
        });
        expect(docs[0]!['ongoing']).toBe(true);
        expect(docs[0]!['endTimestamp']).toBeNull();
        expect(docs[0]!['ongoingUntil']).toEqual(new Date(t0 + 24 * 60 * 60 * 1000));
        expect(
          await repo.getRecentEvents({
            category: 'network',
            since: new Date(t0 + 25 * 60 * 60 * 1000).toISOString(),
            now: new Date(t0 + 25 * 60 * 60 * 1000).toISOString(),
          }),
        ).toEqual([]);

        // Closed transition overwrites ongoing + ongoingUntil.
        await repo.upsertEvent({
          id: 'life-1',
          source: 'Cloudflare Radar',
          category: 'network',
          severity: 'high',
          title: 'Ongoing life test',
          description: 'Closed',
          timestamp: t0Iso,
          location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
          magnitude: 0.8,
          metadata: { ongoing: false, endDate: new Date(t0 + 2 * 60 * 60 * 1000).toISOString() },
          expiresAt: ttlIso,
        });
        expect(docs[0]!['ongoing']).toBe(false);
        expect(docs[0]!['endTimestamp']).toEqual(new Date(t0 + 2 * 60 * 60 * 1000));
        expect(docs[0]!['ongoingUntil']).toBeNull();

        // Incomplete/unknown revision omitting endDate must NOT clear terminal closure.
        const omittedAfterClosed = await repo.upsertEvent({
          id: 'life-1',
          source: 'Cloudflare Radar',
          category: 'network',
          severity: 'high',
          title: 'Ongoing life test',
          description: 'Unknown',
          timestamp: t0Iso,
          location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
          magnitude: 0.8,
          metadata: {},
          expiresAt: ttlIso,
        });
        expect(omittedAfterClosed.accepted).toBe(false);
        expect(docs[0]!['ongoing']).toBe(false);
        expect(docs[0]!['endTimestamp']).toEqual(new Date(t0 + 2 * 60 * 60 * 1000));
        expect(docs[0]!['ongoingUntil']).toBeNull();

        // Unknown transition on a non-closed (ongoing) event explicitly clears all three interval fields.
        await repo.upsertEvent({
          id: 'life-2',
          source: 'Cloudflare Radar',
          category: 'network',
          severity: 'high',
          title: 'Ongoing clear test',
          description: 'Active',
          timestamp: t0Iso,
          location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
          magnitude: 0.8,
          metadata: { ongoing: true },
          expiresAt: ttlIso,
        });
        const life2Before = docs.find((d) => d['eventId'] === 'life-2');
        expect(life2Before?.['ongoing']).toBe(true);
        await repo.upsertEvent({
          id: 'life-2',
          source: 'Cloudflare Radar',
          category: 'network',
          severity: 'high',
          title: 'Ongoing clear test',
          description: 'Unknown',
          timestamp: t0Iso,
          location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
          magnitude: 0.8,
          metadata: {},
          expiresAt: ttlIso,
        });
        const life2After = docs.find((d) => d['eventId'] === 'life-2');
        expect(life2After?.['ongoing']).toBe(false);
        expect(life2After?.['endTimestamp']).toBeNull();
        expect(life2After?.['ongoingUntil']).toBeNull();

        // Flood protection: 220 newer point-in-time events must NOT evict an older active ongoing outage.
        const floodBase = Date.parse('2026-12-27T00:00:00.000Z');
        await repo.upsertEvent({
          id: 'active-ongoing-survivor',
          source: 'Cloudflare Radar',
          category: 'network',
          severity: 'critical',
          title: 'Active ongoing survivor',
          description: 'Still active',
          timestamp: new Date(floodBase - 10 * 60 * 60 * 1000).toISOString(),
          location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
          magnitude: 0.92,
          metadata: { ongoing: true, endDate: null },
          expiresAt: new Date(floodBase + 7 * 24 * 60 * 60 * 1000).toISOString(),
          provenance: {
            sourceTier: 'tier-1',
            observationType: 'sensor',
            observedAt: new Date(floodBase - 10 * 60 * 60 * 1000).toISOString(),
            ingestedAt: new Date(floodBase + 10 * 60 * 1000).toISOString(),
            degradedMode: false,
          },
        });
        for (let i = 0; i < 220; i++) {
          const ts = new Date(floodBase + (i + 1) * 60_000).toISOString();
          await repo.upsertEvent({
            id: `flood-${i}`,
            source: 'USGS',
            category: 'environmental',
            severity: 'low',
            title: `Flood event ${i}`,
            description: 'Noise',
            timestamp: ts,
            location: { lat: (i % 50) - 25, lng: (i % 100) - 50, label: `Site ${i}` },
            magnitude: 0.2,
            metadata: {},
            expiresAt: new Date(floodBase + 7 * 24 * 60 * 60 * 1000).toISOString(),
          });
        }
        const floodRecent = await repo.getRecentEvents({
          limit: 200,
          since: new Date(floodBase).toISOString(),
          now: new Date(floodBase + 2 * 60 * 60 * 1000).toISOString(),
        });
        expect(floodRecent).toHaveLength(200);
        expect(floodRecent.some((e) => e.id === 'active-ongoing-survivor')).toBe(true);
      }

      // 4. RIPEstat sustained multi-hour drop emits one stable ID anchored to drop start (Claude P2-3).
      {
        const dropBase = Date.parse('2026-12-27T00:00:00.000Z');
        const baselineBuckets = Array.from({ length: 7 }, (_, i) => ({
          v4_prefixes_ris: 1000,
          asns_ris: 100,
          timeline: [
            {
              starttime: new Date(dropBase + i * 3_600_000).toISOString(),
              endtime: new Date(dropBase + i * 3_600_000).toISOString(),
            },
          ],
        }));
        const dropStartMs = dropBase + 7 * 3_600_000;
        const dropStartIso = new Date(dropStartMs).toISOString();
        const dropStartSec = Math.floor(dropStartMs / 1000);
        const dropEndIso = new Date(dropStartMs + 8 * 3_600_000).toISOString();
        const h1 = analyzeCountryRoutingHealth('IR', [
          ...baselineBuckets,
          {
            v4_prefixes_ris: 600,
            asns_ris: 60,
            timeline: [{ starttime: dropStartIso, endtime: dropStartIso }],
          },
        ])!;
        const s1 = mapRipeStatCountryAnomaly(h1, dropStartIso)!;
        const h2 = analyzeCountryRoutingHealth('IR', [
          ...baselineBuckets,
          {
            v4_prefixes_ris: 600,
            asns_ris: 60,
            timeline: [{ starttime: dropStartIso, endtime: dropStartIso }],
          },
          {
            v4_prefixes_ris: 550,
            asns_ris: 55,
            timeline: [{ starttime: dropEndIso, endtime: dropEndIso }],
          },
        ])!;
        const s2 = mapRipeStatCountryAnomaly(h2, dropEndIso)!;
        expect(s1.id).toBe(`ripestat-country-IR-${dropStartSec}`);
        expect(s2.id).toBe(`ripestat-country-IR-${dropStartSec}`);
        expect(s1.timestamp).toBe(dropStartIso);
        expect(s2.timestamp).toBe(dropEndIso);
        expect(s1.metadata['anomalyStartedAt']).toBe(dropStartIso);
        expect(s2.metadata['anomalyStartedAt']).toBe(dropStartIso);
      }

      // 5. RipeStatEvidenceAdapter short-circuits inverted and future-only windows with 0 HTTP calls (Codex P2-10).
      {
        const rsNow = () => Date.parse('2026-12-28T05:40:00.000Z');
        const rsFetch = jest.fn(async () => jsonResponse({ status: 'ok', status_code: 200, data: {} })) as unknown as typeof fetch;
        const rsEvAdapter = new RipeStatEvidenceAdapter({
          nowFn: rsNow,
          http: new NetOpsHttpClient({ nowFn: rsNow, fetchFn: rsFetch, rateLimiter: fastLimiter() }),
        });
        expect(
          await rsEvAdapter.fetchEvidence({
            claim: 'BGP outage in Iran',
            entities: ['Iran'],
            timeRange: { start: '2026-12-28T04:00:00Z', end: '2026-12-27T04:00:00Z' },
          }),
        ).toEqual([]);
        expect(
          await rsEvAdapter.fetchEvidence({
            claim: 'BGP outage in Iran',
            entities: ['Iran'],
            timeRange: { start: '2026-12-29T00:00:00Z', end: '2026-12-30T00:00:00Z' },
          }),
        ).toEqual([]);
        expect(rsFetch).toHaveBeenCalledTimes(0);
      }

      // 6. IODA fractional-second lower bound rejects prior integral second and short-circuits empty sub-second windows (Codex P2-9).
      {
        const iodaNow = () => Date.parse('2026-12-28T05:40:00.000Z');
        const iodaFetch = jest.fn(async () =>
          jsonResponse({
            type: 'alerts',
            data: [
              {
                datasource: 'bgp',
                entity: { code: 'IR', name: 'Iran', type: 'country' },
                time: Date.parse('2026-12-28T01:00:00.000Z') / 1000,
                level: 'critical',
                condition: '< 0.25',
                value: 10,
                historyValue: 100,
              },
              {
                datasource: 'bgp',
                entity: { code: 'IQ', name: 'Iraq', type: 'country' },
                time: Date.parse('2026-12-28T01:00:01.000Z') / 1000,
                level: 'critical',
                condition: '< 0.25',
                value: 10,
                historyValue: 100,
              },
            ],
          }),
        ) as unknown as typeof fetch;
        const cacheStore = {
          findGlobalCache: jest.fn(async () => null),
          saveSignals: jest.fn(async () => undefined),
        };
        const iodaAdapter = new IodaSignalAdapter({
          nowFn: iodaNow,
          cacheStore: cacheStore as never,
          http: new NetOpsHttpClient({ nowFn: iodaNow, fetchFn: iodaFetch, rateLimiter: fastLimiter() }),
        });
        const fracSigs = await iodaAdapter.fetchSignals({
          keywords: [],
          startDate: '2026-12-28T01:00:00.900Z',
          endDate: '2026-12-28T01:00:01.000Z',
        });
        expect(fracSigs).toHaveLength(1);
        expect(fracSigs[0]!.metadata['countryCode']).toBe('IQ');

        const fetchCountBeforeEmpty = (iodaFetch as jest.Mock).mock.calls.length;
        const cacheCountBeforeEmpty = cacheStore.findGlobalCache.mock.calls.length;
        const emptySubSec = await iodaAdapter.fetchSignals({
          keywords: [],
          startDate: '2026-12-28T01:00:00.200Z',
          endDate: '2026-12-28T01:00:00.800Z',
        });
        expect(emptySubSec).toEqual([]);
        expect((iodaFetch as jest.Mock).mock.calls.length).toBe(fetchCountBeforeEmpty);
        expect(cacheStore.findGlobalCache.mock.calls.length).toBe(cacheCountBeforeEmpty);
      }
    });

    it('handles R49 staleness cap across base feed, ongoing load/reservation, persistence retry, stale replay, technical fingerprint, backfill shutdown, and future endDate', async () => {
      const makeMemoryRepo = () => {
        const docs: Array<Record<string, unknown>> = [];
        let nextId = 1;
        const matches = (doc: Record<string, unknown>, filter: Record<string, unknown>): boolean => {
          for (const [k, cond] of Object.entries(filter)) {
            if (k === '$or') {
              const orClauses = cond as Array<Record<string, unknown>>;
              if (!orClauses.some((sub) => matches(doc, sub))) return false;
              continue;
            }
            const val = doc[k];
            if (cond && typeof cond === 'object') {
              const ops = cond as Record<string, unknown>;
              if ('$in' in ops && Array.isArray(ops['$in']) && !ops['$in'].includes(val)) return false;
              if ('$gte' in ops) {
                if (!(val instanceof Date) || val.getTime() < (ops['$gte'] as Date).getTime()) return false;
              }
              if ('$gt' in ops) {
                if (!(val instanceof Date) || val.getTime() <= (ops['$gt'] as Date).getTime()) return false;
              }
            } else if (val !== cond) {
              return false;
            }
          }
          return true;
        };
        const dbRepo = {
          findOne: jest.fn(async (q: Record<string, unknown>) =>
            docs.find((d) => matches(d, q)) ?? null,
          ),
          create: jest.fn(async (doc: Record<string, unknown>) => {
            const row = { _id: String(nextId++), ...doc };
            docs.push(row);
            return row;
          }),
          updateById: jest.fn(async (id: string, update: Record<string, unknown>) => {
            const idx = docs.findIndex((d) => d['_id'] === id);
            if (idx === -1) return null;
            docs[idx] = { ...docs[idx], ...update };
            return docs[idx]!;
          }),
          find: jest.fn(async (filter: Record<string, unknown>, opts?: { limit?: number; sort?: Record<string, number> }) => {
            let res = docs.filter((d) => matches(d, filter));
            if (opts?.sort?.['timestamp'] === -1) {
              res = [...res].sort(
                (a, b) => (b['timestamp'] as Date).getTime() - (a['timestamp'] as Date).getTime(),
              );
            }
            if (typeof opts?.limit === 'number') {
              res = res.slice(0, opts.limit);
            }
            return res;
          }),
        };
        const noopRepo = {
          findOne: jest.fn(async () => null),
          create: jest.fn(async (doc: Record<string, unknown>) => doc),
          createMany: jest.fn(async () => []),
          updateById: jest.fn(async () => null),
          find: jest.fn(async () => []),
        };
        const fakeDbService = {
          registerModel: jest.fn(),
          getRepository: jest.fn((name: string) => (name === 'GlobalEvent' ? dbRepo : noopRepo)),
        };
        return { docs, dbRepo, repo: new GlobalEventRepository(fakeDbService as never) };
      };

      // 1. Base feed (no `since`) normalizes stale ongoing outages, preserves active long-running outages under >2000 load (Codex P1-2, Claude P2-2, P2-3).
      {
        const { repo } = makeMemoryRepo();
        await repo.onModuleInit();
        const nowMs = Date.now();
        const staleStart = new Date(nowMs - 48 * 60 * 60 * 1000).toISOString();
        const staleIngested = new Date(nowMs - 30 * 60 * 60 * 1000).toISOString();
        const activeStart = new Date(nowMs - 130 * 60 * 60 * 1000).toISOString();
        const activeIngested = new Date(nowMs - 10 * 60 * 1000).toISOString();
        const ttl = new Date(nowMs + 7 * 24 * 60 * 60 * 1000).toISOString();
        await repo.upsertEvent({
          id: 'stale-outage-48h',
          source: 'Cloudflare Radar',
          category: 'network',
          severity: 'high',
          title: 'Stale outage 48h',
          description: 'Unconfirmed >24h',
          timestamp: staleStart,
          location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
          magnitude: 0.8,
          metadata: { ongoing: true, endDate: null },
          expiresAt: ttl,
          provenance: {
            sourceTier: 'tier-1',
            observationType: 'sensor',
            observedAt: staleStart,
            ingestedAt: staleIngested,
            degradedMode: false,
          },
        });
        await repo.upsertEvent({
          id: 'active-long-130h',
          source: 'Cloudflare Radar',
          category: 'network',
          severity: 'critical',
          title: 'Active long outage 130h',
          description: 'Confirmed 10m ago',
          timestamp: activeStart,
          location: { lat: 33, lng: 44, label: 'Iraq', countryCode: 'IQ' },
          magnitude: 0.92,
          metadata: { ongoing: true, endDate: null },
          expiresAt: ttl,
          provenance: {
            sourceTier: 'tier-1',
            observationType: 'sensor',
            observedAt: activeStart,
            ingestedAt: activeIngested,
            degradedMode: false,
          },
        });
        // Rolling 24h query excludes the stale 48h/30h outage.
        const rolling = await repo.getRecentEvents({
          category: 'network',
          since: new Date(nowMs - 24 * 60 * 60 * 1000).toISOString(),
          now: new Date(nowMs).toISOString(),
        });
        expect(rolling.map((e) => e.id)).toEqual(['active-long-130h']);

        // Base feed without `since` marks stale outage as ongoing:false / ongoingStale:true.
        const baseFeed = await repo.getRecentEvents({ limit: 500, now: new Date(nowMs).toISOString() });
        const staleRead = baseFeed.find((e) => e.id === 'stale-outage-48h')!;
        expect(staleRead.metadata['ongoing']).toBe(false);
        expect(staleRead.metadata['ongoingStale']).toBe(true);

        // Under 2,100 newer events, base feed without `since` still retains active-long-130h.
        for (let i = 0; i < 2100; i++) {
          const ts = new Date(nowMs - (2100 - i) * 1000).toISOString();
          await repo.upsertEvent({
            id: `load-${i}`,
            source: 'USGS',
            category: 'environmental',
            severity: 'low',
            title: `Load ${i}`,
            description: 'Point event',
            timestamp: ts,
            location: { lat: (i % 50) - 25, lng: (i % 100) - 50, label: `Site ${i}` },
            magnitude: 0.1,
            metadata: {},
            expiresAt: ttl,
          });
        }
        const underLoad = await repo.getRecentEvents({ limit: 500, now: new Date(nowMs).toISOString() });
        expect(underLoad).toHaveLength(500);
        expect(underLoad.some((e) => e.id === 'active-long-130h')).toBe(true);
      }

      // 2. Ongoing reservation with 201 ongoing records returns 200 (not 50) across repo & controller (Codex P2-8).
      {
        const { repo } = makeMemoryRepo();
        await repo.onModuleInit();
        const nowMs = Date.now();
        const ttl = new Date(nowMs + 7 * 24 * 60 * 60 * 1000).toISOString();
        for (let i = 0; i < 201; i++) {
          const ts = new Date(nowMs - (i + 1) * 60_000).toISOString();
          await repo.upsertEvent({
            id: `ong-${i}`,
            source: 'Cloudflare Radar',
            category: 'network',
            severity: 'high',
            title: `Ongoing outage ${i}`,
            description: 'Active',
            timestamp: ts,
            location: { lat: 30 + (i % 10) * 0.5, lng: 40 + (i % 20) * 0.5, label: `Site ${i}` },
            magnitude: 0.8,
            metadata: { ongoing: true, endDate: null, asn: String(64500 + i) },
            expiresAt: ttl,
            provenance: {
              sourceTier: 'tier-1',
              observationType: 'sensor',
              observedAt: ts,
              ingestedAt: new Date(nowMs - 5 * 60_000).toISOString(),
              degradedMode: false,
            },
          });
        }
        const repoRes = await repo.getRecentEvents({ limit: 200, now: new Date(nowMs).toISOString() });
        expect(repoRes).toHaveLength(200);
        const controller = new EventsController({} as GlobalEventAggregationService, repo);
        const ctrlRes = await controller.getRecent('200');
        expect(ctrlRes).toHaveLength(200);
      }

      // 3. Persistence retry on failed closure, stale open replay protection, and technical fingerprint update (Codex P2-4, P2-5, P2-6).
      {
        const { docs, dbRepo, repo } = makeMemoryRepo();
        await repo.onModuleInit();
        const agg = new GlobalEventAggregationService(
          { get: jest.fn() } as unknown as ModuleRef,
          repo as never,
          undefined,
          [],
          undefined,
          [],
        );
        const base = {
          id: 'cf-anomaly-r49-uuid',
          source: 'Cloudflare Radar',
          category: 'network' as const,
          severity: 'high' as const,
          title: 'Cloudflare Radar anomaly (LOCATION): Iran',
          description: 'Traffic anomaly',
          timestamp: '2026-12-28T00:00:00.000Z',
          location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
          magnitude: 0.8,
          metadata: { ongoing: true, endDate: null, asn: '13335' },
          expiresAt: '2027-01-04T00:00:00.000Z',
          provenance: {
            sourceTier: 'tier-1' as const,
            observationType: 'sensor' as const,
            observedAt: '2026-12-28T00:00:00.000Z',
            ingestedAt: '2026-12-28T00:10:00.000Z',
            degradedMode: false,
          },
        };
        expect(await agg.ingestExternalEvents([base])).toEqual({ accepted: 1, deduplicated: 0 });

        // Technical correction (ASN 13335 -> 15169) with unchanged title/timestamp/magnitude must propagate.
        const asnFixed = {
          ...base,
          metadata: { ...base.metadata, asn: '15169' },
          provenance: { ...base.provenance, ingestedAt: '2026-12-28T00:15:00.000Z' },
        };
        expect(await agg.ingestExternalEvents([asnFixed])).toEqual({ accepted: 1, deduplicated: 0 });
        expect((docs[0]!['metadata'] as Record<string, unknown>)['asn']).toBe('15169');

        // Closure upsert fails once -> deferred (accepted: 0, no SSE leak); retrying succeeds.
        const r49Emitted: Array<{ id: string; metadata: Record<string, unknown> }> = [];
        const r49Sub = agg.events$.subscribe((ev) => r49Emitted.push(ev));
        const closed = {
          ...asnFixed,
          metadata: { ongoing: false, endDate: '2026-12-28T00:50:00.000Z', asn: '15169' },
          provenance: { ...base.provenance, ingestedAt: '2026-12-28T01:00:00.000Z' },
        };
        dbRepo.updateById.mockRejectedValueOnce(new Error('transient mongo error'));
        expect(await agg.ingestExternalEvents([closed])).toEqual({
          accepted: 0,
          deduplicated: 0,
          failedEventIds: [closed.id],
        });
        expect(r49Emitted).toHaveLength(0);
        expect(docs[0]!['ongoing']).toBe(true);
        expect(await agg.ingestExternalEvents([closed])).toEqual({ accepted: 1, deduplicated: 0 });
        expect(r49Emitted).toHaveLength(1);
        expect(docs[0]!['ongoing']).toBe(false);
        expect(await agg.ingestExternalEvents([closed])).toEqual({ accepted: 0, deduplicated: 1 });
        r49Sub.unsubscribe();

        // Stale open replay must NOT reopen the closed outage in aggregation OR directly in repository.
        const replayedOpen = {
          ...asnFixed,
          provenance: { ...base.provenance, ingestedAt: '2026-12-28T00:20:00.000Z' },
        };
        expect(await agg.ingestExternalEvents([replayedOpen])).toEqual({ accepted: 0, deduplicated: 1 });
        expect(docs[0]!['ongoing']).toBe(false);
        await repo.upsertEvent(replayedOpen);
        expect(docs[0]!['ongoing']).toBe(false);
        expect(docs[0]!['endTimestamp']).toEqual(new Date('2026-12-28T00:50:00.000Z'));

        // Same-batch [closed, open] reconciles to closed.
        const batchClosed = {
          ...base,
          id: 'cf-batch-order',
          metadata: { ongoing: false, endDate: '2026-12-28T00:50:00.000Z' },
          provenance: { ...base.provenance, ingestedAt: '2026-12-28T01:00:00.000Z' },
        };
        const batchOpen = {
          ...base,
          id: 'cf-batch-order',
          metadata: { ongoing: true, endDate: null },
          provenance: { ...base.provenance, ingestedAt: '2026-12-28T00:30:00.000Z' },
        };
        await agg.ingestExternalEvents([batchClosed, batchOpen]);
        expect(docs.find((d) => d['eventId'] === 'cf-batch-order')!['ongoing']).toBe(false);
      }

      // 4. IODA background backfill is aborted on GlobalEventAggregationService.onModuleDestroy() (Codex P2-12).
      {
        const iodaNow = () => Date.parse('2026-12-28T05:40:00.000Z');
        let backfillSignal: AbortSignal | undefined;
        let backfillStarted!: () => void;
        const backfillStartedPromise = new Promise<void>((resolve) => {
          backfillStarted = resolve;
        });
        const iodaFetch = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
          const u = String(url);
          if (u.includes('ioda.inetintel.cc.gatech.edu')) {
            return jsonResponse({
              type: 'alerts',
              data: [
                {
                  datasource: 'bgp',
                  entity: { code: '64512', name: 'AS64512', type: 'asn' },
                  time: Date.parse('2026-12-28T05:00:00Z') / 1000,
                  level: 'critical',
                  condition: '< 0.25',
                  value: 1,
                  historyValue: 100,
                },
              ],
            });
          }
          backfillSignal = init?.signal ?? undefined;
          backfillStarted();
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('The operation was aborted.', 'AbortError'));
            });
          });
        }) as unknown as typeof fetch;
        const iodaAdapter = new IodaSignalAdapter({
          nowFn: iodaNow,
          backgroundBackfill: true,
          maxAsnLookups: 0,
          http: new NetOpsHttpClient({ nowFn: iodaNow, fetchFn: iodaFetch, rateLimiter: fastLimiter() }),
        });
        const agg = new GlobalEventAggregationService(
          { get: jest.fn() } as unknown as ModuleRef,
          undefined,
          undefined,
          [],
          undefined,
          [
            {
              pluginId: 'veritas.plugin.netops',
              name: 'IODA Outages',
              kind: 'network',
              intervalMinutes: 15,
              available: () => true,
              adapter: iodaAdapter,
            },
          ],
        );
        await iodaAdapter.fetchSignals({
          keywords: [],
          startDate: '2026-12-28T04:00:00Z',
          endDate: '2026-12-28T05:40:00Z',
        });
        await backfillStartedPromise;
        expect(backfillSignal?.aborted).toBe(false);
        agg.onModuleDestroy();
        expect(backfillSignal?.aborted).toBe(true);
      }

      // 5. Cloudflare Radar rejects future endDate beyond 5-minute clock-skew allowance (Codex P2-13).
      {
        const ingestedAt = '2026-12-28T05:40:00.000Z';
        const outages = mapCloudflareOutages(
          [
            {
              id: 'future-end',
              startDate: '2026-12-28T04:00:00Z',
              endDate: '2099-01-01T00:00:00Z',
              locations: ['IR'],
              outage: { outageType: 'REGIONAL' },
            },
            {
              id: 'skew-ok',
              startDate: '2026-12-28T04:00:00Z',
              endDate: '2026-12-28T05:44:00Z',
              locations: ['IR'],
              outage: { outageType: 'REGIONAL' },
            },
          ],
          ingestedAt,
        );
        expect(outages.map((s) => s.id)).toEqual(['cf-outage-skew-ok-IR']);
        const anomalies = mapCloudflareAnomalies(
          [
            {
              uuid: 'anom-future-end',
              type: 'LOCATION',
              status: 'VERIFIED',
              startDate: '2026-12-28T04:00:00Z',
              endDate: '2099-01-01T00:00:00Z',
              locationDetails: { code: 'IR', name: 'Iran' },
            },
            {
              uuid: 'anom-skew-ok',
              type: 'LOCATION',
              status: 'VERIFIED',
              startDate: '2026-12-28T04:00:00Z',
              endDate: '2026-12-28T05:44:00Z',
              locationDetails: { code: 'IR', name: 'Iran' },
            },
          ],
          ingestedAt,
        );
        expect(anomalies.map((s) => s.id)).toEqual(['cf-anomaly-anom-skew-ok']);
      }
    });

    it('handles R50 persistence-first replay, backward timestamps, CAS/mutex races, batch reconciliation, countryCode, watermark refresh, volatile sources, CF fallback ID/pagination, and cache sweeping/bucketing', async () => {
      const makeCasMemoryRepo = (withUpdateMany: boolean) => {
        const docs: Array<Record<string, unknown>> = [];
        let nextId = 1;
        const readDot = (obj: Record<string, unknown>, path: string): unknown => {
          const parts = path.split('.');
          let cur: unknown = obj;
          for (const p of parts) {
            if (!cur || typeof cur !== 'object') return undefined;
            cur = (cur as Record<string, unknown>)[p];
          }
          return cur;
        };
        const matches = (doc: Record<string, unknown>, filter: Record<string, unknown>): boolean => {
          for (const [k, cond] of Object.entries(filter)) {
            const val = k.includes('.') ? readDot(doc, k) : doc[k];
            if (cond === null) {
              if (val !== null && val !== undefined) return false;
              continue;
            }
            if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
              const ops = cond as Record<string, unknown>;
              if ('$ne' in ops) {
                if (val === ops['$ne']) return false;
              }
              if ('$gte' in ops) {
                if (!(val instanceof Date) || val.getTime() < (ops['$gte'] as Date).getTime()) return false;
              }
              if ('$gt' in ops) {
                if (!(val instanceof Date) || val.getTime() <= (ops['$gt'] as Date).getTime()) return false;
              }
              continue;
            }
            if (cond instanceof Date) {
              if (!(val instanceof Date) || val.getTime() !== cond.getTime()) return false;
              continue;
            }
            if (val !== cond) return false;
          }
          return true;
        };
        const dbRepo: Record<string, jest.Mock> = {
          findOne: jest.fn(async (q: Record<string, unknown>) => {
            const hit = docs.find((d) => matches(d, q));
            return hit ? { ...hit } : null;
          }),
          create: jest.fn(async (doc: Record<string, unknown>) => {
            if (docs.some((d) => d['eventId'] === doc['eventId'])) {
              const err = new Error('E11000 duplicate key error') as Error & { code: number };
              err.code = 11000;
              throw err;
            }
            const row = { _id: String(nextId++), ...doc };
            docs.push(row);
            return { ...row };
          }),
          updateById: jest.fn(async (id: string, update: Record<string, unknown>) => {
            const idx = docs.findIndex((d) => d['_id'] === id);
            if (idx === -1) return null;
            docs[idx] = { ...docs[idx], ...update };
            return { ...docs[idx]! };
          }),
          find: jest.fn(async (filter: Record<string, unknown>, opts?: { limit?: number; sort?: Record<string, number> }) => {
            let res = docs.filter((d) => matches(d, filter));
            if (opts?.sort?.['timestamp'] === -1) {
              res = [...res].sort(
                (a, b) => (b['timestamp'] as Date).getTime() - (a['timestamp'] as Date).getTime(),
              );
            }
            if (typeof opts?.limit === 'number') res = res.slice(0, opts.limit);
            return res.map((d) => ({ ...d }));
          }),
        };
        if (withUpdateMany) {
          dbRepo['updateMany'] = jest.fn(async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
            let modified = 0;
            for (let i = 0; i < docs.length; i++) {
              if (!matches(docs[i]!, filter)) continue;
              docs[i] = { ...docs[i], ...update };
              modified += 1;
            }
            return modified;
          });
        }
        const noopRepo = {
          findOne: jest.fn(async () => null),
          create: jest.fn(async (doc: Record<string, unknown>) => doc),
          createMany: jest.fn(async () => []),
          updateById: jest.fn(async () => null),
          find: jest.fn(async () => []),
        };
        const fakeDbService = {
          registerModel: jest.fn(),
          getRepository: jest.fn((name: string) => (name === 'GlobalEvent' ? dbRepo : noopRepo)),
        };
        return { docs, dbRepo, repo: new GlobalEventRepository(fakeDbService as never) };
      };

      const nowMs = Date.now();
      const ttl = new Date(nowMs + 7 * 24 * 60 * 60 * 1000).toISOString();
      const tOpenStart = new Date(nowMs - 3 * 60 * 60 * 1000).toISOString();
      const tBackStart = new Date(nowMs - 4 * 60 * 60 * 1000).toISOString();
      const tClosedEnd = new Date(nowMs - 90 * 60 * 1000).toISOString();
      const tIng1 = new Date(nowMs - 120 * 60 * 1000).toISOString();
      const tIng2 = new Date(nowMs - 60 * 60 * 1000).toISOString();
      const tIngFresh = new Date(nowMs - 5 * 60 * 1000).toISOString();

      // 1. Codex P1-1: Persist-before-emit blocks stale open replay with FRESH ingestedAt after 1h seen expiry.
      {
        const { docs, repo } = makeCasMemoryRepo(true);
        await repo.onModuleInit();
        const foldAppend = jest.fn(async () => 1);
        const agg = new GlobalEventAggregationService(
          { get: jest.fn() } as unknown as ModuleRef,
          repo as never,
          { enabled: true, append: foldAppend },
          [],
          undefined,
          [],
        );
        const emitted: Array<{ id: string; metadata: Record<string, unknown> }> = [];
        const sub = agg.events$.subscribe((ev) => emitted.push(ev));
        const closedEv = {
          id: 'cf-r50-replay',
          source: 'Cloudflare Radar',
          category: 'network' as const,
          severity: 'high' as const,
          title: 'Outage IR',
          description: 'Closed',
          timestamp: tOpenStart,
          location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
          magnitude: 0.8,
          metadata: { ongoing: false, endDate: tClosedEnd },
          expiresAt: ttl,
          provenance: {
            sourceTier: 'tier-1' as const,
            observationType: 'sensor' as const,
            observedAt: tOpenStart,
            ingestedAt: tIng1,
            degradedMode: false,
          },
        };
        expect(await agg.ingestExternalEvents([closedEv])).toEqual({ accepted: 1, deduplicated: 0 });
        expect(emitted).toHaveLength(1);
        expect(foldAppend).toHaveBeenCalledTimes(1);

        // Simulate 2h later: in-memory `seen` expired, stale edge cache replays open with fresh local ingestedAt.
        (agg as unknown as { seen: Map<string, unknown> }).seen.clear();
        const staleOpenFreshIngested = {
          ...closedEv,
          description: 'Stale open replay',
          metadata: { ongoing: true, endDate: null },
          provenance: { ...closedEv.provenance, ingestedAt: tIngFresh },
        };
        expect(await agg.ingestExternalEvents([staleOpenFreshIngested])).toEqual({
          accepted: 0,
          deduplicated: 1,
        });
        expect(emitted).toHaveLength(1);
        expect(foldAppend).toHaveBeenCalledTimes(1);
        expect(docs[0]!['ongoing']).toBe(false);
        expect(docs[0]!['endTimestamp']).toEqual(new Date(tClosedEnd));
        // Next replay is suppressed from cached `seen` state.
        expect(await agg.ingestExternalEvents([staleOpenFreshIngested])).toEqual({
          accepted: 0,
          deduplicated: 1,
        });
        sub.unsubscribe();
        agg.onModuleDestroy();
      }

      // 2. Claude P1-1: Backward origin/start-time corrections accepted (USGS M5.1->M6.8 & Cloudflare closure).
      {
        const { docs, repo } = makeCasMemoryRepo(true);
        await repo.onModuleInit();
        const usgsOrig = new Date(nowMs - 2 * 60 * 60 * 1000);
        const usgsEarlier = new Date(usgsOrig.getTime() - 1500);
        const r1 = await repo.upsertEvent({
          id: 'usgs-r50-1',
          source: 'USGS',
          category: 'environmental',
          severity: 'medium',
          title: 'M 5.1',
          description: 'Preliminary',
          timestamp: usgsOrig.toISOString(),
          location: { lat: 35, lng: 139, label: 'Japan' },
          magnitude: 0.51,
          metadata: { mag: 5.1 },
          expiresAt: ttl,
        });
        expect(r1.accepted).toBe(true);
        const r2 = await repo.upsertEvent({
          id: 'usgs-r50-1',
          source: 'USGS',
          category: 'environmental',
          severity: 'high',
          title: 'M 6.8',
          description: 'Revised',
          timestamp: usgsEarlier.toISOString(),
          location: { lat: 35, lng: 139, label: 'Japan' },
          magnitude: 0.68,
          metadata: { mag: 6.8 },
          expiresAt: ttl,
        });
        expect(r2.accepted).toBe(true);
        const usgsDoc = docs.find((d) => d['eventId'] === 'usgs-r50-1')!;
        expect(usgsDoc['title']).toBe('M 6.8');
        expect(usgsDoc['timestamp']).toEqual(usgsEarlier);

        const agg = new GlobalEventAggregationService(
          { get: jest.fn() } as unknown as ModuleRef,
          repo as never,
          undefined,
          [],
          undefined,
          [],
        );
        const cfOpen = {
          id: 'cf-r50-backstart',
          source: 'Cloudflare Radar',
          category: 'network' as const,
          severity: 'high' as const,
          title: 'Outage IQ',
          description: 'Open',
          timestamp: tOpenStart,
          location: { lat: 33, lng: 44, label: 'Iraq', countryCode: 'IQ' },
          magnitude: 0.8,
          metadata: { ongoing: true, endDate: null },
          expiresAt: ttl,
          provenance: {
            sourceTier: 'tier-1' as const,
            observationType: 'sensor' as const,
            observedAt: tOpenStart,
            ingestedAt: tIng1,
            degradedMode: false,
          },
        };
        const cfClosedBackStart = {
          ...cfOpen,
          description: 'Closed with earlier start',
          timestamp: tBackStart,
          metadata: { ongoing: false, endDate: tClosedEnd },
          provenance: { ...cfOpen.provenance, observedAt: tBackStart, ingestedAt: tIng2 },
        };
        expect(await agg.ingestExternalEvents([cfOpen])).toEqual({ accepted: 1, deduplicated: 0 });
        expect(await agg.ingestExternalEvents([cfClosedBackStart])).toEqual({
          accepted: 1,
          deduplicated: 0,
        });
        const cfDoc = docs.find((d) => d['eventId'] === 'cf-r50-backstart')!;
        expect(cfDoc['ongoing']).toBe(false);
        expect(cfDoc['timestamp']).toEqual(new Date(tBackStart));
        agg.onModuleDestroy();
      }

      // 3. Codex P1-2: Concurrent upsertEvent races (both updateMany CAS + E11000 retry AND updateById-only mutex).
      for (const withCas of [true, false]) {
        const { docs, dbRepo, repo } = makeCasMemoryRepo(withCas);
        await repo.onModuleInit();
        const base = {
          id: `race-${withCas}`,
          source: 'Cloudflare Radar',
          category: 'network' as const,
          severity: 'high' as const,
          title: 'Race outage',
          description: 'Open',
          timestamp: tOpenStart,
          location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
          magnitude: 0.8,
          metadata: { ongoing: true, endDate: null },
          expiresAt: ttl,
          provenance: {
            sourceTier: 'tier-1' as const,
            observationType: 'sensor' as const,
            observedAt: tOpenStart,
            ingestedAt: tIng1,
            degradedMode: false,
          },
        };
        await repo.upsertEvent(base);
        const closed = {
          ...base,
          description: 'Closed',
          metadata: { ongoing: false, endDate: tClosedEnd },
          provenance: { ...base.provenance, ingestedAt: tIng2 },
        };
        const staleOpen = {
          ...base,
          description: 'Stale open',
          metadata: { ongoing: true, endDate: null },
          provenance: { ...base.provenance, ingestedAt: tIngFresh },
        };
        if (withCas) {
          // Simulate external writer closing between findOne and updateMany on the first attempt.
          const origUpdateManyImpl = dbRepo['updateMany']!.getMockImplementation()!;
          let injected = false;
          dbRepo['updateMany']!.mockImplementation(async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
            if (!injected && update['ongoing'] === true) {
              injected = true;
              const target = docs.find((d) => d['eventId'] === base.id)!;
              target['ongoing'] = false;
              target['endTimestamp'] = new Date(tClosedEnd);
              target['description'] = 'Closed externally';
              return 0;
            }
            return origUpdateManyImpl(filter, update);
          });
          // Simulate duplicate-key race on create path.
          const dupErr = new Error('E11000 duplicate key') as Error & { code: number };
          dupErr.code = 11000;
          const dupRepo = makeCasMemoryRepo(true);
          await dupRepo.repo.onModuleInit();
          let firstCreate = true;
          dupRepo.dbRepo['create']!.mockImplementation(async (doc: Record<string, unknown>) => {
            if (firstCreate) {
              firstCreate = false;
              dupRepo.docs.push({
                _id: 'ext-1',
                ...doc,
                ongoing: false,
                endTimestamp: new Date(tClosedEnd),
              });
              throw dupErr;
            }
            dupRepo.docs.push({ _id: 'new-2', ...doc });
            return doc;
          });
          const dupRes = await dupRepo.repo.upsertEvent({ ...base, id: 'dup-race' });
          expect(dupRes.accepted).toBe(false);
          expect(dupRepo.docs[0]!['ongoing']).toBe(false);
        }
        const [resClosed, resOpen] = await Promise.all([
          repo.upsertEvent(closed),
          repo.upsertEvent(staleOpen),
        ]);
        expect(resClosed.accepted).toBe(true);
        expect(resOpen.accepted).toBe(false);
        expect(docs[0]!['ongoing']).toBe(false);
        expect(docs[0]!['endTimestamp']).toEqual(new Date(tClosedEnd));
      }

      // 4. Codex P2-6 & P2-13: pollPluginAdapter reconciles [open, closed] batch AND preserves location.countryCode & region.
      {
        const { docs, repo } = makeCasMemoryRepo(true);
        await repo.onModuleInit();
        const agg = new GlobalEventAggregationService(
          { get: jest.fn() } as unknown as ModuleRef,
          repo as never,
          undefined,
          [],
          undefined,
          [
            {
              pluginId: 'veritas.plugin.test',
              name: 'BatchTest',
              kind: 'network',
              intervalMinutes: 15,
              available: () => true,
              adapter: {
                domain: 'social',
                name: 'BatchTest',
                scope: 'global' as const,
                maxAgeMs: 60_000,
                fetchSignals: async () => [
                  {
                    id: 'b-1',
                    domain: 'social',
                    source: 'BatchTest',
                    title: 'Open outage',
                    description: 'Open',
                    timestamp: tOpenStart,
                    magnitude: 0.8,
                    metadata: {
                      category: 'network',
                      coordinates: { latitude: 32, longitude: 53 },
                      place: 'Iran',
                      countryCode: 'ir',
                      region: 'middle_east',
                      ongoing: true,
                      endDate: null,
                      provenance: {
                        sourceTier: 'tier-1',
                        observationType: 'sensor',
                        observedAt: tOpenStart,
                        ingestedAt: tIng1,
                        degradedMode: false,
                      },
                    },
                  },
                  {
                    id: 'b-1',
                    domain: 'social',
                    source: 'BatchTest',
                    title: 'Closed outage',
                    description: 'Closed',
                    timestamp: tOpenStart,
                    magnitude: 0.8,
                    metadata: {
                      category: 'network',
                      coordinates: { latitude: 32, longitude: 53 },
                      place: 'Iran',
                      countryCode: 'ir',
                      region: 'middle_east',
                      ongoing: false,
                      endDate: tClosedEnd,
                      provenance: {
                        sourceTier: 'tier-1',
                        observationType: 'sensor',
                        observedAt: tOpenStart,
                        ingestedAt: tIng2,
                        degradedMode: false,
                      },
                    },
                  },
                ],
              },
            },
          ],
        );
        const emitted: Array<{ id: string; location: { countryCode?: string; region?: string }; metadata: Record<string, unknown> }> = [];
        const sub = agg.events$.subscribe((ev) => emitted.push(ev));
        const reg = (agg as unknown as { pluginSignalAdapters: unknown[] }).pluginSignalAdapters[0];
        const parsed = (agg as unknown as { parsePluginRegistration: (r: unknown, i: number) => unknown }).parsePluginRegistration(reg, 0);
        await (agg as unknown as { pollPluginAdapter: (p: unknown, i: number) => Promise<void> }).pollPluginAdapter(parsed, 0);
        expect(emitted).toHaveLength(1);
        expect(emitted[0]!.metadata['ongoing']).toBe(false);
        expect(emitted[0]!.location.countryCode).toBe('IR');
        expect(emitted[0]!.location.region).toBe('middle_east');
        expect(docs[0]!['ongoing']).toBe(false);
        sub.unsubscribe();
        agg.onModuleDestroy();
      }

      // 5. Codex P2-9: Duplicate ongoing confirmation advances watermark & silently refreshes ongoingUntil.
      {
        const { docs, repo } = makeCasMemoryRepo(true);
        await repo.onModuleInit();
        const agg = new GlobalEventAggregationService(
          { get: jest.fn() } as unknown as ModuleRef,
          repo as never,
          undefined,
          [],
          undefined,
          [],
        );
        const emitted: unknown[] = [];
        const sub = agg.events$.subscribe((ev) => emitted.push(ev));
        const t10 = new Date(nowMs - 40 * 60 * 1000).toISOString();
        const t1015 = new Date(nowMs - 25 * 60 * 1000).toISOString();
        const t1030 = new Date(nowMs - 10 * 60 * 1000).toISOString();
        const baseOngoing = {
          id: 'ong-wm',
          source: 'Cloudflare Radar',
          category: 'network' as const,
          severity: 'high' as const,
          title: 'Long outage',
          description: 'Active',
          timestamp: tOpenStart,
          location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
          magnitude: 0.8,
          metadata: { ongoing: true, endDate: null },
          expiresAt: ttl,
          provenance: {
            sourceTier: 'tier-1' as const,
            observationType: 'sensor' as const,
            observedAt: tOpenStart,
            ingestedAt: t10,
            degradedMode: false,
          },
        };
        expect(await agg.ingestExternalEvents([baseOngoing])).toEqual({ accepted: 1, deduplicated: 0 });
        const initialUntil = (docs[0]!['ongoingUntil'] as Date).getTime();
        // Confirm same content at 10:30 -> no duplicate SSE emit, DB ongoingUntil refreshed.
        expect(
          await agg.ingestExternalEvents([
            { ...baseOngoing, provenance: { ...baseOngoing.provenance, ingestedAt: t1030 } },
          ]),
        ).toEqual({ accepted: 0, deduplicated: 1 });
        expect(emitted).toHaveLength(1);
        expect((docs[0]!['ongoingUntil'] as Date).getTime()).toBeGreaterThan(initialUntil);
        // Delayed 10:15 revision arriving after 10:30 confirmation is rejected.
        expect(
          await agg.ingestExternalEvents([
            {
              ...baseOngoing,
              description: 'Delayed 10:15 state',
              provenance: { ...baseOngoing.provenance, ingestedAt: t1015 },
            },
          ]),
        ).toEqual({ accepted: 0, deduplicated: 1 });
        expect(emitted).toHaveLength(1);
        expect(docs[0]!['description']).toBe('Active');
        sub.unsubscribe();
        agg.onModuleDestroy();
      }

      // 6. Claude P2-3: CoinGecko 6 polls emit/persist once; undated RSS keeps first-seen timestamp.
      {
        const { repo } = makeCasMemoryRepo(true);
        await repo.onModuleInit();
        const upsertSpy = jest.spyOn(repo, 'upsertEvent');
        const agg = new GlobalEventAggregationService(
          { get: jest.fn() } as unknown as ModuleRef,
          repo as never,
          undefined,
          [{ name: 'TestFeed', url: 'https://example.com/rss', category: 'world', tier: 1, language: 'en', region: 'global' }],
          undefined,
          [],
        );
        const emitted: unknown[] = [];
        const sub = agg.events$.subscribe((ev) => emitted.push(ev));
        for (let i = 0; i < 6; i++) {
          await agg.ingestExternalEvents([
            {
              id: 'coingecko-btc',
              source: 'CoinGecko',
              category: 'economic',
              severity: 'medium',
              title: `BTC up ${(2.1 + i * 0.1).toFixed(1)}% in 24h`,
              description: 'Market tick',
              timestamp: new Date(nowMs - (6 - i) * 60_000).toISOString(),
              location: { lat: 20, lng: 0, label: 'Global', region: 'global' },
              magnitude: 0.5,
              metadata: { symbol: 'btc', price_change_percentage_24h: 2.1 + i * 0.1 },
              expiresAt: ttl,
            },
          ]);
        }
        expect(emitted).toHaveLength(1);
        expect(upsertSpy).toHaveBeenCalledTimes(1);

        // Undated RSS item retains its first-seen timestamp across real pollRss() polls.
        const rssEmitted: Array<{ id: string; timestamp: string }> = [];
        const rssSub = agg.events$.subscribe((ev) => {
          if (ev.id.startsWith('rss-TestFeed-')) rssEmitted.push(ev);
        });
        const feedValidators = (
          agg as unknown as {
            feedValidators: Map<
              string,
              { validators: { etag?: string }; items: Array<{ title?: string; link?: string }> }
            >;
          }
        ).feedValidators;
        feedValidators.set('https://example.com/rss', {
          validators: { etag: '"r50"' },
          items: [{ title: 'Undated Breaking Story', link: 'https://example.com/undated' }],
        });
        const origFetch = globalThis.fetch;
        const RealDate = globalThis.Date;
        let fakeNow = nowMs;
        class FakeRssDate extends RealDate {
          constructor(...args: unknown[]) {
            if (args.length === 0) super(fakeNow);
            else super(...(args as [string | number | Date]));
          }
          static override now(): number {
            return fakeNow;
          }
        }
        globalThis.Date = FakeRssDate as unknown as DateConstructor;
        globalThis.fetch = jest.fn(async () => new Response(null, { status: 304 })) as unknown as typeof fetch;
        try {
          await (agg as unknown as { pollRss: () => Promise<void> }).pollRss();
          expect(rssEmitted).toHaveLength(1);
          const firstTs = rssEmitted[0]!.timestamp;
          expect(firstTs).toBe(new RealDate(nowMs).toISOString());
          expect(upsertSpy).toHaveBeenCalledTimes(2);

          // Advance 10m and clear `seen` to verify pollRss reuses rssUndatedFirstSeen (not `seen`).
          fakeNow = nowMs + 10 * 60_000;
          (agg as unknown as { seen: Map<string, unknown> }).seen.clear();
          await (agg as unknown as { pollRss: () => Promise<void> }).pollRss();
          expect(rssEmitted).toHaveLength(2);
          expect(rssEmitted[1]!.timestamp).toBe(firstTs);
          const rssMap = (agg as unknown as { rssUndatedFirstSeen: Map<string, number> }).rssUndatedFirstSeen;
          expect(rssMap.get('TestFeed:https://example.com/undated')).toBe(nowMs);
        } finally {
          globalThis.Date = RealDate;
          globalThis.fetch = origFetch;
          rssSub.unsubscribe();
        }
        sub.unsubscribe();
        agg.onModuleDestroy();
      }

      // 7. Codex P2-7: ID-less Cloudflare outage open (no ASN) -> closed (AS13335) shares one stable ID.
      {
        const startIso = '2026-12-28T01:00:00.000Z';
        const openSig = mapCloudflareOutages(
          [
            {
              startDate: startIso,
              endDate: null,
              locations: ['IR'],
              outage: { outageType: 'NATIONWIDE' },
            },
          ],
          '2026-12-28T01:10:00.000Z',
        );
        const closedSig = mapCloudflareOutages(
          [
            {
              startDate: startIso,
              endDate: '2026-12-28T02:00:00.000Z',
              locations: ['IR'],
              asns: [13335],
              outage: { outageType: 'NATIONWIDE' },
            },
          ],
          '2026-12-28T02:10:00.000Z',
        );
        expect(openSig[0]!.id).toBe('cf-outage-IR-nationwide-2026-12-28T01:00:00.000Z');
        expect(closedSig[0]!.id).toBe(openSig[0]!.id);
      }

      // 8. Codex P2-12: Cloudflare Radar offset pagination + degraded health on maxPages truncation.
      {
        const requestedUrls: string[] = [];
        const cfNow = () => Date.parse('2026-12-28T05:40:00.000Z');
        const makeOutageRows = (count: number, offset: number) =>
          Array.from({ length: count }, (_, i) => ({
            id: `p-${offset + i}`,
            startDate: '2026-12-28T04:00:00Z',
            endDate: null,
            locations: ['IR'],
            outage: { outageType: 'REGIONAL' },
          }));
        const cfFetch = jest.fn(async (url: string | URL | Request) => {
          const u = new URL(String(url));
          requestedUrls.push(u.toString());
          const offset = Number(u.searchParams.get('offset') ?? '0');
          if (u.pathname.includes('/annotations/outages')) {
            return jsonResponse({
              success: true,
              result: { annotations: makeOutageRows(offset === 0 ? 50 : 5, offset) },
            });
          }
          return jsonResponse({ success: true, result: { trafficAnomalies: [] } });
        }) as unknown as typeof fetch;
        const cfAdapter = new CloudflareRadarSignalAdapter({
          nowFn: cfNow,
          getToken: () => 'cf-r50-token-123456',
          maxPages: 3,
          http: new NetOpsHttpClient({ nowFn: cfNow, fetchFn: cfFetch, rateLimiter: fastLimiter() }),
        });
        const sigs = await cfAdapter.fetchSignals({
          keywords: [],
          startDate: '2026-12-27T05:40:00Z',
          endDate: '2026-12-28T05:40:00Z',
        });
        expect(sigs).toHaveLength(55);
        expect(requestedUrls.some((u) => u.includes('offset=50'))).toBe(true);
        expect(cfAdapter.getHealth().degraded).toBe(false);

        const truncFetch = jest.fn(async (url: string | URL | Request) => {
          const u = new URL(String(url));
          if (u.pathname.includes('/annotations/outages')) {
            return jsonResponse({ success: true, result: { annotations: makeOutageRows(50, Number(u.searchParams.get('offset') ?? '0')) } });
          }
          return jsonResponse({ success: true, result: { trafficAnomalies: [] } });
        }) as unknown as typeof fetch;
        const truncAdapter = new CloudflareRadarSignalAdapter({
          nowFn: cfNow,
          getToken: () => 'cf-r50-token-123456',
          maxPages: 2,
          http: new NetOpsHttpClient({ nowFn: cfNow, fetchFn: truncFetch, rateLimiter: fastLimiter() }),
        });
        await truncAdapter.fetchSignals({
          keywords: [],
          startDate: '2026-12-27T05:40:00Z',
          endDate: '2026-12-28T05:40:00Z',
        });
        expect(truncAdapter.getHealth().degraded).toBe(true);
        expect(truncAdapter.getHealth().lastError).toMatch(/pagination limit/i);
      }

      // 9. Claude P2-4: NetOpsTtlCache sweeps expired entries on set, enforces byte cap, and >=1h moving windows coalesce by minute.
      {
        let cacheClock = 1_000_000;
        const cache = new NetOpsTtlCache(256, () => cacheClock, 1024);
        for (let i = 0; i < 1000; i++) {
          cache.set(`k-${i}`, 'small', 10);
          cacheClock += 20;
        }
        expect(cache.size).toBe(1);
        expect(cache.byteSize).toBeLessThanOrEqual(1024);
        // Oversized single item is rejected without polluting cache.
        cache.set('huge', 'x'.repeat(2000), 60_000);
        expect(cache.get('huge')).toBeUndefined();
        expect(cache.byteSize).toBeLessThanOrEqual(1024);

        let cfCalls = 0;
        const cfSharedHttp = new NetOpsHttpClient({
          nowFn: () => Date.parse('2026-12-28T05:40:00.000Z'),
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request) => {
            cfCalls += 1;
            const u = new URL(String(url));
            return jsonResponse({
              success: true,
              result: u.pathname.includes('/annotations/outages')
                ? { annotations: [] }
                : { trafficAnomalies: [] },
            });
          }) as unknown as typeof fetch,
        });
        const cfBucketAdapter = new CloudflareRadarSignalAdapter({
          nowFn: () => Date.parse('2026-12-28T05:40:00.000Z'),
          getToken: () => 'cf-r50-token-123456',
          http: cfSharedHttp,
        });
        await cfBucketAdapter.fetchSignals({
          keywords: [],
          startDate: '2026-12-27T05:40:05.000Z',
          endDate: '2026-12-28T05:40:05.000Z',
        });
        await cfBucketAdapter.fetchSignals({
          keywords: [],
          startDate: '2026-12-27T05:40:45.000Z',
          endDate: '2026-12-28T05:40:45.000Z',
        });
        // Cloudflare Radar fetches both /annotations/outages and /anomalies/locations per call.
        expect(cfCalls).toBe(4);
        // Identical window hits cache.
        await cfBucketAdapter.fetchSignals({
          keywords: [],
          startDate: '2026-12-27T05:40:45.000Z',
          endDate: '2026-12-28T05:40:45.000Z',
        });
        expect(cfCalls).toBe(4);
        // Distinct pageLimit uses a distinct cache key.
        const cfLimitAdapter = new CloudflareRadarSignalAdapter({
          nowFn: () => Date.parse('2026-12-28T05:40:00.000Z'),
          getToken: () => 'cf-r50-token-123456',
          pageLimit: 25,
          http: cfSharedHttp,
        });
        await cfLimitAdapter.fetchSignals({
          keywords: [],
          startDate: '2026-12-27T05:40:45.000Z',
          endDate: '2026-12-28T05:40:45.000Z',
        });
        expect(cfCalls).toBe(6);

        let iodaCalls = 0;
        const iodaSharedHttp = new NetOpsHttpClient({
          nowFn: () => Date.parse('2026-12-28T05:40:00.000Z'),
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async () => {
            iodaCalls += 1;
            return jsonResponse({ type: 'alerts', data: [] });
          }) as unknown as typeof fetch,
        });
        const iodaBucketAdapter = new IodaSignalAdapter({
          nowFn: () => Date.parse('2026-12-28T05:40:00.000Z'),
          http: iodaSharedHttp,
        });
        await iodaBucketAdapter.fetchSignals({
          keywords: [],
          startDate: '2026-12-27T05:40:05.000Z',
          endDate: '2026-12-28T05:40:05.000Z',
        });
        await iodaBucketAdapter.fetchSignals({
          keywords: [],
          startDate: '2026-12-27T05:40:45.000Z',
          endDate: '2026-12-28T05:40:45.000Z',
        });
        // IODA queries both country and asn entity types per fetchSignals call.
        expect(iodaCalls).toBe(4);
        // Identical window hits cache.
        await iodaBucketAdapter.fetchSignals({
          keywords: [],
          startDate: '2026-12-27T05:40:45.000Z',
          endDate: '2026-12-28T05:40:45.000Z',
        });
        expect(iodaCalls).toBe(4);
      }
    });

    it('handles R51 closure permanence, concurrent ingest, 6h ongoing heartbeat, restart content-dedup bypass, Fold revisions, exact-window caching, ID-less CF outages, and SSRF DNS checks', async () => {
      const baseNow = Date.parse('2026-12-28T05:40:00.000Z');
      const ttl = new Date(baseNow + 7 * 24 * 60 * 60 * 1000).toISOString();
      const tStart = new Date(baseNow - 2 * 60 * 60 * 1000).toISOString();
      const tEnd = new Date(baseNow - 60 * 60 * 1000).toISOString();

      const makeNetEvent = (overrides: Record<string, unknown> = {}) => {
        const meta = (overrides['metadata'] ?? {}) as Record<string, unknown>;
        const prov = (overrides['provenance'] ?? {}) as Record<string, unknown>;
        return {
          id: 'cf-r51-test',
          source: 'Cloudflare Radar',
          category: 'network' as const,
          severity: 'high' as const,
          title: 'Outage IR',
          description: 'Network outage in Iran',
          timestamp: tStart,
          location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
          magnitude: 0.8,
          ...overrides,
          expiresAt: typeof overrides['expiresAt'] === 'string' ? overrides['expiresAt'] : ttl,
          metadata: meta,
          provenance: {
            sourceTier: 'tier-1' as const,
            observationType: 'sensor' as const,
            observedAt: tStart,
            ingestedAt: new Date(baseNow).toISOString(),
            degradedMode: false,
            ...prov,
          },
        };
      };

      // 1. Codex P1-1: 3-step closed -> omitted -> ongoing refuses to reopen terminal closure.
      {
        const closed = makeNetEvent({
          metadata: { ongoing: false, endDate: tEnd },
          provenance: { ingestedAt: new Date(baseNow).toISOString() },
        });
        const omitted = makeNetEvent({
          metadata: {},
          provenance: { ingestedAt: new Date(baseNow + 60_000).toISOString() },
        });
        const ongoing = makeNetEvent({
          metadata: { ongoing: true },
          provenance: { ingestedAt: new Date(baseNow + 120_000).toISOString() },
        });
        expect(shouldAcceptEventRevision(closed, omitted, true)).toBe(false);
        expect(shouldAcceptEventRevision(closed, ongoing, true)).toBe(false);
      }

      // 2. Codex P1-2: Concurrent ingestExternalEvents on same ID emits only 1 SSE event.
      {
        const stored = new Map<string, ReturnType<typeof makeNetEvent>>();
        const asyncRepo = {
          getEventById: jest.fn(async (id: string) => stored.get(id) ?? null),
          upsertEvent: jest.fn(async (ev: ReturnType<typeof makeNetEvent>) => {
            await new Promise((r) => setTimeout(r, 15));
            if (stored.has(ev.id)) return { accepted: false, current: stored.get(ev.id) };
            stored.set(ev.id, ev);
            return { accepted: true };
          }),
        };
        const agg = new GlobalEventAggregationService(
          { get: jest.fn() } as unknown as ModuleRef,
          asyncRepo as never,
          undefined,
          [],
          undefined,
          [],
        );
        const emitted: unknown[] = [];
        const sub = agg.events$.subscribe((ev) => emitted.push(ev));
        const ev = makeNetEvent({ id: 'cf-r51-concurrent', metadata: { ongoing: true } });
        await Promise.all([agg.ingestExternalEvents([ev]), agg.ingestExternalEvents([ev])]);
        sub.unsubscribe();
        expect(emitted).toHaveLength(1);
        expect(asyncRepo.upsertEvent).toHaveBeenCalledTimes(1);
        await agg.onModuleDestroy();
      }

      // 3. Codex P1-3 & Claude P2-5: 25 hourly confirmations emit initial + 6h SSE heartbeats.
      {
        const stored = new Map<string, ReturnType<typeof makeNetEvent>>();
        const repo = {
          getEventById: jest.fn(async (id: string) => stored.get(id) ?? null),
          upsertEvent: jest.fn(async (ev: ReturnType<typeof makeNetEvent>) => {
            stored.set(ev.id, ev);
            return { accepted: true };
          }),
        };
        const agg = new GlobalEventAggregationService(
          { get: jest.fn() } as unknown as ModuleRef,
          repo as never,
          undefined,
          [],
          undefined,
          [],
        );
        const emitted: number[] = [];
        const sub = agg.events$.subscribe((ev) => {
          emitted.push(Date.parse(ev.provenance?.ingestedAt ?? ''));
        });
        for (let h = 0; h < 25; h += 1) {
          const tsMs = baseNow + h * 60 * 60 * 1000;
          await agg.ingestExternalEvents([
            makeNetEvent({
              id: 'cf-r51-heartbeat',
              expiresAt: new Date(tsMs + 7 * 24 * 60 * 60 * 1000).toISOString(),
              metadata: { ongoing: true },
              provenance: {
                ingestedAt: new Date(tsMs).toISOString(),
              },
            }),
          ]);
        }
        sub.unsubscribe();
        // Expect emissions at h = 0, 6, 12, 18, 24.
        expect(emitted).toHaveLength(5);
        await agg.onModuleDestroy();
      }

      // 4. Claude P2-6 & Codex P2-11: Post-restart closure bypasses cross-source content dedup and writes :rev:<hash> to real FoldJournalRepository.
      {
        const storedEvents = new Map<string, ReturnType<typeof makeNetEvent>>();
        const foldRows: Array<Record<string, unknown>> = [];
        const foldCursors: Array<Record<string, unknown>> = [];
        const matchSimple = (r: Record<string, unknown>, filter: Record<string, unknown>) =>
          Object.entries(filter).every(([k, cond]) => {
            const v = r[k];
            if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
              const c = cond as Record<string, unknown>;
              if ('$in' in c && Array.isArray(c['$in'])) {
                return c['$in'].some((item) => (item === null ? v === null || v === undefined : v === item));
              }
              if ('$ne' in c) return v !== c['$ne'];
              return false;
            }
            return cond === null ? v === null || v === undefined : v === cond;
          });
        const makeSimpleCol = (rows: Array<Record<string, unknown>>) => ({
          findOne: jest.fn(async (filter: Record<string, unknown>) => {
            const hit = rows.find((r) => matchSimple(r, filter));
            return hit ? { ...hit } : null;
          }),
          find: jest.fn(async (filter: Record<string, unknown>, opts?: { limit?: number; sort?: Record<string, number> }) => {
            let res = rows.filter((r) => matchSimple(r, filter));
            if (opts?.sort?.['t'] !== undefined) {
              res = [...res].sort((a, b) => (Number(a['t']) - Number(b['t'])) * (opts.sort!['t']!));
            }
            if (typeof opts?.limit === 'number') res = res.slice(0, opts.limit);
            return res.map((r) => ({ ...r }));
          }),
          create: jest.fn(async (doc: Record<string, unknown>) => {
            const row = { ...doc };
            rows.push(row);
            return { ...row };
          }),
          updateMany: jest.fn(async (filter: Record<string, unknown>, doc: Record<string, unknown>) => {
            let modified = 0;
            for (let i = 0; i < rows.length; i += 1) {
              if (!matchSimple(rows[i]!, filter)) continue;
              rows[i] = { ...rows[i], ...doc };
              modified += 1;
            }
            return modified;
          }),
          deleteMany: jest.fn(async (filter: Record<string, unknown>) => {
            let deleted = 0;
            for (let i = rows.length - 1; i >= 0; i -= 1) {
              if (!matchSimple(rows[i]!, filter)) continue;
              rows.splice(i, 1);
              deleted += 1;
            }
            return deleted;
          }),
        });
        const foldColR51 = makeSimpleCol(foldRows);
        const foldCursorColR51 = makeSimpleCol(foldCursors);
        const foldDbService = {
          registerModel: jest.fn(),
          getRepository: jest.fn((name: string) =>
            name === 'FoldJournalCursor' ? foldCursorColR51 : foldColR51,
          ),
        };
        const foldRepo = new FoldJournalRepository(foldDbService as never);
        await foldRepo.onModuleInit();

        const eventRepo = {
          getEventById: jest.fn(async (id: string) => storedEvents.get(id) ?? null),
          upsertEvent: jest.fn(async (ev: ReturnType<typeof makeNetEvent>) => {
            storedEvents.set(ev.id, ev);
            return { accepted: true };
          }),
        };
        const agg1 = new GlobalEventAggregationService(
          { get: jest.fn() } as unknown as ModuleRef,
          eventRepo as never,
          foldRepo,
          [],
          undefined,
          [],
        );
        const openEv = makeNetEvent({
          id: 'cf-r51-fold-1',
          title: 'Major outage in Iran telecom',
          metadata: { ongoing: true },
        });
        expect((await agg1.ingestExternalEvents([openEv])).accepted).toBe(1);
        await agg1.onModuleDestroy();

        // Simulate restart with fresh GlobalEventAggregationService (empty `seen` and `contentDedup`).
        const agg2 = new GlobalEventAggregationService(
          { get: jest.fn() } as unknown as ModuleRef,
          eventRepo as never,
          foldRepo,
          [],
          undefined,
          [],
        );
        // Polling unchanged open event 2h later (< 6h heartbeat interval) after restart must deduplicate
        // with 0 SSE emissions and 0 extra Fold rows.
        const agg2Emitted: unknown[] = [];
        const agg2Sub = agg2.events$.subscribe((ev) => agg2Emitted.push(ev));
        const foldCountBefore = (await foldRepo.read({ limit: 20 })).length;
        const unchangedRefresh = makeNetEvent({
          id: 'cf-r51-fold-1',
          title: 'Major outage in Iran telecom',
          metadata: { ongoing: true },
          provenance: { ingestedAt: new Date(baseNow + 2 * 60 * 60 * 1000).toISOString() },
        });
        expect(await agg2.ingestExternalEvents([unchangedRefresh])).toEqual({
          accepted: 0,
          deduplicated: 1,
        });
        expect(agg2Emitted).toHaveLength(0);
        expect((await foldRepo.read({ limit: 20 })).length).toBe(foldCountBefore);
        agg2Sub.unsubscribe();
        await agg2.onModuleDestroy();

        // Simulate a fresh restart before closure arrives so Branch B (`seen` empty) is genuinely hit.
        const agg3 = new GlobalEventAggregationService(
          { get: jest.fn() } as unknown as ModuleRef,
          eventRepo as never,
          foldRepo,
          [],
          undefined,
          [],
        );
        const agg3Emitted: unknown[] = [];
        const agg3Sub = agg3.events$.subscribe((ev) => agg3Emitted.push(ev));
        // Different-ID event with identical title/location/category seeds `contentDedup` first.
        const crossSource = makeNetEvent({
          id: 'ioda-r51-same-title',
          source: 'IODA',
          title: 'Major outage in Iran telecom',
          metadata: { ongoing: true },
          provenance: { ingestedAt: new Date(baseNow + 2 * 60 * 60 * 1000 + 30_000).toISOString() },
        });
        expect((await agg3.ingestExternalEvents([crossSource])).accepted).toBe(1);

        // Now closure arrives for cf-r51-fold-1 after restart: must NOT be dropped by content dedup.
        const closedEv = makeNetEvent({
          id: 'cf-r51-fold-1',
          title: 'Major outage in Iran telecom',
          metadata: { ongoing: false, endDate: tEnd },
          provenance: { ingestedAt: new Date(baseNow + 2 * 60 * 60 * 1000 + 60_000).toISOString() },
        });
        expect((await agg3.ingestExternalEvents([closedEv])).accepted).toBe(1);
        expect(agg3Emitted).toHaveLength(2);
        agg3Sub.unsubscribe();
        expect(storedEvents.get('cf-r51-fold-1')?.metadata['ongoing']).toBe(false);

        const entries = await foldRepo.read({ limit: 20 });
        const baseEntry = entries.find((e) => e.eventId === 'urn:veritas:event:cf-r51-fold-1');
        const revEntry = entries.find((e) =>
          e.eventId.startsWith('urn:veritas:event-rev:cf-r51-fold-1:rev:'),
        );
        expect(baseEntry).toBeDefined();
        expect(revEntry).toBeDefined();
        expect(revEntry!.t).toBeGreaterThanOrEqual(baseEntry!.t);
        const revChanges = (revEntry!.event as { changes?: Array<{ component: string; value: unknown }> })
          .changes ?? [];
        expect(revChanges.some((c) => c.component === 'x.veritas.ongoing' && c.value === false)).toBe(
          true,
        );
        expect(revChanges.some((c) => c.component === 'x.veritas.end-date' && c.value === tEnd)).toBe(
          true,
        );
        await agg3.onModuleDestroy();
      }

      // 5. Codex P2-8: Widened CF and IODA windows re-fetch and catch event at 02:00:15Z.
      {
        const obsIso = '2026-12-28T02:00:15.000Z';
        const cfFetch = jest.fn(async (url: string | URL | Request) => {
          const u = new URL(String(url));
          const until = Date.parse(u.searchParams.get('dateEnd') ?? '');
          const hit = until >= Date.parse(obsIso);
          return jsonResponse({
            success: true,
            result: u.pathname.includes('/annotations/outages')
              ? {
                  annotations: hit
                    ? [
                        {
                          id: 'cf-widen-1',
                          startDate: obsIso,
                          endDate: '2026-12-28T02:05:00.000Z',
                          locations: ['IR'],
                          asns: [13335],
                          eventType: 'OUTAGE',
                        },
                      ]
                    : [],
                }
              : { trafficAnomalies: [] },
          });
        });
        const cfAdapter = new CloudflareRadarSignalAdapter({
          nowFn: () => Date.parse('2026-12-28T02:10:00.000Z'),
          getToken: () => 'cf-r51-token-123456',
          http: new NetOpsHttpClient({
            nowFn: () => Date.parse('2026-12-28T02:10:00.000Z'),
            rateLimiter: fastLimiter(),
            fetchFn: cfFetch as unknown as typeof fetch,
          }),
        });
        const cfNarrow = await cfAdapter.fetchSignals({
          keywords: [],
          startDate: '2026-12-28T01:00:00.000Z',
          endDate: '2026-12-28T02:00:00.000Z',
        });
        const cfWide = await cfAdapter.fetchSignals({
          keywords: [],
          startDate: '2026-12-28T01:00:00.000Z',
          endDate: '2026-12-28T02:00:30.000Z',
        });
        expect(cfNarrow).toHaveLength(0);
        expect(cfWide.some((s) => s.id.includes('cf-widen-1'))).toBe(true);

        const obsSec = Math.floor(Date.parse(obsIso) / 1000);
        const iodaFetch = jest.fn(async (url: string | URL | Request) => {
          const u = new URL(String(url));
          const until = Number(u.searchParams.get('until') ?? '0');
          return jsonResponse({
            type: 'alerts',
            data:
              until >= obsSec
                ? [
                    {
                      datasource: 'bgp',
                      entity: { code: 'IR', name: 'Iran', type: 'country' },
                      time: obsSec,
                      level: 'critical',
                      condition: 'active',
                    },
                  ]
                : [],
          });
        });
        const iodaAdapter = new IodaSignalAdapter({
          nowFn: () => Date.parse('2026-12-28T02:10:00.000Z'),
          http: new NetOpsHttpClient({
            nowFn: () => Date.parse('2026-12-28T02:10:00.000Z'),
            rateLimiter: fastLimiter(),
            fetchFn: iodaFetch as unknown as typeof fetch,
          }),
        });
        const iodaNarrow = await iodaAdapter.fetchSignals({
          keywords: [],
          startDate: '2026-12-28T01:00:00.000Z',
          endDate: '2026-12-28T02:00:00.000Z',
        });
        const iodaWide = await iodaAdapter.fetchSignals({
          keywords: [],
          startDate: '2026-12-28T01:00:00.000Z',
          endDate: '2026-12-28T02:00:30.000Z',
        });
        expect(iodaNarrow).toHaveLength(0);
        expect(iodaWide).toHaveLength(1);
      }

      // 6. Codex P2-9: ID-less CF REGIONAL outages stay distinct per ASN; NATIONWIDE stays ASN-less.
      {
        const obs = '2026-12-28T03:00:00.000Z';
        const regional = mapCloudflareOutages(
          [
            {
              startDate: obs,
              locations: ['IR'],
              asns: [13335],
              outage: { outageType: 'REGIONAL' },
            },
            {
              startDate: obs,
              locations: ['IR'],
              asns: [15169],
              outage: { outageType: 'REGIONAL' },
            },
          ],
          obs,
        );
        expect(regional).toHaveLength(2);
        expect(new Set(regional.map((s) => s.id)).size).toBe(2);
        expect(regional.some((s) => s.id.includes('as13335'))).toBe(true);
        expect(regional.some((s) => s.id.includes('as15169'))).toBe(true);

        const nwBare = mapCloudflareOutages(
          [{ startDate: obs, locations: ['IR'], outage: { outageType: 'NATIONWIDE' } }],
          obs,
        );
        const nwEnriched = mapCloudflareOutages(
          [
            {
              startDate: obs,
              locations: ['IR'],
              asns: [13335],
              outage: { outageType: 'NATIONWIDE' },
            },
          ],
          obs,
        );
        expect(nwBare[0]!.id).toBe(`cf-outage-IR-nationwide-${obs}`);
        expect(nwEnriched[0]!.id).toBe(nwBare[0]!.id);
      }

      // 7. Claude P2-7: DNS-rebinding SSRF check blocks private IPs on initial request and redirect hops.
      {
        const fetchInitial = jest.fn(async () => jsonResponse({ ok: true }));
        const clientInitial = new NetOpsHttpClient({
          rateLimiter: fastLimiter(),
          fetchFn: fetchInitial as unknown as typeof fetch,
          lookupFn: async () => [{ address: '127.0.0.1' }],
        });
        await expect(
          clientInitial.getJson({
            platform: 'ioda',
            url: 'https://api.ioda.inetintel.cc.gatech.edu/v2/alerts',
          }),
        ).rejects.toThrow();
        expect(fetchInitial).not.toHaveBeenCalled();

        const fetchRedirect = jest.fn(async () =>
          new Response(null, {
            status: 302,
            headers: { location: 'https://api.ioda.inetintel.cc.gatech.edu/v2/internal' },
          }),
        );
        let lookupCount = 0;
        const clientRedirect = new NetOpsHttpClient({
          rateLimiter: fastLimiter(),
          fetchFn: fetchRedirect as unknown as typeof fetch,
          lookupFn: async () => {
            lookupCount += 1;
            return lookupCount === 1
              ? [{ address: '128.61.10.20' }]
              : [{ address: '169.254.169.254' }];
          },
        });
        await expect(
          clientRedirect.getJson({
            platform: 'ioda',
            url: 'https://api.ioda.inetintel.cc.gatech.edu/v2/alerts',
          }),
        ).rejects.toThrow();
        expect(fetchRedirect).toHaveBeenCalledTimes(1);
      }
    });

    it('handles R52 closure tombstones, persistence-failure gating, Fold sequence & monotonic cursors, derived-field fingerprints, durable watermarks, max-age cache, and abortable pinned DNS', async () => {
      const makeFullMemoryDb = () => {
        const docs: Array<Record<string, unknown>> = [];
        const closures: Array<Record<string, unknown>> = [];
        const foldRows: Array<Record<string, unknown>> = [];
        const foldCursors: Array<Record<string, unknown>> = [];
        let nextId = 1;
        const matchFilter = (row: Record<string, unknown>, filter: Record<string, unknown>): boolean => {
          for (const [k, cond] of Object.entries(filter)) {
            if (k === '$or' && Array.isArray(cond)) {
              if (!cond.some((sub) => matchFilter(row, sub as Record<string, unknown>))) return false;
              continue;
            }
            const val = k.includes('.')
              ? k.split('.').reduce<unknown>((acc, p) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[p] : undefined), row)
              : row[k];
            if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
              const c = cond as Record<string, unknown>;
              if ('$in' in c && Array.isArray(c['$in'])) {
                const ok = c['$in'].some((item) =>
                  item === null ? val === null || val === undefined : val === item,
                );
                if (!ok) return false;
              }
              if ('$nin' in c && Array.isArray(c['$nin'])) {
                const bad = c['$nin'].some((item) =>
                  item === null ? val === null || val === undefined : val === item,
                );
                if (bad) return false;
              }
              if ('$ne' in c && val === c['$ne']) return false;
              if ('$gt' in c) {
                const cmp = c['$gt'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a > b : String(a ?? '') > String(b ?? ''))) return false;
              }
              if ('$gte' in c) {
                const cmp = c['$gte'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a >= b : String(a ?? '') >= String(b ?? ''))) return false;
              }
              if ('$lt' in c) {
                const cmp = c['$lt'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a < b : String(a ?? '') < String(b ?? ''))) return false;
              }
              if ('$lte' in c) {
                const cmp = c['$lte'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a <= b : String(a ?? '') <= String(b ?? ''))) return false;
              }
              continue;
            }
            if (cond === null) {
              if (val !== null && val !== undefined) return false;
            } else if (cond instanceof Date) {
              if (!(val instanceof Date) || val.getTime() !== cond.getTime()) return false;
            } else if (val !== cond) {
              return false;
            }
          }
          return true;
        };
        const makeCol = (rows: Array<Record<string, unknown>>, uniqueField?: string) => ({
          findOne: jest.fn(async (filter: Record<string, unknown>) => {
            const hit = rows.find((r) => matchFilter(r, filter));
            return hit ? { ...hit } : null;
          }),
          create: jest.fn(async (doc: Record<string, unknown>) => {
            if (uniqueField && doc[uniqueField] !== undefined && rows.some((r) => r[uniqueField] === doc[uniqueField])) {
              throw Object.assign(new Error(`E11000 duplicate key on ${uniqueField}`), { code: 11000 });
            }
            const created = { _id: `r52-${nextId++}`, ...doc };
            rows.push(created);
            return { ...created };
          }),
          createMany: jest.fn(async (items: Array<Record<string, unknown>>) => items),
          updateById: jest.fn(async (id: string, doc: Record<string, unknown>) => {
            const idx = rows.findIndex((r) => r['_id'] === id);
            if (idx === -1) return null;
            rows[idx] = { ...rows[idx], ...doc };
            return { ...rows[idx]! };
          }),
          updateMany: jest.fn(async (filter: Record<string, unknown>, doc: Record<string, unknown>) => {
            let modified = 0;
            for (let i = 0; i < rows.length; i += 1) {
              if (!matchFilter(rows[i]!, filter)) continue;
              rows[i] = { ...rows[i], ...doc };
              modified += 1;
            }
            return modified;
          }),
          deleteMany: jest.fn(async (filter: Record<string, unknown>) => {
            let deleted = 0;
            for (let i = rows.length - 1; i >= 0; i -= 1) {
              if (!matchFilter(rows[i]!, filter)) continue;
              rows.splice(i, 1);
              deleted += 1;
            }
            return deleted;
          }),
          find: jest.fn(async (filter: Record<string, unknown>, opts?: { limit?: number; sort?: Record<string, number> }) => {
            let res = rows.filter((r) => matchFilter(r, filter));
            if (opts?.sort) {
              const keys = Object.entries(opts.sort);
              res = [...res].sort((a, b) => {
                for (const [k, dir] of keys) {
                  const av = a[k] instanceof Date ? (a[k] as Date).getTime() : a[k];
                  const bv = b[k] instanceof Date ? (b[k] as Date).getTime() : b[k];
                  if (av === bv) continue;
                  const lt = typeof av === 'number' && typeof bv === 'number' ? av < bv : String(av ?? '') < String(bv ?? '');
                  return (lt ? -1 : 1) * dir;
                }
                return 0;
              });
            }
            if (typeof opts?.limit === 'number') res = res.slice(0, opts.limit);
            return res.map((r) => ({ ...r }));
          }),
        });
        const outboxRows: Array<Record<string, unknown>> = [];
        const eventCol = makeCol(docs);
        const closureCol = makeCol(closures);
        const outboxCol = makeCol(outboxRows, 'outboxKey');
        const foldCol = makeCol(foldRows);
        const foldCursorCol = makeCol(foldCursors);
        const noopCol = makeCol([]);
        const dbService = {
          registerModel: jest.fn(),
          getRepository: jest.fn((name: string) => {
            if (name === 'GlobalEvent') return eventCol;
            if (name === 'GlobalEventClosure') return closureCol;
            if (name === 'GlobalEventFoldOutbox') return outboxCol;
            if (name === 'FoldJournal') return foldCol;
            if (name === 'FoldJournalCursor') return foldCursorCol;
            return noopCol;
          }),
        };
        return { docs, closures, outboxRows, foldRows, foldCursors, eventCol, closureCol, outboxCol, foldCol, foldCursorCol, dbService };
      };

      const baseMs = Date.now();
      const ttlIso = new Date(baseMs + 7 * 24 * 60 * 60 * 1000).toISOString();
      const tStartIso = new Date(baseMs - 2 * 60 * 60 * 1000).toISOString();
      const tEndIso = new Date(baseMs - 60 * 60 * 1000).toISOString();
      const mkEvent = (id: string, ingMs: number, overrides: Record<string, unknown> = {}) => ({
        id,
        source: 'Cloudflare Radar',
        category: 'network' as const,
        severity: 'high' as const,
        title: 'Outage IR',
        description: 'Network outage in Iran',
        timestamp: tStartIso,
        location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
        magnitude: 0.8,
        expiresAt: ttlIso,
        metadata: { ongoing: true },
        provenance: {
          sourceTier: 'tier-1' as const,
          observationType: 'sensor' as const,
          observedAt: tStartIso,
          ingestedAt: new Date(ingMs).toISOString(),
          degradedMode: false,
        },
        ...overrides,
      });

      // 1. Codex P1-1: Terminal closure survives 7-day MongoDB TTL expiry via no-TTL closure tombstone.
      {
        const { docs, closures, dbService } = makeFullMemoryDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const agg1 = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, undefined, [], undefined, []);
        const closed = mkEvent('cf-r52-tomb', baseMs, { metadata: { ongoing: false, endDate: tEndIso } });
        expect((await agg1.ingestExternalEvents([closed])).accepted).toBe(1);
        expect(closures).toHaveLength(1);
        await agg1.onModuleDestroy();

        // Simulate MongoDB TTL deleting live document 7 days later.
        docs.length = 0;
        const agg2 = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, undefined, [], undefined, []);
        const emitted: unknown[] = [];
        const sub = agg2.events$.subscribe((e) => emitted.push(e));
        const reopen = mkEvent('cf-r52-tomb', baseMs + 8 * 24 * 60 * 60 * 1000, {
          expiresAt: new Date(baseMs + 15 * 24 * 60 * 60 * 1000).toISOString(),
          metadata: { ongoing: true },
        });
        expect(await agg2.ingestExternalEvents([reopen])).toEqual({ accepted: 0, deduplicated: 1 });
        expect(docs).toHaveLength(0);
        expect(emitted).toHaveLength(0);
        sub.unsubscribe();
        await agg2.onModuleDestroy();
      }

      // 2. Codex P1-2: Persistence outage defers lifecycle publication (0 SSE leak) and reconciles on recovery.
      {
        const { dbService } = makeFullMemoryDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const closed = mkEvent('cf-r52-failgate', baseMs, { metadata: { ongoing: false, endDate: tEndIso } });
        await repo.upsertEvent(closed);

        const origGet = repo.getEventById.bind(repo);
        const origUpsert = repo.upsertEvent.bind(repo);
        jest.spyOn(repo, 'getEventById').mockRejectedValueOnce(new Error('db down read'));
        jest.spyOn(repo, 'upsertEvent').mockRejectedValueOnce(new Error('db down write'));

        const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, undefined, [], undefined, []);
        const emitted: Array<{ metadata: Record<string, unknown> }> = [];
        const sub = agg.events$.subscribe((e) => emitted.push(e));
        const reopen = mkEvent('cf-r52-failgate', baseMs + 60_000, { metadata: { ongoing: true } });
        expect(await agg.ingestExternalEvents([reopen])).toEqual({
          accepted: 0,
          deduplicated: 0,
          failedEventIds: ['cf-r52-failgate'],
        });
        expect(emitted).toHaveLength(0);

        // Restore repository: replay is now authoritatively rejected with 0 reopening emitted.
        jest.spyOn(repo, 'getEventById').mockImplementation(origGet);
        jest.spyOn(repo, 'upsertEvent').mockImplementation(origUpsert);
        expect(await agg.ingestExternalEvents([reopen])).toEqual({ accepted: 0, deduplicated: 1 });
        expect(emitted).toHaveLength(0);
        sub.unsubscribe();
        await agg.onModuleDestroy();
      }

      // 3. Codex P1-3 & Claude P2-2: Red -> Yellow -> Blue -> Yellow stores all 4 Fold rows; retry is idempotent.
      {
        const { dbService } = makeFullMemoryDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
        const emitted: string[] = [];
        const sub = agg.events$.subscribe((e) => emitted.push(e.title));
        const titles = ['Red', 'Yellow', 'Blue', 'Yellow'];
        for (let i = 0; i < titles.length; i += 1) {
          expect(
            (await agg.ingestExternalEvents([mkEvent('cf-r52-seq', baseMs + i * 60_000, { title: titles[i] })])).accepted,
          ).toBe(1);
        }
        // Retry the final Yellow revision -> idempotent (still 4 rows).
        expect(
          await agg.ingestExternalEvents([mkEvent('cf-r52-seq', baseMs + 3 * 60_000, { title: 'Yellow' })]),
        ).toEqual({ accepted: 0, deduplicated: 1 });
        sub.unsubscribe();
        expect(emitted).toEqual(['Red', 'Yellow', 'Blue', 'Yellow']);
        const rows = await foldRepo.read({ limit: 20 });
        expect(rows.map((r) => (r.event as { title: string }).title)).toEqual(['Red', 'Yellow', 'Blue', 'Yellow']);
        await agg.onModuleDestroy();
      }

      // 4. Codex P1-4: Delayed closure with earlier ingestedAt stays visible to a forward Fold cursor.
      {
        const { dbService } = makeFullMemoryDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
        const nowSpyCursor = jest.spyOn(Date, 'now').mockReturnValue(baseMs + 20 * 60_000);
        try {
          await agg.ingestExternalEvents([mkEvent('cf-r52-cursor', baseMs, { title: 'First', metadata: { ongoing: true } })]);
          await agg.ingestExternalEvents([mkEvent('cf-r52-cursor', baseMs + 15 * 60_000, { title: 'Update', metadata: { ongoing: true } })]);
          const cursorAtMin15 = await foldRepo.latestCursor();
          expect(cursorAtMin15).not.toBeNull();
          // Delayed closure with ingestedAt = min 10 (earlier than min 15).
          await agg.ingestExternalEvents([
            mkEvent('cf-r52-cursor', baseMs + 10 * 60_000, {
              title: 'Ended',
              metadata: { ongoing: false, endDate: tEndIso },
            }),
          ]);
          const afterCursor = await foldRepo.read({ after: cursorAtMin15!, limit: 10 });
          expect(afterCursor).toHaveLength(1);
          expect((afterCursor[0]!.event as { title: string }).title).toBe('Ended');
          expect((afterCursor[0]!.event as { at: { worldDate: string } }).at.worldDate).toBe(tStartIso.slice(0, 16));
          await agg.onModuleDestroy();
        } finally {
          nowSpyCursor.mockRestore();
        }
      }

      // 5. Codex P2-6 & Claude P2-1: Real GlobalEventRepository (adding ongoingUntil) does NOT trigger spurious restart revision.
      {
        const { dbService } = makeFullMemoryDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const agg1 = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
        expect((await agg1.ingestExternalEvents([mkEvent('cf-r52-ongoing', baseMs, { metadata: { ongoing: true } })])).accepted).toBe(1);
        await agg1.onModuleDestroy();

        const foldBefore = (await foldRepo.read({ limit: 20 })).length;
        const agg2 = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
        const emitted: unknown[] = [];
        const sub = agg2.events$.subscribe((e) => emitted.push(e));
        expect(await agg2.ingestExternalEvents([mkEvent('cf-r52-ongoing', baseMs + 2 * 60 * 60 * 1000, { metadata: { ongoing: true } })])).toEqual({
          accepted: 0,
          deduplicated: 1,
        });
        expect(emitted).toHaveLength(0);
        expect((await foldRepo.read({ limit: 20 })).length).toBe(foldBefore);
        sub.unsubscribe();
        await agg2.onModuleDestroy();
      }

      // 6. Codex P2-7: Unchanged closed confirmation persists newer watermark so older revision after restart is rejected.
      {
        const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(baseMs + 60 * 60_000);
        try {
          const { dbService } = makeFullMemoryDb();
          const repo = new GlobalEventRepository(dbService as never);
          await repo.onModuleInit();
          const agg1 = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, undefined, [], undefined, []);
          const closedA0 = mkEvent('cf-r52-wm', baseMs, { title: 'Closed A', metadata: { ongoing: false, endDate: tEndIso } });
          const closedA20 = mkEvent('cf-r52-wm', baseMs + 20 * 60_000, { title: 'Closed A', metadata: { ongoing: false, endDate: tEndIso } });
          expect((await agg1.ingestExternalEvents([closedA0])).accepted).toBe(1);
          expect(await agg1.ingestExternalEvents([closedA20])).toEqual({ accepted: 0, deduplicated: 1 });
          await agg1.onModuleDestroy();

          const agg2 = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, undefined, [], undefined, []);
          const closedB10 = mkEvent('cf-r52-wm', baseMs + 10 * 60_000, { title: 'Closed B', metadata: { ongoing: false, endDate: tEndIso } });
          expect(await agg2.ingestExternalEvents([closedB10])).toEqual({ accepted: 0, deduplicated: 1 });
          expect((await repo.getEventById('cf-r52-wm'))?.title).toBe('Closed A');
          await agg2.onModuleDestroy();
        } finally {
          nowSpy.mockRestore();
        }
      }

      // 7. Codex P2-9: Shared NetOpsTtlCache enforces caller-specific maxAgeMs.
      {
        let clk = Date.parse('2026-12-28T06:00:00.000Z');
        const cache = new NetOpsTtlCache(64, () => clk);
        let fetchCount = 0;
        const fetchFn = jest.fn(async () => jsonResponse({ v: ++fetchCount }));
        const client = new NetOpsHttpClient({
          cache,
          nowFn: () => clk,
          rateLimiter: fastLimiter(),
          fetchFn: fetchFn as unknown as typeof fetch,
        });
        await client.getJson({
          platform: 'ripestat',
          url: 'https://stat.ripe.net/data/as-overview/data.json?resource=AS13335',
          cacheKey: 'ripestat:as:13335',
          cacheTtlMs: 60 * 60_000,
        });
        expect(fetchFn).toHaveBeenCalledTimes(1);
        clk += 45 * 60_000;
        // 60m caller still hits cache.
        await client.getJson({
          platform: 'ripestat',
          url: 'https://stat.ripe.net/data/as-overview/data.json?resource=AS13335',
          cacheKey: 'ripestat:as:13335',
          cacheTtlMs: 60 * 60_000,
        });
        expect(fetchFn).toHaveBeenCalledTimes(1);
        // 30m caller sees entry as stale and refetches.
        await client.getJson({
          platform: 'ripestat',
          url: 'https://stat.ripe.net/data/as-overview/data.json?resource=AS13335',
          cacheKey: 'ripestat:as:13335',
          cacheTtlMs: 30 * 60_000,
        });
        expect(fetchFn).toHaveBeenCalledTimes(2);
      }

      // 8. Claude P2-3 & P2-4: Hanging DNS lookup aborts promptly & releases slot; pinned dispatcher returns validated IP without re-resolving.
      {
        let callIdx = 0;
        const limiter = new SourceRateLimiter({ ioda: { minIntervalMs: 0, maxConcurrent: 1 } });
        const client = new NetOpsHttpClient({
          rateLimiter: limiter,
          fetchFn: jest.fn(async () => jsonResponse({ ok: true })) as unknown as typeof fetch,
          lookupFn: async () => {
            callIdx += 1;
            if (callIdx === 1) {
              return new Promise<Array<{ address: string }>>(() => {
                // never resolves
              });
            }
            return [{ address: '128.61.10.20' }];
          },
        });
        const t0 = Date.now();
        await expect(
          client.getJson({
            platform: 'ioda',
            url: 'https://api.ioda.inetintel.cc.gatech.edu/v2/alerts',
            timeoutMs: 120,
            maxWaitMs: 500,
          }),
        ).rejects.toThrow();
        expect(Date.now() - t0).toBeLessThan(2000);
        // Slot was released immediately so the second call succeeds quickly.
        const ok = await client.getJson<{ ok: boolean }>({
          platform: 'ioda',
          url: 'https://api.ioda.inetintel.cc.gatech.edu/v2/alerts',
          timeoutMs: 500,
          maxWaitMs: 500,
        });
        expect(ok).toEqual({ ok: true });

        // Verify caller abort during DNS lookup also releases slot promptly.
        const ac = new AbortController();
        setTimeout(() => ac.abort(new DOMException('aborted', 'AbortError')), 40);
        callIdx = 0;
        await expect(
          client.getJson({
            platform: 'ioda',
            url: 'https://api.ioda.inetintel.cc.gatech.edu/v2/alerts',
            timeoutMs: 5_000,
            maxWaitMs: 500,
            signal: ac.signal,
          }),
        ).rejects.toThrow();
        expect(
          await client.getJson<{ ok: boolean }>({
            platform: 'ioda',
            url: 'https://api.ioda.inetintel.cc.gatech.edu/v2/alerts',
            timeoutMs: 500,
            maxWaitMs: 500,
          }),
        ).toEqual({ ok: true });

        const pinned = createPinnedDispatcher([{ address: '128.61.10.20', family: 4 }]);
        await pinned.close();
      }
    });

    it('handles R53 legacy hydration CAS, strict tombstone persistence & repair, post-TTL revision continuity, watermark failure gating, multi-writer Fold cursors, rawLifecycle reads, and metadata normalization', async () => {
      const makeFullDb = () => {
        const docs: Array<Record<string, unknown>> = [];
        const closures: Array<Record<string, unknown>> = [];
        const foldRows: Array<Record<string, unknown>> = [];
        const foldCursors: Array<Record<string, unknown>> = [];
        let nextId = 1;
        const matchFilter = (row: Record<string, unknown>, filter: Record<string, unknown>): boolean => {
          for (const [k, cond] of Object.entries(filter)) {
            if (k === '$or' && Array.isArray(cond)) {
              if (!cond.some((sub) => matchFilter(row, sub as Record<string, unknown>))) return false;
              continue;
            }
            const val = k.includes('.')
              ? k.split('.').reduce<unknown>((acc, p) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[p] : undefined), row)
              : row[k];
            if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
              const c = cond as Record<string, unknown>;
              if ('$in' in c && Array.isArray(c['$in'])) {
                const ok = c['$in'].some((item) =>
                  item === null ? val === null || val === undefined : val === item,
                );
                if (!ok) return false;
              }
              if ('$nin' in c && Array.isArray(c['$nin'])) {
                const bad = c['$nin'].some((item) =>
                  item === null ? val === null || val === undefined : val === item,
                );
                if (bad) return false;
              }
              if ('$ne' in c && val === c['$ne']) return false;
              if ('$gt' in c) {
                const cmp = c['$gt'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a > b : String(a ?? '') > String(b ?? ''))) return false;
              }
              if ('$gte' in c) {
                const cmp = c['$gte'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a >= b : String(a ?? '') >= String(b ?? ''))) return false;
              }
              if ('$lt' in c) {
                const cmp = c['$lt'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a < b : String(a ?? '') < String(b ?? ''))) return false;
              }
              if ('$lte' in c) {
                const cmp = c['$lte'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a <= b : String(a ?? '') <= String(b ?? ''))) return false;
              }
              continue;
            }
            if (cond === null) {
              if (val !== null && val !== undefined) return false;
            } else if (cond instanceof Date) {
              if (!(val instanceof Date) || val.getTime() !== cond.getTime()) return false;
            } else if (val !== cond) {
              return false;
            }
          }
          return true;
        };
        const makeCol = (rows: Array<Record<string, unknown>>, uniqueField?: string) => ({
          findOne: jest.fn(async (filter: Record<string, unknown>) => {
            const hit = rows.find((r) => matchFilter(r, filter));
            return hit ? { ...hit } : null;
          }),
          create: jest.fn(async (doc: Record<string, unknown>) => {
            if (uniqueField && doc[uniqueField] !== undefined && rows.some((r) => r[uniqueField] === doc[uniqueField])) {
              throw Object.assign(new Error(`E11000 duplicate key on ${uniqueField}`), { code: 11000 });
            }
            const created = { _id: `r53-${nextId++}`, ...doc };
            rows.push(created);
            return { ...created };
          }),
          createMany: jest.fn(async (items: Array<Record<string, unknown>>) => items),
          updateById: jest.fn(async (id: string, doc: Record<string, unknown>) => {
            const idx = rows.findIndex((r) => r['_id'] === id);
            if (idx === -1) return null;
            rows[idx] = { ...rows[idx], ...doc };
            return { ...rows[idx]! };
          }),
          updateMany: jest.fn(async (filter: Record<string, unknown>, doc: Record<string, unknown>) => {
            let modified = 0;
            for (let i = 0; i < rows.length; i += 1) {
              if (!matchFilter(rows[i]!, filter)) continue;
              rows[i] = { ...rows[i], ...doc };
              modified += 1;
            }
            return modified;
          }),
          deleteMany: jest.fn(async (filter: Record<string, unknown>) => {
            let deleted = 0;
            for (let i = rows.length - 1; i >= 0; i -= 1) {
              if (!matchFilter(rows[i]!, filter)) continue;
              rows.splice(i, 1);
              deleted += 1;
            }
            return deleted;
          }),
          find: jest.fn(async (filter: Record<string, unknown>, opts?: { limit?: number; sort?: Record<string, number> }) => {
            let res = rows.filter((r) => matchFilter(r, filter));
            if (opts?.sort) {
              const keys = Object.entries(opts.sort);
              res = [...res].sort((a, b) => {
                for (const [k, dir] of keys) {
                  const av = a[k] instanceof Date ? (a[k] as Date).getTime() : a[k];
                  const bv = b[k] instanceof Date ? (b[k] as Date).getTime() : b[k];
                  if (av === bv) continue;
                  const lt = typeof av === 'number' && typeof bv === 'number' ? av < bv : String(av ?? '') < String(bv ?? '');
                  return (lt ? -1 : 1) * dir;
                }
                return 0;
              });
            }
            if (typeof opts?.limit === 'number') res = res.slice(0, opts.limit);
            return res.map((r) => ({ ...r }));
          }),
        });
        const outboxRows: Array<Record<string, unknown>> = [];
        const eventCol = makeCol(docs);
        const closureCol = makeCol(closures);
        const outboxCol = makeCol(outboxRows, 'outboxKey');
        const foldCol = makeCol(foldRows);
        const foldCursorCol = makeCol(foldCursors);
        const noopCol = makeCol([]);
        const dbService = {
          registerModel: jest.fn(),
          getRepository: jest.fn((name: string) => {
            if (name === 'GlobalEvent') return eventCol;
            if (name === 'GlobalEventClosure') return closureCol;
            if (name === 'GlobalEventFoldOutbox') return outboxCol;
            if (name === 'FoldJournal') return foldCol;
            if (name === 'FoldJournalCursor') return foldCursorCol;
            return noopCol;
          }),
        };
        return { docs, closures, outboxRows, foldRows, foldCursors, eventCol, closureCol, outboxCol, foldCol, foldCursorCol, dbService };
      };

      const baseMs = Date.now();
      const ttlIso = new Date(baseMs + 7 * 24 * 60 * 60 * 1000).toISOString();
      const tStartIso = new Date(baseMs - 2 * 60 * 60 * 1000).toISOString();
      const tEndIso = new Date(baseMs - 60 * 60 * 1000).toISOString();
      const mkEvent = (id: string, ingMs: number, overrides: Record<string, unknown> = {}) => ({
        id,
        source: 'Cloudflare Radar',
        category: 'network' as const,
        severity: 'high' as const,
        title: 'Outage IR',
        description: 'Network outage in Iran',
        timestamp: tStartIso,
        location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
        magnitude: 0.8,
        expiresAt: ttlIso,
        metadata: { ongoing: true },
        provenance: {
          sourceTier: 'tier-1' as const,
          observationType: 'sensor' as const,
          observedAt: tStartIso,
          ingestedAt: new Date(ingMs).toISOString(),
          degradedMode: false,
        },
        ...overrides,
      });

      // 1. Codex P1-4 & Claude P1-1: Real Mongoose hydration of legacy doc missing revisionSeq accepts update via { $in: [1, null] }.
      {
        const { docs, closures, dbService, eventCol } = makeFullDb();
        const LegacyModel =
          mongoose.models['GlobalEventR53Hydration'] ??
          mongoose.model('GlobalEventR53Hydration', GlobalEventModel);
        const legacyOid = new mongoose.Types.ObjectId();
        const rawLegacy = {
          eventId: 'legacy-r53-1',
          source: 'Cloudflare Radar',
          category: 'network',
          severity: 'high',
          title: 'Old headline',
          description: 'Old desc',
          timestamp: new Date(tStartIso),
          ongoing: true,
          endTimestamp: null,
          ongoingUntil: new Date(baseMs + 6 * 60 * 60 * 1000),
          location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
          magnitude: 0.8,
          metadata: { ongoing: true },
          expiresAt: new Date(ttlIso),
          provenance: {
            sourceTier: 'tier-1',
            observationType: 'sensor',
            observedAt: tStartIso,
            ingestedAt: new Date(baseMs).toISOString(),
            degradedMode: false,
          },
        };
        docs.push({ _id: legacyOid, ...rawLegacy });
        const hydrated = LegacyModel.hydrate({ _id: legacyOid, ...rawLegacy });
        expect(hydrated.get('revisionSeq')).toBeUndefined();
        eventCol.findOne.mockResolvedValueOnce(hydrated as unknown as Record<string, unknown>);

        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const res = await repo.upsertEvent(
          mkEvent('legacy-r53-1', baseMs + 60_000, {
            title: 'Closed headline',
            metadata: { ongoing: false, endDate: tEndIso },
          }),
        );
        expect(res.accepted).toBe(true);
        expect(res.revisionSeq).toBe(2);
        expect(eventCol.updateMany).toHaveBeenCalledTimes(1);
        expect(docs[0]!['title']).toBe('Closed headline');
        expect(closures).toHaveLength(1);
        expect(closures[0]!['closed']).toBe(true);
      }

      // 2. Codex P1-1 & Claude P2-3: Failed tombstone write aborts closure; retry & missing-tombstone repair succeed.
      {
        const { docs, closures, closureCol, dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, undefined, [], undefined, []);
        const emitted: Array<{ metadata: Record<string, unknown> }> = [];
        const sub = agg.events$.subscribe((e) => emitted.push(e));
        const closed = mkEvent('cf-r53-tomb-fail', baseMs, { metadata: { ongoing: false, endDate: tEndIso } });
        closureCol.create.mockRejectedValueOnce(new Error('tombstone write failed'));
        expect(await agg.ingestExternalEvents([closed])).toEqual({
          accepted: 0,
          deduplicated: 0,
          failedEventIds: ['cf-r53-tomb-fail'],
        });
        expect(docs).toHaveLength(0);
        expect(emitted).toHaveLength(0);

        // Retry succeeds and writes both tombstone and live doc.
        expect(await agg.ingestExternalEvents([closed])).toEqual({ accepted: 1, deduplicated: 0 });
        expect(closures).toHaveLength(1);
        expect(docs).toHaveLength(1);

        // Simulate missing tombstone repaired by equivalent closed retry.
        closures.length = 0;
        await repo.upsertEvent(closed);
        expect(closures).toHaveLength(1);

        // Simulate 7-day TTL deletion of live row -> ongoing replay rejected.
        docs.length = 0;
        expect(await repo.upsertEvent(mkEvent('cf-r53-tomb-fail', baseMs + 9 * 24 * 60 * 60 * 1000, { metadata: { ongoing: true } }))).toEqual({
          accepted: false,
          contentChanged: false,
        });
        sub.unsubscribe();
        await agg.onModuleDestroy();
      }

      // 3. Codex P1-5 & Claude P2-2: Post-TTL expiry preserves revisionSeq & writes Fold revisions.
      {
        const { docs, dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const agg1 = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
        expect((await agg1.ingestExternalEvents([mkEvent('cf-r53-ttl-a', baseMs, { title: 'Open A', metadata: { ongoing: true } })])).accepted).toBe(1);
        expect((await agg1.ingestExternalEvents([mkEvent('cf-r53-ttl-a', baseMs + 60_000, { title: 'Closed A', metadata: { ongoing: false, endDate: tEndIso } })])).accepted).toBe(1);
        await agg1.onModuleDestroy();

        // Expire live row and restart; submit newer closed correction -> revisionSeq 3, Fold gets 3 rows.
        docs.length = 0;
        const nowSpyA = jest.spyOn(Date, 'now').mockReturnValue(baseMs + 8 * 24 * 60 * 60 * 1000);
        try {
          const agg2 = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
          expect((await agg2.ingestExternalEvents([mkEvent('cf-r53-ttl-a', baseMs + 8 * 24 * 60 * 60 * 1000, { title: 'Corrected Closed A', metadata: { ongoing: false, endDate: tEndIso } })])).accepted).toBe(1);
          const rowsA = await foldRepo.read({ limit: 20 });
          expect(rowsA.map((r) => (r.event as { title: string }).title)).toEqual(['Open A', 'Closed A', 'Corrected Closed A']);
          expect(rowsA[2]!.eventId).toContain(':rev:3:');
          await agg2.onModuleDestroy();

          // Case (b): ongoing -> TTL expiry -> restart -> closure writes rev:2 Fold record.
          nowSpyA.mockReturnValue(baseMs);
          const agg3 = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
          expect((await agg3.ingestExternalEvents([mkEvent('cf-r53-ttl-b', baseMs, { title: 'Open B', metadata: { ongoing: true } })])).accepted).toBe(1);
          await agg3.onModuleDestroy();
          docs.length = 0;
          nowSpyA.mockReturnValue(baseMs + 8 * 24 * 60 * 60 * 1000);
          const agg4 = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
          expect((await agg4.ingestExternalEvents([mkEvent('cf-r53-ttl-b', baseMs + 8 * 24 * 60 * 60 * 1000, { title: 'Open B', metadata: { ongoing: false, endDate: tEndIso } })])).accepted).toBe(1);
          const rowsB = (await foldRepo.read({ limit: 20 })).filter((r) => r.eventId.includes('cf-r53-ttl-b'));
          expect(rowsB).toHaveLength(2);
          expect(rowsB[1]!.eventId).toContain(':rev:2:');
          await agg4.onModuleDestroy();
        } finally {
          nowSpyA.mockRestore();
        }
      }

      // 4. Codex P1-2: Failed watermark refresh emits 0 SSE and remains retryable.
      {
        const { dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, undefined, [], undefined, []);
        const emitted: number[] = [];
        const sub = agg.events$.subscribe((e) => emitted.push(Date.parse(e.provenance?.ingestedAt ?? '')));
        await agg.ingestExternalEvents([mkEvent('cf-r53-wmfail', baseMs, { metadata: { ongoing: true } })]);
        expect(emitted).toHaveLength(1);

        const nowSpyWm = jest.spyOn(Date, 'now').mockReturnValue(baseMs + 7 * 60 * 60 * 1000);
        try {
          jest.spyOn(repo, 'upsertEvent').mockRejectedValueOnce(new Error('mongo write down'));
          const confirm7h = mkEvent('cf-r53-wmfail', baseMs + 7 * 60 * 60 * 1000, { metadata: { ongoing: true } });
          expect(await agg.ingestExternalEvents([confirm7h])).toEqual({
            accepted: 0,
            deduplicated: 0,
            failedEventIds: ['cf-r53-wmfail'],
          });
          expect(emitted).toHaveLength(1);

          // Retry after DB recovers -> persists watermark and emits 6h SSE heartbeat.
          expect(await agg.ingestExternalEvents([confirm7h])).toEqual({ accepted: 0, deduplicated: 1 });
          expect(emitted).toHaveLength(2);
        } finally {
          nowSpyWm.mockRestore();
        }
        sub.unsubscribe();
        await agg.onModuleDestroy();
      }

      // 5. Codex P1-3: Multi-writer FoldJournalRepository keeps cursor strictly monotonic; failed tail lookup aborts append.
      {
        const { foldCol, dbService } = makeFullDb();
        const writerA = new FoldJournalRepository(dbService as never);
        const writerB = new FoldJournalRepository(dbService as never);
        await writerA.onModuleInit();
        await writerB.onModuleInit();
        const mkFold = (id: string, t: number) => ({
          specVersion: '0.7' as const,
          id,
          kind: 'x.veritas.global-event',
          title: id,
          at: { t, worldDate: '2026-12-28T00:00' },
          author: { kind: 'ingest' as const, id: 'urn:veritas:connector:test' },
          capture: { scope: { workspace: 'veritas', space: 'global-events' }, mode: 'live' as const },
          changes: [],
        });
        expect(await writerA.append([mkFold('urn:e:100', 100)])).toBe(1);
        expect(await writerB.append([mkFold('urn:e:200', 200)])).toBe(1);
        const cursor200 = await writerB.latestCursor();
        expect(cursor200).toEqual({ t: 200, eventId: 'urn:e:200' });

        // Writer A appends delayed event with observation time 90 -> must get journal t = 201!
        expect(await writerA.append([mkFold('urn:e:90', 90)])).toBe(1);
        const after200 = await writerB.read({ after: cursor200!, limit: 10 });
        expect(after200).toHaveLength(1);
        expect(after200[0]!.eventId).toBe('urn:e:90');
        expect(after200[0]!.t).toBe(201);

        // Failed tail lookup aborts append without writing at t = 80.
        foldCol.find
          .mockResolvedValueOnce([]) // existing check
          .mockRejectedValueOnce(new Error('tail read failed')); // readDurableTailT
        expect(await writerA.append([mkFold('urn:e:fail', 80)])).toBe(0);
        const all = await writerB.read({ limit: 20 });
        expect(all.some((r) => r.eventId === 'urn:e:fail')).toBe(false);
      }

      // 6. Codex P2-1: Canonical rawLifecycle read prevents 28h stale projection from blocking delayed closure or inventing spurious Fold revisions.
      {
        const { dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const staleStart = new Date(baseMs - 30 * 60 * 60 * 1000).toISOString();
        const staleIng = baseMs - 28 * 60 * 60 * 1000;
        const agg1 = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
        expect(
          (await agg1.ingestExternalEvents([mkEvent('cf-r53-stale', staleIng, { timestamp: staleStart, metadata: { ongoing: true } })])).accepted,
        ).toBe(1);
        await agg1.onModuleDestroy();

        // Confirm identical ongoing content after restart: rawLifecycle keeps ongoing=true so NO spurious Fold revision is added.
        const foldBefore = (await foldRepo.read({ limit: 20 })).length;
        const agg2 = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
        expect(
          await agg2.ingestExternalEvents([mkEvent('cf-r53-stale', staleIng + 60_000, { timestamp: staleStart, metadata: { ongoing: true } })]),
        ).toEqual({ accepted: 0, deduplicated: 1 });
        expect((await foldRepo.read({ limit: 20 })).length).toBe(foldBefore);

        // Delayed closure ingested 29h ago (older than fresh confirmation) is still accepted via canonical ongoing state!
        const delayedClose = mkEvent('cf-r53-stale', baseMs - 29 * 60 * 60 * 1000, {
          timestamp: staleStart,
          metadata: { ongoing: false, endDate: new Date(baseMs - 29 * 60 * 60 * 1000).toISOString() },
        });
        expect((await agg2.ingestExternalEvents([delayedClose])).accepted).toBe(1);
        await agg2.onModuleDestroy();
      }

      // 7. Claude P2-4: Metadata undefined / null / empty object {} do NOT trigger spurious revisions across restarts.
      {
        const { docs, dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        for (let i = 0; i < 4; i += 1) {
          const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
          await agg.ingestExternalEvents([
            mkEvent('gfw-r53-meta', baseMs + i * 60_000, {
              metadata: { ongoing: false, endDate: tEndIso, vesselFlag: undefined, extra: {} },
            }),
          ]);
          await agg.onModuleDestroy();
        }
        expect(docs[0]!['revisionSeq']).toBe(1);
        expect((await foldRepo.read({ limit: 20 })).filter((r) => r.eventId.includes('gfw-r53-meta'))).toHaveLength(1);
      }
    });

    it('handles R54 ledger CAS, Fold publication lease & recovery, interrupted closures, split closed watermark, strict init, post-TTL ongoing watermark, stale projection, multi-replica SSE, and ongoing reserve share', async () => {
      const makeFullDb = () => {
        const docs: Array<Record<string, unknown>> = [];
        const closures: Array<Record<string, unknown>> = [];
        const foldRows: Array<Record<string, unknown>> = [];
        const foldCursors: Array<Record<string, unknown>> = [];
        let nextId = 1;
        const matchFilter = (row: Record<string, unknown>, filter: Record<string, unknown>): boolean => {
          for (const [k, cond] of Object.entries(filter)) {
            if (k === '$or' && Array.isArray(cond)) {
              if (!cond.some((sub) => matchFilter(row, sub as Record<string, unknown>))) return false;
              continue;
            }
            const val = k.includes('.')
              ? k.split('.').reduce<unknown>((acc, p) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[p] : undefined), row)
              : row[k];
            if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
              const c = cond as Record<string, unknown>;
              if ('$in' in c && Array.isArray(c['$in'])) {
                const ok = c['$in'].some((item) =>
                  item === null ? val === null || val === undefined : val === item,
                );
                if (!ok) return false;
              }
              if ('$nin' in c && Array.isArray(c['$nin'])) {
                const bad = c['$nin'].some((item) =>
                  item === null ? val === null || val === undefined : val === item,
                );
                if (bad) return false;
              }
              if ('$ne' in c && val === c['$ne']) return false;
              if ('$gt' in c) {
                const cmp = c['$gt'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a > b : String(a ?? '') > String(b ?? ''))) return false;
              }
              if ('$gte' in c) {
                const cmp = c['$gte'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a >= b : String(a ?? '') >= String(b ?? ''))) return false;
              }
              if ('$lt' in c) {
                const cmp = c['$lt'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a < b : String(a ?? '') < String(b ?? ''))) return false;
              }
              if ('$lte' in c) {
                const cmp = c['$lte'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a <= b : String(a ?? '') <= String(b ?? ''))) return false;
              }
              continue;
            }
            if (cond === null) {
              if (val !== null && val !== undefined) return false;
            } else if (cond instanceof Date) {
              if (!(val instanceof Date) || val.getTime() !== cond.getTime()) return false;
            } else if (val !== cond) {
              return false;
            }
          }
          return true;
        };
        const makeCol = (rows: Array<Record<string, unknown>>, uniqueField?: string) => ({
          findOne: jest.fn(async (filter: Record<string, unknown>) => {
            const hit = rows.find((r) => matchFilter(r, filter));
            return hit ? { ...hit } : null;
          }),
          create: jest.fn(async (doc: Record<string, unknown>) => {
            if (uniqueField && rows.some((r) => r[uniqueField] === doc[uniqueField])) {
              const err = new Error(`E11000 duplicate key on ${uniqueField}`) as Error & { code: number };
              err.code = 11000;
              throw err;
            }
            const created = { _id: `r54-${nextId++}`, createdAt: new Date(), ...doc };
            rows.push(created);
            return { ...created };
          }),
          createMany: jest.fn(async (items: Array<Record<string, unknown>>) => items),
          updateById: jest.fn(async (id: string, doc: Record<string, unknown>) => {
            const idx = rows.findIndex((r) => r['_id'] === id);
            if (idx === -1) return null;
            rows[idx] = { ...rows[idx], ...doc };
            return { ...rows[idx]! };
          }),
          updateMany: jest.fn(async (filter: Record<string, unknown>, doc: Record<string, unknown>) => {
            let modified = 0;
            for (let i = 0; i < rows.length; i += 1) {
              if (!matchFilter(rows[i]!, filter)) continue;
              rows[i] = { ...rows[i], ...doc };
              modified += 1;
            }
            return modified;
          }),
          deleteMany: jest.fn(async (filter: Record<string, unknown>) => {
            let deleted = 0;
            for (let i = rows.length - 1; i >= 0; i -= 1) {
              if (!matchFilter(rows[i]!, filter)) continue;
              rows.splice(i, 1);
              deleted += 1;
            }
            return deleted;
          }),
          find: jest.fn(async (filter: Record<string, unknown>, opts?: { limit?: number; sort?: Record<string, number> }) => {
            let res = rows.filter((r) => matchFilter(r, filter));
            if (opts?.sort) {
              const keys = Object.entries(opts.sort);
              res = [...res].sort((a, b) => {
                for (const [k, dir] of keys) {
                  const av = a[k] instanceof Date ? (a[k] as Date).getTime() : a[k];
                  const bv = b[k] instanceof Date ? (b[k] as Date).getTime() : b[k];
                  if (av === bv) continue;
                  const lt = typeof av === 'number' && typeof bv === 'number' ? av < bv : String(av ?? '') < String(bv ?? '');
                  return (lt ? -1 : 1) * dir;
                }
                return 0;
              });
            }
            if (typeof opts?.limit === 'number') res = res.slice(0, opts.limit);
            return res.map((r) => ({ ...r }));
          }),
        });
        const outboxRows: Array<Record<string, unknown>> = [];
        const eventCol = makeCol(docs, 'eventId');
        const closureCol = makeCol(closures, 'eventId');
        const outboxCol = makeCol(outboxRows, 'outboxKey');
        const foldCol = makeCol(foldRows, 'eventId');
        const foldCursorCol = makeCol(foldCursors, 'key');
        const noopCol = makeCol([]);
        const dbService = {
          registerModel: jest.fn(),
          getRepository: jest.fn((name: string) => {
            if (name === 'GlobalEvent') return eventCol;
            if (name === 'GlobalEventClosure') return closureCol;
            if (name === 'GlobalEventFoldOutbox') return outboxCol;
            if (name === 'FoldJournal') return foldCol;
            if (name === 'FoldJournalCursor') return foldCursorCol;
            return noopCol;
          }),
        };
        return { docs, closures, outboxRows, foldRows, foldCursors, eventCol, closureCol, outboxCol, foldCol, foldCursorCol, dbService };
      };

      const baseMs = Date.now();
      const ttlIso = new Date(baseMs + 7 * 24 * 60 * 60 * 1000).toISOString();
      const tStartIso = new Date(baseMs - 2 * 60 * 60 * 1000).toISOString();
      const tEndIso = new Date(baseMs - 60 * 60 * 1000).toISOString();
      const mkEvent = (id: string, ingMs: number, overrides: Record<string, unknown> = {}) => ({
        id,
        source: 'Cloudflare Radar',
        category: 'network' as const,
        severity: 'high' as const,
        title: 'Outage IR',
        description: 'Network outage in Iran',
        timestamp: tStartIso,
        location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
        magnitude: 0.8,
        expiresAt: ttlIso,
        metadata: { ongoing: true },
        provenance: {
          sourceTier: 'tier-1' as const,
          observationType: 'sensor' as const,
          observedAt: tStartIso,
          ingestedAt: new Date(ingMs).toISOString(),
          degradedMode: false,
        },
        ...overrides,
      });

      // 1. Codex P1-1 & Claude P2-4: Concurrent delayed open write paused after ledger read cannot erase a committed closure.
      {
        const { docs, closures, closureCol, dbService } = makeFullDb();
        const repoA = new GlobalEventRepository(dbService as never);
        const repoB = new GlobalEventRepository(dbService as never);
        await repoA.onModuleInit();
        await repoB.onModuleInit();
        await repoA.upsertEvent(mkEvent('cf-r54-cas', baseMs, { title: 'Open 1', metadata: { ongoing: true } }));

        const origFindOne = closureCol.findOne.getMockImplementation()!;
        let pausedOnce = false;
        let releaseA!: () => void;
        let hitPause!: () => void;
        const pauseGate = new Promise<void>((resolve) => {
          hitPause = resolve;
        });
        const resumeA = new Promise<void>((resolve) => {
          releaseA = resolve;
        });
        closureCol.findOne.mockImplementation(async (filter: Record<string, unknown>) => {
          const hit = await origFindOne(filter);
          if (!pausedOnce && hit && hit['closed'] === false) {
            pausedOnce = true;
            // Pause on the ledger write-ahead read inside upsertLifecycleLedger (2nd findOne for repoA open update).
            hitPause();
            await resumeA;
          }
          return hit;
        });

        const openPromise = repoA.upsertEvent(
          mkEvent('cf-r54-cas', baseMs + 30_000, { title: 'Open 2', metadata: { ongoing: true } }),
        );
        await pauseGate;
        // Restore findOne so repoB commits closure seq 2/3 cleanly while repoA is paused.
        closureCol.findOne.mockImplementation(origFindOne);
        const closeRes = await repoB.upsertEvent(
          mkEvent('cf-r54-cas', baseMs + 60_000, { title: 'Closed', metadata: { ongoing: false, endDate: tEndIso } }),
        );
        expect(closeRes.accepted).toBe(true);
        releaseA();
        const openRes = await openPromise;
        expect(openRes.accepted).toBe(false);
        expect(closures[0]!['closed']).toBe(true);
        // Simulate 7d TTL deletion of live doc -> late open replay must still be rejected.
        docs.length = 0;
        expect((await repoA.upsertEvent(mkEvent('cf-r54-cas', baseMs + 120_000, { metadata: { ongoing: true } }))).accepted).toBe(false);
      }

      // 2. Codex P1-2 & Claude P2-3: Interleaved two-writer FoldJournalRepository lease keeps both records visible to readers.
      {
        const { foldCol, dbService } = makeFullDb();
        const writerA = new FoldJournalRepository(dbService as never);
        const writerB = new FoldJournalRepository(dbService as never);
        await writerA.onModuleInit();
        await writerB.onModuleInit();
        const mkFold = (id: string, t: number) => ({
          specVersion: '0.7' as const,
          id,
          kind: 'x.veritas.global-event',
          title: id,
          at: { t, worldDate: '2026-12-28T00:00' },
          author: { kind: 'ingest' as const, id: 'urn:veritas:connector:test' },
          capture: { scope: { workspace: 'veritas', space: 'global-events' }, mode: 'live' as const },
          changes: [],
        });

        const origCreate = foldCol.create.getMockImplementation()!;
        let releaseCreateA!: () => void;
        let hitCreateA!: () => void;
        const createAPaused = new Promise<void>((resolve) => {
          hitCreateA = resolve;
        });
        const resumeCreateA = new Promise<void>((resolve) => {
          releaseCreateA = resolve;
        });
        foldCol.create.mockImplementationOnce(async (doc: Record<string, unknown>) => {
          hitCreateA();
          await resumeCreateA;
          return origCreate(doc);
        });

        const pA = writerA.append([mkFold('urn:r54:a', 100)]);
        await createAPaused;
        const pB = writerB.append([mkFold('urn:r54:b', 101)]);
        // Reader polls while A is paused before commit -> sees nothing yet (no skipped t=100!).
        expect(await writerB.read({ limit: 10 })).toHaveLength(0);
        releaseCreateA();
        expect(await pA).toBe(1);
        const afterA = await writerB.read({ limit: 10 });
        expect(afterA.map((r) => r.eventId)).toEqual(['urn:r54:a']);
        expect(await pB).toBe(1);
        const afterB = await writerB.read({ after: { t: afterA[0]!.t, eventId: afterA[0]!.eventId }, limit: 10 });
        expect(afterB.map((r) => r.eventId)).toEqual(['urn:r54:b']);
        expect(afterB[0]!.t).toBeGreaterThan(afterA[0]!.t);
      }

      // 3. Codex P1-3: Interrupted live closure write rejects subsequent ongoing update & repairs cleanly on retry.
      {
        const { docs, closures, eventCol, dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        await repo.upsertEvent(mkEvent('cf-r54-int', baseMs, { title: 'Open', metadata: { ongoing: true } }));
        eventCol.updateMany.mockRejectedValueOnce(new Error('live close failed'));
        const closeEvt = mkEvent('cf-r54-int', baseMs + 60_000, { title: 'Closed', metadata: { ongoing: false, endDate: tEndIso } });
        await expect(repo.upsertEvent(closeEvt)).rejects.toThrow('live close failed');
        expect(closures[0]!['closed']).toBe(true);
        // Ongoing confirmation must be rejected and leave tombstone untouched.
        const rejectedOpen = await repo.upsertEvent(
          mkEvent('cf-r54-int', baseMs + 120_000, { title: 'Reopen attempt', metadata: { ongoing: true } }),
        );
        expect(rejectedOpen.accepted).toBe(false);
        expect(closures[0]!['revisionSeq']).toBe(2);
        // Retrying the closure repairs live doc to match ledger revisionSeq=2.
        const repaired = await repo.upsertEvent(closeEvt);
        expect(repaired.accepted).toBe(true);
        expect(repaired.revisionSeq).toBe(2);
        expect(docs[0]!['revisionSeq']).toBe(2);
        expect(docs[0]!['ongoing']).toBe(false);
      }

      // 4. Codex P1-4: Delayed closure (100) after ongoing (200) keeps separate closedIngestedAt watermark.
      {
        const { docs, closures, dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        await repo.upsertEvent(mkEvent('cf-r54-wm', baseMs + 200_000, { title: 'Open 200', metadata: { ongoing: true } }));
        expect((await repo.upsertEvent(mkEvent('cf-r54-wm', baseMs + 100_000, { title: 'Close 100', metadata: { ongoing: false, endDate: tEndIso } }))).accepted).toBe(true);
        const corrClose = mkEvent('cf-r54-wm', baseMs + 150_000, { title: 'Close 150', metadata: { ongoing: false, endDate: new Date(baseMs - 30 * 60 * 1000).toISOString() } });
        const corrRes = await repo.upsertEvent(corrClose);
        expect(corrRes.accepted).toBe(true);
        expect(corrRes.revisionSeq).toBe(3);
        expect(closures[0]!['revisionSeq']).toBe(3);
        // Simulate TTL expiry: replay of 150 succeeds, older 50 is rejected.
        docs.length = 0;
        expect((await repo.upsertEvent(corrClose)).accepted).toBe(true);
        docs.length = 0;
        expect((await repo.upsertEvent(mkEvent('cf-r54-wm', baseMs + 50_000, { title: 'Close 50', metadata: { ongoing: false, endDate: tEndIso } }))).accepted).toBe(false);
      }

      // 5. Codex P1-5: Initial ongoing ledger write failure leaves 0 live docs; retry succeeds and publishes SSE + Fold.
      {
        const { docs, closures, closureCol, dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
        const emitted: unknown[] = [];
        const sub = agg.events$.subscribe((e) => emitted.push(e));
        const ev = mkEvent('cf-r54-first', baseMs, { metadata: { ongoing: true } });
        closureCol.create.mockRejectedValueOnce(new Error('ledger init write failed'));
        expect(await agg.ingestExternalEvents([ev])).toEqual({
          accepted: 0,
          deduplicated: 0,
          failedEventIds: ['cf-r54-first'],
        });
        expect(docs).toHaveLength(0);
        expect(emitted).toHaveLength(0);
        expect(await agg.ingestExternalEvents([ev])).toEqual({ accepted: 1, deduplicated: 0 });
        expect(closures).toHaveLength(1);
        expect(docs).toHaveLength(1);
        expect(emitted).toHaveLength(1);
        expect((await foldRepo.read({ limit: 10 })).some((r) => r.eventId.includes('cf-r54-first'))).toBe(true);
        sub.unsubscribe();
        await agg.onModuleDestroy();
      }

      // 6. Codex P2-6: Missing/failed GlobalEventClosure initialization throws instead of silently disabling durability.
      {
        const { dbService } = makeFullDb();
        const origGetRepo = dbService.getRepository.getMockImplementation()!;
        dbService.getRepository.mockImplementation((name: string) => {
          if (name === 'GlobalEventClosure') throw new Error('closure repo unavailable');
          return origGetRepo(name);
        });
        const repo = new GlobalEventRepository(dbService as never);
        await expect(repo.onModuleInit()).rejects.toThrow('closure repo unavailable');
        await expect(
          repo.upsertEvent(mkEvent('cf-r54-noclose', baseMs, { metadata: { ongoing: false, endDate: tEndIso } })),
        ).rejects.toThrow('closure repo unavailable');
      }

      // 7. Codex P2-7: Post-TTL older ongoing (100) rejected against durable ongoing (200), while delayed closure (100) accepted.
      {
        const { docs, dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        await repo.upsertEvent(mkEvent('cf-r54-ttl-open', baseMs + 200_000, { title: 'Open 200', metadata: { ongoing: true } }));
        docs.length = 0;
        expect((await repo.upsertEvent(mkEvent('cf-r54-ttl-open', baseMs + 100_000, { title: 'Stale Open 100', metadata: { ongoing: true } }))).accepted).toBe(false);
        expect((await repo.upsertEvent(mkEvent('cf-r54-ttl-open', baseMs + 100_000, { title: 'Delayed Close 100', metadata: { ongoing: false, endDate: tEndIso } }))).accepted).toBe(true);
      }

      // 8. Codex P2-8: Stale projection (ongoing:false, ongoingStale:true) accepts delayed closure while remaining inactive for display.
      {
        const staleProj = mkEvent('cf-r54-proj', baseMs + 200_000, {
          metadata: { ongoing: false, ongoingStale: true, ongoingUntil: new Date(baseMs - 10_000).toISOString() },
        });
        const delayedClose = mkEvent('cf-r54-proj', baseMs + 100_000, {
          metadata: { ongoing: false, endDate: tEndIso },
        });
        expect(isOngoingEventActive(staleProj, baseMs + 200_000)).toBe(false);
        expect(shouldAcceptEventRevision(staleProj, delayedClose, true)).toBe(true);
      }

      // 9. Claude P1-1: Transient Fold create socket timeout recovers on same-process re-ingest and post-restart re-ingest.
      {
        const { foldCol, dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const agg1 = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
        const ev = mkEvent('cf-r54-fold-retry', baseMs, { metadata: { ongoing: true } });
        foldCol.create.mockRejectedValueOnce(new Error('socket timeout'));
        expect((await agg1.ingestExternalEvents([ev])).accepted).toBe(1);
        expect(await foldRepo.read({ limit: 10 })).toHaveLength(0);
        // Same-process retry recovers the missing Fold entry!
        await agg1.ingestExternalEvents([ev]);
        expect((await foldRepo.read({ limit: 10 })).filter((r) => r.eventId.includes('cf-r54-fold-retry'))).toHaveLength(1);
        await agg1.onModuleDestroy();

        // Post-restart retry recovers too when a fresh failure occurred before shutdown.
        const ev2 = mkEvent('cf-r54-fold-restart', baseMs + 10_000, { metadata: { ongoing: true } });
        const agg2 = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
        foldCol.create.mockRejectedValueOnce(new Error('socket timeout'));
        await agg2.ingestExternalEvents([ev2]);
        await agg2.onModuleDestroy();
        expect((await foldRepo.read({ limit: 10 })).some((r) => r.eventId.includes('cf-r54-fold-restart'))).toBe(false);
        const agg3 = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
        await agg3.ingestExternalEvents([ev2]);
        expect((await foldRepo.read({ limit: 10 })).some((r) => r.eventId.includes('cf-r54-fold-restart'))).toBe(true);
        await agg3.onModuleDestroy();
      }

      // 10. Claude P1-2: Two live replicas both emit SSE for newly persisted event (with only 1 Fold row), while restart emits 0.
      {
        const { dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const aggPre = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
        const preEvt = mkEvent('cf-r54-pre', baseMs - 60_000, { metadata: { ongoing: true } });
        await aggPre.ingestExternalEvents([preEvt]);
        await aggPre.onModuleDestroy();

        // Wait 5ms so replicaB/restart start strictly AFTER preEvt persisted and strictly BEFORE liveEvt persists.
        await new Promise((r) => setTimeout(r, 5));
        const aggA = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
        const aggB = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
        const emittedA: string[] = [];
        const emittedB: string[] = [];
        const subA = aggA.events$.subscribe((e) => emittedA.push(e.id));
        const subB = aggB.events$.subscribe((e) => emittedB.push(e.id));

        const liveEvt = mkEvent('cf-r54-live', baseMs, { metadata: { ongoing: true } });
        await aggA.ingestExternalEvents([liveEvt]);
        await aggB.ingestExternalEvents([preEvt, liveEvt]);
        expect(emittedA).toEqual(['cf-r54-live']);
        expect(emittedB).toEqual(['cf-r54-live']);
        expect((await foldRepo.read({ limit: 20 })).filter((r) => r.eventId.includes('cf-r54-live'))).toHaveLength(1);
        subA.unsubscribe();
        subB.unsubscribe();
        await aggA.onModuleDestroy();
        await aggB.onModuleDestroy();
      }

      // 11. Claude P2-5: selectBoundedEventsWithOngoingReserve caps reserve at floor(limit / 4).
      {
        const items = [
          ...Array.from({ length: 12 }, (_, i) => ({ id: `old-out-${i}`, ongoing: true, ts: 100 + i })),
          ...Array.from({ length: 20 }, (_, i) => ({ id: `new-ev-${i}`, ongoing: false, ts: 1000 + i })),
        ];
        const res10 = selectBoundedEventsWithOngoingReserve(items, 10, (x) => x.ongoing, (x) => x.ts);
        expect(res10).toHaveLength(10);
        expect(res10.filter((x) => x.ongoing)).toHaveLength(2);
        const res1 = selectBoundedEventsWithOngoingReserve(items, 1, (x) => x.ongoing, (x) => x.ts);
        expect(res1.map((x) => x.id)).toEqual(['new-ev-19']);
      }
    });

    it('handles R55 fenced Fold publication, ordered outbox drain, interrupted closures, foldPublishedSeq isolation, lookup failure retry, rejected-write SSE, non-revision retry, timestamp ISO normalization, ongoing+endDate, post-save content signatures, and RIPEstat hysteresis', async () => {
      const makeFullDb = () => {
        const docs: Array<Record<string, unknown>> = [];
        const closures: Array<Record<string, unknown>> = [];
        const foldRows: Array<Record<string, unknown>> = [];
        const foldCursors: Array<Record<string, unknown>> = [];
        let nextId = 1;
        const matchFilter = (row: Record<string, unknown>, filter: Record<string, unknown>): boolean => {
          for (const [k, cond] of Object.entries(filter)) {
            if (k === '$or' && Array.isArray(cond)) {
              if (!cond.some((sub) => matchFilter(row, sub as Record<string, unknown>))) return false;
              continue;
            }
            const val = k.includes('.')
              ? k.split('.').reduce<unknown>((acc, p) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[p] : undefined), row)
              : row[k];
            if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
              const c = cond as Record<string, unknown>;
              if ('$in' in c && Array.isArray(c['$in'])) {
                const ok = c['$in'].some((item) =>
                  item === null ? val === null || val === undefined : val === item,
                );
                if (!ok) return false;
              }
              if ('$nin' in c && Array.isArray(c['$nin'])) {
                const bad = c['$nin'].some((item) =>
                  item === null ? val === null || val === undefined : val === item,
                );
                if (bad) return false;
              }
              if ('$ne' in c && val === c['$ne']) return false;
              if ('$gt' in c) {
                const cmp = c['$gt'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a > b : String(a ?? '') > String(b ?? ''))) return false;
              }
              if ('$gte' in c) {
                const cmp = c['$gte'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a >= b : String(a ?? '') >= String(b ?? ''))) return false;
              }
              if ('$lt' in c) {
                const cmp = c['$lt'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a < b : String(a ?? '') < String(b ?? ''))) return false;
              }
              if ('$lte' in c) {
                const cmp = c['$lte'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a <= b : String(a ?? '') <= String(b ?? ''))) return false;
              }
              continue;
            }
            if (cond === null) {
              if (val !== null && val !== undefined) return false;
            } else if (cond instanceof Date) {
              if (!(val instanceof Date) || val.getTime() !== cond.getTime()) return false;
            } else if (val !== cond) {
              return false;
            }
          }
          return true;
        };
        const makeCol = (rows: Array<Record<string, unknown>>, uniqueField?: string) => ({
          findOne: jest.fn(async (filter: Record<string, unknown>) => {
            const hit = rows.find((r) => matchFilter(r, filter));
            return hit ? { ...hit } : null;
          }),
          create: jest.fn(async (doc: Record<string, unknown>) => {
            if (uniqueField && rows.some((r) => r[uniqueField] === doc[uniqueField])) {
              const err = new Error(`E11000 duplicate key on ${uniqueField}`) as Error & { code: number };
              err.code = 11000;
              throw err;
            }
            const created = { _id: `r55-${nextId++}`, createdAt: new Date(), ...doc };
            rows.push(created);
            return { ...created };
          }),
          createMany: jest.fn(async (items: Array<Record<string, unknown>>) => items),
          updateById: jest.fn(async (id: string, doc: Record<string, unknown>) => {
            const idx = rows.findIndex((r) => r['_id'] === id);
            if (idx === -1) return null;
            rows[idx] = { ...rows[idx], ...doc };
            return { ...rows[idx]! };
          }),
          updateMany: jest.fn(async (filter: Record<string, unknown>, doc: Record<string, unknown>) => {
            let modified = 0;
            for (let i = 0; i < rows.length; i += 1) {
              if (!matchFilter(rows[i]!, filter)) continue;
              rows[i] = { ...rows[i], ...doc };
              modified += 1;
            }
            return modified;
          }),
          deleteMany: jest.fn(async (filter: Record<string, unknown>) => {
            let deleted = 0;
            for (let i = rows.length - 1; i >= 0; i -= 1) {
              if (!matchFilter(rows[i]!, filter)) continue;
              rows.splice(i, 1);
              deleted += 1;
            }
            return deleted;
          }),
          find: jest.fn(async (filter: Record<string, unknown>, opts?: { limit?: number; sort?: Record<string, number> }) => {
            let res = rows.filter((r) => matchFilter(r, filter));
            if (opts?.sort) {
              const keys = Object.entries(opts.sort);
              res = [...res].sort((a, b) => {
                for (const [k, dir] of keys) {
                  const av = a[k] instanceof Date ? (a[k] as Date).getTime() : a[k];
                  const bv = b[k] instanceof Date ? (b[k] as Date).getTime() : b[k];
                  if (av === bv) continue;
                  const lt = typeof av === 'number' && typeof bv === 'number' ? av < bv : String(av ?? '') < String(bv ?? '');
                  return (lt ? -1 : 1) * dir;
                }
                return 0;
              });
            }
            if (typeof opts?.limit === 'number') res = res.slice(0, opts.limit);
            return res.map((r) => ({ ...r }));
          }),
        });
        const outboxRows: Array<Record<string, unknown>> = [];
        const eventCol = makeCol(docs, 'eventId');
        const closureCol = makeCol(closures, 'eventId');
        const outboxCol = makeCol(outboxRows, 'outboxKey');
        const foldCol = makeCol(foldRows, 'eventId');
        const foldCursorCol = makeCol(foldCursors, 'key');
        const noopCol = makeCol([]);
        const dbService = {
          registerModel: jest.fn(),
          getRepository: jest.fn((name: string) => {
            if (name === 'GlobalEvent') return eventCol;
            if (name === 'GlobalEventClosure') return closureCol;
            if (name === 'GlobalEventFoldOutbox') return outboxCol;
            if (name === 'FoldJournal') return foldCol;
            if (name === 'FoldJournalCursor') return foldCursorCol;
            return noopCol;
          }),
        };
        return { docs, closures, outboxRows, foldRows, foldCursors, eventCol, closureCol, outboxCol, foldCol, foldCursorCol, dbService };
      };

      const baseMs = Date.now();
      const ttlIso = new Date(baseMs + 7 * 24 * 60 * 60 * 1000).toISOString();
      const tStartIso = new Date(baseMs - 2 * 60 * 60 * 1000).toISOString();
      const tEndIso = new Date(baseMs - 60 * 60 * 1000).toISOString();
      const mkEvent = (id: string, ingMs: number, overrides: Record<string, unknown> = {}) => ({
        id,
        source: 'Cloudflare Radar',
        category: 'network' as const,
        severity: 'high' as const,
        title: 'Outage IR',
        description: 'Network outage in Iran',
        timestamp: tStartIso,
        location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
        magnitude: 0.8,
        expiresAt: ttlIso,
        metadata: { ongoing: true },
        provenance: {
          sourceTier: 'tier-1' as const,
          observationType: 'sensor' as const,
          observedAt: tStartIso,
          ingestedAt: new Date(ingMs).toISOString(),
          degradedMode: false,
        },
        ...overrides,
      });
      const mkFold = (id: string, t: number) => ({
        specVersion: '0.7' as const,
        id,
        kind: 'x.veritas.global-event',
        title: id,
        at: { t, worldDate: '2026-12-28T00:00' },
        author: { kind: 'ingest' as const, id: 'urn:veritas:connector:test' },
        capture: { scope: { workspace: 'veritas', space: 'global-events' }, mode: 'live' as const },
        changes: [],
      });

      // 1. Codex P1-1 & Claude P2-2: Stalled writer whose lease expires is fenced out on publish; missing cursor fails closed.
      {
        const { foldCol, foldCursors, dbService } = makeFullDb();
        const writerA = new FoldJournalRepository(dbService as never);
        const writerB = new FoldJournalRepository(dbService as never);
        await writerA.onModuleInit();
        await writerB.onModuleInit();
        const origCreate = foldCol.create.getMockImplementation()!;
        let releaseA!: () => void;
        let hitA!: () => void;
        const pausedA = new Promise<void>((r) => {
          hitA = r;
        });
        const resumeA = new Promise<void>((r) => {
          releaseA = r;
        });
        foldCol.create.mockImplementationOnce(async (doc: Record<string, unknown>) => {
          hitA();
          await resumeA;
          return origCreate(doc);
        });
        const pA = writerA.appendChecked([mkFold('urn:r55:a', 100)]);
        await pausedA;
        // Force lease expiry so writerB takes epoch 2 and publishes t=101 while writerA is still stalled.
        foldCursors[0]!['lockExpiresAt'] = Date.now() - 1000;
        expect(await writerB.appendChecked([mkFold('urn:r55:b', 101)])).toEqual({
          written: 1,
          duplicate: 0,
          failed: 0,
        });
        releaseA();
        expect(await pA).toEqual({ written: 0, duplicate: 0, failed: 1 });
        // Retry writerA cleanly -> published at t=102 > 101, visible after B!
        expect(await writerA.appendChecked([mkFold('urn:r55:a', 100)])).toEqual({
          written: 1,
          duplicate: 0,
          failed: 0,
        });
        const all = await writerB.read({ limit: 10 });
        expect(all.map((r) => r.eventId)).toEqual(['urn:r55:b', 'urn:r55:a']);
        expect(all[1]!.t).toBeGreaterThan(all[0]!.t);

        // Missing FoldJournalCursor fails closed (`enabled === false`).
        const brokenDb = {
          registerModel: jest.fn(),
          getRepository: jest.fn((name: string) => {
            if (name === 'FoldJournalCursor') throw new Error('cursor missing');
            return foldCol;
          }),
        };
        const brokenFold = new FoldJournalRepository(brokenDb as never);
        await brokenFold.onModuleInit();
        expect(brokenFold.enabled).toBe(false);
      }

      // 2. Codex P1-2: Interrupted live closure + restart + open replay must NOT publish open payload as rev 2.
      {
        const { closures, eventCol, dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const agg1 = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
        const openEv = mkEvent('cf-r55-int', baseMs, { title: 'Open 1', metadata: { ongoing: true } });
        const closeEv = mkEvent('cf-r55-int', baseMs + 60_000, { title: 'Closed 2', metadata: { ongoing: false, endDate: tEndIso } });
        await agg1.ingestExternalEvents([openEv]);
        eventCol.updateMany.mockRejectedValueOnce(new Error('live close failed'));
        expect(await agg1.ingestExternalEvents([closeEv])).toEqual({
          accepted: 0,
          deduplicated: 0,
          failedEventIds: ['cf-r55-int'],
        });
        await agg1.onModuleDestroy();
        expect(closures[0]!['closed']).toBe(true);
        expect(closures[0]!['foldPublishedSeq']).toBe(1);

        // Restart and replay openEv: must NOT publish openEv under rev 2 or bump foldPublishedSeq.
        const agg2 = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
        await agg2.ingestExternalEvents([openEv]);
        expect(closures[0]!['foldPublishedSeq']).toBe(1);
        expect((await foldRepo.read({ limit: 10 })).filter((r) => r.eventId.includes('cf-r55-int'))).toHaveLength(1);

        // Repair closure with transient Fold failure, then restart and recover closed rev 2 cleanly.
        const origCreate = dbService.getRepository('FoldJournal').create.getMockImplementation()!;
        dbService.getRepository('FoldJournal').create.mockRejectedValueOnce(new Error('fold down'));
        expect((await agg2.ingestExternalEvents([closeEv])).accepted).toBe(1);
        await agg2.onModuleDestroy();
        expect(closures[0]!['foldPublishedSeq']).toBe(1);

        dbService.getRepository('FoldJournal').create.mockImplementation(origCreate);
        const agg3 = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
        await agg3.ingestExternalEvents([closeEv]);
        const rows = (await foldRepo.read({ limit: 10 })).filter((r) => r.eventId.includes('cf-r55-int'));
        expect(rows).toHaveLength(2);
        expect(rows[1]!.eventId).toContain(':rev:2:');
        expect(closures[0]!['foldPublishedSeq']).toBe(2);
        await agg3.onModuleDestroy();
      }

      // 3. Codex P1-3: Failed rev 1 open Fold append followed by rev 2 closed emits BOTH in strict open -> closed order.
      {
        const { foldCol, dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
        foldCol.create.mockRejectedValueOnce(new Error('socket timeout'));
        await agg.ingestExternalEvents([mkEvent('cf-r55-ord', baseMs, { title: 'Open Ord', metadata: { ongoing: true } })]);
        expect((await foldRepo.read({ limit: 10 })).filter((r) => r.eventId.includes('cf-r55-ord'))).toHaveLength(0);
        await agg.ingestExternalEvents([mkEvent('cf-r55-ord', baseMs + 60_000, { title: 'Closed Ord', metadata: { ongoing: false, endDate: tEndIso } })]);
        const rows = (await foldRepo.read({ limit: 10 })).filter((r) => r.eventId.includes('cf-r55-ord'));
        expect(rows).toHaveLength(2);
        expect(rows[0]!.eventId).toBe('urn:veritas:event:cf-r55-ord');
        expect(rows[1]!.eventId).toContain(':rev:2:');
        expect(rows[1]!.t).toBeGreaterThan(rows[0]!.t);
        await agg.onModuleDestroy();
      }

      // 4. Codex P2-4: Watermark refresh racing with markFoldPublished never rolls foldPublishedSeq back from 1 to 0.
      {
        const { closures, closureCol, dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        await repo.upsertEvent(mkEvent('cf-r55-ack', baseMs, { metadata: { ongoing: true } }));
        const origUpdateMany = closureCol.updateMany.getMockImplementation()!;
        let paused = false;
        let releaseWm!: () => void;
        let hitWm!: () => void;
        const wmPaused = new Promise<void>((r) => {
          hitWm = r;
        });
        const resumeWm = new Promise<void>((r) => {
          releaseWm = r;
        });
        closureCol.updateMany.mockImplementation(async (filter: Record<string, unknown>, doc: Record<string, unknown>) => {
          if (!paused && 'ingestedAt' in doc) {
            paused = true;
            hitWm();
            await resumeWm;
          }
          return origUpdateMany(filter, doc);
        });
        const pWm = repo.upsertEvent(mkEvent('cf-r55-ack', baseMs + 60_000, { metadata: { ongoing: true } }));
        await wmPaused;
        await repo.markFoldPublished('cf-r55-ack', 1);
        expect(closures[0]!['foldPublishedSeq']).toBe(1);
        releaseWm();
        await pWm;
        expect(closures[0]!['foldPublishedSeq']).toBe(1);
      }

      // 5. Codex P2-5: Transient getLifecycleState failure in Branch B does not poison seen; next poll recovers Fold rev 2.
      {
        const { closures, foldCol, dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const agg1 = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
        const openEv = mkEvent('cf-r55-lsfail', baseMs, { metadata: { ongoing: true } });
        const closeEv = mkEvent('cf-r55-lsfail', baseMs + 60_000, { metadata: { ongoing: false, endDate: tEndIso } });
        await agg1.ingestExternalEvents([openEv]);
        foldCol.create.mockRejectedValueOnce(new Error('fold blip'));
        await agg1.ingestExternalEvents([closeEv]);
        await agg1.onModuleDestroy();
        expect(closures[0]!['foldPublishedSeq']).toBe(1);

        const agg2 = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
        const origGetLs = repo.getLifecycleState.bind(repo);
        jest.spyOn(repo, 'getLifecycleState').mockRejectedValueOnce(new Error('ledger read timeout'));
        await agg2.ingestExternalEvents([closeEv]);
        expect(closures[0]!['foldPublishedSeq']).toBe(1);
        jest.spyOn(repo, 'getLifecycleState').mockImplementation(origGetLs);
        await agg2.ingestExternalEvents([closeEv]);
        expect(closures[0]!['foldPublishedSeq']).toBe(2);
        await agg2.onModuleDestroy();
      }

      // 6. Codex P2-6: Concurrent closure rejected on Replica B broadcasts closed SSE on Replica B.
      {
        const { eventCol, dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const aggA = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, undefined, [], undefined, []);
        const aggB = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, undefined, [], undefined, []);
        const openEv = mkEvent('cf-r55-rejsse', baseMs, { metadata: { ongoing: true } });
        await aggA.ingestExternalEvents([openEv]);
        await new Promise((r) => setTimeout(r, 5));
        const emittedB: Array<{ metadata: Record<string, unknown> }> = [];
        const subB = aggB.events$.subscribe((e) => emittedB.push(e));

        const origUpsert = repo.upsertEvent.bind(repo);
        let pauseOnce = true;
        let releaseB!: () => void;
        let hitB!: () => void;
        const pausedB = new Promise<void>((r) => {
          hitB = r;
        });
        const resumeB = new Promise<void>((r) => {
          releaseB = r;
        });
        jest.spyOn(repo, 'upsertEvent').mockImplementation(async (ev) => {
          if (pauseOnce && ev.metadata?.['ongoing'] === true) {
            pauseOnce = false;
            hitB();
            await resumeB;
          }
          return origUpsert(ev);
        });
        const pB = aggB.ingestExternalEvents([mkEvent('cf-r55-rejsse', baseMs + 30_000, { metadata: { ongoing: true } })]);
        await pausedB;
        await aggA.ingestExternalEvents([mkEvent('cf-r55-rejsse', baseMs + 60_000, { metadata: { ongoing: false, endDate: tEndIso } })]);
        releaseB();
        await pB;
        expect(eventCol.findOne).toHaveBeenCalled();
        expect(emittedB.some((e) => e.metadata['ongoing'] === false)).toBe(true);
        subB.unsubscribe();
        await aggA.onModuleDestroy();
        await aggB.onModuleDestroy();
      }

      // 7. Claude P2-1: Ordinary non-revision USGS event recovers failed Fold append on next poll.
      {
        const { foldCol, dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
        const quake = mkEvent('usgs-r55-1', baseMs, {
          source: 'USGS',
          category: 'environmental' as const,
          title: 'M5.1 Quake',
          metadata: {},
        });
        foldCol.create.mockRejectedValueOnce(new Error('fold unavailable'));
        await agg.ingestExternalEvents([quake]);
        expect((await foldRepo.read({ limit: 10 })).some((r) => r.eventId.includes('usgs-r55-1'))).toBe(false);
        await agg.ingestExternalEvents([quake]);
        expect((await foldRepo.read({ limit: 10 })).some((r) => r.eventId.includes('usgs-r55-1'))).toBe(true);
        await agg.onModuleDestroy();
      }

      // 8. Claude P2-3: Plugin timestamp without milliseconds normalizes to ISO and causes 0 false revisions on restart.
      {
        const { dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const pluginReg = {
          pluginId: 'test.plugin',
          name: 'test-signal',
          kind: 'signal',
          namespaceBase: 'plugin:test.plugin:test-signal',
          intervalMs: 15 * 60 * 1000,
          initialDelayMs: 0,
          fetchTimeoutMs: 5_000,
          windowHours: 24,
          keywords: [],
          fetchSignalsFn: jest.fn(async () => [
            {
              id: 'sig-ms-1',
              domain: 'social' as const,
              source: 'Test Plugin',
              title: 'No-ms signal',
              description: 'Testing ISO normalization',
              timestamp: '2026-12-28T00:00:00Z',
              magnitude: 0.5,
              metadata: { category: 'network', coordinates: { latitude: 32, longitude: 53 }, place: 'Iran', ongoing: true },
            },
          ]),
        };
        const agg1 = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
        await (agg1 as unknown as { pollPluginAdapter: (r: unknown, idx: number) => Promise<void> }).pollPluginAdapter(pluginReg, 0);
        await agg1.onModuleDestroy();
        const rowsBefore = (await foldRepo.read({ limit: 10 })).length;
        expect(rowsBefore).toBe(1);

        const agg2 = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
        const emitted2: unknown[] = [];
        const sub2 = agg2.events$.subscribe((e) => emitted2.push(e));
        await (agg2 as unknown as { pollPluginAdapter: (r: unknown, idx: number) => Promise<void> }).pollPluginAdapter(pluginReg, 0);
        expect(emitted2).toHaveLength(0);
        expect((await foldRepo.read({ limit: 10 })).length).toBe(rowsBefore);
        sub2.unsubscribe();
        await agg2.onModuleDestroy();
      }

      // 9. Claude P2-4: ongoing:true with valid endDate normalizes cleanly and accepts newer revisions.
      {
        const { docs, dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const e1 = mkEvent('cf-r55-both', baseMs, {
          severity: 'medium' as const,
          metadata: { ongoing: true, endDate: tEndIso },
        });
        const e2 = mkEvent('cf-r55-both', baseMs + 60_000, {
          severity: 'critical' as const,
          metadata: { ongoing: true, endDate: new Date(baseMs - 30 * 60 * 1000).toISOString() },
        });
        expect((await repo.upsertEvent(e1)).accepted).toBe(true);
        expect(docs[0]!['ongoing']).toBe(false);
        expect((docs[0]!['metadata'] as Record<string, unknown>)['ongoing']).toBe(false);
        const r2 = await repo.upsertEvent(e2);
        expect(r2.accepted).toBe(true);
        expect(docs[0]!['severity']).toBe('critical');
      }

      // 10. Claude P2-5: Failed save for source 1 does NOT suppress source 2 via isContentDuplicate.
      {
        const { dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, undefined, [], undefined, []);
        jest.spyOn(repo, 'upsertEvent').mockRejectedValueOnce(new Error('save failed'));
        const s1 = mkEvent('src1-r55-dup', baseMs, {
          source: 'Source One',
          category: 'environmental' as const,
          title: 'Major earthquake strikes central Tehran region',
          metadata: {},
        });
        const s2 = mkEvent('src2-r55-dup', baseMs, {
          source: 'Source Two',
          category: 'environmental' as const,
          title: 'Major earthquake strikes central Tehran region',
          metadata: {},
        });
        await agg.ingestExternalEvents([s1]);
        expect((await agg.ingestExternalEvents([s2])).accepted).toBe(1);
        await agg.onModuleDestroy();
      }

      // 11. Claude P2-6: RIPEstat oscillating 7.5% / 10% drop across 40 hours keeps 1 stable event ID.
      {
        const startHourMs = Date.parse('2026-12-25T00:00:00.000Z');
        const fullRows = Array.from({ length: 88 }, (_, h) => {
          const ts = new Date(startHourMs + h * 60 * 60 * 1000).toISOString();
          let v4 = 1000;
          if (h >= 48) {
            v4 = (h - 48) % 2 === 0 ? 900 : 925;
          }
          return {
            timeline: [{ starttime: ts, endtime: ts }],
            v4_prefixes_ris: v4,
            asns_ris: 100,
          };
        });
        const ids = new Set<string>();
        for (let end = 49; end <= 88; end += 1) {
          const slice = fullRows.slice(0, end);
          const health = analyzeCountryRoutingHealth('IR', slice, { prefixDropThresholdPct: 10, resolution: '1h' });
          if (health?.isAnomaly) {
            const sig = mapRipeStatCountryAnomaly(health);
            if (sig) ids.add(sig.id);
          }
        }
        expect(ids.size).toBe(1);
      }
    });

    it('handles R56 staging cleanup durability, future-date clamping, immutable seq allocation, rev-1 ledger coverage, pre-ledger bootstrap, snapshot pruning/drain, liveEvent consistency, and canonical ongoing+endDate', async () => {
      const makeFullDb = () => {
        const docs: Array<Record<string, unknown>> = [];
        const closures: Array<Record<string, unknown>> = [];
        const foldRows: Array<Record<string, unknown>> = [];
        const foldCursors: Array<Record<string, unknown>> = [];
        let nextId = 1;
        const matchFilter = (row: Record<string, unknown>, filter: Record<string, unknown>): boolean => {
          for (const [k, cond] of Object.entries(filter)) {
            if (k === '$or' && Array.isArray(cond)) {
              if (!cond.some((sub) => matchFilter(row, sub as Record<string, unknown>))) return false;
              continue;
            }
            const val = k.includes('.')
              ? k.split('.').reduce<unknown>((acc, p) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[p] : undefined), row)
              : row[k];
            if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
              const c = cond as Record<string, unknown>;
              if ('$in' in c && Array.isArray(c['$in'])) {
                const ok = c['$in'].some((item) =>
                  item === null ? val === null || val === undefined : val === item,
                );
                if (!ok) return false;
              }
              if ('$nin' in c && Array.isArray(c['$nin'])) {
                const bad = c['$nin'].some((item) =>
                  item === null ? val === null || val === undefined : val === item,
                );
                if (bad) return false;
              }
              if ('$ne' in c && val === c['$ne']) return false;
              if ('$gt' in c) {
                const cmp = c['$gt'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a > b : String(a ?? '') > String(b ?? ''))) return false;
              }
              if ('$gte' in c) {
                const cmp = c['$gte'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a >= b : String(a ?? '') >= String(b ?? ''))) return false;
              }
              if ('$lt' in c) {
                const cmp = c['$lt'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a < b : String(a ?? '') < String(b ?? ''))) return false;
              }
              if ('$lte' in c) {
                const cmp = c['$lte'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a <= b : String(a ?? '') <= String(b ?? ''))) return false;
              }
              continue;
            }
            if (cond === null) {
              if (val !== null && val !== undefined) return false;
            } else if (cond instanceof Date) {
              if (!(val instanceof Date) || val.getTime() !== cond.getTime()) return false;
            } else if (val !== cond) {
              return false;
            }
          }
          return true;
        };
        const makeCol = (rows: Array<Record<string, unknown>>, uniqueField?: string) => ({
          findOne: jest.fn(async (filter: Record<string, unknown>) => {
            const hit = rows.find((r) => matchFilter(r, filter));
            return hit ? { ...hit } : null;
          }),
          create: jest.fn(async (doc: Record<string, unknown>) => {
            if (uniqueField && rows.some((r) => r[uniqueField] === doc[uniqueField])) {
              const err = new Error(`E11000 duplicate key on ${uniqueField}`) as Error & { code: number };
              err.code = 11000;
              throw err;
            }
            const created = { _id: `r56-${nextId++}`, createdAt: new Date(), ...doc };
            rows.push(created);
            return { ...created };
          }),
          createMany: jest.fn(async (items: Array<Record<string, unknown>>) => items),
          updateById: jest.fn(async (id: string, doc: Record<string, unknown>) => {
            const idx = rows.findIndex((r) => r['_id'] === id);
            if (idx === -1) return null;
            rows[idx] = { ...rows[idx], ...doc };
            return { ...rows[idx]! };
          }),
          updateMany: jest.fn(async (filter: Record<string, unknown>, doc: Record<string, unknown>) => {
            let modified = 0;
            for (let i = 0; i < rows.length; i += 1) {
              if (!matchFilter(rows[i]!, filter)) continue;
              rows[i] = { ...rows[i], ...doc };
              modified += 1;
            }
            return modified;
          }),
          deleteMany: jest.fn(async (filter: Record<string, unknown>) => {
            let deleted = 0;
            for (let i = rows.length - 1; i >= 0; i -= 1) {
              if (!matchFilter(rows[i]!, filter)) continue;
              rows.splice(i, 1);
              deleted += 1;
            }
            return deleted;
          }),
          find: jest.fn(async (filter: Record<string, unknown>, opts?: { limit?: number; sort?: Record<string, number> }) => {
            let res = rows.filter((r) => matchFilter(r, filter));
            if (opts?.sort) {
              const keys = Object.entries(opts.sort);
              res = [...res].sort((a, b) => {
                for (const [k, dir] of keys) {
                  const av = a[k] instanceof Date ? (a[k] as Date).getTime() : a[k];
                  const bv = b[k] instanceof Date ? (b[k] as Date).getTime() : b[k];
                  if (av === bv) continue;
                  const lt = typeof av === 'number' && typeof bv === 'number' ? av < bv : String(av ?? '') < String(bv ?? '');
                  return (lt ? -1 : 1) * dir;
                }
                return 0;
              });
            }
            if (typeof opts?.limit === 'number') res = res.slice(0, opts.limit);
            return res.map((r) => ({ ...r }));
          }),
        });
        const outboxRows: Array<Record<string, unknown>> = [];
        const eventCol = makeCol(docs, 'eventId');
        const closureCol = makeCol(closures, 'eventId');
        const outboxCol = makeCol(outboxRows, 'outboxKey');
        const foldCol = makeCol(foldRows, 'eventId');
        const foldCursorCol = makeCol(foldCursors, 'key');
        const noopCol = makeCol([]);
        const dbService = {
          registerModel: jest.fn(),
          getRepository: jest.fn((name: string) => {
            if (name === 'GlobalEvent') return eventCol;
            if (name === 'GlobalEventClosure') return closureCol;
            if (name === 'GlobalEventFoldOutbox') return outboxCol;
            if (name === 'FoldJournal') return foldCol;
            if (name === 'FoldJournalCursor') return foldCursorCol;
            return noopCol;
          }),
        };
        return { docs, closures, outboxRows, foldRows, foldCursors, eventCol, closureCol, outboxCol, foldCol, foldCursorCol, dbService };
      };

      const baseMs = Date.now();
      const ttlIso = new Date(baseMs + 7 * 24 * 60 * 60 * 1000).toISOString();
      const tStartIso = new Date(baseMs - 2 * 60 * 60 * 1000).toISOString();
      const tEndIso = new Date(baseMs - 60 * 60 * 1000).toISOString();
      const mkEvent = (id: string, ingMs: number, overrides: Record<string, unknown> = {}) => ({
        id,
        source: 'Cloudflare Radar',
        category: 'network' as const,
        severity: 'high' as const,
        title: 'Outage IR',
        description: 'Network outage in Iran',
        timestamp: tStartIso,
        location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
        magnitude: 0.8,
        expiresAt: ttlIso,
        metadata: { ongoing: true },
        provenance: {
          sourceTier: 'tier-1' as const,
          observationType: 'sensor' as const,
          observedAt: tStartIso,
          ingestedAt: new Date(ingMs).toISOString(),
          degradedMode: false,
        },
        ...overrides,
      });
      const mkFold = (id: string, t: number) => ({
        specVersion: '0.7' as const,
        id,
        kind: 'x.veritas.global-event',
        title: id,
        at: { t, worldDate: '2026-12-28T00:00' },
        author: { kind: 'ingest' as const, id: 'urn:veritas:connector:test' },
        capture: { scope: { workspace: 'veritas', space: 'global-events' }, mode: 'live' as const },
        changes: [],
      });

      // 1. Codex P1-1: Abandoned staging ownership stays pinned on cursor across failed cleanup until Writer C deletes it.
      {
        const { foldCol, foldCursors, dbService } = makeFullDb();
        const writerA = new FoldJournalRepository(dbService as never);
        const writerB = new FoldJournalRepository(dbService as never);
        const writerC = new FoldJournalRepository(dbService as never);
        await writerA.onModuleInit();
        await writerB.onModuleInit();
        await writerC.onModuleInit();

        const origUpdateMany = foldCol.updateMany.getMockImplementation()!;
        let hitA!: () => void;
        let releaseA!: () => void;
        const pausedA = new Promise<void>((r) => {
          hitA = r;
        });
        const resumeA = new Promise<void>((r) => {
          releaseA = r;
        });
        // Stall Writer A AFTER fence validation (when stagedEventId/stagedEpoch are already durably recorded).
        foldCol.updateMany.mockImplementationOnce(async (filter: Record<string, unknown>, doc: Record<string, unknown>) => {
          hitA();
          await resumeA;
          return origUpdateMany(filter, doc);
        });
        const pA = writerA.appendChecked([mkFold('urn:r56:a', 100)]);
        await pausedA;
        expect(foldCursors[0]!['stagedEventId']).toBe('urn:r56:a');
        expect(foldCursors[0]!['stagedEpoch']).toBe(1);

        // Expire A's lease; Writer B's cleanup deleteMany fails -> stagedEventId/stagedEpoch MUST remain on cursor!
        foldCursors[0]!['lockExpiresAt'] = Date.now() - 1000;
        foldCol.deleteMany.mockRejectedValueOnce(new Error('cleanup delete failed'));
        expect(await writerB.appendChecked([mkFold('urn:r56:b', 101)])).toEqual({
          written: 0,
          duplicate: 0,
          failed: 1,
        });
        expect(foldCursors[0]!['stagedEventId']).toBe('urn:r56:a');
        expect(foldCursors[0]!['stagedEpoch']).toBe(1);

        // Writer C retries cleanup, deletes A's abandoned unpublished row, and publishes B at t=101.
        expect(await writerC.appendChecked([mkFold('urn:r56:b', 101)])).toEqual({
          written: 1,
          duplicate: 0,
          failed: 0,
        });
        // Stalled Writer A wakes up and MUST fail fenced out without publishing t=100 behind B.
        releaseA();
        expect(await pA).toEqual({ written: 0, duplicate: 0, failed: 1 });
        const rows = await writerC.read({ limit: 10 });
        expect(rows.map((r) => r.eventId)).toEqual(['urn:r56:b']);
        expect(rows[0]!.t).toBe(101);
      }

      // 2. Claude P2-4: Future-dated Fold event clamps ordering key `t` near Date.now() without distorting later records.
      {
        const { dbService } = makeFullDb();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const nowBefore = Date.now();
        const farFutureT = nowBefore + 3 * 365 * 24 * 60 * 60 * 1000;
        const normalT = nowBefore - 60_000;
        expect(await foldRepo.appendChecked([mkFold('urn:r56:future', farFutureT)])).toEqual({
          written: 1,
          duplicate: 0,
          failed: 0,
        });
        expect(await foldRepo.appendChecked([mkFold('urn:r56:normal', normalT)])).toEqual({
          written: 1,
          duplicate: 0,
          failed: 0,
        });
        const rows = await foldRepo.read({ limit: 10 });
        expect(rows).toHaveLength(2);
        expect(rows[0]!.t).toBeLessThanOrEqual(Date.now() + 60_000);
        expect((rows[0]!.event as { at: { t: number } }).at.t).toBe(farFutureT);
        expect(rows[1]!.t).toBe(rows[0]!.t + 1);
        expect(rows[1]!.t).toBeLessThan(farFutureT);
      }

      // 3. Codex P1-2 & Claude P2-2: Concurrent distinct updates X and Y allocate immutable seq 2 and seq 3 (no clobber).
      {
        const { closures, outboxRows, closureCol, dbService } = makeFullDb();
        const repoA = new GlobalEventRepository(dbService as never);
        const repoB = new GlobalEventRepository(dbService as never);
        await repoA.onModuleInit();
        await repoB.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();

        const initEv = mkEvent('cf-r56-imm', baseMs, { title: 'Init 1' });
        await repoA.upsertEvent(initEv);

        const origClosureUpdateMany = closureCol.updateMany.getMockImplementation()!;
        let pausedFirst = false;
        let hitX!: () => void;
        let releaseX!: () => void;
        const xPaused = new Promise<void>((r) => {
          hitX = r;
        });
        const resumeX = new Promise<void>((r) => {
          releaseX = r;
        });
        closureCol.updateMany.mockImplementation(async (filter: Record<string, unknown>, doc: Record<string, unknown>) => {
          if (!pausedFirst && doc['revisionSeq'] === 2) {
            pausedFirst = true;
            hitX();
            await resumeX;
          }
          return origClosureUpdateMany(filter, doc);
        });

        const evX = mkEvent('cf-r56-imm', baseMs + 120_000, { title: 'Update X' });
        const evY = mkEvent('cf-r56-imm', baseMs + 60_000, { title: 'Update Y' });
        const pX = repoA.upsertEvent(evX);
        await xPaused;
        const resY = await repoB.upsertEvent(evY);
        releaseX();
        const resX = await pX;

        expect(resY.accepted).toBe(true);
        expect(resX.accepted).toBe(true);
        const seqs = [resX.revisionSeq, resY.revisionSeq].sort((a, b) => (a ?? 0) - (b ?? 0));
        expect(seqs).toEqual([2, 3]);
        const snaps = outboxRows
          .filter((r) => r['eventId'] === 'cf-r56-imm')
          .sort((a, b) => Number(a['seq']) - Number(b['seq'])) as Array<{ seq: number; event: { title: string } }>;
        expect(snaps.map((s) => [s.seq, s.event.title])).toEqual([
          [1, 'Init 1'],
          [2, 'Update Y'],
          [3, 'Update X'],
        ]);
        expect(closures[0]!['revisionSeq']).toBe(3);
      }

      // 4. Codex P1-3, Claude P1-2, and provenance-free USGS note:
      // (a) rf-comms with provenance publishes all 5 revisions.
      // (b) Pre-VF-07 live network event (no ledger) closes and publishes closure with 0 duplicate rev 1 rows.
      // (c) Provenance-free USGS event recovers failed Fold append AND publishes post-restart magnitude update.
      {
        const { docs, closures, outboxRows, foldRows, foldCol, dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);

        // (a) rf-comms with provenance (5 revisions).
        for (let rev = 1; rev <= 5; rev += 1) {
          const rfEv = mkEvent('rf-r56-5rev', baseMs + rev * 60_000, {
            source: 'RF Edge',
            category: 'rf-comms' as const,
            title: `RF rev ${rev}`,
            metadata: {},
          });
          await agg.ingestExternalEvents([rfEv]);
        }
        const rfFold = (await foldRepo.read({ limit: 50 })).filter((r) => r.eventId.includes('rf-r56-5rev'));
        expect(rfFold.map((r) => (r.event as { title: string }).title)).toEqual([
          'RF rev 1',
          'RF rev 2',
          'RF rev 3',
          'RF rev 4',
          'RF rev 5',
        ]);
        const rfLedger = closures.find((c) => c['eventId'] === 'rf-r56-5rev')!;
        expect(rfLedger['foldPublishedSeq']).toBe(5);
        expect(outboxRows.filter((r) => r['eventId'] === 'rf-r56-5rev')).toEqual([]);

        // (b) Pre-VF-07 live network event (live doc + rev 1 Fold row, NO closure ledger).
        const preEvent = mkEvent('net-pre-vf07', baseMs, { title: 'Legacy Open Outage', metadata: { ongoing: true } });
        docs.push({
          _id: 'legacy-net-1',
          eventId: preEvent.id,
          source: preEvent.source,
          category: preEvent.category,
          severity: preEvent.severity,
          title: preEvent.title,
          description: preEvent.description,
          timestamp: new Date(preEvent.timestamp),
          ongoing: true,
          ongoingUntil: new Date(baseMs + 24 * 60 * 60 * 1000),
          endTimestamp: null,
          revisionSeq: 1,
          location: preEvent.location,
          magnitude: preEvent.magnitude,
          metadata: preEvent.metadata,
          expiresAt: new Date(ttlIso),
          provenance: preEvent.provenance,
          createdAt: new Date(baseMs),
        });
        foldRows.push({
          _id: 'legacy-fold-1',
          eventId: `urn:veritas:event:${preEvent.id}`,
          t: baseMs,
          workspace: 'veritas',
          space: 'global-events',
          kind: 'x.veritas.global-event',
          event: { id: `urn:veritas:event:${preEvent.id}`, title: preEvent.title, at: { t: baseMs } },
          published: true,
          createdAt: new Date(baseMs),
        });
        const closePre = mkEvent('net-pre-vf07', baseMs + 60_000, {
          title: 'Legacy Closed Outage',
          metadata: { ongoing: false, endDate: tEndIso },
        });
        expect((await agg.ingestExternalEvents([closePre])).accepted).toBe(1);
        const preFold = (await foldRepo.read({ limit: 50 })).filter((r) => r.eventId.includes('net-pre-vf07'));
        expect(preFold).toHaveLength(2);
        expect(preFold[0]!.eventId).toBe('urn:veritas:event:net-pre-vf07');
        expect(preFold[1]!.eventId).toContain(':rev:2:');

        // (c) Genuinely provenance-free USGS event.
        const usgsBase = {
          id: 'usgs-r56-noprov',
          source: 'USGS',
          category: 'environmental' as const,
          severity: 'medium' as const,
          title: 'M5.1 Quake',
          description: 'USGS event',
          timestamp: tStartIso,
          location: { lat: 35, lng: 139, label: 'Tokyo' },
          magnitude: 0.5,
          metadata: {},
          expiresAt: ttlIso,
        };
        foldCol.create.mockRejectedValueOnce(new Error('fold unavailable'));
        await agg.ingestExternalEvents([usgsBase]);
        expect((await foldRepo.read({ limit: 50 })).some((r) => r.eventId.includes('usgs-r56-noprov'))).toBe(false);
        await agg.ingestExternalEvents([usgsBase]);
        expect((await foldRepo.read({ limit: 50 })).filter((r) => r.eventId.includes('usgs-r56-noprov'))).toHaveLength(1);
        await agg.onModuleDestroy();

        const agg2 = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
        const usgsUpdated = { ...usgsBase, severity: 'high' as const, title: 'M6.4 Quake', magnitude: 0.7 };
        await agg2.ingestExternalEvents([usgsUpdated]);
        const usgsFold = (await foldRepo.read({ limit: 50 })).filter((r) => r.eventId.includes('usgs-r56-noprov'));
        expect(usgsFold.map((r) => (r.event as { title: string }).title)).toEqual(['M5.1 Quake', 'M6.4 Quake']);
        await agg2.onModuleDestroy();
      }

      // 5. Codex P1-4, Claude P2-1, Claude P2-3: 55 revisions during Fold outage + closure drain 1..56 and prune outbox rows to [].
      {
        const { closures, outboxRows, foldCol, dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
        const origFoldCreate = foldCol.create.getMockImplementation()!;
        foldCol.create.mockRejectedValue(new Error('fold outage'));
        for (let i = 1; i <= 55; i += 1) {
          await agg.ingestExternalEvents([
            mkEvent('cf-r56-56', baseMs + i * 1000, { title: `Rev ${i}`, metadata: { ongoing: true } }),
          ]);
        }
        expect(closures[0]!['foldPublishedSeq']).toBe(0);
        expect(outboxRows.filter((r) => r['eventId'] === 'cf-r56-56')).toHaveLength(55);

        // Recover Fold and close -> drains all 56 revisions in order and prunes outbox rows to [].
        foldCol.create.mockImplementation(origFoldCreate);
        await agg.ingestExternalEvents([
          mkEvent('cf-r56-56', baseMs + 60_000, { title: 'Rev 56 Closed', metadata: { ongoing: false, endDate: tEndIso } }),
        ]);
        const drainedRows = (await foldRepo.read({ limit: 100 })).filter((r) => r.eventId.includes('cf-r56-56'));
        expect(drainedRows).toHaveLength(56);
        expect(drainedRows[0]!.eventId).toBe('urn:veritas:event:cf-r56-56');
        expect(drainedRows[55]!.eventId).toContain(':rev:56:');
        expect(closures[0]!['foldPublishedSeq']).toBe(56);
        expect(outboxRows.filter((r) => r['eventId'] === 'cf-r56-56')).toEqual([]);
        await agg.onModuleDestroy();
      }

      // 6. Codex P2-5: Branch B race between getEventById (stale open rev 1) and getLifecycleState (fresh closed rev 2) broadcasts/caches closed rev 2.
      {
        const { dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const aggA = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, undefined, [], undefined, []);
        const aggB = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, undefined, [], undefined, []);
        const openEv = mkEvent('cf-r56-stale-ls', baseMs, { title: 'Open Rev 1', metadata: { ongoing: true } });
        const closeEv = mkEvent('cf-r56-stale-ls', baseMs + 60_000, { title: 'Closed Rev 2', metadata: { ongoing: false, endDate: tEndIso } });
        await aggA.ingestExternalEvents([openEv]);

        const origGetLs = repo.getLifecycleState.bind(repo);
        jest.spyOn(repo, 'getLifecycleState').mockImplementationOnce(async (id: string) => {
          // Commit closed rev 2 AFTER Branch B's getEventById read open rev 1.
          await aggA.ingestExternalEvents([closeEv]);
          return origGetLs(id);
        });
        const emittedB: Array<{ title: string; metadata: Record<string, unknown> }> = [];
        const subB = aggB.events$.subscribe((e) => emittedB.push(e));
        await aggB.ingestExternalEvents([openEv]);
        expect(emittedB).toHaveLength(1);
        expect(emittedB[0]!.title).toBe('Closed Rev 2');
        expect(emittedB[0]!.metadata['ongoing']).toBe(false);
        const cachedB = (aggB as unknown as { seen: Map<string, { event: { title: string; metadata: Record<string, unknown> }; revisionSeq: number }> }).seen.get('cf-r56-stale-ls')!;
        expect(cachedB.revisionSeq).toBe(2);
        expect(cachedB.event.title).toBe('Closed Rev 2');
        expect(cachedB.event.metadata['ongoing']).toBe(false);
        subB.unsubscribe();
        await aggA.onModuleDestroy();
        await aggB.onModuleDestroy();
      }

      // 7. Codex P2-8: ongoing:true + valid endDate normalizes once in aggregation so restart replay causes 0 duplicate SSE/Fold rows.
      {
        const { docs, dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const mixedEv = mkEvent('cf-r56-norm', baseMs, {
          title: 'Mixed Flag Outage',
          metadata: { ongoing: true, endDate: tEndIso },
        });
        const agg1 = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
        const emitted1: Array<{ metadata: Record<string, unknown> }> = [];
        const sub1 = agg1.events$.subscribe((e) => emitted1.push(e));
        expect((await agg1.ingestExternalEvents([mixedEv])).accepted).toBe(1);
        expect(emitted1[0]!.metadata['ongoing']).toBe(false);
        expect((docs[0]!['metadata'] as Record<string, unknown>)['ongoing']).toBe(false);
        sub1.unsubscribe();
        await agg1.onModuleDestroy();

        const agg2 = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
        const emitted2: unknown[] = [];
        const sub2 = agg2.events$.subscribe((e) => emitted2.push(e));
        expect(await agg2.ingestExternalEvents([mixedEv])).toEqual({ accepted: 0, deduplicated: 1 });
        expect(emitted2).toHaveLength(0);
        expect((await foldRepo.read({ limit: 10 })).filter((r) => r.eventId.includes('cf-r56-norm'))).toHaveLength(1);
        sub2.unsubscribe();
        await agg2.onModuleDestroy();
      }
    });

    it('handles R57 contiguous non-revision Fold drain, outbox sweep/retry/compaction, exhausted CAS retry throw, A-B-A watermark refresh, interrupted-write revert, source/category fingerprints, canonical Cloudflare ASNs, and ongoing:false without endDate', async () => {
      const makeFullDb = () => {
        const docs: Array<Record<string, unknown>> = [];
        const closures: Array<Record<string, unknown>> = [];
        const foldRows: Array<Record<string, unknown>> = [];
        const foldCursors: Array<Record<string, unknown>> = [];
        let nextId = 1;
        const matchFilter = (row: Record<string, unknown>, filter: Record<string, unknown>): boolean => {
          for (const [k, cond] of Object.entries(filter)) {
            if (k === '$or' && Array.isArray(cond)) {
              if (!cond.some((sub) => matchFilter(row, sub as Record<string, unknown>))) return false;
              continue;
            }
            const val = k.includes('.')
              ? k.split('.').reduce<unknown>((acc, p) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[p] : undefined), row)
              : row[k];
            if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
              const c = cond as Record<string, unknown>;
              if ('$in' in c && Array.isArray(c['$in'])) {
                const ok = c['$in'].some((item) =>
                  item === null ? val === null || val === undefined : val === item,
                );
                if (!ok) return false;
              }
              if ('$nin' in c && Array.isArray(c['$nin'])) {
                const bad = c['$nin'].some((item) =>
                  item === null ? val === null || val === undefined : val === item,
                );
                if (bad) return false;
              }
              if ('$ne' in c && val === c['$ne']) return false;
              if ('$gt' in c) {
                const cmp = c['$gt'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a > b : String(a ?? '') > String(b ?? ''))) return false;
              }
              if ('$gte' in c) {
                const cmp = c['$gte'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a >= b : String(a ?? '') >= String(b ?? ''))) return false;
              }
              if ('$lt' in c) {
                const cmp = c['$lt'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a < b : String(a ?? '') < String(b ?? ''))) return false;
              }
              if ('$lte' in c) {
                const cmp = c['$lte'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a <= b : String(a ?? '') <= String(b ?? ''))) return false;
              }
              continue;
            }
            if (cond === null) {
              if (val !== null && val !== undefined) return false;
            } else if (cond instanceof Date) {
              if (!(val instanceof Date) || val.getTime() !== cond.getTime()) return false;
            } else if (val !== cond) {
              return false;
            }
          }
          return true;
        };
        const makeCol = (rows: Array<Record<string, unknown>>, uniqueField?: string) => ({
          findOne: jest.fn(async (filter: Record<string, unknown>) => {
            const hit = rows.find((r) => matchFilter(r, filter));
            return hit ? { ...hit } : null;
          }),
          create: jest.fn(async (doc: Record<string, unknown>) => {
            if (uniqueField && rows.some((r) => r[uniqueField] === doc[uniqueField])) {
              const err = new Error(`E11000 duplicate key on ${uniqueField}`) as Error & { code: number };
              err.code = 11000;
              throw err;
            }
            const created = { _id: `r57-${nextId++}`, createdAt: new Date(), ...doc };
            rows.push(created);
            return { ...created };
          }),
          createMany: jest.fn(async (items: Array<Record<string, unknown>>) => items),
          updateById: jest.fn(async (id: string, doc: Record<string, unknown>) => {
            const idx = rows.findIndex((r) => r['_id'] === id);
            if (idx === -1) return null;
            rows[idx] = { ...rows[idx], ...doc };
            return { ...rows[idx]! };
          }),
          updateMany: jest.fn(async (filter: Record<string, unknown>, doc: Record<string, unknown>) => {
            let modified = 0;
            for (let i = 0; i < rows.length; i += 1) {
              if (!matchFilter(rows[i]!, filter)) continue;
              rows[i] = { ...rows[i], ...doc };
              modified += 1;
            }
            return modified;
          }),
          deleteMany: jest.fn(async (filter: Record<string, unknown>) => {
            let deleted = 0;
            for (let i = rows.length - 1; i >= 0; i -= 1) {
              if (!matchFilter(rows[i]!, filter)) continue;
              rows.splice(i, 1);
              deleted += 1;
            }
            return deleted;
          }),
          find: jest.fn(async (filter: Record<string, unknown>, opts?: { limit?: number; sort?: Record<string, number> }) => {
            let res = rows.filter((r) => matchFilter(r, filter));
            if (opts?.sort) {
              const keys = Object.entries(opts.sort);
              res = [...res].sort((a, b) => {
                for (const [k, dir] of keys) {
                  const av = a[k] instanceof Date ? (a[k] as Date).getTime() : a[k];
                  const bv = b[k] instanceof Date ? (b[k] as Date).getTime() : b[k];
                  if (av === bv) continue;
                  const lt = typeof av === 'number' && typeof bv === 'number' ? av < bv : String(av ?? '') < String(bv ?? '');
                  return (lt ? -1 : 1) * dir;
                }
                return 0;
              });
            }
            if (typeof opts?.limit === 'number') res = res.slice(0, opts.limit);
            return res.map((r) => ({ ...r }));
          }),
        });
        const outboxRows: Array<Record<string, unknown>> = [];
        const eventCol = makeCol(docs, 'eventId');
        const closureCol = makeCol(closures, 'eventId');
        const outboxCol = makeCol(outboxRows, 'outboxKey');
        const foldCol = makeCol(foldRows, 'eventId');
        const foldCursorCol = makeCol(foldCursors, 'key');
        const noopCol = makeCol([]);
        const dbService = {
          registerModel: jest.fn(),
          getRepository: jest.fn((name: string) => {
            if (name === 'GlobalEvent') return eventCol;
            if (name === 'GlobalEventClosure') return closureCol;
            if (name === 'GlobalEventFoldOutbox') return outboxCol;
            if (name === 'FoldJournal') return foldCol;
            if (name === 'FoldJournalCursor') return foldCursorCol;
            return noopCol;
          }),
        };
        return { docs, closures, outboxRows, foldRows, foldCursors, eventCol, closureCol, outboxCol, foldCol, foldCursorCol, dbService };
      };

      const baseMs = Date.now();
      const ttlIso = new Date(baseMs + 7 * 24 * 60 * 60 * 1000).toISOString();
      const tStartIso = new Date(baseMs - 2 * 60 * 60 * 1000).toISOString();
      const tEndIso = new Date(baseMs - 60 * 60 * 1000).toISOString();
      const mkEvent = (id: string, ingMs: number, overrides: Record<string, unknown> = {}) => ({
        id,
        source: 'Cloudflare Radar',
        category: 'network' as const,
        severity: 'high' as const,
        title: 'Outage IR',
        description: 'Network outage in Iran',
        timestamp: tStartIso,
        location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
        magnitude: 0.8,
        expiresAt: ttlIso,
        metadata: { ongoing: true },
        provenance: {
          sourceTier: 'tier-1' as const,
          observationType: 'sensor' as const,
          observedAt: tStartIso,
          ingestedAt: new Date(ingMs).toISOString(),
          degradedMode: false,
        },
        ...overrides,
      });

      // 1. Non-revision Branch A retry drains contiguously + non-contiguous markFoldPublished is ignored.
      {
        const { closures, outboxRows, foldCol, dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);

        const origFoldCreate = foldCol.create.getMockImplementation()!;
        foldCol.create.mockRejectedValue(new Error('fold down'));
        const usgsBase = {
          id: 'usgs-r57-contig',
          source: 'USGS',
          category: 'environmental' as const,
          severity: 'medium' as const,
          title: 'Quake v1',
          description: 'USGS event',
          timestamp: tStartIso,
          location: { lat: 35, lng: 139, label: 'Tokyo' },
          magnitude: 0.5,
          metadata: {},
          expiresAt: ttlIso,
        };
        // Persist v1 (fails Fold), then v2 and v3 via repo to simulate multi-rev backlog on non-revision event.
        await agg.ingestExternalEvents([usgsBase]);
        await repo.upsertEvent({ ...usgsBase, title: 'Quake v2', severity: 'high' });
        await repo.upsertEvent({ ...usgsBase, title: 'Quake v3', severity: 'critical' });
        const ledger = closures.find((c) => c['eventId'] === 'usgs-r57-contig')!;
        expect(ledger['revisionSeq']).toBe(3);
        expect(ledger['foldPublishedSeq']).toBe(0);
        expect(outboxRows.filter((r) => r['eventId'] === 'usgs-r57-contig')).toHaveLength(3);

        // Non-contiguous markFoldPublished(id, 2) must be rejected without advancing or pruning.
        await repo.markFoldPublished('usgs-r57-contig', 2);
        expect(ledger['foldPublishedSeq']).toBe(0);
        expect(outboxRows.filter((r) => r['eventId'] === 'usgs-r57-contig')).toHaveLength(3);

        // Branch A retry on non-revision event must drain v1, v2, v3 contiguously (never skip to tip).
        const seenEntry = (agg as unknown as { seen: Map<string, { revisionSeq: number; foldPublishedSeq: number }> }).seen.get('usgs-r57-contig')!;
        seenEntry.revisionSeq = 3;
        foldCol.create.mockImplementation(origFoldCreate);
        await agg.ingestExternalEvents([usgsBase]);
        const usgsFold = (await foldRepo.read({ limit: 20 })).filter((r) => r.eventId.includes('usgs-r57-contig'));
        expect(usgsFold.map((r) => (r.event as { title: string }).title)).toEqual([
          'Quake v1',
          'Quake v2',
          'Quake v3',
        ]);
        const ledgerAfter = closures.find((c) => c['eventId'] === 'usgs-r57-contig')!;
        expect(ledgerAfter['foldPublishedSeq']).toBe(3);
        expect(outboxRows.filter((r) => r['eventId'] === 'usgs-r57-contig')).toEqual([]);
        await agg.onModuleDestroy();
      }

      // 2. Post-TTL drainPendingFoldOutbox, staging reconciliation without starvation, FoldJournalRepository.tryInitialize() recovery, and >1,000 compaction without freezing live updates.
      {
        const { docs, closures, outboxRows, eventCol, dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();

        // Fail FoldJournalRepository.onModuleInit once, then allow tryInitialize() to succeed.
        let failFoldInit = true;
        const flakyDb = {
          ...dbService,
          getRepository: jest.fn((name: string) => {
            if (name === 'FoldJournal' && failFoldInit) {
              throw new Error('fold storage unavailable at boot');
            }
            return dbService.getRepository(name);
          }),
        };
        const foldRepo = new FoldJournalRepository(flakyDb as never);
        await foldRepo.onModuleInit();
        expect(foldRepo.enabled).toBe(false);

        const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
        // Crash live-create BEFORE a committed event to verify uncommitted staging rows never starve committed events.
        eventCol.create.mockRejectedValueOnce(new Error('live create crash'));
        await expect(
          repo.upsertEvent(mkEvent('cf-r57-uncommitted', baseMs - 10_000, { title: 'Uncommitted Rev 1' })),
        ).rejects.toThrow('live create crash');
        const uncommittedRow = outboxRows.find((r) => r['eventId'] === 'cf-r57-uncommitted')!;
        expect(uncommittedRow['status']).toBe('staging');

        const closedEv = mkEvent('cf-r57-postttl', baseMs, {
          title: 'Closed Post TTL',
          metadata: { ongoing: false, endDate: tEndIso },
        });
        await agg.ingestExternalEvents([closedEv]);
        // Simulate 7-day TTL expiry deleting the live document while ledger & committed outbox row persist.
        docs.length = 0;
        const lsAfterTtl = await repo.getLifecycleState('cf-r57-postttl');
        expect(lsAfterTtl?.liveMatchesLedger).toBe(false);
        expect(lsAfterTtl?.liveCommittedSeq).toBe(1);

        failFoldInit = false;
        const sweepRes = await agg.drainPendingFoldOutbox();
        expect(foldRepo.enabled).toBe(true);
        expect(sweepRes).toEqual({ drainedEvents: 1, publishedRevisions: 1 });
        expect(closures.find((c) => c['eventId'] === 'cf-r57-postttl')?.['foldPublishedSeq']).toBe(1);
        expect(closures.find((c) => c['eventId'] === 'cf-r57-uncommitted')?.['foldPublishedSeq']).toBe(0);
        await agg.onModuleDestroy();

        // Compaction past 1,000 unpublished snapshots keeps live updates flowing and resumes cleanly.
        for (let i = 1; i <= 1005; i += 1) {
          const res = await repo.upsertEvent(
            mkEvent('cf-r57-compact', baseMs - 1_005_000 + i * 1000, { title: `Rev ${i}`, metadata: { ongoing: true } }),
          );
          expect(res.accepted).toBe(true);
        }
        const compactLedger = closures.find((c) => c['eventId'] === 'cf-r57-compact')!;
        expect(compactLedger['revisionSeq']).toBe(1005);
        expect(compactLedger['outboxCompactedThroughSeq']).toBe(5);
        expect(outboxRows.filter((r) => r['eventId'] === 'cf-r57-compact')).toHaveLength(1000);
        const liveTip = await repo.getEventById('cf-r57-compact');
        expect(liveTip?.title).toBe('Rev 1005');

        const emittedTitles: string[] = [];
        const fastFoldSink = {
          enabled: true,
          append: jest.fn(async (evs: Array<{ title?: string }>) => {
            for (const e of evs) emittedTitles.push(String(e.title ?? ''));
            return evs.length;
          }),
        };
        const aggCompact = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, fastFoldSink, [], undefined, []);
        const compactSweep = await aggCompact.drainPendingFoldOutbox();
        expect(compactSweep).toEqual({ drainedEvents: 1, publishedRevisions: 1000 });
        expect(emittedTitles[0]).toBe('Rev 6');
        expect(emittedTitles[emittedTitles.length - 1]).toBe('Rev 1005');
        const compactLedgerAfter = closures.find((c) => c['eventId'] === 'cf-r57-compact')!;
        expect(compactLedgerAfter['foldPublishedSeq']).toBe(1005);
        expect(outboxRows.filter((r) => r['eventId'] === 'cf-r57-compact')).toEqual([]);
        await aggCompact.onModuleDestroy();
      }

      // 3. Exhausted 6 live-document CAS retries throws and reports failedEventIds (never deduplicated).
      {
        const { eventCol, dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, undefined, [], undefined, []);
        await repo.upsertEvent(mkEvent('cf-r57-cas', baseMs, { title: 'Initial' }));
        eventCol.updateMany.mockResolvedValue(0);
        const res = await agg.ingestExternalEvents([
          mkEvent('cf-r57-cas', baseMs + 60_000, { title: 'Contended Update' }),
        ]);
        expect(res).toEqual({ accepted: 0, deduplicated: 0, failedEventIds: ['cf-r57-cas'] });
        await agg.onModuleDestroy();
      }

      // 4. Two-replica A -> B -> A hits Branch A watermark refresh on Replica A and emits rev 3 SSE + Fold.
      {
        const { dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const aggA = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
        const aggB = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
        const emittedA: Array<{ title: string }> = [];
        const subA = aggA.events$.subscribe((e) => emittedA.push(e));

        await aggA.ingestExternalEvents([mkEvent('cf-r57-aba', baseMs, { title: 'State A' })]);
        await aggB.ingestExternalEvents([mkEvent('cf-r57-aba', baseMs + 60_000, { title: 'State B' })]);
        const resA3 = await aggA.ingestExternalEvents([mkEvent('cf-r57-aba', baseMs + 120_000, { title: 'State A' })]);

        expect(resA3).toEqual({ accepted: 1, deduplicated: 0 });
        expect(emittedA.map((e) => e.title)).toEqual(['State A', 'State A']);
        const abaFold = (await foldRepo.read({ limit: 20 })).filter((r) => r.eventId.includes('cf-r57-aba'));
        expect(abaFold.map((r) => (r.event as { title: string }).title)).toEqual([
          'State A',
          'State B',
          'State A',
        ]);
        subA.unsubscribe();
        await aggA.onModuleDestroy();
        await aggB.onModuleDestroy();
      }

      // 5. Interrupted live write A -> B (live stuck at A) followed by source revert to A repairs live + ingestedAt.
      {
        const { eventCol, dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        await repo.upsertEvent(mkEvent('cf-r57-revert', baseMs, { title: 'State A' }));
        const origUpdateMany = eventCol.updateMany.getMockImplementation()!;
        eventCol.updateMany.mockRejectedValueOnce(new Error('live write crash'));
        await expect(
          repo.upsertEvent(mkEvent('cf-r57-revert', baseMs + 60_000, { title: 'State B' })),
        ).rejects.toThrow('live write crash');
        eventCol.updateMany.mockImplementation(origUpdateMany);

        const aggFresh = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, undefined, [], undefined, []);
        const revertMs = baseMs + 120_000;
        const revertRes = await aggFresh.ingestExternalEvents([
          mkEvent('cf-r57-revert', revertMs, { title: 'State A' }),
        ]);
        expect(revertRes.accepted).toBe(1);
        const liveAfter = await repo.getEventById('cf-r57-revert');
        expect(liveAfter?.provenance?.ingestedAt).toBe(new Date(revertMs).toISOString());
        const lsAfter = await repo.getLifecycleState('cf-r57-revert');
        expect(lsAfter?.liveMatchesLedger).toBe(true);
        await aggFresh.onModuleDestroy();
      }

      // 6. source and category changes produce new revisions in ledger, live, and Fold.
      {
        const { closures, dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
        await agg.ingestExternalEvents([mkEvent('cf-r57-cat', baseMs, { source: 'SrcA', category: 'network' as const })]);
        await agg.ingestExternalEvents([mkEvent('cf-r57-cat', baseMs + 60_000, { source: 'SrcA', category: 'rf-comms' as const })]);
        await agg.ingestExternalEvents([mkEvent('cf-r57-cat', baseMs + 120_000, { source: 'SrcB', category: 'rf-comms' as const })]);
        expect(closures.find((c) => c['eventId'] === 'cf-r57-cat')?.['revisionSeq']).toBe(3);
        const catFold = (await foldRepo.read({ limit: 20 })).filter((r) => r.eventId.includes('cf-r57-cat'));
        expect(catFold).toHaveLength(3);
        await agg.onModuleDestroy();
      }

      // 7. Cloudflare Radar ID-less regional outage ID is independent of asns array ordering.
      {
        const out1 = mapCloudflareOutages(
          [
            {
              startDate: '2026-12-27T12:00:00.000Z',
              eventType: 'REGIONAL',
              locations: ['US'],
              asns: [13335, 15169],
            },
          ],
          '2026-12-27T12:05:00.000Z',
        );
        const out2 = mapCloudflareOutages(
          [
            {
              startDate: '2026-12-27T12:00:00.000Z',
              eventType: 'REGIONAL',
              locations: ['US'],
              asns: [15169, 13335],
            },
          ],
          '2026-12-27T12:05:00.000Z',
        );
        expect(out1).toHaveLength(1);
        expect(out2).toHaveLength(1);
        expect(out1[0]!.id).toBe(out2[0]!.id);
        expect(out1[0]!.id).toContain('-as13335-');
      }

      // 8. ongoing:false without endDate does NOT permanently close the ledger.
      {
        const { closures, dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const r1 = await repo.upsertEvent(
          mkEvent('cf-r57-noend', baseMs, { title: 'Unknown State', metadata: { ongoing: false } }),
        );
        expect(r1.accepted).toBe(true);
        expect(closures.find((c) => c['eventId'] === 'cf-r57-noend')?.['closed']).toBe(false);
        const r2 = await repo.upsertEvent(
          mkEvent('cf-r57-noend', baseMs + 60_000, { title: 'Confirmed Ongoing', metadata: { ongoing: true } }),
        );
        expect(r2.accepted).toBe(true);
        expect((await repo.getEventById('cf-r57-noend'))?.metadata['ongoing']).toBe(true);
      }
    });

    it('handles R58 staging reconciliation recovery, fenced compaction ordering, abandoned failed revisions, BSON-bounded per-revision outbox, backoff fairness/error isolation, provenance-free USGS restart recovery, and post-TTL closure dedup bypass', async () => {
      const bson = require('bson') as { serialize: (doc: Record<string, unknown>) => Uint8Array };
      const makeFullDb = () => {
        const docs: Array<Record<string, unknown>> = [];
        const closures: Array<Record<string, unknown>> = [];
        const outboxRows: Array<Record<string, unknown>> = [];
        const foldRows: Array<Record<string, unknown>> = [];
        const foldCursors: Array<Record<string, unknown>> = [];
        let nextId = 1;
        const matchFilter = (row: Record<string, unknown>, filter: Record<string, unknown>): boolean => {
          for (const [k, cond] of Object.entries(filter)) {
            if (k === '$or' && Array.isArray(cond)) {
              if (!cond.some((sub) => matchFilter(row, sub as Record<string, unknown>))) return false;
              continue;
            }
            const val = k.includes('.')
              ? k.split('.').reduce<unknown>((acc, p) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[p] : undefined), row)
              : row[k];
            if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
              const c = cond as Record<string, unknown>;
              if ('$in' in c && Array.isArray(c['$in'])) {
                const ok = c['$in'].some((item) =>
                  item === null ? val === null || val === undefined : val === item,
                );
                if (!ok) return false;
              }
              if ('$nin' in c && Array.isArray(c['$nin'])) {
                const bad = c['$nin'].some((item) =>
                  item === null ? val === null || val === undefined : val === item,
                );
                if (bad) return false;
              }
              if ('$ne' in c && val === c['$ne']) return false;
              if ('$gt' in c) {
                const cmp = c['$gt'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a > b : String(a ?? '') > String(b ?? ''))) return false;
              }
              if ('$gte' in c) {
                const cmp = c['$gte'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a >= b : String(a ?? '') >= String(b ?? ''))) return false;
              }
              if ('$lt' in c) {
                const cmp = c['$lt'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a < b : String(a ?? '') < String(b ?? ''))) return false;
              }
              if ('$lte' in c) {
                const cmp = c['$lte'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a <= b : String(a ?? '') <= String(b ?? ''))) return false;
              }
              continue;
            }
            if (cond === null) {
              if (val !== null && val !== undefined) return false;
            } else if (cond instanceof Date) {
              if (!(val instanceof Date) || val.getTime() !== cond.getTime()) return false;
            } else if (val !== cond) {
              return false;
            }
          }
          return true;
        };
        const makeCol = (rows: Array<Record<string, unknown>>, uniqueField?: string) => ({
          findOne: jest.fn(async (filter: Record<string, unknown>) => {
            const hit = rows.find((r) => matchFilter(r, filter));
            return hit ? { ...hit } : null;
          }),
          create: jest.fn(async (doc: Record<string, unknown>) => {
            if (uniqueField && rows.some((r) => r[uniqueField] === doc[uniqueField])) {
              const err = new Error(`E11000 duplicate key on ${uniqueField}`) as Error & { code: number };
              err.code = 11000;
              throw err;
            }
            const created = { _id: `r58-${nextId++}`, createdAt: new Date(), ...doc };
            rows.push(created);
            return { ...created };
          }),
          createMany: jest.fn(async (items: Array<Record<string, unknown>>) => items),
          updateById: jest.fn(async (id: string, doc: Record<string, unknown>) => {
            const idx = rows.findIndex((r) => r['_id'] === id);
            if (idx === -1) return null;
            rows[idx] = { ...rows[idx], ...doc };
            return { ...rows[idx]! };
          }),
          updateMany: jest.fn(async (filter: Record<string, unknown>, doc: Record<string, unknown>) => {
            let modified = 0;
            for (let i = 0; i < rows.length; i += 1) {
              if (!matchFilter(rows[i]!, filter)) continue;
              rows[i] = { ...rows[i], ...doc };
              modified += 1;
            }
            return modified;
          }),
          deleteMany: jest.fn(async (filter: Record<string, unknown>) => {
            let deleted = 0;
            for (let i = rows.length - 1; i >= 0; i -= 1) {
              if (!matchFilter(rows[i]!, filter)) continue;
              rows.splice(i, 1);
              deleted += 1;
            }
            return deleted;
          }),
          find: jest.fn(async (filter: Record<string, unknown>, opts?: { limit?: number; sort?: Record<string, number> }) => {
            let res = rows.filter((r) => matchFilter(r, filter));
            if (opts?.sort) {
              const keys = Object.entries(opts.sort);
              res = [...res].sort((a, b) => {
                for (const [k, dir] of keys) {
                  const av = a[k] instanceof Date ? (a[k] as Date).getTime() : a[k];
                  const bv = b[k] instanceof Date ? (b[k] as Date).getTime() : b[k];
                  if (av === bv) continue;
                  const lt = typeof av === 'number' && typeof bv === 'number' ? av < bv : String(av ?? '') < String(bv ?? '');
                  return (lt ? -1 : 1) * dir;
                }
                return 0;
              });
            }
            if (typeof opts?.limit === 'number') res = res.slice(0, opts.limit);
            return res.map((r) => ({ ...r }));
          }),
        });
        const eventCol = makeCol(docs, 'eventId');
        const closureCol = makeCol(closures, 'eventId');
        const outboxCol = makeCol(outboxRows, 'outboxKey');
        const foldCol = makeCol(foldRows, 'eventId');
        const foldCursorCol = makeCol(foldCursors, 'key');
        const noopCol = makeCol([]);
        const dbService = {
          registerModel: jest.fn(),
          getRepository: jest.fn((name: string) => {
            if (name === 'GlobalEvent') return eventCol;
            if (name === 'GlobalEventClosure') return closureCol;
            if (name === 'GlobalEventFoldOutbox') return outboxCol;
            if (name === 'FoldJournal') return foldCol;
            if (name === 'FoldJournalCursor') return foldCursorCol;
            return noopCol;
          }),
        };
        return { docs, closures, outboxRows, foldRows, foldCursors, eventCol, closureCol, outboxCol, foldCol, foldCursorCol, dbService };
      };

      const baseMs = Date.now();
      const ttlIso = new Date(baseMs + 7 * 24 * 60 * 60 * 1000).toISOString();
      const tStartIso = new Date(baseMs - 2 * 60 * 60 * 1000).toISOString();
      const tEndIso = new Date(baseMs - 60 * 60 * 1000).toISOString();
      const mkEvent = (id: string, ingMs: number, overrides: Record<string, unknown> = {}) => ({
        id,
        source: 'Cloudflare Radar',
        category: 'network' as const,
        severity: 'high' as const,
        title: 'Outage IR',
        description: 'Network outage in Iran',
        timestamp: tStartIso,
        location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
        magnitude: 0.8,
        expiresAt: ttlIso,
        metadata: { ongoing: true },
        provenance: {
          sourceTier: 'tier-1' as const,
          observationType: 'sensor' as const,
          observedAt: tStartIso,
          ingestedAt: new Date(ingMs).toISOString(),
          degradedMode: false,
        },
        ...overrides,
      });

      // 1. Codex P1-1 & Claude P1: Failed post-create commit marker leaves staging row discoverable and recoverable on fresh restart.
      {
        const { outboxRows, outboxCol, foldCol, dbService } = makeFullDb();
        const repo1 = new GlobalEventRepository(dbService as never);
        await repo1.onModuleInit();
        const origOutboxUpdate = outboxCol.updateMany.getMockImplementation()!;
        outboxCol.updateMany.mockResolvedValue(0);
        await expect(
          repo1.upsertEvent(mkEvent('cf-r58-staging', baseMs, { title: 'Live Committed Marker Lost' })),
        ).rejects.toThrow(/Failed to promote outbox row/);
        expect(outboxRows[0]!['status']).toBe('staging');
        outboxCol.updateMany.mockImplementation(origOutboxUpdate);

        // Fresh process discovers staging row, reconciles against live doc, promotes & publishes to Fold.
        const repo2 = new GlobalEventRepository(dbService as never);
        await repo2.onModuleInit();
        const foldRepo2 = new FoldJournalRepository(dbService as never);
        await foldRepo2.onModuleInit();
        const agg2 = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo2 as never, foldRepo2, [], undefined, []);
        expect(await repo2.listPendingFoldOutboxEventIds()).toEqual(['cf-r58-staging']);
        const sweep = await agg2.drainPendingFoldOutbox();
        expect(sweep).toEqual({ drainedEvents: 1, publishedRevisions: 1 });
        expect((await foldRepo2.read({ limit: 10 })).map((r) => (r.event as { title: string }).title)).toEqual([
          'Live Committed Marker Lost',
        ]);
        expect(outboxRows).toEqual([]);
        expect(foldCol.create).toHaveBeenCalledTimes(1);
        await agg2.onModuleDestroy();
      }

      // 2. Codex P1-2: Concurrent compaction fences out paused Replica A at both pre-publish and pre-staging checkpoints so Fold never records [2, 3, 1].
      {
        const { outboxRows, foldCol, dbService } = makeFullDb();
        const repoA = new GlobalEventRepository(dbService as never);
        const repoB = new GlobalEventRepository(dbService as never);
        await repoA.onModuleInit();
        await repoB.onModuleInit();
        const foldA = new FoldJournalRepository(dbService as never);
        const foldB = new FoldJournalRepository(dbService as never);
        await foldA.onModuleInit();
        await foldB.onModuleInit();
        for (let i = 1; i <= 1000; i += 1) {
          await repoB.upsertEvent(mkEvent('cf-r58-fence', baseMs + i * 10, { title: `title ${i}` }));
        }

        // 2a. Pre-publish fence (Replica A still owns FoldJournalCursor while paused inside foldCol.create).
        const origFoldCreate = foldCol.create.getMockImplementation()!;
        let pausedRev1 = false;
        let hitRev1!: () => void;
        let releaseRev1!: () => void;
        const rev1Paused = new Promise<void>((r) => {
          hitRev1 = r;
        });
        const resumeRev1 = new Promise<void>((r) => {
          releaseRev1 = r;
        });
        foldCol.create.mockImplementation(async (doc: Record<string, unknown>) => {
          const ev = doc['event'] as { title?: string } | undefined;
          if (!pausedRev1 && ev?.title === 'title 1') {
            pausedRev1 = true;
            hitRev1();
            await resumeRev1;
          }
          return origFoldCreate(doc);
        });

        const aggA = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repoA as never, foldA, [], undefined, []);
        const aggB = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repoB as never, foldB, [], undefined, []);
        const drainA = aggA.drainPendingFoldOutbox();
        await rev1Paused;

        // Replica B writes rev 1001 -> compacts rev 1 and bumps drainLeaseEpoch without touching FoldJournalCursor.
        await repoB.upsertEvent(mkEvent('cf-r58-fence', baseMs + 10_010, { title: 'title 1001' }));
        releaseRev1();
        await drainA;

        await (aggB as unknown as { drainPendingFoldRevisions: (id: string, seq: number) => Promise<number> }).drainPendingFoldRevisions('cf-r58-fence', 3);
        const titles = (await foldB.read({ limit: 20 })).map((r) => (r.event as { title: string }).title);
        expect(titles).toEqual(['title 2', 'title 3']);
        expect(outboxRows.find((r) => r['seq'] === 4)?.['attemptCount']).toBe(0);
        await aggA.onModuleDestroy();
        await aggB.onModuleDestroy();
      }
      {
        const { outboxRows, dbService } = makeFullDb();
        const repoA = new GlobalEventRepository(dbService as never);
        const repoB = new GlobalEventRepository(dbService as never);
        await repoA.onModuleInit();
        await repoB.onModuleInit();
        const foldA = new FoldJournalRepository(dbService as never);
        const foldB = new FoldJournalRepository(dbService as never);
        await foldA.onModuleInit();
        await foldB.onModuleInit();
        for (let i = 1; i <= 1000; i += 1) {
          await repoB.upsertEvent(mkEvent('cf-r58-fence-pre', baseMs + i * 10, { title: `title ${i}` }));
        }

        // 2b. Pre-staging fence (Replica A pauses before foldA.appendChecked so Replica B publishes 2 & 3 first).
        const origAppendChecked = foldA.appendChecked.bind(foldA);
        let pausedPre = false;
        let hitPre!: () => void;
        let releasePre!: () => void;
        const prePaused = new Promise<void>((r) => {
          hitPre = r;
        });
        const resumePre = new Promise<void>((r) => {
          releasePre = r;
        });
        jest.spyOn(foldA, 'appendChecked').mockImplementation(async (events, options) => {
          if (!pausedPre && (events[0] as { title?: string } | undefined)?.title === 'title 1') {
            pausedPre = true;
            hitPre();
            await resumePre;
          }
          return origAppendChecked(events, options);
        });

        const aggA = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repoA as never, foldA, [], undefined, []);
        const aggB = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repoB as never, foldB, [], undefined, []);
        const drainA = aggA.drainPendingFoldOutbox();
        await prePaused;

        await repoB.upsertEvent(mkEvent('cf-r58-fence-pre', baseMs + 10_010, { title: 'title 1001' }));
        await (aggB as unknown as { drainPendingFoldRevisions: (id: string, seq: number) => Promise<number> }).drainPendingFoldRevisions('cf-r58-fence-pre', 3);
        releasePre();
        await drainA;

        const titlesPre = (await foldB.read({ limit: 20 })).map((r) => (r.event as { title: string }).title);
        expect(titlesPre).toEqual(['title 2', 'title 3']);
        expect(outboxRows.find((r) => r['eventId'] === 'cf-r58-fence-pre' && r['seq'] === 4)?.['attemptCount']).toBe(0);
        await aggA.onModuleDestroy();
        await aggB.onModuleDestroy();
      }

      // 3. Codex P1-3: Failed intermediate live write B in A -> fail(B) -> C is abandoned and never published.
      {
        const { eventCol, dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);

        await agg.ingestExternalEvents([mkEvent('cf-r58-abc', baseMs, { title: 'A' })]);
        eventCol.updateMany.mockRejectedValueOnce(new Error('live write failed for B'));
        const resB = await agg.ingestExternalEvents([mkEvent('cf-r58-abc', baseMs + 60_000, { title: 'B' })]);
        expect(resB.failedEventIds).toEqual(['cf-r58-abc']);
        await agg.ingestExternalEvents([mkEvent('cf-r58-abc', baseMs + 120_000, { title: 'C' })]);
        await agg.drainPendingFoldOutbox();

        const foldTitles = (await foldRepo.read({ limit: 20 }))
          .filter((r) => r.eventId.includes('cf-r58-abc'))
          .map((r) => (r.event as { title: string }).title);
        expect(foldTitles).toEqual(['A', 'C']);
        await agg.onModuleDestroy();
      }

      // 4. Codex P1-4 & Claude P2-2: 260 x 32 KiB revisions keep closure slim (< 2 KiB) and each outbox doc < 100 KiB under real BSON.
      {
        const { closures, outboxRows, dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const bigBlob = 'x'.repeat(32 * 1024);
        for (let i = 1; i <= 260; i += 1) {
          await repo.upsertEvent(
            mkEvent('cf-r58-bson', baseMs + i * 1000, {
              title: `Big ${i}`,
              metadata: { ongoing: true, blob: bigBlob },
            }),
          );
        }
        await repo.upsertEvent(
          mkEvent('cf-r58-bson', baseMs + 300_000, {
            title: 'Big Closed',
            metadata: { ongoing: false, endDate: tEndIso, blob: bigBlob },
          }),
        );
        const closureBytes = bson.serialize(closures[0]!).byteLength;
        expect(closureBytes).toBeLessThan(2048);
        for (const row of outboxRows) {
          expect(bson.serialize(row).byteLength).toBeLessThan(100 * 1024);
        }
        expect(outboxRows).toHaveLength(261);
      }

      // 5. Codex P2-6, Claude P2-3 & P2-4: Backoff fairness across limit=2 + per-event exception isolation.
      {
        const { outboxRows, foldCol, dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        for (const id of ['cf-r58-fair-1', 'cf-r58-fair-2', 'cf-r58-fair-3']) {
          await repo.upsertEvent(mkEvent(id, baseMs, { title: id }));
        }
        const origFoldCreate = foldCol.create.getMockImplementation()!;
        foldCol.create.mockImplementation(async (doc: Record<string, unknown>) => {
          const eid = String(doc['eventId'] ?? '');
          if (eid.includes('cf-r58-fair-1') || eid.includes('cf-r58-fair-2')) {
            throw new Error('poison event append failure');
          }
          return origFoldCreate(doc);
        });
        const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);
        await agg.drainPendingFoldOutbox(2);
        const sweep2 = await agg.drainPendingFoldOutbox(2);
        expect(sweep2).toEqual({ drainedEvents: 1, publishedRevisions: 1 });
        expect((await foldRepo.read({ limit: 10 })).map((r) => (r.event as { title: string }).title)).toEqual([
          'cf-r58-fair-3',
        ]);

        await repo.upsertEvent(mkEvent('cf-r58-iso-bad', baseMs + 1000, { title: 'iso-bad' }));
        await repo.upsertEvent(mkEvent('cf-r58-iso-ok', baseMs + 2000, { title: 'iso-ok' }));
        const origGetLs = repo.getLifecycleState.bind(repo);
        jest.spyOn(repo, 'getLifecycleState').mockImplementation(async (id: string) => {
          if (id === 'cf-r58-iso-bad') throw new Error('corrupt ledger read');
          return origGetLs(id);
        });
        foldCol.create.mockImplementation(origFoldCreate);
        const sweepIso = await agg.drainPendingFoldOutbox(10);
        expect(sweepIso.drainedEvents).toBeGreaterThanOrEqual(1);
        expect((await foldRepo.read({ limit: 20 })).some((r) => r.eventId.includes('cf-r58-iso-ok'))).toBe(true);
        expect(Number(outboxRows.find((r) => r['eventId'] === 'cf-r58-iso-bad')?.['attemptCount'] ?? 0)).toBeGreaterThanOrEqual(1);
        await agg.onModuleDestroy();
      }

      // 6. Codex P2-7: Provenance-free USGS first-revision recovers after restart without redelivery.
      {
        const { outboxRows, foldCol, dbService } = makeFullDb();
        const repo1 = new GlobalEventRepository(dbService as never);
        await repo1.onModuleInit();
        const fold1 = new FoldJournalRepository(dbService as never);
        await fold1.onModuleInit();
        const origFoldCreate = foldCol.create.getMockImplementation()!;
        foldCol.create.mockRejectedValueOnce(new Error('fold down on first usgs'));
        const agg1 = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo1 as never, fold1, [], undefined, []);
        await agg1.ingestExternalEvents([
          {
            id: 'usgs-r58-restart',
            source: 'USGS',
            category: 'environmental',
            severity: 'medium',
            title: 'M5.2 Restart Recovery Quake',
            description: 'USGS event without provenance',
            timestamp: tStartIso,
            location: { lat: 35, lng: 139, label: 'Tokyo' },
            magnitude: 0.5,
            metadata: {},
            expiresAt: ttlIso,
          },
        ]);
        await agg1.onModuleDestroy();
        expect(outboxRows[0]!['attemptCount']).toBe(1);
        outboxRows[0]!['nextAttemptAt'] = new Date(0);

        foldCol.create.mockImplementation(origFoldCreate);
        const repo2 = new GlobalEventRepository(dbService as never);
        await repo2.onModuleInit();
        const fold2 = new FoldJournalRepository(dbService as never);
        await fold2.onModuleInit();
        const agg2 = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo2 as never, fold2, [], undefined, []);
        const recovered = await agg2.drainPendingFoldOutbox();
        expect(recovered).toEqual({ drainedEvents: 1, publishedRevisions: 1 });
        expect((await fold2.read({ limit: 10 })).some((r) => r.eventId.includes('usgs-r58-restart'))).toBe(true);
        await agg2.onModuleDestroy();
      }

      // 7. Claude P2-1: Post-TTL closure is NOT dropped as a cross-source content duplicate.
      {
        const { docs, closures, dbService } = makeFullDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);

        await agg.ingestExternalEvents([
          mkEvent('net-r58-postttl-dedup', baseMs, {
            title: 'Major internet outage affecting Iran routing',
            location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
            metadata: { ongoing: true },
          }),
        ]);
        docs.length = 0;

        await agg.ingestExternalEvents([
          mkEvent('ioda-r58-similar', baseMs + 30_000, {
            source: 'IODA',
            title: 'Major internet outage affecting Iran routing',
            location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
            metadata: { ongoing: true },
          }),
        ]);

        const closeRes = await agg.ingestExternalEvents([
          mkEvent('net-r58-postttl-dedup', baseMs + 60_000, {
            title: 'Major internet outage affecting Iran routing',
            location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
            metadata: { ongoing: false, endDate: tEndIso },
          }),
        ]);
        expect(closeRes.accepted).toBe(1);
        expect(closures.find((c) => c['eventId'] === 'net-r58-postttl-dedup')?.['closed']).toBe(true);
        const dedupFold = (await foldRepo.read({ limit: 20 })).filter((r) =>
          r.eventId.includes('net-r58-postttl-dedup'),
        );
        expect(dedupFold).toHaveLength(2);
        await agg.onModuleDestroy();
      }
    });

    it('handles R59 abandoned tip retry, schema-valid gap repair, pre-ledger bootstrap order, stale staging race, orphan cleanup, projected/paged recovery, derived metadata stripping, exact numeric fingerprints, and cross-ID dedup parity', async () => {
      const OutboxValidator =
        mongoose.models['GlobalEventFoldOutboxValidate'] ||
        mongoose.model('GlobalEventFoldOutboxValidate', GlobalEventFoldOutboxModel);
      const validateOutboxDoc = (doc: Record<string, unknown>) => {
        const rest = { ...doc };
        delete rest['_id'];
        const err = new OutboxValidator(rest).validateSync();
        if (err) throw err;
      };
      const makeValidatedDb = () => {
        const docs: Array<Record<string, unknown>> = [];
        const closures: Array<Record<string, unknown>> = [];
        const outboxRows: Array<Record<string, unknown>> = [];
        const foldRows: Array<Record<string, unknown>> = [];
        const foldCursors: Array<Record<string, unknown>> = [];
        let nextId = 1;
        const matchFilter = (row: Record<string, unknown>, filter: Record<string, unknown>): boolean => {
          for (const [k, cond] of Object.entries(filter)) {
            if (k === '$or' && Array.isArray(cond)) {
              if (!cond.some((sub) => matchFilter(row, sub as Record<string, unknown>))) return false;
              continue;
            }
            const val = k.includes('.')
              ? k.split('.').reduce<unknown>((acc, p) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[p] : undefined), row)
              : row[k];
            if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
              const c = cond as Record<string, unknown>;
              if ('$in' in c && Array.isArray(c['$in'])) {
                const ok = c['$in'].some((item) =>
                  item === null ? val === null || val === undefined : val === item,
                );
                if (!ok) return false;
              }
              if ('$nin' in c && Array.isArray(c['$nin'])) {
                const bad = c['$nin'].some((item) =>
                  item === null ? val === null || val === undefined : val === item,
                );
                if (bad) return false;
              }
              if ('$ne' in c && val === c['$ne']) return false;
              if ('$gt' in c) {
                const cmp = c['$gt'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a > b : String(a ?? '') > String(b ?? ''))) return false;
              }
              if ('$gte' in c) {
                const cmp = c['$gte'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a >= b : String(a ?? '') >= String(b ?? ''))) return false;
              }
              if ('$lt' in c) {
                const cmp = c['$lt'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a < b : String(a ?? '') < String(b ?? ''))) return false;
              }
              if ('$lte' in c) {
                const cmp = c['$lte'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a <= b : String(a ?? '') <= String(b ?? ''))) return false;
              }
              continue;
            }
            if (cond === null) {
              if (val !== null && val !== undefined) return false;
            } else if (cond instanceof Date) {
              if (!(val instanceof Date) || val.getTime() !== cond.getTime()) return false;
            } else if (val !== cond) {
              return false;
            }
          }
          return true;
        };
        const makeCol = (
          rows: Array<Record<string, unknown>>,
          uniqueField?: string,
          validate?: (doc: Record<string, unknown>) => void,
        ) => ({
          findOne: jest.fn(async (filter: Record<string, unknown>) => {
            const hit = rows.find((r) => matchFilter(r, filter));
            return hit ? { ...hit } : null;
          }),
          create: jest.fn(async (doc: Record<string, unknown>) => {
            if (uniqueField && rows.some((r) => r[uniqueField] === doc[uniqueField])) {
              throw Object.assign(new Error(`E11000 duplicate key on ${uniqueField}`), { code: 11000 });
            }
            const created = { _id: `r59-${nextId++}`, createdAt: new Date(), ...doc };
            if (validate) validate(created);
            rows.push(created);
            return { ...created };
          }),
          createMany: jest.fn(async (items: Array<Record<string, unknown>>) => items),
          updateById: jest.fn(async (id: string, doc: Record<string, unknown>) => {
            const idx = rows.findIndex((r) => r['_id'] === id);
            if (idx === -1) return null;
            const merged = { ...rows[idx], ...doc };
            if (validate) validate(merged);
            rows[idx] = merged;
            return { ...merged };
          }),
          updateMany: jest.fn(async (filter: Record<string, unknown>, doc: Record<string, unknown>) => {
            let modified = 0;
            for (let i = 0; i < rows.length; i += 1) {
              if (!matchFilter(rows[i]!, filter)) continue;
              const merged = { ...rows[i], ...doc };
              if (validate) validate(merged);
              rows[i] = merged;
              modified += 1;
            }
            return modified;
          }),
          deleteMany: jest.fn(async (filter: Record<string, unknown>) => {
            let deleted = 0;
            for (let i = rows.length - 1; i >= 0; i -= 1) {
              if (!matchFilter(rows[i]!, filter)) continue;
              rows.splice(i, 1);
              deleted += 1;
            }
            return deleted;
          }),
          find: jest.fn(
            async (
              filter: Record<string, unknown>,
              opts?: { limit?: number; sort?: Record<string, number>; projection?: Record<string, 0 | 1> },
            ) => {
              let res = rows.filter((r) => matchFilter(r, filter));
              if (opts?.sort) {
                const keys = Object.entries(opts.sort);
                res = [...res].sort((a, b) => {
                  for (const [k, dir] of keys) {
                    const av = a[k] instanceof Date ? (a[k] as Date).getTime() : a[k];
                    const bv = b[k] instanceof Date ? (b[k] as Date).getTime() : b[k];
                    if (av === bv) continue;
                    const lt = typeof av === 'number' && typeof bv === 'number' ? av < bv : String(av ?? '') < String(bv ?? '');
                    return (lt ? -1 : 1) * dir;
                  }
                  return 0;
                });
              }
              if (typeof opts?.limit === 'number') res = res.slice(0, opts.limit);
              return res.map((r) => {
                if (!opts?.projection) return { ...r };
                const projected: Record<string, unknown> = { _id: r['_id'] };
                for (const [pk, flag] of Object.entries(opts.projection)) {
                  if (flag !== 1) continue;
                  if (!pk.includes('.')) {
                    if (pk in r) projected[pk] = r[pk];
                    continue;
                  }
                  const parts = pk.split('.');
                  let src: unknown = r;
                  for (const part of parts) {
                    if (src && typeof src === 'object') {
                      src = (src as Record<string, unknown>)[part];
                    } else {
                      src = undefined;
                      break;
                    }
                  }
                  if (src !== undefined) {
                    let dst: Record<string, unknown> = projected;
                    for (let pi = 0; pi < parts.length - 1; pi += 1) {
                      const part = parts[pi]!;
                      if (!dst[part] || typeof dst[part] !== 'object' || Array.isArray(dst[part])) {
                        dst[part] = {};
                      }
                      dst = dst[part] as Record<string, unknown>;
                    }
                    dst[parts[parts.length - 1]!] = src;
                  }
                }
                return projected;
              });
            },
          ),
        });
        const eventCol = makeCol(docs, 'eventId');
        const closureCol = makeCol(closures, 'eventId');
        const outboxCol = makeCol(outboxRows, 'outboxKey', validateOutboxDoc);
        const foldCol = makeCol(foldRows, 'eventId');
        const foldCursorCol = makeCol(foldCursors, 'key');
        const noopCol = makeCol([]);
        const dbService = {
          registerModel: jest.fn(),
          getRepository: jest.fn((name: string) => {
            if (name === 'GlobalEvent') return eventCol;
            if (name === 'GlobalEventClosure') return closureCol;
            if (name === 'GlobalEventFoldOutbox') return outboxCol;
            if (name === 'FoldJournal') return foldCol;
            if (name === 'FoldJournalCursor') return foldCursorCol;
            return noopCol;
          }),
        };
        return { docs, closures, outboxRows, foldRows, foldCursors, eventCol, closureCol, outboxCol, foldCol, foldCursorCol, dbService };
      };

      const baseMs = Date.now();
      const ttlIso = new Date(baseMs + 7 * 24 * 60 * 60 * 1000).toISOString();
      const tStartIso = new Date(baseMs - 2 * 60 * 60 * 1000).toISOString();
      const tEndIso = new Date(baseMs - 60 * 60 * 1000).toISOString();
      const mkEvent = (id: string, ingMs: number, overrides: Record<string, unknown> = {}) => ({
        id,
        source: 'Cloudflare Radar',
        category: 'network' as const,
        severity: 'high' as const,
        title: 'Outage IR',
        description: 'Network outage in Iran',
        timestamp: tStartIso,
        location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
        magnitude: 0.8,
        expiresAt: ttlIso,
        metadata: { ongoing: true },
        provenance: {
          sourceTier: 'tier-1' as const,
          observationType: 'sensor' as const,
          observedAt: tStartIso,
          ingestedAt: new Date(ingMs).toISOString(),
          degradedMode: false,
        },
        ...overrides,
      });

      // 1. Codex P1-1 & Claude P1-2: Delayed retry (>60s after abandonment) on first-create AND closure failures allocates fresh seq and publishes to Fold.
      {
        const { docs, closures, outboxRows, eventCol, dbService } = makeValidatedDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);

        // 1a. First-create failure -> abandoned after 60s -> retried with identical content.
        eventCol.create.mockRejectedValueOnce(new Error('live create failed'));
        expect((await agg.ingestExternalEvents([mkEvent('cf-r59-create', baseMs, { title: 'Outage Create' })])).failedEventIds).toEqual(['cf-r59-create']);
        outboxRows[0]!['createdAt'] = new Date(baseMs - 120_000);
        await agg.drainPendingFoldOutbox();
        expect(closures.find((c) => c['eventId'] === 'cf-r59-create')?.['foldPublishedSeq']).toBe(1);
        expect(closures.find((c) => c['eventId'] === 'cf-r59-create')?.['lastAbandonedSeq']).toBe(1);
        expect(await foldRepo.read({ limit: 10 })).toHaveLength(0);

        const retryCreate = await agg.ingestExternalEvents([mkEvent('cf-r59-create', baseMs, { title: 'Outage Create' })]);
        expect(retryCreate.accepted).toBe(1);
        expect(docs.find((d) => d['eventId'] === 'cf-r59-create')?.['revisionSeq']).toBe(2);
        const foldAfterCreate = (await foldRepo.read({ limit: 10 })).filter((r) => r.eventId.includes('cf-r59-create'));
        expect(foldAfterCreate.map((r) => (r.event as { title: string }).title)).toEqual(['Outage Create']);

        // 1b. Closure update failure -> abandoned after 60s -> retried with identical closed content.
        await agg.ingestExternalEvents([mkEvent('cf-r59-close', baseMs, { title: 'Open Close' })]);
        eventCol.updateMany.mockRejectedValueOnce(new Error('live close failed'));
        expect(
          (await agg.ingestExternalEvents([mkEvent('cf-r59-close', baseMs + 10_000, { title: 'Ended Close', metadata: { ongoing: false, endDate: tEndIso } })])).failedEventIds,
        ).toEqual(['cf-r59-close']);
        const staleCloseRow = outboxRows.find((r) => r['eventId'] === 'cf-r59-close' && r['seq'] === 2)!;
        staleCloseRow['createdAt'] = new Date(baseMs - 120_000);
        await agg.drainPendingFoldOutbox();
        expect(closures.find((c) => c['eventId'] === 'cf-r59-close')?.['lastAbandonedSeq']).toBe(2);

        const retryClose = await agg.ingestExternalEvents([
          mkEvent('cf-r59-close', baseMs + 10_000, { title: 'Ended Close', metadata: { ongoing: false, endDate: tEndIso } }),
        ]);
        expect(retryClose.accepted).toBe(1);
        expect(docs.find((d) => d['eventId'] === 'cf-r59-close')?.['revisionSeq']).toBe(3);
        const foldAfterClose = (await foldRepo.read({ limit: 10 }))
          .filter((r) => r.eventId.includes('cf-r59-close'))
          .map((r) => (r.event as { title: string }).title);
        expect(foldAfterClose).toEqual(['Open Close', 'Ended Close']);
        await agg.onModuleDestroy();
      }

      // 2. Codex P1-2 & Claude P1-1: Missing outbox row gap repairs with schema-valid placeholder, publishes [A, C, D], and defers in-flight gaps so healthy events are never starved.
      {
        const { closures, outboxRows, outboxCol, dbService } = makeValidatedDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);

        await repo.upsertEvent(mkEvent('cf-r59-gap', baseMs, { title: 'A' }));
        const origOutboxCreate = outboxCol.create.getMockImplementation()!;
        outboxCol.create.mockRejectedValueOnce(new Error('outbox insert failed for B'));
        await expect(repo.upsertEvent(mkEvent('cf-r59-gap', baseMs + 10_000, { title: 'B' }))).rejects.toThrow('outbox insert failed for B');
        await repo.upsertEvent(mkEvent('cf-r59-gap', baseMs + 20_000, { title: 'C' }));
        await repo.upsertEvent(mkEvent('cf-r59-gap', baseMs + 30_000, { title: 'D' }));
        outboxCol.create.mockImplementation(origOutboxCreate);

        const sweep = await agg.drainPendingFoldOutbox();
        expect(sweep.publishedRevisions).toBe(3);
        const gapTitles = (await foldRepo.read({ limit: 20 }))
          .filter((r) => r.eventId.includes('cf-r59-gap'))
          .map((r) => (r.event as { title: string }).title);
        expect(gapTitles).toEqual(['A', 'C', 'D']);

        // In-flight gap (where live is still missing and next row is fresh) defers so healthy event still drains.
        for (let i = 0; i < 60; i += 1) {
          const gid = `cf-r59-inflight-gap-${i}`;
          await repo.upsertEvent(mkEvent(gid, baseMs, { title: `G${i}` }));
          const idx = outboxRows.findIndex((r) => r['eventId'] === gid && r['seq'] === 1);
          if (idx >= 0) outboxRows.splice(idx, 1);
        }
        await repo.upsertEvent(mkEvent('cf-r59-healthy', baseMs + 50_000, { title: 'Healthy' }));
        const gapSpy = jest.spyOn(repo, 'reconcileOutboxGap').mockResolvedValue('in_flight');
        for (let i = 0; i < 60; i += 1) {
          const gid = `cf-r59-inflight-gap-${i}`;
          const ledger = closures.find((c) => c['eventId'] === gid);
          if (ledger) ledger['revisionSeq'] = 2;
          await outboxCol.create({
            outboxKey: `${gid}#2`,
            eventId: gid,
            seq: 2,
            fingerprint: 'a'.repeat(64),
            emitTs: baseMs,
            event: mkEvent(gid, baseMs),
            status: 'committed',
            attemptCount: 0,
            nextAttemptAt: new Date(baseMs - 10_000),
          });
        }
        await agg.drainPendingFoldOutbox(50);
        await agg.drainPendingFoldOutbox(50);
        expect(gapSpy).toHaveBeenCalled();
        expect((await foldRepo.read({ limit: 50 })).some((r) => r.eventId.includes('cf-r59-healthy'))).toBe(true);
        await agg.onModuleDestroy();
      }

      // 3. Claude P2-3: Pre-ledger bootstrap stages prevSeq BEFORE creating ledger.
      {
        const { docs, closures, outboxRows, outboxCol, dbService } = makeValidatedDb();
        docs.push({
          _id: 'legacy-1',
          eventId: 'cf-r59-boot',
          source: 'Cloudflare Radar',
          category: 'network',
          severity: 'high',
          title: 'Legacy V1',
          description: 'Legacy',
          timestamp: new Date(tStartIso),
          ongoing: true,
          endTimestamp: null,
          revisionSeq: 1,
          location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
          magnitude: 0.8,
          metadata: { ongoing: true },
          expiresAt: new Date(ttlIso),
          provenance: { sourceTier: 'tier-1', observationType: 'sensor', observedAt: tStartIso, ingestedAt: new Date(baseMs).toISOString(), degradedMode: false },
          createdAt: new Date(baseMs),
        });
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        outboxCol.create.mockRejectedValueOnce(new Error('bootstrap stage failed'));
        await expect(repo.upsertEvent(mkEvent('cf-r59-boot', baseMs + 10_000, { title: 'V2' }))).rejects.toThrow('bootstrap stage failed');
        expect(closures.find((c) => c['eventId'] === 'cf-r59-boot')).toBeUndefined();
        expect(outboxRows.filter((r) => r['eventId'] === 'cf-r59-boot')).toHaveLength(0);
      }

      // 4. Codex P1-3: Stale staging snapshot race rereads durable row and never skips committed B.
      {
        const { docs, closures, outboxRows, outboxCol, dbService } = makeValidatedDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        await repo.upsertEvent(mkEvent('cf-r59-race', baseMs, { title: 'A' }));
        const origUpd = outboxCol.updateMany.getMockImplementation()!;
        outboxCol.updateMany.mockResolvedValue(0);
        await expect(
          repo.upsertEvent(mkEvent('cf-r59-race', baseMs + 10_000, { title: 'B' })),
        ).rejects.toThrow(/Failed to promote outbox row/);
        outboxCol.updateMany.mockImplementation(origUpd);
        const staleSnapshotB = { ...(outboxRows.find((r) => r['seq'] === 2)!) };
        expect(staleSnapshotB['status']).toBe('staging');
        // Replica B promotes B to committed and advances live to C.
        await repo.upsertEvent(mkEvent('cf-r59-race', baseMs + 20_000, { title: 'C' }));
        expect(outboxRows.find((r) => r['seq'] === 2)?.['status']).toBe('committed');
        expect(docs[0]?.['revisionSeq']).toBe(3);
        const reconciled = await repo.reconcileStagingOutboxRow('cf-r59-race', staleSnapshotB as never);
        expect(reconciled).toBe('committed');
        expect(closures[0]?.['foldPublishedSeq']).toBe(0);
      }

      // 5. Codex P1-4: Orphaned outbox rows covered by watermark are cleaned up before early return and do not starve newer events.
      {
        const { outboxRows, outboxCol, dbService } = makeValidatedDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);

        for (let i = 0; i < 60; i += 1) {
          const oid = `cf-r59-orphan-${String(i).padStart(2, '0')}`;
          await repo.upsertEvent(mkEvent(oid, baseMs + i, { title: oid }));
          await repo.markFoldPublished(oid, 1);
          // Re-inject orphan row left behind by failed post-publish deletion.
          await outboxCol.create({
            outboxKey: `${oid}#1`,
            eventId: oid,
            seq: 1,
            fingerprint: 'b'.repeat(64),
            emitTs: baseMs + i,
            event: mkEvent(oid, baseMs + i),
            status: 'committed',
            attemptCount: 0,
            nextAttemptAt: new Date(baseMs - 60_000 + i),
          });
        }
        await repo.upsertEvent(mkEvent('cf-r59-new-pending', baseMs + 1000, { title: 'New Pending' }));
        await agg.drainPendingFoldOutbox(50);
        await agg.drainPendingFoldOutbox(50);
        expect(outboxRows.filter((r) => String(r['eventId']).startsWith('cf-r59-orphan-'))).toHaveLength(0);
        expect((await foldRepo.read({ limit: 10 })).some((r) => r.eventId.includes('cf-r59-new-pending'))).toBe(true);
        await agg.onModuleDestroy();
      }

      // 6. Codex P2-5 & Claude P2-6: Projected compaction, O(1) retry backoff, lightweight lifecycle reads, and bounded paged draining.
      {
        const { outboxCol, dbService } = makeValidatedDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);

        for (let i = 1; i <= 30; i += 1) {
          await repo.upsertEvent(mkEvent('cf-r59-paged', baseMs + i * 1000, { title: `P${i}` }));
        }
        const getLsSpy = jest.spyOn(repo, 'getLifecycleState');
        const getRowsSpy = jest.spyOn(repo, 'getPendingFoldOutboxIndex');
        const res = await agg.drainPendingFoldOutbox();
        expect(res).toEqual({ drainedEvents: 1, publishedRevisions: 30 });
        expect(getLsSpy).toHaveBeenCalledWith('cf-r59-paged', { includeSnapshots: false });
        expect(getRowsSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
        for (const call of getRowsSpy.mock.calls) {
          expect(call[2]?.limit).toBeLessThanOrEqual(25);
        }

        // Compaction uses projection { seq: 1, outboxKey: 1 } and deferFoldOutboxRetry uses limit: 1 + single updateMany.
        outboxCol.find.mockClear();
        outboxCol.updateMany.mockClear();
        await repo.upsertEvent(mkEvent('cf-r59-backoff', baseMs, { title: 'B1' }));
        await repo.upsertEvent(mkEvent('cf-r59-backoff', baseMs + 1000, { title: 'B2' }));
        outboxCol.find.mockClear();
        outboxCol.updateMany.mockClear();
        await repo.deferFoldOutboxRetry('cf-r59-backoff');
        expect(outboxCol.find).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ limit: 1, projection: expect.objectContaining({ attemptCount: 1 }) }));
        expect(outboxCol.updateMany).toHaveBeenCalledTimes(1);
        await agg.onModuleDestroy();
      }

      // 7. Codex P2-6: Incoming derived metadata (`ongoingStale`, future `ongoingUntil`) is stripped and cannot defeat terminal closure or freshness cap.
      {
        const futureUntil = new Date(baseMs + 30 * 24 * 60 * 60 * 1000).toISOString();
        const staleClosedMeta = normalizeEventLifecycleMetadata(tStartIso, {
          ongoing: true,
          ongoingStale: true,
          ongoingUntil: futureUntil,
          endDate: tEndIso,
          custom: 'ok',
        });
        expect(staleClosedMeta).toEqual({ ongoing: false, endDate: tEndIso, custom: 'ok' });
        const closedWithStale = mkEvent('cf-r59-meta', baseMs, {
          metadata: { ongoing: false, ongoingStale: true, endDate: tEndIso },
        });
        const reopen = mkEvent('cf-r59-meta', baseMs + 60_000, {
          metadata: { ongoing: true, endDate: null },
        });
        expect(shouldAcceptEventRevision(closedWithStale, reopen, true)).toBe(false);
        const cappedUntil = resolveOngoingEventUntilMs({
          metadata: { ongoing: true, ongoingUntil: futureUntil },
          provenance: { ingestedAt: new Date(baseMs).toISOString() },
          expiresAt: ttlIso,
        });
        expect(cappedUntil).toBe(baseMs + 24 * 60 * 60 * 1000);
      }

      // 8. Codex P2-7: Exact numeric precision parity between fingerprint, ledger allocation, and live equality.
      {
        const { docs, closures, outboxRows, dbService } = makeValidatedDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        await repo.upsertEvent(mkEvent('cf-r59-prec', baseMs, { magnitude: 0.2, location: { lat: 32.0, lng: 53.0, label: 'Iran', countryCode: 'IR' } }));
        const updMag = await repo.upsertEvent(mkEvent('cf-r59-prec', baseMs + 1000, { magnitude: 0.20001, location: { lat: 32.0, lng: 53.0, label: 'Iran', countryCode: 'IR' } }));
        expect(updMag.contentChanged).toBe(true);
        expect(updMag.revisionSeq).toBe(2);
        const updLat = await repo.upsertEvent(mkEvent('cf-r59-prec', baseMs + 2000, { magnitude: 0.20001, location: { lat: 32.00001, lng: 53.0, label: 'Iran', countryCode: 'IR' } }));
        expect(updLat.contentChanged).toBe(true);
        expect(updLat.revisionSeq).toBe(3);
        expect(docs[0]?.['revisionSeq']).toBe(3);
        expect(closures[0]?.['revisionSeq']).toBe(3);
        expect(outboxRows.filter((r) => r['eventId'] === 'cf-r59-prec')).toHaveLength(3);
      }

      // 9. Codex P2-8: Cross-ID sidecar dedup never compares revisionSeq across distinct durable IDs.
      {
        const { dbService } = makeValidatedDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const olderHighSeq = mkEvent('sidecar:node-a:ev1', baseMs, {
          revisionSeq: 5,
          metadata: { ongoing: true, sourceEventId: 'ev1' },
        });
        const newerLowSeq = mkEvent('sidecar:node-b:ev1', baseMs + 60_000, {
          revisionSeq: 1,
          metadata: { ongoing: true, sourceEventId: 'ev1' },
        });
        expect(shouldPreferCrossIdDuplicateEvent(olderHighSeq, newerLowSeq)).toBe(true);
        expect(shouldAcceptEventRevision(olderHighSeq, newerLowSeq, true)).toBe(true);
        await repo.upsertEvent(olderHighSeq);
        await repo.upsertEvent(newerLowSeq);
        const recent = await repo.getRecentEvents({ limit: 10 });
        expect(recent.filter((e) => e.title === 'Outage IR').map((e) => e.id)).toEqual(['sidecar:node-b:ev1']);
      }
    });

    it('fences stalled writes, keeps rejected revisionSeq live-authoritative, pre-validates BSON and sidecar sizes, repairs missing-ledger orphans, and pages outbox by projected UTF-8 byte budget', async () => {
      const baseMs = Date.now() - 2 * 60 * 60 * 1000;
      const tStartIso = new Date(baseMs).toISOString();
      const tEndIso = new Date(baseMs + 30 * 60 * 1000).toISOString();
      const ttlIso = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

      const mkEvent = (id: string, ingestedMs: number, overrides: Record<string, unknown> = {}) => ({
        id,
        source: 'IODA',
        category: 'network' as const,
        severity: 'high' as const,
        title: 'Outage IR',
        description: 'BGP drop',
        timestamp: tStartIso,
        expiresAt: ttlIso,
        magnitude: 0.8,
        location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
        metadata: { ongoing: true, endDate: null },
        provenance: {
          sourceTier: 'tier-2' as const,
          observationType: 'sensor' as const,
          observedAt: tStartIso,
          ingestedAt: new Date(ingestedMs).toISOString(),
          degradedMode: false,
        },
        ...overrides,
      });

      const OutboxValidator =
        mongoose.models['GlobalEventFoldOutboxValidate'] ||
        mongoose.model('GlobalEventFoldOutboxValidate', GlobalEventFoldOutboxModel);
      const validateOutboxDoc = (doc: Record<string, unknown>) => {
        const rest = { ...doc };
        delete rest['_id'];
        const err = new OutboxValidator(rest).validateSync();
        if (err) throw err;
      };

      const makeValidatedDb = () => {
        const docs: Array<Record<string, unknown>> = [];
        const closures: Array<Record<string, unknown>> = [];
        const outboxRows: Array<Record<string, unknown>> = [];
        const foldRows: Array<Record<string, unknown>> = [];
        const foldCursors: Array<Record<string, unknown>> = [];
        let nextId = 1;
        const matchFilter = (row: Record<string, unknown>, filter: Record<string, unknown>): boolean => {
          for (const [k, cond] of Object.entries(filter)) {
            if (k === '$or' && Array.isArray(cond)) {
              if (!cond.some((sub) => matchFilter(row, sub as Record<string, unknown>))) return false;
              continue;
            }
            const val = k.includes('.')
              ? k.split('.').reduce<unknown>((acc, p) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[p] : undefined), row)
              : row[k];
            if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
              const c = cond as Record<string, unknown>;
              if ('$in' in c && Array.isArray(c['$in'])) {
                const ok = c['$in'].some((item) =>
                  item === null ? val === null || val === undefined : val === item,
                );
                if (!ok) return false;
              }
              if ('$nin' in c && Array.isArray(c['$nin'])) {
                const bad = c['$nin'].some((item) =>
                  item === null ? val === null || val === undefined : val === item,
                );
                if (bad) return false;
              }
              if ('$ne' in c && val === c['$ne']) return false;
              if ('$gt' in c) {
                const cmp = c['$gt'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a > b : String(a ?? '') > String(b ?? ''))) return false;
              }
              if ('$gte' in c) {
                const cmp = c['$gte'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a >= b : String(a ?? '') >= String(b ?? ''))) return false;
              }
              if ('$lt' in c) {
                const cmp = c['$lt'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a < b : String(a ?? '') < String(b ?? ''))) return false;
              }
              if ('$lte' in c) {
                const cmp = c['$lte'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a <= b : String(a ?? '') <= String(b ?? ''))) return false;
              }
              continue;
            }
            if (cond === null) {
              if (val !== null && val !== undefined) return false;
            } else if (cond instanceof Date) {
              if (!(val instanceof Date) || val.getTime() !== cond.getTime()) return false;
            } else if (val !== cond) {
              return false;
            }
          }
          return true;
        };
        const makeCol = (
          rows: Array<Record<string, unknown>>,
          uniqueField?: string,
          validate?: (doc: Record<string, unknown>) => void,
        ) => ({
          findOne: jest.fn(async (filter: Record<string, unknown>) => {
            const hit = rows.find((r) => matchFilter(r, filter));
            return hit ? { ...hit } : null;
          }),
          create: jest.fn(async (doc: Record<string, unknown>) => {
            if (uniqueField && rows.some((r) => r[uniqueField] === doc[uniqueField])) {
              throw Object.assign(new Error(`E11000 duplicate key on ${uniqueField}`), { code: 11000 });
            }
            const created = { _id: `r60-${nextId++}`, createdAt: new Date(), ...doc };
            if (validate) validate(created);
            rows.push(created);
            return { ...created };
          }),
          createMany: jest.fn(async (items: Array<Record<string, unknown>>) => items),
          updateById: jest.fn(async (id: string, doc: Record<string, unknown>) => {
            const idx = rows.findIndex((r) => r['_id'] === id);
            if (idx === -1) return null;
            const merged = { ...rows[idx], ...doc };
            if (validate) validate(merged);
            rows[idx] = merged;
            return { ...merged };
          }),
          updateMany: jest.fn(async (filter: Record<string, unknown>, doc: Record<string, unknown>) => {
            let modified = 0;
            for (let i = 0; i < rows.length; i += 1) {
              if (!matchFilter(rows[i]!, filter)) continue;
              const merged = { ...rows[i], ...doc };
              if (validate) validate(merged);
              rows[i] = merged;
              modified += 1;
            }
            return modified;
          }),
          deleteMany: jest.fn(async (filter: Record<string, unknown>) => {
            let deleted = 0;
            for (let i = rows.length - 1; i >= 0; i -= 1) {
              if (!matchFilter(rows[i]!, filter)) continue;
              rows.splice(i, 1);
              deleted += 1;
            }
            return deleted;
          }),
          find: jest.fn(
            async (
              filter: Record<string, unknown>,
              opts?: { limit?: number; sort?: Record<string, number>; projection?: Record<string, 0 | 1> },
            ) => {
              let res = rows.filter((r) => matchFilter(r, filter));
              if (opts?.sort) {
                const keys = Object.entries(opts.sort);
                res = [...res].sort((a, b) => {
                  for (const [k, dir] of keys) {
                    const av = a[k] instanceof Date ? (a[k] as Date).getTime() : a[k];
                    const bv = b[k] instanceof Date ? (b[k] as Date).getTime() : b[k];
                    if (av === bv) continue;
                    const lt = typeof av === 'number' && typeof bv === 'number' ? av < bv : String(av ?? '') < String(bv ?? '');
                    return (lt ? -1 : 1) * dir;
                  }
                  return 0;
                });
              }
              if (typeof opts?.limit === 'number') res = res.slice(0, opts.limit);
              return res.map((r) => {
                if (!opts?.projection) return { ...r };
                const projected: Record<string, unknown> = { _id: r['_id'] };
                for (const [pk, flag] of Object.entries(opts.projection)) {
                  if (flag !== 1) continue;
                  if (!pk.includes('.')) {
                    if (pk in r) projected[pk] = r[pk];
                    continue;
                  }
                  const parts = pk.split('.');
                  let src: unknown = r;
                  for (const part of parts) {
                    if (src && typeof src === 'object') {
                      src = (src as Record<string, unknown>)[part];
                    } else {
                      src = undefined;
                      break;
                    }
                  }
                  if (src !== undefined) {
                    let dst: Record<string, unknown> = projected;
                    for (let pi = 0; pi < parts.length - 1; pi += 1) {
                      const part = parts[pi]!;
                      if (!dst[part] || typeof dst[part] !== 'object' || Array.isArray(dst[part])) {
                        dst[part] = {};
                      }
                      dst = dst[part] as Record<string, unknown>;
                    }
                    dst[parts[parts.length - 1]!] = src;
                  }
                }
                return projected;
              });
            },
          ),
        });
        const eventCol = makeCol(docs, 'eventId');
        const closureCol = makeCol(closures, 'eventId');
        const outboxCol = makeCol(outboxRows, 'outboxKey', validateOutboxDoc);
        const foldCol = makeCol(foldRows, 'eventId');
        const foldCursorCol = makeCol(foldCursors, 'key');
        const noopCol = makeCol([]);
        const dbService = {
          registerModel: jest.fn(),
          getRepository: jest.fn((name: string) => {
            if (name === 'GlobalEvent') return eventCol;
            if (name === 'GlobalEventClosure') return closureCol;
            if (name === 'GlobalEventFoldOutbox') return outboxCol;
            if (name === 'FoldJournal') return foldCol;
            if (name === 'FoldJournalCursor') return foldCursorCol;
            return noopCol;
          }),
        };
        return { docs, closures, outboxRows, foldRows, eventCol, closureCol, outboxCol, dbService };
      };

      // 1. Pre-write and post-write fences reallocate fresh seq when sweep abandons a delayed live write.
      {
        const { docs, closures, outboxRows, eventCol, dbService } = makeValidatedDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);

        // Pre-write fence: abandon seq 1 right before repo.create executes.
        const origCreate = eventCol.create.getMockImplementation()!;
        let interceptedPre = false;
        eventCol.create.mockImplementationOnce(async (doc: Record<string, unknown>) => {
          interceptedPre = true;
          return origCreate(doc);
        });
        const origFindOne = eventCol.findOne.getMockImplementation()!;
        let findCount = 0;
        eventCol.findOne.mockImplementation(async (filter: Record<string, unknown>) => {
          const hit = await origFindOne(filter);
          if (filter['eventId'] === 'cf-r60-pre-fence' && ++findCount === 2) {
            // Wait — sweep fires after ledger+outbox staging (right before pre-write check).
          }
          return hit;
        });
        // Abandon deterministically via spy on closureCol.create after staging via hook on outboxCol.create.
        const origOutboxCreate = (dbService.getRepository('GlobalEventFoldOutbox') as ReturnType<typeof makeValidatedDb>['outboxCol']).create;
        const outboxCreateImpl = origOutboxCreate.getMockImplementation()!;
        let preAbandonedOnce = false;
        origOutboxCreate.mockImplementation(async (doc: Record<string, unknown>) => {
          const res = await outboxCreateImpl(doc);
          if (!preAbandonedOnce && doc['outboxKey'] === 'cf-r60-pre-fence#1') {
            preAbandonedOnce = true;
            await repo.markFoldPublished('cf-r60-pre-fence', 1, { abandoned: true });
          }
          return res;
        });
        const resPre = await repo.upsertEvent(mkEvent('cf-r60-pre-fence', baseMs, { title: 'Pre Fence' }));
        expect(resPre.accepted).toBe(true);
        expect(resPre.revisionSeq).toBe(2);
        expect(docs.find((d) => d['eventId'] === 'cf-r60-pre-fence')?.['revisionSeq']).toBe(2);
        expect(outboxRows.some((r) => r['outboxKey'] === 'cf-r60-pre-fence#2' && r['status'] === 'committed')).toBe(true);
        expect(interceptedPre).toBe(true);
        await agg.drainPendingFoldOutbox();
        expect((await foldRepo.read({ limit: 10 })).some((r) => r.eventId.includes('cf-r60-pre-fence'))).toBe(true);

        // Post-write fence: abandon seq 1 during repo.create RTT itself.
        let postAbandonedOnce = false;
        eventCol.create.mockImplementationOnce(async (doc: Record<string, unknown>) => {
          const created = await origCreate(doc);
          if (!postAbandonedOnce && doc['eventId'] === 'cf-r60-post-fence') {
            postAbandonedOnce = true;
            await repo.markFoldPublished('cf-r60-post-fence', 1, { abandoned: true });
          }
          return created;
        });
        const resPost = await repo.upsertEvent(mkEvent('cf-r60-post-fence', baseMs + 1000, { title: 'Post Fence' }));
        expect(resPost.accepted).toBe(true);
        expect(resPost.revisionSeq).toBe(2);
        expect(closures.find((c) => c['eventId'] === 'cf-r60-post-fence')?.['revisionSeq']).toBe(2);
        expect(outboxRows.some((r) => r['outboxKey'] === 'cf-r60-post-fence#2' && r['status'] === 'committed')).toBe(true);

        // reconcileStagingOutboxRow repairs fingerprint mismatch when live.revisionSeq === row.seq instead of abandoning.
        await repo.upsertEvent(mkEvent('cf-r60-fp-repair', baseMs + 2000, { title: 'Repaired Live' }));
        const repairRow = outboxRows.find((r) => r['outboxKey'] === 'cf-r60-fp-repair#1')!;
        repairRow['status'] = 'staging';
        repairRow['fingerprint'] = 'f'.repeat(64);
        repairRow['event'] = { ...mkEvent('cf-r60-fp-repair', baseMs + 2000, { title: 'Stale Staged' }) };
        const recStatus = await repo.reconcileStagingOutboxRow('cf-r60-fp-repair', repairRow as never);
        expect(recStatus).toBe('committed');
        expect((repairRow['event'] as Record<string, unknown>)['title']).toBe('Repaired Live');
        expect(repairRow['fingerprint']).not.toBe('f'.repeat(64));
        await agg.onModuleDestroy();
      }

      // 2. Rejected refresh returns live revisionSeq (not uncommitted ledger seq) and blocks empty-outbox fallback spoofing.
      {
        const { closures, outboxRows, dbService } = makeValidatedDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);

        const ev1 = mkEvent('cf-r60-live-seq', baseMs, { title: 'Rev1' });
        const ev2 = mkEvent('cf-r60-live-seq', baseMs + 20_000, { title: 'Rev2' });
        const ev1Refresh = mkEvent('cf-r60-live-seq', baseMs + 10_000, { title: 'Rev1 Refresh' });
        await repo.upsertEvent(ev1);
        await repo.upsertEvent(ev2);
        // Simulate uncommitted rev 3 allocated on ledger without updating live doc (still rev 2).
        const ledger = closures.find((c) => c['eventId'] === 'cf-r60-live-seq')!;
        ledger['revisionSeq'] = 3;
        ledger['foldPublishedSeq'] = 2;
        ledger['liveCommittedSeq'] = 2;
        const rej = await repo.upsertEvent(ev1Refresh);
        expect(rej.accepted).toBe(false);
        expect(rej.current?.revisionSeq).toBe(2);
        expect(rej.revisionSeq).toBe(2);
        expect(rej.ledgerRevisionSeq).toBe(3);

        // Drain with empty outbox and spoofed fallback rev2@seq3 must NOT emit rev2 under seq 3.
        for (let i = outboxRows.length - 1; i >= 0; i -= 1) {
          if (outboxRows[i]!['eventId'] === 'cf-r60-live-seq') outboxRows.splice(i, 1);
        }
        const broadcasted: Array<{ id: string; revisionSeq?: number }> = [];
        const sub = agg.events$.subscribe((ev) => broadcasted.push({ id: ev.id, revisionSeq: ev.revisionSeq }));
        await agg.ingestExternalEvents([ev1Refresh]);
        await agg.drainPendingFoldOutbox();
        const foldEntries = await foldRepo.read({ limit: 20 });
        expect(foldEntries.some((r) => r.eventId.includes('cf-r60-live-seq:rev:3'))).toBe(false);
        for (const b of broadcasted.filter((x) => x.id === 'cf-r60-live-seq')) {
          expect(b.revisionSeq).toBe(2);
        }
        sub.unsubscribe();
        await agg.onModuleDestroy();
      }

      // 3. Oversized event throws EventPayloadTooLargeError before any ledger/outbox/live mutation; sidecar Zod caps metadata & event size.
      {
        const { eventCol, closureCol, outboxCol, dbService } = makeValidatedDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const huge = mkEvent('cf-r60-oversized', baseMs, {
          metadata: { blob: 'x'.repeat(MAX_PERSISTED_EVENT_BSON_BYTES + 1024) },
        });
        await expect(repo.upsertEvent(huge)).rejects.toBeInstanceOf(EventPayloadTooLargeError);
        expect(closureCol.create).not.toHaveBeenCalled();
        expect(outboxCol.create).not.toHaveBeenCalled();
        expect(eventCol.create).not.toHaveBeenCalled();

        const oversizedMeta = sidecarEventItemSchema.safeParse({
          id: 'sc-huge-meta',
          category: 'network',
          severity: 'high',
          title: 'Oversized metadata',
          timestamp: tStartIso,
          location: { lat: 0, lng: 0, label: 'Origin' },
          metadata: { blob: 'a'.repeat(MAX_SIDECAR_METADATA_BYTES + 100) },
        });
        expect(oversizedMeta.success).toBe(false);

        const oversizedEvent = sidecarEventItemSchema.safeParse({
          id: 'sc-huge-ev',
          category: 'network',
          severity: 'high',
          title: 'Oversized event',
          timestamp: tStartIso,
          location: { lat: 0, lng: 0, label: 'Origin' },
          metadata: { blob: 'a'.repeat(MAX_SIDECAR_EVENT_BYTES) },
        });
        expect(oversizedEvent.success).toBe(false);
      }

      // 4. Orphaned bootstrap outbox rows with missing ledger are bootstrapped (when live exists), deferred (fresh !live), or cleaned (stale !live).
      {
        const { docs, closures, outboxRows, dbService } = makeValidatedDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);

        // Case A: live exists, ledger missing -> bootstraps and drains immediately.
        const liveEv = mkEvent('cf-r60-orphan-live', baseMs, { title: 'Orphan Live' });
        await repo.upsertEvent(liveEv);
        closures.splice(closures.findIndex((c) => c['eventId'] === 'cf-r60-orphan-live'), 1);
        expect(closures.some((c) => c['eventId'] === 'cf-r60-orphan-live')).toBe(false);
        expect(docs.some((d) => d['eventId'] === 'cf-r60-orphan-live')).toBe(true);
        const drainedLive = await agg.drainPendingFoldOutbox(50);
        expect(drainedLive.publishedRevisions).toBe(1);
        expect(closures.some((c) => c['eventId'] === 'cf-r60-orphan-live')).toBe(true);

        // Case B: no live, fresh outbox row -> deferred (not deleted).
        outboxRows.push({
          outboxKey: 'cf-r60-orphan-fresh#1',
          eventId: 'cf-r60-orphan-fresh',
          seq: 1,
          fingerprint: 'a'.repeat(64),
          emitTs: Date.now(),
          event: mkEvent('cf-r60-orphan-fresh', Date.now()),
          payloadBytes: 256,
          status: 'committed',
          attemptCount: 0,
          nextAttemptAt: new Date(Date.now() - 1000),
        });
        await agg.drainPendingFoldOutbox(50);
        const freshRow = outboxRows.find((r) => r['eventId'] === 'cf-r60-orphan-fresh');
        expect(freshRow).toBeDefined();
        expect((freshRow!['nextAttemptAt'] as Date).getTime()).toBeGreaterThan(Date.now());

        // Case C: no live, stale (>60s) outbox row -> deleted.
        outboxRows.push({
          outboxKey: 'cf-r60-orphan-stale#1',
          eventId: 'cf-r60-orphan-stale',
          seq: 1,
          fingerprint: 'b'.repeat(64),
          emitTs: Date.now() - 120_000,
          event: mkEvent('cf-r60-orphan-stale', Date.now() - 120_000),
          payloadBytes: 256,
          status: 'committed',
          attemptCount: 0,
          nextAttemptAt: new Date(Date.now() - 1000),
          createdAt: new Date(Date.now() - 120_000),
        });
        await agg.drainPendingFoldOutbox(50);
        expect(outboxRows.some((r) => r['eventId'] === 'cf-r60-orphan-stale')).toBe(false);
        await agg.onModuleDestroy();
      }

      // 5. Projected index paging fetches ONLY prefix fitting within 4 MiB UTF-8 byte budget (and validates payloadBytes schema field).
      {
        const { outboxRows, outboxCol, dbService } = makeValidatedDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);

        const twoMiB = 2 * 1024 * 1024;
        const evBase = mkEvent('cf-r60-budget', baseMs, { title: 'Budget 1' });
        await repo.upsertEvent(evBase);
        const firstRow = outboxRows.find((r) => r['eventId'] === 'cf-r60-budget')!;
        firstRow['payloadBytes'] = twoMiB;
        firstRow['status'] = 'committed';
        const closureDoc = await repo.getLifecycleState('cf-r60-budget', { includeSnapshots: false });
        expect(closureDoc).not.toBeNull();
        // Inject 9 more committed rows of 2 MiB each directly (updating ledger revisionSeq to 10).
        await (dbService.getRepository('GlobalEventClosure') as ReturnType<typeof makeValidatedDb>['closureCol']).updateMany(
          { eventId: 'cf-r60-budget' },
          { revisionSeq: 10 },
        );
        for (let seq = 2; seq <= 10; seq += 1) {
          await outboxCol.create({
            outboxKey: `cf-r60-budget#${seq}`,
            eventId: 'cf-r60-budget',
            seq,
            fingerprint: String(seq).padStart(64, '0'),
            emitTs: baseMs + seq * 1000,
            event: mkEvent('cf-r60-budget', baseMs + seq * 1000, { title: `Budget ${seq}` }),
            payloadBytes: twoMiB,
            status: 'committed',
            attemptCount: 0,
            nextAttemptAt: new Date(baseMs),
          });
        }
        const byKeysSpy = jest.spyOn(repo, 'getFoldOutboxRowsByKeys');
        const drainRes = await agg.drainPendingFoldOutbox(50);
        expect(drainRes.publishedRevisions).toBe(2);
        expect(byKeysSpy).toHaveBeenCalledTimes(1);
        expect(byKeysSpy.mock.calls[0]![0]).toEqual(['cf-r60-budget#1', 'cf-r60-budget#2']);
        await agg.onModuleDestroy();
      }

      // 6. End-date-only closure metadata normalizes ongoing=false in shared types and repository persistence.
      {
        const normalized = normalizeEventLifecycleMetadata(tStartIso, { endDate: tEndIso });
        expect(normalized).toEqual({ endDate: tEndIso, ongoing: false });
        const { docs, dbService } = makeValidatedDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        await repo.upsertEvent(mkEvent('cf-r60-enddate-only', baseMs, { metadata: { ongoing: true, endDate: null } }));
        await repo.upsertEvent(
          mkEvent('cf-r60-enddate-only', baseMs + 60_000, {
            metadata: { endDate: tEndIso },
          }),
        );
        const stored = docs.find((d) => d['eventId'] === 'cf-r60-enddate-only')!;
        expect(stored['ongoing']).toBe(false);
        expect((stored['metadata'] as Record<string, unknown>)['ongoing']).toBe(false);
      }
    });

    it('covers Round 61 durability interleaving, ordinary-event retry Fold deferral, strict 4 MiB paging, bounded seen cache, Fold BSON preflight, seed bounds, frozen-clock lease verification, deep metadata, invalid lifecycle, capability error redaction, and controller since/fresh/invalidation', async () => {
      const baseMs = Date.now() - 2 * 60 * 60 * 1000;
      const tStartIso = new Date(baseMs).toISOString();
      const ttlIso = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

      const mkEvent = (id: string, ingestedMs: number, overrides: Record<string, unknown> = {}) => ({
        id,
        source: 'IODA',
        category: 'network' as const,
        severity: 'high' as const,
        title: 'Outage IR',
        description: 'BGP drop',
        timestamp: tStartIso,
        expiresAt: ttlIso,
        magnitude: 0.8,
        location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
        metadata: { ongoing: true, endDate: null },
        provenance: {
          sourceTier: 'tier-2' as const,
          observationType: 'sensor' as const,
          observedAt: tStartIso,
          ingestedAt: new Date(ingestedMs).toISOString(),
          degradedMode: false,
        },
        ...overrides,
      });

      const OutboxValidator =
        mongoose.models['GlobalEventFoldOutboxValidate'] ||
        mongoose.model('GlobalEventFoldOutboxValidate', GlobalEventFoldOutboxModel);
      const validateOutboxDoc = (doc: Record<string, unknown>) => {
        const rest = { ...doc };
        delete rest['_id'];
        const err = new OutboxValidator(rest).validateSync();
        if (err) throw err;
      };

      const makeMongoDb = () => {
        const docs: Array<Record<string, unknown>> = [];
        const closures: Array<Record<string, unknown>> = [];
        const outboxRows: Array<Record<string, unknown>> = [];
        const foldRows: Array<Record<string, unknown>> = [];
        const foldCursors: Array<Record<string, unknown>> = [];
        let nextId = 1;
        const matchFilter = (row: Record<string, unknown>, filter: Record<string, unknown>): boolean => {
          for (const [k, cond] of Object.entries(filter)) {
            if (k === '$or' && Array.isArray(cond)) {
              if (!cond.some((sub) => matchFilter(row, sub as Record<string, unknown>))) return false;
              continue;
            }
            const val = k.includes('.')
              ? k.split('.').reduce<unknown>((acc, p) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[p] : undefined), row)
              : row[k];
            if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
              const c = cond as Record<string, unknown>;
              if ('$in' in c && Array.isArray(c['$in'])) {
                const ok = c['$in'].some((item) =>
                  item === null ? val === null || val === undefined : val === item,
                );
                if (!ok) return false;
              }
              if ('$nin' in c && Array.isArray(c['$nin'])) {
                const bad = c['$nin'].some((item) =>
                  item === null ? val === null || val === undefined : val === item,
                );
                if (bad) return false;
              }
              if ('$ne' in c && val === c['$ne']) return false;
              if ('$gt' in c) {
                const cmp = c['$gt'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a > b : String(a ?? '') > String(b ?? ''))) return false;
              }
              if ('$gte' in c) {
                const cmp = c['$gte'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a >= b : String(a ?? '') >= String(b ?? ''))) return false;
              }
              if ('$lt' in c) {
                const cmp = c['$lt'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a < b : String(a ?? '') < String(b ?? ''))) return false;
              }
              if ('$lte' in c) {
                const cmp = c['$lte'];
                const a = val instanceof Date ? val.getTime() : val;
                const b = cmp instanceof Date ? cmp.getTime() : cmp;
                if (!(typeof a === 'number' && typeof b === 'number' ? a <= b : String(a ?? '') <= String(b ?? ''))) return false;
              }
              continue;
            }
            if (cond === null) {
              if (val !== null && val !== undefined) return false;
            } else if (cond instanceof Date) {
              if (!(val instanceof Date) || val.getTime() !== cond.getTime()) return false;
            } else if (val !== cond) {
              return false;
            }
          }
          return true;
        };
        const makeCol = (
          rows: Array<Record<string, unknown>>,
          uniqueField?: string,
          validate?: (doc: Record<string, unknown>) => void,
        ) => ({
          findOne: jest.fn(async (filter: Record<string, unknown>) => {
            const hit = rows.find((r) => matchFilter(r, filter));
            return hit ? { ...hit } : null;
          }),
          create: jest.fn(async (doc: Record<string, unknown>) => {
            if (uniqueField && rows.some((r) => r[uniqueField] === doc[uniqueField])) {
              throw Object.assign(new Error(`E11000 duplicate key on ${uniqueField}`), { code: 11000 });
            }
            const created = { _id: `r61-${nextId++}`, createdAt: new Date(), ...doc };
            if (validate) validate(created);
            rows.push(created);
            return { ...created };
          }),
          createMany: jest.fn(async (items: Array<Record<string, unknown>>) => items),
          updateById: jest.fn(async (id: string, doc: Record<string, unknown>) => {
            const idx = rows.findIndex((r) => r['_id'] === id);
            if (idx === -1) return null;
            const merged = { ...rows[idx], ...doc };
            if (validate) validate(merged);
            rows[idx] = merged;
            return { ...merged };
          }),
          // MongoDB-accurate modifiedCount: returns 0 if every updated field already matches.
          updateMany: jest.fn(async (filter: Record<string, unknown>, doc: Record<string, unknown>) => {
            let modified = 0;
            for (let i = 0; i < rows.length; i += 1) {
              if (!matchFilter(rows[i]!, filter)) continue;
              const prev = rows[i]!;
              const merged = { ...prev, ...doc };
              let changed = false;
              for (const [k, v] of Object.entries(doc)) {
                const pv = prev[k];
                const eq =
                  pv instanceof Date && v instanceof Date
                    ? pv.getTime() === v.getTime()
                    : JSON.stringify(pv) === JSON.stringify(v);
                if (!eq) {
                  changed = true;
                  break;
                }
              }
              if (validate) validate(merged);
              rows[i] = merged;
              if (changed) modified += 1;
            }
            return modified;
          }),
          deleteMany: jest.fn(async (filter: Record<string, unknown>) => {
            let deleted = 0;
            for (let i = rows.length - 1; i >= 0; i -= 1) {
              if (!matchFilter(rows[i]!, filter)) continue;
              rows.splice(i, 1);
              deleted += 1;
            }
            return deleted;
          }),
          find: jest.fn(
            async (
              filter: Record<string, unknown>,
              opts?: { limit?: number; sort?: Record<string, number>; projection?: Record<string, 0 | 1> },
            ) => {
              let res = rows.filter((r) => matchFilter(r, filter));
              if (opts?.sort) {
                const keys = Object.entries(opts.sort);
                res = [...res].sort((a, b) => {
                  for (const [k, dir] of keys) {
                    const av = a[k] instanceof Date ? (a[k] as Date).getTime() : a[k];
                    const bv = b[k] instanceof Date ? (b[k] as Date).getTime() : b[k];
                    if (av === bv) continue;
                    const lt = typeof av === 'number' && typeof bv === 'number' ? av < bv : String(av ?? '') < String(bv ?? '');
                    return (lt ? -1 : 1) * dir;
                  }
                  return 0;
                });
              }
              if (typeof opts?.limit === 'number') res = res.slice(0, opts.limit);
              return res.map((r) => {
                if (!opts?.projection) return { ...r };
                const projected: Record<string, unknown> = { _id: r['_id'] };
                for (const [pk, flag] of Object.entries(opts.projection)) {
                  if (flag !== 1) continue;
                  if (!pk.includes('.')) {
                    if (pk in r) projected[pk] = r[pk];
                    continue;
                  }
                  const parts = pk.split('.');
                  let src: unknown = r;
                  for (const part of parts) {
                    if (src && typeof src === 'object') {
                      src = (src as Record<string, unknown>)[part];
                    } else {
                      src = undefined;
                      break;
                    }
                  }
                  if (src !== undefined) {
                    let dst: Record<string, unknown> = projected;
                    for (let pi = 0; pi < parts.length - 1; pi += 1) {
                      const part = parts[pi]!;
                      if (!dst[part] || typeof dst[part] !== 'object' || Array.isArray(dst[part])) {
                        dst[part] = {};
                      }
                      dst = dst[part] as Record<string, unknown>;
                    }
                    dst[parts[parts.length - 1]!] = src;
                  }
                }
                return projected;
              });
            },
          ),
        });
        const eventCol = makeCol(docs, 'eventId');
        const closureCol = makeCol(closures, 'eventId');
        const outboxCol = makeCol(outboxRows, 'outboxKey', validateOutboxDoc);
        const foldCol = makeCol(foldRows, 'eventId');
        const foldCursorCol = makeCol(foldCursors, 'key');
        const noopCol = makeCol([]);
        const dbService = {
          registerModel: jest.fn(),
          getRepository: jest.fn((name: string) => {
            if (name === 'GlobalEvent') return eventCol;
            if (name === 'GlobalEventClosure') return closureCol;
            if (name === 'GlobalEventFoldOutbox') return outboxCol;
            if (name === 'FoldJournal') return foldCol;
            if (name === 'FoldJournalCursor') return foldCursorCol;
            return noopCol;
          }),
        };
        return { docs, closures, outboxRows, foldRows, eventCol, closureCol, outboxCol, dbService };
      };

      // 1. Codex P1-1: Exact interleaving where recovery transitions row to abandoned BEFORE markFoldPublished.
      {
        const { docs, outboxRows, eventCol, dbService } = makeMongoDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);

        const origCreate = eventCol.create.getMockImplementation()!;
        let interleavedOnce = false;
        eventCol.create.mockImplementationOnce(async (doc: Record<string, unknown>) => {
          if (!interleavedOnce && doc['eventId'] === 'cf-r61-interleave') {
            interleavedOnce = true;
            const staged = outboxRows.find((r) => r['outboxKey'] === 'cf-r61-interleave#1')!;
            staged['createdAt'] = new Date(Date.now() - 120_000);
            staged['emitTs'] = Date.now() - 120_000;
            // Recovery marks abandoned BEFORE calling markFoldPublished (no ledger advancement yet).
            const st = await repo.reconcileStagingOutboxRow('cf-r61-interleave', staged as never);
            expect(st).toBe('abandoned');
            expect(staged['payloadBytes']).toBe(2);
            expect(staged['event']).toEqual({});
          }
          return origCreate(doc);
        });
        const res = await repo.upsertEvent(mkEvent('cf-r61-interleave', baseMs, { title: 'Interleaved' }));
        expect(res.accepted).toBe(true);
        expect(res.revisionSeq).toBe(2);
        expect(docs.find((d) => d['eventId'] === 'cf-r61-interleave')?.['revisionSeq']).toBe(2);
        // Recovery now executes its delayed markFoldPublished(id, 1, { abandoned: true }).
        await repo.markFoldPublished('cf-r61-interleave', 1, { abandoned: true });
        await agg.drainPendingFoldOutbox();
        expect((await foldRepo.read({ limit: 10 })).some((r) => r.eventId.includes('cf-r61-interleave:rev:2'))).toBe(true);
        await agg.onModuleDestroy();
      }

      // 2. Codex P1-2: Failed ordinary (provenance-free USGS) write defers Fold until retry succeeds with updated content.
      {
        const { docs, eventCol, dbService } = makeMongoDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);

        const usgsA = {
          id: 'usgs-r61-quake',
          source: 'USGS',
          category: 'environmental' as const,
          severity: 'medium' as const,
          title: 'Quake A',
          description: 'Initial report',
          timestamp: tStartIso,
          expiresAt: ttlIso,
          magnitude: 0.5,
          location: { lat: 35, lng: 139, label: 'Tokyo', countryCode: 'JP' },
          metadata: {},
        };
        const usgsB = { ...usgsA, title: 'Quake B', description: 'Corrected report' };
        eventCol.create.mockRejectedValueOnce(new Error('transient ledger outage'));
        await agg.ingestExternalEvents([usgsA]);
        expect((await foldRepo.read({ limit: 10 })).some((r) => r.eventId.includes('usgs-r61-quake'))).toBe(false);

        const retryRes = await agg.ingestExternalEvents([usgsB]);
        expect(retryRes.accepted).toBe(1);
        expect(docs.find((d) => d['eventId'] === 'usgs-r61-quake')?.['title']).toBe('Quake B');
        const foldEntries = (await foldRepo.read({ limit: 10 })).filter((r) => r.eventId.includes('usgs-r61-quake'));
        expect(foldEntries).toHaveLength(1);
        expect(foldEntries[0]?.event.title).toBe('Quake B');
        await agg.onModuleDestroy();
      }

      // 3. Codex P1-3: Strict 4 MiB projected budget (3x 3 MiB rows hydrate only 1 row per drain) & abandoned index-only skipping.
      {
        const { outboxRows, outboxCol, closureCol, dbService } = makeMongoDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const foldRepo = new FoldJournalRepository(dbService as never);
        await foldRepo.onModuleInit();
        const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, foldRepo, [], undefined, []);

        const threeMiBBlob = 'x'.repeat(3 * 1024 * 1024);
        await repo.upsertEvent(mkEvent('cf-r61-strict-budget', baseMs, { title: 'B1', description: threeMiBBlob }));
        await closureCol.updateMany({ eventId: 'cf-r61-strict-budget' }, { revisionSeq: 4 });
        const first = outboxRows.find((r) => r['eventId'] === 'cf-r61-strict-budget')!;
        first['status'] = 'committed';
        for (const seq of [2, 3]) {
          await outboxCol.create({
            outboxKey: `cf-r61-strict-budget#${seq}`,
            eventId: 'cf-r61-strict-budget',
            seq,
            fingerprint: String(seq).padStart(64, '0'),
            emitTs: baseMs + seq * 1000,
            event: mkEvent('cf-r61-strict-budget', baseMs + seq * 1000, { title: `B${seq}`, description: threeMiBBlob }),
            payloadBytes: 3 * 1024 * 1024 + 512,
            status: 'committed',
            attemptCount: 0,
            nextAttemptAt: new Date(baseMs),
          });
        }
        // Row 4 is abandoned with large retained payload: projected index must skip WITHOUT hydrating.
        await outboxCol.create({
          outboxKey: 'cf-r61-strict-budget#4',
          eventId: 'cf-r61-strict-budget',
          seq: 4,
          fingerprint: 'f'.repeat(64),
          emitTs: baseMs + 4000,
          event: { blob: 'z'.repeat(1024) },
          payloadBytes: 3 * 1024 * 1024,
          status: 'abandoned',
          attemptCount: 0,
          nextAttemptAt: new Date(baseMs),
        });
        const byKeysSpy = jest.spyOn(repo, 'getFoldOutboxRowsByKeys');
        const drain1 = await agg.drainPendingFoldOutbox(50);
        expect(drain1.publishedRevisions).toBe(1);
        expect(byKeysSpy).toHaveBeenCalledTimes(1);
        expect(byKeysSpy.mock.calls[0]![0]).toEqual(['cf-r61-strict-budget#1']);

        // Drain 2 and 3 hydrate only 1 row each, then drain 4 skips abandoned row without hydrating.
        await agg.drainPendingFoldOutbox(50);
        await agg.drainPendingFoldOutbox(50);
        byKeysSpy.mockClear();
        await agg.drainPendingFoldOutbox(50);
        expect(byKeysSpy).not.toHaveBeenCalled();
        await agg.onModuleDestroy();
      }

      // 4. Codex P1-4: Bounded seen map enforces entry cap, byte cap, and fixed 64-char SHA-256 fingerprints.
      {
        const { dbService } = makeMongoDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, undefined, [], undefined, []);
        const bigMeta = { pad: 'a'.repeat(20 * 1024) };
        const batch = Array.from({ length: 5_200 }, (_, i) =>
          mkEvent(`cf-r61-mem-${i}`, baseMs + i, { title: `Mem ${i}`, metadata: bigMeta }),
        );
        // Directly ingest without persisting all 5200 into mock array to keep unit test fast.
        jest.spyOn(repo, 'upsertEvent').mockResolvedValue({ accepted: true, revisionSeq: 1, contentChanged: true });
        await agg.ingestExternalEvents(batch);
        const internals = agg as unknown as {
          seen: Map<string, { fingerprint: string; approxBytes: number }>;
          seenTotalBytes: number;
        };
        expect(internals.seen.size).toBeLessThanOrEqual(5_000);
        expect(internals.seenTotalBytes).toBeLessThanOrEqual(16 * 1024 * 1024);
        const sample = internals.seen.values().next().value;
        expect(sample?.fingerprint).toMatch(/^[0-9a-f]{64}$/);
        await agg.onModuleDestroy();
      }

      // 5. Codex P2-6 & Claude P2-6: 9 MiB description rejected by Fold BSON preflight; isolated 260 KiB event cap; seed entity & investigation size caps.
      {
        const { closureCol, outboxCol, eventCol, dbService } = makeMongoDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const nineMiBDesc = mkEvent('cf-r61-fold-9mb', baseMs, { description: 'd'.repeat(9 * 1024 * 1024) });
        await expect(repo.upsertEvent(nineMiBDesc)).rejects.toBeInstanceOf(EventPayloadTooLargeError);
        expect(closureCol.create).not.toHaveBeenCalled();
        expect(outboxCol.create).not.toHaveBeenCalled();
        expect(eventCol.create).not.toHaveBeenCalled();

        // Isolated total-event cap: 254 KiB metadata passes metadata cap, +12 KiB description trips 260 KiB event cap.
        const meta254 = { pad: 'm'.repeat(254 * 1024) };
        expect(Buffer.byteLength(JSON.stringify(meta254), 'utf8')).toBeLessThanOrEqual(MAX_SIDECAR_METADATA_BYTES);
        const isoFail = sidecarEventItemSchema.safeParse({
          id: 'sc-iso-260',
          category: 'network',
          severity: 'high',
          title: 'Iso',
          description: '\u00e9'.repeat(6 * 1024),
          timestamp: tStartIso,
          location: { lat: 0, lng: 0, label: 'Origin' },
          metadata: meta254,
        });
        expect(MAX_SIDECAR_EVENT_BYTES).toBe(260 * 1024);
        expect(isoFail.success).toBe(false);

        const tooManyEntities = sidecarEvidenceSeedItemSchema.safeParse({
          kind: 'domain',
          value: 'example.com',
          extractedEntities: Array.from({ length: MAX_SIDECAR_SEED_ENTITIES + 1 }, (_, i) => ({
            type: 'domain',
            value: `sub${i}.example.com`,
          })),
        });
        expect(tooManyEntities.success).toBe(false);

        const invRepo = {
          findById: jest.fn(async () => ({
            id: 'inv-1',
            seeds: [{ pad: 's'.repeat(MAX_PERSISTED_INVESTIGATION_BYTES - 100) }],
          })),
          addEvidenceSeed: jest.fn(),
        };
        const evSvc = { prepareSeed: jest.fn(async (s: unknown) => s) };
        const sidecarSvc = new SidecarIngestService(
          invRepo as never,
          evSvc as never,
          [
            {
              nodeId: 'n1',
              token: 'tok-1234567890123456',
              name: 'N1',
              collectorType: 'net',
              enabled: true,
              allowedScopes: ['events', 'evidence-seeds'],
              defaultPrivacyScope: 'local-only',
            },
          ],
        );
        await expect(
          sidecarSvc.ingestEvidenceSeeds('n1', {
            investigationId: 'inv-1',
            seeds: [{ kind: 'domain', value: 'example.com', label: 'x'.repeat(200) }],
          }),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(invRepo.addEvidenceSeed).not.toHaveBeenCalled();

        // 9. Claude P2-3: Sidecar server-authoritative ingestedAt & repository clamping.
        const emittedEvents: Array<Record<string, unknown>> = [];
        await sidecarSvc.ingestEvents(
          'n1',
          {
            events: [
              {
                id: 'future-1',
                category: 'network',
                severity: 'low',
                title: 'Future clock',
                timestamp: tStartIso,
                location: { lat: 0, lng: 0, label: 'Origin' },
                metadata: { ongoing: true, endDate: null },
                provenance: { ingestedAt: '2099-01-01T00:00:00.000Z' },
              },
            ],
          },
          async (evs) => {
            for (const e of evs) emittedEvents.push(e as unknown as Record<string, unknown>);
            return { accepted: evs.length, deduplicated: 0 };
          },
        );
        const emittedProv = emittedEvents[0]!['provenance'] as { ingestedAt: string };
        expect(Date.parse(emittedProv.ingestedAt)).toBeLessThan(Date.now() + 60_000);
        expect((emittedEvents[0]!['metadata'] as Record<string, unknown>)['collectorIngestedAt']).toBe(
          '2099-01-01T00:00:00.000Z',
        );

        await repo.upsertEvent(
          mkEvent('cf-r61-future-repo', Date.parse('2099-01-01T00:00:00.000Z'), { severity: 'low' }),
        );
        const updatedAfterFuture = await repo.upsertEvent(
          mkEvent('cf-r61-future-repo', Date.now() + 1_000, { severity: 'critical' }),
        );
        expect(updatedAfterFuture.accepted).toBe(true);
      }

      // 6. Codex P2-7: verifyFoldDrainLease succeeds repeatedly under a frozen clock with MongoDB no-op updateMany semantics.
      {
        const { dbService } = makeMongoDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        await repo.upsertEvent(mkEvent('cf-r61-frozen-lease', baseMs));
        const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(baseMs + 50_000);
        try {
          const lease = await repo.acquireFoldDrainLease('cf-r61-frozen-lease');
          expect(lease).not.toBeNull();
          expect(lease).not.toBe('missing');
          expect(await repo.verifyFoldDrainLease('cf-r61-frozen-lease', lease as { owner: string; epoch: number }, 1)).toBe(true);
          expect(await repo.verifyFoldDrainLease('cf-r61-frozen-lease', lease as { owner: string; epoch: number }, 1)).toBe(true);
        } finally {
          nowSpy.mockRestore();
        }
      }

      // 7. Codex P2-8 & Claude P2-4: Depth-8 metadata changes allocate rev 2; depth > MAX_CANONICAL_METADATA_DEPTH rejected.
      {
        const { dbService } = makeMongoDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, undefined, [], undefined, []);
        const deep = (leaf: string) => ({ a: { b: { c: { d: { e: { f: { g: { x: leaf } } } } } } } });
        const r1 = await agg.ingestExternalEvents([mkEvent('cf-r61-depth8', baseMs, { metadata: deep('one') })]);
        const r2 = await agg.ingestExternalEvents([mkEvent('cf-r61-depth8', baseMs + 1000, { metadata: deep('two') })]);
        expect(r1.accepted).toBe(1);
        expect(r2.accepted).toBe(1);
        const live = await repo.getEventById('cf-r61-depth8');
        expect(live?.revisionSeq).toBe(2);

        let tooDeep: Record<string, unknown> = { leaf: 'end' };
        for (let d = 0; d <= MAX_CANONICAL_METADATA_DEPTH + 1; d += 1) {
          tooDeep = { n: tooDeep };
        }
        await expect(repo.upsertEvent(mkEvent('cf-r61-toodeep', baseMs, { metadata: tooDeep }))).rejects.toBeInstanceOf(
          EventMetadataTooDeepError,
        );
        await agg.onModuleDestroy();
      }

      // 8. Codex P2-9 & Claude P2-7: Invalid/backward endDate strips cleanly and keeps DB/types/active consistent.
      {
        const { docs, dbService } = makeMongoDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        for (const [idx, badEnd] of ['not-a-time', new Date(baseMs - 60_000).toISOString()].entries()) {
          const ev = mkEvent(`cf-r61-badend-${idx}`, Date.now(), {
            metadata: { ongoing: true, endDate: badEnd },
          });
          const norm = normalizeEventLifecycleMetadata(ev.timestamp, ev.metadata);
          expect(norm['endDate']).toBeNull();
          expect(readEventLifecycleState({ timestamp: ev.timestamp, metadata: norm }).isOngoing).toBe(true);
          expect(isOngoingEventActive({ ...ev, metadata: norm }, Date.now())).toBe(true);
          await repo.upsertEvent(ev);
          const stored = docs.find((d) => d['eventId'] === `cf-r61-badend-${idx}`)!;
          expect(stored['ongoing']).toBe(true);
          expect(stored['endTimestamp']).toBeNull();
        }
      }

      // 10. Codex P2-10: Capability payload never exposes secret target identifiers from failed lookups.
      {
        const pivotSpy = jest.spyOn(infraPivotEvidenceAdapter, 'getHealth').mockReturnValue({
          degraded: true,
          lastError: 'RDAP ldhName mismatch for secret-target-98123.internal: got evil.example AS64512 198.51.100.7',
          lastSuccessAt: null,
        });
        try {
          const caps = buildNetOpsCapabilities();
          const detail = caps.find((c) => c.key === 'netops-infra-pivot')?.detail ?? '';
          expect(detail).toContain('upstream response validation error');
          expect(detail).not.toContain('secret-target-98123.internal');
          expect(detail).not.toContain('evil.example');
          expect(detail).not.toContain('AS64512');
          expect(detail).not.toContain('198.51.100.7');
        } finally {
          pivotSpy.mockRestore();
        }
      }

      // 11. Codex P2-13 & Claude P2-1/P2-5: Controller retains recently-closed old outage with since, invalidates recent:* on events$, and fresh=1 bypasses cache.
      {
        const { dbService } = makeMongoDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const agg = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo as never, undefined, [], undefined, []);
        const ctrl = new EventsController(agg, repo);
        ctrl.onModuleInit();
        const now = Date.now();
        const oldClosed = mkEvent('cf-r61-old-closed', now - 1000, {
          timestamp: new Date(now - 72 * 60 * 60 * 1000).toISOString(),
          metadata: { ongoing: false, endDate: new Date(now - 60_000).toISOString() },
        });
        await repo.upsertEvent(oldClosed);
        for (let i = 0; i < 60; i += 1) {
          await repo.upsertEvent(
            mkEvent(`cf-r61-new-${i}`, now - 1000 + i, {
              timestamp: new Date(now - 5 * 60_000 + i * 1000).toISOString(),
              metadata: { ongoing: false, endDate: null },
            }),
          );
        }
        const sinceIso = new Date(now - 24 * 60 * 60 * 1000).toISOString();
        const recent = await ctrl.getRecent('50', 'network', undefined, undefined, sinceIso);
        expect(recent.some((e) => e.id === 'cf-r61-old-closed')).toBe(true);

        const repoSpy = jest.spyOn(repo, 'getRecentEvents');
        await ctrl.getRecent('50', 'network', undefined, undefined, sinceIso);
        expect(repoSpy).not.toHaveBeenCalled();
        await ctrl.getRecent('50', 'network', undefined, undefined, sinceIso, '1');
        expect(repoSpy).toHaveBeenCalledTimes(1);

        // Emit on aggregation.events$ -> invalidates recent:* cache.
        await agg.ingestExternalEvents([
          mkEvent('cf-r61-invalidator', now + 5000, {
            timestamp: new Date(now).toISOString(),
            metadata: { ongoing: false, endDate: null },
          }),
        ]);
        await ctrl.getRecent('50', 'network', undefined, undefined, sinceIso);
        expect(repoSpy).toHaveBeenCalledTimes(2);
        ctrl.onModuleDestroy();
        await agg.onModuleDestroy();
      }
    });
  });

  describe('Round 62 targeted regressions', () => {
    const makeR62MongoDb = () => {
      const docs: Array<Record<string, unknown>> = [];
      const closures: Array<Record<string, unknown>> = [];
      const outboxRows: Array<Record<string, unknown>> = [];
      const foldRows: Array<Record<string, unknown>> = [];
      const foldCursors: Array<Record<string, unknown>> = [];
      const investigations: Array<Record<string, unknown>> = [];
      let nextId = 1;

      const matchFilter = (row: Record<string, unknown>, filter: Record<string, unknown>): boolean => {
        for (const [k, cond] of Object.entries(filter)) {
          if (k === '$or' && Array.isArray(cond)) {
            if (!cond.some((sub) => matchFilter(row, sub as Record<string, unknown>))) return false;
            continue;
          }
          const val = k.includes('.')
            ? k
                .split('.')
                .reduce<unknown>(
                  (acc, p) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[p] : undefined),
                  row,
                )
            : row[k];
          if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
            const c = cond as Record<string, unknown>;
            if ('$size' in c) {
              if (!Array.isArray(val) || val.length !== c['$size']) return false;
            }
            if ('$in' in c && Array.isArray(c['$in'])) {
              const ok = c['$in'].some((item) =>
                item === null ? val === null || val === undefined : val === item,
              );
              if (!ok) return false;
            }
            if ('$nin' in c && Array.isArray(c['$nin'])) {
              const bad = c['$nin'].some((item) =>
                item === null ? val === null || val === undefined : val === item,
              );
              if (bad) return false;
            }
            if ('$ne' in c && val === c['$ne']) return false;
            if ('$gt' in c) {
              const cmp = c['$gt'];
              const a = val instanceof Date ? val.getTime() : val;
              const b = cmp instanceof Date ? cmp.getTime() : cmp;
              if (!(typeof a === 'number' && typeof b === 'number' ? a > b : String(a ?? '') > String(b ?? ''))) {
                return false;
              }
            }
            if ('$gte' in c) {
              const cmp = c['$gte'];
              const a = val instanceof Date ? val.getTime() : val;
              const b = cmp instanceof Date ? cmp.getTime() : cmp;
              if (!(typeof a === 'number' && typeof b === 'number' ? a >= b : String(a ?? '') >= String(b ?? ''))) {
                return false;
              }
            }
            if ('$lt' in c) {
              const cmp = c['$lt'];
              const a = val instanceof Date ? val.getTime() : val;
              const b = cmp instanceof Date ? cmp.getTime() : cmp;
              if (!(typeof a === 'number' && typeof b === 'number' ? a < b : String(a ?? '') < String(b ?? ''))) {
                return false;
              }
            }
            if ('$lte' in c) {
              const cmp = c['$lte'];
              const a = val instanceof Date ? val.getTime() : val;
              const b = cmp instanceof Date ? cmp.getTime() : cmp;
              if (!(typeof a === 'number' && typeof b === 'number' ? a <= b : String(a ?? '') <= String(b ?? ''))) {
                return false;
              }
            }
            continue;
          }
          if (cond === null) {
            if (val !== null && val !== undefined) return false;
          } else if (cond instanceof Date) {
            if (!(val instanceof Date) || val.getTime() !== cond.getTime()) return false;
          } else if (cond instanceof mongoose.Types.ObjectId && val instanceof mongoose.Types.ObjectId) {
            if (!val.equals(cond)) return false;
          } else if (val !== cond) {
            return false;
          }
        }
        return true;
      };

      const applyUpdate = (row: Record<string, unknown>, update: Record<string, unknown>): boolean => {
        const hasOps = '$set' in update || '$push' in update || '$inc' in update;
        if (!hasOps) {
          let changed = false;
          for (const [k, v] of Object.entries(update)) {
            const prev = row[k];
            const same =
              prev instanceof Date && v instanceof Date ? prev.getTime() === v.getTime() : prev === v;
            if (!same) changed = true;
            row[k] = v;
          }
          return changed;
        }
        let changed = false;
        if (update['$set'] && typeof update['$set'] === 'object') {
          for (const [k, v] of Object.entries(update['$set'] as Record<string, unknown>)) {
            row[k] = v;
            changed = true;
          }
        }
        if (update['$inc'] && typeof update['$inc'] === 'object') {
          for (const [k, v] of Object.entries(update['$inc'] as Record<string, unknown>)) {
            row[k] = (typeof row[k] === 'number' ? (row[k] as number) : 0) + Number(v);
            changed = true;
          }
        }
        if (update['$push'] && typeof update['$push'] === 'object') {
          for (const [k, v] of Object.entries(update['$push'] as Record<string, unknown>)) {
            const arr = Array.isArray(row[k]) ? [...(row[k] as unknown[])] : [];
            arr.push(v);
            row[k] = arr;
            changed = true;
          }
        }
        return changed;
      };

      const makeCol = (rows: Array<Record<string, unknown>>, uniqueField?: string) => ({
        findOne: jest.fn(async (filter: Record<string, unknown>) => {
          const hit = rows.find((r) => matchFilter(r, filter));
          return hit ? { ...hit } : null;
        }),
        findById: jest.fn(async (id: string) => {
          const hit = rows.find((r) => r['_id'] === id || r['id'] === id);
          return hit ? { ...hit } : null;
        }),
        create: jest.fn(async (doc: Record<string, unknown>) => {
          if (uniqueField && rows.some((r) => r[uniqueField] === doc[uniqueField])) {
            throw Object.assign(new Error(`E11000 duplicate key on ${uniqueField}`), { code: 11000 });
          }
          const created = { _id: `r62-${nextId++}`, createdAt: new Date(), ...doc };
          rows.push(created);
          return { ...created };
        }),
        updateMany: jest.fn(async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
          let modified = 0;
          for (const row of rows) {
            if (!matchFilter(row, filter)) continue;
            if (applyUpdate(row, update)) modified += 1;
          }
          return modified;
        }),
        updateById: jest.fn(async (id: string, update: Record<string, unknown>) => {
          const hit = rows.find((r) => r['_id'] === id || r['id'] === id);
          if (!hit) return null;
          applyUpdate(hit, update);
          return { ...hit };
        }),
        deleteMany: jest.fn(async (filter: Record<string, unknown>) => {
          let deleted = 0;
          for (let i = rows.length - 1; i >= 0; i -= 1) {
            if (matchFilter(rows[i]!, filter)) {
              rows.splice(i, 1);
              deleted += 1;
            }
          }
          return deleted;
        }),
        find: jest.fn(
          async (
            filter: Record<string, unknown> = {},
            opts?: { sort?: Record<string, 1 | -1>; limit?: number; projection?: Record<string, 1> },
          ) => {
            let res = rows.filter((r) => matchFilter(r, filter));
            if (opts?.sort) {
              const entries = Object.entries(opts.sort);
              res = [...res].sort((a, b) => {
                for (const [f, dir] of entries) {
                  const av = a[f] instanceof Date ? (a[f] as Date).getTime() : a[f];
                  const bv = b[f] instanceof Date ? (b[f] as Date).getTime() : b[f];
                  if (av !== bv) {
                    if (av == null) return -1 * dir;
                    if (bv == null) return 1 * dir;
                    return (av < bv ? -1 : 1) * dir;
                  }
                }
                return 0;
              });
            }
            if (typeof opts?.limit === 'number') res = res.slice(0, opts.limit);
            return res.map((r) => {
              if (!opts?.projection) return { ...r };
              const proj: Record<string, unknown> = {};
              for (const k of Object.keys(opts.projection)) {
                if (k in r) proj[k] = r[k];
              }
              return proj;
            });
          },
        ),
        createIndexes: jest.fn(async () => undefined),
      });

      const eventCol = makeCol(docs, 'eventId');
      const closureCol = makeCol(closures, 'eventId');
      const outboxCol = makeCol(outboxRows, 'outboxKey');
      const foldCol = makeCol(foldRows, 'eventId');
      const foldCursorCol = makeCol(foldCursors, 'key');
      const investigationCol = makeCol(investigations);
      const snapshotCol = makeCol([]);
      const dbService = {
        registerModel: jest.fn(),
        getRepository: jest.fn((name: string) => {
          if (name === 'GlobalEvent') return eventCol;
          if (name === 'GlobalEventClosure') return closureCol;
          if (name === 'GlobalEventFoldOutbox') return outboxCol;
          if (name === 'FoldJournal') return foldCol;
          if (name === 'FoldJournalCursor') return foldCursorCol;
          if (name === 'Investigation') return investigationCol;
          if (name === 'Snapshot') return snapshotCol;
          return makeCol([]);
        }),
      };
      return {
        docs,
        closures,
        outboxRows,
        foldRows,
        foldCursors,
        investigations,
        eventCol,
        closureCol,
        outboxCol,
        foldCol,
        foldCursorCol,
        investigationCol,
        dbService,
      };
    };

    const mkR62Event = (id: string, ingestedMs: number, overrides: Record<string, unknown> = {}) => {
      const startIso = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
      return {
        id,
        source: 'IODA',
        category: 'network' as const,
        severity: 'high' as const,
        title: 'Outage IR',
        description: 'BGP drop',
        timestamp: startIso,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
        magnitude: 0.8,
        location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
        metadata: { ongoing: true, endDate: null },
        provenance: {
          sourceTier: 'tier-2' as const,
          observationType: 'sensor' as const,
          observedAt: startIso,
          ingestedAt: new Date(ingestedMs).toISOString(),
          degradedMode: false,
        },
        ...overrides,
      };
    };

    it('fences reused unpublished allocation when recovery abandons and deletes rev 1 during retry create', async () => {
      const { docs, closures, outboxRows, eventCol, dbService } = makeR62MongoDb();
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();
      const foldRepo = new FoldJournalRepository(dbService as never);
      await foldRepo.onModuleInit();
      const agg = new GlobalEventAggregationService(
        { get: jest.fn() } as unknown as ModuleRef,
        repo as never,
        foldRepo,
        [],
        undefined,
        [],
      );
      const ev = mkR62Event('cf-r62-reused-abandon', Date.now() - 10_000);

      eventCol.create.mockRejectedValueOnce(new Error('initial create crashed'));
      await expect(repo.upsertEvent(ev)).rejects.toThrow('initial create crashed');
      expect(closures[0]?.['revisionSeq']).toBe(1);
      expect(outboxRows).toHaveLength(1);
      expect(outboxRows[0]?.['status']).toBe('staging');

      const origCreate = eventCol.create.getMockImplementation()!;
      eventCol.create.mockImplementationOnce(async (doc: Record<string, unknown>) => {
        // Recovery abandons rev 1, advances foldPublishedSeq, and deletes E#1 mid-retry.
        closures[0]!['lastAbandonedSeq'] = 1;
        closures[0]!['foldPublishedSeq'] = 1;
        outboxRows.length = 0;
        return origCreate(doc);
      });

      const retryRes = await repo.upsertEvent(ev);
      expect(retryRes.accepted).toBe(true);
      expect(retryRes.revisionSeq).toBe(2);
      expect(docs[0]?.['revisionSeq']).toBe(2);
      expect(outboxRows.find((r) => r['outboxKey'] === 'cf-r62-reused-abandon#2')?.['status']).toBe('committed');

      const sweep = await agg.drainPendingFoldOutbox();
      expect(sweep).toEqual({ drainedEvents: 1, publishedRevisions: 1 });
      const rows = await foldRepo.read({ limit: 10 });
      expect(rows).toHaveLength(1);
      expect(rows[0]!.eventId).toContain(':rev:2:');
      await agg.onModuleDestroy();
    });

    it('clamps far-future ingestedAt in GlobalEventAggregationService so later live updates are accepted and classifies permanent watermark failures', async () => {
      const { dbService } = makeR62MongoDb();
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();
      const agg = new GlobalEventAggregationService(
        { get: jest.fn() } as unknown as ModuleRef,
        repo as never,
        undefined,
        [],
        undefined,
        [],
      );
      const emitted: Array<{ title: string; ingestedAt?: string }> = [];
      const sub = agg.events$.subscribe((ev) =>
        emitted.push({ title: ev.title, ingestedAt: ev.provenance?.ingestedAt }),
      );

      const res1 = await agg.ingestExternalEvents([
        mkR62Event('cf-r62-future-agg', Date.parse('2099-01-01T00:00:00.000Z'), {
          title: 'Future Clock Event',
        }),
      ]);
      expect(res1.accepted).toBe(1);
      expect(Date.parse(emitted[0]!.ingestedAt ?? '')).toBeLessThan(Date.now() + 60_000);

      const res2 = await agg.ingestExternalEvents([
        mkR62Event('cf-r62-future-agg', Date.now() + 1_000, {
          title: 'Healthy Substantive Update',
          severity: 'critical',
        }),
      ]);
      expect(res2.accepted).toBe(1);
      expect(emitted).toHaveLength(2);
      expect(emitted[1]!.title).toBe('Healthy Substantive Update');

      // Branch B watermark refresh permanent error is surfaced in permanentFailedEventIds.
      const aggB = new GlobalEventAggregationService(
        { get: jest.fn() } as unknown as ModuleRef,
        repo as never,
        undefined,
        [],
        undefined,
        [],
      );
      jest
        .spyOn(repo, 'upsertEvent')
        .mockRejectedValueOnce(new EventMetadataTooDeepError('cf-r62-future-agg', 16));
      const permRes = await aggB.ingestExternalEvents([
        mkR62Event('cf-r62-future-agg', Date.now() + 2_000, {
          title: 'Healthy Substantive Update',
          severity: 'critical',
        }),
      ]);
      expect(permRes.permanentFailedEventIds).toEqual(['cf-r62-future-agg']);
      sub.unsubscribe();
      await agg.onModuleDestroy();
      await aggB.onModuleDestroy();
    });

    it('rejects invalid calendar and far-future endDate values through sidecar ingestion without closing events', async () => {
      const { docs, closures, dbService } = makeR62MongoDb();
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();
      const agg = new GlobalEventAggregationService(
        { get: jest.fn() } as unknown as ModuleRef,
        repo as never,
        undefined,
        [],
        undefined,
        [],
      );
      const sidecar = new SidecarIngestService(
        { findById: jest.fn(), addEvidenceSeed: jest.fn() } as never,
        { prepareSeed: jest.fn() } as never,
        [
          {
            nodeId: 'r62-node',
            name: 'R62 Sidecar',
            token: 'r62-secret-token-value',
            collectorType: 'mesh-gateway',
            defaultPrivacyScope: 'local-only',
          },
        ],
      );
      const startIso = '2026-02-01T12:00:00.000Z';
      for (const [idx, badEnd] of ['2026-02-30T12:00:00.000Z', '2099-01-01T00:00:00.000Z'].entries()) {
        await sidecar.ingestEvents(
          'r62-node',
          {
            events: [
              {
                id: `bad-end-${idx}`,
                category: 'network',
                severity: 'high',
                title: `Bad end ${idx}`,
                timestamp: startIso,
                location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
                metadata: { ongoing: true, endDate: badEnd },
              },
            ],
          },
          async (evs) => agg.ingestExternalEvents(evs as never),
        );
        const eventId = `sidecar:r62-node:bad-end-${idx}`;
        const stored = docs.find((d) => d['eventId'] === eventId)!;
        const ledger = closures.find((c) => c['eventId'] === eventId)!;
        expect(stored['ongoing']).toBe(true);
        expect(stored['endTimestamp']).toBeNull();
        expect(ledger['closed']).toBe(false);
        expect(ledger['endTimestamp']).toBeNull();

        const followUp = await agg.ingestExternalEvents([
          mkR62Event(eventId, Date.now() + 1_000, {
            timestamp: startIso,
            title: `Updated ongoing ${idx}`,
            metadata: { ongoing: true, endDate: null },
          }),
        ]);
        expect(followUp.accepted).toBe(1);
      }
      await agg.onModuleDestroy();
    });

    it('enforces BSON size on hydrated Mongoose investigations and preserves concurrent seed appends via version CAS', async () => {
      const InvModel =
        mongoose.models['InvestigationValidateR62'] ||
        mongoose.model('InvestigationValidateR62', InvestigationModel);
      const numericArr = Array.from({ length: 1000 }, (_, i) => i % 10);
      const hydrated = new InvModel({
        query: 'r62-bson',
        name: 'R62 BSON Test',
        evidenceSeeds: [
          {
            id: 'seed-0',
            kind: 'note',
            value: 'existing',
            label: 'Existing',
            status: 'pending',
            notes: null,
            metadata: { nums: numericArr },
            extractedEntities: [],
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ],
      });
      const jsonBytes = Buffer.byteLength(JSON.stringify(hydrated.toObject({ depopulate: true, virtuals: false, versionKey: true })), 'utf8');
      const bsonBytes = measurePersistedBsonBytes(hydrated);
      expect(bsonBytes).not.toBeNull();
      expect(bsonBytes!).toBeGreaterThan(jsonBytes * 3);

      // Cyclic object must fail closed (return null, never 0).
      const cyclic: Record<string, unknown> = { a: 1 };
      cyclic['self'] = cyclic;
      expect(measurePersistedBsonBytes(cyclic)).toBeNull();

      // Numeric-array metadata whose JSON length fits inside a tight budget fails BSON enforcement.
      const { investigations, investigationCol, dbService } = makeR62MongoDb();
      const invRepo = new InvestigationRepository(dbService as never);
      await invRepo.onModuleInit();
      const plain = hydrated.toObject({ depopulate: true, virtuals: false, versionKey: true }) as Record<string, unknown>;
      investigations.push({ ...plain, _id: 'inv-r62', id: 'inv-r62', __v: 0 });
      const extraSeed = {
        id: 'seed-extra',
        kind: 'note' as const,
        value: 'extra',
        label: 'Extra',
        status: 'pending' as const,
        notes: null,
        metadata: { nums: numericArr },
        extractedEntities: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      const tightBudget = bsonBytes! + 500;
      await expect(
        invRepo.addEvidenceSeed('inv-r62', extraSeed, { maxPersistedBsonBytes: tightBudget }),
      ).rejects.toBeInstanceOf(InvestigationPayloadTooLargeError);

      // Concurrent appends contend via __v + $size CAS and preserve both seeds.
      const seedA = { ...extraSeed, id: 'seed-a', metadata: {} };
      const seedB = { ...extraSeed, id: 'seed-b', metadata: {} };
      let delayedOnce = false;
      const origUpdateMany = investigationCol.updateMany.getMockImplementation()!;
      investigationCol.updateMany.mockImplementation(
        async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
          if (!delayedOnce) {
            delayedOnce = true;
            await new Promise((r) => setTimeout(r, 10));
          }
          return origUpdateMany(filter, update);
        },
      );
      await Promise.all([
        invRepo.addEvidenceSeed('inv-r62', seedA, { maxPersistedBsonBytes: MAX_PERSISTED_INVESTIGATION_BYTES }),
        invRepo.addEvidenceSeed('inv-r62', seedB, { maxPersistedBsonBytes: MAX_PERSISTED_INVESTIGATION_BYTES }),
      ]);
      const finalSeeds = (investigations[0]!['evidenceSeeds'] as Array<{ id: string }>).map((s) => s.id);
      expect(finalSeeds.sort()).toEqual(['seed-0', 'seed-a', 'seed-b']);
    });

    it('reconciles projected outbox gaps without hydrating post-gap oversized or abandoned rows', async () => {
      const { dbService, closures, outboxRows, outboxCol } = makeR62MongoDb();
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();
      const foldRepo = new FoldJournalRepository(dbService as never);
      await foldRepo.onModuleInit();
      const agg = new GlobalEventAggregationService(
        { get: jest.fn() } as unknown as ModuleRef,
        repo as never,
        foldRepo,
        [],
        undefined,
        [],
      );
      const now = Date.now();
      closures.push({
        _id: 'c-gap',
        eventId: 'cf-r62-gap',
        closed: false,
        revisionSeq: 3,
        foldPublishedSeq: 0,
        lastAbandonedSeq: 0,
        liveCommittedSeq: 3,
        outboxCompactedThroughSeq: 0,
        drainLeaseOwner: null,
        drainLeaseExpiresAt: 0,
        drainLeaseEpoch: 0,
        contentPersistedAt: new Date(now - 120_000),
        contentFingerprint: 'fp3',
        source: 'IODA',
      });
      // 3 MiB rev 1, missing rev 2, 10 MiB rev 3.
      outboxRows.push(
        {
          _id: 'ob-1',
          outboxKey: 'cf-r62-gap#1',
          eventId: 'cf-r62-gap',
          seq: 1,
          fingerprint: 'fp1',
          emitTs: now - 120_000,
          event: mkR62Event('cf-r62-gap', now - 120_000, { title: 'Rev 1' }),
          payloadBytes: 3 * 1024 * 1024,
          status: 'committed',
          attemptCount: 0,
          nextAttemptAt: new Date(now - 1000),
          createdAt: new Date(now - 120_000),
        },
        {
          _id: 'ob-3',
          outboxKey: 'cf-r62-gap#3',
          eventId: 'cf-r62-gap',
          seq: 3,
          fingerprint: 'fp3',
          emitTs: now - 90_000,
          event: mkR62Event('cf-r62-gap', now - 90_000, { title: 'Rev 3' }),
          payloadBytes: 10 * 1024 * 1024,
          status: 'committed',
          attemptCount: 0,
          nextAttemptAt: new Date(now - 1000),
          createdAt: new Date(now - 90_000),
        },
      );
      const hydratedKeyBatches: string[][] = [];
      const origByKeys = repo.getFoldOutboxRowsByKeys.bind(repo);
      jest.spyOn(repo, 'getFoldOutboxRowsByKeys').mockImplementation(async (keys) => {
        hydratedKeyBatches.push([...keys]);
        return origByKeys(keys);
      });

      const first = await agg.drainPendingFoldOutbox();
      expect(first.publishedRevisions).toBe(1);
      expect(hydratedKeyBatches).toEqual([['cf-r62-gap#1']]);

      const second = await agg.drainPendingFoldOutbox();
      expect(second.publishedRevisions).toBe(1);
      expect(hydratedKeyBatches[1]).toEqual(['cf-r62-gap#3']);
      expect(outboxCol.find).toHaveBeenCalled();

      // Abandoned row after a gap is skipped index-only without hydrating.
      hydratedKeyBatches.length = 0;
      closures.push({
        _id: 'c-gap-ab',
        eventId: 'cf-r62-gap-ab',
        closed: false,
        revisionSeq: 2,
        foldPublishedSeq: 0,
        lastAbandonedSeq: 0,
        liveCommittedSeq: 2,
        outboxCompactedThroughSeq: 0,
        drainLeaseOwner: null,
        drainLeaseExpiresAt: 0,
        drainLeaseEpoch: 0,
        contentPersistedAt: new Date(now - 120_000),
        contentFingerprint: 'fp2',
        source: 'IODA',
      });
      outboxRows.push({
        _id: 'ob-ab-2',
        outboxKey: 'cf-r62-gap-ab#2',
        eventId: 'cf-r62-gap-ab',
        seq: 2,
        fingerprint: 'abandoned',
        emitTs: now - 90_000,
        event: {},
        payloadBytes: 2,
        status: 'abandoned',
        attemptCount: 0,
        nextAttemptAt: new Date(now - 1000),
        createdAt: new Date(now - 90_000),
      });
      await agg.drainPendingFoldOutbox();
      expect(hydratedKeyBatches).toEqual([]);
      expect(closures.find((c) => c['eventId'] === 'cf-r62-gap-ab')?.['foldPublishedSeq']).toBe(2);
      await agg.onModuleDestroy();
    });

    it('discovers, backs off, and cleans up abandoned-only outbox rows after crash', async () => {
      const { dbService, closures, outboxRows } = makeR62MongoDb();
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();
      const foldRepo = new FoldJournalRepository(dbService as never);
      await foldRepo.onModuleInit();
      const agg = new GlobalEventAggregationService(
        { get: jest.fn() } as unknown as ModuleRef,
        repo as never,
        foldRepo,
        [],
        undefined,
        [],
      );
      const now = Date.now();
      closures.push({
        _id: 'c-ab',
        eventId: 'cf-r62-abandoned-only',
        closed: false,
        revisionSeq: 1,
        foldPublishedSeq: 0,
        lastAbandonedSeq: 0,
        liveCommittedSeq: 0,
        outboxCompactedThroughSeq: 0,
        drainLeaseOwner: null,
        drainLeaseExpiresAt: 0,
        drainLeaseEpoch: 0,
        contentPersistedAt: new Date(now - 120_000),
        contentFingerprint: 'fp',
        source: 'IODA',
      });
      outboxRows.push({
        _id: 'ob-ab',
        outboxKey: 'cf-r62-abandoned-only#1',
        eventId: 'cf-r62-abandoned-only',
        seq: 1,
        fingerprint: 'abandoned',
        emitTs: now - 120_000,
        event: {},
        payloadBytes: 2,
        status: 'abandoned',
        attemptCount: 0,
        nextAttemptAt: new Date(now - 1000),
        createdAt: new Date(now - 120_000),
      });

      expect(await repo.listPendingFoldOutboxEventIds(10, now)).toEqual(['cf-r62-abandoned-only']);
      await repo.deferFoldOutboxRetry('cf-r62-abandoned-only', 1, 10_000);
      expect((outboxRows[0]!['nextAttemptAt'] as Date).getTime()).toBeGreaterThan(now);

      outboxRows[0]!['nextAttemptAt'] = new Date(now - 1000);
      await agg.drainPendingFoldOutbox();
      expect(closures[0]!['foldPublishedSeq']).toBe(1);
      expect(outboxRows).toHaveLength(0);
      await agg.onModuleDestroy();
    });

    it('registers FoldJournal staging ownership before create so crashes leave cleanup pointers even under a frozen clock', async () => {
      const { foldRows, foldCursors, foldCol, dbService } = makeR62MongoDb();
      const writerA = new FoldJournalRepository(dbService as never);
      const writerB = new FoldJournalRepository(dbService as never);
      await writerA.onModuleInit();
      await writerB.onModuleInit();
      const frozenNow = Date.now();
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(frozenNow);
      try {
        const mkFold = (id: string, t: number) => ({
          specVersion: '0.7' as const,
          id,
          kind: 'x.veritas.global-event',
          title: `Event ${id}`,
          at: { t, worldDate: '2026-12-29' },
          author: { kind: 'ingest' as const, id: 'veritas' },
          capture: {
            scope: { workspace: 'veritas', space: 'netops' },
            mode: 'append' as const,
            capturedAt: new Date(t).toISOString(),
          },
          changes: [],
        });

        const origCreate = foldCol.create.getMockImplementation()!;
        foldCol.create.mockImplementationOnce(async (doc: Record<string, unknown>) => {
          // Cursor must ALREADY own stagedEventId/stagedEpoch before the unpublished row exists.
          expect(foldCursors[0]?.['stagedEventId']).toBe('evt-orphan');
          expect(foldCursors[0]?.['stagedEpoch']).toBe(1);
          return origCreate(doc);
        });
        // Simulate crash immediately after creating the unpublished journal row.
        foldCol.updateMany.mockRejectedValueOnce(new Error('crash after create'));
        const resA = await writerA.appendChecked([mkFold('evt-orphan', frozenNow)]);
        expect(resA.failed).toBe(1);
        expect(foldRows.some((r) => r['eventId'] === 'evt-orphan' && r['published'] === false)).toBe(true);
        expect(foldCursors[0]?.['stagedEventId']).toBe('evt-orphan');

        // Next lease holder writing a DIFFERENT event cleans up the orphaned unpublished row first.
        const resB = await writerB.appendChecked([mkFold('evt-clean', frozenNow + 10)]);
        expect(resB.written).toBe(1);
        expect(foldRows.some((r) => r['eventId'] === 'evt-orphan')).toBe(false);
        expect(foldRows.some((r) => r['eventId'] === 'evt-clean' && r['published'] === true)).toBe(true);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('fences EventsController MicroCache against stale in-flight reads after invalidation or fresh=1', async () => {
      const { dbService } = makeR62MongoDb();
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();
      const agg = new GlobalEventAggregationService(
        { get: jest.fn() } as unknown as ModuleRef,
        repo as never,
        undefined,
        [],
        undefined,
        [],
      );
      const ctrl = new EventsController(agg, repo);
      ctrl.onModuleInit();

      const openEv = mkR62Event('cf-r62-cache', Date.now() - 10_000, {
        metadata: { ongoing: true, endDate: null },
      });
      const closedEv = mkR62Event('cf-r62-cache', Date.now(), {
        metadata: { ongoing: false, endDate: new Date(Date.now() - 5000).toISOString() },
      });
      await repo.upsertEvent(openEv);

      let resolveDelayed!: (rows: unknown[]) => void;
      const delayedPromise = new Promise<unknown[]>((resolve) => {
        resolveDelayed = resolve;
      });
      const repoSpy = jest
        .spyOn(repo, 'getRecentEvents')
        .mockReturnValueOnce(delayedPromise as never);

      const reqA = ctrl.getRecent('50', 'network');
      await new Promise((r) => setImmediate(r));
      // Closure arrives and invalidates recent:* while Request A is still in flight.
      await agg.ingestExternalEvents([closedEv]);
      resolveDelayed([openEv]);
      await reqA;

      const afterInvalidation = await ctrl.getRecent('50', 'network');
      expect(repoSpy).toHaveBeenCalledTimes(2);
      expect(afterInvalidation[0]?.metadata?.['ongoing']).toBe(false);

      // Older request resolving after fresh=1 must not overwrite the newer cache entry.
      let resolveOld!: (rows: unknown[]) => void;
      const oldPromise = new Promise<unknown[]>((resolve) => {
        resolveOld = resolve;
      });
      repoSpy
        .mockReturnValueOnce(oldPromise as never)
        .mockResolvedValueOnce([closedEv] as never);
      const staleReq = ctrl.getRecent('50', 'network', undefined, undefined, undefined, '1');
      await new Promise((r) => setImmediate(r));
      const freshReq = await ctrl.getRecent('50', 'network', undefined, undefined, undefined, '1');
      expect(freshReq[0]?.metadata?.['ongoing']).toBe(false);
      resolveOld([openEv]);
      await staleReq;
      const cachedAfter = await ctrl.getRecent('50', 'network');
      expect(cachedAfter[0]?.metadata?.['ongoing']).toBe(false);
      expect(repoSpy).toHaveBeenCalledTimes(4);

      ctrl.onModuleDestroy();
      await agg.onModuleDestroy();
    });

    it('redacts long and short tokens in AbortError transport failures without corrupting unrelated words', async () => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const origFetch = globalThis.fetch;
      try {
        const http = new NetOpsHttpClient();
        // Long token echoed in AbortError via NetOpsHttpClient.
        globalThis.fetch = jest.fn(async () => {
          throw new DOMException('aborted Authorization: Bearer cf-super-secret-123456', 'AbortError');
        }) as unknown as typeof fetch;
        await expect(
          http.getJson({
            platform: 'cloudflare-radar',
            url: 'https://1.1.1.1/test-long',
            headers: { Authorization: 'Bearer cf-super-secret-123456' },
          }),
        ).rejects.toMatchObject({
          name: 'AbortError',
          message: expect.not.stringContaining('cf-super-secret-123456'),
        });

        // Short 2-char token "ab" must redact standalone "ab" without mangling "aborted".
        globalThis.fetch = jest.fn(async () => {
          throw new DOMException('aborted with ab token', 'AbortError');
        }) as unknown as typeof fetch;
        await expect(
          http.getJson({
            platform: 'cloudflare-radar',
            url: 'https://1.1.1.1/test-short',
            headers: { Authorization: 'Bearer ab' },
          }),
        ).rejects.toMatchObject({
          name: 'AbortError',
          message: 'aborted with [REDACTED] token',
        });

        // CloudflareRadarSignalAdapter redacts AbortError carrying short token "tok1" and preserves AbortError name.
        const fakeHttp = {
          getJson: jest.fn().mockRejectedValue(
            new DOMException('aborted with tok1 and Authorization: Bearer tok1', 'AbortError'),
          ),
        } as unknown as NetOpsHttpClient;
        const adapter = new CloudflareRadarSignalAdapter({
          http: fakeHttp,
          getToken: () => 'tok1',
        });
        let thrown: Error | null = null;
        const nowIso = new Date().toISOString();
        try {
          await adapter.fetchSignals({
            keywords: [],
            startDate: new Date(Date.now() - 3_600_000).toISOString(),
            endDate: nowIso,
          });
        } catch (err) {
          thrown = err as Error;
        }
        expect(thrown?.name).toBe('AbortError');
        expect(thrown?.message).not.toContain('tok1');
        expect(thrown?.message).toContain('[REDACTED]');
        expect(warnSpy.mock.calls.flat().join(' ')).not.toContain('tok1');
      } finally {
        globalThis.fetch = origFetch;
        warnSpy.mockRestore();
      }
    });
  });

  describe('Round 63 targeted regressions', () => {
    const makeR63MongoDb = (opts?: { deferIndexes?: Promise<void> }) => {
      const docs: Array<Record<string, unknown>> = [];
      const closures: Array<Record<string, unknown>> = [];
      const outboxRows: Array<Record<string, unknown>> = [];
      const foldRows: Array<Record<string, unknown>> = [];
      const foldCursors: Array<Record<string, unknown>> = [];
      const investigations: Array<Record<string, unknown>> = [];
      let nextId = 1;

      const readDotPath = (row: Record<string, unknown>, path: string): unknown => {
        const parts = path.split('.');
        let cur: unknown = row;
        for (let idx = 0; idx < parts.length; idx += 1) {
          const p = parts[idx]!;
          if (Array.isArray(cur)) {
            const rest = parts.slice(idx).join('.');
            return cur.map((el) =>
              el && typeof el === 'object' ? readDotPath(el as Record<string, unknown>, rest) : undefined,
            );
          }
          if (cur && typeof cur === 'object') {
            cur = (cur as Record<string, unknown>)[p];
          } else {
            return undefined;
          }
        }
        return cur;
      };

      const matchFilter = (row: Record<string, unknown>, filter: Record<string, unknown>): boolean => {
        for (const [k, cond] of Object.entries(filter)) {
          if (k === '$or' && Array.isArray(cond)) {
            if (!cond.some((sub) => matchFilter(row, sub as Record<string, unknown>))) return false;
            continue;
          }
          const val = k.includes('.') ? readDotPath(row, k) : row[k];
          if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
            const c = cond as Record<string, unknown>;
            if ('$size' in c) {
              if (!Array.isArray(val) || val.length !== c['$size']) return false;
            }
            if ('$in' in c && Array.isArray(c['$in'])) {
              const ok = c['$in'].some((item) =>
                item === null ? val === null || val === undefined : val === item,
              );
              if (!ok) return false;
            }
            if ('$nin' in c && Array.isArray(c['$nin'])) {
              const bad = c['$nin'].some((item) =>
                item === null ? val === null || val === undefined : val === item,
              );
              if (bad) return false;
            }
            if ('$ne' in c) {
              if (Array.isArray(val)) {
                if (val.includes(c['$ne'])) return false;
              } else if (val === c['$ne']) {
                return false;
              }
            }
            if ('$gt' in c) {
              const cmp = c['$gt'];
              const a = val instanceof Date ? val.getTime() : val;
              const b = cmp instanceof Date ? cmp.getTime() : cmp;
              if (!(typeof a === 'number' && typeof b === 'number' ? a > b : String(a ?? '') > String(b ?? ''))) {
                return false;
              }
            }
            if ('$gte' in c) {
              const cmp = c['$gte'];
              const a = val instanceof Date ? val.getTime() : val;
              const b = cmp instanceof Date ? cmp.getTime() : cmp;
              if (!(typeof a === 'number' && typeof b === 'number' ? a >= b : String(a ?? '') >= String(b ?? ''))) {
                return false;
              }
            }
            if ('$lt' in c) {
              const cmp = c['$lt'];
              const a = val instanceof Date ? val.getTime() : val;
              const b = cmp instanceof Date ? cmp.getTime() : cmp;
              if (!(typeof a === 'number' && typeof b === 'number' ? a < b : String(a ?? '') < String(b ?? ''))) {
                return false;
              }
            }
            if ('$lte' in c) {
              const cmp = c['$lte'];
              const a = val instanceof Date ? val.getTime() : val;
              const b = cmp instanceof Date ? cmp.getTime() : cmp;
              if (!(typeof a === 'number' && typeof b === 'number' ? a <= b : String(a ?? '') <= String(b ?? ''))) {
                return false;
              }
            }
            continue;
          }
          if (cond === null) {
            if (val !== null && val !== undefined) return false;
          } else if (cond instanceof Date) {
            if (!(val instanceof Date) || val.getTime() !== cond.getTime()) return false;
          } else if (cond instanceof mongoose.Types.ObjectId && val instanceof mongoose.Types.ObjectId) {
            if (!val.equals(cond)) return false;
          } else if (val !== cond) {
            return false;
          }
        }
        return true;
      };

      const applyUpdate = (row: Record<string, unknown>, update: Record<string, unknown>): boolean => {
        const hasOps = '$set' in update || '$push' in update || '$inc' in update;
        if (!hasOps) {
          let changed = false;
          for (const [k, v] of Object.entries(update)) {
            const prev = row[k];
            const same =
              prev instanceof Date && v instanceof Date ? prev.getTime() === v.getTime() : prev === v;
            if (!same) changed = true;
            row[k] = v;
          }
          return changed;
        }
        let changed = false;
        if (update['$set'] && typeof update['$set'] === 'object') {
          for (const [k, v] of Object.entries(update['$set'] as Record<string, unknown>)) {
            row[k] = v;
            changed = true;
          }
        }
        if (update['$inc'] && typeof update['$inc'] === 'object') {
          for (const [k, v] of Object.entries(update['$inc'] as Record<string, unknown>)) {
            row[k] = (typeof row[k] === 'number' ? (row[k] as number) : 0) + Number(v);
            changed = true;
          }
        }
        if (update['$push'] && typeof update['$push'] === 'object') {
          for (const [k, v] of Object.entries(update['$push'] as Record<string, unknown>)) {
            const arr = Array.isArray(row[k]) ? [...(row[k] as unknown[])] : [];
            arr.push(v);
            row[k] = arr;
            changed = true;
          }
        }
        return changed;
      };

      const makeCol = (rows: Array<Record<string, unknown>>, uniqueField?: string) => ({
        findOne: jest.fn(async (filter: Record<string, unknown>) => {
          const hit = rows.find((r) => matchFilter(r, filter));
          return hit ? { ...hit } : null;
        }),
        findById: jest.fn(async (id: string) => {
          const hit = rows.find((r) => r['_id'] === id || r['id'] === id);
          return hit ? { ...hit } : null;
        }),
        create: jest.fn(async (doc: Record<string, unknown>) => {
          if (uniqueField && rows.some((r) => r[uniqueField] === doc[uniqueField])) {
            throw Object.assign(new Error(`E11000 duplicate key on ${uniqueField}`), { code: 11000 });
          }
          const created = { _id: `r63-${nextId++}`, createdAt: new Date(), ...doc };
          rows.push(created);
          return { ...created };
        }),
        updateMany: jest.fn(async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
          let modified = 0;
          for (const row of rows) {
            if (!matchFilter(row, filter)) continue;
            if (applyUpdate(row, update)) modified += 1;
          }
          return modified;
        }),
        updateById: jest.fn(async (id: string, update: Record<string, unknown>) => {
          const hit = rows.find((r) => r['_id'] === id || r['id'] === id);
          if (!hit) return null;
          applyUpdate(hit, update);
          return { ...hit };
        }),
        deleteMany: jest.fn(async (filter: Record<string, unknown>) => {
          let deleted = 0;
          for (let i = rows.length - 1; i >= 0; i -= 1) {
            if (matchFilter(rows[i]!, filter)) {
              rows.splice(i, 1);
              deleted += 1;
            }
          }
          return deleted;
        }),
        find: jest.fn(
          async (
            filter: Record<string, unknown> = {},
            findOpts?: { sort?: Record<string, 1 | -1>; limit?: number; projection?: Record<string, 1> },
          ) => {
            let res = rows.filter((r) => matchFilter(r, filter));
            if (findOpts?.sort) {
              const entries = Object.entries(findOpts.sort);
              res = [...res].sort((a, b) => {
                for (const [f, dir] of entries) {
                  const av = a[f] instanceof Date ? (a[f] as Date).getTime() : a[f];
                  const bv = b[f] instanceof Date ? (b[f] as Date).getTime() : b[f];
                  if (av !== bv) {
                    if (av == null) return -1 * dir;
                    if (bv == null) return 1 * dir;
                    return (av < bv ? -1 : 1) * dir;
                  }
                }
                return 0;
              });
            }
            if (typeof findOpts?.limit === 'number') res = res.slice(0, findOpts.limit);
            return res.map((r) => {
              if (!findOpts?.projection) return { ...r };
              const proj: Record<string, unknown> = {};
              for (const k of Object.keys(findOpts.projection)) {
                if (k in r) proj[k] = r[k];
              }
              return proj;
            });
          },
        ),
        ensureIndexes: jest.fn(async () => {
          if (opts?.deferIndexes) await opts.deferIndexes;
        }),
      });

      const eventCol = makeCol(docs, 'eventId');
      const closureCol = makeCol(closures, 'eventId');
      const outboxCol = makeCol(outboxRows, 'outboxKey');
      const foldCol = makeCol(foldRows, 'eventId');
      const foldCursorCol = makeCol(foldCursors, 'key');
      const investigationCol = makeCol(investigations);
      const snapshotCol = makeCol([]);
      const dbService = {
        registerModel: jest.fn(),
        getRepository: jest.fn((name: string) => {
          if (name === 'GlobalEvent') return eventCol;
          if (name === 'GlobalEventClosure') return closureCol;
          if (name === 'GlobalEventFoldOutbox') return outboxCol;
          if (name === 'FoldJournal') return foldCol;
          if (name === 'FoldJournalCursor') return foldCursorCol;
          if (name === 'Investigation') return investigationCol;
          if (name === 'Snapshot') return snapshotCol;
          return makeCol([]);
        }),
      };
      return {
        docs,
        closures,
        outboxRows,
        foldRows,
        foldCursors,
        investigations,
        eventCol,
        closureCol,
        outboxCol,
        foldCol,
        foldCursorCol,
        investigationCol,
        dbService,
      };
    };

    const mkR63Event = (id: string, ingestedMs: number, overrides: Record<string, unknown> = {}) => {
      const startIso = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
      return {
        id,
        source: 'IODA',
        category: 'network' as const,
        severity: 'high' as const,
        title: 'Outage IR',
        description: 'BGP drop',
        timestamp: startIso,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
        magnitude: 0.8,
        location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
        metadata: { ongoing: true, endDate: null },
        provenance: {
          sourceTier: 'tier-2' as const,
          observationType: 'sensor' as const,
          observedAt: startIso,
          ingestedAt: new Date(ingestedMs).toISOString(),
          degradedMode: false,
        },
        ...overrides,
      };
    };

    it('fences watermark-only retries when rev 1 is abandoned during create and ignores already-published seqs in isAllocationStillLive', async () => {
      const { docs, closures, outboxRows, eventCol, dbService } = makeR63MongoDb();
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();
      const foldRepo = new FoldJournalRepository(dbService as never);
      await foldRepo.onModuleInit();
      const agg = new GlobalEventAggregationService(
        { get: jest.fn() } as unknown as ModuleRef,
        repo as never,
        foldRepo,
        [],
        undefined,
        [],
      );
      const t0 = Date.now() - 20_000;
      const sharedStartIso = new Date(t0 - 2 * 60 * 60 * 1000).toISOString();
      const initialEv = mkR63Event('cf-r63-wm-abandon', t0, { timestamp: sharedStartIso });
      const watermarkRetryEv = mkR63Event('cf-r63-wm-abandon', t0 + 10_000, {
        timestamp: sharedStartIso,
      });

      eventCol.create.mockRejectedValueOnce(new Error('initial create failed'));
      await expect(repo.upsertEvent(initialEv)).rejects.toThrow('initial create failed');
      expect(closures[0]?.['revisionSeq']).toBe(1);
      expect(outboxRows[0]?.['status']).toBe('staging');

      const origCreate = eventCol.create.getMockImplementation()!;
      eventCol.create.mockImplementationOnce(async (doc: Record<string, unknown>) => {
        closures[0]!['lastAbandonedSeq'] = 1;
        closures[0]!['foldPublishedSeq'] = 1;
        outboxRows.length = 0;
        return origCreate(doc);
      });

      const retryRes = await repo.upsertEvent(watermarkRetryEv);
      expect(retryRes.accepted).toBe(true);
      expect(retryRes.revisionSeq).toBe(2);
      expect(docs[0]?.['revisionSeq']).toBe(2);
      expect(
        outboxRows.find((r) => r['outboxKey'] === 'cf-r63-wm-abandon#2')?.['status'],
      ).toBe('committed');
      const sweep = await agg.drainPendingFoldOutbox();
      expect(sweep).toEqual({ drainedEvents: 1, publishedRevisions: 1 });
      const rows = await foldRepo.read({ limit: 10 });
      expect(rows[0]!.eventId).toContain(':rev:2:');

      // Already-published (not abandoned) sequence must not trigger spurious reallocation.
      const pubEv = mkR63Event('cf-r63-already-pub', t0);
      closures.push({
        _id: 'c-pub',
        eventId: 'cf-r63-already-pub',
        closed: false,
        revisionSeq: 1,
        foldPublishedSeq: 1,
        lastAbandonedSeq: 0,
        liveCommittedSeq: 0,
        outboxCompactedThroughSeq: 0,
        drainLeaseOwner: null,
        drainLeaseExpiresAt: 0,
        drainLeaseEpoch: 0,
        contentPersistedAt: new Date(t0),
        contentFingerprint: 'dummy',
        source: 'IODA',
      });
      const pubRes = await repo.upsertEvent(pubEv);
      expect(pubRes.accepted).toBe(true);
      await agg.onModuleDestroy();
    });

    it('never misclassifies fence failures whose event ID contains E11000 as duplicate journal successes', async () => {
      const { dbService } = makeR63MongoDb();
      const foldRepo = new FoldJournalRepository(dbService as never);
      await foldRepo.onModuleInit();
      const now = Date.now();
      const res = await foldRepo.appendChecked(
        [
          {
            specVersion: '0.7',
            id: 'urn:veritas:event:sidecar:node1:E11000-outage:rev:1:abc',
            kind: 'x.veritas.global-event',
            title: 'E11000-outage',
            at: { t: now, worldDate: '2026-12-29' },
            author: { kind: 'ingest', id: 'veritas' },
            capture: {
              scope: { workspace: 'veritas', space: 'netops' },
            },
            changes: [],
          },
        ],
        { assertFence: async () => false },
      );
      expect(res).toEqual({ written: 0, duplicate: 0, failed: 1 });
    });

    it('awaits unique index creation before allowing concurrent two-replica writes and fails closed on index errors', async () => {
      let releaseIndexes!: () => void;
      const deferred = new Promise<void>((resolve) => {
        releaseIndexes = resolve;
      });
      const shared = makeR63MongoDb({ deferIndexes: deferred });
      const repoA = new GlobalEventRepository(shared.dbService as never);
      const repoB = new GlobalEventRepository(shared.dbService as never);
      const foldA = new FoldJournalRepository(shared.dbService as never);
      const foldB = new FoldJournalRepository(shared.dbService as never);

      const initPromises = [
        repoA.onModuleInit(),
        repoB.onModuleInit(),
        foldA.onModuleInit(),
        foldB.onModuleInit(),
      ];
      const now = Date.now();
      const writeEventA = repoA.upsertEvent(mkR63Event('cf-r63-idx', now - 1000));
      const writeEventB = repoB.upsertEvent(mkR63Event('cf-r63-idx', now));
      const writeFoldA = foldA.appendChecked([
        {
          specVersion: '0.7',
          id: 'urn:veritas:idx:1',
          kind: 'x.veritas.global-event',
          title: 'Idx 1',
          at: { t: now, worldDate: '2026-12-29' },
          author: { kind: 'ingest', id: 'veritas' },
          capture: {
            scope: { workspace: 'veritas', space: 'netops' },
          },
          changes: [],
        },
      ]);
      const writeFoldB = foldB.appendChecked([
        {
          specVersion: '0.7',
          id: 'urn:veritas:idx:2',
          kind: 'x.veritas.global-event',
          title: 'Idx 2',
          at: { t: now + 1, worldDate: '2026-12-29' },
          author: { kind: 'ingest', id: 'veritas' },
          capture: {
            scope: { workspace: 'veritas', space: 'netops' },
          },
          changes: [],
        },
      ]);

      await new Promise((r) => setImmediate(r));
      expect(shared.eventCol.create).not.toHaveBeenCalled();
      expect(shared.foldCursorCol.create).not.toHaveBeenCalled();
      expect(shared.foldCol.create).not.toHaveBeenCalled();

      releaseIndexes();
      await Promise.all([...initPromises, writeEventA, writeEventB, writeFoldA, writeFoldB]);
      expect(shared.docs).toHaveLength(1);
      expect(shared.foldCursors).toHaveLength(1);
      expect(shared.foldRows).toHaveLength(2);

      // Rejected index build must fail closed on both repositories.
      const failing = makeR63MongoDb();
      failing.closureCol.ensureIndexes.mockRejectedValueOnce(new Error('index build denied'));
      failing.foldCursorCol.ensureIndexes.mockRejectedValueOnce(new Error('cursor index denied'));
      const badRepo = new GlobalEventRepository(failing.dbService as never);
      const badFold = new FoldJournalRepository(failing.dbService as never);
      await expect(badRepo.onModuleInit()).rejects.toThrow('index build denied');
      await badFold.onModuleInit();
      expect(badFold.enabled).toBe(false);
    });

    it('protects newly committed outbox rows from missing-ledger orphan cleanup while deleting genuine stale orphans', async () => {
      const { docs, closures, outboxRows, outboxCol, dbService } = makeR63MongoDb();
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();
      const now = Date.now();

      // Genuine stale orphan with no concurrent writer gets deleted conditionally.
      outboxRows.push({
        _id: 'orphan-old',
        outboxKey: 'cf-r63-orphan-clean#1',
        eventId: 'cf-r63-orphan-clean',
        seq: 1,
        status: 'staging',
        fingerprint: 'fp-old',
        emitTs: now - 120_000,
        createdAt: new Date(now - 120_000),
        event: {},
      });
      const cleanRes = await repo.repairOrDeferMissingLedgerOutbox('cf-r63-orphan-clean', now);
      expect(cleanRes).toBe('cleaned');
      expect(outboxRows).toHaveLength(0);
      expect(outboxCol.deleteMany).toHaveBeenCalledWith(
        expect.objectContaining({
          _id: 'orphan-old',
          outboxKey: 'cf-r63-orphan-clean#1',
          status: 'staging',
          fingerprint: 'fp-old',
        }),
      );

      // Concurrent writer creates ledger, commits live event, and inserts committed row before cleanup deletes.
      outboxRows.push({
        _id: 'orphan-race',
        outboxKey: 'cf-r63-orphan-race#1',
        eventId: 'cf-r63-orphan-race',
        seq: 1,
        status: 'staging',
        fingerprint: 'fp-stale',
        emitTs: now - 120_000,
        createdAt: new Date(now - 120_000),
        event: {},
      });
      const origFind = outboxCol.find.getMockImplementation()!;
      outboxCol.find.mockImplementationOnce(
        async (
          filter?: Record<string, unknown>,
          findOpts?: { sort?: Record<string, 1 | -1>; limit?: number; projection?: Record<string, 1> },
        ) => {
          const res = await origFind(filter, findOpts);
        closures.push({
          _id: 'c-race',
          eventId: 'cf-r63-orphan-race',
          closed: false,
          revisionSeq: 2,
          foldPublishedSeq: 0,
          lastAbandonedSeq: 0,
          liveCommittedSeq: 2,
          outboxCompactedThroughSeq: 0,
          drainLeaseOwner: null,
          drainLeaseExpiresAt: 0,
          drainLeaseEpoch: 0,
          contentPersistedAt: new Date(now),
          contentFingerprint: 'fp-new',
          source: 'IODA',
        });
        docs.push({ eventId: 'cf-r63-orphan-race', revisionSeq: 2 });
        outboxRows.push({
          _id: 'committed-new',
          outboxKey: 'cf-r63-orphan-race#2',
          eventId: 'cf-r63-orphan-race',
          seq: 2,
          status: 'committed',
          fingerprint: 'fp-new',
          emitTs: now,
          createdAt: new Date(now),
          event: { title: 'New committed' },
        });
        return res;
      });
      const raceRes = await repo.repairOrDeferMissingLedgerOutbox('cf-r63-orphan-race', now);
      expect(raceRes).toBe('bootstrapped');
      expect(outboxRows.some((r) => r['outboxKey'] === 'cf-r63-orphan-race#2')).toBe(true);
    });

    it('keeps evidence seed appends idempotent across post-push readback errors and concurrent duplicate requests', async () => {
      const { investigations, investigationCol, dbService } = makeR63MongoDb();
      const invRepo = new InvestigationRepository(dbService as never);
      await invRepo.onModuleInit();
      investigations.push({
        _id: 'inv-r63-idem',
        id: 'inv-r63-idem',
        query: 'r63-idem',
        name: 'R63 Idem',
        status: 'active',
        settings: { platforms: [], timeRange: '7d', limit: 50 },
        lastSnapshotId: null,
        lastScanId: null,
        linkedProjectDossierId: null,
        evidenceSeeds: [],
        sessionState: null,
        __v: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      const sidecar = new SidecarIngestService(
        invRepo,
        { prepareSeed: jest.fn(async (s: Record<string, unknown>) => s) } as never,
        [
          {
            nodeId: 'r63-seed-node',
            name: 'Seed Node',
            token: 'r63-seed-token-value',
            collectorType: 'mesh-gateway',
            defaultPrivacyScope: 'local-only',
          },
        ],
      );

      // Post-$push readback fails once -> addEvidenceSeed still resolves and replay key is saved.
      const origFindById = investigationCol.findById.getMockImplementation()!;
      investigationCol.findById.mockImplementationOnce(async (id: string) => origFindById(id));
      investigationCol.findById.mockImplementationOnce(async (id: string) => origFindById(id));
      investigationCol.findById.mockRejectedValueOnce(new Error('transient readback error'));

      const firstRes = await sidecar.ingestEvidenceSeeds('r63-seed-node', {
        investigationId: 'inv-r63-idem',
        seeds: [
          {
            kind: 'note',
            value: 'Evidence A',
            idempotencyKey: 'idem-seed-a',
          },
        ],
      });
      expect(firstRes.accepted).toBe(1);
      expect((investigations[0]!['evidenceSeeds'] as unknown[]).length).toBe(1);

      // Two concurrent calls with same idempotencyKey against a fresh SidecarIngestService instance
      // (simulating lost replay cache / separate replica) still append only once.
      const sidecar2 = new SidecarIngestService(
        invRepo,
        { prepareSeed: jest.fn(async (s: Record<string, unknown>) => s) } as never,
        [
          {
            nodeId: 'r63-seed-node',
            name: 'Seed Node',
            token: 'r63-seed-token-value',
            collectorType: 'mesh-gateway',
            defaultPrivacyScope: 'local-only',
          },
        ],
      );
      const [c1, c2] = await Promise.all([
        sidecar2.ingestEvidenceSeeds('r63-seed-node', {
          investigationId: 'inv-r63-idem',
          seeds: [{ kind: 'note', value: 'Evidence B', idempotencyKey: 'idem-seed-b' }],
        }),
        sidecar2.ingestEvidenceSeeds('r63-seed-node', {
          investigationId: 'inv-r63-idem',
          seeds: [{ kind: 'note', value: 'Evidence B', idempotencyKey: 'idem-seed-b' }],
        }),
      ]);
      expect(c1.accepted + c2.accepted).toBe(1);
      expect(c1.deduplicated + c2.deduplicated).toBe(1);
      expect((investigations[0]!['evidenceSeeds'] as unknown[]).length).toBe(2);
    });

    it('enforces versioned BSON ceiling across concurrent saveSessionState growth and addEvidenceSeed', async () => {
      const { investigations, investigationCol, dbService } = makeR63MongoDb();
      const invRepo = new InvestigationRepository(dbService as never);
      await invRepo.onModuleInit();
      investigations.push({
        _id: 'inv-r63-ver',
        id: 'inv-r63-ver',
        query: 'r63-ver',
        name: 'R63 Ver',
        status: 'active',
        settings: { platforms: [], timeRange: '7d', limit: 50 },
        lastSnapshotId: null,
        lastScanId: null,
        linkedProjectDossierId: null,
        evidenceSeeds: [],
        sessionState: {},
        __v: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      const baseBytes = measurePersistedBsonBytes(investigations[0]!)!;
      const tightLimit = baseBytes + 900;

      // Oversized saveSessionState itself throws InvestigationPayloadTooLargeError.
      await expect(
        invRepo.saveSessionState('inv-r63-ver', { blob: 'x'.repeat(2000) }, { maxPersistedBsonBytes: tightLimit }),
      ).rejects.toBeInstanceOf(InvestigationPayloadTooLargeError);

      // Delay seed append updateMany so saveSessionState grows doc and bumps __v first; retry must reject over budget.
      let delayedOnce = false;
      const origUpdateMany = investigationCol.updateMany.getMockImplementation()!;
      investigationCol.updateMany.mockImplementation(
        async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
          const isSeedWrite =
            '$push' in update ||
            Array.isArray((update['$set'] as Record<string, unknown> | undefined)?.['evidenceSeeds']);
          if (!delayedOnce && isSeedWrite) {
            delayedOnce = true;
            await invRepo.saveSessionState(
              'inv-r63-ver',
              { blob: 's'.repeat(600) },
              { maxPersistedBsonBytes: tightLimit },
            );
          }
          return origUpdateMany(filter, update);
        },
      );
      const bigSeed = {
        id: 'seed-tight',
        kind: 'note' as const,
        value: 'v'.repeat(400),
        label: 'Tight',
        status: 'pending' as const,
        notes: null,
        metadata: {},
        extractedEntities: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      await expect(
        invRepo.addEvidenceSeed('inv-r63-ver', bigSeed, { maxPersistedBsonBytes: tightLimit }),
      ).rejects.toBeInstanceOf(InvestigationPayloadTooLargeError);
    });

    it('returns more than 50 recently closed long-running outages in getRecentEvents with since', async () => {
      const { dbService } = makeR63MongoDb();
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();
      const now = Date.now();
      for (let i = 0; i < 80; i += 1) {
        await repo.upsertEvent(
          mkR63Event(`cf-r63-closed-${i}`, now - 1000 + i, {
            timestamp: new Date(now - 5 * 24 * 60 * 60 * 1000).toISOString(),
            metadata: { ongoing: false, endDate: new Date(now - 30 * 60_000 + i * 1000).toISOString() },
          }),
        );
      }
      for (let i = 0; i < 150; i += 1) {
        await repo.upsertEvent(
          mkR63Event(`cf-r63-point-${i}`, now - 1000 + i, {
            timestamp: new Date(now - 6 * 60 * 60 * 1000 + i * 1000).toISOString(),
            metadata: { ongoing: false, endDate: null },
          }),
        );
      }
      const res = await repo.getRecentEvents({
        limit: 120,
        since: new Date(now - 24 * 60 * 60 * 1000).toISOString(),
      });
      const closedCount = res.filter((e) => e.id.startsWith('cf-r63-closed-')).length;
      expect(closedCount).toBe(80);
    });

    it('accepts same-ID sidecar lifecycle closures without idempotencyKey while deduplicating identical replays', async () => {
      const { docs, dbService } = makeR63MongoDb();
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();
      const agg = new GlobalEventAggregationService(
        { get: jest.fn() } as unknown as ModuleRef,
        repo as never,
        undefined,
        [],
        undefined,
        [],
      );
      const sidecar = new SidecarIngestService(
        { findById: jest.fn(), addEvidenceSeed: jest.fn() } as never,
        { prepareSeed: jest.fn() } as never,
        [
          {
            nodeId: 'r63-lc',
            name: 'Lifecycle Node',
            token: 'r63-lc-token-secret',
            collectorType: 'mesh-gateway',
            defaultPrivacyScope: 'local-only',
          },
        ],
      );
      const startIso = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
      const endIso = new Date(Date.now() - 60_000).toISOString();
      const openPayload = {
        events: [
          {
            id: 'outage-lc',
            category: 'network' as const,
            severity: 'high' as const,
            title: 'Outage LC',
            timestamp: startIso,
            location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
            metadata: { ongoing: true, endDate: null },
          },
        ],
      };
      const closedPayload = {
        events: [
          {
            id: 'outage-lc',
            category: 'network' as const,
            severity: 'high' as const,
            title: 'Outage LC',
            timestamp: startIso,
            location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
            metadata: { ongoing: false, endDate: endIso },
          },
        ],
      };
      const emit = async (evs: unknown[]) => agg.ingestExternalEvents(evs as never);
      expect((await sidecar.ingestEvents('r63-lc', openPayload, emit)).accepted).toBe(1);
      expect((await sidecar.ingestEvents('r63-lc', openPayload, emit)).deduplicated).toBe(1);
      expect((await sidecar.ingestEvents('r63-lc', closedPayload, emit)).accepted).toBe(1);
      expect((await sidecar.ingestEvents('r63-lc', closedPayload, emit)).deduplicated).toBe(1);
      expect(docs.find((d) => d['eventId'] === 'sidecar:r63-lc:outage-lc')?.['ongoing']).toBe(false);
      await agg.onModuleDestroy();
    });

    it('keeps in-flight divergence cache writes intact when recent:* is invalidated by SSE events', async () => {
      const { dbService } = makeR63MongoDb();
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();
      const agg = new GlobalEventAggregationService(
        { get: jest.fn() } as unknown as ModuleRef,
        repo as never,
        undefined,
        [],
        undefined,
        [],
      );
      const ctrl = new EventsController(agg, repo);
      ctrl.onModuleInit();

      let resolveDiv!: (rows: unknown[]) => void;
      const divPromise = new Promise<unknown[]>((resolve) => {
        resolveDiv = resolve;
      });
      const repoSpy = jest.spyOn(repo, 'getRecentEvents').mockReturnValueOnce(divPromise as never);

      const divReq = ctrl.getDivergence('20', '48');
      await new Promise((r) => setImmediate(r));
      // Trigger recent:* invalidation via SSE emission while divergence is in flight.
      await agg.ingestExternalEvents([mkR63Event('cf-r63-sse-div', Date.now())]);
      resolveDiv([]);
      await divReq;
      expect(repoSpy).toHaveBeenCalledTimes(1);

      // Second divergence call hits cache instead of recomputing.
      await ctrl.getDivergence('20', '48');
      expect(repoSpy).toHaveBeenCalledTimes(1);

      // In-flight recent:* read MUST still skip caching on recent:* invalidation.
      let resolveRecent!: (rows: unknown[]) => void;
      const recentPromise = new Promise<unknown[]>((resolve) => {
        resolveRecent = resolve;
      });
      repoSpy.mockReturnValueOnce(recentPromise as never);
      const recReq = ctrl.getRecent('50', 'network');
      await new Promise((r) => setImmediate(r));
      await agg.ingestExternalEvents([mkR63Event('cf-r63-sse-rec', Date.now() + 1000)]);
      resolveRecent([]);
      await recReq;
      expect(repoSpy).toHaveBeenCalledTimes(2);
      await ctrl.getRecent('50', 'network');
      expect(repoSpy).toHaveBeenCalledTimes(3);

      ctrl.onModuleDestroy();
      await agg.onModuleDestroy();
    });
  });

  describe('Round 64 targeted regressions', () => {
    const makeR64MongoDb = () => {
      const docs: Array<Record<string, unknown>> = [];
      const closures: Array<Record<string, unknown>> = [];
      const outboxRows: Array<Record<string, unknown>> = [];
      const foldRows: Array<Record<string, unknown>> = [];
      const foldCursors: Array<Record<string, unknown>> = [];
      const investigations: Array<Record<string, unknown>> = [];
      let nextId = 1;

      const readDotPath = (row: Record<string, unknown>, path: string): unknown => {
        const parts = path.split('.');
        let cur: unknown = row;
        for (let idx = 0; idx < parts.length; idx += 1) {
          const p = parts[idx]!;
          if (Array.isArray(cur)) {
            const rest = parts.slice(idx).join('.');
            return cur.map((el) =>
              el && typeof el === 'object' ? readDotPath(el as Record<string, unknown>, rest) : undefined,
            );
          }
          if (cur && typeof cur === 'object') {
            cur = (cur as Record<string, unknown>)[p];
          } else {
            return undefined;
          }
        }
        return cur;
      };

      const setDotPath = (target: Record<string, unknown>, path: string, value: unknown): void => {
        const parts = path.split('.');
        let cur: Record<string, unknown> = target;
        for (let i = 0; i < parts.length - 1; i += 1) {
          const p = parts[i]!;
          if (!cur[p] || typeof cur[p] !== 'object' || Array.isArray(cur[p])) {
            cur[p] = {};
          }
          cur = cur[p] as Record<string, unknown>;
        }
        cur[parts[parts.length - 1]!] = value;
      };

      const applyProjection = (
        row: Record<string, unknown>,
        projection: Record<string, 1>,
      ): Record<string, unknown> => {
        const out: Record<string, unknown> = {};
        for (const [path, include] of Object.entries(projection)) {
          if (include !== 1) continue;
          const val = path.includes('.') ? readDotPath(row, path) : row[path];
          if (val !== undefined) {
            if (path.includes('.')) {
              setDotPath(out, path, val);
            } else {
              out[path] = val;
            }
          }
        }
        return out;
      };

      const matchFilter = (row: Record<string, unknown>, filter: Record<string, unknown>): boolean => {
        for (const [k, cond] of Object.entries(filter)) {
          if (k === '$or' && Array.isArray(cond)) {
            if (!cond.some((sub) => matchFilter(row, sub as Record<string, unknown>))) return false;
            continue;
          }
          const val = k.includes('.') ? readDotPath(row, k) : row[k];
          if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
            const c = cond as Record<string, unknown>;
            if ('$size' in c) {
              if (!Array.isArray(val) || val.length !== c['$size']) return false;
            }
            if ('$in' in c && Array.isArray(c['$in'])) {
              const ok = c['$in'].some((item) =>
                item === null ? val === null || val === undefined : val === item,
              );
              if (!ok) return false;
            }
            if ('$nin' in c && Array.isArray(c['$nin'])) {
              const bad = c['$nin'].some((item) =>
                item === null ? val === null || val === undefined : val === item,
              );
              if (bad) return false;
            }
            if ('$ne' in c) {
              if (Array.isArray(val)) {
                if (val.includes(c['$ne'])) return false;
              } else if (val === c['$ne']) {
                return false;
              }
            }
            if ('$gt' in c) {
              const cmp = c['$gt'];
              const a = val instanceof Date ? val.getTime() : val;
              const b = cmp instanceof Date ? cmp.getTime() : cmp;
              if (!(typeof a === 'number' && typeof b === 'number' && a > b)) return false;
            }
            if ('$gte' in c) {
              const cmp = c['$gte'];
              const a = val instanceof Date ? val.getTime() : val;
              const b = cmp instanceof Date ? cmp.getTime() : cmp;
              if (!(typeof a === 'number' && typeof b === 'number' && a >= b)) return false;
            }
            if ('$lt' in c) {
              const cmp = c['$lt'];
              const a = val instanceof Date ? val.getTime() : val;
              const b = cmp instanceof Date ? cmp.getTime() : cmp;
              if (!(typeof a === 'number' && typeof b === 'number' && a < b)) return false;
            }
            if ('$lte' in c) {
              const cmp = c['$lte'];
              const a = val instanceof Date ? val.getTime() : val;
              const b = cmp instanceof Date ? cmp.getTime() : cmp;
              if (!(typeof a === 'number' && typeof b === 'number' && a <= b)) return false;
            }
            continue;
          }
          if (cond === null) {
            if (val !== null && val !== undefined) return false;
          } else if (cond instanceof Date) {
            if (!(val instanceof Date) || val.getTime() !== cond.getTime()) return false;
          } else if (cond instanceof mongoose.Types.ObjectId && val instanceof mongoose.Types.ObjectId) {
            if (!val.equals(cond)) return false;
          } else if (val !== cond) {
            return false;
          }
        }
        return true;
      };

      const applyUpdate = (row: Record<string, unknown>, update: Record<string, unknown>): boolean => {
        const hasOps = '$set' in update || '$push' in update || '$inc' in update;
        if (!hasOps) {
          let changed = false;
          for (const [k, v] of Object.entries(update)) {
            const prev = row[k];
            const same =
              prev instanceof Date && v instanceof Date ? prev.getTime() === v.getTime() : prev === v;
            if (!same) changed = true;
            row[k] = v;
          }
          return changed;
        }
        let changed = false;
        if (update['$set'] && typeof update['$set'] === 'object') {
          for (const [k, v] of Object.entries(update['$set'] as Record<string, unknown>)) {
            row[k] = v;
            changed = true;
          }
        }
        if (update['$inc'] && typeof update['$inc'] === 'object') {
          for (const [k, v] of Object.entries(update['$inc'] as Record<string, unknown>)) {
            row[k] = (typeof row[k] === 'number' ? (row[k] as number) : 0) + Number(v);
            changed = true;
          }
        }
        if (update['$push'] && typeof update['$push'] === 'object') {
          for (const [k, v] of Object.entries(update['$push'] as Record<string, unknown>)) {
            const arr = Array.isArray(row[k]) ? [...(row[k] as unknown[])] : [];
            arr.push(v);
            row[k] = arr;
            changed = true;
          }
        }
        return changed;
      };

      const makeCol = (rows: Array<Record<string, unknown>>, uniqueField?: string) => ({
        findOne: jest.fn(async (filter: Record<string, unknown>) => {
          const hit = rows.find((r) => matchFilter(r, filter));
          return hit ? { ...hit } : null;
        }),
        findById: jest.fn(async (id: string) => {
          const hit = rows.find((r) => r['_id'] === id || r['id'] === id);
          return hit ? { ...hit } : null;
        }),
        create: jest.fn(async (doc: Record<string, unknown>) => {
          if (uniqueField && rows.some((r) => r[uniqueField] === doc[uniqueField])) {
            throw Object.assign(new Error(`E11000 duplicate key on ${uniqueField}`), { code: 11000 });
          }
          const created = { _id: `r64-${nextId++}`, createdAt: new Date(), ...doc };
          rows.push(created);
          return { ...created };
        }),
        updateMany: jest.fn(async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
          let modified = 0;
          for (const row of rows) {
            if (!matchFilter(row, filter)) continue;
            if (applyUpdate(row, update)) modified += 1;
          }
          return modified;
        }),
        updateById: jest.fn(async (id: string, update: Record<string, unknown>) => {
          const hit = rows.find((r) => r['_id'] === id || r['id'] === id);
          if (!hit) return null;
          applyUpdate(hit, update);
          return { ...hit };
        }),
        deleteMany: jest.fn(async (filter: Record<string, unknown>) => {
          let deleted = 0;
          for (let i = rows.length - 1; i >= 0; i -= 1) {
            if (matchFilter(rows[i]!, filter)) {
              rows.splice(i, 1);
              deleted += 1;
            }
          }
          return deleted;
        }),
        find: jest.fn(
          async (
            filter: Record<string, unknown> = {},
            findOpts?: { sort?: Record<string, 1 | -1>; limit?: number; projection?: Record<string, 1> },
          ) => {
            let res = rows.filter((r) => matchFilter(r, filter));
            if (findOpts?.sort) {
              const entries = Object.entries(findOpts.sort);
              res = [...res].sort((a, b) => {
                for (const [f, dir] of entries) {
                  const av = a[f] instanceof Date ? (a[f] as Date).getTime() : a[f];
                  const bv = b[f] instanceof Date ? (b[f] as Date).getTime() : b[f];
                  if (av !== bv) {
                    if (av == null) return -1 * dir;
                    if (bv == null) return 1 * dir;
                    return (av < bv ? -1 : 1) * dir;
                  }
                }
                return 0;
              });
            }
            if (typeof findOpts?.limit === 'number') res = res.slice(0, findOpts.limit);
            return res.map((r) =>
              findOpts?.projection ? applyProjection(r, findOpts.projection) : { ...r },
            );
          },
        ),
        ensureIndexes: jest.fn(async () => undefined),
      });

      const eventCol = makeCol(docs, 'eventId');
      const closureCol = makeCol(closures, 'eventId');
      const outboxCol = makeCol(outboxRows, 'outboxKey');
      const foldCol = makeCol(foldRows, 'eventId');
      const foldCursorCol = makeCol(foldCursors, 'key');
      const investigationCol = makeCol(investigations, '_id');
      const noopCol = makeCol([]);

      const dbService = {
        registerModel: jest.fn(),
        getRepository: jest.fn((name: string) => {
          if (name === 'GlobalEvent') return eventCol;
          if (name === 'GlobalEventClosure') return closureCol;
          if (name === 'GlobalEventFoldOutbox') return outboxCol;
          if (name === 'FoldJournal') return foldCol;
          if (name === 'FoldJournalCursor') return foldCursorCol;
          if (name === 'Investigation') return investigationCol;
          return noopCol;
        }),
      };

      return {
        docs,
        closures,
        outboxRows,
        foldRows,
        foldCursors,
        investigations,
        eventCol,
        closureCol,
        outboxCol,
        foldCol,
        foldCursorCol,
        investigationCol,
        dbService,
      };
    };

    const mkR64Event = (id: string, ingestedMs: number, overrides: Record<string, unknown> = {}) => {
      const iso = new Date(ingestedMs).toISOString();
      return {
        id,
        source: 'Cloudflare Radar',
        category: 'network' as const,
        severity: 'high' as const,
        title: `Event ${id}`,
        description: `Desc ${id}`,
        timestamp: new Date(ingestedMs - 60_000).toISOString(),
        location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR', region: 'me' },
        magnitude: 0.8,
        metadata: { ongoing: true, endDate: null },
        expiresAt: new Date(ingestedMs + 7 * 24 * 60 * 60 * 1000).toISOString(),
        provenance: {
          sourceTier: 'tier-1' as const,
          observationType: 'sensor' as const,
          observedAt: new Date(ingestedMs - 60_000).toISOString(),
          ingestedAt: iso,
          degradedMode: false,
        },
        ...overrides,
      };
    };

    it('requires durable commitment before acking and preserves committed staging rows after live expiry', async () => {
      const { docs, closures, outboxRows, outboxCol, dbService } = makeR64MongoDb();
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();

      const now = Date.now();
      const origUpdateMany = outboxCol.updateMany.getMockImplementation()!;
      outboxCol.updateMany.mockRejectedValueOnce(new Error('outbox promotion failed'));
      await expect(repo.upsertEvent(mkR64Event('cf-r64-commit-fail', now))).rejects.toThrow(
        /outbox promotion failed/,
      );

      outboxCol.updateMany.mockImplementation(origUpdateMany);
      const retried = await repo.upsertEvent(mkR64Event('cf-r64-commit-fail', now + 1000));
      expect(retried.accepted).toBe(true);
      expect(
        outboxRows.some(
          (r) => r['outboxKey'] === 'cf-r64-commit-fail#1' && r['status'] === 'committed',
        ),
      ).toBe(true);

      // Simulate live doc expiring via TTL while outbox row remained 'staging' after liveCommittedSeq was recorded.
      const row = outboxRows.find((r) => r['outboxKey'] === 'cf-r64-commit-fail#1')!;
      row['status'] = 'staging';
      row['createdAt'] = new Date(now - 120_000);
      const ledger = closures.find((c) => c['eventId'] === 'cf-r64-commit-fail')!;
      ledger['liveCommittedSeq'] = 1;
      docs.splice(
        docs.findIndex((d) => d['eventId'] === 'cf-r64-commit-fail'),
        1,
      );
      const rec = await repo.reconcileStagingOutboxRow('cf-r64-commit-fail', row as never, now);
      expect(rec).toBe('committed');
      expect(row['status']).toBe('committed');
    });

    it('enforces metadata-only provenance ordering across post-TTL replays and live watermark CAS', async () => {
      const { docs, eventCol, dbService } = makeR64MongoDb();
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();

      const now = Date.now();
      const mkMetaOnly = (ingestedMs: number, title: string, extraMeta: Record<string, unknown> = {}) => ({
        id: 'cf-r64-meta-prov',
        source: 'Cloudflare Radar',
        category: 'network' as const,
        severity: 'high' as const,
        title,
        description: title,
        timestamp: new Date(now - 120_000).toISOString(),
        location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
        magnitude: 0.7,
        metadata: {
          ongoing: true,
          endDate: null,
          provenance: {
            sourceTier: 'tier-1',
            observationType: 'sensor',
            observedAt: new Date(now - 120_000).toISOString(),
            ingestedAt: new Date(ingestedMs).toISOString(),
            degradedMode: false,
          },
          ...extraMeta,
        },
        expiresAt: new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString(),
      });

      expect((await repo.upsertEvent(mkMetaOnly(now, 'Meta v1'))).accepted).toBe(true);
      // Concurrent writer bumps metadata.provenance.ingestedAt between read and CAS updateMany -> CAS must reject stale write.
      const origUpdateMany = eventCol.updateMany.getMockImplementation()!;
      let injected = false;
      eventCol.updateMany.mockImplementation(
        async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
          if (!injected && 'metadata.provenance.ingestedAt' in filter) {
            injected = true;
            const live = docs.find((d) => d['eventId'] === 'cf-r64-meta-prov')!;
            live['metadata'] = {
              ...(live['metadata'] as Record<string, unknown>),
              provenance: {
                ...(((live['metadata'] as Record<string, unknown>)['provenance'] as Record<string, unknown>)),
                ingestedAt: new Date(now + 60_000).toISOString(),
              },
            };
          }
          return origUpdateMany(filter, update);
        },
      );
      expect((await repo.upsertEvent(mkMetaOnly(now + 10_000, 'Meta stale'))).accepted).toBe(false);

      // Post-TTL stale replay with metadata-only provenance is also rejected by the durable ledger.
      docs.splice(0, docs.length);
      expect((await repo.upsertEvent(mkMetaOnly(now - 10_000, 'Meta post-TTL stale'))).accepted).toBe(
        false,
      );
      expect(docs).toHaveLength(0);
    });

    it('hydrates only selected candidates under the aggregate byte budget using Phase 1 projections', async () => {
      const { eventCol, dbService } = makeR64MongoDb();
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();

      const now = Date.now();
      const bigBlob = 'z'.repeat(120 * 1024);
      for (let i = 0; i < 6; i += 1) {
        await repo.upsertEvent(
          mkR64Event(`cf-r64-big-${i}`, now - i * 1000, {
            title: `Shared Outage Title Alpha`,
            description: `Big ${i}`,
            timestamp: new Date(now - i * 60_000).toISOString(),
            metadata: {
              ongoing: i % 2 === 0,
              endDate: i % 2 === 0 ? null : new Date(now - 10_000).toISOString(),
              blob: bigBlob,
            },
          }),
        );
      }

      eventCol.find.mockClear();
      const budget = 300 * 1024;
      const results = await repo.getRecentEvents({
        limit: 6,
        since: new Date(now - 24 * 60 * 60 * 1000).toISOString(),
        maxHydratedBytes: budget,
        selectCandidates: (cands) => cands.slice(0, 4),
      });

      const phase1Calls = eventCol.find.mock.calls.filter(
        (c) => Boolean((c[1] as { projection?: unknown } | undefined)?.projection),
      );
      const phase2Calls = eventCol.find.mock.calls.filter(
        (c) => Boolean((c[0] as { eventId?: { $in?: unknown } } | undefined)?.eventId?.$in),
      );
      expect(phase1Calls.length).toBe(3);
      expect(phase2Calls.length).toBeGreaterThanOrEqual(1);
      const hydratedIds = phase2Calls.flatMap(
        (c) => ((c[0] as { eventId: { $in: string[] } }).eventId.$in),
      );
      expect(hydratedIds).not.toContain('cf-r64-big-4');
      expect(hydratedIds).not.toContain('cf-r64-big-5');
      const totalBytes = results.reduce(
        (sum, ev) => sum + Buffer.byteLength(JSON.stringify(ev), 'utf8'),
        0,
      );
      expect(totalBytes).toBeLessThanOrEqual(budget);
      expect(results.length).toBeGreaterThanOrEqual(1);
      expect(results.length).toBeLessThan(4);
      expect(DEFAULT_MAX_RECENT_HYDRATED_BYTES).toBe(8 * 1024 * 1024);
    });

    it('accepts implicit A->B->A sidecar revisions across requests and within one batch while deduplicating consecutive replays', async () => {
      const { dbService } = makeR64MongoDb();
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();
      const agg = new GlobalEventAggregationService(
        { get: jest.fn() } as unknown as ModuleRef,
        repo as never,
        undefined,
        [],
        undefined,
        [],
      );
      const sidecar = new SidecarIngestService(undefined, undefined, [
        {
          nodeId: 'r64-aba',
          name: 'ABA Node',
          token: 'r64-aba-secret-token',
          collectorType: 'mesh-gateway',
          defaultPrivacyScope: 'local-only',
        },
      ]);
      const baseTs = new Date(Date.now() - 120_000).toISOString();
      const mkItem = (severity: 'low' | 'high', offsetMs: number, idempotencyKey?: string) => ({
        id: 'evt-aba',
        category: 'network' as const,
        severity,
        title: `State ${severity}`,
        timestamp: baseTs,
        location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
        provenance: { ingestedAt: new Date(Date.parse(baseTs) + offsetMs).toISOString() },
        ...(idempotencyKey ? { idempotencyKey } : {}),
      });
      const emit = async (evs: unknown[]) => agg.ingestExternalEvents(evs as never);

      expect((await sidecar.ingestEvents('r64-aba', { events: [mkItem('low', 1000)] }, emit)).accepted).toBe(1);
      expect((await sidecar.ingestEvents('r64-aba', { events: [mkItem('low', 1000)] }, emit)).deduplicated).toBe(1);
      expect((await sidecar.ingestEvents('r64-aba', { events: [mkItem('high', 2000)] }, emit)).accepted).toBe(1);
      expect((await sidecar.ingestEvents('r64-aba', { events: [mkItem('low', 3000)] }, emit)).accepted).toBe(1);

      const emittedTitles: string[] = [];
      const batchRes = await sidecar.ingestEvents(
        'r64-aba',
        {
          events: [
            mkItem('high', 3000),
            mkItem('low', 4000),
            mkItem('high', 3000),
            mkItem('high', 3000, 'explicit-key-1'),
            mkItem('high', 3000, 'explicit-key-1'),
          ],
        },
        async (evs) => {
          for (const e of evs) emittedTitles.push(e.title);
          return { accepted: evs.length, deduplicated: 0 };
        },
      );
      expect(batchRes.accepted).toBe(4);
      expect(batchRes.deduplicated).toBe(1);
      expect(emittedTitles).toEqual(['State high', 'State low', 'State high', 'State high']);
      await agg.onModuleDestroy();
    });

    it('deduplicates already-persisted sidecar evidence seeds before preview sizing on near-ceiling investigations', async () => {
      const { investigations, dbService } = makeR64MongoDb();
      const invRepo = new InvestigationRepository(dbService as never);
      await invRepo.onModuleInit();

      const nodeCfg = [
        {
          nodeId: 'r64-seed-node',
          name: 'Seed Node',
          token: 'r64-seed-node-token',
          collectorType: 'mesh-gateway',
          defaultPrivacyScope: 'local-only' as const,
        },
      ];
      const invId = 'inv-r64-near-cap';
      investigations.push({
        _id: invId,
        id: invId,
        query: 'near-cap',
        name: 'Near Cap',
        status: 'active',
        settings: { platforms: [], timeRange: '7d', limit: 50 },
        lastSnapshotId: null,
        lastScanId: null,
        linkedProjectDossierId: null,
        evidenceSeeds: [],
        sessionState: null,
        __v: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      const sidecar1 = new SidecarIngestService(
        invRepo,
        { prepareSeed: jest.fn(async (s: Record<string, unknown>) => s) } as never,
        nodeCfg,
      );
      const payload = {
        investigationId: invId,
        seeds: [
          {
            kind: 'note' as const,
            value: 'big-seed',
            metadata: { pad: 'p'.repeat(200 * 1024) },
            idempotencyKey: 'idem-near-cap',
          },
        ],
      };
      expect((await sidecar1.ingestEvidenceSeeds('r64-seed-node', payload)).accepted).toBe(1);
      const doc = investigations[0]!;
      const curSize = measurePersistedBsonBytes(doc)!;
      doc['sessionState'] = {
        filler: 'f'.repeat(Math.max(0, MAX_PERSISTED_INVESTIGATION_BYTES - curSize - 1024)),
      };

      const sidecar2 = new SidecarIngestService(
        invRepo,
        { prepareSeed: jest.fn(async (s: Record<string, unknown>) => s) } as never,
        nodeCfg,
      );
      const retryRes = await sidecar2.ingestEvidenceSeeds('r64-seed-node', payload);
      expect(retryRes.accepted).toBe(0);
      expect(retryRes.deduplicated).toBe(1);
    });

    it('enforces default 12 MiB seed ceiling, allows small metadata updates on 13 MiB docs, and maps size errors to HTTP 413', async () => {
      const { investigations, dbService } = makeR64MongoDb();
      const invRepo = new InvestigationRepository(dbService as never);
      await invRepo.onModuleInit();

      const invId = 'inv-r64-over12';
      investigations.push({
        _id: invId,
        id: invId,
        query: 'over12',
        name: 'Original Name',
        status: 'active',
        settings: { platforms: [], timeRange: '7d', limit: 50 },
        lastSnapshotId: null,
        lastScanId: null,
        linkedProjectDossierId: null,
        evidenceSeeds: [],
        sessionState: { big: 'x'.repeat(13 * 1024 * 1024) },
        __v: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      const controller = new InvestigationController(
        invRepo,
        {
          prepareSeed: jest.fn(async (s: Record<string, unknown>) => s),
          buildDossier: jest.fn(() => ({})),
        } as never,
        {
          findByInvestigationId: jest.fn(async () => null),
          findAll: jest.fn(async () => []),
          save: jest.fn(async () => ({ _id: 'dossier-1', id: 'dossier-1' })),
        } as never,
        { findByInvestigationId: jest.fn(async () => null) } as never,
        {} as never,
        {} as never,
        {} as never,
        {
          extractAddressCandidates: jest.fn(() => []),
          buildFromInvestigation: jest.fn(() => ({})),
          compareAgainstMany: jest.fn(() => []),
        } as never,
        { buildSummary: jest.fn(async () => ({})) } as never,
        {} as never,
      );

      // Rename, dossier link, and shrinking sessionState succeed on pre-existing 13 MiB investigation.
      await expect(controller.renameInvestigation(invId, { name: 'Renamed' })).resolves.toEqual({
        success: true,
      });
      expect(investigations[0]!['name']).toBe('Renamed');
      await expect(controller.buildProjectDossier(invId)).resolves.toMatchObject({ success: true });
      expect(investigations[0]!['linkedProjectDossierId']).toBe('dossier-1');

      // Ordinary addEvidenceSeed enforces default 12 MiB ceiling and translates to PayloadTooLargeException (413).
      await expect(
        controller.addEvidenceSeed(invId, { kind: 'note', value: 'too-big-now' }),
      ).rejects.toBeInstanceOf(PayloadTooLargeException);

      // Growing sessionState throws 413, while shrinking sessionState succeeds.
      await expect(
        controller.saveSessionState(invId, {
          sessionState: { big: 'x'.repeat(13 * 1024 * 1024 + 4096) },
        }),
      ).rejects.toBeInstanceOf(PayloadTooLargeException);
      await expect(
        controller.saveSessionState(invId, { sessionState: { big: 'small' } }),
      ).resolves.toEqual({ success: true });

      // GlobalExceptionFilter maps InvestigationPayloadTooLargeError to HTTP 413.
      const filter = new GlobalExceptionFilter();
      const statusSpy = jest.fn().mockReturnThis();
      const jsonSpy = jest.fn();
      filter.catch(new InvestigationPayloadTooLargeError(invId, 13_000_000, 12_000_000), {
        switchToHttp: () => ({
          getResponse: () => ({ status: statusSpy, json: jsonSpy }),
          getRequest: () => ({ method: 'PATCH', url: '/investigations/test' }),
        }),
      } as never);
      expect(statusSpy).toHaveBeenCalledWith(413);
    });

    it('fences expired Fold journal writer duplicate-key cleanup so successor epoch staging rows survive', async () => {
      const { foldRows, foldCursors, foldCol, dbService } = makeR64MongoDb();
      const writerA = new FoldJournalRepository(dbService as never);
      const writerB = new FoldJournalRepository(dbService as never);
      await writerA.onModuleInit();
      await writerB.onModuleInit();

      const now = Date.now();
      const makeFoldEv = (id: string, title: string) => ({
        specVersion: '0.7' as const,
        id,
        kind: 'x.veritas.global-event',
        title,
        at: { t: now, worldDate: '2026-12-28' },
        author: { kind: 'ingest' as const, id: 'urn:veritas:test' },
        capture: { scope: { workspace: 'veritas', space: 'global-events' } },
        changes: [],
      });

      const origCreate = foldCol.create.getMockImplementation()!;
      let pausedOnce = false;
      foldCol.create.mockImplementation(async (doc: Record<string, unknown>) => {
        if (!pausedOnce && doc['eventId'] === 'urn:veritas:r64-dup') {
          pausedOnce = true;
          // Expire Writer A's lease and let Writer B acquire epoch 2 and stage the same event.
          const cursor = foldCursors.find((c) => c['key'] === 'tail')!;
          cursor['lockExpiresAt'] = 0;
          const bRes = await writerB.appendChecked([makeFoldEv('urn:veritas:r64-dup', 'Writer B')]);
          expect(bRes).toEqual({ written: 1, duplicate: 0, failed: 0 });
        }
        return origCreate(doc);
      });

      const aRes = await writerA.appendChecked([makeFoldEv('urn:veritas:r64-dup', 'Writer A')]);
      expect(aRes.written).toBe(0);
      expect(foldRows.filter((r) => r['eventId'] === 'urn:veritas:r64-dup')).toHaveLength(1);
      expect(
        (foldRows[0]!['event'] as Record<string, unknown>)['title'],
      ).toBe('Writer B');
    });

    it('preserves MicroCache in-flight fence across more than 500 intervening keys', async () => {
      const { dbService } = makeR64MongoDb();
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();
      const agg = new GlobalEventAggregationService(
        { get: jest.fn() } as unknown as ModuleRef,
        repo as never,
        undefined,
        [],
        undefined,
        [],
      );
      const ctrl = new EventsController(agg, repo);
      ctrl.onModuleInit();

      let resolveOld!: (rows: unknown[]) => void;
      const oldPromise = new Promise<unknown[]>((resolve) => {
        resolveOld = resolve;
      });
      const oldEv = mkR64Event('cf-r64-cache-old', Date.now() - 5000, { title: 'Old' });
      const newEv = mkR64Event('cf-r64-cache-new', Date.now(), { title: 'New' });
      const repoSpy = jest.spyOn(repo, 'getRecentEvents').mockReturnValueOnce(oldPromise as never);

      const reqOld = ctrl.getRecent('50', 'network');
      await new Promise((r) => setImmediate(r));

      // Create >500 distinct uncompleted cache keys while reqOld is in flight.
      const pendingFillers: Array<Promise<unknown>> = [];
      const fillerResolvers: Array<(rows: unknown[]) => void> = [];
      for (let i = 0; i < 510; i += 1) {
        let res!: (rows: unknown[]) => void;
        const p = new Promise<unknown[]>((resolve) => {
          res = resolve;
        });
        fillerResolvers.push(res);
        repoSpy.mockReturnValueOnce(p as never);
        pendingFillers.push(ctrl.getRecent('50', 'network', `r64-fill-${i}`));
      }

      // Newer fresh=1 request completes before reqOld.
      repoSpy.mockResolvedValueOnce([newEv] as never);
      const reqNew = await ctrl.getRecent('50', 'network', undefined, undefined, undefined, '1');
      expect(reqNew[0]?.id).toBe('cf-r64-cache-new');

      // Now reqOld resolves and must NOT overwrite reqNew's cached entry.
      resolveOld([oldEv]);
      await reqOld;
      for (const r of fillerResolvers) r([]);
      await Promise.all(pendingFillers);

      const cachedAfter = await ctrl.getRecent('50', 'network');
      expect(cachedAfter[0]?.id).toBe('cf-r64-cache-new');

      ctrl.onModuleDestroy();
      await agg.onModuleDestroy();
    });

    it('orders same-collector sidecar retries by clamped collector time and rejects post-TTL stale retries', async () => {
      const { docs, dbService } = makeR64MongoDb();
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();
      const agg = new GlobalEventAggregationService(
        { get: jest.fn() } as unknown as ModuleRef,
        repo as never,
        undefined,
        [],
        undefined,
        [],
      );
      const sidecar = new SidecarIngestService(undefined, undefined, [
        {
          nodeId: 'r64-col',
          name: 'Collector Node',
          token: 'r64-col-token-value',
          collectorType: 'mesh-gateway',
          defaultPrivacyScope: 'local-only',
        },
      ]);

      const now = Date.now();
      const tStart = new Date(now - 300_000).toISOString();
      const v1Payload = {
        events: [
          {
            id: 'evt-retry',
            category: 'network' as const,
            severity: 'low' as const,
            title: 'Retry v1 low',
            timestamp: tStart,
            location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
            metadata: { ongoing: true, endDate: null },
            provenance: { ingestedAt: new Date(now - 60_000).toISOString() },
          },
        ],
      };
      const v2Payload = {
        events: [
          {
            id: 'evt-retry',
            category: 'network' as const,
            severity: 'critical' as const,
            title: 'Retry v2 critical',
            timestamp: tStart,
            location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
            metadata: { ongoing: true, endDate: null },
            provenance: { ingestedAt: new Date(now - 30_000).toISOString() },
          },
        ],
      };

      const emit = async (evs: unknown[]) => agg.ingestExternalEvents(evs as never);
      // 1. v1 fails persistence -> 503.
      await expect(
        sidecar.ingestEvents('r64-col', v1Payload, async () => ({
          accepted: 0,
          deduplicated: 0,
          failedEventIds: ['sidecar:r64-col:evt-retry'],
        })),
      ).rejects.toThrow(/retry required/i);

      // 2. v2 succeeds with critical severity.
      expect((await sidecar.ingestEvents('r64-col', v2Payload, emit)).accepted).toBe(1);
      expect(docs[0]?.['severity']).toBe('critical');

      // 3. Delayed v1 retries and is acknowledged as deduplicated without downgrading v2.
      const retryRes = await sidecar.ingestEvents('r64-col', v1Payload, emit);
      expect(retryRes.accepted).toBe(0);
      expect(retryRes.deduplicated).toBe(1);
      expect(docs[0]?.['severity']).toBe('critical');

      // 4. Even after live doc expires via TTL, stale v1 retry is rejected by durable ledger collector watermark.
      docs.splice(0, docs.length);
      const postTtlRetry = await sidecar.ingestEvents('r64-col', v1Payload, emit);
      expect(postTtlRetry.accepted).toBe(0);
      expect(postTtlRetry.deduplicated).toBe(1);
      expect(docs).toHaveLength(0);

      // 5. Far-future collector clock (2099) is clamped so a normal v2 update still succeeds.
      await sidecar.ingestEvents(
        'r64-col',
        {
          events: [
            {
              id: 'evt-future-col',
              category: 'network' as const,
              severity: 'low' as const,
              title: 'Future collector',
              timestamp: tStart,
              location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
              metadata: { ongoing: true, endDate: null },
              provenance: { ingestedAt: '2099-01-01T00:00:00.000Z' },
            },
          ],
        },
        emit,
      );
      const afterFuture = await sidecar.ingestEvents(
        'r64-col',
        {
          events: [
            {
              id: 'evt-future-col',
              category: 'network' as const,
              severity: 'critical' as const,
              title: 'After future collector',
              timestamp: tStart,
              location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
              metadata: { ongoing: true, endDate: null },
              provenance: { ingestedAt: new Date(Date.now() + 2_000).toISOString() },
            },
          ],
        },
        emit,
      );
      expect(afterFuture.accepted).toBe(1);
      expect(docs[0]?.['severity']).toBe('critical');
      await agg.onModuleDestroy();
    });

    it('rotates RIPEstat watchlist round-robin across budget timeouts and names skipped countries in health', async () => {
      const watchlist = [
        'IR', 'UA', 'SD', 'MM', 'VE', 'SY', 'YE', 'RU', 'CN', 'CU', 'PK', 'IQ', 'BY', 'KP', 'TR',
      ];
      const fetched = new Set<string>();
      const makeStats = () => [
        { timeline: [{ starttime: '2026-12-21T00:00:00', endtime: '2026-12-21T00:00:00' }], v4_prefixes_ris: 5000, asns_ris: 400 },
        { timeline: [{ starttime: '2026-12-28T00:00:00', endtime: '2026-12-28T00:00:00' }], v4_prefixes_ris: 5000, asns_ris: 400 },
      ];
      const adapter = new RipeStatSignalAdapter({
        nowFn: fixedNowFn,
        watchlist: () => watchlist,
        pollBudgetMs: 90,
        http: new NetOpsHttpClient({
          nowFn: fixedNowFn,
          rateLimiter: fastLimiter(),
          fetchFn: jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
            const cc = new URL(String(url)).searchParams.get('resource')!;
            await new Promise<void>((resolve, reject) => {
              const t = setTimeout(resolve, 25);
              init?.signal?.addEventListener(
                'abort',
                () => {
                  clearTimeout(t);
                  reject(new DOMException('budget', 'AbortError'));
                },
                { once: true },
              );
            });
            fetched.add(cc);
            return jsonResponse({ status: 'ok', status_code: 200, data: { resource: cc, stats: makeStats() } });
          }) as unknown as typeof fetch,
        }),
      });

      let sawSkippedMessage = false;
      for (let poll = 0; poll < 8 && fetched.size < watchlist.length; poll += 1) {
        try {
          await adapter.fetchSignals({
            keywords: [],
            startDate: '2026-12-21T00:00:00Z',
            endDate: '2026-12-28T00:00:00Z',
          });
        } catch {
          // Expected only if 0 countries completed within a tight timer tick.
        }
        const errText = adapter.getHealth().lastError ?? '';
        if (/budget elapsed/i.test(errText) && /skipped:\s*[A-Z]{2}/.test(errText)) {
          sawSkippedMessage = true;
        }
      }
      expect(sawSkippedMessage).toBe(true);
      expect(fetched.size).toBe(watchlist.length);
      for (const tailCc of ['PK', 'IQ', 'BY', 'KP', 'TR']) {
        expect(fetched.has(tailCc)).toBe(true);
      }
    });
  });

  describe('Round 65 targeted regressions', () => {
    const makeR65MongoDb = () => {
      const docs: Array<Record<string, unknown>> = [];
      const closures: Array<Record<string, unknown>> = [];
      const outboxRows: Array<Record<string, unknown>> = [];
      const foldRows: Array<Record<string, unknown>> = [];
      const foldCursors: Array<Record<string, unknown>> = [];
      const investigations: Array<Record<string, unknown>> = [];
      let nextId = 1;

      const hasDotPath = (obj: Record<string, unknown>, path: string): boolean => {
        const parts = path.split('.');
        let cur: unknown = obj;
        for (const p of parts) {
          if (cur && typeof cur === 'object' && p in (cur as Record<string, unknown>)) {
            cur = (cur as Record<string, unknown>)[p];
          } else {
            return false;
          }
        }
        return true;
      };

      const readDotPath = (obj: Record<string, unknown>, path: string): unknown => {
        const parts = path.split('.');
        let cur: unknown = obj;
        for (const p of parts) {
          if (Array.isArray(cur)) {
            return cur
              .map((item) =>
                item && typeof item === 'object' ? (item as Record<string, unknown>)[p] : undefined,
              )
              .filter((v) => v !== undefined);
          }
          if (cur && typeof cur === 'object' && p in (cur as Record<string, unknown>)) {
            cur = (cur as Record<string, unknown>)[p];
          } else {
            return undefined;
          }
        }
        return cur;
      };

      const setDotPath = (target: Record<string, unknown>, path: string, value: unknown): void => {
        const parts = path.split('.');
        let cur: Record<string, unknown> = target;
        for (let i = 0; i < parts.length - 1; i += 1) {
          const p = parts[i]!;
          if (!cur[p] || typeof cur[p] !== 'object' || Array.isArray(cur[p])) {
            cur[p] = {};
          }
          cur = cur[p] as Record<string, unknown>;
        }
        cur[parts[parts.length - 1]!] = value;
      };

      const applyProjection = (
        row: Record<string, unknown>,
        projection: Record<string, 1>,
      ): Record<string, unknown> => {
        const out: Record<string, unknown> = {};
        for (const [path, include] of Object.entries(projection)) {
          if (include !== 1) continue;
          const val = path.includes('.') ? readDotPath(row, path) : row[path];
          if (val !== undefined) {
            if (path.includes('.')) {
              setDotPath(out, path, val);
            } else {
              out[path] = val;
            }
          }
        }
        return out;
      };

      const matchFilter = (row: Record<string, unknown>, filter: Record<string, unknown>): boolean => {
        for (const [k, cond] of Object.entries(filter)) {
          if (k === '$or' && Array.isArray(cond)) {
            if (!cond.some((sub) => matchFilter(row, sub as Record<string, unknown>))) return false;
            continue;
          }
          const exists = k.includes('.') ? hasDotPath(row, k) : k in row;
          const val = k.includes('.') ? readDotPath(row, k) : row[k];
          if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
            const c = cond as Record<string, unknown>;
            if ('$exists' in c) {
              if (Boolean(c['$exists']) !== exists) return false;
            }
            if ('$size' in c) {
              if (!Array.isArray(val) || val.length !== c['$size']) return false;
            }
            if ('$in' in c && Array.isArray(c['$in'])) {
              const ok = c['$in'].some((item) =>
                item === null ? val === null || val === undefined : val === item,
              );
              if (!ok) return false;
            }
            if ('$nin' in c && Array.isArray(c['$nin'])) {
              const bad = c['$nin'].some((item) =>
                item === null ? val === null || val === undefined : val === item,
              );
              if (bad) return false;
            }
            if ('$ne' in c) {
              if (Array.isArray(val)) {
                if (val.includes(c['$ne'])) return false;
              } else if (val === c['$ne']) {
                return false;
              }
            }
            if ('$gt' in c) {
              const cmp = c['$gt'];
              const a = val instanceof Date ? val.getTime() : val;
              const b = cmp instanceof Date ? cmp.getTime() : cmp;
              if (!(typeof a === 'number' && typeof b === 'number' && a > b)) return false;
            }
            if ('$gte' in c) {
              const cmp = c['$gte'];
              const a = val instanceof Date ? val.getTime() : val;
              const b = cmp instanceof Date ? cmp.getTime() : cmp;
              if (!(typeof a === 'number' && typeof b === 'number' && a >= b)) return false;
            }
            if ('$lt' in c) {
              const cmp = c['$lt'];
              const a = val instanceof Date ? val.getTime() : val;
              const b = cmp instanceof Date ? cmp.getTime() : cmp;
              if (!(typeof a === 'number' && typeof b === 'number' && a < b)) return false;
            }
            if ('$lte' in c) {
              const cmp = c['$lte'];
              const a = val instanceof Date ? val.getTime() : val;
              const b = cmp instanceof Date ? cmp.getTime() : cmp;
              if (!(typeof a === 'number' && typeof b === 'number' && a <= b)) return false;
            }
            continue;
          }
          if (cond === null) {
            if (val !== null && val !== undefined) return false;
          } else if (cond instanceof Date) {
            if (!(val instanceof Date) || val.getTime() !== cond.getTime()) return false;
          } else if (cond instanceof mongoose.Types.ObjectId && val instanceof mongoose.Types.ObjectId) {
            if (!val.equals(cond)) return false;
          } else if (val !== cond) {
            return false;
          }
        }
        return true;
      };

      const applyUpdate = (row: Record<string, unknown>, update: Record<string, unknown>): boolean => {
        const hasOps = '$set' in update || '$push' in update || '$inc' in update;
        if (!hasOps) {
          let changed = false;
          for (const [k, v] of Object.entries(update)) {
            const prev = row[k];
            const same =
              prev instanceof Date && v instanceof Date ? prev.getTime() === v.getTime() : prev === v;
            if (!same) changed = true;
            row[k] = v;
          }
          return changed;
        }
        const setObj = update['$set'] as Record<string, unknown> | undefined;
        const incObj = update['$inc'] as Record<string, unknown> | undefined;
        if (setObj && incObj) {
          for (const key of Object.keys(setObj)) {
            if (key in incObj) {
              throw new Error(`Updating the path '${key}' would create a conflict at '${key}'`);
            }
          }
        }
        let changed = false;
        if (setObj && typeof setObj === 'object') {
          for (const [k, v] of Object.entries(setObj)) {
            row[k] = v;
            changed = true;
          }
        }
        if (incObj && typeof incObj === 'object') {
          for (const [k, v] of Object.entries(incObj)) {
            row[k] = (typeof row[k] === 'number' ? (row[k] as number) : 0) + Number(v);
            changed = true;
          }
        }
        if (update['$push'] && typeof update['$push'] === 'object') {
          for (const [k, v] of Object.entries(update['$push'] as Record<string, unknown>)) {
            if (k in row && row[k] !== undefined && !Array.isArray(row[k])) {
              throw new Error(`The field '${k}' must be an array but is of type ${typeof row[k]}`);
            }
            const arr = Array.isArray(row[k]) ? [...(row[k] as unknown[])] : [];
            arr.push(v);
            row[k] = arr;
            changed = true;
          }
        }
        return changed;
      };

      const makeCol = (rows: Array<Record<string, unknown>>, uniqueField?: string) => ({
        findOne: jest.fn(async (filter: Record<string, unknown>) => {
          const hit = rows.find((r) => matchFilter(r, filter));
          return hit ? { ...hit } : null;
        }),
        findById: jest.fn(async (id: string) => {
          const hit = rows.find((r) => r['_id'] === id || r['id'] === id);
          return hit ? { ...hit } : null;
        }),
        create: jest.fn(async (doc: Record<string, unknown>) => {
          if (uniqueField && rows.some((r) => r[uniqueField] === doc[uniqueField])) {
            throw Object.assign(new Error(`E11000 duplicate key on ${uniqueField}`), { code: 11000 });
          }
          const created = { _id: `r65-${nextId++}`, createdAt: new Date(), ...doc };
          rows.push(created);
          return { ...created };
        }),
        updateMany: jest.fn(async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
          let modified = 0;
          for (const row of rows) {
            if (!matchFilter(row, filter)) continue;
            if (applyUpdate(row, update)) modified += 1;
          }
          return modified;
        }),
        updateById: jest.fn(async (id: string, update: Record<string, unknown>) => {
          const hit = rows.find((r) => r['_id'] === id || r['id'] === id);
          if (!hit) return null;
          applyUpdate(hit, update);
          return { ...hit };
        }),
        deleteMany: jest.fn(async (filter: Record<string, unknown>) => {
          let deleted = 0;
          for (let i = rows.length - 1; i >= 0; i -= 1) {
            if (matchFilter(rows[i]!, filter)) {
              rows.splice(i, 1);
              deleted += 1;
            }
          }
          return deleted;
        }),
        find: jest.fn(
          async (
            filter: Record<string, unknown> = {},
            findOpts?: { sort?: Record<string, 1 | -1>; limit?: number; projection?: Record<string, 1> },
          ) => {
            let res = rows.filter((r) => matchFilter(r, filter));
            if (findOpts?.sort) {
              const entries = Object.entries(findOpts.sort);
              res = [...res].sort((a, b) => {
                for (const [f, dir] of entries) {
                  const av = a[f] instanceof Date ? (a[f] as Date).getTime() : a[f];
                  const bv = b[f] instanceof Date ? (b[f] as Date).getTime() : b[f];
                  if (av !== bv) {
                    if (av == null) return -1 * dir;
                    if (bv == null) return 1 * dir;
                    return (av < bv ? -1 : 1) * dir;
                  }
                }
                return 0;
              });
            }
            if (typeof findOpts?.limit === 'number' && findOpts.limit > 0) {
              res = res.slice(0, findOpts.limit);
            }
            return res.map((r) =>
              findOpts?.projection ? applyProjection(r, findOpts.projection) : { ...r },
            );
          },
        ),
        ensureIndexes: jest.fn(async () => undefined),
      });

      const eventCol = makeCol(docs, 'eventId');
      const closureCol = makeCol(closures, 'eventId');
      const outboxCol = makeCol(outboxRows, 'outboxKey');
      const foldCol = makeCol(foldRows, 'eventId');
      const foldCursorCol = makeCol(foldCursors, 'key');
      const investigationCol = makeCol(investigations, '_id');
      const noopCol = makeCol([]);

      const dbService = {
        registerModel: jest.fn(),
        getRepository: jest.fn((name: string) => {
          if (name === 'GlobalEvent') return eventCol;
          if (name === 'GlobalEventClosure') return closureCol;
          if (name === 'GlobalEventFoldOutbox') return outboxCol;
          if (name === 'FoldJournal') return foldCol;
          if (name === 'FoldJournalCursor') return foldCursorCol;
          if (name === 'Investigation') return investigationCol;
          return noopCol;
        }),
      };

      return {
        docs,
        closures,
        outboxRows,
        foldRows,
        foldCursors,
        investigations,
        eventCol,
        closureCol,
        outboxCol,
        foldCol,
        foldCursorCol,
        investigationCol,
        dbService,
      };
    };

    const mkR65Event = (id: string, ingestedMs: number, overrides: Record<string, unknown> = {}) => {
      const iso = new Date(ingestedMs).toISOString();
      return {
        id,
        source: 'Cloudflare Radar',
        category: 'network' as const,
        severity: 'high' as const,
        title: `Event ${id}`,
        description: `Desc ${id}`,
        timestamp: new Date(ingestedMs - 60_000).toISOString(),
        location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR', region: 'me' },
        magnitude: 0.8,
        metadata: { ongoing: true, endDate: null },
        expiresAt: new Date(ingestedMs + 7 * 24 * 60 * 60 * 1000).toISOString(),
        provenance: {
          sourceTier: 'tier-1' as const,
          observationType: 'sensor' as const,
          observedAt: new Date(ingestedMs - 60_000).toISOString(),
          ingestedAt: iso,
          degradedMode: false,
        },
        ...overrides,
      };
    };

    it('accepts delayed sidecar closure despite newer open-state collector watermark both live and post-TTL', async () => {
      const now = Date.now();
      const tStart = new Date(now - 30 * 60_000).toISOString();
      const tOpenColMs = now - 5 * 60_000;
      const tCloseColMs = now - 10 * 60_000;
      const tEndIso = new Date(now - 10 * 60_000).toISOString();

      for (const expireLive of [false, true]) {
        const { docs, closures, dbService } = makeR65MongoDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const eventId = `sidecar:node-r65:delayed-${expireLive ? 'ttl' : 'live'}`;
        await repo.upsertEvent(
          mkR65Event(eventId, now - 60_000, {
            timestamp: tStart,
            metadata: {
              ongoing: true,
              endDate: null,
              collectorNodeId: 'node-r65',
              collectorIngestedAt: new Date(tOpenColMs).toISOString(),
            },
          }),
        );
        if (expireLive) {
          docs.splice(0, docs.length);
        }
        const closeRes = await repo.upsertEvent(
          mkR65Event(eventId, now, {
            timestamp: tStart,
            metadata: {
              ongoing: false,
              endDate: tEndIso,
              collectorNodeId: 'node-r65',
              collectorIngestedAt: new Date(tCloseColMs).toISOString(),
            },
          }),
        );
        expect(closeRes.accepted).toBe(true);
        const ledger = closures.find((c) => c['eventId'] === eventId)!;
        expect(ledger['closed']).toBe(true);
        expect((ledger['closedCollectorOrderAt'] as Date).getTime()).toBe(tCloseColMs);
      }
    });

    it('clamps fractional, zero, and negative limits in EventsController and GlobalEventRepository', async () => {
      const { eventCol, dbService } = makeR65MongoDb();
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();
      const now = Date.now();
      for (let i = 0; i < 4; i += 1) {
        await repo.upsertEvent(
          mkR65Event(`cf-r65-lim-${i}`, now - i * 1000, {
            source: i % 2 === 0 ? 'RSS:A' : 'RSS:B',
            metadata: { ongoing: false, endDate: null, feedOwnership: i % 2 === 0 ? 'independent' : 'public-broadcaster' },
          }),
        );
      }
      const agg = new GlobalEventAggregationService(
        { get: jest.fn() } as unknown as ModuleRef,
        repo as never,
        undefined,
        [],
        undefined,
        [],
      );
      const ctrl = new EventsController(agg, repo);

      eventCol.find.mockClear();
      const fracRepo = await repo.getRecentEvents({ limit: 0.5 });
      expect(fracRepo).toHaveLength(1);
      const firstPhase1Limit = (eventCol.find.mock.calls[0]?.[1] as { limit?: number } | undefined)?.limit;
      expect(firstPhase1Limit).toBe(1);

      const spy = jest.spyOn(repo, 'getRecentEvents');
      await ctrl.getRecent('0.5', undefined, undefined, undefined, undefined, '1');
      expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 4 }));
      await ctrl.getRecent('0', undefined, undefined, undefined, undefined, '1');
      expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 800 }));

      await ctrl.getDivergence('0.5');
      expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 2000 }));
      await ctrl.getDivergence('-3');
      expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 2000 }));

      await agg.onModuleDestroy();
    });

    it('uses bounded scalar candidateMeta in Phase 1 projection without projecting metadata, description, or rawRef', async () => {
      const { eventCol, dbService } = makeR65MongoDb();
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();

      const now = Date.now();
      const huge = 'x'.repeat(200 * 1024);
      for (let i = 0; i < 4; i += 1) {
        await repo.upsertEvent(
          mkR65Event(`cf-r65-proj-${i}`, now - i * 1000, {
            title: `Outage Proj ${i}`,
            description: huge,
            provenance: {
              sourceTier: 'tier-1',
              observationType: 'sensor',
              observedAt: new Date(now - 60_000).toISOString(),
              ingestedAt: new Date(now - i * 1000).toISOString(),
              degradedMode: false,
              rawRef: huge,
            },
            metadata: {
              ongoing: true,
              endDate: null,
              provenance: { ingestedAt: new Date(now - i * 1000).toISOString(), blob: huge },
              coordinates: { latitude: 32, longitude: 53, blob: huge },
              type: huge,
              sourceEventId: `src-${i}-${huge}`,
              asn: `AS${1000 + i}-${huge}`,
              feedOwnership: huge,
            },
          }),
        );
      }

      eventCol.find.mockClear();
      const budget = 2_000_000;
      const results = await repo.getRecentEvents({ limit: 4, maxHydratedBytes: budget });

      const phase1Calls = eventCol.find.mock.calls.filter(
        (c) => Boolean((c[1] as { projection?: unknown } | undefined)?.projection),
      );
      expect(phase1Calls.length).toBeGreaterThanOrEqual(1);
      for (const call of phase1Calls) {
        const proj = (call[1] as { projection: Record<string, 1> }).projection;
        const projKeys = Object.keys(proj);
        expect(projKeys.some((k) => k === 'metadata' || k.startsWith('metadata.'))).toBe(false);
        expect(proj['description']).toBeUndefined();
        expect(proj['provenance.rawRef']).toBeUndefined();
        expect(proj['candidateMeta']).toBe(1);
        const rawProjected = await eventCol.find.mock.results[eventCol.find.mock.calls.indexOf(call)]?.value;
        for (const pDoc of rawProjected as Array<Record<string, unknown>>) {
          expect(Buffer.byteLength(JSON.stringify(pDoc), 'utf8')).toBeLessThan(4096);
        }
      }
      expect(results.length).toBeGreaterThanOrEqual(1);
      expect(results[0]?.metadata?.['sourceEventId']).toBeDefined();
      expect(results[0]?.metadata?.['asn']).toBeDefined();
    });

    it('reapplies filters and re-runs selectCandidates when a document mutates between Phase 1 and Phase 2', async () => {
      const { docs, eventCol, dbService } = makeR65MongoDb();
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();

      const now = Date.now();
      await repo.upsertEvent(
        mkR65Event('cf-r65-sev-drift', now - 1000, {
          severity: 'critical',
          title: 'Sev Drift Event',
        }),
      );
      await repo.upsertEvent(
        mkR65Event('cf-r65-src-drift', now - 500, {
          source: 'RSS:Reuters',
          severity: 'critical',
          title: 'Source Drift Event',
        }),
      );

      const origFind = eventCol.find.getMockImplementation()!;
      let mutatedSev = false;
      eventCol.find.mockImplementation(async (filter: Record<string, unknown> = {}, opts?: { sort?: Record<string, 1 | -1>; limit?: number; projection?: Record<string, 1> }) => {
        if (!mutatedSev && (filter['eventId'] as { $in?: string[] } | undefined)?.$in) {
          mutatedSev = true;
          const sevDoc = docs.find((d) => d['eventId'] === 'cf-r65-sev-drift');
          if (sevDoc) sevDoc['severity'] = 'low';
        }
        return origFind(filter, opts);
      });
      const sevResults = await repo.getRecentEvents({
        severity: 'critical',
        since: new Date(now - 3600_000).toISOString(),
      });
      expect(sevResults.map((e) => e.id)).toEqual(['cf-r65-src-drift']);

      let mutatedSrc = false;
      eventCol.find.mockImplementation(async (filter: Record<string, unknown> = {}, opts?: { sort?: Record<string, 1 | -1>; limit?: number; projection?: Record<string, 1> }) => {
        if (!mutatedSrc && (filter['eventId'] as { $in?: string[] } | undefined)?.$in) {
          mutatedSrc = true;
          const srcDoc = docs.find((d) => d['eventId'] === 'cf-r65-src-drift');
          if (srcDoc) srcDoc['source'] = 'USGS';
        }
        return origFind(filter, opts);
      });
      const rssResults = await repo.getRecentEvents({
        since: new Date(now - 3600_000).toISOString(),
        selectCandidates: (cands) => cands.filter((c) => c.source.startsWith('RSS:')),
      });
      expect(rssResults).toEqual([]);
    });

    it('purges unpublished staged Fold rows during outbox compaction when a drainer pauses after assertFence', async () => {
      const { foldCol, dbService } = makeR65MongoDb();
      const repoA = new GlobalEventRepository(dbService as never);
      const repoB = new GlobalEventRepository(dbService as never);
      await repoA.onModuleInit();
      await repoB.onModuleInit();
      const foldA = new FoldJournalRepository(dbService as never);
      const foldB = new FoldJournalRepository(dbService as never);
      await foldA.onModuleInit();
      await foldB.onModuleInit();

      const baseMs = Date.now() - 60_000;
      for (let i = 1; i <= 1000; i += 1) {
        await repoB.upsertEvent(mkR65Event('cf-r65-fence', baseMs + i * 10, { title: `title ${i}` }));
      }

      const origFoldUpdateMany = foldCol.updateMany.getMockImplementation()!;
      let paused = false;
      let hitPublish!: () => void;
      let releasePublish!: () => void;
      const publishPaused = new Promise<void>((resolve) => {
        hitPublish = resolve;
      });
      const resumePublish = new Promise<void>((resolve) => {
        releasePublish = resolve;
      });

      foldCol.updateMany.mockImplementation(
        async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
          if (!paused && update['published'] === true && filter['published'] === false) {
            paused = true;
            hitPublish();
            await resumePublish;
          }
          return origFoldUpdateMany(filter, update);
        },
      );

      const aggA = new GlobalEventAggregationService(
        { get: jest.fn() } as unknown as ModuleRef,
        repoA as never,
        foldA,
        [],
        undefined,
        [],
      );
      const aggB = new GlobalEventAggregationService(
        { get: jest.fn() } as unknown as ModuleRef,
        repoB as never,
        foldB,
        [],
        undefined,
        [],
      );

      const drainA = aggA.drainPendingFoldOutbox();
      await publishPaused;

      // Replica B compacts rev 1 while Replica A is paused between assertFence and published=true.
      await repoB.upsertEvent(mkR65Event('cf-r65-fence', baseMs + 10_010, { title: 'title 1001' }));
      releasePublish();
      await drainA;

      await (aggB as unknown as { drainPendingFoldRevisions: (id: string, seq: number) => Promise<number> }).drainPendingFoldRevisions('cf-r65-fence', 3);
      const titles = (await foldB.read({ limit: 20 })).map((r) => (r.event as { title: string }).title);
      expect(titles).toEqual(['title 2', 'title 3']);
      await aggA.onModuleDestroy();
      await aggB.onModuleDestroy();
    });

    it('prevents concurrent sidecar batches finishing out of order from regressing implicit replay state', async () => {
      const { dbService } = makeR65MongoDb();
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();
      const agg = new GlobalEventAggregationService(
        { get: jest.fn() } as unknown as ModuleRef,
        repo as never,
        undefined,
        [],
        undefined,
        [],
      );
      const sidecar = new SidecarIngestService(undefined, undefined, [
        {
          nodeId: 'r65-race-col',
          name: 'Race Node',
          token: 'r65-race-token-value',
          collectorType: 'mesh-gateway',
          defaultPrivacyScope: 'local-only',
        },
      ]);

      const now = Date.now();
      const mkPayload = (id: string, title: string) => ({
        id,
        category: 'network' as const,
        severity: 'high' as const,
        title,
        timestamp: new Date(now - 60_000).toISOString(),
        location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
        metadata: { ongoing: true, endDate: null },
      });

      let releaseA!: () => void;
      const batchAGate = new Promise<void>((resolve) => {
        releaseA = resolve;
      });
      let batchAStarted!: () => void;
      const batchAInFlight = new Promise<void>((resolve) => {
        batchAStarted = resolve;
      });
      const emit = async (evs: unknown[]) => agg.ingestExternalEvents(evs as never);

      const batchA = sidecar.ingestEvents(
        'r65-race-col',
        { events: [mkPayload('evt-x', 'State A'), mkPayload('evt-y', 'Slow Y')] },
        async (evs) => {
          const res = await agg.ingestExternalEvents(evs as never);
          batchAStarted();
          await batchAGate;
          return res;
        },
      );
      await batchAInFlight;

      const batchB = await sidecar.ingestEvents(
        'r65-race-col',
        { events: [mkPayload('evt-x', 'State B')] },
        emit,
      );
      expect(batchB.accepted).toBe(1);

      releaseA();
      expect((await batchA).accepted).toBe(2);

      // Returning to State A after State B must still be accepted, then consecutive State A deduplicates.
      const batchC = await sidecar.ingestEvents(
        'r65-race-col',
        { events: [mkPayload('evt-x', 'State A')] },
        emit,
      );
      expect(batchC).toEqual(expect.objectContaining({ accepted: 1, deduplicated: 0 }));

      const batchD = await sidecar.ingestEvents(
        'r65-race-col',
        { events: [mkPayload('evt-x', 'State A')] },
        emit,
      );
      expect(batchD).toEqual(expect.objectContaining({ accepted: 0, deduplicated: 1, eventIds: [] }));
      await agg.onModuleDestroy();
    });

    it('appends the first seed to legacy investigations missing or null evidenceSeeds and strips __v on updates', async () => {
      const { investigations, investigationCol, dbService } = makeR65MongoDb();
      const repo = new InvestigationRepository(dbService as never);
      repo.onModuleInit();

      // Raw doc physically missing evidenceSeeds (findById simulates Mongoose hydrating []).
      investigations.push({
        _id: 'inv-missing',
        query: 'missing seeds',
        name: 'Missing',
        status: 'active',
        __v: 0,
        updatedAt: new Date(),
      });
      investigations.push({
        _id: 'inv-null',
        query: 'null seeds',
        name: 'Null',
        status: 'active',
        evidenceSeeds: null,
        __v: 0,
        updatedAt: new Date(),
      });

      const origFindById = investigationCol.findById.getMockImplementation()!;
      investigationCol.findById.mockImplementation(async (id: string) => {
        const doc = await origFindById(id);
        if (!doc) return null;
        if (id === 'inv-missing' && !('evidenceSeeds' in doc)) {
          return { ...doc, evidenceSeeds: [] };
        }
        return doc;
      });

      const seed1 = {
        id: 'seed-1',
        kind: 'domain' as const,
        value: 'example.com',
        label: 'example.com',
        status: 'pending' as const,
        notes: null,
        metadata: {},
        extractedEntities: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      const seed2 = { ...seed1, id: 'seed-2', value: 'example.org', label: 'example.org' };

      const afterMissing1 = await repo.addEvidenceSeed('inv-missing', seed1);
      expect(afterMissing1.evidenceSeeds?.map((s) => s.id)).toEqual(['seed-1']);
      const afterMissing2 = await repo.addEvidenceSeed('inv-missing', seed2);
      expect(afterMissing2.evidenceSeeds?.map((s) => s.id)).toEqual(['seed-1', 'seed-2']);

      const afterNull1 = await repo.addEvidenceSeed('inv-null', seed1);
      expect(afterNull1.evidenceSeeds?.map((s) => s.id)).toEqual(['seed-1']);
      const afterNull2 = await repo.addEvidenceSeed('inv-null', seed2);
      expect(afterNull2.evidenceSeeds?.map((s) => s.id)).toEqual(['seed-1', 'seed-2']);

      // Direct repository update strips __v/_id/id/createdAt so $set never conflicts with $inc: { __v: 1 }.
      const directUpd = await repo.update('inv-missing', {
        name: 'Renamed',
        __v: 99,
        _id: 'forged-id',
      } as never);
      expect(directUpd.name).toBe('Renamed');
      const updateCalls = investigationCol.updateMany.mock.calls;
      const lastCallUpdate = updateCalls[updateCalls.length - 1]?.[1] as {
        $set: Record<string, unknown>;
        $inc: Record<string, unknown>;
      };
      expect(lastCallUpdate.$set['__v']).toBeUndefined();
      expect(lastCallUpdate.$set['_id']).toBeUndefined();
      expect(lastCallUpdate.$inc['__v']).toBe(1);

      const updateSpy = jest.spyOn(repo, 'update');
      const controller = new InvestigationController(
        repo as never,
        { buildDossier: jest.fn(() => ({})) } as never,
        { findByInvestigationId: jest.fn(async () => null), findAll: jest.fn(async () => []) } as never,
        { findByInvestigationId: jest.fn(async () => null) } as never,
        {} as never,
        {} as never,
        {} as never,
        { compareAgainstMany: jest.fn(() => []) } as never,
        {} as never,
        {} as never,
      );
      await controller.updateInvestigation('inv-missing', {
        name: 'Controller Rename',
        __v: 42,
        _id: 'evil',
        evidenceSeeds: [],
      } as never);
      expect(updateSpy).toHaveBeenCalledWith('inv-missing', { name: 'Controller Rename' });
    });

    it('runs InfraPivot domain, IP, and ASN lookups concurrently with a 5s crt.sh timeout', async () => {
      const http = new NetOpsHttpClient({
        nowFn: fixedNowFn,
        rateLimiter: fastLimiter(),
        fetchFn: jest.fn(async () => jsonResponse({})) as unknown as typeof fetch,
      });

      let crtTimeoutMs: number | undefined;
      let releaseCrt!: () => void;
      const crtGate = new Promise<void>((resolve) => {
        releaseCrt = resolve;
      });
      const completedPlatforms: string[] = [];

      const getJsonSpy = jest.spyOn(http, 'getJson').mockImplementation(async (opts) => {
        if (opts.platform === 'crtsh') {
          crtTimeoutMs = opts.timeoutMs;
          await crtGate;
          throw new DOMException('aborted', 'AbortError');
        }
        if (opts.url.includes('network-info')) {
          completedPlatforms.push('ip-ripe');
          return {
            status: 'ok',
            status_code: 200,
            data: { prefix: '8.8.8.0/24', asns: ['64512'] },
          } as never;
        }
        if (opts.url.includes('/ip/')) {
          completedPlatforms.push('ip-rdap');
          return {
            objectClassName: 'ip network',
            handle: 'NET-8-8-8-0-1',
            startAddress: '8.8.8.0',
            endAddress: '8.8.8.255',
            name: 'TEST-NET-PUBLIC',
          } as never;
        }
        if (opts.url.includes('as-overview')) {
          completedPlatforms.push('asn-ripe');
          return {
            status: 'ok',
            status_code: 200,
            data: { resource: '64512', holder: 'TEST-AS' },
          } as never;
        }
        if (opts.url.includes('/autnum/')) {
          completedPlatforms.push('asn-rdap');
          return {
            objectClassName: 'autnum',
            startAutnum: 64512,
            endAutnum: 64512,
            name: 'TEST-AS',
          } as never;
        }
        return {
          objectClassName: 'domain',
          ldhName: 'example.com',
        } as never;
      });

      const adapter = new InfraPivotEvidenceAdapter({ http, nowFn: fixedNowFn });
      const fetchPromise = adapter.fetchEvidence({
        claim: 'example.com resolves to 8.8.8.8 on AS64512',
        entities: ['example.com', '8.8.8.8', 'AS64512'],
      });

      // Wait until IP and ASN lookups complete while crt.sh is still blocked.
      for (let i = 0; i < 40 && completedPlatforms.length < 4; i += 1) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(completedPlatforms.sort()).toEqual(['asn-rdap', 'asn-ripe', 'ip-rdap', 'ip-ripe']);
      expect(crtTimeoutMs).toBe(5_000);

      releaseCrt();
      const evidence = await fetchPromise;
      expect(evidence.some((e) => e.source.includes('8.8.8.8'))).toBe(true);
      expect(evidence.some((e) => e.source.includes('AS64512'))).toBe(true);
      expect(evidence.some((e) => e.source.includes('example.com'))).toBe(true);
      getJsonSpy.mockRestore();
    });
  });

  describe('Round 66 targeted regressions', () => {
    const makeR66MongoDb = (opts?: { withAggregate?: boolean }) => {
      const docs: Array<Record<string, unknown>> = [];
      const closures: Array<Record<string, unknown>> = [];
      const outboxRows: Array<Record<string, unknown>> = [];
      const foldRows: Array<Record<string, unknown>> = [];
      const foldCursors: Array<Record<string, unknown>> = [];
      let nextId = 1;

      const readDotPath = (obj: Record<string, unknown>, path: string): unknown => {
        const parts = path.split('.');
        let cur: unknown = obj;
        for (const p of parts) {
          if (cur && typeof cur === 'object' && p in (cur as Record<string, unknown>)) {
            cur = (cur as Record<string, unknown>)[p];
          } else {
            return undefined;
          }
        }
        return cur;
      };

      const setDotPath = (target: Record<string, unknown>, path: string, value: unknown): void => {
        const parts = path.split('.');
        let cur: Record<string, unknown> = target;
        for (let i = 0; i < parts.length - 1; i += 1) {
          const p = parts[i]!;
          if (!cur[p] || typeof cur[p] !== 'object' || Array.isArray(cur[p])) {
            cur[p] = {};
          }
          cur = cur[p] as Record<string, unknown>;
        }
        cur[parts[parts.length - 1]!] = value;
      };

      const applyProjection = (
        row: Record<string, unknown>,
        projection: Record<string, 1>,
      ): Record<string, unknown> => {
        const out: Record<string, unknown> = {};
        for (const [path, include] of Object.entries(projection)) {
          if (include !== 1) continue;
          const val = path.includes('.') ? readDotPath(row, path) : row[path];
          if (val !== undefined) {
            if (path.includes('.')) setDotPath(out, path, val);
            else out[path] = val;
          }
        }
        return out;
      };

      const matchFilter = (row: Record<string, unknown>, filter: Record<string, unknown>): boolean => {
        for (const [k, cond] of Object.entries(filter)) {
          if (k === '$or' && Array.isArray(cond)) {
            if (!cond.some((sub) => matchFilter(row, sub as Record<string, unknown>))) return false;
            continue;
          }
          const val = k.includes('.') ? readDotPath(row, k) : row[k];
          if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
            const c = cond as Record<string, unknown>;
            if ('$in' in c && Array.isArray(c['$in'])) {
              if (!c['$in'].some((item) => (item === null ? val === null || val === undefined : val === item))) {
                return false;
              }
            }
            if ('$nin' in c && Array.isArray(c['$nin'])) {
              if (c['$nin'].some((item) => (item === null ? val === null || val === undefined : val === item))) {
                return false;
              }
            }
            if ('$ne' in c && val === c['$ne']) return false;
            if ('$gt' in c) {
              const a = val instanceof Date ? val.getTime() : val;
              const b = c['$gt'] instanceof Date ? (c['$gt'] as Date).getTime() : c['$gt'];
              if (!(typeof a === 'number' && typeof b === 'number' && a > b)) return false;
            }
            if ('$gte' in c) {
              const a = val instanceof Date ? val.getTime() : val;
              const b = c['$gte'] instanceof Date ? (c['$gte'] as Date).getTime() : c['$gte'];
              if (!(typeof a === 'number' && typeof b === 'number' && a >= b)) return false;
            }
            if ('$lt' in c) {
              const a = val instanceof Date ? val.getTime() : val;
              const b = c['$lt'] instanceof Date ? (c['$lt'] as Date).getTime() : c['$lt'];
              if (!(typeof a === 'number' && typeof b === 'number' && a < b)) return false;
            }
            if ('$lte' in c) {
              const a = val instanceof Date ? val.getTime() : val;
              const b = c['$lte'] instanceof Date ? (c['$lte'] as Date).getTime() : c['$lte'];
              if (!(typeof a === 'number' && typeof b === 'number' && a <= b)) return false;
            }
            continue;
          }
          if (cond === null) {
            if (val !== null && val !== undefined) return false;
          } else if (cond instanceof Date) {
            if (!(val instanceof Date) || val.getTime() !== cond.getTime()) return false;
          } else if (cond instanceof mongoose.Types.ObjectId && val instanceof mongoose.Types.ObjectId) {
            if (!val.equals(cond)) return false;
          } else if (val !== cond) {
            return false;
          }
        }
        return true;
      };

      const makeCol = (rows: Array<Record<string, unknown>>, uniqueField?: string) => ({
        findOne: jest.fn(async (filter: Record<string, unknown>) => {
          const hit = rows.find((r) => matchFilter(r, filter));
          return hit ? { ...hit } : null;
        }),
        create: jest.fn(async (doc: Record<string, unknown>) => {
          if (uniqueField && rows.some((r) => r[uniqueField] === doc[uniqueField])) {
            throw Object.assign(new Error(`E11000 duplicate key on ${uniqueField}`), { code: 11000 });
          }
          const created = { _id: `r66-${nextId++}`, createdAt: new Date(), ...doc };
          rows.push(created);
          return { ...created };
        }),
        updateMany: jest.fn(async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
          let modified = 0;
          for (const row of rows) {
            if (!matchFilter(row, filter)) continue;
            let changed = false;
            for (const [k, v] of Object.entries(update)) {
              if (row[k] !== v) changed = true;
              row[k] = v;
            }
            if (changed) modified += 1;
          }
          return modified;
        }),
        deleteMany: jest.fn(async (filter: Record<string, unknown>) => {
          let deleted = 0;
          for (let i = rows.length - 1; i >= 0; i -= 1) {
            if (matchFilter(rows[i]!, filter)) {
              rows.splice(i, 1);
              deleted += 1;
            }
          }
          return deleted;
        }),
        find: jest.fn(
          async (
            filter: Record<string, unknown> = {},
            findOpts?: { sort?: Record<string, 1 | -1>; limit?: number; projection?: Record<string, 1> },
          ) => {
            let res = rows.filter((r) => matchFilter(r, filter));
            if (findOpts?.sort) {
              const entries = Object.entries(findOpts.sort);
              res = [...res].sort((a, b) => {
                for (const [f, dir] of entries) {
                  const av = a[f] instanceof Date ? (a[f] as Date).getTime() : a[f];
                  const bv = b[f] instanceof Date ? (b[f] as Date).getTime() : b[f];
                  if (av !== bv) {
                    if (av == null) return -1 * dir;
                    if (bv == null) return 1 * dir;
                    return (av < bv ? -1 : 1) * dir;
                  }
                }
                return 0;
              });
            }
            if (typeof findOpts?.limit === 'number' && findOpts.limit > 0) {
              res = res.slice(0, findOpts.limit);
            }
            return res.map((r) =>
              findOpts?.projection ? applyProjection(r, findOpts.projection) : { ...r },
            );
          },
        ),
        ...(opts?.withAggregate
          ? {
              aggregate: jest.fn(async (pipeline: Array<Record<string, unknown>>) => {
                const match = (pipeline[0]?.['$match'] as Record<string, unknown>) ?? {};
                const sort = pipeline[1]?.['$sort'] as Record<string, 1 | -1> | undefined;
                const limit = pipeline[2]?.['$limit'] as number | undefined;
                let res = rows.filter((r) => matchFilter(r, match));
                if (sort) {
                  const entries = Object.entries(sort);
                  res = [...res].sort((a, b) => {
                    for (const [f, dir] of entries) {
                      const av = a[f] instanceof Date ? (a[f] as Date).getTime() : a[f];
                      const bv = b[f] instanceof Date ? (b[f] as Date).getTime() : b[f];
                      if (av !== bv) {
                        if (av == null) return -1 * dir;
                        if (bv == null) return 1 * dir;
                        return (av < bv ? -1 : 1) * dir;
                      }
                    }
                    return 0;
                  });
                }
                if (typeof limit === 'number' && limit > 0) res = res.slice(0, limit);
                return res.map((r) => ({ ...r }));
              }),
            }
          : {}),
        ensureIndexes: jest.fn(async () => undefined),
      });

      const eventCol = makeCol(docs, 'eventId');
      const closureCol = makeCol(closures, 'eventId');
      const outboxCol = makeCol(outboxRows, 'outboxKey');
      const foldCol = makeCol(foldRows, 'eventId');
      const foldCursorCol = makeCol(foldCursors, 'key');
      const noopCol = makeCol([]);

      const dbService = {
        registerModel: jest.fn(),
        getRepository: jest.fn((name: string) => {
          if (name === 'GlobalEvent') return eventCol;
          if (name === 'GlobalEventClosure') return closureCol;
          if (name === 'GlobalEventFoldOutbox') return outboxCol;
          if (name === 'FoldJournal') return foldCol;
          if (name === 'FoldJournalCursor') return foldCursorCol;
          return noopCol;
        }),
      };

      return { docs, closures, outboxRows, foldRows, foldCursors, eventCol, closureCol, outboxCol, foldCol, foldCursorCol, dbService };
    };

    const mkR66Event = (id: string, ingestedMs: number, overrides: Record<string, unknown> = {}) => {
      const iso = new Date(ingestedMs).toISOString();
      return {
        id,
        source: 'Cloudflare Radar',
        category: 'network' as const,
        severity: 'high' as const,
        title: `Event ${id}`,
        description: `Desc ${id}`,
        timestamp: new Date(ingestedMs - 60_000).toISOString(),
        location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR', region: 'me' },
        magnitude: 0.8,
        metadata: { ongoing: true, endDate: null },
        expiresAt: new Date(ingestedMs + 7 * 24 * 60 * 60 * 1000).toISOString(),
        provenance: {
          sourceTier: 'tier-1' as const,
          observationType: 'sensor' as const,
          observedAt: new Date(ingestedMs - 60_000).toISOString(),
          ingestedAt: iso,
          degradedMode: false,
        },
        ...overrides,
      };
    };

    it('aborts outbox compaction cleanly if staged Fold purge fails or compaction lease expires, and purges before advancing watermark', async () => {
      const { closures, outboxRows, foldCol, closureCol, dbService } = makeR66MongoDb();
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();

      const baseMs = Date.now() - 60_000;
      for (let i = 1; i <= 1000; i += 1) {
        await repo.upsertEvent(mkR66Event('cf-r66-compact', baseMs + i * 10, { title: `t-${i}` }));
      }

      // 1. Staged Fold row purge failure aborts compaction without advancing watermark or deleting outbox rows.
      foldCol.deleteMany.mockRejectedValueOnce(new Error('fold purge failed'));
      await repo.upsertEvent(mkR66Event('cf-r66-compact', baseMs + 10_010, { title: 't-1001' }));
      const ledgerAfterFail = closures.find((c) => c['eventId'] === 'cf-r66-compact')!;
      expect(ledgerAfterFail['outboxCompactedThroughSeq']).toBe(0);
      expect(ledgerAfterFail['drainLeaseOwner']).toBeNull();
      expect(outboxRows.some((r) => r['seq'] === 1)).toBe(true);

      // 2. Compaction lease expiry before Phase 3 aborts without advancing watermark or deleting outbox rows.
      const origNow = Date.now;
      let fakeNow = origNow();
      const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => fakeNow);
      const origDeleteMany = foldCol.deleteMany.getMockImplementation()!;
      foldCol.deleteMany.mockImplementationOnce(async (filter: Record<string, unknown>) => {
        fakeNow += 6_000;
        return origDeleteMany(filter);
      });
      try {
        await repo.upsertEvent(mkR66Event('cf-r66-compact', baseMs + 10_020, { title: 't-1002' }));
      } finally {
        nowSpy.mockRestore();
      }
      const ledgerAfterExpiry = closures.find((c) => c['eventId'] === 'cf-r66-compact')!;
      expect(ledgerAfterExpiry['outboxCompactedThroughSeq']).toBe(0);
      expect(outboxRows.some((r) => r['seq'] === 1)).toBe(true);

      // 3. Normal success purges staged Fold rows strictly before advancing outboxCompactedThroughSeq.
      const order: string[] = [];
      foldCol.deleteMany.mockImplementationOnce(async (filter: Record<string, unknown>) => {
        order.push('purge-fold');
        return origDeleteMany(filter);
      });
      const origClosureUpdate = closureCol.updateMany.getMockImplementation()!;
      closureCol.updateMany.mockImplementation(async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
        if ('outboxCompactedThroughSeq' in update) {
          order.push('advance-watermark');
        }
        return origClosureUpdate(filter, update);
      });
      await repo.upsertEvent(mkR66Event('cf-r66-compact', baseMs + 10_030, { title: 't-1003' }));
      expect(order).toEqual(['purge-fold', 'advance-watermark']);
      expect(closures.find((c) => c['eventId'] === 'cf-r66-compact')!['outboxCompactedThroughSeq']).toBeGreaterThanOrEqual(1);
    });

    it('bypasses stale implicit cache while another batch for the same event is in flight', async () => {
      const { dbService } = makeR66MongoDb();
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();
      const agg = new GlobalEventAggregationService(
        { get: jest.fn() } as unknown as ModuleRef,
        repo as never,
        undefined,
        [],
        undefined,
        [],
      );
      const sidecar = new SidecarIngestService(undefined, undefined, [
        {
          nodeId: 'r66-inflight',
          name: 'Inflight Node',
          token: 'r66-inflight-token-value',
          collectorType: 'mesh-gateway',
          defaultPrivacyScope: 'local-only',
        },
      ]);

      const now = Date.now();
      const mkPayload = (id: string, title: string) => ({
        id,
        category: 'network' as const,
        severity: 'high' as const,
        title,
        timestamp: new Date(now - 60_000).toISOString(),
        location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
        metadata: { ongoing: true, endDate: null },
      });
      const emit = async (evs: unknown[]) => agg.ingestExternalEvents(evs as never);

      // Persist A.
      expect(
        (
          await sidecar.ingestEvents(
            'r66-inflight',
            { events: [mkPayload('evt-x', 'State A')] },
            emit,
          )
        ).accepted,
      ).toBe(1);

      // Start B (remains in flight after persisting).
      let releaseB!: () => void;
      const gateB = new Promise<void>((resolve) => {
        releaseB = resolve;
      });
      let startedB!: () => void;
      const inFlightB = new Promise<void>((resolve) => {
        startedB = resolve;
      });
      const batchB = sidecar.ingestEvents(
        'r66-inflight',
        { events: [mkPayload('evt-x', 'State B'), mkPayload('evt-slow', 'Slow')] },
        async (evs) => {
          const res = await agg.ingestExternalEvents(evs as never);
          startedB();
          await gateB;
          return res;
        },
      );
      await inFlightB;

      // Incoming reversion back to A while B is still in flight MUST NOT be deduplicated against stale state.
      const revertA = await sidecar.ingestEvents(
        'r66-inflight',
        { events: [mkPayload('evt-x', 'State A')] },
        emit,
      );
      expect(revertA).toEqual(expect.objectContaining({ accepted: 1, deduplicated: 0 }));

      releaseB();
      await batchB;

      // Once both settle, repeating A deduplicates against durable MongoDB state.
      const repeatA = await sidecar.ingestEvents(
        'r66-inflight',
        { events: [mkPayload('evt-x', 'State A')] },
        emit,
      );
      expect(repeatA).toEqual(expect.objectContaining({ accepted: 0, deduplicated: 1, eventIds: [] }));
      await agg.onModuleDestroy();
    });

    it('bounds header strings at ingest, strips extra location keys, and uses $substrCP aggregate projection in Phase 1', async () => {
      const { docs, eventCol, dbService } = makeR66MongoDb({ withAggregate: true });
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();

      const now = Date.now();
      await expect(
        repo.upsertEvent(mkR66Event('e-big-title', now, { title: 't'.repeat(MAX_EVENT_TITLE_BYTES + 1) })),
      ).rejects.toBeInstanceOf(EventPayloadTooLargeError);
      await expect(
        repo.upsertEvent(mkR66Event('i'.repeat(MAX_EVENT_ID_BYTES + 1), now)),
      ).rejects.toBeInstanceOf(EventPayloadTooLargeError);
      await expect(
        repo.upsertEvent(mkR66Event('e-big-src', now, { source: 's'.repeat(MAX_EVENT_SOURCE_BYTES + 1) })),
      ).rejects.toBeInstanceOf(EventPayloadTooLargeError);
      await expect(
        repo.upsertEvent(
          mkR66Event('e-big-label', now, {
            location: { lat: 0, lng: 0, label: 'l'.repeat(MAX_EVENT_LOCATION_LABEL_BYTES + 1) },
          }),
        ),
      ).rejects.toBeInstanceOf(EventPayloadTooLargeError);

      await repo.upsertEvent(
        mkR66Event('e-rogue-loc', now, {
          location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR', region: 'me', rogue: 'x'.repeat(5000) },
        }),
      );
      expect((docs[0]?.['location'] as Record<string, unknown>)['rogue']).toBeUndefined();

      const res = await repo.getRecentEvents({ limit: 5 });
      expect(res).toHaveLength(1);
      const aggMock = (eventCol as unknown as { aggregate: jest.Mock }).aggregate;
      expect(aggMock).toHaveBeenCalled();
      const pipeline = aggMock.mock.calls[0]![0] as Array<Record<string, unknown>>;
      const project = pipeline[3]!['$project'] as Record<string, unknown>;
      expect(JSON.stringify(project['title'])).toContain('$substrCP');
      expect(JSON.stringify(project['source'])).toContain('$substrCP');
      expect(JSON.stringify(project['location'])).toContain('$substrCP');
      expect(JSON.stringify(project['candidateMeta'])).toContain('$ifNull');
    });

    it('enforces hydration byte ceiling on the first event and hydrates unknown-size legacy docs one at a time', async () => {
      const { docs, eventCol, dbService } = makeR66MongoDb();
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();

      const now = Date.now();
      await repo.upsertEvent(
        mkR66Event('cf-r66-oversize', now, {
          description: 'z'.repeat(4000),
          metadata: { ongoing: true, endDate: null, extra: 'e'.repeat(4000) },
        }),
      );
      const strictEmpty = await repo.getRecentEvents({ maxHydratedBytes: 1024 });
      expect(strictEmpty).toEqual([]);

      // Two legacy docs without payloadBytes must be hydrated one by one (limit: 1).
      docs.splice(0, docs.length);
      for (let i = 0; i < 2; i += 1) {
        docs.push({
          _id: `legacy-unk-${i}`,
          eventId: `legacy-unk-${i}`,
          source: 'USGS',
          category: 'environmental',
          severity: 'medium',
          title: `Legacy ${i}`,
          description: `Legacy desc ${i}`,
          timestamp: new Date(now - i * 1000),
          location: { lat: 10 + i * 20, lng: 20 + i * 20, label: `Place ${i}` },
          magnitude: 5,
          metadata: {},
          candidateMeta: { hasExactCoordinates: false },
          expiresAt: new Date(now + 3600_000),
        });
      }
      eventCol.find.mockClear();
      const unkRes = await repo.getRecentEvents({ limit: 5 });
      expect(unkRes).toHaveLength(2);
      const phase2Calls = eventCol.find.mock.calls.filter(
        (c) => Boolean((c[0] as { eventId?: { $in?: string[] } } | undefined)?.eventId?.$in),
      );
      expect(phase2Calls).toHaveLength(2);
      for (const call of phase2Calls) {
        expect((call[0] as { eventId: { $in: string[] } }).eventId.$in).toHaveLength(1);
        expect((call[1] as { limit?: number }).limit).toBe(1);
      }
    });

    it('preserves distinct legacy earthquake magnitudes via bounded fallback when candidateMeta is absent', async () => {
      const { docs, dbService } = makeR66MongoDb();
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();

      const now = Date.now();
      docs.push(
        {
          _id: 'eq-3',
          eventId: 'usgs-eq-3',
          source: 'USGS',
          category: 'environmental',
          severity: 'low',
          title: 'Earthquake near Coast',
          description: 'M3 earthquake',
          timestamp: new Date(now - 1000),
          location: { lat: 35.0, lng: 139.0, label: 'Japan', countryCode: 'JP' },
          magnitude: 3.0,
          metadata: { type: 'earthquake', mag: 3.0, coordinates: { latitude: 35.0, longitude: 139.0 } },
          expiresAt: new Date(now + 3600_000),
        },
        {
          _id: 'eq-7',
          eventId: 'gdacs-eq-7',
          source: 'GDACS',
          category: 'environmental',
          severity: 'critical',
          title: 'Earthquake near Coast',
          description: 'M7 earthquake',
          timestamp: new Date(now),
          location: { lat: 35.2, lng: 139.1, label: 'Japan', countryCode: 'JP' },
          magnitude: 7.0,
          metadata: { type: 'earthquake', mag: 7.0, coordinates: { latitude: 35.2, longitude: 139.1 } },
          expiresAt: new Date(now + 3600_000),
        },
      );

      const res = await repo.getRecentEvents({ limit: 10 });
      expect(res.map((e) => e.id).sort()).toEqual(['gdacs-eq-7', 'usgs-eq-3']);
    });

    it('handles real Mongoose hydrated documents without losing revision fields or retaining $parent on location', async () => {
      const TestEventModel =
        mongoose.models['GlobalEventR66Hydrate'] ??
        mongoose.model('GlobalEventR66Hydrate', GlobalEventModel);

      const baseMs = Date.now() - 10_000;
      const olderRss = TestEventModel.hydrate({
        eventId: 'rss-older',
        source: 'RSS:Example',
        category: 'political',
        severity: 'low',
        title: 'Shared headline',
        description: 'Older copy',
        timestamp: new Date(baseMs),
        location: { lat: 51.5, lng: -0.1, label: 'London', countryCode: 'GB', region: 'eu' },
        magnitude: 0,
        metadata: {},
        candidateMeta: { hasExactCoordinates: false },
        expiresAt: new Date(baseMs + 3600_000),
      });
      const newerRss = TestEventModel.hydrate({
        eventId: 'rss-newer',
        source: 'RSS:Example',
        category: 'political',
        severity: 'low',
        title: 'Shared headline',
        description: 'Newer copy',
        timestamp: new Date(baseMs + 5_000),
        location: { lat: 51.5, lng: -0.1, label: 'London', countryCode: 'GB', region: 'eu' },
        magnitude: 0,
        metadata: {},
        candidateMeta: { hasExactCoordinates: false },
        expiresAt: new Date(baseMs + 3600_000),
      });
      const rev5 = TestEventModel.hydrate({
        eventId: 'same-id-rev',
        source: 'IODA',
        category: 'network',
        severity: 'high',
        title: 'Same id',
        description: 'Rev 5',
        timestamp: new Date(baseMs),
        ongoing: true,
        revisionSeq: 5,
        location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR', region: 'me' },
        magnitude: 0.8,
        metadata: { ongoing: true, endDate: null, huge: 'm'.repeat(5_000_000) },
        candidateMeta: { hasExactCoordinates: false },
        expiresAt: new Date(baseMs + 3600_000),
      });
      const rev4 = TestEventModel.hydrate({
        eventId: 'same-id-rev',
        source: 'IODA',
        category: 'network',
        severity: 'high',
        title: 'Same id',
        description: 'Rev 4',
        timestamp: new Date(baseMs),
        ongoing: true,
        revisionSeq: 4,
        location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR', region: 'me' },
        magnitude: 0.8,
        metadata: { ongoing: true, endDate: null },
        candidateMeta: { hasExactCoordinates: false },
        expiresAt: new Date(baseMs + 3600_000),
      });

      const { dbService } = makeR66MongoDb();
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();

      const deduped = (
        repo as unknown as { dedupeDocs: (docs: unknown[]) => Array<Record<string, unknown>> }
      ).dedupeDocs([newerRss, olderRss, rev5, rev4]);
      expect(deduped.filter((d) => d['source'] === 'RSS:Example').map((d) => d['eventId'])).toEqual([
        'rss-newer',
      ]);
      expect(deduped.find((d) => d['eventId'] === 'same-id-rev')?.['revisionSeq']).toBe(5);

      const mapped = (
        repo as unknown as { toGlobalEvent: (doc: unknown) => Record<string, unknown> }
      ).toGlobalEvent(rev5);
      const loc = mapped['location'] as Record<string, unknown>;
      expect(Object.getPrototypeOf(loc)).toBe(Object.prototype);
      expect('$parent' in loc).toBe(false);
      expect('$__parent' in loc).toBe(false);

      const agg = new GlobalEventAggregationService(
        { get: jest.fn() } as unknown as ModuleRef,
        repo as never,
        undefined,
        [],
        undefined,
        [],
      );
      const compacted = (
        agg as unknown as { compactSeenEvent: (ev: Record<string, unknown>) => Record<string, unknown> }
      ).compactSeenEvent({
        ...mapped,
        location: rev5.location,
      });
      const compactedLoc = compacted['location'] as Record<string, unknown>;
      expect(Object.getPrototypeOf(compactedLoc)).toBe(Object.prototype);
      expect('$parent' in compactedLoc).toBe(false);
      expect('$__parent' in compactedLoc).toBe(false);
      expect(Buffer.byteLength(JSON.stringify(compacted), 'utf8')).toBeLessThan(2048);
      await agg.onModuleDestroy();
    });

    it('detects ongoingUntil drift without a revisionSeq bump and re-runs selectCandidates', async () => {
      const { docs, eventCol, dbService } = makeR66MongoDb();
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();

      const now = Date.now();
      await repo.upsertEvent(
        mkR66Event('cf-r66-until-drift', now - 1000, {
          metadata: { ongoing: true, endDate: null },
        }),
      );
      const origFind = eventCol.find.getMockImplementation()!;
      let mutated = false;
      eventCol.find.mockImplementation(
        async (
          filter: Record<string, unknown> = {},
          opts?: { sort?: Record<string, 1 | -1>; limit?: number; projection?: Record<string, 1> },
        ) => {
          if (!mutated && (filter['eventId'] as { $in?: string[] } | undefined)?.$in) {
            mutated = true;
            const hit = docs.find((d) => d['eventId'] === 'cf-r66-until-drift');
            if (hit) hit['ongoingUntil'] = new Date(now - 60_000);
          }
          return origFind(filter, opts);
        },
      );
      const res = await repo.getRecentEvents({
        now: new Date(now).toISOString(),
        selectCandidates: (cands, nowMs) => cands.filter((c) => isOngoingEventActive(c, nowMs)),
      });
      expect(res).toEqual([]);
    });

    it('clamps or defaults non-finite and invalid limits in FoldJournalRepository and FoldJournalController', async () => {
      const { foldCol, dbService } = makeR66MongoDb();
      const foldRepo = new FoldJournalRepository(dbService as never);
      await foldRepo.onModuleInit();

      for (const [input, expected] of [
        [Number.NaN, 100],
        [Number.POSITIVE_INFINITY, 100],
        [Number.NEGATIVE_INFINITY, 100],
        [0, 1],
        [-5, 1],
        [0.5, 1],
        [5000, 1000],
      ] as const) {
        foldCol.find.mockClear();
        await foldRepo.read({ limit: input });
        expect((foldCol.find.mock.calls[0]?.[1] as { limit?: number })?.limit).toBe(expected);
      }

      const readSpy = jest.spyOn(foldRepo, 'read');
      const ctrl = new FoldJournalController(foldRepo);
      await ctrl.events(undefined, undefined, 'abc');
      expect(readSpy).toHaveBeenLastCalledWith({});
      await ctrl.events(undefined, undefined, 'Infinity');
      expect(readSpy).toHaveBeenLastCalledWith({});
      await ctrl.events(undefined, undefined, '0');
      expect(readSpy).toHaveBeenLastCalledWith({});
      await ctrl.events(undefined, undefined, '0.5');
      expect(readSpy).toHaveBeenLastCalledWith({ limit: 1 });
      await ctrl.events(undefined, undefined, '5000');
      expect(readSpy).toHaveBeenLastCalledWith({ limit: 1000 });
    });
  });

  describe('Round 67 targeted regressions', () => {
    const makeR67MongoDb = (opts?: {
      withAggregate?: boolean;
      withFoldJournal?: boolean;
      withClosureUpdateMany?: boolean;
      ignoreSkip?: boolean;
    }) => {
      const docs: Array<Record<string, unknown>> = [];
      const closures: Array<Record<string, unknown>> = [];
      const outboxRows: Array<Record<string, unknown>> = [];
      const foldRows: Array<Record<string, unknown>> = [];
      const foldCursors: Array<Record<string, unknown>> = [];
      let nextId = 1;

      const readDotPath = (obj: Record<string, unknown>, path: string): unknown => {
        const parts = path.split('.');
        let cur: unknown = obj;
        for (const p of parts) {
          if (cur && typeof cur === 'object' && p in (cur as Record<string, unknown>)) {
            cur = (cur as Record<string, unknown>)[p];
          } else {
            return undefined;
          }
        }
        return cur;
      };

      const setDotPath = (target: Record<string, unknown>, path: string, value: unknown): void => {
        const parts = path.split('.');
        let cur: Record<string, unknown> = target;
        for (let i = 0; i < parts.length - 1; i += 1) {
          const p = parts[i]!;
          if (!cur[p] || typeof cur[p] !== 'object' || Array.isArray(cur[p])) {
            cur[p] = {};
          }
          cur = cur[p] as Record<string, unknown>;
        }
        cur[parts[parts.length - 1]!] = value;
      };

      const applyProjection = (
        row: Record<string, unknown>,
        projection: Record<string, 1>,
      ): Record<string, unknown> => {
        const out: Record<string, unknown> = {};
        for (const [path, include] of Object.entries(projection)) {
          if (include !== 1) continue;
          const val = path.includes('.') ? readDotPath(row, path) : row[path];
          if (val !== undefined) {
            if (path.includes('.')) setDotPath(out, path, val);
            else out[path] = val;
          }
        }
        return out;
      };

      const matchFilter = (row: Record<string, unknown>, filter: Record<string, unknown>): boolean => {
        for (const [k, cond] of Object.entries(filter)) {
          if (k === '$or' && Array.isArray(cond)) {
            if (!cond.some((sub) => matchFilter(row, sub as Record<string, unknown>))) return false;
            continue;
          }
          if (k === '$expr') continue;
          const val = k.includes('.') ? readDotPath(row, k) : row[k];
          if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
            const c = cond as Record<string, unknown>;
            if ('$in' in c && Array.isArray(c['$in'])) {
              if (!c['$in'].some((item) => (item === null ? val === null || val === undefined : val === item))) {
                return false;
              }
            }
            if ('$nin' in c && Array.isArray(c['$nin'])) {
              if (c['$nin'].some((item) => (item === null ? val === null || val === undefined : val === item))) {
                return false;
              }
            }
            if ('$ne' in c && val === c['$ne']) return false;
            if ('$gt' in c) {
              const a = val instanceof Date ? val.getTime() : val;
              const b = c['$gt'] instanceof Date ? (c['$gt'] as Date).getTime() : c['$gt'];
              if (!(typeof a === 'number' && typeof b === 'number' && a > b)) return false;
            }
            if ('$gte' in c) {
              const a = val instanceof Date ? val.getTime() : val;
              const b = c['$gte'] instanceof Date ? (c['$gte'] as Date).getTime() : c['$gte'];
              if (!(typeof a === 'number' && typeof b === 'number' && a >= b)) return false;
            }
            if ('$lt' in c) {
              const a = val instanceof Date ? val.getTime() : val;
              const b = c['$lt'] instanceof Date ? (c['$lt'] as Date).getTime() : c['$lt'];
              if (!(typeof a === 'number' && typeof b === 'number' && a < b)) return false;
            }
            if ('$lte' in c) {
              const a = val instanceof Date ? val.getTime() : val;
              const b = c['$lte'] instanceof Date ? (c['$lte'] as Date).getTime() : c['$lte'];
              if (!(typeof a === 'number' && typeof b === 'number' && a <= b)) return false;
            }
            continue;
          }
          if (cond === null) {
            if (val !== null && val !== undefined) return false;
          } else if (cond instanceof Date) {
            if (!(val instanceof Date) || val.getTime() !== cond.getTime()) return false;
          } else if (cond instanceof mongoose.Types.ObjectId && val instanceof mongoose.Types.ObjectId) {
            if (!val.equals(cond)) return false;
          } else if (val !== cond) {
            return false;
          }
        }
        return true;
      };

      const sortRows = (rows: Array<Record<string, unknown>>, sort?: Record<string, 1 | -1>) => {
        if (!sort) return rows;
        const entries = Object.entries(sort);
        return [...rows].sort((a, b) => {
          for (const [f, dir] of entries) {
            const av = a[f] instanceof Date ? (a[f] as Date).getTime() : a[f];
            const bv = b[f] instanceof Date ? (b[f] as Date).getTime() : b[f];
            if (av !== bv) {
              if (av == null) return -1 * dir;
              if (bv == null) return 1 * dir;
              return (av < bv ? -1 : 1) * dir;
            }
          }
          return 0;
        });
      };

      const makeCol = (rows: Array<Record<string, unknown>>, uniqueField?: string, omitUpdateMany = false) => ({
        findOne: jest.fn(async (filter: Record<string, unknown>) => {
          const hit = rows.find((r) => matchFilter(r, filter));
          return hit ? { ...hit } : null;
        }),
        create: jest.fn(async (doc: Record<string, unknown>) => {
          if (uniqueField && rows.some((r) => r[uniqueField] === doc[uniqueField])) {
            throw Object.assign(new Error(`E11000 duplicate key on ${uniqueField}`), { code: 11000 });
          }
          const created = { _id: `r67-${nextId++}`, createdAt: new Date(), ...doc };
          rows.push(created);
          return { ...created };
        }),
        ...(omitUpdateMany
          ? {
              updateById: jest.fn(async (id: string, update: Record<string, unknown>) => {
                const hit = rows.find((r) => r['_id'] === id);
                if (!hit) return null;
                Object.assign(hit, update);
                return { ...hit };
              }),
            }
          : {
              updateMany: jest.fn(async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
                let modified = 0;
                for (const row of rows) {
                  if (!matchFilter(row, filter)) continue;
                  let changed = false;
                  for (const [k, v] of Object.entries(update)) {
                    if (row[k] !== v) changed = true;
                    row[k] = v;
                  }
                  if (changed) modified += 1;
                }
                return modified;
              }),
            }),
        deleteMany: jest.fn(async (filter: Record<string, unknown>) => {
          let deleted = 0;
          for (let i = rows.length - 1; i >= 0; i -= 1) {
            if (matchFilter(rows[i]!, filter)) {
              rows.splice(i, 1);
              deleted += 1;
            }
          }
          return deleted;
        }),
        find: jest.fn(
          async (
            filter: Record<string, unknown> = {},
            findOpts?: {
              sort?: Record<string, 1 | -1>;
              limit?: number;
              skip?: number;
              projection?: Record<string, 1>;
            },
          ) => {
            let res = sortRows(
              rows.filter((r) => matchFilter(r, filter)),
              findOpts?.sort,
            );
            if (!opts?.ignoreSkip && typeof findOpts?.skip === 'number' && findOpts.skip > 0) {
              res = res.slice(findOpts.skip);
            }
            if (typeof findOpts?.limit === 'number' && findOpts.limit > 0) {
              res = res.slice(0, findOpts.limit);
            }
            return res.map((r) =>
              findOpts?.projection ? applyProjection(r, findOpts.projection) : { ...r },
            );
          },
        ),
        ...(opts?.withAggregate
          ? {
              aggregate: jest.fn(async (pipeline: Array<Record<string, unknown>>) => {
                const match = (pipeline[0]?.['$match'] as Record<string, unknown>) ?? {};
                const isPhase2 = pipeline.some((s) => '$expr' in ((s['$match'] as Record<string, unknown>) ?? {}));
                let res = rows.filter((r) => matchFilter(r, match));
                if (isPhase2) {
                  const exprStage = pipeline.find((s) => '$expr' in ((s['$match'] as Record<string, unknown>) ?? {}));
                  const lteArgs = ((exprStage?.['$match'] as { $expr?: { $lte?: unknown[] } })?.$expr?.$lte) ?? [];
                  const cap = typeof lteArgs[1] === 'number' ? lteArgs[1] : Number.POSITIVE_INFINITY;
                  res = res.filter((r) => {
                    const sz =
                      typeof r['payloadBytes'] === 'number'
                        ? (r['payloadBytes'] as number)
                        : Buffer.byteLength(JSON.stringify(r), 'utf8');
                    return sz <= cap;
                  });
                  const limStage = pipeline.find((s) => '$limit' in s);
                  const lim = limStage?.['$limit'] as number | undefined;
                  if (typeof lim === 'number' && lim > 0) res = res.slice(0, lim);
                  return res.map((r) => ({ ...r }));
                }
                const sort = pipeline[1]?.['$sort'] as Record<string, 1 | -1> | undefined;
                const limit = pipeline[2]?.['$limit'] as number | undefined;
                res = sortRows(res, sort);
                if (typeof limit === 'number' && limit > 0) res = res.slice(0, limit);
                return res.map((r) => {
                  const rawId = typeof r['eventId'] === 'string' ? r['eventId'] : '';
                  const truncated = rawId.length > MAX_EVENT_ID_BYTES;
                  const eventId = truncated
                    ? `${rawId.slice(0, Math.max(1, MAX_EVENT_ID_BYTES - 40))}#${String(r['_id'] ?? '')}`
                    : rawId;
                  const hasStoredPayloadBytes = typeof r['payloadBytes'] === 'number';
                  const payloadBytes = hasStoredPayloadBytes
                    ? r['payloadBytes']
                    : Buffer.byteLength(JSON.stringify(r), 'utf8');
                  return {
                    ...r,
                    eventId,
                    eventIdTruncated: truncated,
                    hasStoredPayloadBytes,
                    payloadBytes,
                  };
                });
              }),
            }
          : {}),
        ensureIndexes: jest.fn(async () => undefined),
      });

      const eventCol = makeCol(docs, 'eventId');
      const closureCol = makeCol(closures, 'eventId', opts?.withClosureUpdateMany === false);
      const outboxCol = makeCol(outboxRows, 'outboxKey');
      const foldCol = makeCol(foldRows, 'eventId');
      const foldCursorCol = makeCol(foldCursors, 'key');
      const noopCol = makeCol([]);

      const dbService = {
        registerModel: jest.fn(),
        getRepository: jest.fn((name: string) => {
          if (name === 'GlobalEvent') return eventCol;
          if (name === 'GlobalEventClosure') return closureCol;
          if (name === 'GlobalEventFoldOutbox') return outboxCol;
          if (name === 'FoldJournal') {
            if (opts?.withFoldJournal === false) {
              throw new Error('FoldJournal unavailable');
            }
            return foldCol;
          }
          if (name === 'FoldJournalCursor') return foldCursorCol;
          return noopCol;
        }),
      };

      return {
        docs,
        closures,
        outboxRows,
        foldRows,
        foldCursors,
        eventCol,
        closureCol,
        outboxCol,
        foldCol,
        foldCursorCol,
        dbService,
      };
    };

    const mkR67Event = (id: string, ingestedMs: number, overrides: Record<string, unknown> = {}) => ({
      id,
      source: 'Cloudflare Radar',
      category: 'network' as const,
      severity: 'high' as const,
      title: `Event ${id}`,
      description: `Desc ${id}`,
      timestamp: new Date(ingestedMs - 60_000).toISOString(),
      location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR', region: 'me' },
      magnitude: 0.8,
      metadata: { ongoing: true, endDate: null },
      expiresAt: new Date(ingestedMs + 7 * 24 * 60 * 60 * 1000).toISOString(),
      provenance: {
        sourceTier: 'tier-1' as const,
        observationType: 'sensor' as const,
        observedAt: new Date(ingestedMs - 60_000).toISOString(),
        ingestedAt: new Date(ingestedMs).toISOString(),
        degradedMode: false,
      },
      ...overrides,
    });

    it('normalizes ACLED and GDELT long country names to ISO-2 and truncates optional long countryCode/region in toDocument', async () => {
      const { docs, dbService } = makeR67MongoDb();
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();
      const agg = new GlobalEventAggregationService(
        { get: jest.fn() } as unknown as ModuleRef,
        repo as never,
        undefined,
        [],
        undefined,
        [],
      );
      const nowIso = new Date().toISOString();
      const normalizeAcled = (
        agg as unknown as { normalizeAcled: (s: Record<string, unknown>) => Record<string, unknown> }
      ).normalizeAcled.bind(agg);
      const normalizeGdelt = (
        agg as unknown as { normalizeGdelt: (s: Record<string, unknown>) => Record<string, unknown> }
      ).normalizeGdelt.bind(agg);

      for (const [country, expectedIso2] of [
        ['Democratic Republic of Congo', 'CD'],
        ['United Arab Emirates', 'AE'],
        ['Bosnia and Herzegovina', undefined],
      ] as const) {
        const acledCoords = normalizeAcled({
          id: `acled-coords-${country}`,
          title: `Clash in ${country}`,
          description: 'Conflict report',
          timestamp: nowIso,
          magnitude: 0.6,
          metadata: {
            country,
            location: 'Capital',
            coordinates: { latitude: 1.5, longitude: 15.5 },
            fatalities: 2,
          },
        });
        expect((acledCoords['location'] as Record<string, unknown>)['countryCode']).toBe(expectedIso2);
        expect((await repo.upsertEvent(acledCoords as never)).accepted).toBe(true);

        const gdeltEv = normalizeGdelt({
          id: `gdelt-${country}`,
          title: `News from ${country}`,
          description: 'Report',
          timestamp: nowIso,
          magnitude: 0.4,
          metadata: { country, tone: -7 },
        });
        expect((gdeltEv['location'] as Record<string, unknown>)['countryCode']).toBe(expectedIso2);
        expect((await repo.upsertEvent(gdeltEv as never)).accepted).toBe(true);
      }

      const longRegion = '区'.repeat(300);
      const longCountry = '国'.repeat(40);
      const truncRes = await repo.upsertEvent(
        mkR67Event('e-trunc-opt', Date.now(), {
          location: { lat: 35, lng: 139, label: 'Tokyo', countryCode: longCountry, region: longRegion },
        }),
      );
      expect(truncRes.accepted).toBe(true);
      const storedLoc = docs.find((d) => d['eventId'] === 'e-trunc-opt')?.['location'] as Record<string, string>;
      expect(Buffer.byteLength(storedLoc['countryCode']!, 'utf8')).toBeLessThanOrEqual(
        MAX_EVENT_LOCATION_COUNTRY_BYTES,
      );
      expect(Buffer.byteLength(storedLoc['region']!, 'utf8')).toBeLessThanOrEqual(
        MAX_EVENT_LOCATION_REGION_BYTES,
      );
      await agg.onModuleDestroy();
    });

    it('aligns sidecar UTF-8 byte checks with repository limits and rejects oversized namespaced ids', async () => {
      const { dbService } = makeR67MongoDb();
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();
      const agg = new GlobalEventAggregationService(
        { get: jest.fn() } as unknown as ModuleRef,
        repo as never,
        undefined,
        [],
        undefined,
        [],
      );
      const sidecar = new SidecarIngestService(undefined, undefined, [
        {
          nodeId: 'utf8-node',
          name: 'UTF8 Node',
          token: 'utf8-node-secret-token',
          collectorType: 'mesh-gateway',
          defaultPrivacyScope: 'local-only',
        },
      ]);
      const nowIso = new Date(Date.now() - 60_000).toISOString();
      const cjkLabel = '東'.repeat(200);
      const cjkSource = '源'.repeat(200);
      const res = await sidecar.ingestEvents(
        'utf8-node',
        {
          events: [
            {
              id: 'cjk-ok',
              source: cjkSource,
              category: 'network',
              severity: 'medium',
              title: '標'.repeat(150),
              timestamp: nowIso,
              location: { lat: 35.6, lng: 139.7, label: cjkLabel },
            },
          ],
        },
        async (evs) => agg.ingestExternalEvents(evs as never),
      );
      expect(res.accepted).toBe(1);

      const longNodeId = 'n'.repeat(860);
      const sidecarLong = new SidecarIngestService(undefined, undefined, [
        {
          nodeId: longNodeId,
          name: 'Long Node',
          token: 'long-node-secret-token',
          collectorType: 'mesh-gateway',
          defaultPrivacyScope: 'local-only',
        },
      ]);
      const emitSpy = jest.fn(async () => ({ accepted: 1, deduplicated: 0 }));
      await expect(
        sidecarLong.ingestEvents(
          longNodeId,
          {
            events: [
              {
                id: 'i'.repeat(180),
                category: 'network',
                severity: 'low',
                title: 'Too long namespaced id',
                timestamp: nowIso,
                location: { lat: 0, lng: 0, label: 'Origin' },
              },
            ],
          },
          emitSpy,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(emitSpy).not.toHaveBeenCalled();
      await agg.onModuleDestroy();
    });

    it('aborts outbox compaction when FoldJournal is unavailable or closureRepo lacks updateMany', async () => {
      for (const scenario of ['no-fold', 'no-updatemany'] as const) {
        const { closures, outboxRows, dbService } = makeR67MongoDb(
          scenario === 'no-fold'
            ? { withFoldJournal: false }
            : { withClosureUpdateMany: false },
        );
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();

        const baseMs = Date.now() - 60_000;
        for (let i = 1; i <= 1001; i += 1) {
          await repo.upsertEvent(
            mkR67Event(`cf-r67-${scenario}`, baseMs + i * 10, { title: `t-${i}` }),
          );
        }
        const ledger = closures.find((c) => c['eventId'] === `cf-r67-${scenario}`)!;
        expect(ledger['outboxCompactedThroughSeq']).toBe(0);
        expect(outboxRows.some((r) => r['seq'] === 1)).toBe(true);
      }
    });

    it('propagates multi-replica sidecar A->B->A reversions even in the same millisecond', async () => {
      const { docs, dbService } = makeR67MongoDb();
      const repoA = new GlobalEventRepository(dbService as never);
      const repoB = new GlobalEventRepository(dbService as never);
      await repoA.onModuleInit();
      await repoB.onModuleInit();
      const aggA = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repoA as never, undefined, [], undefined, []);
      const aggB = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repoB as never, undefined, [], undefined, []);
      const cfg = [
        {
          nodeId: 'r67-rep',
          name: 'Replica Node',
          token: 'r67-rep-secret-token',
          collectorType: 'mesh-gateway',
          defaultPrivacyScope: 'local-only' as const,
        },
      ];
      const sc1 = new SidecarIngestService(undefined, undefined, cfg);
      const sc2 = new SidecarIngestService(undefined, undefined, cfg);

      const emittedOn1: string[] = [];
      const sub1 = aggA.events$.subscribe((ev) => emittedOn1.push(ev.title));
      const fixedNow = Date.now();
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(fixedNow);
      try {
        const mkP = (title: string) => ({
          events: [
            {
              id: 'evt-rep',
              category: 'network' as const,
              severity: 'high' as const,
              title,
              timestamp: new Date(fixedNow - 60_000).toISOString(),
              location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
              metadata: { ongoing: true, endDate: null },
            },
          ],
        });
        expect((await sc1.ingestEvents('r67-rep', mkP('State A'), (evs) => aggA.ingestExternalEvents(evs))).accepted).toBe(1);
        expect((await sc2.ingestEvents('r67-rep', mkP('State B'), (evs) => aggB.ingestExternalEvents(evs))).accepted).toBe(1);
        const revert = await sc1.ingestEvents('r67-rep', mkP('State A'), (evs) => aggA.ingestExternalEvents(evs));
        expect(revert.accepted).toBe(1);
        expect(revert.deduplicated).toBe(0);
        expect(docs.find((d) => d['eventId'] === 'sidecar:r67-rep:evt-rep')?.['title']).toBe('State A');
        expect(docs.find((d) => d['eventId'] === 'sidecar:r67-rep:evt-rep')?.['revisionSeq']).toBe(3);
        expect(emittedOn1).toEqual(['State A', 'State A']);
        const repeat = await sc1.ingestEvents('r67-rep', mkP('State A'), (evs) => aggA.ingestExternalEvents(evs));
        expect(repeat).toEqual({ accepted: 0, deduplicated: 1, eventIds: [] });
      } finally {
        nowSpy.mockRestore();
        sub1.unsubscribe();
        await aggA.onModuleDestroy();
        await aggB.onModuleDestroy();
      }
    });

    it('includes batch collectorGeo in content hash and reconciles mixed and permanent partial failures', async () => {
      const sidecar = new SidecarIngestService(undefined, undefined, [
        {
          nodeId: 'r67-partial',
          name: 'Partial Node',
          token: 'r67-partial-secret-token',
          collectorType: 'mesh-gateway',
          defaultPrivacyScope: 'local-only',
        },
      ]);
      const ts = new Date(Date.now() - 60_000).toISOString();
      const mkEv = (id: string, extra: Record<string, unknown> = {}) => ({
        id,
        category: 'network' as const,
        severity: 'high' as const,
        title: `Event ${id}`,
        timestamp: ts,
        location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
        ...extra,
      });

      // Batch-level collectorGeo differs from item override -> must NOT be deduplicated.
      const emittedGeos: Array<unknown> = [];
      const geoRes = await sidecar.ingestEvents(
        'r67-partial',
        {
          collectorGeo: { lat: 10, lng: 20, label: 'Batch Geo' },
          events: [
            mkEv('geo-same'),
            mkEv('geo-same', { collectorGeo: { lat: 30, lng: 40, label: 'Item Geo' } }),
          ],
        },
        async (evs) => {
          for (const e of evs) emittedGeos.push(e.metadata['collectorGeo']);
          return { accepted: evs.length, deduplicated: 0 };
        },
      );
      expect(geoRes.accepted).toBe(2);
      expect(emittedGeos).toHaveLength(2);

      // Mixed partial failure [ok, transient, permanent] -> 503 with both id lists, ok sibling replay key recorded.
      let caughtMixed: unknown;
      try {
        await sidecar.ingestEvents(
          'r67-partial',
          {
            batchId: 'mixed-batch',
            events: [
              mkEv('ok-1', { idempotencyKey: 'key-ok-1' }),
              mkEv('tmp-1', { idempotencyKey: 'key-tmp-1' }),
              mkEv('perm-1', { idempotencyKey: 'key-perm-1' }),
            ],
          },
          async () => ({
            accepted: 1,
            deduplicated: 0,
            failedEventIds: ['sidecar:r67-partial:tmp-1', 'sidecar:r67-partial:perm-1'],
            permanentFailedEventIds: ['sidecar:r67-partial:perm-1'],
          }),
        );
      } catch (err) {
        caughtMixed = err;
      }
      expect(caughtMixed).toBeInstanceOf(ServiceUnavailableException);
      expect((caughtMixed as ServiceUnavailableException).getResponse()).toEqual(
        expect.objectContaining({
          failedEventIds: ['sidecar:r67-partial:tmp-1'],
          permanentFailedEventIds: ['sidecar:r67-partial:perm-1'],
        }),
      );

      // Replaying ok-1 with same idempotencyKey deduplicates because sibling key was recorded; tmp-1 retries.
      const replayAfterMixed = await sidecar.ingestEvents(
        'r67-partial',
        {
          batchId: 'mixed-batch',
          events: [
            mkEv('ok-1', { idempotencyKey: 'key-ok-1' }),
            mkEv('tmp-1', { idempotencyKey: 'key-tmp-1' }),
          ],
        },
        async (evs) => ({ accepted: evs.length, deduplicated: 0 }),
      );
      expect(replayAfterMixed).toEqual({
        accepted: 1,
        deduplicated: 1,
        eventIds: ['sidecar:r67-partial:tmp-1'],
      });

      // Permanent-only partial failure -> 400 with permanentFailedEventIds, ok sibling key recorded.
      let caughtPerm: unknown;
      try {
        await sidecar.ingestEvents(
          'r67-partial',
          {
            batchId: 'perm-batch',
            events: [
              mkEv('ok-2', { idempotencyKey: 'key-ok-2' }),
              mkEv('perm-2', { idempotencyKey: 'key-perm-2' }),
            ],
          },
          async () => ({
            accepted: 1,
            deduplicated: 0,
            failedEventIds: ['sidecar:r67-partial:perm-2'],
            permanentFailedEventIds: ['sidecar:r67-partial:perm-2'],
          }),
        );
      } catch (err) {
        caughtPerm = err;
      }
      expect(caughtPerm).toBeInstanceOf(BadRequestException);
      expect((caughtPerm as BadRequestException).getResponse()).toEqual(
        expect.objectContaining({
          permanentFailedEventIds: ['sidecar:r67-partial:perm-2'],
        }),
      );
      const replayOk2 = await sidecar.ingestEvents(
        'r67-partial',
        {
          events: [mkEv('ok-2', { idempotencyKey: 'key-ok-2' })],
        },
        async (evs) => ({ accepted: evs.length, deduplicated: 0 }),
      );
      expect(replayOk2).toEqual({ accepted: 0, deduplicated: 1, eventIds: [] });
    });

    it('enforces finite maxHydratedBytes, stops after oversized unknown-size legacy doc, fences Phase 2 growth, handles truncated eventIds, bounds find-only headers, and restores displaced drifted candidates', async () => {
      // 1. Explicit non-finite / non-positive maxHydratedBytes -> []
      {
        const { dbService } = makeR67MongoDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        await repo.upsertEvent(mkR67Event('cf-r67-fin', Date.now()));
        for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -10]) {
          expect(await repo.getRecentEvents({ maxHydratedBytes: bad })).toEqual([]);
        }
      }

      // 2. Unknown-size oversized legacy docs stop after materializing 1 doc (fetchedBytes >= maxHydratedBytes).
      {
        const { docs, eventCol, dbService } = makeR67MongoDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const now = Date.now();
        for (let i = 0; i < 4; i += 1) {
          docs.push({
            _id: `ov-${i}`,
            eventId: `ov-${i}`,
            source: 'USGS',
            category: 'environmental',
            severity: 'low',
            title: `Oversize ${i}`,
            description: 'x'.repeat(20_000),
            timestamp: new Date(now - i * 1000),
            location: { lat: i * 10, lng: i * 10, label: `Site ${i}` },
            magnitude: 2,
            metadata: {},
            candidateMeta: { hasExactCoordinates: false },
            expiresAt: new Date(now + 3600_000),
          });
        }
        eventCol.find.mockClear();
        expect(await repo.getRecentEvents({ limit: 4, maxHydratedBytes: 4096 })).toEqual([]);
        const p2Calls = eventCol.find.mock.calls.filter((c) => Boolean((c[0] as { eventId?: { $in?: unknown } })?.eventId?.$in));
        expect(p2Calls).toHaveLength(1);
      }

      // 3. Size-fenced Phase 2 excludes a 10 MiB grown doc while recovering a modestly grown sibling.
      {
        const { docs, eventCol, dbService } = makeR67MongoDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const now = Date.now();
        await repo.upsertEvent(mkR67Event('grow-big', now, { metadata: { ongoing: true, endDate: null, blob: 'a'.repeat(50_000) } }));
        await repo.upsertEvent(mkR67Event('grow-modest', now - 1000, { metadata: { ongoing: true, endDate: null, blob: 'b'.repeat(50_000) } }));
        const origFind = eventCol.find.getMockImplementation()!;
        let mutated = false;
        eventCol.find.mockImplementation(async (filter: Record<string, unknown> = {}, opts?: Record<string, unknown>) => {
          if (!mutated && (filter['eventId'] as { $in?: string[] } | undefined)?.$in) {
            mutated = true;
            const big = docs.find((d) => d['eventId'] === 'grow-big')!;
            big['metadata'] = { ongoing: true, endDate: null, blob: 'X'.repeat(10 * 1024 * 1024) };
            big['payloadBytes'] = 10 * 1024 * 1024;
            const modest = docs.find((d) => d['eventId'] === 'grow-modest')!;
            modest['metadata'] = { ongoing: true, endDate: null, blob: 'M'.repeat(160_000) };
            modest['payloadBytes'] = 165_000;
          }
          return origFind(filter, opts as never);
        });
        const res = await repo.getRecentEvents({ limit: 2, maxHydratedBytes: 250_000 });
        expect(res.map((e) => e.id)).toEqual(['grow-modest']);
      }

      // 4. Aggregate projection exposes $bsonSize fallback and truncated legacy eventIds hydrate via _id.
      {
        const { docs, eventCol, dbService } = makeR67MongoDb({ withAggregate: true });
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const longId = `legacy-${'z'.repeat(MAX_EVENT_ID_BYTES + 200)}`;
        const now = Date.now();
        docs.push({
          _id: 'trunc-oid-1',
          eventId: longId,
          source: 'USGS',
          category: 'environmental',
          severity: 'medium',
          title: 'Truncated ID event',
          description: 'Full description',
          timestamp: new Date(now),
          location: { lat: 10, lng: 20, label: 'Site' },
          magnitude: 4,
          metadata: {},
          candidateMeta: { hasExactCoordinates: false },
          expiresAt: new Date(now + 3600_000),
        });
        const res = await repo.getRecentEvents({ limit: 5 });
        expect(res.map((e) => e.id)).toEqual([longId]);
        const aggMock = (eventCol as unknown as { aggregate: jest.Mock }).aggregate;
        const p1Project = (aggMock.mock.calls[0]?.[0] as Array<Record<string, unknown>>)?.[3]?.['$project'] as Record<string, unknown>;
        expect(JSON.stringify(p1Project['payloadBytes'])).toContain('$bsonSize');
        expect(JSON.stringify(p1Project['eventIdTruncated'])).toContain('$strLenCP');
        expect(JSON.stringify(p1Project['eventId'])).toContain('#');
      }

      // 5. Find-only fallback truncates oversized legacy headers and enforces ignoreSkip safety.
      {
        const { docs, dbService } = makeR67MongoDb({ ignoreSkip: true });
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const now = Date.now();
        docs.push({
          _id: 'leg-hdr-1',
          eventId: 'leg-hdr-1',
          source: 'S'.repeat(MAX_EVENT_SOURCE_BYTES + 500),
          category: 'environmental',
          severity: 'low',
          title: 'T'.repeat(MAX_EVENT_TITLE_BYTES + 500),
          description: 'D'.repeat(2000),
          timestamp: new Date(now),
          location: {
            lat: 1,
            lng: 2,
            label: 'L'.repeat(MAX_EVENT_LOCATION_LABEL_BYTES + 500),
            rogue: 'X'.repeat(5000),
          },
          magnitude: 1,
          metadata: {},
          candidateMeta: { hasExactCoordinates: false },
          expiresAt: new Date(now + 3600_000),
        });
        const proj = await repo.getRecentEvents({ limit: 10, projectedOnly: true });
        expect(proj).toHaveLength(1);
        expect(Buffer.byteLength(proj[0]!.title, 'utf8')).toBeLessThanOrEqual(MAX_EVENT_TITLE_BYTES);
        expect(Buffer.byteLength(proj[0]!.source, 'utf8')).toBeLessThanOrEqual(MAX_EVENT_SOURCE_BYTES);
        expect(Buffer.byteLength(proj[0]!.location.label, 'utf8')).toBeLessThanOrEqual(
          MAX_EVENT_LOCATION_LABEL_BYTES,
        );
        expect((proj[0]!.location as unknown as Record<string, unknown>)['rogue']).toBeUndefined();
      }

      // 6. Drift in projected metadata (asn / sourceEventId) restores a previously displaced candidate.
      {
        const { docs, eventCol, dbService } = makeR67MongoDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const now = Date.now();
        await repo.upsertEvent(
          mkR67Event('cand-a', now, { metadata: { ongoing: true, endDate: null, asn: '64512' } }),
        );
        await repo.upsertEvent(
          mkR67Event('cand-b', now - 1000, { metadata: { ongoing: true, endDate: null, asn: '64513' } }),
        );
        const origFind = eventCol.find.getMockImplementation()!;
        let mutated = false;
        eventCol.find.mockImplementation(async (filter: Record<string, unknown> = {}, opts?: Record<string, unknown>) => {
          if (!mutated && (filter['eventId'] as { $in?: string[] } | undefined)?.$in) {
            mutated = true;
            const docA = docs.find((d) => d['eventId'] === 'cand-a')!;
            docA['metadata'] = { ongoing: true, endDate: null, asn: '99999' };
          }
          return origFind(filter, opts as never);
        });
        const res = await repo.getRecentEvents({
          limit: 5,
          selectCandidates: (cands) => cands.filter((c) => c.metadata['asn'] !== '99999').slice(0, 1),
        });
        expect(res.map((e) => e.id)).toEqual(['cand-b']);
      }
    });
  });

  describe('Round 68 targeted regressions', () => {
    const makeR68MongoDb = (opts?: { withAggregate?: boolean }) => {
      const docs: Array<Record<string, unknown>> = [];
      const closures: Array<Record<string, unknown>> = [];
      const outboxRows: Array<Record<string, unknown>> = [];
      const foldRows: Array<Record<string, unknown>> = [];
      const foldCursors: Array<Record<string, unknown>> = [];
      let nextId = 1;

      const readDotPath = (obj: Record<string, unknown>, path: string): unknown => {
        const parts = path.split('.');
        let cur: unknown = obj;
        for (const p of parts) {
          if (cur && typeof cur === 'object' && p in (cur as Record<string, unknown>)) {
            cur = (cur as Record<string, unknown>)[p];
          } else {
            return undefined;
          }
        }
        return cur;
      };

      const setDotPath = (target: Record<string, unknown>, path: string, value: unknown): void => {
        const parts = path.split('.');
        let cur: Record<string, unknown> = target;
        for (let i = 0; i < parts.length - 1; i += 1) {
          const p = parts[i]!;
          if (!cur[p] || typeof cur[p] !== 'object' || Array.isArray(cur[p])) {
            cur[p] = {};
          }
          cur = cur[p] as Record<string, unknown>;
        }
        cur[parts[parts.length - 1]!] = value;
      };

      const applyProjection = (
        row: Record<string, unknown>,
        projection: Record<string, 1>,
      ): Record<string, unknown> => {
        const out: Record<string, unknown> = {};
        for (const [path, include] of Object.entries(projection)) {
          if (include !== 1) continue;
          const val = path.includes('.') ? readDotPath(row, path) : row[path];
          if (val !== undefined) {
            if (path.includes('.')) setDotPath(out, path, val);
            else out[path] = val;
          }
        }
        return out;
      };

      const matchFilter = (row: Record<string, unknown>, filter: Record<string, unknown>): boolean => {
        for (const [k, cond] of Object.entries(filter)) {
          if (k === '$or' && Array.isArray(cond)) {
            if (!cond.some((sub) => matchFilter(row, sub as Record<string, unknown>))) return false;
            continue;
          }
          if (k === '$expr') continue;
          const val = k.includes('.') ? readDotPath(row, k) : row[k];
          if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
            const c = cond as Record<string, unknown>;
            if ('$in' in c && Array.isArray(c['$in'])) {
              if (!c['$in'].some((item) => (item === null ? val === null || val === undefined : val === item))) {
                return false;
              }
            }
            if ('$nin' in c && Array.isArray(c['$nin'])) {
              if (c['$nin'].some((item) => (item === null ? val === null || val === undefined : val === item))) {
                return false;
              }
            }
            if ('$ne' in c && val === c['$ne']) return false;
            if ('$gt' in c) {
              const a = val instanceof Date ? val.getTime() : val;
              const b = c['$gt'] instanceof Date ? (c['$gt'] as Date).getTime() : c['$gt'];
              if (!(typeof a === 'number' && typeof b === 'number' && a > b)) return false;
            }
            if ('$gte' in c) {
              const a = val instanceof Date ? val.getTime() : val;
              const b = c['$gte'] instanceof Date ? (c['$gte'] as Date).getTime() : c['$gte'];
              if (!(typeof a === 'number' && typeof b === 'number' && a >= b)) return false;
            }
            if ('$lt' in c) {
              const a = val instanceof Date ? val.getTime() : val;
              const b = c['$lt'] instanceof Date ? (c['$lt'] as Date).getTime() : c['$lt'];
              if (!(typeof a === 'number' && typeof b === 'number' && a < b)) return false;
            }
            if ('$lte' in c) {
              const a = val instanceof Date ? val.getTime() : val;
              const b = c['$lte'] instanceof Date ? (c['$lte'] as Date).getTime() : c['$lte'];
              if (!(typeof a === 'number' && typeof b === 'number' && a <= b)) return false;
            }
            continue;
          }
          if (cond === null) {
            if (val !== null && val !== undefined) return false;
          } else if (cond instanceof Date) {
            if (!(val instanceof Date) || val.getTime() !== cond.getTime()) return false;
          } else if (cond instanceof mongoose.Types.ObjectId && val instanceof mongoose.Types.ObjectId) {
            if (!val.equals(cond)) return false;
          } else if (val !== cond) {
            return false;
          }
        }
        return true;
      };

      const sortRows = (rows: Array<Record<string, unknown>>, sort?: Record<string, 1 | -1>) => {
        if (!sort) return rows;
        const entries = Object.entries(sort);
        return [...rows].sort((a, b) => {
          for (const [f, dir] of entries) {
            const av = a[f] instanceof Date ? (a[f] as Date).getTime() : a[f];
            const bv = b[f] instanceof Date ? (b[f] as Date).getTime() : b[f];
            if (av !== bv) {
              if (av == null) return -1 * dir;
              if (bv == null) return 1 * dir;
              return (av < bv ? -1 : 1) * dir;
            }
          }
          return 0;
        });
      };

      const makeCol = (rows: Array<Record<string, unknown>>, uniqueField?: string) => ({
        findOne: jest.fn(async (filter: Record<string, unknown>) => {
          const hit = rows.find((r) => matchFilter(r, filter));
          return hit ? { ...hit } : null;
        }),
        create: jest.fn(async (doc: Record<string, unknown>) => {
          if (uniqueField && rows.some((r) => r[uniqueField] === doc[uniqueField])) {
            throw Object.assign(new Error(`E11000 duplicate key on ${uniqueField}`), { code: 11000 });
          }
          const created = { _id: `r68-${nextId++}`, createdAt: new Date(), ...doc };
          rows.push(created);
          return { ...created };
        }),
        updateMany: jest.fn(async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
          let modified = 0;
          for (const row of rows) {
            if (!matchFilter(row, filter)) continue;
            let changed = false;
            for (const [k, v] of Object.entries(update)) {
              if (row[k] !== v) changed = true;
              row[k] = v;
            }
            if (changed) modified += 1;
          }
          return modified;
        }),
        deleteMany: jest.fn(async (filter: Record<string, unknown>) => {
          let deleted = 0;
          for (let i = rows.length - 1; i >= 0; i -= 1) {
            if (matchFilter(rows[i]!, filter)) {
              rows.splice(i, 1);
              deleted += 1;
            }
          }
          return deleted;
        }),
        deleteById: jest.fn(async (id: string) => {
          const idx = rows.findIndex((r) => r['_id'] === id);
          if (idx === -1) return null;
          return rows.splice(idx, 1)[0] ?? null;
        }),
        find: jest.fn(
          async (
            filter: Record<string, unknown> = {},
            findOpts?: {
              sort?: Record<string, 1 | -1>;
              limit?: number;
              skip?: number;
              projection?: Record<string, 1>;
            },
          ) => {
            let res = sortRows(
              rows.filter((r) => matchFilter(r, filter)),
              findOpts?.sort,
            );
            if (typeof findOpts?.skip === 'number' && findOpts.skip > 0) {
              res = res.slice(findOpts.skip);
            }
            if (typeof findOpts?.limit === 'number' && findOpts.limit > 0) {
              res = res.slice(0, findOpts.limit);
            }
            return res.map((r) =>
              findOpts?.projection ? applyProjection(r, findOpts.projection) : { ...r },
            );
          },
        ),
        ...(opts?.withAggregate
          ? {
              aggregate: jest.fn(async (pipeline: Array<Record<string, unknown>>) => {
                const match = (pipeline[0]?.['$match'] as Record<string, unknown>) ?? {};
                const exprStage = pipeline.find((s) => '$expr' in ((s['$match'] as Record<string, unknown>) ?? {}));
                let res = rows.filter((r) => matchFilter(r, match));
                if (exprStage) {
                  const lteArgs = ((exprStage['$match'] as { $expr?: { $lte?: unknown[] } })?.$expr?.$lte) ?? [];
                  const cap = typeof lteArgs[1] === 'number' ? lteArgs[1] : Number.POSITIVE_INFINITY;
                  res = res.filter((r) => {
                    const sz =
                      typeof r['payloadBytes'] === 'number'
                        ? (r['payloadBytes'] as number)
                        : Buffer.byteLength(JSON.stringify(r), 'utf8');
                    return sz <= cap;
                  });
                  const lim = pipeline.find((s) => '$limit' in s)?.['$limit'] as number | undefined;
                  if (typeof lim === 'number' && lim > 0) res = res.slice(0, lim);
                  return res.map((r) => ({ ...r }));
                }
                const sort = pipeline[1]?.['$sort'] as Record<string, 1 | -1> | undefined;
                const limit = pipeline[2]?.['$limit'] as number | undefined;
                res = sortRows(res, sort);
                if (typeof limit === 'number' && limit > 0) res = res.slice(0, limit);
                return res.map((r) => ({
                  ...r,
                  eventIdTruncated: false,
                  hasStoredPayloadBytes: typeof r['payloadBytes'] === 'number',
                  payloadBytes:
                    typeof r['payloadBytes'] === 'number'
                      ? r['payloadBytes']
                      : Buffer.byteLength(JSON.stringify(r), 'utf8'),
                }));
              }),
            }
          : {}),
        ensureIndexes: jest.fn(async () => undefined),
      });

      const eventCol = makeCol(docs, 'eventId');
      const closureCol = makeCol(closures, 'eventId');
      const outboxCol = makeCol(outboxRows, 'outboxKey');
      const foldCol = makeCol(foldRows, 'eventId');
      const foldCursorCol = makeCol(foldCursors, 'key');
      const noopCol = makeCol([]);

      const dbService = {
        registerModel: jest.fn(),
        getRepository: jest.fn((name: string) => {
          if (name === 'GlobalEvent') return eventCol;
          if (name === 'GlobalEventClosure') return closureCol;
          if (name === 'GlobalEventFoldOutbox') return outboxCol;
          if (name === 'FoldJournal') return foldCol;
          if (name === 'FoldJournalCursor') return foldCursorCol;
          return noopCol;
        }),
      };

      return { docs, closures, outboxRows, foldRows, eventCol, closureCol, outboxCol, foldCol, dbService };
    };

    const mkR68Event = (id: string, ingestedMs: number, overrides: Record<string, unknown> = {}) => ({
      id,
      source: 'Cloudflare Radar',
      category: 'network' as const,
      severity: 'high' as const,
      title: `Event ${id}`,
      description: `Desc ${id}`,
      timestamp: new Date(ingestedMs - 60_000).toISOString(),
      location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR', region: 'me' },
      magnitude: 0.8,
      metadata: { ongoing: true, endDate: null },
      expiresAt: new Date(ingestedMs + 7 * 24 * 60 * 60 * 1000).toISOString(),
      provenance: {
        sourceTier: 'tier-1' as const,
        observationType: 'sensor' as const,
        observedAt: new Date(ingestedMs - 60_000).toISOString(),
        ingestedAt: new Date(ingestedMs).toISOString(),
        degradedMode: false,
      },
      ...overrides,
    });

    it('prevents delayed writer from resurrecting a durably closed outage both pre-create and post-create TOCTOU', async () => {
      const baseMs = Date.now() - 120_000;
      const startIso = new Date(baseMs - 60_000).toISOString();
      const endIso = new Date(baseMs + 5_000).toISOString();

      // 1. Pre-create fence: A pauses before live insert while B commits closed rev 2 and TTL removes rev 2.
      {
        const { docs, closures, outboxRows, eventCol, dbService } = makeR68MongoDb();
        const repoA = new GlobalEventRepository(dbService as never);
        const repoB = new GlobalEventRepository(dbService as never);
        await repoA.onModuleInit();
        await repoB.onModuleInit();

        const origCreate = eventCol.create.getMockImplementation()!;
        let pausedA = false;
        let releaseA!: () => void;
        let aReady!: () => void;
        const aGate = new Promise<void>((r) => {
          releaseA = r;
        });
        const aPaused = new Promise<void>((r) => {
          aReady = r;
        });
        eventCol.create.mockImplementation(async (doc: Record<string, unknown>) => {
          if (!pausedA && doc['revisionSeq'] === 1) {
            pausedA = true;
            aReady();
            await aGate;
          }
          return origCreate(doc);
        });

        const aPromise = repoA.upsertEvent(
          mkR68Event('cf-r68-resurrect-pre', baseMs, {
            timestamp: startIso,
            metadata: { ongoing: true, endDate: null },
          }),
        );
        await aPaused;

        const bRes = await repoB.upsertEvent(
          mkR68Event('cf-r68-resurrect-pre', baseMs + 10_000, {
            timestamp: startIso,
            expiresAt: new Date(baseMs - 1_000).toISOString(),
            metadata: { ongoing: false, endDate: endIso },
          }),
        );
        expect(bRes.accepted).toBe(true);
        // Simulate TTL expiring rev 2 before A resumes.
        docs.splice(0, docs.length);
        releaseA();

        const aRes = await aPromise;
        expect(aRes.accepted).toBe(false);
        expect(await repoA.getEventById('cf-r68-resurrect-pre')).toBeNull();
        expect(closures.find((c) => c['eventId'] === 'cf-r68-resurrect-pre')?.['closed']).toBe(true);
        expect(closures.find((c) => c['eventId'] === 'cf-r68-resurrect-pre')?.['revisionSeq']).toBe(2);
        expect(outboxRows.find((r) => r['outboxKey'] === 'cf-r68-resurrect-pre#1')?.['status']).toBe('abandoned');
      }

      // 2. Post-create TOCTOU fence: B commits closed rev 2 and TTL removes it AFTER A passed pre-create check but before A finishes create.
      {
        const { docs, closures, outboxRows, eventCol, dbService } = makeR68MongoDb();
        const repoA = new GlobalEventRepository(dbService as never);
        const repoB = new GlobalEventRepository(dbService as never);
        await repoA.onModuleInit();
        await repoB.onModuleInit();

        const origCreate = eventCol.create.getMockImplementation()!;
        let injected = false;
        eventCol.create.mockImplementation(async (doc: Record<string, unknown>) => {
          if (!injected && doc['revisionSeq'] === 1) {
            injected = true;
            await repoB.upsertEvent(
              mkR68Event('cf-r68-resurrect-toctou', baseMs + 10_000, {
                timestamp: startIso,
                expiresAt: new Date(baseMs - 1_000).toISOString(),
                metadata: { ongoing: false, endDate: endIso },
              }),
            );
            // Simulate TTL deleting closed rev 2 right before A's insert lands.
            docs.splice(0, docs.length);
          }
          return origCreate(doc);
        });

        const aRes = await repoA.upsertEvent(
          mkR68Event('cf-r68-resurrect-toctou', baseMs, {
            timestamp: startIso,
            metadata: { ongoing: true, endDate: null },
          }),
        );
        expect(aRes.accepted).toBe(false);
        expect(await repoA.getEventById('cf-r68-resurrect-toctou')).toBeNull();
        expect(closures.find((c) => c['eventId'] === 'cf-r68-resurrect-toctou')?.['closed']).toBe(true);
        expect(closures.find((c) => c['eventId'] === 'cf-r68-resurrect-toctou')?.['revisionSeq']).toBe(2);
        expect(outboxRows.find((r) => r['outboxKey'] === 'cf-r68-resurrect-toctou#1')?.['status']).toBe('abandoned');
      }
    });

    it('persists advancing collector watermarks on cold-cache same-ms and warm-cache regressed-server-ms refreshes', async () => {
      const { docs, closures, dbService } = makeR68MongoDb();
      const repo1 = new GlobalEventRepository(dbService as never);
      const repoCold = new GlobalEventRepository(dbService as never);
      const repo3 = new GlobalEventRepository(dbService as never);
      await repo1.onModuleInit();
      await repoCold.onModuleInit();
      await repo3.onModuleInit();

      const agg1 = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo1 as never, undefined, [], undefined, []);
      const aggCold = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repoCold as never, undefined, [], undefined, []);
      const agg3 = new GlobalEventAggregationService({ get: jest.fn() } as unknown as ModuleRef, repo3 as never, undefined, [], undefined, []);

      const baseMs = Date.now() - 120_000;
      const serverIso = new Date(baseMs).toISOString();
      const mkColEv = (title: string, collectorMs: number, ingIso = serverIso) =>
        mkR68Event('sidecar:r68-wm:evt-1', Date.parse(ingIso), {
          title,
          timestamp: new Date(baseMs - 60_000).toISOString(),
          metadata: {
            ongoing: true,
            endDate: null,
            collectorNodeId: 'r68-wm',
            collectorIngestedAt: new Date(collectorMs).toISOString(),
          },
          provenance: {
            sourceTier: 'tier-2' as const,
            observationType: 'sensor' as const,
            observedAt: new Date(baseMs - 60_000).toISOString(),
            ingestedAt: ingIso,
            degradedMode: false,
          },
        });

      // 1. Persist A with collector time 1000.
      expect((await agg1.ingestExternalEvents([mkColEv('State A', baseMs + 1000)])).accepted).toBe(1);
      // 2. Cold replica receives identical A with collector time 3000 at the SAME server ms.
      await aggCold.ingestExternalEvents([mkColEv('State A', baseMs + 3000)]);
      expect((closures[0]?.['collectorOrderAt'] as Date).getTime()).toBe(baseMs + 3000);
      // 3. Delayed B with collector time 2000 on another replica must be rejected.
      const delayedB = await agg3.ingestExternalEvents([mkColEv('State B', baseMs + 2000, new Date(baseMs + 5000).toISOString())]);
      expect(delayedB.accepted).toBe(0);
      expect(delayedB.deduplicated).toBe(1);
      expect(docs[0]?.['title']).toBe('State A');

      // 4. Warm replica receives identical A with collector time 4000 and a REGRESSED server ms.
      await agg1.ingestExternalEvents([mkColEv('State A', baseMs + 4000, new Date(baseMs - 5000).toISOString())]);
      expect((closures[0]?.['collectorOrderAt'] as Date).getTime()).toBe(baseMs + 4000);
      const delayedC = await agg3.ingestExternalEvents([mkColEv('State C', baseMs + 3500, new Date(baseMs + 10_000).toISOString())]);
      expect(delayedC.accepted).toBe(0);
      expect(delayedC.deduplicated).toBe(1);
      expect(docs[0]?.['title']).toBe('State A');

      await agg1.onModuleDestroy();
      await aggCold.onModuleDestroy();
      await agg3.onModuleDestroy();
    });

    it('hydrates valid 5 MiB singleton events under the default 8 MiB ceiling on both find-only and aggregate paths', async () => {
      const fiveMb = 5 * 1024 * 1024;
      for (const withAggregate of [false, true]) {
        const { dbService } = makeR68MongoDb({ withAggregate });
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        await repo.upsertEvent(
          mkR68Event(`cf-r68-5mb-${withAggregate ? 'agg' : 'find'}`, Date.now(), {
            metadata: { ongoing: true, endDate: null, blob: 'x'.repeat(fiveMb) },
          }),
        );
        const res = await repo.getRecentEvents({ limit: 5 });
        expect(res.map((e) => e.id)).toEqual([`cf-r68-5mb-${withAggregate ? 'agg' : 'find'}`]);
      }
    });

    it('accounts for all materialized chunk docs before retrying so total fetchedBytes stays within maxHydratedBytes', async () => {
      const { docs, eventCol, dbService } = makeR68MongoDb();
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();
      const now = Date.now();
      await repo.upsertEvent(
        mkR68Event('c1-grow', now, { metadata: { ongoing: true, endDate: null, blob: 'a'.repeat(50_000) } }),
      );
      await repo.upsertEvent(
        mkR68Event('c2-grow', now - 1000, { metadata: { ongoing: true, endDate: null, blob: 'b'.repeat(50_000) } }),
      );

      let totalFetchedBytes = 0;
      let mutated = false;
      const origFind = eventCol.find.getMockImplementation()!;
      eventCol.find.mockImplementation(async (filter: Record<string, unknown> = {}, opts?: Record<string, unknown>) => {
        if (!mutated && (filter['eventId'] as { $in?: string[] } | undefined)?.$in) {
          mutated = true;
          const d1 = docs.find((d) => d['eventId'] === 'c1-grow')!;
          d1['metadata'] = { ongoing: true, endDate: null, blob: '1'.repeat(210_000) };
          d1['payloadBytes'] = 210_800;
          const d2 = docs.find((d) => d['eventId'] === 'c2-grow')!;
          d2['metadata'] = { ongoing: true, endDate: null, blob: '2'.repeat(115_000) };
          d2['payloadBytes'] = 115_800;
        }
        const rows = await origFind(filter, opts as never);
        if ((filter['eventId'] as { $in?: string[] } | undefined)?.$in) {
          for (const r of rows as Array<Record<string, unknown>>) {
            totalFetchedBytes += Buffer.byteLength(JSON.stringify(r), 'utf8');
          }
        }
        return rows;
      });

      const budget = 250_000;
      const res = await repo.getRecentEvents({ limit: 5, maxHydratedBytes: budget });
      expect(res.map((e) => e.id)).toEqual(['c2-grow']);
      expect(totalFetchedBytes).toBeLessThanOrEqual(budget);
    });

    it('preserves failedEventIds and permanentFailedEventIds through GlobalExceptionFilter over real HTTP', async () => {
      const nodeToken = 'r68-http-filter-token';
      const mockGlobalEvents = {
        ingestExternalEvents: jest.fn(),
      };
      const moduleRef = await Test.createTestingModule({
        controllers: [SidecarIngestController],
        providers: [
          SidecarNodeAuthGuard,
          SidecarIngestService,
          {
            provide: SIDECAR_NODES_CONFIG,
            useValue: [
              {
                nodeId: 'r68-http',
                name: 'HTTP Filter Node',
                token: nodeToken,
                collectorType: 'mesh-gateway',
                defaultPrivacyScope: 'local-only',
                allowedScopes: ['events'],
              },
            ],
          },
          { provide: GlobalEventAggregationService, useValue: mockGlobalEvents },
        ],
      }).compile();
      const app = moduleRef.createNestApplication();
      app.useGlobalFilters(new GlobalExceptionFilter());
      await app.init();
      await app.listen(0, '127.0.0.1');
      try {
        const http = await import('node:http');
        const baseUrl = new URL(await app.getUrl());
        const postJson = (body: unknown) =>
          new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
            const payload = JSON.stringify(body);
            const req = http.request(
              {
                hostname: baseUrl.hostname,
                port: baseUrl.port,
                path: '/plugins/ingest/events',
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  'content-length': Buffer.byteLength(payload),
                  authorization: `Bearer ${nodeToken}`,
                },
              },
              (res) => {
                let raw = '';
                res.setEncoding('utf8');
                res.on('data', (chunk) => {
                  raw += chunk;
                });
                res.on('end', () => {
                  resolve({
                    status: res.statusCode ?? 0,
                    json: JSON.parse(raw) as Record<string, unknown>,
                  });
                });
              },
            );
            req.on('error', reject);
            req.write(payload);
            req.end();
          });

        const ts = new Date(Date.now() - 60_000).toISOString();
        const mkEv = (id: string) => ({
          id,
          category: 'network',
          severity: 'high',
          title: `Event ${id}`,
          timestamp: ts,
          location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
        });

        mockGlobalEvents.ingestExternalEvents.mockResolvedValueOnce({
          accepted: 1,
          deduplicated: 0,
          failedEventIds: ['sidecar:r68-http:tmp-1', 'sidecar:r68-http:perm-1'],
          permanentFailedEventIds: ['sidecar:r68-http:perm-1'],
        });
        const mixedRes = await postJson({ events: [mkEv('ok-1'), mkEv('tmp-1'), mkEv('perm-1')] });
        expect(mixedRes.status).toBe(503);
        expect(mixedRes.json['failedEventIds']).toEqual(['sidecar:r68-http:tmp-1']);
        expect(mixedRes.json['permanentFailedEventIds']).toEqual(['sidecar:r68-http:perm-1']);

        mockGlobalEvents.ingestExternalEvents.mockResolvedValueOnce({
          accepted: 1,
          deduplicated: 0,
          failedEventIds: ['sidecar:r68-http:perm-2'],
          permanentFailedEventIds: ['sidecar:r68-http:perm-2'],
        });
        const permRes = await postJson({ events: [mkEv('ok-2'), mkEv('perm-2')] });
        expect(permRes.status).toBe(400);
        expect(permRes.json['permanentFailedEventIds']).toEqual(['sidecar:r68-http:perm-2']);
        expect(permRes.json['failedEventIds']).toBeUndefined();
      } finally {
        await app.close();
      }
    });

    it('matches standalone seismic word without false-positiving seismicity in legacy aggregate projection', async () => {
      const { docs, eventCol, dbService } = makeR68MongoDb({ withAggregate: true });
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();
      const now = Date.now();
      docs.push({
        _id: 'eq-legacy-1',
        eventId: 'eq-legacy-1',
        source: 'USGS',
        category: 'environmental',
        severity: 'medium',
        title: 'M 5.8 earthquake - 30km W of Santiago',
        description: 'Strong shaking',
        timestamp: new Date(now),
        location: { lat: -33.4, lng: -70.9, label: 'Santiago' },
        magnitude: 5.8,
        metadata: {},
        expiresAt: new Date(now + 3600_000),
      });
      await repo.getRecentEvents({ limit: 5 });
      const aggMock = (eventCol as unknown as { aggregate: jest.Mock }).aggregate;
      const p1Project = (aggMock.mock.calls[0]?.[0] as Array<Record<string, unknown>>)?.[3]?.['$project'] as Record<string, unknown>;
      const eqExpr = JSON.stringify((p1Project['candidateMeta'] as Record<string, unknown>)['$ifNull']);
      expect(eqExpr).toContain('earthquake|[^a-z0-9,-]seismic[^a-z0-9,-]');
      const re = new RegExp('earthquake|[^a-z0-9,-]seismic[^a-z0-9,-]', 'i');
      expect(re.test('M 5.8 earthquake - 30km W of Santiago  ')).toBe(true);
      expect(re.test('Major seismic swarm  ')).toBe(true);
      expect(re.test('Volcano and seismicity alert raised to orange  ')).toBe(false);
    });
  });

  describe('Round 69 targeted regressions', () => {
    const makeR69MongoDb = (opts?: { withAggregate?: boolean }) => {
      const docs: Array<Record<string, unknown>> = [];
      const closures: Array<Record<string, unknown>> = [];
      const outboxRows: Array<Record<string, unknown>> = [];
      const foldRows: Array<Record<string, unknown>> = [];
      const foldCursors: Array<Record<string, unknown>> = [];
      let nextId = 1;

      const readDotPath = (obj: Record<string, unknown>, path: string): unknown => {
        const parts = path.split('.');
        let cur: unknown = obj;
        for (const p of parts) {
          if (cur && typeof cur === 'object' && p in (cur as Record<string, unknown>)) {
            cur = (cur as Record<string, unknown>)[p];
          } else {
            return undefined;
          }
        }
        return cur;
      };

      const setDotPath = (target: Record<string, unknown>, path: string, value: unknown): void => {
        const parts = path.split('.');
        let cur: Record<string, unknown> = target;
        for (let i = 0; i < parts.length - 1; i += 1) {
          const p = parts[i]!;
          if (!cur[p] || typeof cur[p] !== 'object' || Array.isArray(cur[p])) {
            cur[p] = {};
          }
          cur = cur[p] as Record<string, unknown>;
        }
        cur[parts[parts.length - 1]!] = value;
      };

      const applyProjection = (
        row: Record<string, unknown>,
        projection: Record<string, 1>,
      ): Record<string, unknown> => {
        const out: Record<string, unknown> = {};
        for (const [path, include] of Object.entries(projection)) {
          if (include !== 1) continue;
          const val = path.includes('.') ? readDotPath(row, path) : row[path];
          if (val !== undefined) {
            if (path.includes('.')) setDotPath(out, path, val);
            else out[path] = val;
          }
        }
        return out;
      };

      const matchFilter = (row: Record<string, unknown>, filter: Record<string, unknown>): boolean => {
        for (const [k, cond] of Object.entries(filter)) {
          if (k === '$or' && Array.isArray(cond)) {
            if (!cond.some((sub) => matchFilter(row, sub as Record<string, unknown>))) return false;
            continue;
          }
          if (k === '$expr') continue;
          const val = k.includes('.') ? readDotPath(row, k) : row[k];
          if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
            const c = cond as Record<string, unknown>;
            if ('$in' in c && Array.isArray(c['$in'])) {
              if (!c['$in'].some((item) => (item === null ? val === null || val === undefined : val === item))) {
                return false;
              }
            }
            if ('$nin' in c && Array.isArray(c['$nin'])) {
              if (c['$nin'].some((item) => (item === null ? val === null || val === undefined : val === item))) {
                return false;
              }
            }
            if ('$ne' in c && val === c['$ne']) return false;
            if ('$gt' in c) {
              const a = val instanceof Date ? val.getTime() : val;
              const b = c['$gt'] instanceof Date ? (c['$gt'] as Date).getTime() : c['$gt'];
              if (!(typeof a === 'number' && typeof b === 'number' && a > b)) return false;
            }
            if ('$gte' in c) {
              const a = val instanceof Date ? val.getTime() : val;
              const b = c['$gte'] instanceof Date ? (c['$gte'] as Date).getTime() : c['$gte'];
              if (!(typeof a === 'number' && typeof b === 'number' && a >= b)) return false;
            }
            if ('$lt' in c) {
              const a = val instanceof Date ? val.getTime() : val;
              const b = c['$lt'] instanceof Date ? (c['$lt'] as Date).getTime() : c['$lt'];
              if (!(typeof a === 'number' && typeof b === 'number' && a < b)) return false;
            }
            if ('$lte' in c) {
              const a = val instanceof Date ? val.getTime() : val;
              const b = c['$lte'] instanceof Date ? (c['$lte'] as Date).getTime() : c['$lte'];
              if (!(typeof a === 'number' && typeof b === 'number' && a <= b)) return false;
            }
            continue;
          }
          if (cond === null) {
            if (val !== null && val !== undefined) return false;
          } else if (cond instanceof Date) {
            if (!(val instanceof Date) || val.getTime() !== cond.getTime()) return false;
          } else if (cond instanceof mongoose.Types.ObjectId && val instanceof mongoose.Types.ObjectId) {
            if (!val.equals(cond)) return false;
          } else if (val !== cond) {
            return false;
          }
        }
        return true;
      };

      const sortRows = (rows: Array<Record<string, unknown>>, sort?: Record<string, 1 | -1>) => {
        if (!sort) return rows;
        const entries = Object.entries(sort);
        return [...rows].sort((a, b) => {
          for (const [f, dir] of entries) {
            const av = a[f] instanceof Date ? (a[f] as Date).getTime() : a[f];
            const bv = b[f] instanceof Date ? (b[f] as Date).getTime() : b[f];
            if (av !== bv) {
              if (av == null) return -1 * dir;
              if (bv == null) return 1 * dir;
              return (av < bv ? -1 : 1) * dir;
            }
          }
          return 0;
        });
      };

      const makeCol = (rows: Array<Record<string, unknown>>, uniqueField?: string) => ({
        findOne: jest.fn(async (filter: Record<string, unknown>) => {
          const hit = rows.find((r) => matchFilter(r, filter));
          return hit ? { ...hit } : null;
        }),
        create: jest.fn(async (doc: Record<string, unknown>) => {
          if (uniqueField && rows.some((r) => r[uniqueField] === doc[uniqueField])) {
            throw Object.assign(new Error(`E11000 duplicate key on ${uniqueField}`), { code: 11000 });
          }
          const created = { _id: `r69-${nextId++}`, createdAt: new Date(), ...doc };
          rows.push(created);
          return { ...created };
        }),
        updateMany: jest.fn(async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
          let modified = 0;
          for (const row of rows) {
            if (!matchFilter(row, filter)) continue;
            let changed = false;
            for (const [k, v] of Object.entries(update)) {
              if (row[k] !== v) changed = true;
              row[k] = v;
            }
            if (changed) modified += 1;
          }
          return modified;
        }),
        deleteMany: jest.fn(async (filter: Record<string, unknown>) => {
          let deleted = 0;
          for (let i = rows.length - 1; i >= 0; i -= 1) {
            if (matchFilter(rows[i]!, filter)) {
              rows.splice(i, 1);
              deleted += 1;
            }
          }
          return deleted;
        }),
        deleteById: jest.fn(async (id: string) => {
          const idx = rows.findIndex((r) => r['_id'] === id);
          if (idx === -1) return null;
          return rows.splice(idx, 1)[0] ?? null;
        }),
        find: jest.fn(
          async (
            filter: Record<string, unknown> = {},
            findOpts?: {
              sort?: Record<string, 1 | -1>;
              limit?: number;
              skip?: number;
              projection?: Record<string, 1>;
            },
          ) => {
            let res = sortRows(
              rows.filter((r) => matchFilter(r, filter)),
              findOpts?.sort,
            );
            if (typeof findOpts?.skip === 'number' && findOpts.skip > 0) {
              res = res.slice(findOpts.skip);
            }
            if (typeof findOpts?.limit === 'number' && findOpts.limit > 0) {
              res = res.slice(0, findOpts.limit);
            }
            return res.map((r) =>
              findOpts?.projection ? applyProjection(r, findOpts.projection) : { ...r },
            );
          },
        ),
        ...(opts?.withAggregate
          ? {
              aggregate: jest.fn(async (pipeline: Array<Record<string, unknown>>) => {
                const match = (pipeline[0]?.['$match'] as Record<string, unknown>) ?? {};
                const exprStage = pipeline.find((s) => '$expr' in ((s['$match'] as Record<string, unknown>) ?? {}));
                let res = rows.filter((r) => matchFilter(r, match));
                if (exprStage) {
                  const lteArgs = ((exprStage['$match'] as { $expr?: { $lte?: unknown[] } })?.$expr?.$lte) ?? [];
                  const cap = typeof lteArgs[1] === 'number' ? lteArgs[1] : Number.POSITIVE_INFINITY;
                  res = res.filter((r) => {
                    const sz =
                      typeof r['payloadBytes'] === 'number'
                        ? (r['payloadBytes'] as number)
                        : Buffer.byteLength(JSON.stringify(r), 'utf8');
                    return sz <= cap;
                  });
                  const lim = pipeline.find((s) => '$limit' in s)?.['$limit'] as number | undefined;
                  if (typeof lim === 'number' && lim > 0) res = res.slice(0, lim);
                  return res.map((r) => ({ ...r }));
                }
                const sort = pipeline[1]?.['$sort'] as Record<string, 1 | -1> | undefined;
                const limit = pipeline[2]?.['$limit'] as number | undefined;
                res = sortRows(res, sort);
                if (typeof limit === 'number' && limit > 0) res = res.slice(0, limit);
                return res.map((r) => ({
                  ...r,
                  eventIdTruncated: false,
                  hasStoredPayloadBytes: typeof r['payloadBytes'] === 'number',
                  payloadBytes:
                    typeof r['payloadBytes'] === 'number'
                      ? r['payloadBytes']
                      : Buffer.byteLength(JSON.stringify(r), 'utf8'),
                }));
              }),
            }
          : {}),
        ensureIndexes: jest.fn(async () => undefined),
      });

      const eventCol = makeCol(docs, 'eventId');
      const closureCol = makeCol(closures, 'eventId');
      const outboxCol = makeCol(outboxRows, 'outboxKey');
      const foldCol = makeCol(foldRows, 'eventId');
      const foldCursorCol = makeCol(foldCursors, 'key');
      const noopCol = makeCol([]);

      const dbService = {
        registerModel: jest.fn(),
        getRepository: jest.fn((name: string) => {
          if (name === 'GlobalEvent') return eventCol;
          if (name === 'GlobalEventClosure') return closureCol;
          if (name === 'GlobalEventFoldOutbox') return outboxCol;
          if (name === 'FoldJournal') return foldCol;
          if (name === 'FoldJournalCursor') return foldCursorCol;
          return noopCol;
        }),
      };

      return { docs, closures, outboxRows, foldRows, eventCol, closureCol, outboxCol, foldCol, dbService };
    };

    const mkR69Event = (id: string, ingestedMs: number, overrides: Record<string, unknown> = {}) => ({
      id,
      source: 'Cloudflare Radar',
      category: 'network' as const,
      severity: 'high' as const,
      title: `Event ${id}`,
      description: `Desc ${id}`,
      timestamp: new Date(ingestedMs - 60_000).toISOString(),
      location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR', region: 'me' },
      magnitude: 0.8,
      metadata: { ongoing: true, endDate: null },
      expiresAt: new Date(ingestedMs + 7 * 24 * 60 * 60 * 1000).toISOString(),
      provenance: {
        sourceTier: 'tier-1' as const,
        observationType: 'sensor' as const,
        observedAt: new Date(ingestedMs - 60_000).toISOString(),
        ingestedAt: new Date(ingestedMs).toISOString(),
        degradedMode: false,
      },
      ...overrides,
    });

    it('blocks published revision replay from resurrecting a durably closed outage both pre-create and post-create', async () => {
      const baseMs = Date.now() - 120_000;
      const startIso = new Date(baseMs - 60_000).toISOString();
      const endIso = new Date(baseMs + 5_000).toISOString();

      for (const mode of ['pre-create', 'post-create-toctou'] as const) {
        const { docs, closures, outboxRows, eventCol, dbService } = makeR69MongoDb();
        const repoA = new GlobalEventRepository(dbService as never);
        const repoB = new GlobalEventRepository(dbService as never);
        await repoA.onModuleInit();
        await repoB.onModuleInit();

        const eventId = `cf-r69-pub-reuse-${mode}`;
        expect(
          (
            await repoA.upsertEvent(
              mkR69Event(eventId, baseMs, {
                timestamp: startIso,
                metadata: { ongoing: true, endDate: null },
              }),
            )
          ).accepted,
        ).toBe(true);
        // Mark rev 1 published and expire live document.
        closures[0]!['foldPublishedSeq'] = 1;
        outboxRows.splice(0, outboxRows.length);
        docs.splice(0, docs.length);

        const origCreate = eventCol.create.getMockImplementation()!;
        let paused = false;
        let releaseA!: () => void;
        let aPaused!: () => void;
        const gate = new Promise<void>((r) => {
          releaseA = r;
        });
        const ready = new Promise<void>((r) => {
          aPaused = r;
        });
        const bClose = async () => {
          await repoB.upsertEvent(
            mkR69Event(eventId, baseMs + 20_000, {
              timestamp: startIso,
              expiresAt: new Date(baseMs - 1_000).toISOString(),
              metadata: { ongoing: false, endDate: endIso },
            }),
          );
          // Expire B's closed rev 2 doc.
          docs.splice(0, docs.length);
        };
        eventCol.create.mockImplementation(async (doc: Record<string, unknown>) => {
          if (!paused && doc['revisionSeq'] === 1) {
            paused = true;
            if (mode === 'pre-create') {
              aPaused();
              await gate;
            } else {
              await bClose();
            }
          }
          return origCreate(doc);
        });

        // Replay identical rev 1 with newer ingestion timestamp (reuses published rev 1).
        const aPromise = repoA.upsertEvent(
          mkR69Event(eventId, baseMs + 10_000, {
            timestamp: startIso,
            metadata: { ongoing: true, endDate: null },
          }),
        );
        if (mode === 'pre-create') {
          await ready;
          await bClose();
          releaseA();
        }
        const aRes = await aPromise;
        expect(aRes.accepted).toBe(false);
        expect(await repoA.getEventById(eventId)).toBeNull();
        expect(closures.find((c) => c['eventId'] === eventId)?.['closed']).toBe(true);
        expect(closures.find((c) => c['eventId'] === eventId)?.['revisionSeq']).toBe(2);
      }
    });

    it('pairs collector tie-break server timestamps and allows incomplete revision recovery after regressed server clocks', async () => {
      const { docs, closures, outboxRows, eventCol, dbService } = makeR69MongoDb();
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();
      const baseMs = Date.now() - 120_000;
      const startIso = new Date(baseMs - 60_000).toISOString();
      const mkEv = (title: string, colOffset: number, srvOffset: number) =>
        mkR69Event('sidecar:r69-col:evt-1', baseMs + srvOffset, {
          title,
          timestamp: startIso,
          metadata: {
            ongoing: true,
            endDate: null,
            collectorNodeId: 'r69-col',
            collectorIngestedAt: new Date(baseMs + colOffset).toISOString(),
          },
          provenance: {
            sourceTier: 'tier-2' as const,
            observationType: 'sensor' as const,
            observedAt: startIso,
            ingestedAt: new Date(baseMs + srvOffset).toISOString(),
            degradedMode: false,
          },
        });

      // 1. Persist A (collector=1000, server=0).
      expect((await repo.upsertEvent(mkEv('State A', 1000, 0))).accepted).toBe(true);
      // 2. Submit B (collector=4000, server=-5000) and fail live update after ledger advances.
      eventCol.updateMany.mockRejectedValueOnce(new Error('live update crash'));
      await expect(repo.upsertEvent(mkEv('State B', 4000, -5000))).rejects.toThrow(/live update crash/);
      expect((closures[0]?.['collectorOrderAt'] as Date).getTime()).toBe(baseMs + 4000);
      expect((closures[0]?.['collectorOrderIngestedAt'] as Date).getTime()).toBe(baseMs - 5000);

      // 3. Retry B (collector=4000, server=-4000) -> must succeed and commit live B!
      const retryB = await repo.upsertEvent(mkEv('State B', 4000, -4000));
      expect(retryB.accepted).toBe(true);
      expect(docs[0]?.['title']).toBe('State B');
      expect(outboxRows.find((r) => r['outboxKey'] === 'sidecar:r69-col:evt-1#2')?.['status']).toBe(
        'committed',
      );

      // 4. Newer correction C with same collector time (4000) and higher regressed server time (-3000)
      // matches between shouldAcceptEventRevision and upsertEvent.
      const evC = mkEv('State C', 4000, -3000);
      const currentLive = (await repo.getEventById('sidecar:r69-col:evt-1'))!;
      expect(shouldAcceptEventRevision(currentLive, evC, true)).toBe(true);
      const resC = await repo.upsertEvent(evC);
      expect(resC.accepted).toBe(true);
      expect(docs[0]?.['title']).toBe('State C');
    });

    it('conditionally rolls back superseded live updates without overwriting concurrent winners and throws on retries-exhausted superseded_lost', async () => {
      const baseMs = Date.now() - 120_000;
      const startIso = new Date(baseMs - 60_000).toISOString();
      const endIso = new Date(baseMs + 10_000).toISOString();

      // 1. B allocates closed rev 3 and fails live write while A writes rev 2 -> A rolls live back to rev 1.
      {
        const { docs, closures, outboxRows, eventCol, dbService } = makeR69MongoDb();
        const repoA = new GlobalEventRepository(dbService as never);
        const repoB = new GlobalEventRepository(dbService as never);
        await repoA.onModuleInit();
        await repoB.onModuleInit();

        expect(
          (
            await repoA.upsertEvent(
              mkR69Event('cf-r69-rollback', baseMs, {
                title: 'Committed Rev 1',
                timestamp: startIso,
                metadata: { ongoing: true, endDate: null },
              }),
            )
          ).accepted,
        ).toBe(true);

        const origUpdateMany = eventCol.updateMany.getMockImplementation()!;
        let paused = false;
        let releaseA!: () => void;
        let aPaused!: () => void;
        const gate = new Promise<void>((r) => {
          releaseA = r;
        });
        const ready = new Promise<void>((r) => {
          aPaused = r;
        });
        eventCol.updateMany.mockImplementation(
          async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
            if (!paused && update['revisionSeq'] === 2) {
              paused = true;
              aPaused();
              await gate;
            }
            if (update['revisionSeq'] === 3) {
              throw new Error('B live write failed');
            }
            return origUpdateMany(filter, update);
          },
        );

        const aPromise = repoA.upsertEvent(
          mkR69Event('cf-r69-rollback', baseMs + 1000, {
            title: 'Obsolete Rev 2',
            timestamp: startIso,
            metadata: { ongoing: true, endDate: null },
          }),
        );
        await ready;

        await expect(
          repoB.upsertEvent(
            mkR69Event('cf-r69-rollback', baseMs + 2000, {
              title: 'Closed Rev 3',
              timestamp: startIso,
              metadata: { ongoing: false, endDate: endIso },
            }),
          ),
        ).rejects.toThrow(/B live write failed/);

        releaseA();
        const aRes = await aPromise;
        expect(aRes.accepted).toBe(false);
        expect(docs[0]?.['title']).toBe('Committed Rev 1');
        expect(docs[0]?.['revisionSeq']).toBe(1);
        expect(closures[0]?.['closed']).toBe(true);
        expect(closures[0]?.['revisionSeq']).toBe(3);
        expect(outboxRows.find((r) => r['outboxKey'] === 'cf-r69-rollback#2')?.['status']).toBe(
          'abandoned',
        );
      }

      // 2. Retries-exhausted path throws on superseded_lost instead of returning accepted: true.
      {
        const { closures, outboxRows, eventCol, closureCol, dbService } = makeR69MongoDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();

        const targetEv = mkR69Event('cf-r69-exhaust', baseMs, {
          title: 'Target Rev 1',
          timestamp: startIso,
          metadata: { ongoing: true, endDate: null },
        });
        expect((await repo.upsertEvent(targetEv)).accepted).toBe(true);
        // Simulate 6 CAS failures returning 0, then supersede the ledger BETWEEN latestLifecycle read
        // and the retries-exhausted markRevisionLiveCommitted call.
        const origFindOne = eventCol.findOne.getMockImplementation()!;
        const origClosureFindOne = closureCol.findOne.getMockImplementation()!;
        const origUpdateMany = eventCol.updateMany.getMockImplementation()!;
        let casAttempts = 0;
        let injectedAfterLatest = false;
        const retryEv = mkR69Event('cf-r69-exhaust', baseMs + 1000, {
          title: 'Retry Rev 2',
          timestamp: startIso,
          metadata: { ongoing: true, endDate: null },
        });
        eventCol.updateMany.mockImplementation(
          async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
            if (update['revisionSeq'] === 2) {
              casAttempts += 1;
              return 0;
            }
            return origUpdateMany(filter, update);
          },
        );
        eventCol.findOne.mockImplementation(async (q: Record<string, unknown>) => {
          const hit = await origFindOne(q);
          if (hit && casAttempts >= 6) {
            return {
              ...hit,
              title: 'Retry Rev 2',
              description: retryEv.description,
              revisionSeq: 2,
              provenance: retryEv.provenance,
            };
          }
          return hit;
        });
        closureCol.findOne.mockImplementation(async (q: Record<string, unknown>) => {
          const res = await origClosureFindOne(q);
          if (casAttempts >= 6 && !injectedAfterLatest) {
            injectedAfterLatest = true;
            closures[0]!['closed'] = true;
            closures[0]!['revisionSeq'] = 3;
            outboxRows.push({
              outboxKey: 'cf-r69-exhaust#2',
              eventId: 'cf-r69-exhaust',
              seq: 2,
              status: 'staging',
              fingerprint: '0'.repeat(64),
              emitTs: baseMs + 1000,
              event: {},
            });
          }
          return res;
        });
        // Even with matching live doc, ledger supersession on final markRevisionLiveCommitted must throw.
        await expect(repo.upsertEvent(retryEv)).rejects.toThrow(/Exhausted CAS retries|retry required/i);
      }
    });

    it('accounts for JSON backslash expansion in payloadBytes and skips oversized events without emptying the feed', async () => {
      for (const withAggregate of [false, true]) {
        const { dbService } = makeR69MongoDb({ withAggregate });
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const now = Date.now();
        await repo.upsertEvent(
          mkR69Event(`small-${withAggregate ? 'agg' : 'find'}`, now - 2000, {
            title: 'Small eligible event',
            metadata: { ongoing: true, endDate: null },
          }),
        );
        await repo.upsertEvent(
          mkR69Event(`slash-${withAggregate ? 'agg' : 'find'}`, now, {
            title: 'Backslash bomb',
            metadata: { ongoing: true, endDate: null, blob: '\\'.repeat(5 * 1024 * 1024) },
          }),
        );
        const res = await repo.getRecentEvents({ limit: 10 });
        expect(res.map((e) => e.id)).toEqual([`small-${withAggregate ? 'agg' : 'find'}`]);
      }
    });

    it('rejects duplicate Fold ID collisions with mismatched drain identity in FoldJournalRepository', async () => {
      const { dbService } = makeR69MongoDb();
      const foldRepo = new FoldJournalRepository(dbService as never);
      await foldRepo.onModuleInit();

      const makeFold = (id: string, title: string) => ({
        specVersion: '0.7' as const,
        id,
        kind: 'x.veritas.global-event',
        title,
        at: { t: Date.now(), worldDate: '2026-12-29T12:00' },
        author: { kind: 'ingest' as const, id: 'urn:veritas:connector:test' },
        capture: { scope: { workspace: 'veritas', space: 'global-events' } },
        changes: [],
      });

      const id1 = `urn:veritas:event-rev:${encodeURIComponent('sidecar:n:evt')}:rev:2:123456789abc`;
      const id2 = 'urn:veritas:event:sidecar:n:evt:rev:2:123456789abc';
      const r1 = await foldRepo.appendChecked([makeFold(id1, 'Rev 2 base')], {
        drainEventId: 'sidecar:n:evt',
        drainSeq: 2,
      });
      const r2 = await foldRepo.appendChecked([makeFold(id2, 'Rev 1 distinct')], {
        drainEventId: 'sidecar:n:evt:rev:2:123456789abc',
        drainSeq: 1,
      });
      expect(r1).toEqual({ written: 1, duplicate: 0, failed: 0 });
      expect(r2).toEqual({ written: 1, duplicate: 0, failed: 0 });

      // Forced identical Fold ID with mismatched drain identity must fail instead of reporting duplicate.
      const mismatch = await foldRepo.appendChecked([makeFold(id1, 'Collision')], {
        drainEventId: 'sidecar:n:other',
        drainSeq: 1,
      });
      expect(mismatch).toEqual({ written: 0, duplicate: 0, failed: 1 });
    });
  });

  describe('Round 70 unified commit claim, refresh fencing, legacy rollback/sizing/tie-breaks, and session conflict propagation', () => {
    const makeR70MongoDb = (opts?: { withAggregate?: boolean }) => {
      const docs: Array<Record<string, unknown>> = [];
      const closures: Array<Record<string, unknown>> = [];
      const outboxRows: Array<Record<string, unknown>> = [];
      const foldRows: Array<Record<string, unknown>> = [];
      const foldCursors: Array<Record<string, unknown>> = [];
      let nextId = 1;

      const unwrapDoc = (val: unknown): Record<string, unknown> => {
        if (val && typeof val === 'object' && '_doc' in (val as Record<string, unknown>)) {
          return ((val as { _doc?: Record<string, unknown> })._doc ?? val) as Record<string, unknown>;
        }
        return val as Record<string, unknown>;
      };

      const readDotPath = (obj: Record<string, unknown>, path: string): unknown => {
        const parts = path.split('.');
        let cur: unknown = unwrapDoc(obj);
        for (const p of parts) {
          if (cur && typeof cur === 'object') {
            cur = unwrapDoc(cur)[p];
          } else {
            return undefined;
          }
        }
        return cur;
      };

      const setDotPath = (target: Record<string, unknown>, path: string, value: unknown): void => {
        const parts = path.split('.');
        let cur: Record<string, unknown> = target;
        for (let i = 0; i < parts.length - 1; i += 1) {
          const p = parts[i]!;
          if (!cur[p] || typeof cur[p] !== 'object' || Array.isArray(cur[p])) {
            cur[p] = {};
          }
          cur = cur[p] as Record<string, unknown>;
        }
        cur[parts[parts.length - 1]!] = value;
      };

      const deleteDotPath = (target: Record<string, unknown>, path: string): void => {
        const parts = path.split('.');
        let cur: Record<string, unknown> = target;
        for (let i = 0; i < parts.length - 1; i += 1) {
          const p = parts[i]!;
          const next = cur[p];
          if (!next || typeof next !== 'object' || Array.isArray(next)) return;
          cur = next as Record<string, unknown>;
        }
        delete cur[parts[parts.length - 1]!];
      };

      const applyProjection = (
        row: Record<string, unknown>,
        projection: Record<string, 1>,
      ): Record<string, unknown> => {
        const plain = unwrapDoc(row);
        const out: Record<string, unknown> = {};
        for (const [path, include] of Object.entries(projection)) {
          if (include !== 1) continue;
          const val = path.includes('.') ? readDotPath(plain, path) : plain[path];
          if (val !== undefined) {
            if (path.includes('.')) setDotPath(out, path, val);
            else out[path] = val;
          }
        }
        return out;
      };

      const matchFilter = (rawRow: Record<string, unknown>, filter: Record<string, unknown>): boolean => {
        const row = unwrapDoc(rawRow);
        for (const [k, cond] of Object.entries(filter)) {
          if (k === '$or' && Array.isArray(cond)) {
            if (!cond.some((sub) => matchFilter(row, sub as Record<string, unknown>))) return false;
            continue;
          }
          if (k === '$expr') continue;
          const val = k.includes('.') ? readDotPath(row, k) : row[k];
          if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
            const c = cond as Record<string, unknown>;
            if ('$in' in c && Array.isArray(c['$in'])) {
              if (!c['$in'].some((item) => (item === null ? val === null || val === undefined : val === item))) {
                return false;
              }
            }
            if ('$nin' in c && Array.isArray(c['$nin'])) {
              if (c['$nin'].some((item) => (item === null ? val === null || val === undefined : val === item))) {
                return false;
              }
            }
            if ('$ne' in c && val === c['$ne']) return false;
            if ('$gt' in c) {
              const a = val instanceof Date ? val.getTime() : val;
              const b = c['$gt'] instanceof Date ? (c['$gt'] as Date).getTime() : c['$gt'];
              if (!(typeof a === 'number' && typeof b === 'number' && a > b)) return false;
            }
            if ('$gte' in c) {
              const a = val instanceof Date ? val.getTime() : val;
              const b = c['$gte'] instanceof Date ? (c['$gte'] as Date).getTime() : c['$gte'];
              if (!(typeof a === 'number' && typeof b === 'number' && a >= b)) return false;
            }
            if ('$lt' in c) {
              const a = val instanceof Date ? val.getTime() : val;
              const b = c['$lt'] instanceof Date ? (c['$lt'] as Date).getTime() : c['$lt'];
              if (!(typeof a === 'number' && typeof b === 'number' && a < b)) return false;
            }
            if ('$lte' in c) {
              const a = val instanceof Date ? val.getTime() : val;
              const b = c['$lte'] instanceof Date ? (c['$lte'] as Date).getTime() : c['$lte'];
              if (!(typeof a === 'number' && typeof b === 'number' && a <= b)) return false;
            }
            continue;
          }
          if (cond === null) {
            if (val !== null && val !== undefined) return false;
          } else if (cond instanceof Date) {
            if (!(val instanceof Date) || val.getTime() !== cond.getTime()) return false;
          } else if (cond instanceof mongoose.Types.ObjectId && val instanceof mongoose.Types.ObjectId) {
            if (!val.equals(cond)) return false;
          } else if (val !== cond) {
            return false;
          }
        }
        return true;
      };

      const applyUpdate = (row: Record<string, unknown>, update: Record<string, unknown>): boolean => {
        let changed = false;
        const hasOp =
          '$set' in update || '$unset' in update || '$inc' in update;
        if (hasOp) {
          if (update['$set'] && typeof update['$set'] === 'object') {
            for (const [k, v] of Object.entries(update['$set'] as Record<string, unknown>)) {
              if (k.includes('.')) {
                if (readDotPath(row, k) !== v) changed = true;
                setDotPath(row, k, v);
              } else {
                if (row[k] !== v) changed = true;
                row[k] = v;
              }
            }
          }
          if (update['$unset'] && typeof update['$unset'] === 'object') {
            for (const k of Object.keys(update['$unset'] as Record<string, unknown>)) {
              if (k.includes('.')) {
                if (readDotPath(row, k) !== undefined) changed = true;
                deleteDotPath(row, k);
              } else if (k in row) {
                changed = true;
                delete row[k];
              }
            }
          }
          if (update['$inc'] && typeof update['$inc'] === 'object') {
            for (const [k, delta] of Object.entries(update['$inc'] as Record<string, number>)) {
              const prev = typeof row[k] === 'number' ? (row[k] as number) : 0;
              row[k] = prev + delta;
              changed = true;
            }
          }
          return changed;
        }
        for (const [k, v] of Object.entries(update)) {
          if (v === undefined) continue;
          if (row[k] !== v) changed = true;
          row[k] = v;
        }
        return changed;
      };

      const sortRows = (rows: Array<Record<string, unknown>>, sort?: Record<string, 1 | -1>) => {
        if (!sort) return rows;
        const entries = Object.entries(sort);
        return [...rows].sort((a, b) => {
          for (const [f, dir] of entries) {
            const av = a[f] instanceof Date ? (a[f] as Date).getTime() : a[f];
            const bv = b[f] instanceof Date ? (b[f] as Date).getTime() : b[f];
            if (av !== bv) {
              if (av == null) return -1 * dir;
              if (bv == null) return 1 * dir;
              return (av < bv ? -1 : 1) * dir;
            }
          }
          return 0;
        });
      };

      const makeCol = (rows: Array<Record<string, unknown>>, uniqueField?: string) => ({
        findOne: jest.fn(async (filter: Record<string, unknown>) => {
          const hit = rows.find((r) => matchFilter(r, filter));
          return hit ? (('_doc' in hit ? hit : { ...hit })) : null;
        }),
        create: jest.fn(async (doc: Record<string, unknown>) => {
          if (uniqueField && rows.some((r) => unwrapDoc(r)[uniqueField] === doc[uniqueField])) {
            throw Object.assign(new Error(`E11000 duplicate key on ${uniqueField}`), { code: 11000 });
          }
          const created = { _id: `r70-${nextId++}`, createdAt: new Date(), ...doc };
          rows.push(created);
          return { ...created };
        }),
        updateMany: jest.fn(async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
          let modified = 0;
          for (const row of rows) {
            if (!matchFilter(row, filter)) continue;
            const target = unwrapDoc(row);
            if (applyUpdate(target, update)) modified += 1;
          }
          return modified;
        }),
        updateById: jest.fn(async (id: string, update: Record<string, unknown>) => {
          const row = rows.find((r) => String(unwrapDoc(r)['_id'] ?? '') === String(id));
          if (!row) return null;
          applyUpdate(unwrapDoc(row), update);
          return row;
        }),
        deleteMany: jest.fn(async (filter: Record<string, unknown>) => {
          let deleted = 0;
          for (let i = rows.length - 1; i >= 0; i -= 1) {
            if (matchFilter(rows[i]!, filter)) {
              rows.splice(i, 1);
              deleted += 1;
            }
          }
          return deleted;
        }),
        deleteById: jest.fn(async (id: string) => {
          const idx = rows.findIndex((r) => String(unwrapDoc(r)['_id'] ?? '') === String(id));
          if (idx === -1) return null;
          return rows.splice(idx, 1)[0] ?? null;
        }),
        find: jest.fn(
          async (
            filter: Record<string, unknown> = {},
            findOpts?: {
              sort?: Record<string, 1 | -1>;
              limit?: number;
              skip?: number;
              projection?: Record<string, 1>;
            },
          ) => {
            let res = sortRows(
              rows.filter((r) => matchFilter(r, filter)),
              findOpts?.sort,
            );
            if (typeof findOpts?.skip === 'number' && findOpts.skip > 0) {
              res = res.slice(findOpts.skip);
            }
            if (typeof findOpts?.limit === 'number' && findOpts.limit > 0) {
              res = res.slice(0, findOpts.limit);
            }
            return res.map((r) =>
              findOpts?.projection ? applyProjection(r, findOpts.projection) : { ...unwrapDoc(r) },
            );
          },
        ),
        ...(opts?.withAggregate
          ? {
              aggregate: jest.fn(async (pipeline: Array<Record<string, unknown>>) => {
                const match = (pipeline[0]?.['$match'] as Record<string, unknown>) ?? {};
                const exprStage = pipeline.find((s) => '$expr' in ((s['$match'] as Record<string, unknown>) ?? {}));
                const versionedSize = (r: Record<string, unknown>): number => {
                  const p = unwrapDoc(r);
                  const hasV2 =
                    typeof p['payloadBytes'] === 'number' &&
                    typeof p['payloadBytesVersion'] === 'number' &&
                    (p['payloadBytesVersion'] as number) >= 2;
                  return hasV2
                    ? (p['payloadBytes'] as number)
                    : mongoose.mongo.BSON.calculateObjectSize(p);
                };
                let res = rows.filter((r) => matchFilter(r, match));
                if (exprStage) {
                  const lteArgs = ((exprStage['$match'] as { $expr?: { $lte?: unknown[] } })?.$expr?.$lte) ?? [];
                  const cap = typeof lteArgs[1] === 'number' ? lteArgs[1] : Number.POSITIVE_INFINITY;
                  res = res.filter((r) => versionedSize(r) <= cap);
                  const lim = pipeline.find((s) => '$limit' in s)?.['$limit'] as number | undefined;
                  if (typeof lim === 'number' && lim > 0) res = res.slice(0, lim);
                  return res.map((r) => ({ ...unwrapDoc(r) }));
                }
                const sort = pipeline[1]?.['$sort'] as Record<string, 1 | -1> | undefined;
                const limit = pipeline[2]?.['$limit'] as number | undefined;
                res = sortRows(res, sort);
                if (typeof limit === 'number' && limit > 0) res = res.slice(0, limit);
                return res.map((r) => {
                  const p = unwrapDoc(r);
                  const hasV2 =
                    typeof p['payloadBytes'] === 'number' &&
                    typeof p['payloadBytesVersion'] === 'number' &&
                    (p['payloadBytesVersion'] as number) >= 2;
                  return {
                    ...p,
                    eventIdTruncated: false,
                    hasStoredPayloadBytes: hasV2,
                    payloadBytes: versionedSize(r),
                  };
                });
              }),
            }
          : {}),
        ensureIndexes: jest.fn(async () => undefined),
      });

      const eventCol = makeCol(docs, 'eventId');
      const closureCol = makeCol(closures, 'eventId');
      const outboxCol = makeCol(outboxRows, 'outboxKey');
      const foldCol = makeCol(foldRows, 'eventId');
      const foldCursorCol = makeCol(foldCursors, 'key');
      const noopCol = makeCol([]);

      const dbService = {
        registerModel: jest.fn(),
        getRepository: jest.fn((name: string) => {
          if (name === 'GlobalEvent') return eventCol;
          if (name === 'GlobalEventClosure') return closureCol;
          if (name === 'GlobalEventFoldOutbox') return outboxCol;
          if (name === 'FoldJournal') return foldCol;
          if (name === 'FoldJournalCursor') return foldCursorCol;
          return noopCol;
        }),
      };

      return { docs, closures, outboxRows, foldRows, eventCol, closureCol, outboxCol, foldCol, dbService };
    };

    const mkR70Event = (id: string, ingestedMs: number, overrides: Record<string, unknown> = {}) => ({
      id,
      source: 'Cloudflare Radar',
      category: 'network' as const,
      severity: 'high' as const,
      title: `Event ${id}`,
      description: `Desc ${id}`,
      timestamp: new Date(ingestedMs - 60_000).toISOString(),
      location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR', region: 'me' },
      magnitude: 0.8,
      metadata: { ongoing: true, endDate: null },
      expiresAt: new Date(ingestedMs + 7 * 24 * 60 * 60 * 1000).toISOString(),
      provenance: {
        sourceTier: 'tier-1' as const,
        observationType: 'sensor' as const,
        observedAt: new Date(ingestedMs - 60_000).toISOString(),
        ingestedAt: new Date(ingestedMs).toISOString(),
        degradedMode: false,
      },
      ...overrides,
    });

    it('abandons uncommitted superseded revisions in reconcileStagingOutboxRow and reconcileOutboxGap', async () => {
      const baseMs = Date.now() - 120_000;
      const startIso = new Date(baseMs - 60_000).toISOString();
      const endIso = new Date(baseMs + 20_000).toISOString();
      const { docs, closures, outboxRows, eventCol, outboxCol, dbService } = makeR70MongoDb();
      const repoA = new GlobalEventRepository(dbService as never);
      const repoB = new GlobalEventRepository(dbService as never);
      await repoA.onModuleInit();
      await repoB.onModuleInit();

      expect(
        (
          await repoA.upsertEvent(
            mkR70Event('cf-r70-reconcile', baseMs, {
              title: 'Rev 1',
              timestamp: startIso,
              metadata: { ongoing: true, endDate: null },
            }),
          )
        ).accepted,
      ).toBe(true);

      const origUpdateMany = eventCol.updateMany.getMockImplementation()!;
      const origOutboxFindOne = outboxCol.findOne.getMockImplementation()!;
      let paused = false;
      let aLandedAfterB = false;
      let recoveryRan = false;
      let releaseA!: () => void;
      let aReady!: () => void;
      const gate = new Promise<void>((r) => {
        releaseA = r;
      });
      const ready = new Promise<void>((r) => {
        aReady = r;
      });
      eventCol.updateMany.mockImplementation(
        async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
          if (!paused && update['revisionSeq'] === 2) {
            // Pause A BEFORE its live rev 2 write lands so B reads live rev 1 and allocates closed rev 3.
            paused = true;
            aReady();
            await gate;
            const res = await origUpdateMany(filter, update);
            aLandedAfterB = true;
            return res;
          }
          if (update['revisionSeq'] === 3) {
            throw new Error('B closed rev 3 live write failed');
          }
          return origUpdateMany(filter, update);
        },
      );
      outboxCol.findOne.mockImplementation(async (q: Record<string, unknown>) => {
        if (aLandedAfterB && !recoveryRan && q['outboxKey'] === 'cf-r70-reconcile#2') {
          recoveryRan = true;
          // Recovery runs while live holds uncommitted rev 2 and ledger is closed rev 3.
          const stagedRev2 = outboxRows.find((r) => r['outboxKey'] === 'cf-r70-reconcile#2')!;
          expect(stagedRev2['status']).toBe('staging');
          const recRes = await repoB.reconcileStagingOutboxRow('cf-r70-reconcile', stagedRev2 as never);
          expect(recRes).toBe('abandoned');
          expect(stagedRev2['status']).toBe('abandoned');

          // Missing gap at seq 2 must also be abandoned rather than repaired as committed.
          outboxRows.splice(
            outboxRows.findIndex((r) => r['outboxKey'] === 'cf-r70-reconcile#2'),
            1,
          );
          const gapRes = await repoB.reconcileOutboxGap('cf-r70-reconcile', 2);
          expect(gapRes).toBe('repaired_abandoned');
          expect(outboxRows.find((r) => r['outboxKey'] === 'cf-r70-reconcile#2')?.['status']).toBe(
            'abandoned',
          );
        }
        return origOutboxFindOne(q);
      });

      const aPromise = repoA.upsertEvent(
        mkR70Event('cf-r70-reconcile', baseMs + 1000, {
          title: 'Superseded Rev 2',
          timestamp: startIso,
          metadata: { ongoing: true, endDate: null },
        }),
      );
      await ready;

      await expect(
        repoB.upsertEvent(
          mkR70Event('cf-r70-reconcile', baseMs + 5000, {
            title: 'Closed Rev 3',
            timestamp: startIso,
            metadata: { ongoing: false, endDate: endIso },
          }),
        ),
      ).rejects.toThrow(/B closed rev 3 live write failed/);

      releaseA();
      const aRes = await aPromise;
      expect(recoveryRan).toBe(true);
      expect(aRes.accepted).toBe(false);
      expect(docs[0]?.['title']).toBe('Rev 1');
      expect(docs[0]?.['revisionSeq']).toBe(1);
      expect(closures[0]?.['closed']).toBe(true);
      expect(closures[0]?.['revisionSeq']).toBe(3);
    });

    it('fences published-revision refreshes pre-write and post-write and protects concurrent winners during rollback', async () => {
      const baseMs = Date.now() - 120_000;
      const startIso = new Date(baseMs - 60_000).toISOString();
      const endIso = new Date(baseMs + 30_000).toISOString();

      // 1. Post-write ownership fence rolls back renewed ongoingUntil when B allocates closed rev 2 and fails live write.
      {
        const { docs, closures, outboxRows, eventCol, closureCol, dbService } = makeR70MongoDb();
        const repoA = new GlobalEventRepository(dbService as never);
        const repoB = new GlobalEventRepository(dbService as never);
        await repoA.onModuleInit();
        await repoB.onModuleInit();

        expect(
          (
            await repoA.upsertEvent(
              mkR70Event('cf-r70-refresh', baseMs, {
                title: 'Ongoing Rev 1',
                timestamp: startIso,
                metadata: { ongoing: true, endDate: null },
              }),
            )
          ).accepted,
        ).toBe(true);
        closures[0]!['foldPublishedSeq'] = 1;
        outboxRows.splice(0, outboxRows.length);
        const initialOngoingUntilMs = (docs[0]!['ongoingUntil'] as Date).getTime();

        const origUpdateMany = eventCol.updateMany.getMockImplementation()!;
        const origClosureFindOne = closureCol.findOne.getMockImplementation()!;
        let bTriggered = false;
        let aWroteRefresh = false;
        eventCol.updateMany.mockImplementation(
          async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
            if (update['revisionSeq'] === 2) {
              throw new Error('B rev 2 live write failed');
            }
            const res = await origUpdateMany(filter, update);
            if (!aWroteRefresh && update['revisionSeq'] === 1) {
              aWroteRefresh = true;
            }
            return res;
          },
        );
        closureCol.findOne.mockImplementation(async (q: Record<string, unknown>) => {
          if (aWroteRefresh && !bTriggered) {
            bTriggered = true;
            await expect(
              repoB.upsertEvent(
                mkR70Event('cf-r70-refresh', baseMs + 5000, {
                  title: 'Closed Rev 2',
                  timestamp: startIso,
                  metadata: { ongoing: false, endDate: endIso },
                }),
              ),
            ).rejects.toThrow(/B rev 2 live write failed/);
          }
          return origClosureFindOne(q);
        });

        const refreshRes = await repoA.upsertEvent(
          mkR70Event('cf-r70-refresh', baseMs + 3600_000, {
            title: 'Ongoing Rev 1',
            timestamp: startIso,
            metadata: { ongoing: true, endDate: null },
          }),
        );
        expect(refreshRes.accepted).toBe(false);
        expect((docs[0]!['ongoingUntil'] as Date).getTime()).toBe(initialOngoingUntilMs);
        expect(closures[0]!['closed']).toBe(true);
        expect(closures[0]!['revisionSeq']).toBe(2);
      }

      // 2. Rollback concurrency-token fence does not clobber a concurrent winner at the same revisionSeq.
      {
        const { docs, closures, outboxRows, eventCol, closureCol, dbService } = makeR70MongoDb();
        const repoA = new GlobalEventRepository(dbService as never);
        await repoA.onModuleInit();

        expect(
          (
            await repoA.upsertEvent(
              mkR70Event('cf-r70-same-seq-win', baseMs, {
                title: 'Ongoing Rev 1',
                timestamp: startIso,
                metadata: { ongoing: true, endDate: null },
              }),
            )
          ).accepted,
        ).toBe(true);
        closures[0]!['foldPublishedSeq'] = 1;
        outboxRows.splice(0, outboxRows.length);
        const origUpdateMany = eventCol.updateMany.getMockImplementation()!;
        const origClosureFindOne = closureCol.findOne.getMockImplementation()!;
        let winnerWritten = false;
        let aWrote = false;
        eventCol.updateMany.mockImplementation(
          async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
            const res = await origUpdateMany(filter, update);
            if (!aWrote && update['revisionSeq'] === 1) aWrote = true;
            return res;
          },
        );
        closureCol.findOne.mockImplementation(async (q: Record<string, unknown>) => {
          if (aWrote && !winnerWritten) {
            winnerWritten = true;
            // Concurrent winner commits newer refresh at same revisionSeq=1 AND ledger advances to closed rev 2.
            docs[0]!['title'] = 'Winner Refresh';
            docs[0]!['ongoingUntil'] = new Date(baseMs + 7200_000);
            docs[0]!['provenance'] = {
              ...(docs[0]!['provenance'] as Record<string, unknown>),
              ingestedAt: new Date(baseMs + 7200_000).toISOString(),
            };
            closures[0]!['closed'] = true;
            closures[0]!['revisionSeq'] = 2;
          }
          return origClosureFindOne(q);
        });

        const res = await repoA.upsertEvent(
          mkR70Event('cf-r70-same-seq-win', baseMs + 1800_000, {
            title: 'Ongoing Rev 1',
            timestamp: startIso,
            metadata: { ongoing: true, endDate: null },
          }),
        );
        expect(res.accepted).toBe(false);
        expect(docs[0]!['title']).toBe('Winner Refresh');
        expect((docs[0]!['ongoingUntil'] as Date).getTime()).toBe(baseMs + 7200_000);
      }
    });

    it('unsets absent legacy fields when rolling back a Mongoose-hydrated pre-PR GlobalEvent document', async () => {
      const baseMs = Date.now() - 120_000;
      const startIso = new Date(baseMs - 60_000).toISOString();
      const endIso = new Date(baseMs + 10_000).toISOString();
      const { docs, closures, eventCol, closureCol, dbService } = makeR70MongoDb();
      const repoA = new GlobalEventRepository(dbService as never);
      await repoA.onModuleInit();

      const EventModel =
        (mongoose.models['GlobalEventR70Legacy'] as mongoose.Model<Record<string, unknown>>) ??
        mongoose.model('GlobalEventR70Legacy', GlobalEventModel as unknown as mongoose.Schema);
      const legacyHydrated = new EventModel({
        eventId: 'cf-r70-legacy-rollback',
        source: 'Cloudflare Radar',
        category: 'network',
        severity: 'high',
        title: 'Legacy Original',
        description: 'Original desc',
        timestamp: new Date(startIso),
        ongoing: true,
        ongoingUntil: new Date(baseMs + 60_000),
        endTimestamp: null,
        location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR', region: 'me' },
        magnitude: 0.7,
        metadata: { ongoing: true, endDate: null },
        expiresAt: new Date(baseMs + 7 * 24 * 60 * 60 * 1000),
      });
      // Strip optional fields absent on pre-PR docs.
      const legacyRaw = (legacyHydrated as unknown as { _doc: Record<string, unknown> })._doc;
      delete legacyRaw['revisionSeq'];
      delete legacyRaw['payloadBytes'];
      delete legacyRaw['payloadBytesVersion'];
      delete legacyRaw['candidateMeta'];
      delete legacyRaw['provenance'];
      docs.push(legacyHydrated as unknown as Record<string, unknown>);

      const origEventFindOne = eventCol.findOne.getMockImplementation()!;
      eventCol.findOne.mockImplementation(async (q: Record<string, unknown>) => {
        const hit = await origEventFindOne(q);
        if (hit && '_doc' in hit) {
          const snap = (hit as unknown as { _doc: Record<string, unknown> })._doc;
          return EventModel.hydrate({
            ...snap,
            location: { ...(snap['location'] as Record<string, unknown>) },
            metadata: { ...(snap['metadata'] as Record<string, unknown>) },
          });
        }
        return hit;
      });
      const origUpdateMany = eventCol.updateMany.getMockImplementation()!;
      const origClosureFindOne = closureCol.findOne.getMockImplementation()!;
      let injected = false;
      let aUpdated = false;
      eventCol.updateMany.mockImplementation(
        async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
          const res = await origUpdateMany(filter, update);
          if (!aUpdated && update['revisionSeq'] === 2) aUpdated = true;
          return res;
        },
      );
      closureCol.findOne.mockImplementation(async (q: Record<string, unknown>) => {
        if (aUpdated && !injected) {
          injected = true;
          // Force losing rollback by marking rev 2 abandoned on ledger.
          closures[0]!['lastAbandonedSeq'] = 2;
          closures[0]!['closed'] = true;
          closures[0]!['revisionSeq'] = 3;
          closures[0]!['endTimestamp'] = new Date(endIso);
        }
        return origClosureFindOne(q);
      });

      const res = await repoA.upsertEvent(
        mkR70Event('cf-r70-legacy-rollback', baseMs + 2000, {
          title: 'Losing Rev 2',
          timestamp: startIso,
          metadata: { ongoing: true, endDate: null },
        }),
      );
      expect(res.accepted).toBe(false);
      expect(legacyRaw['title']).toBe('Legacy Original');
      expect('revisionSeq' in legacyRaw).toBe(false);
      expect('payloadBytes' in legacyRaw).toBe(false);
      expect('payloadBytesVersion' in legacyRaw).toBe(false);
      expect('candidateMeta' in legacyRaw).toBe(false);
      expect('provenance' in legacyRaw).toBe(false);
    });

    it('preserves collector tie-break timestamps for legacy Mongoose-hydrated, null-repaired, and freshly repaired ledgers', async () => {
      const baseMs = Date.now() - 120_000;
      const startIso = new Date(baseMs - 60_000).toISOString();
      const mkColEv = (id: string, colOffset: number, srvOffset: number, title: string) =>
        mkR70Event(id, baseMs + srvOffset, {
          title,
          timestamp: startIso,
          metadata: {
            ongoing: true,
            endDate: null,
            collectorNodeId: 'r70-col',
            collectorIngestedAt: new Date(baseMs + colOffset).toISOString(),
          },
          provenance: {
            sourceTier: 'tier-2' as const,
            observationType: 'sensor' as const,
            observedAt: startIso,
            ingestedAt: new Date(baseMs + srvOffset).toISOString(),
            degradedMode: false,
          },
        });

      // 1. Real Mongoose-hydrated legacy closure doc (schema must NOT default paired fields to null).
      const ClosureModel =
        (mongoose.models['GlobalEventClosureR70Legacy'] as mongoose.Model<Record<string, unknown>>) ??
        mongoose.model(
          'GlobalEventClosureR70Legacy',
          GlobalEventClosureModel as unknown as mongoose.Schema,
        );
      const hydratedLegacy = new ClosureModel({
        eventId: 'sidecar:r70-col:legacy-hyd',
        closed: false,
        ingestedAt: new Date(baseMs + 5000),
        collectorNodeId: 'r70-col',
        collectorOrderAt: new Date(baseMs + 1000),
        revisionSeq: 1,
        liveCommittedSeq: 1,
        contentFingerprint: 'a'.repeat(64),
        source: 'Cloudflare Radar',
      });
      const legacyClosureRaw = (hydratedLegacy as unknown as { _doc: Record<string, unknown> })._doc;
      expect(legacyClosureRaw['collectorOrderIngestedAt']).toBeUndefined();
      expect(legacyClosureRaw['closedCollectorOrderIngestedAt']).toBeUndefined();
      {
        const { closures, dbService } = makeR70MongoDb();
        closures.push(hydratedLegacy as unknown as Record<string, unknown>);
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const stale = await repo.upsertEvent(mkColEv('sidecar:r70-col:legacy-hyd', 1000, 1000, 'Stale Replay'));
        expect(stale.accepted).toBe(false);
      }

      // 2. Previously repaired doc with explicit nulls still falls back cleanly via ??.
      {
        const { closures, dbService } = makeR70MongoDb();
        closures.push({
          _id: 'r70-null-ledger',
          eventId: 'sidecar:r70-col:null-pair',
          closed: false,
          ingestedAt: new Date(baseMs + 5000),
          collectorNodeId: 'r70-col',
          collectorOrderAt: new Date(baseMs + 1000),
          collectorOrderIngestedAt: null,
          closedCollectorOrderIngestedAt: null,
          revisionSeq: 1,
          liveCommittedSeq: 1,
          contentFingerprint: 'b'.repeat(64),
          source: 'Cloudflare Radar',
        });
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const stale = await repo.upsertEvent(mkColEv('sidecar:r70-col:null-pair', 1000, 1000, 'Stale Replay'));
        expect(stale.accepted).toBe(false);
      }

      // 3. repairMissingLedgerForEvent initializes both paired fields explicitly.
      {
        const { docs, closures, dbService } = makeR70MongoDb();
        const repo = new GlobalEventRepository(dbService as never);
        await repo.onModuleInit();
        const liveEv = mkColEv('sidecar:r70-col:repaired', 1000, 5000, 'Live Event');
        await repo.upsertEvent(liveEv);
        closures.splice(0, closures.length);
        await repo.repairOrDeferMissingLedgerOutbox('sidecar:r70-col:repaired');
        expect((closures[0]!['collectorOrderIngestedAt'] as Date).getTime()).toBe(baseMs + 5000);
        // Expire live doc and confirm stale equal-collector replay is rejected.
        docs.splice(0, docs.length);
        const stale = await repo.upsertEvent(mkColEv('sidecar:r70-col:repaired', 1000, 1000, 'Stale Replay'));
        expect(stale.accepted).toBe(false);
      }
    });

    it('uses versioned payloadBytes and avoids emptying getRecentEvents on legacy JSON-expanding docs', async () => {
      for (const withAggregate of [false, true]) {
        for (const mode of ['no-size', 'unversioned-bson-size'] as const) {
          const { docs, dbService } = makeR70MongoDb({ withAggregate });
          const repo = new GlobalEventRepository(dbService as never);
          await repo.onModuleInit();
          const now = Date.now();
          await repo.upsertEvent(
            mkR70Event('small-valid', now - 3000, {
              title: 'Small valid event',
              metadata: { ongoing: true, endDate: null },
            }),
          );
          const slashDoc: Record<string, unknown> = {
            _id: `legacy-slash-${withAggregate}-${mode}`,
            eventId: `legacy-slash-${withAggregate}-${mode}`,
            source: 'USGS',
            category: 'environmental',
            severity: 'medium',
            title: 'Legacy backslash doc',
            description: 'desc',
            timestamp: new Date(now),
            location: { lat: 10, lng: 10, label: 'Site' },
            magnitude: 2,
            metadata: { blob: '\\'.repeat(5 * 1024 * 1024) },
            candidateMeta: { hasExactCoordinates: false },
            expiresAt: new Date(now + 3600_000),
          };
          const ctrlDoc: Record<string, unknown> = {
            _id: `legacy-ctrl-${withAggregate}-${mode}`,
            eventId: `legacy-ctrl-${withAggregate}-${mode}`,
            source: 'USGS',
            category: 'environmental',
            severity: 'medium',
            title: 'Legacy control char doc',
            description: 'desc',
            timestamp: new Date(now - 1000),
            location: { lat: 11, lng: 11, label: 'Site 2' },
            magnitude: 2,
            metadata: { blob: '\u0001'.repeat(3 * 1024 * 1024) },
            candidateMeta: { hasExactCoordinates: false },
            expiresAt: new Date(now + 3600_000),
          };
          if (mode === 'unversioned-bson-size') {
            slashDoc['payloadBytes'] = mongoose.mongo.BSON.calculateObjectSize(slashDoc);
            ctrlDoc['payloadBytes'] = mongoose.mongo.BSON.calculateObjectSize(ctrlDoc);
          }
          docs.push(slashDoc, ctrlDoc);
          const res = await repo.getRecentEvents({ limit: 10 });
          expect(res.map((e) => e.id)).toEqual(['small-valid']);
        }
      }
    });

    it('propagates Investigation session conflicts (409) and deletions (404) through repository, controller, and filter', async () => {
      const invId = 'inv-r70-conflict';
      const invDocs: Array<Record<string, unknown>> = [
        {
          _id: invId,
          id: invId,
          query: 'test',
          name: 'Test',
          status: 'active',
          __v: 1,
          updatedAt: new Date(),
          evidenceSeeds: [],
          sessionState: {},
        },
      ];
      const invCol = {
        findById: jest.fn(async (id: string) => {
          const hit = invDocs.find((d) => d['_id'] === id);
          return hit ? { ...hit } : null;
        }),
        updateMany: jest.fn(async () => 0),
      };
      const dbService = {
        registerModel: jest.fn(),
        getRepository: jest.fn((name: string) => (name === 'Investigation' ? invCol : {})),
      };
      const invRepo = new InvestigationRepository(dbService as never);
      await invRepo.onModuleInit();

      const controller = new InvestigationController(
        invRepo,
        { buildDossier: jest.fn(() => ({})) } as never,
        { findByInvestigationId: jest.fn(async () => null) } as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );

      // 1. Exhausted CAS retries -> InvestigationConcurrentModificationError -> ConflictException (409).
      await expect(invRepo.saveSessionState(invId, { tab: 'events' })).rejects.toBeInstanceOf(
        InvestigationConcurrentModificationError,
      );
      await expect(
        controller.saveSessionState(invId, { sessionState: { tab: 'events' } }),
      ).rejects.toBeInstanceOf(ConflictException);

      // 2. Concurrent deletion between controller pre-check and repository update -> InvestigationNotFoundError -> NotFoundException (404).
      invCol.findById
        .mockResolvedValueOnce({ ...invDocs[0]! })
        .mockResolvedValueOnce(null);
      await expect(
        controller.saveSessionState(invId, { sessionState: { tab: 'events' } }),
      ).rejects.toBeInstanceOf(NotFoundException);

      // 3. GlobalExceptionFilter maps both custom errors to HTTP 409 and 404.
      const filter = new GlobalExceptionFilter();
      const callFilter = (err: Error) => {
        const statusSpy = jest.fn().mockReturnThis();
        const jsonSpy = jest.fn();
        filter.catch(err, {
          switchToHttp: () => ({
            getResponse: () => ({ status: statusSpy, json: jsonSpy }),
            getRequest: () => ({ method: 'PATCH', url: `/investigations/${invId}/session` }),
          }),
        } as never);
        return statusSpy.mock.calls[0]?.[0];
      };
      expect(callFilter(new InvestigationConcurrentModificationError(invId, 'updating'))).toBe(409);
      expect(callFilter(new InvestigationNotFoundError(invId))).toBe(404);
    });

    it('enforces dedupeDocs revision ordering on cross-ID collisions and reports failed count for uninitialized FoldJournalRepository', async () => {
      const { dbService } = makeR70MongoDb();
      const repo = new GlobalEventRepository(dbService as never);
      await repo.onModuleInit();
      const baseMs = Date.now() - 60_000;
      const baseDoc = (id: string, source: string, rev: number, ingestedOffsetMs: number, title: string) => ({
        _id: `d-${id}-${rev}`,
        eventId: id,
        source,
        category: 'conflict',
        severity: 'high',
        title,
        description: 'desc',
        timestamp: new Date(baseMs),
        ongoing: false,
        endTimestamp: null,
        ongoingUntil: null,
        revisionSeq: rev,
        location: { lat: 35.68, lng: 139.69, label: 'Tokyo', countryCode: 'JP', region: 'ap' },
        magnitude: 0.8,
        metadata: {},
        expiresAt: new Date(baseMs + 7 * 24 * 60 * 60 * 1000),
        provenance: {
          sourceTier: 'tier-1',
          observationType: 'sensor',
          observedAt: new Date(baseMs).toISOString(),
          ingestedAt: new Date(baseMs + ingestedOffsetMs).toISOString(),
          degradedMode: false,
        },
        createdAt: new Date(baseMs),
      });

      const dedupeDocs = (repo as unknown as { dedupeDocs: (docs: Array<Record<string, unknown>>) => Array<Record<string, unknown>> }).dedupeDocs.bind(repo);
      const case1 = dedupeDocs([
        baseDoc('a-evt', 'ACLED', 3, 30_000, 'Distinct updated headline'),
        baseDoc('b-evt', 'ACLED', 1, 10_000, 'Shared border incident'),
        baseDoc('a-evt', 'ACLED', 2, 20_000, 'Shared border incident'),
      ]);
      expect(case1.find((d) => d['eventId'] === 'a-evt')?.['revisionSeq']).toBe(3);
      expect(case1.find((d) => d['eventId'] === 'a-evt')?.['title']).toBe('Distinct updated headline');
      expect(case1.some((d) => d['eventId'] === 'b-evt')).toBe(true);

      const case2 = dedupeDocs([
        baseDoc('a-low', 'ACLED', 1, 10_000, 'Initial distinct headline'),
        baseDoc('b-new', 'ACLED', 1, 35_000, 'Shared border incident'),
        baseDoc('a-low', 'ACLED', 2, 25_000, 'Shared border incident'),
      ]);
      expect(case2.map((d) => d['eventId'])).toEqual(['b-new']);

      // Uninitialized FoldJournalRepository.appendChecked returns failed: events.length (not 0).
      const uninitFold = new FoldJournalRepository(dbService as never);
      const uninitRes = await uninitFold.appendChecked([
        {
          specVersion: '0.7',
          id: 'urn:veritas:uninit-1',
          kind: 'x.veritas.global-event',
          title: 'Uninit 1',
          at: { t: baseMs, worldDate: '2026-12-29T12:00' },
          author: { kind: 'ingest', id: 'urn:veritas:test' },
          capture: { scope: { workspace: 'veritas', space: 'global-events' } },
          changes: [],
        },
        {
          specVersion: '0.7',
          id: 'urn:veritas:uninit-2',
          kind: 'x.veritas.global-event',
          title: 'Uninit 2',
          at: { t: baseMs + 1, worldDate: '2026-12-29T12:00' },
          author: { kind: 'ingest', id: 'urn:veritas:test' },
          capture: { scope: { workspace: 'veritas', space: 'global-events' } },
          changes: [],
        },
      ]);
      expect(uninitRes).toEqual({ written: 0, duplicate: 0, failed: 2 });
    });
  });
});
