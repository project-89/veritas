import { Logger } from '@nestjs/common';
import type {
  EvidenceAdapter,
  EvidenceSource,
  ExternalSignal,
  SignalAdapter,
} from '@veritas/analysis';
import type { TelemetryProvenance } from '@veritas/shared/types';
import { resolveCountryCentroid } from './country-centroids';
import type { NetOpsAdapterHealth } from './ioda.adapter';
import { isAbortError, NetOpsHttpClient, NetOpsHttpError } from './netops-http';
import {
  canonicalizeIp,
  extractNetOpsTargets,
  ipInCidr,
  normalizeAsn,
  parseStrictIsoDate,
} from './netops-validation';

const RIPESTAT_BASE = 'https://stat.ripe.net/data';
const SOURCE_APP = 'veritas-osint';
const COUNTRY_STATS_CACHE_TTL_MS = 15 * 60 * 1000;
const ENTITY_LOOKUP_CACHE_TTL_MS = 30 * 60 * 1000;
const DEFAULT_WATCHLIST = ['IR', 'UA', 'SD', 'MM', 'VE', 'SY', 'YE', 'RU'] as const;
const MAX_WATCHLIST_COUNTRIES = 15;
const DEFAULT_PREFIX_DROP_THRESHOLD_PCT = 8;
const DEFAULT_ASN_DROP_THRESHOLD_PCT = 10;
const RIPESTAT_POLL_BUDGET_MS = 38_000;
const MAX_PRIOR_ANOMALY_PIN_MS = 21 * 24 * 60 * 60 * 1000;

const COUNTRY_OUTAGE_CLAIM_RE =
  /\b(internet\s+(?:outages?|blackouts?|shutdowns?|disruptions?|cut\s*off)|bgp\s+(?:drops?|outages?|withdrawals?|route\s+leaks?|hijacks?)|routing\s+(?:drops?|outages?|disruptions?)|network\s+(?:outages?|blackouts?|shutdowns?)|connectivity\s+(?:outages?|blackouts?|drops?|loss(?:es)?)|country[- ]wide\s+(?:outages?|blackouts?|shutdowns?)|nationwide\s+(?:outages?|blackouts?|shutdowns?))\b/i;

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
  resource?: unknown;
  query_starttime?: string;
  query_endtime?: string;
  resolution?: string | number;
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
  resource?: unknown;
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
  anomalyStartedAt?: string;
  priorAnchorContinuous?: boolean;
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

export function assertRipeStatAsnResourceMatch(
  resource: unknown,
  expectedAsn: string,
  label: string,
): void {
  if (resource === undefined || resource === null) return;
  if (normalizeAsn(resource) !== expectedAsn) {
    throw new NetOpsHttpError(
      `RIPEstat resource mismatch for ${label}: expected AS${expectedAsn}, got ${String(resource)}`,
      200,
      'ripestat',
    );
  }
}

export function assertRipeStatCountryResourceMatch(
  resource: unknown,
  expectedCc: string,
  label: string,
): void {
  if (resource === undefined || resource === null) return;
  if (typeof resource !== 'string' || resource.trim().toUpperCase() !== expectedCc.toUpperCase()) {
    throw new NetOpsHttpError(
      `RIPEstat resource mismatch for ${label}: expected ${expectedCc.toUpperCase()}, got ${String(resource)}`,
      200,
      'ripestat',
    );
  }
}

export function assertRipeStatCountryStatsArray(
  stats: unknown,
  label: string,
): asserts stats is RipeStatCountryStatEntry[] {
  if (!Array.isArray(stats)) {
    throw new NetOpsHttpError(
      `RIPEstat malformed country stats for ${label}: expected array`,
      200,
      'ripestat',
    );
  }
}

export function assertRipeStatIpResourceMatch(
  data: RipeStatNetworkInfoData | undefined,
  expectedIp: string,
  label: string,
): void {
  if (!data) return;
  if (data.resource !== undefined && data.resource !== null) {
    const expectedCanon = canonicalizeIp(expectedIp);
    const gotCanon = typeof data.resource === 'string' ? canonicalizeIp(data.resource) : null;
    if (!expectedCanon || !gotCanon || gotCanon !== expectedCanon) {
      throw new NetOpsHttpError(
        `RIPEstat resource mismatch for ${label}: expected ${expectedIp}, got ${String(data.resource)}`,
        200,
        'ripestat',
      );
    }
  }
  if (typeof data.prefix === 'string' && data.prefix.trim().length > 0) {
    if (!ipInCidr(expectedIp, data.prefix.trim())) {
      throw new NetOpsHttpError(
        `RIPEstat prefix mismatch for ${label}: ${data.prefix.trim()} does not contain ${expectedIp}`,
        200,
        'ripestat',
      );
    }
  }
}

function parseNonNegSafeInt(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
}

function weightedMedian(entries: ReadonlyArray<{ value: number; weight: number }>): number {
  if (entries.length === 0) return 0;
  const sorted = [...entries].sort((a, b) => a.value - b.value);
  const totalWeight = sorted.reduce((sum, entry) => sum + entry.weight, 0);
  if (!Number.isFinite(totalWeight) || totalWeight <= 0) return sorted[0]!.value;
  const half = totalWeight / 2;
  let cum = 0;
  for (let i = 0; i < sorted.length; i++) {
    cum += sorted[i]!.weight;
    if (cum > half) return sorted[i]!.value;
    if (cum === half) {
      const next = sorted[i + 1];
      return next ? (sorted[i]!.value + next.value) / 2 : sorted[i]!.value;
    }
  }
  return sorted[sorted.length - 1]!.value;
}

function pctDrop(latest: number, baseline: number): number {
  if (!Number.isFinite(latest) || !Number.isFinite(baseline) || baseline <= 0) return 0;
  return Math.round(((baseline - latest) / baseline) * 1000) / 10;
}

function parseRipeStatResolutionMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw <= 30 * 86_400 ? raw * 1000 : raw;
  }
  if (typeof raw !== 'string') return null;
  const match = /^(\d+)\s*(s|sec|secs|m|min|mins|h|hr|hrs|hour|hours|d|day|days)?$/i.exec(
    raw.trim(),
  );
  if (!match || !match[1]) return null;
  const qty = Number(match[1]);
  if (!Number.isFinite(qty) || qty <= 0) return null;
  const unit = (match[2] ?? 's').toLowerCase();
  if (unit.startsWith('d')) return qty * 86_400_000;
  if (unit.startsWith('h')) return qty * 3_600_000;
  if (unit.startsWith('m')) return qty * 60_000;
  return qty * 1000;
}

function expandStatObservations(
  entry: RipeStatCountryStatEntry,
  minObservedMs: number | undefined,
  maxObservedMs: number | undefined,
  maxFutureMs?: number,
): Array<{
  observedMs: number;
  observedAt: string;
  rawStartMs: number;
  rawEndMs: number;
  durationMs: number;
  hasSpan: boolean;
  v4: number;
  asns: number;
}> {
  const v4 = entry.v4_prefixes_ris!;
  const asns = entry.asns_ris!;
  const out: Array<{
    observedMs: number;
    observedAt: string;
    rawStartMs: number;
    rawEndMs: number;
    durationMs: number;
    hasSpan: boolean;
    v4: number;
    asns: number;
  }> = [];

  const hasMin = typeof minObservedMs === 'number' && Number.isFinite(minObservedMs);
  const hasMax = typeof maxObservedMs === 'number' && Number.isFinite(maxObservedMs);
  const hasMaxFuture = typeof maxFutureMs === 'number' && Number.isFinite(maxFutureMs);

  const hasTimelineIntervals =
    Array.isArray(entry.timeline) &&
    entry.timeline.length > 0 &&
    entry.timeline.some((iv) => iv && (iv.starttime != null || iv.endtime != null));

  if (hasTimelineIntervals) {
    for (const iv of entry.timeline!) {
      if (!iv || typeof iv !== 'object') continue;
      const hasStart = iv.starttime != null;
      const hasEnd = iv.endtime != null;
      if (!hasStart && !hasEnd) continue;

      const startIso = hasStart ? parseStrictIsoDate(iv.starttime) : null;
      const endIso = hasEnd ? parseStrictIsoDate(iv.endtime) : null;
      if ((hasStart && !startIso) || (hasEnd && !endIso)) continue;

      const startMs = startIso ? Date.parse(startIso) : undefined;
      const endMs = endIso ? Date.parse(endIso) : undefined;
      if (startMs !== undefined && !Number.isFinite(startMs)) continue;
      if (endMs !== undefined && !Number.isFinite(endMs)) continue;
      if (startMs !== undefined && endMs !== undefined && endMs < startMs) continue;

      // Spanned intervals clip to both [minObservedMs, maxObservedMs] while rejecting bogus future endpoints.
      if (startMs !== undefined && endMs !== undefined && endMs > startMs) {
        if (hasMaxFuture && endMs > maxFutureMs!) continue;
        if (hasMin && endMs < minObservedMs!) continue;
        if (hasMax && startMs > maxObservedMs!) continue;
        const clippedStartMs = hasMin ? Math.max(startMs, minObservedMs!) : startMs;
        const clippedEndMs = hasMax ? Math.min(endMs, maxObservedMs!) : endMs;
        if (clippedEndMs < clippedStartMs) continue;
        const durationMs = clippedEndMs - clippedStartMs;
        out.push({
          observedMs: clippedEndMs,
          observedAt: new Date(clippedEndMs).toISOString(),
          rawStartMs: startMs,
          rawEndMs: endMs,
          durationMs,
          hasSpan: durationMs > 0,
          v4,
          asns,
        });
        continue;
      }

      // Point observations require strict inclusion within window bounds.
      const observedAt = (endIso ?? startIso)!;
      const observedMs = (endMs ?? startMs)!;
      if (hasMin && observedMs < minObservedMs!) continue;
      if (hasMax && observedMs > maxObservedMs!) continue;
      if (hasMaxFuture && observedMs > maxFutureMs!) continue;

      out.push({
        observedMs,
        observedAt,
        rawStartMs: observedMs,
        rawEndMs: observedMs,
        durationMs: 0,
        hasSpan: false,
        v4,
        asns,
      });
    }
    return out;
  }

  const fallbackIso = parseStrictIsoDate(entry.stats_date);
  if (!fallbackIso) return out;
  const fallbackMs = Date.parse(fallbackIso);
  if (!Number.isFinite(fallbackMs)) return out;
  if (hasMin && fallbackMs < minObservedMs!) return out;
  if (hasMax && fallbackMs > maxObservedMs!) return out;
  if (hasMaxFuture && fallbackMs > maxFutureMs!) return out;
  out.push({
    observedMs: fallbackMs,
    observedAt: fallbackIso,
    rawStartMs: fallbackMs,
    rawEndMs: fallbackMs,
    durationMs: 0,
    hasSpan: false,
    v4,
    asns,
  });
  return out;
}

