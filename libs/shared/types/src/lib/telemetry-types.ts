export const BASE_RATE_ARCHIVE_CATEGORIES = [
  'environmental',
  'political',
  'economic',
  'media',
  'maritime',
] as const;

export const PLUGIN_INT_EVENT_CATEGORIES = [
  'network',
  'geoint',
  'aviation',
  'orbital',
  'rf-comms',
] as const;

export const CORE_EVENT_CATEGORIES = [
  ...BASE_RATE_ARCHIVE_CATEGORIES,
  ...PLUGIN_INT_EVENT_CATEGORIES,
] as const;

export type BaseRateArchiveCategory = (typeof BASE_RATE_ARCHIVE_CATEGORIES)[number];
export type PluginIntEventCategory = (typeof PLUGIN_INT_EVENT_CATEGORIES)[number];
export type CoreEventCategory = (typeof CORE_EVENT_CATEGORIES)[number];

export const LEGACY_EVIDENCE_SEED_KINDS = [
  'url',
  'youtube',
  'article',
  'post',
  'wallet',
  'contract',
  'domain',
  'document',
  'note',
] as const;

export const MULTI_INT_EVIDENCE_SEED_KINDS = [
  'asn',
  'ip',
  'vessel-mmsi',
  'aircraft-icao',
  'satellite-norad',
  'geo-bbox',
  'rf-capture',
  'telemetry-packet',
  'imagery-scene',
  'filing',
] as const;

export const EVIDENCE_SEED_KINDS = [
  ...LEGACY_EVIDENCE_SEED_KINDS,
  ...MULTI_INT_EVIDENCE_SEED_KINDS,
] as const;

export type LegacyEvidenceSeedKind = (typeof LEGACY_EVIDENCE_SEED_KINDS)[number];
export type MultiIntEvidenceSeedKind = (typeof MULTI_INT_EVIDENCE_SEED_KINDS)[number];
export type EvidenceSeedKind = (typeof EVIDENCE_SEED_KINDS)[number];

export const SOURCE_TIERS = ['tier-1', 'tier-2', 'tier-3'] as const;
export type SourceTier = (typeof SOURCE_TIERS)[number];

export const OBSERVATION_TYPES = ['sensor', 'registry', 'media', 'social'] as const;
export type ObservationType = (typeof OBSERVATION_TYPES)[number];

export const PRIVACY_SCOPES = ['local-only', 'shareable'] as const;
export type PrivacyScope = (typeof PRIVACY_SCOPES)[number];

export interface TelemetryProvenance {
  sourceTier: SourceTier;
  observationType: ObservationType;
  observedAt: string;
  ingestedAt: string;
  rawRef?: string;
  degradedMode: boolean;
  privacyScope?: PrivacyScope;
}

const CORE_EVENT_CATEGORY_SET = new Set<string>(CORE_EVENT_CATEGORIES);
const EVIDENCE_SEED_KIND_SET = new Set<string>(EVIDENCE_SEED_KINDS);
const SOURCE_TIER_SET = new Set<string>(SOURCE_TIERS);
const OBSERVATION_TYPE_SET = new Set<string>(OBSERVATION_TYPES);
const PRIVACY_SCOPE_SET = new Set<string>(PRIVACY_SCOPES);

const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/;

export function isValidCoreEventCategory(value: unknown): value is CoreEventCategory {
  return typeof value === 'string' && CORE_EVENT_CATEGORY_SET.has(value);
}

export function isValidEvidenceSeedKind(value: unknown): value is EvidenceSeedKind {
  return typeof value === 'string' && EVIDENCE_SEED_KIND_SET.has(value);
}

