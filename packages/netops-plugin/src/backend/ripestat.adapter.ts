import { Logger } from '@nestjs/common';
import type {
  EvidenceAdapter,
  EvidenceSource,
  ExternalSignal,
  SignalAdapter,
} from '@veritas/analysis';
import type { TelemetryProvenance } from '@veritas/shared/types';
import { getCountryNamesForCode, resolveCountryCentroid } from './country-centroids';
import type { NetOpsAdapterHealth } from './ioda.adapter';
import { isAbortError, NetOpsHttpClient, NetOpsHttpError } from './netops-http';
import { extractNetOpsTargets } from './netops-validation';

const RIPESTAT_BASE = 'https://stat.ripe.net/data';
const SOURCE_APP = 'veritas-osint';
const COUNTRY_STATS_CACHE_TTL_MS = 15 * 60 * 1000;
const ENTITY_LOOKUP_CACHE_TTL_MS = 30 * 60 * 1000;
const DEFAULT_WATCHLIST = ['IR', 'UA', 'SD', 'MM', 'VE', 'SY', 'YE', 'RU'] as const;
const MAX_WATCHLIST_COUNTRIES = 15;
const DEFAULT_PREFIX_DROP_THRESHOLD_PCT = 8;
const DEFAULT_ASN_DROP_THRESHOLD_PCT = 10;
const RIPESTAT_POLL_BUDGET_MS = 38_000;

const COUNTRY_OUTAGE_CLAIM_RE =
  /\b(internet\s+(?:outages?|blackouts?|shutdowns?|disruptions?|cut\s*off)|bgp\s+(?:drops?|outages?|withdrawals?|route\s+leaks?|hijacks?)|routing\s+(?:drops?|outages?|disruptions?)|network\s+(?:outages?|blackouts?|shutdowns?)|connectivity\s+(?:outages?|blackouts?|drops?|losses?)|country[- ]wide\s+(?:outages?|blackouts?|shutdowns?)|nationwide\s+(?:outages?|blackouts?|shutdowns?))\b/i;

