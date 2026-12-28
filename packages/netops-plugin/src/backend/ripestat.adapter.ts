import { Logger } from '@nestjs/common';
import type {
  EvidenceAdapter,
  EvidenceSource,
  ExternalSignal,
  SignalAdapter,
} from '@veritas/analysis';
import type { TelemetryProvenance } from '@veritas/shared/types';
import { resolveCountryCentroid } from './country-centroids';
import { NetOpsHttpClient } from './netops-http';
import { extractNetOpsTargets } from './netops-validation';

const RIPESTAT_BASE = 'https://stat.ripe.net/data';
const SOURCE_APP = 'veritas-osint';
const COUNTRY_STATS_CACHE_TTL_MS = 15 * 60 * 1000;
const ENTITY_LOOKUP_CACHE_TTL_MS = 30 * 60 * 1000;
const DEFAULT_WATCHLIST = ['IR', 'UA', 'SD', 'MM', 'VE', 'SY', 'YE', 'RU'] as const;
const MAX_WATCHLIST_COUNTRIES = 15;
const DEFAULT_PREFIX_DROP_THRESHOLD_PCT = 8;
const DEFAULT_ASN_DROP_THRESHOLD_PCT = 10;
const OUTAGE_CLAIM_RE = /\b(outage|blackout|shutdown|disconnect|cut off|offline|bgp|routing|drop|blocked|censorship|internet)\b/i;

export interface RipeStatEnvelope<T> {
  status?: string;
  status_code?: number;
  time?: string;
  data?: T;
}

export interface RipeStatCountryStatEntry {
  timeline?: Array<{ starttime?: string; endtime?: string }>;
  v4_prefixes_ris?: number;
  v6_prefixes_ris?: number;
  asns_ris?: number;
  stats_date?: string;
}

export interface RipeStatCountryRoutingData {
  query_starttime?: string;
  query_endtime?: string;
  stats?: RipeStatCountryStatEntry[];
}

export interface RipeStatAsOverviewData {
  resource?: string;
  holder?: string;
  announced?: boolean;
  block?: { resource?: string; desc?: string; name?: string };
}

export interface RipeStatAnnouncedPrefixesData {
  prefixes?: Array<{ prefix?: string; timelines?: Array<{ starttime?: string; endtime?: string }> }>;
}

export interface RipeStatNetworkInfoData {
  asns?: string[];
  prefix?: string;
}

export interface CountryRoutingHealth {
  countryCode: string;
  countryName: string;
  sampleCount: number;
  latestObservedAt: string;
  latestV4Prefixes: number;
  baselineV4Prefixes: number;
  prefixDropPct: number;
  latestAsns: number;
  baselineAsns: number;
  asnDropPct: number;
  isAnomaly: boolean;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid] ?? 0;
  }
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

function pctDrop(latest: number, baseline: number): number {
  if (!Number.isFinite(latest) || !Number.isFinite(baseline) || baseline <= 0) return 0;
  return Math.round(((baseline - latest) / baseline) * 1000) / 10;
}