export function analyzeCountryRoutingHealth(
  countryCode: string,
  stats: ReadonlyArray<RipeStatCountryStatEntry>,
  options: {
    prefixDropThresholdPct?: number;
    asnDropThresholdPct?: number;
    minObservedMs?: number;
    maxObservedMs?: number;
    maxFutureMs?: number;
    resolution?: string | number;
    priorAnomaly?: {
      anchorMs: number;
      lastObservedMs: number;
      baselineV4: number;
      baselineAsns: number;
    };
    detectProlongedOutage?: boolean;
  } = {},
): CountryRoutingHealth | null {
  const prefixThreshold = options.prefixDropThresholdPct ?? DEFAULT_PREFIX_DROP_THRESHOLD_PCT;
  const asnThreshold = options.asnDropThresholdPct ?? DEFAULT_ASN_DROP_THRESHOLD_PCT;
  const minObservedMs = options.minObservedMs;
  const maxObservedMs = options.maxObservedMs;
  const maxFutureMs = options.maxFutureMs;
  const centroid = resolveCountryCentroid(countryCode);
  if (!centroid) return null;

  const rawList: Array<{
    observedMs: number;
    observedAt: string;
    rawStartMs: number;
    rawEndMs: number;
    durationMs: number;
    hasSpan: boolean;
    v4: number;
    asns: number;
  }> = [];
  for (const s of stats) {
    if (
      !s ||
      typeof s !== 'object' ||
      typeof s.v4_prefixes_ris !== 'number' ||
      !Number.isFinite(s.v4_prefixes_ris) ||
      s.v4_prefixes_ris < 0 ||
      typeof s.asns_ris !== 'number' ||
      !Number.isFinite(s.asns_ris) ||
      s.asns_ris < 0
    ) {
      continue;
    }
    for (const obs of expandStatObservations(s, minObservedMs, maxObservedMs, maxFutureMs)) {
      rawList.push(obs);
    }
  }
  if (rawList.length === 0) return null;

  const chrono = [...rawList].sort(
    (a, b) => a.rawStartMs - b.rawStartMs || a.rawEndMs - b.rawEndMs,
  );
  const hasMin = typeof minObservedMs === 'number' && Number.isFinite(minObservedMs);
  const hasMax = typeof maxObservedMs === 'number' && Number.isFinite(maxObservedMs);
  const anyHasSpan = rawList.some((item) => item.rawEndMs > item.rawStartMs);
  const explicitResMs = parseRipeStatResolutionMs(options.resolution);
  const stepJitterTolMs = (stepMs: number): number =>
    stepMs >= 8 * 3_600_000
      ? Math.min(3_600_000, Math.floor(stepMs * 0.15))
      : Math.min(5 * 60_000, Math.floor(stepMs * 0.1));
  const dividesWithinTol = (durMs: number, stepMs: number): boolean => {
    const tol = stepJitterTolMs(stepMs);
    return durMs >= stepMs - tol && Math.abs(durMs - Math.round(durMs / stepMs) * stepMs) <= tol;
  };
  let sampleStepMs = 1;
  if (anyHasSpan || explicitResMs !== null) {
    if (explicitResMs !== null) {
      sampleStepMs = explicitResMs;
    } else {
      const rawDurs: number[] = [];
      const interGapInfos: Array<{ gap: number; prevDur: number; currDur: number }> = [];
      let minObservedGap = Number.POSITIVE_INFINITY;
      for (let i = 0; i < chrono.length; i++) {
        const rawDur = chrono[i]!.rawEndMs - chrono[i]!.rawStartMs;
        if (rawDur > 0) rawDurs.push(rawDur);
        if (i > 0) {
          const interGap = chrono[i]!.rawStartMs - chrono[i - 1]!.rawEndMs;
          if (interGap > 0) {
            interGapInfos.push({
              gap: interGap,
              prevDur: chrono[i - 1]!.rawEndMs - chrono[i - 1]!.rawStartMs,
              currDur: rawDur,
            });
          }
          const obsGap = chrono[i]!.observedMs - chrono[i - 1]!.observedMs;
          if (obsGap > 0 && obsGap < minObservedGap) minObservedGap = obsGap;
        }
      }
      const snapSubMinuteJitter = (d: number): number => {
        if (d < 50_000) return d;
        const rounded = Math.round(d / 60_000) * 60_000;
        const maxTol = rounded >= 3 * 60_000 ? 20_000 : 10_000;
        const tol = Math.min(maxTol, Math.floor(rounded * 0.1));
        return Math.abs(d - rounded) <= tol ? rounded : d;
      };
      const gcdMinutes = (arr: number[]): number | null => {
        const snapped = arr.map(snapSubMinuteJitter);
        if (snapped.length === 0 || !snapped.every((d) => d % 60_000 === 0)) return null;
        const gcd = (a: number, b: number): number => {
          let x = Math.abs(a);
          let y = Math.abs(b);
          while (y !== 0) {
            const t = x % y;
            x = y;
            y = t;
          }
          return x;
        };
        let stepMinutes = Math.round(snapped[0]! / 60_000);
        for (let i = 1; i < snapped.length; i++) {
          stepMinutes = gcd(stepMinutes, Math.round(snapped[i]! / 60_000));
        }
        return stepMinutes * 60_000;
      };
      const snappedRawDurs = rawDurs.map(snapSubMinuteJitter);
      const coarseGaps = interGapInfos
        .filter((x) => snapSubMinuteJitter(x.gap) >= 30 * 60_000)
        .map((x) => x.gap);
      const snappedCoarseGaps = coarseGaps.map(snapSubMinuteJitter);
      const smallGapInfos = interGapInfos.filter((x) => snapSubMinuteJitter(x.gap) < 15 * 60_000);
      const tinyGapInfos = interGapInfos.filter((x) => snapSubMinuteJitter(x.gap) <= 2 * 60_000);
      const allRawDursAtLeast30m =
        snappedRawDurs.length > 0 && snappedRawDurs.every((d) => d >= 30 * 60_000);
      const hasCoarseRawDur =
        snappedRawDurs.some((d) => d >= 30 * 60_000) &&
        snappedRawDurs.every((d) => d >= 15 * 60_000);
      const rawDurGcd = gcdMinutes(rawDurs);
      const coarseGridCandidates = new Set<number>(snappedCoarseGaps);
      const coarseGapsGcd = gcdMinutes(coarseGaps);
      if (coarseGapsGcd !== null && coarseGapsGcd >= 30 * 60_000) {
        coarseGridCandidates.add(coarseGapsGcd);
      }
      if (
        snappedCoarseGaps.some(
          (g) =>
            g >= 50 * 60_000 && Math.abs(g - Math.round(g / 3_600_000) * 3_600_000) <= 10 * 60_000,
        )
      ) {
        coarseGridCandidates.add(3_600_000);
      }
      const landsOnCoarseGrid = (info: {
        gap: number;
        prevDur: number;
        currDur: number;
      }): boolean => {
        const g = snapSubMinuteJitter(info.gap);
        const p = snapSubMinuteJitter(info.prevDur);
        const c = snapSubMinuteJitter(info.currDur);
        for (const step of coarseGridCandidates) {
          if (g > step / 4) continue;
          if (p > 0 && (p + g) % step === 0 && p % step !== 0) {
            return true;
          }
          if (c > 0 && (g + c) % step === 0 && c % step !== 0) {
            return true;
          }
        }
        return false;
      };
      const gridSmallSet = new Set<(typeof smallGapInfos)[number]>();
      const nonGridSmallInfos: typeof smallGapInfos = [];
      for (const s of smallGapInfos) {
        if (landsOnCoarseGrid(s)) {
          gridSmallSet.add(s);
        } else {
          nonGridSmallInfos.push(s);
        }
      }
      const tinyAllTouchCoarse = tinyGapInfos.every(
        (t) =>
          snapSubMinuteJitter(t.prevDur) >= 30 * 60_000 ||
          snapSubMinuteJitter(t.currDur) >= 30 * 60_000,
      );
      const tinyAllBetweenCoarse = tinyGapInfos.every(
        (t) =>
          snapSubMinuteJitter(t.prevDur) >= 30 * 60_000 &&
          snapSubMinuteJitter(t.currDur) >= 30 * 60_000,
      );
      const smallAllBetweenCoarse = smallGapInfos.every(
        (s) =>
          snapSubMinuteJitter(s.prevDur) >= 30 * 60_000 &&
          snapSubMinuteJitter(s.currDur) >= 30 * 60_000,
      );
      const hasRawDurAtLeast15m = snappedRawDurs.some((d) => d >= 15 * 60_000);
      const maxSnappedCoarseGap = snappedCoarseGaps.reduce((m, g) => (g > m ? g : m), 0);
      const smallGapCounts = new Map<number, number>();
      for (const s of smallGapInfos) {
        const sg = snapSubMinuteJitter(s.gap);
        smallGapCounts.set(sg, (smallGapCounts.get(sg) ?? 0) + 1);
      }
      const sortedNonGridSmallGaps = nonGridSmallInfos
        .map((s) => snapSubMinuteJitter(s.gap))
        .sort((a, b) => a - b);
      const countNonGridWithinMinute = (target: number): number => {
        const loTarget = target - 60_000;
        const hiTarget = target + 60_000;
        let lo = 0;
        let hi = sortedNonGridSmallGaps.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (sortedNonGridSmallGaps[mid]! < loTarget) lo = mid + 1;
          else hi = mid;
        }
        const startIdx = lo;
        lo = startIdx;
        hi = sortedNonGridSmallGaps.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (sortedNonGridSmallGaps[mid]! <= hiTarget) lo = mid + 1;
          else hi = mid;
        }
        return lo - startIdx;
      };
      const distinctSnappedRawDurs = [...new Set(snappedRawDurs)];
      const distinctSnappedCoarseGaps = [...new Set(snappedCoarseGaps)];
      const rawDurExactDivCache = new Map<number, boolean>();
      const allRawDursExactDivisibleBy = (gap: number): boolean => {
        const cached = rawDurExactDivCache.get(gap);
        if (cached !== undefined) return cached;
        const ok = distinctSnappedRawDurs.every((d) => d % gap === 0);
        rawDurExactDivCache.set(gap, ok);
        return ok;
      };
      const coarseGapExactDivCache = new Map<number, boolean>();
      const allCoarseGapsExactDivisibleBy = (gap: number): boolean => {
        const cached = coarseGapExactDivCache.get(gap);
        if (cached !== undefined) return cached;
        const ok = distinctSnappedCoarseGaps.every((g) => g % gap === 0);
        coarseGapExactDivCache.set(gap, ok);
        return ok;
      };
      const rawDurSet = new Set<number>(snappedRawDurs);
      const rawDurTolDivCache = new Map<number, boolean>();
      const allRawDursDivideWithinTol = (step: number): boolean => {
        const cached = rawDurTolDivCache.get(step);
        if (cached !== undefined) return cached;
        const ok = distinctSnappedRawDurs.every((d) => dividesWithinTol(d, step));
        rawDurTolDivCache.set(step, ok);
        return ok;
      };
      const isSupportedCollapseStep = (ms: number): boolean =>
        ms === 15 * 60_000 || ms === 30 * 60_000 || (ms >= 60 * 60_000 && ms % 3_600_000 === 0);
      const isSupportedMergedGap = (ms: number): boolean =>
        ms === 15 * 60_000 || (ms >= 30 * 60_000 && ms % (15 * 60_000) === 0);
      const rawInterGapCounts = new Map<number, number>();
      for (const info of interGapInfos) {
        const sg = snapSubMinuteJitter(info.gap);
        rawInterGapCounts.set(sg, (rawInterGapCounts.get(sg) ?? 0) + 1);
      }
      const rawMultiStepCandidates: number[] = [];
      {
        const seen = new Set<number>();
        const addRawCand = (s: number | null): void => {
          if (
            s !== null &&
            isSupportedCollapseStep(s) &&
            !seen.has(s) &&
            (rawInterGapCounts.get(s) ?? 0) >= 2 &&
            allRawDursDivideWithinTol(s)
          ) {
            seen.add(s);
            rawMultiStepCandidates.push(s);
          }
        };
        for (const g of rawInterGapCounts.keys()) addRawCand(g);
        addRawCand(rawDurGcd);
        addRawCand(coarseGapsGcd);
      }
      const isCorroboratedOffGridPairInRaw = (
        a: { gap: number; prevDur: number; currDur: number },
        b: { gap: number; prevDur: number; currDur: number },
      ): boolean => {
        if (a.currDur !== 0 || b.prevDur !== 0 || snappedRawDurs.length === 0) return false;
        const g1 = snapSubMinuteJitter(a.gap);
        const g2 = snapSubMinuteJitter(b.gap);
        const merged = g1 + g2;
        if (!isSupportedMergedGap(merged)) return false;
        const needCount = g1 === g2 ? 2 : 1;
        if (
          (rawInterGapCounts.get(g1) ?? 0) !== needCount ||
          (rawInterGapCounts.get(g2) ?? 0) !== needCount
        ) {
          return false;
        }
        if (
          isSupportedCollapseStep(merged) &&
          ((rawInterGapCounts.get(merged) ?? 0) >= 1 ||
            rawDurSet.has(merged) ||
            rawDurGcd === merged) &&
          allRawDursDivideWithinTol(merged)
        ) {
          return true;
        }
        if (g1 !== g2) {
          for (const step of rawMultiStepCandidates) {
            if (step < merged && merged % step === 0 && g1 % step !== 0 && g1 % step !== step / 2) {
              return true;
            }
          }
        }
        return false;
      };
      const isBoundaryOffsetGap = (
        info: { gap: number; prevDur: number; currDur: number },
        idx: number,
      ): boolean => {
        const snappedGap = snapSubMinuteJitter(info.gap);
        if (snappedGap >= 15 * 60_000) return false;
        if (
          (idx + 1 < interGapInfos.length &&
            isCorroboratedOffGridPairInRaw(info, interGapInfos[idx + 1]!)) ||
          (idx > 0 && isCorroboratedOffGridPairInRaw(interGapInfos[idx - 1]!, info))
        ) {
          return false;
        }
        if (snappedGap <= 2 * 60_000) {
          if (!allRawDursAtLeast30m) return false;
          if (coarseGaps.length > 0) {
            return tinyGapInfos.length <= coarseGaps.length || tinyAllTouchCoarse;
          }
          return tinyAllBetweenCoarse;
        }
        const sameExactSmallCount = smallGapCounts.get(snappedGap) ?? 0;
        if (
          sameExactSmallCount >= 2 &&
          snappedGap % (5 * 60_000) === 0 &&
          allRawDursExactDivisibleBy(snappedGap) &&
          allCoarseGapsExactDivisibleBy(snappedGap)
        ) {
          return false;
        }
        if (coarseGaps.length > 0 && hasRawDurAtLeast15m) {
          if (gridSmallSet.has(info)) return true;
          if (
            countNonGridWithinMinute(snappedGap) === 1 &&
            snappedGap <= maxSnappedCoarseGap / 4 &&
            (hasCoarseRawDur ||
              snapSubMinuteJitter(info.prevDur) >= 30 * 60_000 ||
              snapSubMinuteJitter(info.currDur) >= 30 * 60_000)
          ) {
            return true;
          }
        }
        if (coarseGaps.length === 0 && rawDurs.length >= 2 && allRawDursAtLeast30m) {
          if (allRawDursExactDivisibleBy(snappedGap) && snappedGap % (5 * 60_000) === 0) {
            return false;
          }
          if (
            snappedGap % (5 * 60_000) !== 0 &&
            rawDurGcd !== null &&
            rawDurGcd >= 30 * 60_000 &&
            snappedGap <= rawDurGcd / 4 &&
            smallAllBetweenCoarse
          ) {
            return true;
          }
          if (smallGapInfos.length === 1 && (rawDurGcd === null || rawDurGcd < 30 * 60_000)) {
            const tryMerge = (dur: number): boolean => {
              if (dur <= 0) return false;
              const idx = rawDurs.indexOf(dur);
              if (idx === -1) return false;
              const merged = rawDurs.map((d, k) => (k === idx ? d + info.gap : d));
              const g = gcdMinutes(merged);
              return g !== null && g >= 30 * 60_000 && snappedGap <= g / 4;
            };
            if (tryMerge(info.prevDur) || tryMerge(info.currDur)) {
              return true;
            }
          }
        }
        return false;
      };
      const keptInterGapInfos = interGapInfos.filter(
        (info, idx) => !isBoundaryOffsetGap(info, idx),
      );
      const keptSnappedGaps = keptInterGapInfos.map((info) => snapSubMinuteJitter(info.gap));
      const totalKeptGaps = keptSnappedGaps.length;
      const gapCounts = new Map<number, number>();
      for (const g of keptSnappedGaps) {
        gapCounts.set(g, (gapCounts.get(g) ?? 0) + 1);
      }
      const totalDivisibleCache = new Map<number, number>();
      const getTotalDivisibleByStep = (step: number): number => {
        const cached = totalDivisibleCache.get(step);
        if (cached !== undefined) return cached;
        let count = 0;
        for (const [g, c] of gapCounts.entries()) {
          if (dividesWithinTol(g, step)) count += c;
        }
        totalDivisibleCache.set(step, count);
        return count;
      };
      const multiStepCandidates: number[] = [];
      {
        const seen = new Set<number>();
        const addCand = (s: number | null): void => {
          if (
            s !== null &&
            isSupportedCollapseStep(s) &&
            !seen.has(s) &&
            (gapCounts.get(s) ?? 0) >= 2 &&
            allRawDursDivideWithinTol(s)
          ) {
            seen.add(s);
            multiStepCandidates.push(s);
          }
        };
        for (const g of gapCounts.keys()) addCand(g);
        addCand(rawDurGcd);
        addCand(coarseGapsGcd);
      }
      const countOtherDivisible = (step: number, g1: number, g2: number): number => {
        let count = getTotalDivisibleByStep(step);
        if (dividesWithinTol(g1, step)) count -= 1;
        if (dividesWithinTol(g2, step)) count -= 1;
        return count;
      };
      const collapsedInterGapInfos: Array<{ gap: number; prevDur: number; currDur: number }> = [];
      for (let i = 0; i < totalKeptGaps; i++) {
        const cur = keptInterGapInfos[i]!;
        const nxt = keptInterGapInfos[i + 1];
        if (nxt && cur.currDur === 0 && nxt.prevDur === 0) {
          const g1 = keptSnappedGaps[i]!;
          const g2 = keptSnappedGaps[i + 1]!;
          const mergedGap = g1 + g2;
          const otherCount = totalKeptGaps - 2;
          let isOffGridSingletonSplit = false;
          if (isSupportedMergedGap(mergedGap) && otherCount >= 1 && snappedRawDurs.length > 0) {
            const otherG1Count = (gapCounts.get(g1) ?? 0) - (g1 === g2 ? 2 : 1);
            const otherG2Count = (gapCounts.get(g2) ?? 0) - (g1 === g2 ? 2 : 1);
            if (otherG1Count === 0 && otherG2Count === 0) {
              // Case A: single-step split (step === mergedGap), supporting exact gap or span-corroborated multiples.
              const exactMergedInOther = gapCounts.get(mergedGap) ?? 0;
              const mayBeSpanCorroborated =
                exactMergedInOther === 0 && (rawDurSet.has(mergedGap) || rawDurGcd === mergedGap);
              let singleStepValid = false;
              if (
                isSupportedCollapseStep(mergedGap) &&
                (exactMergedInOther >= 1 || mayBeSpanCorroborated)
              ) {
                const divisibleOtherCount = countOtherDivisible(mergedGap, g1, g2);
                const stepCorroborated =
                  exactMergedInOther >= 1 ||
                  (mayBeSpanCorroborated && divisibleOtherCount === otherCount);
                singleStepValid =
                  stepCorroborated &&
                  allRawDursDivideWithinTol(mergedGap) &&
                  divisibleOtherCount >= Math.max(1, Math.ceil(otherCount / 2)) &&
                  (otherCount >= 2
                    ? g1 !== g2 ||
                      exactMergedInOther >= 2 ||
                      (otherCount >= 3 && divisibleOtherCount === otherCount)
                    : g1 !== g2 &&
                      cur.prevDur > 0 &&
                      nxt.currDur > 0 &&
                      Math.min(g1, g2) <= mergedGap / 4);
              }
              if (singleStepValid) {
                isOffGridSingletonSplit = true;
              } else if (otherCount >= 2 && g1 !== g2) {
                // Case B: off-grid sample splitting a missing multi-step interval,
                // excluding half-step splits (g1 % step === step / 2) to preserve genuine half-cadence series.
                for (const step of multiStepCandidates) {
                  if (
                    step < mergedGap &&
                    mergedGap % step === 0 &&
                    g1 % step !== 0 &&
                    g1 % step !== step / 2 &&
                    countOtherDivisible(step, g1, g2) === otherCount
                  ) {
                    isOffGridSingletonSplit = true;
                    break;
                  }
                }
              }
            }
          }
          if (isOffGridSingletonSplit) {
            collapsedInterGapInfos.push({
              gap: cur.gap + nxt.gap,
              prevDur: cur.prevDur,
              currDur: nxt.currDur,
            });
            i++;
            continue;
          }
        }
        collapsedInterGapInfos.push(cur);
      }
      const significantInterGaps = collapsedInterGapInfos.map((info) => info.gap);
      const droppedAnyOffsetGap = significantInterGaps.length < interGapInfos.length;
      const sortedInterGaps = [...significantInterGaps].sort((a, b) => a - b);
      const medianInterGap =
        sortedInterGaps.length > 0
          ? sortedInterGaps[Math.floor((sortedInterGaps.length - 1) / 2)]!
          : null;
      const significantRawDurs =
        medianInterGap !== null &&
        snapSubMinuteJitter(medianInterGap) >= 30 * 60_000 &&
        snappedRawDurs.some((d) => d >= 15 * 60_000)
          ? rawDurs.filter((d) => snapSubMinuteJitter(d) >= 15 * 60_000)
          : rawDurs;
      const significantDeltas = [...significantRawDurs, ...significantInterGaps];
      const allGcdMs = gcdMinutes(significantDeltas);
      const sigRawDurGcdMs = gcdMinutes(significantRawDurs);
      let minSigRawDur: number | null = null;
      for (const d of significantRawDurs) {
        if (minSigRawDur === null || d < minSigRawDur) minSigRawDur = d;
      }
      const minInterGap = sortedInterGaps.length > 0 ? sortedInterGaps[0]! : null;
      const maxInterGap =
        sortedInterGaps.length > 0 ? sortedInterGaps[sortedInterGaps.length - 1]! : null;
      const maxInferredStepMs = minInterGap === null ? 3_600_000 : 86_400_000;
      const snappedSigInterGaps = significantInterGaps.map(snapSubMinuteJitter);
      let corroboratedStepMs: number | null = null;
      if (
        allGcdMs !== null &&
        allGcdMs >= 5 * 60_000 &&
        allGcdMs <= maxInferredStepMs &&
        allGcdMs % (5 * 60_000) === 0
      ) {
        const exactHitInfos = collapsedInterGapInfos.filter(
          (info) => snapSubMinuteJitter(info.gap) === allGcdMs,
        );
        const exactHits = exactHitInfos.length;
        const corroboratedByExactHits =
          exactHits >= 2 ||
          (exactHits === 1 && allGcdMs >= 15 * 60_000 && !landsOnCoarseGrid(exactHitInfos[0]!));
        if (
          corroboratedByExactHits &&
          snappedRawDurs.every((d) => d % allGcdMs === 0) &&
          snappedSigInterGaps.every((g) => g % allGcdMs === 0)
        ) {
          corroboratedStepMs = allGcdMs;
        }
      }
      const coarseStep =
        medianInterGap !== null &&
        significantRawDurs.length > 0 &&
        significantRawDurs.every((d) => dividesWithinTol(d, medianInterGap))
          ? medianInterGap
          : maxInterGap !== null &&
              significantRawDurs.length > 0 &&
              significantRawDurs.every((d) => dividesWithinTol(d, maxInterGap)) &&
              sortedInterGaps.filter((g) => dividesWithinTol(g, maxInterGap)).length >=
                Math.ceil(sortedInterGaps.length / 2)
            ? maxInterGap
            : null;
      const medianDividesSpans = coarseStep !== null;
      const hourScaleDeltas = significantDeltas.filter((d) => d >= 50 * 60_000);
      const hasSubHourSignificantDelta =
        significantRawDurs.some((d) => snapSubMinuteJitter(d) < 50 * 60_000) ||
        significantInterGaps.some((g) => {
          const sg = snapSubMinuteJitter(g);
          return sg >= 15 * 60_000 && sg < 50 * 60_000;
        });
      const roundedHourlyGcdMs =
        !hasSubHourSignificantDelta &&
        hourScaleDeltas.length > 0 &&
        hourScaleDeltas.every(
          (d) => Math.abs(d - Math.round(d / 3_600_000) * 3_600_000) <= 10 * 60_000,
        )
          ? gcdMinutes(hourScaleDeltas.map((d) => Math.round(d / 3_600_000) * 3_600_000))
          : null;
      const isTrustableGcd = (gcdMs: number | null): gcdMs is number => {
        if (gcdMs === null) return false;
        if (medianInterGap === null) return gcdMs >= (droppedAnyOffsetGap ? 15 * 60_000 : 60_000);
        if (gcdMs >= medianInterGap / 3) return true;
        if (!medianDividesSpans && gcdMs >= 15 * 60_000) return true;
        return false;
      };
      if (corroboratedStepMs !== null) {
        sampleStepMs = corroboratedStepMs;
      } else if (isTrustableGcd(allGcdMs)) {
        sampleStepMs = Math.max(60_000, Math.min(maxInferredStepMs, allGcdMs));
      } else if (isTrustableGcd(roundedHourlyGcdMs)) {
        sampleStepMs = Math.max(60_000, Math.min(maxInferredStepMs, roundedHourlyGcdMs));
      } else if (
        !medianDividesSpans &&
        sigRawDurGcdMs !== null &&
        sigRawDurGcdMs >= 15 * 60_000 &&
        (medianInterGap === null || sigRawDurGcdMs < medianInterGap)
      ) {
        sampleStepMs = Math.max(60_000, Math.min(maxInferredStepMs, sigRawDurGcdMs));
      } else {
        let baseStep =
          coarseStep ??
          medianInterGap ??
          (Number.isFinite(minObservedGap) ? minObservedGap : 3_600_000);
        if (
          sigRawDurGcdMs !== null &&
          sigRawDurGcdMs >= baseStep * 0.5 &&
          sigRawDurGcdMs <= baseStep
        ) {
          baseStep = sigRawDurGcdMs;
        } else if (
          minSigRawDur !== null &&
          minSigRawDur < baseStep &&
          (medianInterGap === null || minSigRawDur >= baseStep * 0.5)
        ) {
          baseStep = minSigRawDur;
        }
        sampleStepMs = Math.max(60_000, Math.min(maxInferredStepMs, baseStep));
      }
    }
  }

  type GridSegment = {
    startMs: number;
    endMs: number;
    observedEndMs: number;
    sampleCount: number;
    fromSpan: boolean;
    v4: number;
    asns: number;
    seq: number;
  };
  type SpanBlock = { minStart: number; maxEnd: number; items: GridSegment[]; disjoint: boolean };
  const SPAN_BLOCK_SPLIT = 128;
  const jitterTol = anyHasSpan || explicitResMs !== null ? stepJitterTolMs(sampleStepMs) : 0;
  const hasMaxFuture = typeof maxFutureMs === 'number' && Number.isFinite(maxFutureMs);
  const chronoStarts: number[] = [];
  const prefMax1Val: number[] = [];
  const prefMax1Ref: Array<(typeof chrono)[number] | null> = [];
  const prefMax2Val: number[] = [];
  const pointObsMs: number[] = [];
  if (jitterTol > 0) {
    let m1Val = Number.NEGATIVE_INFINITY;
    let m1Ref: (typeof chrono)[number] | null = null;
    let m2Val = Number.NEGATIVE_INFINITY;
    for (const c of chrono) {
      chronoStarts.push(c.rawStartMs);
      const cEndCap = hasMax && maxObservedMs! < c.rawEndMs ? maxObservedMs! : c.rawEndMs;
      if (cEndCap >= m1Val) {
        m2Val = m1Val;
        m1Val = cEndCap;
        m1Ref = c;
      } else if (cEndCap > m2Val) {
        m2Val = cEndCap;
      }
      prefMax1Val.push(m1Val);
      prefMax1Ref.push(m1Ref);
      prefMax2Val.push(m2Val);
      if (c.rawEndMs <= c.rawStartMs) {
        pointObsMs.push(c.observedMs);
      }
    }
    pointObsMs.sort((a, b) => a - b);
  }
  const upperBound = (arr: ReadonlyArray<number>, target: number): number => {
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (arr[mid]! <= target) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const lowerBound = (arr: ReadonlyArray<number>, target: number): number => {
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (arr[mid]! < target) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const isExtCoveredByOther = (
    item: (typeof rawList)[number],
    endCapMs: number,
    extMs: number,
  ): boolean => {
    const hiExt = upperBound(chronoStarts, extMs);
    if (hiExt > 0) {
      const bestOtherEnd =
        prefMax1Ref[hiExt - 1] !== item ? prefMax1Val[hiExt - 1]! : prefMax2Val[hiExt - 1]!;
      if (bestOtherEnd >= extMs) return true;
    }
    const nextStartIdx = upperBound(chronoStarts, endCapMs);
    if (nextStartIdx < chronoStarts.length && chronoStarts[nextStartIdx]! <= extMs + jitterTol) {
      return true;
    }
    const pIdx = lowerBound(pointObsMs, extMs - jitterTol);
    if (pIdx < pointObsMs.length && pointObsMs[pIdx]! <= extMs + jitterTol) {
      return true;
    }
    return false;
  };
  const pointMap = new Map<number, GridSegment>();
  const POINT_BLOCK_SPLIT = 256;
  type PointPhaseBlock = { minT: number; maxT: number; keys: number[] };
  const phasePointBlocks = new Map<number, PointPhaseBlock[]>();
  let minPointMs = Number.POSITIVE_INFINITY;
  let maxPointMs = Number.NEGATIVE_INFINITY;
  const insertPointIndex = (t: number): void => {
    const phase = ((t % sampleStepMs) + sampleStepMs) % sampleStepMs;
    const blocks = phasePointBlocks.get(phase);
    if (!blocks) {
      phasePointBlocks.set(phase, [{ minT: t, maxT: t, keys: [t] }]);
    } else {
      let lo = 0;
      let hi = blocks.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (blocks[mid]!.minT <= t) lo = mid + 1;
        else hi = mid;
      }
      const idx = lo > 0 ? lo - 1 : 0;
      const block = blocks[idx]!;
      const keys = block.keys;
      const pos = lowerBound(keys, t);
      keys.splice(pos, 0, t);
      if (t < block.minT) block.minT = t;
      if (t > block.maxT) block.maxT = t;
      if (keys.length > POINT_BLOCK_SPLIT) {
        const midIdx = keys.length >>> 1;
        const rightKeys = keys.splice(midIdx);
        block.maxT = keys[keys.length - 1]!;
        blocks.splice(idx + 1, 0, {
          minT: rightKeys[0]!,
          maxT: rightKeys[rightKeys.length - 1]!,
          keys: rightKeys,
        });
      }
    }
    if (t < minPointMs) minPointMs = t;
    if (t > maxPointMs) maxPointMs = t;
  };
  const deletePointsInSpan = (startMs: number, endMs: number): void => {
    if (endMs < minPointMs || startMs > maxPointMs) return;
    const phase = ((startMs % sampleStepMs) + sampleStepMs) % sampleStepMs;
    const blocks = phasePointBlocks.get(phase);
    if (!blocks || blocks.length === 0) return;
    let lo = 0;
    let hi = blocks.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (blocks[mid]!.maxT < startMs) lo = mid + 1;
      else hi = mid;
    }
    let emptyStart = -1;
    let emptyCount = 0;
    for (let b = lo; b < blocks.length; b++) {
      const block = blocks[b]!;
      if (block.minT > endMs) break;
      const keys = block.keys;
      if (block.minT >= startMs && block.maxT <= endMs) {
        for (let k = 0; k < keys.length; k++) {
          pointMap.delete(keys[k]!);
        }
        if (emptyStart === -1) emptyStart = b;
        emptyCount += 1;
      } else {
        const kLo = lowerBound(keys, startMs);
        const kHi = upperBound(keys, endMs);
        if (kHi > kLo) {
          for (let k = kLo; k < kHi; k++) {
            pointMap.delete(keys[k]!);
          }
          keys.splice(kLo, kHi - kLo);
          if (keys.length === 0) {
            if (emptyStart === -1) emptyStart = b;
            emptyCount += 1;
          } else {
            block.minT = keys[0]!;
            block.maxT = keys[keys.length - 1]!;
          }
        }
      }
    }
    if (emptyCount > 0) {
      blocks.splice(emptyStart, emptyCount);
    }
    if (blocks.length === 0) {
      phasePointBlocks.delete(phase);
    }
    if (pointMap.size === 0) {
      minPointMs = Number.POSITIVE_INFINITY;
      maxPointMs = Number.NEGATIVE_INFINITY;
    }
  };
  const spanBlocks: SpanBlock[] = [];
  let blockTreeSize = 0;
  let blockTreeMaxEnd: number[] = [];
  let blockTreeDirty = false;
  const rebuildBlockTree = (): void => {
    const n = spanBlocks.length;
    if (n === 0) {
      blockTreeSize = 0;
      blockTreeMaxEnd = [];
      blockTreeDirty = false;
      return;
    }
    let size = 1;
    while (size < n) size <<= 1;
    blockTreeSize = size;
    blockTreeMaxEnd = new Array<number>(size * 2).fill(Number.NEGATIVE_INFINITY);
    for (let i = 0; i < n; i++) {
      blockTreeMaxEnd[size + i] = spanBlocks[i]!.maxEnd;
    }
    for (let i = size - 1; i >= 1; i--) {
      const l = blockTreeMaxEnd[i << 1]!;
      const r = blockTreeMaxEnd[(i << 1) | 1]!;
      blockTreeMaxEnd[i] = l >= r ? l : r;
    }
    blockTreeDirty = false;
  };
  const updateBlockTreeLeaf = (b: number): void => {
    if (blockTreeDirty || b < 0 || b >= blockTreeSize) {
      blockTreeDirty = true;
      return;
    }
    let pos = blockTreeSize + b;
    blockTreeMaxEnd[pos] = spanBlocks[b]!.maxEnd;
    while (pos > 1) {
      const parent = pos >>> 1;
      const l = blockTreeMaxEnd[parent << 1]!;
      const r = blockTreeMaxEnd[(parent << 1) | 1]!;
      const next = l >= r ? l : r;
      if (blockTreeMaxEnd[parent] === next) break;
      blockTreeMaxEnd[parent] = next;
      pos = parent;
    }
  };
  const collectOverlappingBlocks = (maxBlockIdx: number, startMs: number): number[] => {
    if (maxBlockIdx < 0 || spanBlocks.length === 0) return [];
    if (blockTreeDirty) rebuildBlockTree();
    const out: number[] = [];
    const visit = (node: number, l: number, r: number): void => {
      if (l > maxBlockIdx || blockTreeMaxEnd[node]! < startMs) return;
      if (l === r) {
        if (l < spanBlocks.length) out.push(l);
        return;
      }
      const mid = (l + r) >>> 1;
      visit((node << 1) | 1, mid + 1, r);
      visit(node << 1, l, mid);
    };
    visit(1, 0, blockTreeSize - 1);
    return out;
  };
  const checkDisjoint = (items: ReadonlyArray<GridSegment>): boolean => {
    for (let i = 1; i < items.length; i++) {
      if (items[i]!.startMs <= items[i - 1]!.endMs) return false;
    }
    return true;
  };
  const recomputeBlockBounds = (block: SpanBlock): void => {
    let minS = Number.POSITIVE_INFINITY;
    let maxE = Number.NEGATIVE_INFINITY;
    for (const part of block.items) {
      if (part.startMs < minS) minS = part.startMs;
      if (part.endMs > maxE) maxE = part.endMs;
    }
    block.minStart = minS;
    block.maxEnd = maxE;
  };
  const bubbleBlockRight = (startIdx: number): void => {
    let pos = startIdx;
    let moved = false;
    while (
      pos + 1 < spanBlocks.length &&
      spanBlocks[pos]!.minStart > spanBlocks[pos + 1]!.minStart
    ) {
      const tmp = spanBlocks[pos]!;
      spanBlocks[pos] = spanBlocks[pos + 1]!;
      spanBlocks[pos + 1] = tmp;
      pos++;
      moved = true;
    }
    if (moved) blockTreeDirty = true;
  };
  const upperBoundBlockMinStart = (target: number): number => {
    let lo = 0;
    let hi = spanBlocks.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (spanBlocks[mid]!.minStart <= target) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const splitOversizedBlock = (blockIdx: number): void => {
    const block = spanBlocks[blockIdx]!;
    if (block.items.length <= SPAN_BLOCK_SPLIT) return;
    block.items.sort((a, b) => a.startMs - b.startMs);
    const midIdx = block.items.length >>> 1;
    const rightItems = block.items.splice(midIdx);
    const rightBlock: SpanBlock = {
      minStart: 0,
      maxEnd: 0,
      items: rightItems,
      disjoint: checkDisjoint(rightItems),
    };
    block.disjoint = checkDisjoint(block.items);
    recomputeBlockBounds(block);
    recomputeBlockBounds(rightBlock);
    spanBlocks.splice(blockIdx + 1, 0, rightBlock);
    blockTreeDirty = true;
    bubbleBlockRight(blockIdx + 1);
  };
  const insertSpan = (seg: GridSegment): void => {
    if (spanBlocks.length === 0) {
      spanBlocks.push({ minStart: seg.startMs, maxEnd: seg.endMs, items: [seg], disjoint: true });
      blockTreeDirty = true;
      return;
    }
    const lo = upperBoundBlockMinStart(seg.startMs);
    const idx = lo > 0 ? lo - 1 : 0;
    const block = spanBlocks[idx]!;
    const prevMaxEnd = block.maxEnd;
    if (block.disjoint) {
      if (seg.startMs > block.maxEnd) {
        block.items.push(seg);
        block.maxEnd = seg.endMs;
      } else if (seg.endMs < block.minStart) {
        block.items.unshift(seg);
        block.minStart = seg.startMs;
      } else {
        let ilo = 0;
        let ihi = block.items.length;
        while (ilo < ihi) {
          const mid = (ilo + ihi) >>> 1;
          if (block.items[mid]!.startMs <= seg.startMs) ilo = mid + 1;
          else ihi = mid;
        }
        const canInsertDisjoint =
          (ilo === 0 || block.items[ilo - 1]!.endMs < seg.startMs) &&
          (ilo === block.items.length || seg.endMs < block.items[ilo]!.startMs);
        if (canInsertDisjoint) {
          block.items.splice(ilo, 0, seg);
        } else {
          block.disjoint = false;
          block.items.push(seg);
        }
        if (seg.startMs < block.minStart) block.minStart = seg.startMs;
        if (seg.endMs > block.maxEnd) block.maxEnd = seg.endMs;
      }
    } else {
      block.items.push(seg);
      if (seg.startMs < block.minStart) block.minStart = seg.startMs;
      if (seg.endMs > block.maxEnd) block.maxEnd = seg.endMs;
    }
    if (block.maxEnd !== prevMaxEnd) updateBlockTreeLeaf(idx);
    splitOversizedBlock(idx);
  };
  let nextSeq = 0;
  for (const item of rawList) {
    let seg: GridSegment | null = null;
    if (item.rawEndMs <= item.rawStartMs) {
      seg = {
        startMs: item.observedMs,
        endMs: item.observedMs,
        observedEndMs: item.observedMs,
        sampleCount: 1,
        fromSpan: false,
        v4: item.v4,
        asns: item.asns,
        seq: nextSeq++,
      };
    } else {
      const kMin =
        hasMin && minObservedMs! > item.rawStartMs
          ? Math.ceil((minObservedMs! - item.rawStartMs) / sampleStepMs)
          : 0;
      const isRightClipped = hasMax && maxObservedMs! < item.rawEndMs;
      const endCapMs = isRightClipped ? maxObservedMs! : item.rawEndMs;
      const rawKMax = Math.floor((endCapMs - item.rawStartMs) / sampleStepMs);
      let kMax = rawKMax;
      if (!isRightClipped && jitterTol > 0) {
        const extMs = item.rawStartMs + (rawKMax + 1) * sampleStepMs;
        const withinTolerance = extMs <= endCapMs + jitterTol;
        const withinMax = !hasMax || extMs <= maxObservedMs!;
        const withinFuture = !hasMaxFuture || extMs <= maxFutureMs!;
        if (withinTolerance && withinMax && withinFuture) {
          if (!isExtCoveredByOther(item, endCapMs, extMs)) {
            kMax = rawKMax + 1;
          }
        }
      }
      if (kMax < kMin) continue;
      const sampleCount = kMax - kMin + 1;
      const firstMs = item.rawStartMs + kMin * sampleStepMs;
      const lastMs = item.rawStartMs + kMax * sampleStepMs;
      seg = {
        startMs: firstMs,
        endMs: lastMs,
        observedEndMs: endCapMs,
        sampleCount,
        fromSpan: sampleCount >= 2,
        v4: item.v4,
        asns: item.asns,
        seq: nextSeq++,
      };
    }
    if (!seg) continue;
    // Last-write-wins overlap subtraction so overlapping intervals never double-count grid samples.
    if (!seg.fromSpan) {
      if (!pointMap.has(seg.startMs)) {
        insertPointIndex(seg.startMs);
      }
      pointMap.set(seg.startMs, seg);
    } else if (pointMap.size > 0) {
      deletePointsInSpan(seg.startMs, seg.endMs);
    }
    const maxBlockIdx = upperBoundBlockMinStart(seg.endMs) - 1;
    const hitBlocks = collectOverlappingBlocks(maxBlockIdx, seg.startMs);
    for (let hi = 0; hi < hitBlocks.length; hi++) {
      const b = hitBlocks[hi]!;
      const block = spanBlocks[b]!;
      if (block.maxEnd < seg.startMs || block.minStart > seg.endMs) continue;
      if (block.disjoint) {
        const items = block.items;
        let hitLo = 0;
        let hiLo = items.length;
        while (hitLo < hiLo) {
          const mid = (hitLo + hiLo) >>> 1;
          if (items[mid]!.endMs < seg.startMs) hitLo = mid + 1;
          else hiLo = mid;
        }
        let hitHi = hitLo;
        let hiHi = items.length;
        while (hitHi < hiHi) {
          const mid = (hitHi + hiHi) >>> 1;
          if (items[mid]!.startMs <= seg.endMs) hitHi = mid + 1;
          else hiHi = mid;
        }
        if (hitLo >= hitHi) continue;
        let changed = false;
        const replacements: GridSegment[] = [];
        for (let k = hitLo; k < hitHi; k++) {
          const ex = items[k]!;
          const pairTol = ex.fromSpan && seg.fromSpan ? jitterTol : 0;
          const phaseOffset =
            (((ex.startMs - seg.startMs) % sampleStepMs) + sampleStepMs) % sampleStepMs;
          const phaseDist = Math.min(phaseOffset, sampleStepMs - phaseOffset);
          if (phaseDist > pairTol) {
            replacements.push(ex);
            continue;
          }
          changed = true;
          if (ex.sampleCount === 1) continue;
          const exMaxK = ex.sampleCount - 1;
          const kLeft = Math.floor((seg.startMs - pairTol - 1 - ex.startMs) / sampleStepMs);
          if (kLeft >= 0) {
            const count = Math.min(kLeft, exMaxK) + 1;
            const leftEndMs = ex.startMs + (count - 1) * sampleStepMs;
            replacements.push({
              startMs: ex.startMs,
              endMs: leftEndMs,
              observedEndMs: leftEndMs,
              sampleCount: count,
              fromSpan: ex.fromSpan,
              v4: ex.v4,
              asns: ex.asns,
              seq: ex.seq,
            });
          }
          const kRight = Math.ceil((seg.endMs + pairTol + 1 - ex.startMs) / sampleStepMs);
          if (kRight <= exMaxK) {
            const count = exMaxK - kRight + 1;
            replacements.push({
              startMs: ex.startMs + kRight * sampleStepMs,
              endMs: ex.endMs,
              observedEndMs: ex.observedEndMs,
              sampleCount: count,
              fromSpan: ex.fromSpan,
              v4: ex.v4,
              asns: ex.asns,
              seq: ex.seq,
            });
          }
        }
        if (changed) {
          const prevMinStart = block.minStart;
          const prevMaxEnd = block.maxEnd;
          items.splice(hitLo, hitHi - hitLo, ...replacements);
          if (items.length === 0) {
            spanBlocks.splice(b, 1);
            blockTreeDirty = true;
          } else {
            block.minStart = items[0]!.startMs;
            block.maxEnd = items[items.length - 1]!.endMs;
            if (block.maxEnd !== prevMaxEnd) updateBlockTreeLeaf(b);
            if (block.minStart > prevMinStart) bubbleBlockRight(b);
            if (items.length > SPAN_BLOCK_SPLIT) {
              splitOversizedBlock(b);
            }
          }
        }
        continue;
      }
      let changed = false;
      const updated: GridSegment[] = [];
      for (const ex of block.items) {
        const intervalsOverlap = ex.startMs <= seg.endMs && seg.startMs <= ex.endMs;
        const pairTol = ex.fromSpan && seg.fromSpan && intervalsOverlap ? jitterTol : 0;
        const phaseOffset =
          (((ex.startMs - seg.startMs) % sampleStepMs) + sampleStepMs) % sampleStepMs;
        const phaseDist = Math.min(phaseOffset, sampleStepMs - phaseOffset);
        if (
          ex.endMs < seg.startMs - pairTol ||
          ex.startMs > seg.endMs + pairTol ||
          phaseDist > pairTol
        ) {
          updated.push(ex);
          continue;
        }
        changed = true;
        if (ex.sampleCount === 1) continue;
        const exMaxK = ex.sampleCount - 1;
        const kLeft = Math.floor((seg.startMs - pairTol - 1 - ex.startMs) / sampleStepMs);
        if (kLeft >= 0) {
          const count = Math.min(kLeft, exMaxK) + 1;
          const leftEndMs = ex.startMs + (count - 1) * sampleStepMs;
          updated.push({
            startMs: ex.startMs,
            endMs: leftEndMs,
            observedEndMs: leftEndMs,
            sampleCount: count,
            fromSpan: ex.fromSpan,
            v4: ex.v4,
            asns: ex.asns,
            seq: ex.seq,
          });
        }
        const kRight = Math.ceil((seg.endMs + pairTol + 1 - ex.startMs) / sampleStepMs);
        if (kRight <= exMaxK) {
          const count = exMaxK - kRight + 1;
          updated.push({
            startMs: ex.startMs + kRight * sampleStepMs,
            endMs: ex.endMs,
            observedEndMs: ex.observedEndMs,
            sampleCount: count,
            fromSpan: ex.fromSpan,
            v4: ex.v4,
            asns: ex.asns,
            seq: ex.seq,
          });
        }
      }
      if (changed) {
        if (updated.length === 0) {
          spanBlocks.splice(b, 1);
          blockTreeDirty = true;
        } else {
          const prevMinStart = block.minStart;
          const prevMaxEnd = block.maxEnd;
          block.items = updated;
          recomputeBlockBounds(block);
          if (block.maxEnd !== prevMaxEnd) updateBlockTreeLeaf(b);
          if (block.minStart > prevMinStart) bubbleBlockRight(b);
          splitOversizedBlock(b);
        }
      }
    }
    if (seg.fromSpan) {
      insertSpan(seg);
    }
  }
  const activeSegments: GridSegment[] = Array.from(pointMap.values());
  for (const block of spanBlocks) {
    for (const part of block.items) activeSegments.push(part);
  }
  activeSegments.sort(
    (a, b) => a.observedEndMs - b.observedEndMs || a.endMs - b.endMs || a.seq - b.seq,
  );
  if (activeSegments.length === 0) return null;

  const totalSamples = activeSegments.reduce((sum, item) => sum + item.sampleCount, 0);
  if (totalSamples < 2) return null;

  const latestItem = activeSegments[activeSegments.length - 1]!;
  const latestObservedAt = new Date(latestItem.observedEndMs).toISOString();
  const buildBaselineEntries = (pick: (item: GridSegment) => number) => {
    if (totalSamples < 4 || activeSegments.length === 1) {
      return activeSegments.map((item) => ({ value: pick(item), weight: item.sampleCount }));
    }
    const entries = activeSegments
      .slice(0, -1)
      .map((item) => ({ value: pick(item), weight: item.sampleCount }));
    const latestExcessWeight = latestItem.sampleCount - 1;
    if (latestExcessWeight > 0) {
      entries.push({ value: pick(latestItem), weight: latestExcessWeight });
    }
    return entries;
  };
  const rollingBaselineV4 = weightedMedian(buildBaselineEntries((item) => item.v4));
  const rollingBaselineAsns = weightedMedian(buildBaselineEntries((item) => item.asns));

  const latestV4Prefixes = latestItem.v4;
  const latestAsns = latestItem.asns;
  const prefixExit = prefixThreshold * 0.6;
  const asnExit = asnThreshold * 0.6;
  let baselineV4Prefixes = rollingBaselineV4;
  let baselineAsns = rollingBaselineAsns;
  let prefixDropPct = pctDrop(latestV4Prefixes, baselineV4Prefixes);
  let asnDropPct = pctDrop(latestAsns, baselineAsns);
  let isAnomaly = prefixDropPct >= prefixThreshold || asnDropPct >= asnThreshold;
  let anomalyStartedAt: string | undefined;
  let priorAnchorContinuous = false;

  const prior = options.priorAnomaly;
  const firstSeg = activeSegments[0];
  if (prior && firstSeg) {
    const priorAgeMs = latestItem.observedEndMs - prior.anchorMs;
    const overlapsPrior =
      priorAgeMs >= 0 &&
      priorAgeMs <= MAX_PRIOR_ANOMALY_PIN_MS &&
      firstSeg.startMs <= prior.lastObservedMs &&
      latestItem.observedEndMs >= prior.anchorMs;
    if (overlapsPrior) {
      const refV4 = Math.max(rollingBaselineV4, prior.baselineV4);
      const refAsns = Math.max(rollingBaselineAsns, prior.baselineAsns);
      const hasInterveningHealthy = activeSegments
        .slice(0, -1)
        .some(
          (seg) =>
            seg.observedEndMs >= prior.anchorMs &&
            pctDrop(seg.v4, refV4) < prefixExit &&
            pctDrop(seg.asns, refAsns) < asnExit,
        );
      const latestStillDepressed =
        pctDrop(latestV4Prefixes, refV4) >= prefixExit || pctDrop(latestAsns, refAsns) >= asnExit;
      if (!hasInterveningHealthy && latestStillDepressed) {
        baselineV4Prefixes = refV4;
        baselineAsns = refAsns;
        prefixDropPct = pctDrop(latestV4Prefixes, baselineV4Prefixes);
        asnDropPct = pctDrop(latestAsns, baselineAsns);
        isAnomaly = true;
        priorAnchorContinuous = true;
        anomalyStartedAt = new Date(prior.anchorMs).toISOString();
      }
    }
  }

  const windowSpanMs = firstSeg ? latestItem.observedEndMs - firstSeg.startMs : 0;
  if (
    options.detectProlongedOutage === true &&
    !priorAnchorContinuous &&
    !isAnomaly &&
    totalSamples >= 8 &&
    activeSegments.length >= 2 &&
    windowSpanMs >= 48 * 60 * 60 * 1000
  ) {
    // Coalesce contiguous identical (v4, asns) segments so expanded vs compressed inputs match identically.
    const mergedSegments: GridSegment[] = [];
    for (const seg of activeSegments) {
      const prev = mergedSegments[mergedSegments.length - 1];
      if (prev && prev.v4 === seg.v4 && prev.asns === seg.asns) {
        mergedSegments[mergedSegments.length - 1] = {
          ...prev,
          endMs: Math.max(prev.endMs, seg.endMs),
          observedEndMs: Math.max(prev.observedEndMs, seg.observedEndMs),
          sampleCount: prev.sampleCount + seg.sampleCount,
        };
      } else {
        mergedSegments.push(seg);
      }
    }
    const mergedFirst = mergedSegments[0];
    if (mergedSegments.length >= 2 && mergedFirst) {
      const weightedPrefixMedian = (targetWeight: number): { v4: number; asns: number } => {
        const v4Entries: Array<{ value: number; weight: number }> = [];
        const asnEntries: Array<{ value: number; weight: number }> = [];
        let accum = 0;
        for (const s of mergedSegments) {
          const take = Math.min(s.sampleCount, targetWeight - accum);
          if (take <= 0) break;
          v4Entries.push({ value: s.v4, weight: take });
          asnEntries.push({ value: s.asns, weight: take });
          accum += take;
          if (accum >= targetWeight) break;
        }
        return {
          v4: weightedMedian(v4Entries),
          asns: weightedMedian(asnEntries),
        };
      };

      const minPreWeight = Math.max(2, Math.ceil(totalSamples * 0.15));
      const earlyOpeningWeight = Math.max(2, Math.min(minPreWeight, Math.ceil(totalSamples * 0.1)));
      const earlyBase = weightedPrefixMedian(earlyOpeningWeight);
      const openingBase = weightedPrefixMedian(minPreWeight);
      const dropsBelowEarly =
        pctDrop(latestV4Prefixes, earlyBase.v4) >= prefixThreshold ||
        pctDrop(latestAsns, earlyBase.asns) >= asnThreshold;
      const dropsBelowOpening =
        pctDrop(latestV4Prefixes, openingBase.v4) >= prefixThreshold ||
        pctDrop(latestAsns, openingBase.asns) >= asnThreshold;

      if (dropsBelowEarly && dropsBelowOpening) {
        const prefixWeights: number[] = new Array(mergedSegments.length + 1).fill(0);
        for (let i = 0; i < mergedSegments.length; i += 1) {
          prefixWeights[i + 1] = prefixWeights[i]! + mergedSegments[i]!.sampleCount;
        }
        const candidates: Array<{ idx: number; dropScore: number }> = [];
        for (let i = 1; i < mergedSegments.length; i += 1) {
          if (prefixWeights[i]! < minPreWeight) continue;
          const prev = mergedSegments[i - 1]!;
          const curr = mergedSegments[i]!;
          if (curr.v4 >= prev.v4 && curr.asns >= prev.asns) continue;
          const preSpanMs = curr.startMs - mergedFirst.startMs;
          const outageSpanMs = latestItem.observedEndMs - curr.startMs;
          if (preSpanMs < 18 * 60 * 60 * 1000 || outageSpanMs < 24 * 60 * 60 * 1000) continue;
          const dropScore = Math.max(pctDrop(curr.v4, prev.v4), pctDrop(curr.asns, prev.asns));
          candidates.push({ idx: i, dropScore });
        }
        let candidateSplits: number[];
        if (candidates.length <= 256) {
          candidateSplits = candidates.map((c) => c.idx);
        } else {
          const minSigDrop = Math.min(prefixExit, asnExit) * 0.5;
          const sig = candidates.filter((c) => c.dropScore >= minSigDrop);
          sig.sort((a, b) => b.dropScore - a.dropScore || a.idx - b.idx);
          const selected = new Set<number>();
          for (const c of sig) {
            if (selected.size >= 192) break;
            selected.add(c.idx);
          }
          const remainingSlots = 256 - selected.size;
          if (remainingSlots > 0) {
            const stride = (candidates.length - 1) / Math.max(1, remainingSlots - 1);
            for (let slot = 0; slot < remainingSlots && selected.size < 256; slot += 1) {
              const pos = Math.min(candidates.length - 1, Math.round(slot * stride));
              selected.add(candidates[pos]!.idx);
            }
            for (const c of candidates) {
              if (selected.size >= 256) break;
              selected.add(c.idx);
            }
          }
          candidateSplits = Array.from(selected).sort((a, b) => a - b);
        }
        for (const splitIdx of candidateSplits) {
          const preSegments = mergedSegments.slice(0, splitIdx);
          const preV4 = weightedMedian(
            preSegments.map((s) => ({ value: s.v4, weight: s.sampleCount })),
          );
          const preAsns = weightedMedian(
            preSegments.map((s) => ({ value: s.asns, weight: s.sampleCount })),
          );
          if (
            pctDrop(latestV4Prefixes, preV4) < prefixThreshold &&
            pctDrop(latestAsns, preAsns) < asnThreshold
          ) {
            continue;
          }
          const prevSeg = mergedSegments[splitIdx - 1]!;
          if (
            pctDrop(prevSeg.v4, preV4) >= prefixThreshold ||
            pctDrop(prevSeg.asns, preAsns) >= asnThreshold
          ) {
            continue;
          }
          const onsetSeg = mergedSegments[splitIdx]!;
          if (
            pctDrop(onsetSeg.v4, preV4) < prefixThreshold &&
            pctDrop(onsetSeg.asns, preAsns) < asnThreshold
          ) {
            continue;
          }
          let allDepressed = true;
          for (let j = splitIdx; j < mergedSegments.length; j += 1) {
            const seg = mergedSegments[j]!;
            if (pctDrop(seg.v4, preV4) < prefixExit && pctDrop(seg.asns, preAsns) < asnExit) {
              allDepressed = false;
              break;
            }
          }
          if (allDepressed) {
            baselineV4Prefixes = preV4;
            baselineAsns = preAsns;
            prefixDropPct = pctDrop(latestV4Prefixes, baselineV4Prefixes);
            asnDropPct = pctDrop(latestAsns, baselineAsns);
            isAnomaly = true;
            anomalyStartedAt = new Date(onsetSeg.startMs).toISOString();
            break;
          }
        }
      }
    }
  }

  if (isAnomaly && !anomalyStartedAt) {
    let earliestTriggerIdx = activeSegments.length - 1;
    let scanIdx = activeSegments.length - 1;
    while (scanIdx > 0) {
      const prevSeg = activeSegments[scanIdx - 1]!;
      const prevPrefixDrop = pctDrop(prevSeg.v4, baselineV4Prefixes);
      const prevAsnDrop = pctDrop(prevSeg.asns, baselineAsns);
      if (prevPrefixDrop >= prefixExit || prevAsnDrop >= asnExit) {
        scanIdx -= 1;
        if (prevPrefixDrop >= prefixThreshold || prevAsnDrop >= asnThreshold) {
          earliestTriggerIdx = scanIdx;
        }
      } else {
        break;
      }
    }
    if (scanIdx > 0 && earliestTriggerIdx > scanIdx) {
      const preSegments = activeSegments.slice(0, scanIdx);
      const preOutageV4 = weightedMedian(
        preSegments.map((item) => ({ value: item.v4, weight: item.sampleCount })),
      );
      const preOutageAsns = weightedMedian(
        preSegments.map((item) => ({ value: item.asns, weight: item.sampleCount })),
      );
      for (let idx = scanIdx; idx < earliestTriggerIdx; idx += 1) {
        const seg = activeSegments[idx]!;
        if (
          pctDrop(seg.v4, preOutageV4) >= prefixThreshold ||
          pctDrop(seg.asns, preOutageAsns) >= asnThreshold
        ) {
          earliestTriggerIdx = idx;
          break;
        }
      }
    }
    anomalyStartedAt = new Date(activeSegments[earliestTriggerIdx]!.startMs).toISOString();
  }

  return {
    countryCode: centroid.code,
    countryName: centroid.name,
    sampleCount: activeSegments.length,
    latestObservedAt,
    latestV4Prefixes,
    baselineV4Prefixes,
    prefixDropPct,
    latestAsns,
    baselineAsns,
    asnDropPct,
    isAnomaly,
    ...(anomalyStartedAt ? { anomalyStartedAt } : {}),
    ...(priorAnchorContinuous ? { priorAnchorContinuous: true } : {}),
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
  const anchorIso = health.anomalyStartedAt ?? health.latestObservedAt;
  const anchorSec = Math.floor(Date.parse(anchorIso) / 1000);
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
    id: `ripestat-country-${health.countryCode}-${anchorSec}`,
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
      anomalyStartedAt: anchorIso,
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

interface ResolvedRipeStatWindow {
  effectiveStartMs: number;
  startIso: string;
  endIso: string | null;
  cacheStart: string;
  cacheEnd: string;
  maxObservedMs: number;
}

function resolveRipeStatCountryWindow(
  rawStart: string | undefined,
  rawEnd: string | undefined,
  nowMs: number,
  defaultWindowDays = 7,
): ResolvedRipeStatWindow | null {
  const parsedStart = rawStart ? Date.parse(rawStart) : Number.NaN;
  const parsedEnd = rawEnd ? Date.parse(rawEnd) : Number.NaN;
  const hasExplicitStart = Number.isFinite(parsedStart);
  const hasExplicitEnd = Number.isFinite(parsedEnd);
  if (
    (hasExplicitStart && hasExplicitEnd && parsedStart > parsedEnd) ||
    (hasExplicitStart && parsedStart > nowMs)
  ) {
    return null;
  }
  const effectiveEndMs = hasExplicitEnd ? parsedEnd : nowMs;
  const effectiveStartMs = hasExplicitStart
    ? parsedStart
    : effectiveEndMs - defaultWindowDays * 24 * 60 * 60 * 1000;
  const startIso = new Date(effectiveStartMs).toISOString().slice(0, 19);
  const endIso = hasExplicitEnd ? new Date(effectiveEndMs).toISOString().slice(0, 19) : null;
  const cacheStart = hasExplicitStart ? startIso : startIso.slice(0, 13);
  const cacheEnd = endIso ?? 'now';
  const maxObservedMs = hasExplicitEnd
    ? Math.min(effectiveEndMs, nowMs + 5 * 60 * 1000)
    : nowMs + 5 * 60 * 1000;
  return { effectiveStartMs, startIso, endIso, cacheStart, cacheEnd, maxObservedMs };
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
  private nextWatchlistCountry: string | null = null;
  private nextWatchlistIndex = 0;
  private readonly activeAnomalyAnchorByCountry = new Map<
    string,
    {
      anchorIso: string;
      anchorMs: number;
      lastObservedMs: number;
      baselineV4: number;
      baselineAsns: number;
    }
  >();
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
    const window = resolveRipeStatCountryWindow(params.startDate, params.endDate, nowMs);
    if (!window) {
      return [];
    }
    const { effectiveStartMs, startIso, endIso, cacheStart, cacheEnd, maxObservedMs } = window;
    const countries = this.getWatchlist().slice(0, MAX_WATCHLIST_COUNTRIES);
    let startIdx = 0;
    if (countries.length > 0) {
      const savedIdx = this.nextWatchlistCountry
        ? countries.indexOf(this.nextWatchlistCountry)
        : -1;
      startIdx = savedIdx >= 0 ? savedIdx : this.nextWatchlistIndex % countries.length;
    }
    const orderedCountries =
      startIdx > 0 ? [...countries.slice(startIdx), ...countries.slice(0, startIdx)] : countries;
    const out: ExternalSignal[] = [];
    let succeeded = 0;
    let failed = 0;
    let completedCount = 0;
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
      for (let i = 0; i < orderedCountries.length; i += 1) {
        const countryCode = orderedCountries[i]!;
        if (params.signal?.aborted || pollController.signal.aborted) {
          aborted = true;
          break;
        }
        const url = new URL(`${RIPESTAT_BASE}/country-routing-stats/data.json`);
        url.searchParams.set('resource', countryCode);
        url.searchParams.set('starttime', startIso);
        if (endIso) {
          url.searchParams.set('endtime', endIso);
        }
        url.searchParams.set('sourceapp', SOURCE_APP);

        try {
          const payload = await this.http.getJson<RipeStatEnvelope<RipeStatCountryRoutingData>>({
            platform: 'ripestat',
            url: url.toString(),
            cacheKey: `ripestat:country-stats:${countryCode}:${cacheStart}:${cacheEnd}`,
            cacheTtlMs: COUNTRY_STATS_CACHE_TTL_MS,
            signal: pollController.signal,
            validate: (p) => {
              assertRipeStatOk(p, `country-routing-stats:${countryCode}`);
              assertRipeStatCountryResourceMatch(
                p.data?.resource,
                countryCode,
                `country-routing-stats:${countryCode}`,
              );
              assertRipeStatCountryStatsArray(
                p.data?.stats,
                `country-routing-stats:${countryCode}`,
              );
            },
          });
          succeeded += 1;
          completedCount = i + 1;
          const stats = payload.data?.stats;
          if (!Array.isArray(stats)) continue;
          const prior = this.activeAnomalyAnchorByCountry.get(countryCode);
          const health = analyzeCountryRoutingHealth(countryCode, stats, {
            minObservedMs: effectiveStartMs,
            maxObservedMs,
            maxFutureMs: nowMs + 5 * 60 * 1000,
            resolution: payload.data?.resolution,
            detectProlongedOutage: true,
            ...(prior && maxObservedMs >= prior.anchorMs ? { priorAnomaly: prior } : {}),
          });
          if (health?.isAnomaly) {
            const latestMs = Date.parse(health.latestObservedAt);
            const startIso = health.anomalyStartedAt ?? health.latestObservedAt;
            const startMs = Date.parse(startIso);
            if (health.priorAnchorContinuous && prior) {
              if (Number.isFinite(latestMs)) {
                prior.lastObservedMs = Math.max(prior.lastObservedMs, latestMs);
              }
            } else if (
              (!prior || (Number.isFinite(latestMs) && latestMs >= prior.anchorMs)) &&
              Number.isFinite(startMs) &&
              Number.isFinite(latestMs)
            ) {
              this.activeAnomalyAnchorByCountry.set(countryCode, {
                anchorIso: startIso,
                anchorMs: startMs,
                lastObservedMs: latestMs,
                baselineV4: health.baselineV4Prefixes,
                baselineAsns: health.baselineAsns,
              });
            }
          } else if (health && !health.isAnomaly) {
            const latestMs = Date.parse(health.latestObservedAt);
            if (!prior || (Number.isFinite(latestMs) && latestMs >= prior.anchorMs)) {
              this.activeAnomalyAnchorByCountry.delete(countryCode);
            }
          }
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
          completedCount = i + 1;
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
      const skippedCountries = orderedCountries.slice(completedCount);
      if (orderedCountries.length > 0) {
        const nextCountry =
          completedCount === 0 && orderedCountries.length > 1
            ? orderedCountries[1]!
            : (skippedCountries[0] ?? orderedCountries[0]!);
        this.nextWatchlistCountry = nextCountry;
        const nextIdx = countries.indexOf(nextCountry);
        this.nextWatchlistIndex = nextIdx >= 0 ? nextIdx : 0;
      }
      const skippedSuffix =
        skippedCountries.length > 0 ? ` (skipped: ${skippedCountries.join(', ')})` : '';
      const abortMessage = budgetElapsed
        ? `RIPEstat poll budget elapsed before completing watchlist${skippedSuffix}`
        : `RIPEstat poll timed out or aborted${skippedSuffix}`;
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

    this.nextWatchlistCountry = null;
    this.nextWatchlistIndex = 0;

    if (succeeded === 0 && failed > 0) {
      const errorMsg = lastError instanceof Error ? lastError.message : String(lastError);
      this.health = {
        degraded: true,
        lastError: errorMsg,
        lastSuccessAt: this.health.lastSuccessAt,
      };
      throw lastError instanceof Error ? lastError : new Error(errorMsg);
    }

    this.health = {
      degraded: failed > 0,
      lastError:
        failed > 0 ? (lastError instanceof Error ? lastError.message : String(lastError)) : null,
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
      for (const cc of targets.countryCodes.slice(0, 4)) {
        if (params.signal?.aborted) break;
        attempted += 1;
        record(
          await this.fetchCountryEvidence(cc, params.timeRange, nowMs, retrievedAt, params.signal),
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
          validate: (p) => {
            assertRipeStatOk(p, `as-overview:AS${asn}`);
            assertRipeStatAsnResourceMatch(p.data?.resource, asn, `as-overview:AS${asn}`);
          },
        }),
        this.http.getJson<RipeStatEnvelope<RipeStatRisPrefixesData>>({
          platform: 'ripestat',
          url: countsUrl,
          cacheKey: `ripestat:ris-prefixes-count:${asn}`,
          cacheTtlMs: ENTITY_LOOKUP_CACHE_TTL_MS,
          signal,
          validate: (p) => {
            assertRipeStatOk(p, `ris-prefixes:AS${asn}`);
            assertRipeStatAsnResourceMatch(p.data?.resource, asn, `ris-prefixes:AS${asn}`);
          },
        }),
      ]);

      const overviewFailed = overviewRes.status === 'rejected';
      const countsFailed = countsRes.status === 'rejected';
      let firstError: string | null = null;
      let firstIsCooldown = false;
      for (const settled of [overviewRes, countsRes]) {
        if (settled.status !== 'rejected') continue;
        const msg =
          settled.reason instanceof Error ? settled.reason.message : String(settled.reason);
        const isCooldown =
          settled.reason instanceof Error && settled.reason.name === 'RateLimitCooldownError';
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
      const hasCountsObj =
        countsOk &&
        countsRes.value.data?.counts !== undefined &&
        countsRes.value.data?.counts !== null;
      const v4Count = countsOk
        ? parseNonNegSafeInt(countsRes.value.data?.counts?.v4?.originating)
        : null;
      const v6Count = countsOk
        ? parseNonNegSafeInt(countsRes.value.data?.counts?.v6?.originating)
        : null;
      const countsIncomplete = hasCountsObj && (v4Count === null || v6Count === null);
      const totalPrefixCount = v4Count !== null && v6Count !== null ? v4Count + v6Count : null;

      if (!overview && v4Count === null && v6Count === null) {
        return {
          evidence: null,
          degraded: overviewFailed || countsFailed || countsIncomplete,
          error:
            firstError ??
            (countsIncomplete
              ? `RIPEstat ris-prefixes returned incomplete/invalid counts for AS${asn}`
              : null),
          isCooldown: firstIsCooldown,
        };
      }

      const holder =
        typeof overview?.holder === 'string' && overview.holder.trim()
          ? overview.holder.trim()
          : 'Unknown holder';
      const announced = typeof overview?.announced === 'boolean' ? overview.announced : null;
      const degradedMode = overviewFailed || countsFailed || countsIncomplete;
      const prefixClause =
        totalPrefixCount !== null
          ? `${totalPrefixCount} visible originating prefixes in RIPE RIS (v4=${v4Count}, v6=${v6Count})`
          : v4Count !== null
            ? `${v4Count} visible originating IPv4 prefixes in RIPE RIS (v4=${v4Count}, v6=unknown)`
            : v6Count !== null
              ? `${v6Count} visible originating IPv6 prefixes in RIPE RIS (v4=unknown, v6=${v6Count})`
              : degradedMode
                ? 'prefix count unavailable (lookup degraded)'
                : 'prefix count not reported';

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
        degraded: degradedMode,
        error:
          firstError ??
          (countsIncomplete
            ? `RIPEstat ris-prefixes returned incomplete/invalid counts for AS${asn}`
            : null),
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
        validate: (p) => {
          assertRipeStatOk(p, `network-info:${ip}`);
          assertRipeStatIpResourceMatch(p.data, ip, `network-info:${ip}`);
        },
      });
      const data = payload.data;
      const prefix =
        typeof data?.prefix === 'string' && data.prefix.trim().length > 0
          ? data.prefix.trim()
          : null;
      const asns: string[] = [];
      if (Array.isArray(data?.asns)) {
        const seenAsns = new Set<string>();
        for (const a of data.asns) {
          const normalized = normalizeAsn(a);
          if (!normalized || seenAsns.has(normalized)) continue;
          seenAsns.add(normalized);
          asns.push(normalized);
          if (asns.length >= 10) break;
        }
      }
      if (!prefix && asns.length === 0) {
        return { evidence: null, degraded: false, error: null };
      }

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
            prefix,
            originAsns: asns,
            provenance,
          },
          excerpt: `IP ${ip} maps to routed prefix ${prefix ?? 'unknown'} originated by ${asns.length > 0 ? asns.map((a) => `AS${a}`).join(', ') : 'no visible ASN'}.`,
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
    countryCode: string,
    timeRange: { start: string; end: string } | undefined,
    nowMs: number,
    retrievedAt: string,
    signal?: AbortSignal,
  ): Promise<LookupOutcome> {
    const window = resolveRipeStatCountryWindow(timeRange?.start, timeRange?.end, nowMs, 14);
    if (!window) {
      return { evidence: null, degraded: false, error: null };
    }
    const { effectiveStartMs, startIso, endIso, cacheStart, cacheEnd, maxObservedMs } = window;

    const url = new URL(`${RIPESTAT_BASE}/country-routing-stats/data.json`);
    url.searchParams.set('resource', countryCode);
    url.searchParams.set('starttime', startIso);
    if (endIso) {
      url.searchParams.set('endtime', endIso);
    }
    url.searchParams.set('sourceapp', SOURCE_APP);

    try {
      const payload = await this.http.getJson<RipeStatEnvelope<RipeStatCountryRoutingData>>({
        platform: 'ripestat',
        url: url.toString(),
        cacheKey: `ripestat:country-ev:${countryCode}:${cacheStart}:${cacheEnd}`,
        cacheTtlMs: COUNTRY_STATS_CACHE_TTL_MS,
        signal,
        validate: (p) => {
          assertRipeStatOk(p, `country-routing-stats:${countryCode}`);
          assertRipeStatCountryResourceMatch(
            p.data?.resource,
            countryCode,
            `country-routing-stats:${countryCode}`,
          );
          assertRipeStatCountryStatsArray(p.data?.stats, `country-routing-stats:${countryCode}`);
        },
      });
      const stats = payload.data?.stats;
      if (!Array.isArray(stats)) {
        return { evidence: null, degraded: false, error: null };
      }

      const health = analyzeCountryRoutingHealth(countryCode, stats, {
        minObservedMs: effectiveStartMs,
        maxObservedMs,
        maxFutureMs: nowMs + 5 * 60 * 1000,
        resolution: payload.data?.resolution,
        detectProlongedOutage: true,
      });
      if (!health) {
        return { evidence: null, degraded: false, error: null };
      }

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

      // Always emit factual neutral telemetry (consistent with SEC EDGAR, Etherscan, Wayback,
      // and InfraPivot): RIPEstat measures BGP state without guessing English claim polarity.
      return {
        evidence: {
          source: `RIPEstat Country Routing: ${health.countryCode}`,
          sourceType: 'network',
          credibilityScore: 0.92,
          url: refUrl,
          data: { ...health, provenance },
          excerpt:
            `${health.countryName} (${health.countryCode}) RIS routing health as of ${health.latestObservedAt} ` +
            `(${health.isAnomaly ? 'BGP anomaly detected' : 'within baseline'}): ` +
            `${health.latestV4Prefixes} IPv4 prefixes (baseline ${health.baselineV4Prefixes}, ${health.prefixDropPct}% drop), ` +
            `${health.latestAsns} ASNs (baseline ${health.baselineAsns}, ${health.asnDropPct}% drop).`,
          relevance: 0.85,
          freshness: 0.92,
          stance: 'neutral',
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