export function normalizeIsoTimestamp(value: unknown): string | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? value.toISOString() : null;
  }
  if (typeof value !== 'string') return null;
  const match = ISO_TIMESTAMP_RE.exec(value);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offset = match[8];

  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;

  const calendarCheck = new Date(0);
  calendarCheck.setUTCFullYear(year, month - 1, day);
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() + 1 !== month ||
    calendarCheck.getUTCDate() !== day
  ) {
    return null;
  }

  if (offset && offset !== 'Z') {
    const offH = Number(offset.slice(1, 3));
    const offM = Number(offset.slice(4, 6));
    if (offH > 23 || offM > 59) return null;
  }

  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function validateTelemetryProvenance(
  value: unknown,
): { ok: true; value: TelemetryProvenance } | { ok: false; error: string } {
  try {
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      value instanceof Date ||
      value instanceof RegExp
    ) {
      return { ok: false, error: 'provenance must be a plain object' };
    }

    const record = value as Record<string, unknown>;
    const sourceTier = record['sourceTier'];
    const observationType = record['observationType'];
    const observedAtRaw = record['observedAt'];
    const ingestedAtRaw = record['ingestedAt'];
    const rawRefRaw = record['rawRef'];
    const degradedMode = record['degradedMode'];
    const privacyScope = record['privacyScope'];

    if (typeof sourceTier !== 'string' || !SOURCE_TIER_SET.has(sourceTier)) {
      return {
        ok: false,
        error: `sourceTier must be one of: ${SOURCE_TIERS.join(', ')}`,
      };
    }

    if (typeof observationType !== 'string' || !OBSERVATION_TYPE_SET.has(observationType)) {
      return {
        ok: false,
        error: `observationType must be one of: ${OBSERVATION_TYPES.join(', ')}`,
      };
    }

    const observedAt = normalizeIsoTimestamp(observedAtRaw);
    if (!observedAt) {
      return { ok: false, error: 'observedAt must be a valid ISO-8601 timestamp' };
    }

    const ingestedAt = normalizeIsoTimestamp(ingestedAtRaw);
    if (!ingestedAt) {
      return { ok: false, error: 'ingestedAt must be a valid ISO-8601 timestamp' };
    }

    if (typeof degradedMode !== 'boolean') {
      return { ok: false, error: 'degradedMode must be a boolean' };
    }

    let rawRef: string | undefined;
    if (rawRefRaw !== undefined) {
      if (typeof rawRefRaw !== 'string' || rawRefRaw.trim().length === 0) {
        return { ok: false, error: 'rawRef must be a non-empty string when provided' };
      }
      rawRef = rawRefRaw.trim();
    }

    let validatedPrivacyScope: PrivacyScope | undefined;
    if (privacyScope !== undefined) {
      if (typeof privacyScope !== 'string' || !PRIVACY_SCOPE_SET.has(privacyScope)) {
        return {
          ok: false,
          error: `privacyScope must be one of: ${PRIVACY_SCOPES.join(', ')}`,
        };
      }
      validatedPrivacyScope = privacyScope as PrivacyScope;
    }

    const normalized: TelemetryProvenance = {
      sourceTier: sourceTier as SourceTier,
      observationType: observationType as ObservationType,
      observedAt,
      ingestedAt,
      degradedMode,
      ...(rawRef !== undefined ? { rawRef } : {}),
      ...(validatedPrivacyScope !== undefined ? { privacyScope: validatedPrivacyScope } : {}),
    };

    return { ok: true, value: normalized };
  } catch (err) {
    const message =
      err instanceof Error && typeof err.message === 'string' && err.message
        ? err.message
        : 'Error';
    return { ok: false, error: `Failed to read provenance fields: ${message}` };
  }
}

export const ONGOING_EVENT_STALE_WINDOW_MS = 24 * 60 * 60 * 1000;

export function buildNetworkEventSignatureSuffix(
  eventId: string,
  metadata?: Record<string, unknown> | null,
): string {
  const meta = metadata && typeof metadata === 'object' ? metadata : {};
  const rawSourceEventId = meta['sourceEventId'];
  const sourceEventId =
    typeof rawSourceEventId === 'string' && rawSourceEventId.trim()
      ? rawSourceEventId.trim()
      : eventId;
  const rawAsn = meta['asn'];
  const asn = typeof rawAsn === 'string' || typeof rawAsn === 'number' ? String(rawAsn).trim() : '';
  const rawDatasource = meta['iodaDatasource'];
  const iodaDatasource =
    typeof rawDatasource === 'string' ? rawDatasource.trim().toLowerCase() : '';
  return `|net:${sourceEventId}|${asn}|${iodaDatasource}`;
}

export const MAX_CANONICAL_METADATA_DEPTH = 16;
export const MAX_INGESTED_AT_FUTURE_SKEW_MS = 5 * 60 * 1000;

export function clampIngestedAtMs(ingestedMs: number, nowMs = Date.now()): number {
  if (!Number.isFinite(ingestedMs)) return Number.NaN;
  return ingestedMs > nowMs + MAX_INGESTED_AT_FUTURE_SKEW_MS ? nowMs : ingestedMs;
}