const NEGATION_RE =
  /\b(?:\w+n't|isnt|arent|wasnt|werent|hasnt|havent|hadnt|doesnt|dont|didnt|wont|wouldnt|couldnt|cant|shouldnt|mustnt|no|none|nothing|neither|nor|not|without|never|deny|denied|denies|refutes?|reject(?:s|ed|ing)?|dismiss(?:es|ed|ing)?|disput(?:e|es|ed|ing)|ruled\s+out|rules?\s+out|false(?:\s+alarm)?|untrue|fake|hoax|myth|rumou?rs?|rumou?red|debunked|unconfirmed|resolved|restored|recovered|recovery|fixed|stopped|ended|ends|over|lifted|back\s+(?:online|up)|averted|avoided|prevented|unlikely|cannot|no\s+evidence\s+of)\b/i;

const QUESTION_RE =
  /\?|^\s*(?:is|are|was|were|did|do|does|has|have|had|will|would|could|can|may|might|whether)\b/i;

const SPECULATIVE_RE =
  /\b(?:might|may|could|would|will|should|potential(?:ly)?|risk(?:s|ing)?|threat(?:s|en(?:s|ed|ing)?)?|warn(?:s|ed|ing)?|fear(?:s|ed|ing)?|imminent|looming|planned|plan(?:s|ned|ning)?|propos(?:e|es|ed|ing)|consider(?:s|ed|ing)|mull(?:s|ed|ing)|weigh(?:s|ed|ing)|prepar(?:e|es|ed|ing)(?:\s+(?:to|for))?|about\s+to|whether|hypothetical(?:ly)?|speculat(?:ion|ing|ed|es)|alleged(?:ly)?|likely|possible|possibly|expected|tomorrow|next\s+(?:week|month|year)|upcoming|soon|if)\b/i;

const PAST_TENSE_RE =
  /\b(?:last\s+(?:week|month|year|night|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|yesterday|ago|previously|formerly|earlier\s+(?:this|last)\s+(?:week|month|year)|in\s+(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+(?:199\d|20[012]\d)|was|were|had|did|occurred|happened|suffered|experienced|endured|faced|imposed|ordered|struck|hit|lasted|ended|went\s+(?:down|offline|dark))\b/i;

const OUTAGE_NOUN_PAT =
  '(?:(?:major|widespread|massive|severe|total|complete|ongoing|current|nationwide|country[- ]wide)\\s+)*(?:internet\\s+(?:outages?|blackouts?|shutdowns?)|bgp\\s+(?:drops?|outages?|withdrawals?)|network\\s+(?:outages?|blackouts?|shutdowns?)|(?:nationwide|country[- ]wide)\\s+(?:outages?|blackouts?|shutdowns?))';

const HISTORICAL_YEAR_RE = /\b(199\d|20[01]\d|202\d)\b/g;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeClaimForStance(claim: string): string {
  return claim
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u2018\u2019\u201A\u201B\u02BC\u2032`]/g, "'")
    .toLowerCase()
    .replace(/(?:^|\s)'+|'+(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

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

export interface RipeStatRisPrefixesData {
  counts?: {
    v4?: { originating?: number; transiting?: number };
    v6?: { originating?: number; transiting?: number };
  };
  resource?: string;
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

export function isRipeStatOk<T>(payload: RipeStatEnvelope<T> | null | undefined): boolean {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.status !== undefined && payload.status !== 'ok') return false;
  if (payload.status_code !== undefined && payload.status_code !== 200) return false;
  return payload.data !== undefined && payload.data !== null && typeof payload.data === 'object';
}

function assertRipeStatOk<T>(payload: RipeStatEnvelope<T>, label: string): void {
  if (!isRipeStatOk(payload)) {
    throw new NetOpsHttpError(`RIPEstat returned error envelope for ${label}`, 200, 'ripestat');
  }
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

function referencesHistoricalYear(claim: string, nowMs: number): boolean {
  const currentYear = new Date(nowMs).getUTCFullYear();
  for (const match of claim.matchAll(HISTORICAL_YEAR_RE)) {
    const year = Number(match[1]);
    if (Number.isInteger(year) && year < currentYear) {
      return true;
    }
  }
  return false;
}

/**
 * Conservative stance classifier:
 * - Never emits `contradicts` from stable BGP alone.
 * - Emits `supports` only for an affirmative, non-speculative, non-interrogative,
 *   present-tense country-wide routing outage claim matching a real BGP anomaly.
 */
export function classifyCountryRoutingStance(
  claim: string,
  health: CountryRoutingHealth,
  nowMs: number,
  hasExplicitTimeRange: boolean,
): EvidenceSource['stance'] {
  if (!health.isAnomaly) return 'neutral';
  const normalized = normalizeClaimForStance(claim);
  if (!normalized) return 'neutral';
  if (QUESTION_RE.test(normalized)) return 'neutral';
  if (NEGATION_RE.test(normalized)) return 'neutral';
  if (SPECULATIVE_RE.test(normalized)) return 'neutral';
  if (!hasExplicitTimeRange && (referencesHistoricalYear(normalized, nowMs) || PAST_TENSE_RE.test(normalized))) {
    return 'neutral';
  }

  const countryNames = getCountryNamesForCode(health.countryCode);
  if (countryNames.length === 0) return 'neutral';
  const countryPat = countryNames.map(escapeRegExp).join('|');

  const presentCountrySubjectRe = new RegExp(
    `\\b(?:${countryPat})\\s+(?:is\\s+(?:currently\\s+)?(?:experiencing|suffering(?:\\s+from)?|undergoing|facing|under)|has|faces)(?:\\s+(?:an?|the))?\\s+${OUTAGE_NOUN_PAT}\\b`,
    'i',
  );
  const presentPossessiveRe = new RegExp(
    `\\b(?:${countryPat})(?:'s|-wide)?\\s+${OUTAGE_NOUN_PAT}\\s+(?:continues|is\\s+(?:currently\\s+)?(?:ongoing|underway|active|continuing|worsening))\\b`,
    'i',
  );
  const presentThereIsRe = new RegExp(
    `(?:^|[.;,]\\s*)there\\s+is\\s+(?:currently\\s+)?(?:an?\\s+)?${OUTAGE_NOUN_PAT}\\s+(?:in|across)\\s+(?:${countryPat})\\b`,
    'i',
  );
  const presentLocatedOutageRe = new RegExp(
    `(?:^|[.;,]\\s*)(?:an?\\s+|the\\s+)?${OUTAGE_NOUN_PAT}\\s+(?:(?:is\\s+(?:currently\\s+)?(?:ongoing|underway|occurring|happening|active|affecting)|has\\s+been\\s+(?:confirmed|detected|observed|reported)|(?:reported|confirmed|detected|observed))\\s+(?:in|across)\\s+(?:${countryPat})|(?:in|across)\\s+(?:${countryPat})\\s+(?:is\\s+(?:currently\\s+)?(?:ongoing|underway|active|continuing)|continues))\\b`,
    'i',
  );
  const presentHitsCountryRe = new RegExp(
    `\\b${OUTAGE_NOUN_PAT}\\s+(?:hits|strikes|affects|disrupts|cuts?\\s+off)\\s+(?:${countryPat})\\b`,
    'i',
  );

  if (
    presentCountrySubjectRe.test(normalized) ||
    presentPossessiveRe.test(normalized) ||
    presentThereIsRe.test(normalized) ||
    presentLocatedOutageRe.test(normalized) ||
    presentHitsCountryRe.test(normalized)
  ) {
    return 'supports';
  }

  if (hasExplicitTimeRange) {
    const pastCountrySubjectRe = new RegExp(
      `\\b(?:${countryPat})\\s+(?:experienced|suffered|had|endured|was\\s+(?:under|experiencing))\\s+(?:an?\\s+|the\\s+)?${OUTAGE_NOUN_PAT}\\b`,
      'i',
    );
    const pastThereWasRe = new RegExp(
      `(?:^|[.;,]\\s*)there\\s+was\\s+(?:an?\\s+)?${OUTAGE_NOUN_PAT}\\s+(?:in|across)\\s+(?:${countryPat})\\b`,
      'i',
    );
    if (pastCountrySubjectRe.test(normalized) || pastThereWasRe.test(normalized)) {
      return 'supports';
    }
  }

  return 'neutral';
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
      s &&
      typeof s === 'object' &&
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
  pollBudgetMs?: number;
}

interface LookupOutcome {
  evidence: EvidenceSource | null;
  degraded: boolean;
  error: string | null;
  isCooldown?: boolean;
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
  private readonly pollBudgetMs: number;
  private health: NetOpsAdapterHealth = { degraded: false, lastError: null, lastSuccessAt: null };

  constructor(options: RipeStatAdapterOptions = {}) {
    this.http = options.http ?? new NetOpsHttpClient({ nowFn: options.nowFn });
    this.getWatchlist = options.watchlist ?? resolveWatchlist;
    this.nowFn = options.nowFn ?? Date.now;
    this.pollBudgetMs = options.pollBudgetMs ?? RIPESTAT_POLL_BUDGET_MS;
  }

  getHealth(): NetOpsAdapterHealth {
    return { ...this.health };
  }

  async fetchSignals(params: {
    keywords: string[];
    startDate: string;
    endDate: string;
    signal?: AbortSignal;
  }): Promise<ExternalSignal[]> {
    if (params.signal?.aborted) {
      this.health = {
        ...this.health,
        degraded: true,
        lastError: 'RIPEstat poll aborted before start',
      };
      throw new DOMException('The operation was aborted.', 'AbortError');
    }

    const nowMs = this.nowFn();
    const ingestedAt = new Date(nowMs).toISOString();
    const startIso = new Date(nowMs - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 19);
    const countries = this.getWatchlist().slice(0, MAX_WATCHLIST_COUNTRIES);
    const out: ExternalSignal[] = [];
    let succeeded = 0;
    let failed = 0;
    let lastError: unknown = null;
    let aborted = false;
    let budgetElapsed = false;

    const pollController = new AbortController();
    const onParentAbort = () => {
      pollController.abort(new DOMException('The operation was aborted.', 'AbortError'));
    };
    params.signal?.addEventListener('abort', onParentAbort, { once: true });
    const budgetTimer = setTimeout(() => {
      budgetElapsed = true;
      pollController.abort(new DOMException('RIPEstat poll budget elapsed', 'TimeoutError'));
    }, this.pollBudgetMs);
    budgetTimer.unref?.();

    try {
      for (const countryCode of countries) {
        if (params.signal?.aborted || pollController.signal.aborted) {
          aborted = true;
          break;
        }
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
            signal: pollController.signal,
            validate: (p) => assertRipeStatOk(p, `country-routing-stats:${countryCode}`),
          });
          succeeded += 1;
          const stats = payload.data?.stats;
          if (!Array.isArray(stats)) continue;
          const health = analyzeCountryRoutingHealth(countryCode, stats);
          const signal = health ? mapRipeStatCountryAnomaly(health, ingestedAt) : null;
          if (signal) out.push(signal);
        } catch (err) {
          if (
            isAbortError(err) ||
            params.signal?.aborted ||
            pollController.signal.aborted ||
            budgetElapsed
          ) {
            aborted = true;
            break;
          }
          failed += 1;
          if (!lastError || (err instanceof Error && err.name !== 'RateLimitCooldownError')) {
            lastError = err;
          }
          const msg = err instanceof Error ? err.message : String(err);
          this.logger.warn(`RIPEstat country-routing-stats failed for ${countryCode}: ${msg}`);
        }
      }
    } finally {
      clearTimeout(budgetTimer);
      params.signal?.removeEventListener('abort', onParentAbort);
    }

    if (aborted) {
      const abortMessage = budgetElapsed
        ? 'RIPEstat poll budget elapsed before completing watchlist'
        : 'RIPEstat poll timed out or aborted';
      this.health = {
        degraded: true,
        lastError: abortMessage,
        lastSuccessAt: succeeded > 0 ? ingestedAt : this.health.lastSuccessAt,
      };
      if (succeeded > 0) {
        return out;
      }
      if (params.signal?.aborted) {
        throw new DOMException('The operation was aborted.', 'AbortError');
      }
      throw new DOMException(abortMessage, 'TimeoutError');
    }

    if (succeeded === 0 && failed > 0) {
      const errorMsg = lastError instanceof Error ? lastError.message : String(lastError);
      this.health = { degraded: true, lastError: errorMsg, lastSuccessAt: this.health.lastSuccessAt };
      throw lastError instanceof Error ? lastError : new Error(errorMsg);
    }

    this.health = {
      degraded: failed > 0,
      lastError: failed > 0 ? (lastError instanceof Error ? lastError.message : String(lastError)) : null,
      lastSuccessAt: ingestedAt,
    };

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
  private health: NetOpsAdapterHealth = { degraded: false, lastError: null, lastSuccessAt: null };

  constructor(options: Pick<RipeStatAdapterOptions, 'http' | 'nowFn'> = {}) {
    this.http = options.http ?? new NetOpsHttpClient({ nowFn: options.nowFn });
    this.nowFn = options.nowFn ?? Date.now;
  }

  getHealth(): NetOpsAdapterHealth {
    return { ...this.health };
  }

  canVerify(claim: string, entities: string[]): boolean {
    const targets = extractNetOpsTargets(claim, entities);
    if (targets.asns.length > 0 || targets.ips.length > 0) return true;
    return targets.countryCodes.length > 0 && COUNTRY_OUTAGE_CLAIM_RE.test(claim);
  }

  async fetchEvidence(params: {
    claim: string;
    entities: string[];
    timeRange?: { start: string; end: string };
    signal?: AbortSignal;
  }): Promise<EvidenceSource[]> {
    const targets = extractNetOpsTargets(params.claim, params.entities);
    const nowMs = this.nowFn();
    const retrievedAt = new Date(nowMs).toISOString();
    const out: EvidenceSource[] = [];
    let attempted = 0;
    let anyDegraded = false;
    let lastError: string | null = null;
    let lastErrorIsCooldown = false;

    const record = (res: LookupOutcome) => {
      if (res.degraded) {
        anyDegraded = true;
        if (res.error && (!lastError || (lastErrorIsCooldown && !res.isCooldown))) {
          lastError = res.error;
          lastErrorIsCooldown = Boolean(res.isCooldown);
        }
      }
      if (res.evidence) {
        out.push(res.evidence);
      }
    };

    for (const asn of targets.asns.slice(0, 2)) {
      if (params.signal?.aborted) break;
      attempted += 1;
      record(await this.fetchAsnEvidence(asn, retrievedAt, params.signal));
    }

    for (const ip of targets.ips.slice(0, 2)) {
      if (params.signal?.aborted) break;
      attempted += 1;
      record(await this.fetchIpEvidence(ip, retrievedAt, params.signal));
    }

    if (COUNTRY_OUTAGE_CLAIM_RE.test(params.claim)) {
      for (const cc of targets.countryCodes.slice(0, 2)) {
        if (params.signal?.aborted) break;
        attempted += 1;
        record(
          await this.fetchCountryEvidence(
            params.claim,
            cc,
            params.timeRange,
            nowMs,
            retrievedAt,
            params.signal,
          ),
        );
      }
    }

    if (params.signal?.aborted) {
      anyDegraded = true;
      lastError = lastError ?? 'Evidence lookup timed out or aborted';
    }
    if (attempted > 0 || params.signal?.aborted) {
      this.health = {
        degraded: anyDegraded,
        lastError: anyDegraded ? (lastError ?? 'RIPEstat lookup degraded') : null,
        lastSuccessAt: !anyDegraded || out.length > 0 ? retrievedAt : this.health.lastSuccessAt,
      };
    }

    return out;
  }

  private async fetchAsnEvidence(
    asn: string,
    retrievedAt: string,
    signal?: AbortSignal,
  ): Promise<LookupOutcome> {
    const overviewUrl = `${RIPESTAT_BASE}/as-overview/data.json?resource=AS${encodeURIComponent(asn)}&sourceapp=${SOURCE_APP}`;
    const countsUrl = `${RIPESTAT_BASE}/ris-prefixes/data.json?resource=AS${encodeURIComponent(asn)}&types=o&sourceapp=${SOURCE_APP}`;

    try {
      const [overviewRes, countsRes] = await Promise.allSettled([
        this.http.getJson<RipeStatEnvelope<RipeStatAsOverviewData>>({
          platform: 'ripestat',
          url: overviewUrl,
          cacheKey: `ripestat:as-overview:${asn}`,
          cacheTtlMs: ENTITY_LOOKUP_CACHE_TTL_MS,
          signal,
          validate: (p) => assertRipeStatOk(p, `as-overview:AS${asn}`),
        }),
        this.http.getJson<RipeStatEnvelope<RipeStatRisPrefixesData>>({
          platform: 'ripestat',
          url: countsUrl,
          cacheKey: `ripestat:ris-prefixes-count:${asn}`,
          cacheTtlMs: ENTITY_LOOKUP_CACHE_TTL_MS,
          signal,
          validate: (p) => assertRipeStatOk(p, `ris-prefixes:AS${asn}`),
        }),
      ]);

      const overviewFailed = overviewRes.status === 'rejected';
      const countsFailed = countsRes.status === 'rejected';
      let firstError: string | null = null;
      let firstIsCooldown = false;
      for (const settled of [overviewRes, countsRes]) {
        if (settled.status !== 'rejected') continue;
        const msg = settled.reason instanceof Error ? settled.reason.message : String(settled.reason);
        const isCooldown = settled.reason instanceof Error && settled.reason.name === 'RateLimitCooldownError';
        if (!firstError || (firstIsCooldown && !isCooldown)) {
          firstError = msg;
          firstIsCooldown = isCooldown;
        }
        if (!isAbortError(settled.reason)) {
          this.logger.warn(`RIPEstat ASN evidence failed for AS${asn}: ${msg}`);
        }
      }

      const rawOverview =
        overviewRes.status === 'fulfilled' && isRipeStatOk(overviewRes.value)
          ? overviewRes.value.data
          : undefined;
      const overview =
        rawOverview &&
        ((typeof rawOverview.holder === 'string' && rawOverview.holder.trim().length > 0) ||
          typeof rawOverview.announced === 'boolean')
          ? rawOverview
          : undefined;
      const countsOk = countsRes.status === 'fulfilled' && isRipeStatOk(countsRes.value);
      const v4Count =
        countsOk && typeof countsRes.value.data?.counts?.v4?.originating === 'number'
          ? countsRes.value.data.counts.v4.originating
          : null;
      const v6Count =
        countsOk && typeof countsRes.value.data?.counts?.v6?.originating === 'number'
          ? countsRes.value.data.counts.v6.originating
          : null;
      const totalPrefixCount =
        v4Count !== null || v6Count !== null ? (v4Count ?? 0) + (v6Count ?? 0) : null;

      if (!overview && totalPrefixCount === null) {
        return {
          evidence: null,
          degraded: overviewFailed || countsFailed,
          error: firstError,
          isCooldown: firstIsCooldown,
        };
      }

      const holder = overview?.holder?.trim() || 'Unknown holder';
      const announced = overview?.announced;
      const degradedMode = overviewFailed || countsFailed;
      const prefixClause =
        totalPrefixCount !== null
          ? `${totalPrefixCount} visible originating prefixes in RIPE RIS (v4=${v4Count ?? 0}, v6=${v6Count ?? 0})`
          : 'prefix count unavailable (lookup degraded)';

      const provenance: TelemetryProvenance = {
        sourceTier: 'tier-1',
        observationType: 'registry',
        observedAt: retrievedAt,
        ingestedAt: retrievedAt,
        rawRef: `https://stat.ripe.net/AS${asn}`,
        degradedMode,
        privacyScope: 'shareable',
      };

      return {
        evidence: {
          source: `RIPEstat: AS${asn}`,
          sourceType: 'network',
          credibilityScore: 0.92,
          url: `https://stat.ripe.net/AS${asn}`,
          data: {
            asn: `AS${asn}`,
            holder,
            announced: announced ?? null,
            announcedPrefixCount: totalPrefixCount,
            v4OriginatingPrefixes: v4Count,
            v6OriginatingPrefixes: v6Count,
            block: overview?.block ?? null,
            provenance,
          },
          excerpt: `AS${asn} (${holder}) — announced=${announced ?? 'unknown'}, ${prefixClause}.`,
          relevance: 0.9,
          freshness: 0.95,
          stance: 'neutral',
          retrievedAt,
        },
        degraded: overviewFailed || countsFailed || degradedMode,
        error: firstError,
        isCooldown: firstIsCooldown,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!isAbortError(err)) {
        this.logger.warn(`RIPEstat ASN evidence failed for AS${asn}: ${msg}`);
      }
      return {
        evidence: null,
        degraded: true,
        error: msg,
        isCooldown: err instanceof Error && err.name === 'RateLimitCooldownError',
      };
    }
  }

  private async fetchIpEvidence(
    ip: string,
    retrievedAt: string,
    signal?: AbortSignal,
  ): Promise<LookupOutcome> {
    const netInfoUrl = `${RIPESTAT_BASE}/network-info/data.json?resource=${encodeURIComponent(ip)}&sourceapp=${SOURCE_APP}`;
    try {
      const payload = await this.http.getJson<RipeStatEnvelope<RipeStatNetworkInfoData>>({
        platform: 'ripestat',
        url: netInfoUrl,
        cacheKey: `ripestat:network-info:${ip}`,
        cacheTtlMs: ENTITY_LOOKUP_CACHE_TTL_MS,
        signal,
        validate: (p) => assertRipeStatOk(p, `network-info:${ip}`),
      });
      const data = payload.data;
      if (!data || (!data.prefix && (!data.asns || data.asns.length === 0))) {
        return { evidence: null, degraded: false, error: null };
      }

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
        evidence: {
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
        },
        degraded: false,
        error: null,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!isAbortError(err)) {
        this.logger.warn(`RIPEstat IP evidence failed for ${ip}: ${msg}`);
      }
      return {
        evidence: null,
        degraded: true,
        error: msg,
        isCooldown: err instanceof Error && err.name === 'RateLimitCooldownError',
      };
    }
  }

  private async fetchCountryEvidence(
    claim: string,
    countryCode: string,
    timeRange: { start: string; end: string } | undefined,
    nowMs: number,
    retrievedAt: string,
    signal?: AbortSignal,
  ): Promise<LookupOutcome> {
    const startMs = timeRange?.start ? Date.parse(timeRange.start) : Number.NaN;
    const endMs = timeRange?.end ? Date.parse(timeRange.end) : Number.NaN;
    const hasExplicitTimeRange = Number.isFinite(startMs) || Number.isFinite(endMs);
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
        signal,
        validate: (p) => assertRipeStatOk(p, `country-routing-stats:${countryCode}`),
      });
      const stats = payload.data?.stats;
      if (!Array.isArray(stats)) {
        return { evidence: null, degraded: false, error: null };
      }

      const health = analyzeCountryRoutingHealth(countryCode, stats);
      if (!health) {
        return { evidence: null, degraded: false, error: null };
      }

      const stance = classifyCountryRoutingStance(claim, health, nowMs, hasExplicitTimeRange);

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
        evidence: {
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
        },
        degraded: false,
        error: null,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!isAbortError(err)) {
        this.logger.warn(`RIPEstat country evidence failed for ${countryCode}: ${msg}`);
      }
      return {
        evidence: null,
        degraded: true,
        error: msg,
        isCooldown: err instanceof Error && err.name === 'RateLimitCooldownError',
      };
    }
  }
}