function resolveStatTimestamp(entry: RipeStatCountryStatEntry): string | null {
  const candidate = entry.timeline?.[0]?.endtime ?? entry.timeline?.[0]?.starttime ?? entry.stats_date;
  if (typeof candidate !== 'string' || !candidate.trim()) return null;
  const normalized = /[Z+-]\d{2}:\d{2}$|Z$/i.test(candidate) ? candidate : `${candidate}Z`;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function analyzeCountryRoutingHealth(
  countryCode: string,
  stats: ReadonlyArray<RipeStatCountryStatEntry>,
  options: { prefixDropThresholdPct?: number; asnDropThresholdPct?: number } = {},
): CountryRoutingHealth | null {
  const prefixThreshold = options.prefixDropThresholdPct ?? DEFAULT_PREFIX_DROP_THRESHOLD_PCT;
  const asnThreshold = options.asnDropThresholdPct ?? DEFAULT_ASN_DROP_THRESHOLD_PCT;
  const centroid = resolveCountryCentroid(countryCode);
  if (!centroid) return null;

  const valid = stats.filter(
    (s) =>
      typeof s.v4_prefixes_ris === 'number' &&
      Number.isFinite(s.v4_prefixes_ris) &&
      s.v4_prefixes_ris >= 0 &&
      typeof s.asns_ris === 'number' &&
      Number.isFinite(s.asns_ris) &&
      s.asns_ris >= 0 &&
      resolveStatTimestamp(s) !== null,
  );
  if (valid.length < 2) return null;

  const latest = valid[valid.length - 1]!;
  const latestObservedAt = resolveStatTimestamp(latest);
  if (!latestObservedAt) return null;

  // Exclude the latest point from its own baseline when enough history exists.
  const baselineSlice = valid.length >= 4 ? valid.slice(0, -1) : valid;
  const baselineV4Prefixes = median(baselineSlice.map((s) => s.v4_prefixes_ris!));
  const baselineAsns = median(baselineSlice.map((s) => s.asns_ris!));

  const latestV4Prefixes = latest.v4_prefixes_ris!;
  const latestAsns = latest.asns_ris!;
  const prefixDropPct = pctDrop(latestV4Prefixes, baselineV4Prefixes);
  const asnDropPct = pctDrop(latestAsns, baselineAsns);

  return {
    countryCode: centroid.code,
    countryName: centroid.name,
    sampleCount: valid.length,
    latestObservedAt,
    latestV4Prefixes,
    baselineV4Prefixes,
    prefixDropPct,
    latestAsns,
    baselineAsns,
    asnDropPct,
    isAnomaly: prefixDropPct >= prefixThreshold || asnDropPct >= asnThreshold,
  };
}

export function mapRipeStatCountryAnomaly(
  health: CountryRoutingHealth,
  ingestedAt = new Date().toISOString(),
): ExternalSignal | null {
  if (!health.isAnomaly) return null;
  const centroid = resolveCountryCentroid(health.countryCode);
  if (!centroid) return null;

  const maxDrop = Math.max(health.prefixDropPct, health.asnDropPct);
  const magnitude =
    maxDrop >= 35 ? 0.94 : maxDrop >= 20 ? 0.84 : Math.min(0.79, 0.6 + (maxDrop / 100) * 0.5);
  const observedSec = Math.floor(Date.parse(health.latestObservedAt) / 1000);
  const rawRef = `https://stat.ripe.net/app/launchpad/${health.countryCode}`;

  const provenance: TelemetryProvenance = {
    sourceTier: 'tier-1',
    observationType: 'sensor',
    observedAt: health.latestObservedAt,
    ingestedAt,
    rawRef,
    degradedMode: false,
    privacyScope: 'shareable',
  };

  return {
    id: `ripestat-country-${health.countryCode}-${observedSec}`,
    domain: 'social',
    source: 'RIPEstat (RIPE NCC)',
    title: `RIPEstat BGP drop: ${health.countryName} (${health.countryCode})`,
    description:
      `RIPE RIS observed ${health.latestV4Prefixes} IPv4 prefixes (baseline ${health.baselineV4Prefixes}, ${health.prefixDropPct}% drop) ` +
      `and ${health.latestAsns} ASNs (baseline ${health.baselineAsns}, ${health.asnDropPct}% drop) for ${health.countryName}.`,
    timestamp: health.latestObservedAt,
    magnitude,
    metadata: {
      category: 'network',
      coordinates: { latitude: centroid.lat, longitude: centroid.lng },
      place: health.countryName,
      countryCode: health.countryCode,
      ripestatV4Prefixes: health.latestV4Prefixes,
      ripestatBaselineV4Prefixes: health.baselineV4Prefixes,
      dropPct: health.prefixDropPct,
      ripestatAsns: health.latestAsns,
      ripestatBaselineAsns: health.baselineAsns,
      asnDropPct: health.asnDropPct,
      provenance,
    },
  };
}

function resolveWatchlist(): string[] {
  const raw = process.env['NETOPS_RIPESTAT_COUNTRIES'];
  if (!raw || !raw.trim()) {
    return [...DEFAULT_WATCHLIST];
  }
  const parsed = raw
    .split(',')
    .map((c) => c.trim().toUpperCase())
    .filter((c) => resolveCountryCentroid(c) !== null);
  const unique = [...new Set(parsed)].slice(0, MAX_WATCHLIST_COUNTRIES);
  return unique.length > 0 ? unique : [...DEFAULT_WATCHLIST];
}

export interface RipeStatAdapterOptions {
  http?: NetOpsHttpClient;
  watchlist?: () => string[];
  nowFn?: () => number;
}

export class RipeStatSignalAdapter implements SignalAdapter {
  readonly domain = 'social';
  readonly name = 'RIPEstat Country Routing';
  readonly scope = 'global' as const;
  readonly maxAgeMs = COUNTRY_STATS_CACHE_TTL_MS;

  private readonly logger = new Logger(RipeStatSignalAdapter.name);
  private readonly http: NetOpsHttpClient;
  private readonly getWatchlist: () => string[];
  private readonly nowFn: () => number;

  constructor(options: RipeStatAdapterOptions = {}) {
    this.http = options.http ?? new NetOpsHttpClient({ nowFn: options.nowFn });
    this.getWatchlist = options.watchlist ?? resolveWatchlist;
    this.nowFn = options.nowFn ?? Date.now;
  }

  async fetchSignals(params: {
    keywords: string[];
    startDate: string;
    endDate: string;
    signal?: AbortSignal;
  }): Promise<ExternalSignal[]> {
    const nowMs = this.nowFn();
    const ingestedAt = new Date(nowMs).toISOString();
    const startIso = new Date(nowMs - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 19);
    const countries = this.getWatchlist().slice(0, MAX_WATCHLIST_COUNTRIES);
    const out: ExternalSignal[] = [];

    for (const countryCode of countries) {
      const url = new URL(`${RIPESTAT_BASE}/country-routing-stats/data.json`);
      url.searchParams.set('resource', countryCode);
      url.searchParams.set('starttime', startIso);
      url.searchParams.set('sourceapp', SOURCE_APP);

      try {
        const payload = await this.http.getJson<RipeStatEnvelope<RipeStatCountryRoutingData>>({
          platform: 'ripestat',
          url: url.toString(),
          cacheKey: `ripestat:country-stats:${countryCode}:${startIso.slice(0, 13)}`,
          cacheTtlMs: COUNTRY_STATS_CACHE_TTL_MS,
          signal: params.signal,
        });
        const stats = payload?.data?.stats;
        if (!Array.isArray(stats)) continue;
        const health = analyzeCountryRoutingHealth(countryCode, stats);
        const signal = health ? mapRipeStatCountryAnomaly(health, ingestedAt) : null;
        if (signal) out.push(signal);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(`RIPEstat country-routing-stats failed for ${countryCode}: ${msg}`);
      }
    }

    return out;
  }
}

export class RipeStatEvidenceAdapter implements EvidenceAdapter {
  readonly name = 'RIPEstat BGP Health';
  readonly sourceType = 'network' as const;
  readonly claimDomains = ['network', 'bgp', 'outage', 'internet', 'asn', 'routing', 'censorship'];

  private readonly logger = new Logger(RipeStatEvidenceAdapter.name);
  private readonly http: NetOpsHttpClient;
  private readonly nowFn: () => number;

  constructor(options: Pick<RipeStatAdapterOptions, 'http' | 'nowFn'> = {}) {
    this.http = options.http ?? new NetOpsHttpClient({ nowFn: options.nowFn });
    this.nowFn = options.nowFn ?? Date.now;
  }

  canVerify(claim: string, entities: string[]): boolean {
    const targets = extractNetOpsTargets(claim, entities);
    if (targets.asns.length > 0 || targets.ips.length > 0) return true;
    return targets.countryCodes.length > 0 && OUTAGE_CLAIM_RE.test(claim);
  }

  async fetchEvidence(params: {
    claim: string;
    entities: string[];
    timeRange?: { start: string; end: string };
  }): Promise<EvidenceSource[]> {
    const targets = extractNetOpsTargets(params.claim, params.entities);
    const nowMs = this.nowFn();
    const retrievedAt = new Date(nowMs).toISOString();
    const out: EvidenceSource[] = [];

    for (const asn of targets.asns.slice(0, 2)) {
      const ev = await this.fetchAsnEvidence(asn, retrievedAt);
      if (ev) out.push(ev);
    }

    for (const ip of targets.ips.slice(0, 2)) {
      const ev = await this.fetchIpEvidence(ip, retrievedAt);
      if (ev) out.push(ev);
    }

    if (OUTAGE_CLAIM_RE.test(params.claim)) {
      for (const cc of targets.countryCodes.slice(0, 2)) {
        const ev = await this.fetchCountryEvidence(cc, params.timeRange, nowMs, retrievedAt);
        if (ev) out.push(ev);
      }
    }

    return out;
  }

  private async fetchAsnEvidence(asn: string, retrievedAt: string): Promise<EvidenceSource | null> {
    const overviewUrl = `${RIPESTAT_BASE}/as-overview/data.json?resource=AS${encodeURIComponent(asn)}&sourceapp=${SOURCE_APP}`;
    const prefixesUrl = `${RIPESTAT_BASE}/announced-prefixes/data.json?resource=AS${encodeURIComponent(asn)}&sourceapp=${SOURCE_APP}`;

    try {
      const [overviewRes, prefixesRes] = await Promise.allSettled([
        this.http.getJson<RipeStatEnvelope<RipeStatAsOverviewData>>({
          platform: 'ripestat',
          url: overviewUrl,
          cacheKey: `ripestat:as-overview:${asn}`,
          cacheTtlMs: ENTITY_LOOKUP_CACHE_TTL_MS,
        }),
        this.http.getJson<RipeStatEnvelope<RipeStatAnnouncedPrefixesData>>({
          platform: 'ripestat',
          url: prefixesUrl,
          cacheKey: `ripestat:announced-prefixes:${asn}`,
          cacheTtlMs: ENTITY_LOOKUP_CACHE_TTL_MS,
        }),
      ]);

      const overview = overviewRes.status === 'fulfilled' ? overviewRes.value?.data : undefined;
      const prefixes =
        prefixesRes.status === 'fulfilled' && Array.isArray(prefixesRes.value?.data?.prefixes)
          ? prefixesRes.value.data.prefixes
          : [];
      if (!overview && prefixes.length === 0) return null;

      const holder = overview?.holder?.trim() || 'Unknown holder';
      const announced = overview?.announced;
      const samplePrefixes = prefixes
        .map((p) => p.prefix)
        .filter((p): p is string => typeof p === 'string' && p.length > 0)
        .slice(0, 10);

      const provenance: TelemetryProvenance = {
        sourceTier: 'tier-1',
        observationType: 'registry',
        observedAt: retrievedAt,
        ingestedAt: retrievedAt,
        rawRef: `https://stat.ripe.net/AS${asn}`,
        degradedMode: overviewRes.status === 'rejected' || prefixesRes.status === 'rejected',
        privacyScope: 'shareable',
      };

      return {
        source: `RIPEstat: AS${asn}`,
        sourceType: 'network',
        credibilityScore: 0.92,
        url: `https://stat.ripe.net/AS${asn}`,
        data: {
          asn: `AS${asn}`,
          holder,
          announced: announced ?? null,
          announcedPrefixCount: prefixes.length,
          samplePrefixes,
          block: overview?.block ?? null,
          provenance,
        },
        excerpt: `AS${asn} (${holder}) — announced=${announced ?? 'unknown'}, ${prefixes.length} visible prefixes in RIPE RIS${samplePrefixes.length > 0 ? ` (sample: ${samplePrefixes.slice(0, 3).join(', ')})` : ''}.`,
        relevance: 0.9,
        freshness: 0.95,
        stance: 'neutral',
        retrievedAt,
      };
    } catch (err) {
      this.logger.warn(`RIPEstat ASN evidence failed for AS${asn}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  private async fetchIpEvidence(ip: string, retrievedAt: string): Promise<EvidenceSource | null> {
    const netInfoUrl = `${RIPESTAT_BASE}/network-info/data.json?resource=${encodeURIComponent(ip)}&sourceapp=${SOURCE_APP}`;
    try {
      const payload = await this.http.getJson<RipeStatEnvelope<RipeStatNetworkInfoData>>({
        platform: 'ripestat',
        url: netInfoUrl,
        cacheKey: `ripestat:network-info:${ip}`,
        cacheTtlMs: ENTITY_LOOKUP_CACHE_TTL_MS,
      });
      const data = payload?.data;
      if (!data || (!data.prefix && (!data.asns || data.asns.length === 0))) return null;

      const asns = Array.isArray(data.asns) ? data.asns.slice(0, 10) : [];
      const provenance: TelemetryProvenance = {
        sourceTier: 'tier-1',
        observationType: 'sensor',
        observedAt: retrievedAt,
        ingestedAt: retrievedAt,
        rawRef: `https://stat.ripe.net/${encodeURIComponent(ip)}`,
        degradedMode: false,
        privacyScope: 'shareable',
      };

      return {
        source: `RIPEstat: ${ip}`,
        sourceType: 'network',
        credibilityScore: 0.9,
        url: `https://stat.ripe.net/${encodeURIComponent(ip)}`,
        data: {
          ip,
          prefix: data.prefix ?? null,
          originAsns: asns,
          provenance,
        },
        excerpt: `IP ${ip} maps to routed prefix ${data.prefix ?? 'unknown'} originated by ${asns.length > 0 ? asns.map((a) => `AS${a}`).join(', ') : 'no visible ASN'}.`,
        relevance: 0.88,
        freshness: 0.95,
        stance: 'neutral',
        retrievedAt,
      };
    } catch (err) {
      this.logger.warn(`RIPEstat IP evidence failed for ${ip}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  private async fetchCountryEvidence(
    countryCode: string,
    timeRange: { start: string; end: string } | undefined,
    nowMs: number,
    retrievedAt: string,
  ): Promise<EvidenceSource | null> {
    const startMs = timeRange?.start ? Date.parse(timeRange.start) : Number.NaN;
    const endMs = timeRange?.end ? Date.parse(timeRange.end) : Number.NaN;
    const effectiveStartMs = Number.isFinite(startMs) ? startMs : nowMs - 7 * 24 * 60 * 60 * 1000;
    const startIso = new Date(effectiveStartMs).toISOString().slice(0, 19);

    const url = new URL(`${RIPESTAT_BASE}/country-routing-stats/data.json`);
    url.searchParams.set('resource', countryCode);
    url.searchParams.set('starttime', startIso);
    if (Number.isFinite(endMs)) {
      url.searchParams.set('endtime', new Date(endMs).toISOString().slice(0, 19));
    }
    url.searchParams.set('sourceapp', SOURCE_APP);

    try {
      const payload = await this.http.getJson<RipeStatEnvelope<RipeStatCountryRoutingData>>({
        platform: 'ripestat',
        url: url.toString(),
        cacheKey: `ripestat:country-ev:${countryCode}:${startIso.slice(0, 13)}:${Number.isFinite(endMs) ? new Date(endMs).toISOString().slice(0, 13) : 'now'}`,
        cacheTtlMs: COUNTRY_STATS_CACHE_TTL_MS,
      });
      const stats = payload?.data?.stats;
      if (!Array.isArray(stats)) return null;

      const health = analyzeCountryRoutingHealth(countryCode, stats);
      if (!health) return null;

      const stance: EvidenceSource['stance'] = health.isAnomaly
        ? 'supports'
        : health.sampleCount >= 10 && health.prefixDropPct < 2 && health.asnDropPct < 2
          ? 'contradicts'
          : 'neutral';

      const refUrl = `https://stat.ripe.net/app/launchpad/${health.countryCode}`;
      const provenance: TelemetryProvenance = {
        sourceTier: 'tier-1',
        observationType: 'sensor',
        observedAt: health.latestObservedAt,
        ingestedAt: retrievedAt,
        rawRef: refUrl,
        degradedMode: false,
        privacyScope: 'shareable',
      };

      return {
        source: `RIPEstat Country Routing: ${health.countryCode}`,
        sourceType: 'network',
        credibilityScore: 0.92,
        url: refUrl,
        data: { ...health, provenance },
        excerpt:
          `${health.countryName} (${health.countryCode}) RIS routing health as of ${health.latestObservedAt}: ` +
          `${health.latestV4Prefixes} IPv4 prefixes (baseline ${health.baselineV4Prefixes}, ${health.prefixDropPct}% drop), ` +
          `${health.latestAsns} ASNs (baseline ${health.baselineAsns}, ${health.asnDropPct}% drop).`,
        relevance: 0.85,
        freshness: 0.92,
        stance,
        retrievedAt,
      };
    } catch (err) {
      this.logger.warn(`RIPEstat country evidence failed for ${countryCode}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }
}