export function measureObjectNestingDepth(
  value: unknown,
  maxDepth = MAX_CANONICAL_METADATA_DEPTH + 1,
): number {
  const seen = new WeakSet<object>();
  const walk = (node: unknown, depth: number): number => {
    if (node === null || typeof node !== 'object') return depth;
    if (node instanceof Date) return depth;
    if (depth > maxDepth) return maxDepth + 1;
    if (seen.has(node)) return maxDepth + 1;
    seen.add(node);
    let deepest = depth;
    if (Array.isArray(node)) {
      for (const item of node) {
        deepest = Math.max(deepest, walk(item, depth + 1));
        if (deepest > maxDepth) break;
      }
    } else {
      for (const v of Object.values(node as Record<string, unknown>)) {
        deepest = Math.max(deepest, walk(v, depth + 1));
        if (deepest > maxDepth) break;
      }
    }
    seen.delete(node);
    return deepest;
  };
  return walk(value, 0);
}

function stableDeepSerialize(value: unknown, seen: WeakSet<object>): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (typeof value !== 'object') return JSON.stringify(value);
  if (seen.has(value)) return '"[Circular]"';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => stableDeepSerialize(item, seen)).join(',')}]`;
    }
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec).sort();
    const parts: string[] = [];
    for (const k of keys) {
      if (
        k === 'provenance' ||
        k === 'ingestedAt' ||
        k === 'collectorIngestedAt' ||
        k === 'ongoingUntil' ||
        k === 'ongoingStale'
      ) {
        continue;
      }
      const v = rec[k];
      if (v === undefined || v === null) continue;
      parts.push(`${JSON.stringify(k)}:${stableDeepSerialize(v, seen)}`);
    }
    return `{${parts.join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

export function canonicalizeSubstantiveMetadata(
  value: unknown,
  maxDepth = MAX_CANONICAL_METADATA_DEPTH,
  depth = 0,
): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return undefined;
    return Object.is(value, -0) ? 0 : value;
  }
  if (value instanceof Date) return value.toISOString();
  if (depth > maxDepth) {
    return typeof value === 'object' ? stableDeepSerialize(value, new WeakSet<object>()) : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeSubstantiveMetadata(item, maxDepth, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const rec = value as Record<string, unknown>;
    for (const key of Object.keys(rec).sort()) {
      if (
        key === 'provenance' ||
        key === 'ingestedAt' ||
        key === 'collectorIngestedAt' ||
        key === 'ongoingUntil' ||
        key === 'ongoingStale'
      ) {
        continue;
      }
      const rawVal = rec[key];
      if (rawVal === undefined || rawVal === null) continue;
      const canonVal = canonicalizeSubstantiveMetadata(rawVal, maxDepth, depth + 1);
      if (canonVal === undefined) continue;
      if (
        typeof canonVal === 'object' &&
        !Array.isArray(canonVal) &&
        Object.keys(canonVal as Record<string, unknown>).length === 0
      ) {
        continue;
      }
      out[key] = canonVal;
    }
    return out;
  }
  return value;
}

export function resolveEventActivityMs(
  event: { timestamp?: unknown; endTimestamp?: unknown; metadata?: unknown },
  includeIntervalEnd: boolean,
): number {
  const startRaw = parseRevisionMs(event.timestamp);
  const startMs = Number.isFinite(startRaw) ? startRaw : 0;
  if (!includeIntervalEnd) return startMs;
  const meta =
    event.metadata && typeof event.metadata === 'object' && !Array.isArray(event.metadata)
      ? (event.metadata as Record<string, unknown>)
      : {};
  const endMs = parseRevisionMs(event.endTimestamp ?? meta['endDate']);
  if (Number.isFinite(endMs) && (!Number.isFinite(startRaw) || endMs >= startRaw)) {
    return Math.max(startMs, endMs);
  }
  return startMs;
}

export function resolveOngoingEventUntilMs(
  event: {
    metadata?: unknown;
    provenance?: { ingestedAt?: unknown } | null;
    expiresAt?: unknown;
  },
  nowMs = Date.now(),
): number | null {
  const meta =
    event.metadata && typeof event.metadata === 'object' && !Array.isArray(event.metadata)
      ? (event.metadata as Record<string, unknown>)
      : {};
  const parseMs = (val: unknown): number => {
    if (val instanceof Date) return val.getTime();
    if (typeof val === 'string') return Date.parse(val);
    return Number.NaN;
  };
  const explicitUntilMs = parseMs(meta['ongoingUntil']);
  const expiresMs = parseMs(event.expiresAt);
  const metaProv =
    meta['provenance'] &&
    typeof meta['provenance'] === 'object' &&
    !Array.isArray(meta['provenance'])
      ? (meta['provenance'] as Record<string, unknown>)
      : undefined;
  const rawIngestedMs = parseMs(event.provenance?.ingestedAt ?? metaProv?.['ingestedAt']);
  const ingestedMs = clampIngestedAtMs(rawIngestedMs, nowMs);
  let trustedCapMs: number | null = null;
  if (Number.isFinite(ingestedMs)) {
    const staleCapMs = ingestedMs + ONGOING_EVENT_STALE_WINDOW_MS;
    trustedCapMs = Number.isFinite(expiresMs) ? Math.min(expiresMs, staleCapMs) : staleCapMs;
  } else if (Number.isFinite(expiresMs)) {
    trustedCapMs = expiresMs;
  }
  if (Number.isFinite(explicitUntilMs)) {
    return trustedCapMs !== null ? Math.min(explicitUntilMs, trustedCapMs) : explicitUntilMs;
  }
  return trustedCapMs;
}

export function isOngoingEventActive(
  event: {
    timestamp?: unknown;
    ongoing?: unknown;
    endTimestamp?: unknown;
    metadata?: unknown;
    provenance?: { ingestedAt?: unknown } | null;
    expiresAt?: unknown;
  },
  nowMs = Date.now(),
): boolean {
  const state = readEventLifecycleState(event);
  if (!state.isOngoing) {
    return false;
  }
  const untilMs = resolveOngoingEventUntilMs(event, nowMs);
  return untilMs === null || untilMs > nowMs;
}

export interface EventRevisionLike {
  id?: unknown;
  eventId?: unknown;
  timestamp?: unknown;
  ongoing?: unknown;
  endTimestamp?: unknown;
  revisionSeq?: unknown;
  metadata?: unknown;
  provenance?: { ingestedAt?: unknown; observedAt?: unknown } | null;
}

function readRevisionMeta(event: EventRevisionLike): Record<string, unknown> {
  return event.metadata && typeof event.metadata === 'object' && !Array.isArray(event.metadata)
    ? (event.metadata as Record<string, unknown>)
    : {};
}

function readMetadataProvenanceObj(metadata: unknown): Record<string, unknown> | undefined {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return undefined;
  }
  const mp = (metadata as Record<string, unknown>)['provenance'];
  return mp && typeof mp === 'object' && !Array.isArray(mp)
    ? (mp as Record<string, unknown>)
    : undefined;
}

export function readMetadataProvenanceIngestedAt(metadata: unknown): unknown {
  return readMetadataProvenanceObj(metadata)?.['ingestedAt'];
}

function parseRevisionMs(val: unknown): number {
  if (val instanceof Date) return val.getTime();
  if (typeof val === 'string') return Date.parse(val);
  return Number.NaN;
}

export function readRevisionIngestedAtMs(event: EventRevisionLike): number {
  return parseRevisionMs(
    event.provenance?.ingestedAt ?? readMetadataProvenanceIngestedAt(event.metadata),
  );
}

export function readSidecarCollectorNodeId(event: EventRevisionLike): string | null {
  const meta = readRevisionMeta(event);
  const direct = meta['collectorNodeId'];
  if (typeof direct === 'string' && direct.trim().length > 0) {
    return direct.trim();
  }
  const sidecar = meta['sidecar'];
  if (sidecar && typeof sidecar === 'object' && !Array.isArray(sidecar)) {
    const nested = (sidecar as Record<string, unknown>)['collectorNodeId'];
    if (typeof nested === 'string' && nested.trim().length > 0) {
      return nested.trim();
    }
  }
  return null;
}

export function readSidecarCollectorOrderMs(event: EventRevisionLike): number {
  const meta = readRevisionMeta(event);
  const metaProv = readMetadataProvenanceObj(meta);
  const serverIngestedMs = readRevisionIngestedAtMs(event);
  const refNowMs = Number.isFinite(serverIngestedMs) ? serverIngestedMs : Date.now();
  const rawCollectorMs = parseRevisionMs(meta['collectorIngestedAt']);
  if (Number.isFinite(rawCollectorMs)) {
    return clampIngestedAtMs(rawCollectorMs, refNowMs);
  }
  const rawObservedMs = parseRevisionMs(event.provenance?.observedAt ?? metaProv?.['observedAt']);
  if (Number.isFinite(rawObservedMs)) {
    return clampIngestedAtMs(rawObservedMs, refNowMs);
  }
  return Number.NaN;
}

function parseStrictIsoMs(val: unknown): number {
  if (val instanceof Date) return val.getTime();
  if (typeof val === 'string') {
    const normalized = normalizeIsoTimestamp(val);
    return normalized ? Date.parse(normalized) : Number.NaN;
  }
  return Number.NaN;
}

export function readEventLifecycleState(
  event: EventRevisionLike,
  maxEndMs?: number,
): { isClosed: boolean; isOngoing: boolean } {
  const meta = readRevisionMeta(event);
  const ongoingFlag = typeof event.ongoing === 'boolean' ? event.ongoing : meta['ongoing'] === true;
  const isStaleProjection = meta['ongoingStale'] === true;
  const endMs = parseStrictIsoMs(event.endTimestamp ?? meta['endDate']);
  const startMs = parseRevisionMs(event.timestamp);
  const withinSkew = maxEndMs === undefined || !Number.isFinite(maxEndMs) || endMs <= maxEndMs;
  const hasValidEnd =
    Number.isFinite(endMs) && (!Number.isFinite(startMs) || endMs >= startMs) && withinSkew;
  return {
    isClosed: hasValidEnd,
    isOngoing: (ongoingFlag || isStaleProjection) && !hasValidEnd,
  };
}

export function normalizeEventLifecycleMetadata(
  timestamp: unknown,
  metadata?: Record<string, unknown> | null,
  maxEndMs?: number,
): Record<string, unknown> {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return {};
  }
  let base: Record<string, unknown> = metadata;
  if ('ongoingStale' in metadata || 'ongoingUntil' in metadata) {
    const rest = { ...metadata };
    delete rest['ongoingStale'];
    delete rest['ongoingUntil'];
    base = rest;
  }
  if ('endDate' in base && base['endDate'] !== null && base['endDate'] !== undefined) {
    const startMs = parseRevisionMs(timestamp);
    const normalizedEnd =
      typeof base['endDate'] === 'string' ? normalizeIsoTimestamp(base['endDate']) : null;
    const endMs = normalizedEnd ? Date.parse(normalizedEnd) : Number.NaN;
    const withinSkew = maxEndMs === undefined || !Number.isFinite(maxEndMs) || endMs <= maxEndMs;
    if (
      normalizedEnd &&
      Number.isFinite(endMs) &&
      (!Number.isFinite(startMs) || endMs >= startMs) &&
      withinSkew
    ) {
      if (base['ongoing'] !== false || base['endDate'] !== normalizedEnd) {
        return { ...base, endDate: normalizedEnd, ongoing: false };
      }
      return base;
    }
    const cleaned = { ...base };
    if (cleaned['ongoing'] === true) {
      cleaned['endDate'] = null;
    } else {
      delete cleaned['endDate'];
    }
    return cleaned;
  }
  return base;
}

export function isRevisionAwareEvent(event: {
  category?: unknown;
  provenance?: unknown;
  metadata?: unknown;
  ongoing?: unknown;
  endTimestamp?: unknown;
}): boolean {
  const meta =
    event.metadata && typeof event.metadata === 'object' && !Array.isArray(event.metadata)
      ? (event.metadata as Record<string, unknown>)
      : undefined;
  return (
    event.category === 'network' ||
    (event.provenance !== undefined && event.provenance !== null) ||
    Boolean(readMetadataProvenanceObj(meta)) ||
    event.ongoing === true ||
    event.endTimestamp instanceof Date ||
    meta?.['ongoing'] !== undefined ||
    meta?.['endDate'] !== undefined
  );
}

function readRevisionSeq(event: EventRevisionLike): number | null {
  const raw = event.revisionSeq;
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 ? raw : null;
}

function readRevisionEntityId(event: EventRevisionLike): string | null {
  for (const candidate of [event.eventId, event.id]) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return null;
}

/**
 * Shared cross-ID duplicate comparator used identically by backend repository
 * dedup and client stream merge. Never compares `revisionSeq` across distinct
 * durable event IDs.
 */
export function shouldPreferCrossIdDuplicateEvent(
  current: EventRevisionLike,
  candidate: EventRevisionLike,
): boolean {
  const currState = readEventLifecycleState(current);
  const candState = readEventLifecycleState(candidate);
  if (currState.isClosed && !candState.isClosed) {
    return false;
  }
  if (currState.isOngoing && candState.isClosed) {
    return true;
  }
  const currIngestedMs = readRevisionIngestedAtMs(current);
  const candIngestedMs = readRevisionIngestedAtMs(candidate);
  if (
    Number.isFinite(currIngestedMs) &&
    Number.isFinite(candIngestedMs) &&
    candIngestedMs !== currIngestedMs
  ) {
    return candIngestedMs > currIngestedMs;
  }
  const currTs = parseRevisionMs(current.timestamp);
  const candTs = parseRevisionMs(candidate.timestamp);
  if (Number.isFinite(currTs) && Number.isFinite(candTs)) {
    return candTs >= currTs;
  }
  return true;
}

/**
 * Shared revision comparator used identically across DB upsert, aggregator,
 * SSE stream merge, and worldmap overlay reconciliation.
 *
 * Rules:
 * 1. Closed is terminal vs any non-closed revision (ongoing or unknown) for the same event ID.
 * 2. When both sides refer to the same event ID (or lack IDs) and carry positive integer `revisionSeq`, compare sequence numbers.
 * 3. When both sides originate from the same sidecar collector node, compare
 *    clamped collector ordering timestamps (`collectorIngestedAt`, falling back
 *    to `observedAt`).
 * 4. Never reject solely on `timestamp` (allows backward origin/start corrections).
 * 5. Compare `provenance.ingestedAt` when both sides carry finite timestamps.
 * 6. On tie or missing `ingestedAt`, return `preferCandidateOnTie`.
 */
export function shouldAcceptEventRevision(
  current: EventRevisionLike,
  candidate: EventRevisionLike,
  preferCandidateOnTie = true,
): boolean {
  const currState = readEventLifecycleState(current);
  const candState = readEventLifecycleState(candidate);
  if (currState.isClosed && !candState.isClosed) {
    return false;
  }
  if (currState.isOngoing && candState.isClosed) {
    return true;
  }

  const currId = readRevisionEntityId(current);
  const candId = readRevisionEntityId(candidate);
  if (currId === null || candId === null || currId === candId) {
    const currSeq = readRevisionSeq(current);
    const candSeq = readRevisionSeq(candidate);
    if (currSeq !== null && candSeq !== null) {
      if (candSeq < currSeq) return false;
      if (candSeq > currSeq) return true;
    }
  }

  const currNodeId = readSidecarCollectorNodeId(current);
  const candNodeId = readSidecarCollectorNodeId(candidate);
  if (currNodeId !== null && currNodeId === candNodeId) {
    const currCollectorMs = readSidecarCollectorOrderMs(current);
    const candCollectorMs = readSidecarCollectorOrderMs(candidate);
    if (Number.isFinite(currCollectorMs) && Number.isFinite(candCollectorMs)) {
      if (candCollectorMs < currCollectorMs) return false;
      if (candCollectorMs > currCollectorMs) return true;
    }
  }

  const currIngestedMs = readRevisionIngestedAtMs(current);
  const candIngestedMs = readRevisionIngestedAtMs(candidate);
  if (Number.isFinite(currIngestedMs) && Number.isFinite(candIngestedMs)) {
    if (candIngestedMs < currIngestedMs) return false;
    if (candIngestedMs > currIngestedMs) return true;
  }

  return preferCandidateOnTie;
}

/**
 * Keep up to `limit` items sorted newest-first while reserving up to
 * `min(reserveCap, floor(limit / 4))` slots for actively ongoing items so
 * long-running outages are not evicted by bursts of newer point-in-time events
 * without starving recent events at small limits.
 */
export function selectBoundedEventsWithOngoingReserve<T>(
  items: ReadonlyArray<T>,
  limit: number,
  isActiveOngoing: (item: T) => boolean,
  getTimestampMs: (item: T) => number,
  reserveCap = 50,
): T[] {
  if (limit <= 0) return [];
  const safeTs = (item: T): number => {
    const ms = getTimestampMs(item);
    return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
  };
  const sorted = [...items].sort((a, b) => safeTs(b) - safeTs(a));
  if (sorted.length <= limit) {
    return sorted;
  }
  const ongoingReserve = Math.min(reserveCap, Math.floor(limit / 4));
  const reservedOngoing: T[] = [];
  const remaining: T[] = [];
  for (const item of sorted) {
    if (reservedOngoing.length < ongoingReserve && isActiveOngoing(item)) {
      reservedOngoing.push(item);
    } else {
      remaining.push(item);
    }
  }
  const keptOther = remaining.slice(0, Math.max(0, limit - reservedOngoing.length));
  return [...reservedOngoing, ...keptOther].sort((a, b) => safeTs(b) - safeTs(a));
}
