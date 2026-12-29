import {
  buildNetworkEventSignatureSuffix,
  isOngoingEventActive,
  readEventLifecycleState,
  selectBoundedEventsWithOngoingReserve,
  shouldAcceptEventRevision,
  shouldPreferCrossIdDuplicateEvent,
  validateTelemetryProvenance,
} from '@veritas/shared/types';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { buildEventStreamUrl, fetchEventByIdApi, fetchRecentEventsApi } from './api';
import type { GlobalEvent } from './global-event.types';

const MAX_EVENTS = 500;
const MAX_MISSING_ONGOING_PROBES = 25;
const MISSING_ONGOING_PROBE_BACKOFF_MS = 60_000;
export const MAX_KNOWN_REVISIONS = 1000;
const RECENT_EVENTS_CACHE_PREFIX = 'veritas:worldmap:recent-events:';
const RECENT_EVENTS_CACHE_TTL_MS = 5 * 60 * 1000;
const RECENT_EVENTS_REFRESH_INTERVAL_MS = 15 * 60 * 1000;

type RecentEventsCache = {
  events: GlobalEvent[];
  fetchedAt: number;
};

type InFlightRecentResult = {
  snapshot: GlobalEvent[];
  liveEvents: GlobalEvent[];
  fetchSeq: number;
};
const VALID_EVENT_SEVERITIES = new Set(['low', 'medium', 'high', 'critical']);
const recentEventsMemoryCache = new Map<string, RecentEventsCache>();
const activeFetchLiveBuffers = new Set<GlobalEvent[]>();
let recentEventsInFlight: Promise<InFlightRecentResult> | null = null;
let recentEventsFetchSeq = 0;
let latestAppliedRecentFetchSeq = 0;
const scopedCacheAppliedSeq = new Map<string, number>();

function cacheKeyFor(categoriesKey: string, regionsKey: string): string {
  return `${categoriesKey}|${regionsKey}`;
}

function isValidEvent(value: unknown): value is GlobalEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const ev = value as Record<string, unknown>;
  if (typeof ev.id !== 'string' || ev.id.length === 0) return false;
  if (typeof ev.source !== 'string') return false;
  if (typeof ev.category !== 'string' || ev.category.length === 0) return false;
  if (typeof ev.severity !== 'string' || !VALID_EVENT_SEVERITIES.has(ev.severity)) return false;
  if (typeof ev.title !== 'string') return false;
  if (typeof ev.description !== 'string') return false;
  if (typeof ev.timestamp !== 'string' || !Number.isFinite(Date.parse(ev.timestamp))) return false;
  if (ev.magnitude !== undefined && (typeof ev.magnitude !== 'number' || !Number.isFinite(ev.magnitude))) {
    return false;
  }
  if (
    ev.expiresAt !== undefined &&
    (typeof ev.expiresAt !== 'string' || !Number.isFinite(Date.parse(ev.expiresAt)))
  ) {
    return false;
  }
  const loc = ev.location;
  if (!loc || typeof loc !== 'object' || Array.isArray(loc)) return false;
  const locRec = loc as Record<string, unknown>;
  if (
    typeof locRec.lat !== 'number' ||
    !Number.isFinite(locRec.lat) ||
    typeof locRec.lng !== 'number' ||
    !Number.isFinite(locRec.lng) ||
    typeof locRec.label !== 'string'
  ) {
    return false;
  }
  if (locRec.countryCode !== undefined && typeof locRec.countryCode !== 'string') return false;
  if (locRec.region !== undefined && typeof locRec.region !== 'string') return false;
  if (!ev.metadata || typeof ev.metadata !== 'object' || Array.isArray(ev.metadata)) return false;
  const meta = ev.metadata as Record<string, unknown>;
  for (const key of ['feedOwnership', 'feedAudience', 'originalTitle', 'originalLanguage']) {
    const val = meta[key];
    if (val !== undefined && val !== null && typeof val !== 'string') return false;
  }
  if (meta.translated !== undefined && meta.translated !== null && typeof meta.translated !== 'boolean') {
    return false;
  }
  if (
    ev.revisionSeq !== undefined &&
    (typeof ev.revisionSeq !== 'number' || !Number.isInteger(ev.revisionSeq) || ev.revisionSeq < 1)
  ) {
    return false;
  }
  if (ev.provenance !== undefined && !validateTelemetryProvenance(ev.provenance).ok) {
    return false;
  }
  return true;
}

function matchesScope(event: GlobalEvent, categoriesKey: string, regionsKey: string): boolean {
  if (categoriesKey) {
    const allowedCats = categoriesKey
      .split(',')
      .map((c) => c.trim().toLowerCase())
      .filter(Boolean);
    if (allowedCats.length > 0 && !allowedCats.includes(event.category.toLowerCase())) {
      return false;
    }
  }
  if (regionsKey) {
    const allowedRegions = regionsKey
      .split(',')
      .map((r) => r.trim().toLowerCase())
      .filter(Boolean);
    if (allowedRegions.length > 0) {
      if (!event.location.region || !allowedRegions.includes(event.location.region.toLowerCase())) {
        return false;
      }
    }
  }
  return true;
}

function filterEventsForScope(
  list: GlobalEvent[],
  categoriesKey: string,
  regionsKey: string,
): GlobalEvent[] {
  return categoriesKey || regionsKey
    ? list.filter((ev) => matchesScope(ev, categoriesKey, regionsKey))
    : list;
}

function normalizeTitle(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, ' ');
}

function normalizeText(value: unknown): string {
  return (typeof value === 'string' ? value : '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9,\s-]/g, ' ')
    .replace(/\s+/g, ' ');
}

function roundCoord(value: number): string {
  return Number.isFinite(value) ? value.toFixed(1) : '0.0';
}

function bucketTimestamp(timestamp: string): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return 'invalid';
  const bucketMs = 15 * 60 * 1000;
  return String(Math.floor(date.getTime() / bucketMs));
}

function eventSignature(event: GlobalEvent): string {
  const base = [
    event.source,
    event.category,
    normalizeTitle(event.title),
    roundCoord(event.location.lat),
    roundCoord(event.location.lng),
    bucketTimestamp(event.timestamp),
  ].join('|');
  if (event.category === 'network') {
    return `${base}${buildNetworkEventSignatureSuffix(event.id, event.metadata)}`;
  }
  return base;
}

function hasExactCoordinates(event: GlobalEvent): boolean {
  const coords = event.metadata?.coordinates as
    | { latitude?: number; longitude?: number }
    | undefined;
  return Number.isFinite(coords?.latitude) && Number.isFinite(coords?.longitude);
}

function locationSpecificityScore(event: GlobalEvent): number {
  const label = event.location.label?.trim() ?? '';
  let score = 0;
  if (hasExactCoordinates(event)) score += 100;
  if (label.length >= 24) score += 5;
  if (/[0-9]/.test(label)) score += 3;
  if (label.includes(',')) score += 2;
  return score;
}

function sourcePriority(source: string): number {
  if (source === 'USGS') return 5;
  if (source === 'GDACS') return 4;
  if (source === 'ReliefWeb') return 3;
  if (source === 'GDELT') return 2;
  if (source.startsWith('RSS:')) return 1;
  return 0;
}

function earthquakeMagnitude(event: GlobalEvent): number | null {
  const raw = event.metadata?.mag;
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
}

function isEarthquakeLike(event: GlobalEvent): boolean {
  if (event.category !== 'environmental') return false;

  const metadataType = normalizeText(
    typeof event.metadata?.type === 'string' ? event.metadata.type : '',
  );
  const text = `${normalizeText(event.title)} ${normalizeText(event.description)} ${normalizeText(event.location.label)}`;
  return (
    metadataType.includes('earthquake') || text.includes('earthquake') || text.includes(' seismic ')
  );
}

function geoDistanceDegrees(a: GlobalEvent, b: GlobalEvent): number {
  if (
    !Number.isFinite(a.location.lat) ||
    !Number.isFinite(a.location.lng) ||
    !Number.isFinite(b.location.lat) ||
    !Number.isFinite(b.location.lng)
  ) {
    return Number.POSITIVE_INFINITY;
  }

  const dLat = a.location.lat - b.location.lat;
  const dLng = a.location.lng - b.location.lng;
  return Math.sqrt(dLat * dLat + dLng * dLng);
}

function labelsOverlap(a: GlobalEvent, b: GlobalEvent): boolean {
  const candidatesA = [normalizeText(a.location.label), normalizeText(a.title)].filter(Boolean);
  const candidatesB = [normalizeText(b.location.label), normalizeText(b.title)].filter(Boolean);

  for (const left of candidatesA) {
    for (const right of candidatesB) {
      const shorter = left.length <= right.length ? left : right;
      const longer = left.length > right.length ? left : right;
      if (shorter.length >= 4 && longer.includes(shorter)) {
        return true;
      }
    }
  }

  return false;
}

function sameCountryHint(a: GlobalEvent, b: GlobalEvent): boolean {
  if (a.location.countryCode && b.location.countryCode) {
    return a.location.countryCode.toLowerCase() === b.location.countryCode.toLowerCase();
  }
  return labelsOverlap(a, b);
}

function areCorrelatedEarthquakes(a: GlobalEvent, b: GlobalEvent): boolean {
  if (a.source === b.source) return false;
  if (!isEarthquakeLike(a) || !isEarthquakeLike(b)) return false;

  const aTs = new Date(a.timestamp).getTime();
  const bTs = new Date(b.timestamp).getTime();
  if (!Number.isFinite(aTs) || !Number.isFinite(bTs) || Math.abs(aTs - bTs) > 6 * 60 * 60 * 1000) {
    return false;
  }

  const magnitudeA = earthquakeMagnitude(a);
  const magnitudeB = earthquakeMagnitude(b);
  const similarMagnitude =
    magnitudeA == null || magnitudeB == null || Math.abs(magnitudeA - magnitudeB) <= 0.6;
  if (!similarMagnitude) return false;

  const nearByCoords = geoDistanceDegrees(a, b) <= 3.5;
  const broadAndSpecificPair = hasExactCoordinates(a) !== hasExactCoordinates(b);

  if (nearByCoords) return true;
  if (broadAndSpecificPair && sameCountryHint(a, b)) return true;
  return false;
}

function compareEventQuality(a: GlobalEvent, b: GlobalEvent): number {
  const specificityDelta = locationSpecificityScore(a) - locationSpecificityScore(b);
  if (specificityDelta !== 0) return specificityDelta;

  const sourceDelta = sourcePriority(a.source) - sourcePriority(b.source);
  if (sourceDelta !== 0) return sourceDelta;

  const magA = earthquakeMagnitude(a) ?? a.magnitude ?? 0;
  const magB = earthquakeMagnitude(b) ?? b.magnitude ?? 0;
  if (magA !== magB) return magA - magB;

  return new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime();
}

export function mergeEvents(
  existing: GlobalEvent[],
  incoming: GlobalEvent[],
  knownRevisions?: ReadonlyArray<GlobalEvent> | ReadonlyMap<string, GlobalEvent>,
): GlobalEvent[] {
  let knownById: Map<string, GlobalEvent> | null = null;
  if (knownRevisions instanceof Map) {
    knownById = knownRevisions;
  } else if (Array.isArray(knownRevisions) && knownRevisions.length > 0) {
    knownById = new Map<string, GlobalEvent>();
    for (const ev of knownRevisions) {
      if (!ev || typeof ev.id !== 'string') continue;
      const prev = knownById.get(ev.id);
      if (!prev || shouldAcceptEventRevision(prev, ev, true)) {
        knownById.set(ev.id, ev);
      }
    }
  }
  const reconcileWithLedger = (ev: GlobalEvent): GlobalEvent => {
    if (!knownById) return ev;
    const known = knownById.get(ev.id);
    if (!known) return ev;
    return shouldAcceptEventRevision(known, ev, true) ? ev : known;
  };

  const byId = new Map<string, GlobalEvent>();
  const signatureToId = new Map<string, string>();

  const deleteById = (id: string) => {
    const prev = byId.get(id);
    if (!prev) return;
    const prevSig = eventSignature(prev);
    if (signatureToId.get(prevSig) === id) {
      signatureToId.delete(prevSig);
    }
    byId.delete(id);
  };

  const setWithSignature = (event: GlobalEvent, previous?: GlobalEvent) => {
    if (previous) {
      const prevSig = eventSignature(previous);
      if (signatureToId.get(prevSig) === previous.id) {
        signatureToId.delete(prevSig);
      }
    }
    const sig = eventSignature(event);
    byId.set(event.id, event);
    signatureToId.set(sig, event.id);
  };

  for (const rawEvent of [...existing, ...incoming]) {
    const event = reconcileWithLedger(rawEvent);
    const existingById = byId.get(event.id);
    if (existingById && !shouldAcceptEventRevision(existingById, event, true)) {
      continue;
    }

    const signature = eventSignature(event);
    const existingBySignatureId = signatureToId.get(signature);

    if (existingBySignatureId && existingBySignatureId !== event.id) {
      const current = byId.get(existingBySignatureId);
      if (!current) {
        setWithSignature(event, existingById);
        continue;
      }

      if (shouldPreferCrossIdDuplicateEvent(current, event)) {
        deleteById(existingBySignatureId);
        setWithSignature(event, existingById);
      } else if (existingById) {
        deleteById(event.id);
      }
      continue;
    }

    setWithSignature(event, existingById);
  }

  const exactDeduped = Array.from(byId.values());
  const correlated: GlobalEvent[] = [];

  const qualitySorted = [...exactDeduped].sort((a, b) => {
    const qualityDelta = compareEventQuality(b, a);
    if (qualityDelta !== 0) return qualityDelta;
    return new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime();
  });

  for (const event of qualitySorted) {
    const existingIdx = correlated.findIndex((current) => areCorrelatedEarthquakes(current, event));
    if (existingIdx === -1) {
      correlated.push(event);
      continue;
    }

    const current = correlated[existingIdx];
    if (!current) {
      correlated.push(event);
      continue;
    }

    if (compareEventQuality(event, current) > 0) {
      correlated[existingIdx] = event;
    }
  }

  const nowMs = Date.now();
  return selectBoundedEventsWithOngoingReserve(
    correlated,
    MAX_EVENTS,
    (ev) => isOngoingEventActive(ev, nowMs),
    (ev) => new Date(ev.timestamp).getTime(),
  );
}

function canUseSessionStorage(): boolean {
  return typeof window !== 'undefined' && typeof window.sessionStorage !== 'undefined';
}

function readRecentEventsCache(scopeKey: string): RecentEventsCache | null {
  const inMemory = recentEventsMemoryCache.get(scopeKey);
  if (inMemory) {
    return inMemory;
  }

  if (!canUseSessionStorage()) {
    return null;
  }

  try {
    const raw = window.sessionStorage.getItem(`${RECENT_EVENTS_CACHE_PREFIX}${scopeKey}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<RecentEventsCache>;
    if (!Array.isArray(parsed.events) || typeof parsed.fetchedAt !== 'number') {
      return null;
    }
    const cache: RecentEventsCache = {
      events: parsed.events.filter(isValidEvent),
      fetchedAt: parsed.fetchedAt,
    };
    recentEventsMemoryCache.set(scopeKey, cache);
    return cache;
  } catch {
    return null;
  }
}

let sharedKnownRevisions = new Map<string, GlobalEvent>();

function writeRecentEventsCache(
  scopeKey: string,
  events: GlobalEvent[],
  fetchedAt: number,
): GlobalEvent[] {
  const validEvents = events.filter(isValidEvent);
  // Record ALL validated revisions BEFORE 500-event display bounding so evicted closures survive.
  sharedKnownRevisions = recordKnownEventRevisions(sharedKnownRevisions, validEvents);
  const normalized = mergeEvents([], validEvents, sharedKnownRevisions);
  const nextCache: RecentEventsCache = {
    events: normalized,
    fetchedAt,
  };
  recentEventsMemoryCache.set(scopeKey, nextCache);

  if (canUseSessionStorage()) {
    try {
      window.sessionStorage.setItem(
        `${RECENT_EVENTS_CACHE_PREFIX}${scopeKey}`,
        JSON.stringify(nextCache),
      );
    } catch {
      // Ignore storage failures.
    }
  }

  return normalized;
}

function isCacheFresh(cache: RecentEventsCache | null): boolean {
  return (
    !!cache &&
    cache.fetchedAt > 0 &&
    Date.now() - cache.fetchedAt < RECENT_EVENTS_CACHE_TTL_MS
  );
}

async function fetchRecentEventsWithRevisions(
  force = false,
  scopeKey = cacheKeyFor('', ''),
  categoriesKey = '',
  regionsKey = '',
  bypassServerCache = false,
): Promise<{ events: GlobalEvent[]; observedRevisions: GlobalEvent[]; fetchSeq: number }> {
  const existingCache = readRecentEventsCache(scopeKey);
  if (!force && isCacheFresh(existingCache)) {
    const scopedKnown = Array.from(sharedKnownRevisions.values()).filter((ev) =>
      matchesScope(ev, categoriesKey, regionsKey),
    );
    return {
      events: existingCache!.events,
      observedRevisions: [...existingCache!.events, ...scopedKnown],
      fetchSeq: latestAppliedRecentFetchSeq,
    };
  }

  const defaultScopeKey = cacheKeyFor('', '');
  const mergeIntoScopedCache = (
    result: InFlightRecentResult,
  ): { events: GlobalEvent[]; observedRevisions: GlobalEvent[]; fetchSeq: number } => {
    const allObserved = [...result.snapshot, ...result.liveEvents];
    if (scopeKey === defaultScopeKey) {
      return {
        events:
          readRecentEventsCache(defaultScopeKey)?.events ??
          mergeEvents([], allObserved, sharedKnownRevisions),
        observedRevisions: allObserved,
        fetchSeq: result.fetchSeq,
      };
    }
    const scopedReconciled = filterEventsForScope(
      allObserved.map((ev) => {
        const known = sharedKnownRevisions.get(ev.id);
        return known && !shouldAcceptEventRevision(known, ev, true) ? known : ev;
      }),
      categoriesKey,
      regionsKey,
    );
    const scopedObserved = mergeEvents([], scopedReconciled, sharedKnownRevisions);
    const prevApplied = scopedCacheAppliedSeq.get(scopeKey) ?? 0;
    if (result.fetchSeq >= prevApplied) {
      scopedCacheAppliedSeq.set(scopeKey, result.fetchSeq);
      const fetchedAt = readRecentEventsCache(defaultScopeKey)?.fetchedAt ?? Date.now();
      return {
        events: writeRecentEventsCache(scopeKey, scopedObserved, fetchedAt),
        observedRevisions: allObserved,
        fetchSeq: result.fetchSeq,
      };
    }
    return {
      events: readRecentEventsCache(scopeKey)?.events ?? scopedObserved,
      observedRevisions: allObserved,
      fetchSeq: result.fetchSeq,
    };
  };

  if (!force && recentEventsInFlight) {
    const result = await recentEventsInFlight;
    return mergeIntoScopedCache(result);
  }

  // 500, not 200: the environmental layer (EONET) is high-volume, and at 200
  // the newest-first cut starved whole categories — every non-crypto economic
  // event ranked below the cutoff and the world map showed ECON 0.
  const fetchSeq = ++recentEventsFetchSeq;
  const liveBuffer: GlobalEvent[] = [];
  activeFetchLiveBuffers.add(liveBuffer);
  const promise: Promise<InFlightRecentResult> = fetchRecentEventsApi(
    bypassServerCache ? { limit: 500, fresh: true } : 500,
  )
    .then((data) => {
      const valid = data.filter(isValidEvent);
      const liveEvents = [...liveBuffer];
      const allObserved = [...valid, ...liveEvents];
      sharedKnownRevisions = recordKnownEventRevisions(sharedKnownRevisions, allObserved);
      if (fetchSeq >= latestAppliedRecentFetchSeq) {
        latestAppliedRecentFetchSeq = fetchSeq;
        writeRecentEventsCache(defaultScopeKey, allObserved, Date.now());
      } else {
        const defaultCached = readRecentEventsCache(defaultScopeKey);
        if (
          defaultCached &&
          defaultCached.events.some((ev) => {
            const k = sharedKnownRevisions.get(ev.id);
            return Boolean(k && k !== ev && !shouldAcceptEventRevision(k, ev, true));
          })
        ) {
          writeRecentEventsCache(
            defaultScopeKey,
            mergeEvents(defaultCached.events, [], sharedKnownRevisions),
            defaultCached.fetchedAt,
          );
        }
      }
      return { snapshot: valid, liveEvents, fetchSeq };
    })
    .finally(() => {
      activeFetchLiveBuffers.delete(liveBuffer);
      if (recentEventsInFlight === promise) {
        recentEventsInFlight = null;
      }
    });
  recentEventsInFlight = promise;

  const result = await promise;
  return mergeIntoScopedCache(result);
}

export function prefetchRecentEvents(force = false): Promise<GlobalEvent[]> {
  const defaultKey = cacheKeyFor('', '');
  return fetchRecentEventsWithRevisions(force, defaultKey)
    .then((res) => res.events)
    .catch(() => {
      const cached = readRecentEventsCache(defaultKey);
      return isCacheFresh(cached) ? cached!.events : [];
    });
}

/**
 * Bounded revision ledger independent of the 500-event display feed so accepted
 * closures evicted from the visible feed still suppress stale ongoing overlay points.
 */
export function recordKnownEventRevisions(
  ledger: ReadonlyMap<string, GlobalEvent>,
  incoming: ReadonlyArray<GlobalEvent>,
  maxSize = MAX_KNOWN_REVISIONS,
  nowMs = Date.now(),
  trackedIds?: ReadonlySet<string>,
): Map<string, GlobalEvent> {
  if (incoming.length === 0) {
    return ledger instanceof Map ? ledger : new Map(ledger);
  }
  const next = new Map(ledger);
  let changed = false;
  for (const ev of incoming) {
    if (!ev || typeof ev.id !== 'string') continue;
    const isLifecycleBearing =
      ev.category === 'network' ||
      typeof ev.metadata?.['ongoing'] === 'boolean' ||
      typeof ev.metadata?.['endDate'] === 'string';
    if (!isLifecycleBearing && !next.has(ev.id) && !trackedIds?.has(ev.id)) continue;
    const prev = next.get(ev.id);
    if (!prev || shouldAcceptEventRevision(prev, ev, true)) {
      next.delete(ev.id);
      next.set(ev.id, ev);
      changed = true;
    }
  }
  if (!changed) {
    return ledger instanceof Map ? ledger : next;
  }
  const isClosed = (v: GlobalEvent): boolean => readEventLifecycleState(v).isClosed;
  const isActiveOngoing = (v: GlobalEvent): boolean =>
    !isClosed(v) && isOngoingEventActive(v, nowMs);
  const maxActiveReserve = maxSize <= 1 ? 0 : Math.max(1, Math.floor(maxSize * 0.25));
  const maxClosed = Math.max(0, maxSize - maxActiveReserve);
  let closedCount = 0;
  let activeOngoingCount = 0;
  let ordinaryCount = 0;
  for (const v of next.values()) {
    if (isClosed(v)) {
      closedCount += 1;
    } else if (isActiveOngoing(v)) {
      activeOngoingCount += 1;
    } else {
      ordinaryCount += 1;
    }
  }
  while (next.size > maxSize) {
    let evictKey: string | undefined;
    let evictTier: 'closed' | 'active' | 'ordinary' = 'ordinary';
    if (ordinaryCount > 0) {
      for (const [k, v] of next) {
        if (!isClosed(v) && !isActiveOngoing(v)) {
          evictKey = k;
          evictTier = 'ordinary';
          break;
        }
      }
    } else if (closedCount > maxClosed) {
      for (const [k, v] of next) {
        if (isClosed(v)) {
          evictKey = k;
          evictTier = 'closed';
          break;
        }
      }
    } else if (activeOngoingCount > 0) {
      for (const [k, v] of next) {
        if (isActiveOngoing(v)) {
          evictKey = k;
          evictTier = 'active';
          break;
        }
      }
    }
    if (evictKey === undefined) {
      evictKey = next.keys().next().value;
      if (evictKey !== undefined) {
        const entry = next.get(evictKey);
        if (entry && isClosed(entry)) {
          evictTier = 'closed';
        } else if (entry && isActiveOngoing(entry)) {
          evictTier = 'active';
        } else {
          evictTier = 'ordinary';
        }
      }
    }
    if (evictKey === undefined) break;
    next.delete(evictKey);
    if (evictTier === 'closed') closedCount -= 1;
    else if (evictTier === 'active') activeOngoingCount -= 1;
    else ordinaryCount -= 1;
  }
  return next;
}

export function useEventStream(options?: { categories?: string[]; regions?: string[] }): {
  events: GlobalEvent[];
  knownRevisions: GlobalEvent[];
  recordOverlayRevisions: (overlayEvents: ReadonlyArray<GlobalEvent>) => void;
  connected: boolean;
  error: string | null;
} {
  const categoriesKey = options?.categories?.join(',') ?? '';
  const regionsKey = options?.regions?.join(',') ?? '';
  const scopeKey = cacheKeyFor(categoriesKey, regionsKey);

  const [events, setEvents] = useState<GlobalEvent[]>(() => {
    const cached = readRecentEventsCache(scopeKey);
    return isCacheFresh(cached) ? cached!.events : [];
  });
  const eventsRef = useRef<GlobalEvent[]>(events);
  const updateEventsState = useCallback(
    (updater: GlobalEvent[] | ((prev: GlobalEvent[]) => GlobalEvent[])) => {
      setEvents((prev) => {
        const next = typeof updater === 'function' ? updater(prev) : updater;
        eventsRef.current = next;
        return next;
      });
    },
    [],
  );
  const initialLedger = () => {
    const cached = readRecentEventsCache(scopeKey);
    return isCacheFresh(cached)
      ? recordKnownEventRevisions(sharedKnownRevisions, cached!.events)
      : new Map<string, GlobalEvent>(sharedKnownRevisions);
  };
  const [knownRevisionsMap, setKnownRevisionsMap] = useState<Map<string, GlobalEvent>>(initialLedger);
  const knownRevisionsRef = useRef<Map<string, GlobalEvent>>(knownRevisionsMap);
  const probeCursorRef = useRef(0);
  const probeBackoffUntilRef = useRef<Map<string, number>>(new Map());
  const [connected, setConnected] = useState(false);
  const [recentError, setRecentError] = useState<string | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  const eventSourceRef = useRef<EventSource | null>(null);

  const recordRevisions = useCallback(
    (batch: ReadonlyArray<GlobalEvent>, trackedIds?: ReadonlySet<string>) => {
      if (batch.length === 0) return;
      sharedKnownRevisions = recordKnownEventRevisions(
        sharedKnownRevisions,
        batch,
        MAX_KNOWN_REVISIONS,
        Date.now(),
        trackedIds,
      );
      const next = recordKnownEventRevisions(
        knownRevisionsRef.current,
        batch,
        MAX_KNOWN_REVISIONS,
        Date.now(),
        trackedIds,
      );
      if (next !== knownRevisionsRef.current) {
        knownRevisionsRef.current = next;
        setKnownRevisionsMap(next);
      }
    },
    [],
  );

  const recordOverlayRevisions = useCallback(
    (overlayEvents: ReadonlyArray<GlobalEvent>) => {
      if (overlayEvents.length === 0) return;
      sharedKnownRevisions = recordKnownEventRevisions(sharedKnownRevisions, overlayEvents);
      const next = recordKnownEventRevisions(knownRevisionsRef.current, overlayEvents);
      if (next !== knownRevisionsRef.current) {
        knownRevisionsRef.current = next;
        setKnownRevisionsMap(next);
        const supersedesAny = (list: ReadonlyArray<GlobalEvent>) =>
          list.some((ev) => {
            const k = next.get(ev.id);
            return Boolean(k && k !== ev && !shouldAcceptEventRevision(k, ev, true));
          });
        updateEventsState((prev) =>
          supersedesAny(prev)
            ? filterEventsForScope(mergeEvents(prev, [], next), categoriesKey, regionsKey)
            : prev,
        );
        const cached = readRecentEventsCache(scopeKey);
        if (cached && supersedesAny(cached.events)) {
          writeRecentEventsCache(
            scopeKey,
            filterEventsForScope(mergeEvents(cached.events, [], next), categoriesKey, regionsKey),
            cached.fetchedAt,
          );
        }
      }
    },
    [scopeKey, categoriesKey, regionsKey, updateEventsState],
  );

  useEffect(() => {
    let cancelled = false;
    let needsReconnectRefresh = false;
    let latestAppliedHookSeq = 0;

    const reconcileMissingOngoing = (
      prevEvents: GlobalEvent[],
      observedRevisions: GlobalEvent[],
    ) => {
      if (prevEvents.length === 0) return;
      const observedIds = new Set(observedRevisions.map((ev) => ev.id));
      const ledger = knownRevisionsRef.current;
      const nowMs = Date.now();
      const backoffMap = probeBackoffUntilRef.current;
      // Clear backoff for IDs that returned in the fresh snapshot or closed in ledger.
      for (const id of backoffMap.keys()) {
        const known = ledger.get(id);
        if (observedIds.has(id) || (known && readEventLifecycleState(known).isClosed)) {
          backoffMap.delete(id);
        }
      }
      type ProbeTarget = {
        id: string;
        revisionSeq: number;
        ingestedAt: string | null;
        title: string;
      };
      const candidates: ProbeTarget[] = [];
      for (const ev of prevEvents) {
        if (!isOngoingEventActive(ev, nowMs)) continue;
        if (observedIds.has(ev.id)) continue;
        const known = ledger.get(ev.id);
        if (known && readEventLifecycleState(known).isClosed) continue;
        const backoffUntil = backoffMap.get(ev.id) ?? 0;
        if (backoffUntil > nowMs) continue;
        candidates.push({
          id: ev.id,
          revisionSeq: ev.revisionSeq ?? 1,
          ingestedAt: ev.provenance?.ingestedAt ?? null,
          title: ev.title,
        });
      }
      if (candidates.length === 0) return;
      const start = probeCursorRef.current % candidates.length;
      const rotated = [...candidates.slice(start), ...candidates.slice(0, start)];
      const selected = rotated.slice(0, MAX_MISSING_ONGOING_PROBES);
      probeCursorRef.current = (start + selected.length) % Math.max(1, candidates.length);

      void Promise.allSettled(
        selected.map(async (snap) => ({ snap, event: await fetchEventByIdApi(snap.id) })),
      ).then((results) => {
        if (cancelled) return;
        const settledNow = Date.now();
        const allProbedRevisions: GlobalEvent[] = [];
        const inScopeUpdates: GlobalEvent[] = [];
        const deletedSnapshots = new Map<string, ProbeTarget>();
        for (let i = 0; i < results.length; i += 1) {
          const r = results[i]!;
          if (r.status !== 'fulfilled') {
            const failedSnap = selected[i]!;
            backoffMap.set(failedSnap.id, settledNow + MISSING_ONGOING_PROBE_BACKOFF_MS);
            continue;
          }
          const { snap, event } = r.value;
          if (event === null) {
            deletedSnapshots.set(snap.id, snap);
            backoffMap.delete(snap.id);
          } else if (isValidEvent(event)) {
            allProbedRevisions.push(event);
            if (!matchesScope(event, categoriesKey, regionsKey)) {
              backoffMap.delete(snap.id);
            } else {
              inScopeUpdates.push(event);
              if (readEventLifecycleState(event).isClosed) {
                backoffMap.delete(snap.id);
              } else {
                backoffMap.set(snap.id, settledNow + MISSING_ONGOING_PROBE_BACKOFF_MS);
              }
            }
          }
        }
        if (allProbedRevisions.length === 0 && deletedSnapshots.size === 0) return;
        recordRevisions(allProbedRevisions);
        const updatedLedger = knownRevisionsRef.current;
        updateEventsState((prev) => {
          const filtered =
            deletedSnapshots.size > 0
              ? prev.filter((ev) => {
                  const snap = deletedSnapshots.get(ev.id);
                  if (!snap) return true;
                  // Delete only if the event still matches the revision snapshot that was probed.
                  return !(
                    (ev.revisionSeq ?? 1) === snap.revisionSeq &&
                    (ev.provenance?.ingestedAt ?? null) === snap.ingestedAt &&
                    ev.title === snap.title
                  );
                })
              : prev;
          const merged = filterEventsForScope(
            mergeEvents(filtered, inScopeUpdates, updatedLedger),
            categoriesKey,
            regionsKey,
          );
          const existingFetchedAt = readRecentEventsCache(scopeKey)?.fetchedAt ?? 0;
          writeRecentEventsCache(scopeKey, merged, existingFetchedAt);
          return merged;
        });
      });
    };

    const applyFreshSnapshot = (
      freshEvents: GlobalEvent[],
      observedRevisions: GlobalEvent[],
    ) => {
      const prevSnapshot = eventsRef.current;
      const scopedCached = readRecentEventsCache(scopeKey);
      const trackedIds = new Set<string>(prevSnapshot.map((ev) => ev.id));
      if (scopedCached) {
        for (const ev of scopedCached.events) trackedIds.add(ev.id);
      }
      setRecentError(null);
      recordRevisions(observedRevisions, trackedIds);
      const ledger = knownRevisionsRef.current;
      const supersededList = (list: ReadonlyArray<GlobalEvent>) =>
        list.some((ev) => {
          const k = ledger.get(ev.id);
          return Boolean(k && k !== ev && !shouldAcceptEventRevision(k, ev, true));
        });
      const prevSuperseded = supersededList(prevSnapshot);
      const freshSuperseded = supersededList(freshEvents);
      const cacheSuperseded = Boolean(scopedCached && supersededList(scopedCached.events));
      const nextEvents = filterEventsForScope(
        mergeEvents(prevSnapshot, freshEvents, ledger),
        categoriesKey,
        regionsKey,
      );
      if (freshSuperseded || prevSuperseded || cacheSuperseded) {
        const reconciled = filterEventsForScope(
          mergeEvents(prevSuperseded ? nextEvents : freshEvents, freshEvents, ledger),
          categoriesKey,
          regionsKey,
        );
        const existingFetchedAt = scopedCached?.fetchedAt ?? 0;
        writeRecentEventsCache(scopeKey, reconciled, existingFetchedAt);
      }
      updateEventsState((prev) =>
        filterEventsForScope(mergeEvents(prev, freshEvents, ledger), categoriesKey, regionsKey),
      );
      reconcileMissingOngoing(prevSnapshot, observedRevisions);
    };

    // 1. Hydrate from fresh scoped cache only; stale cache must not masquerade as live data.
    const cached = readRecentEventsCache(scopeKey);
    if (isCacheFresh(cached)) {
      recordRevisions(cached!.events);
      updateEventsState(
        filterEventsForScope(
          mergeEvents([], cached!.events, knownRevisionsRef.current),
          categoriesKey,
          regionsKey,
        ),
      );
    } else {
      updateEventsState([]);
    }

    const reconcileStaleObservedRevisions = (observedRevisions: GlobalEvent[]) => {
      if (observedRevisions.length === 0) return;
      const scopedCached = readRecentEventsCache(scopeKey);
      const trackedIds = new Set<string>(eventsRef.current.map((ev) => ev.id));
      if (scopedCached) {
        for (const ev of scopedCached.events) trackedIds.add(ev.id);
      }
      const prevLedger = knownRevisionsRef.current;
      recordRevisions(observedRevisions, trackedIds);
      const nextLedger = knownRevisionsRef.current;
      if (nextLedger === prevLedger) return;
      const supersedesAny = (list: ReadonlyArray<GlobalEvent>) =>
        list.some((ev) => {
          const k = nextLedger.get(ev.id);
          return Boolean(k && k !== ev && !shouldAcceptEventRevision(k, ev, true));
        });
      updateEventsState((prev) =>
        supersedesAny(prev)
          ? filterEventsForScope(mergeEvents(prev, [], nextLedger), categoriesKey, regionsKey)
          : prev,
      );
      if (scopedCached && supersedesAny(scopedCached.events)) {
        writeRecentEventsCache(
          scopeKey,
          filterEventsForScope(
            mergeEvents(scopedCached.events, [], nextLedger),
            categoriesKey,
            regionsKey,
          ),
          scopedCached.fetchedAt,
        );
      }
      const defaultKey = cacheKeyFor('', '');
      if (defaultKey !== scopeKey) {
        const defaultCached = readRecentEventsCache(defaultKey);
        if (defaultCached && supersedesAny(defaultCached.events)) {
          writeRecentEventsCache(
            defaultKey,
            mergeEvents(defaultCached.events, [], nextLedger),
            defaultCached.fetchedAt,
          );
        }
      }
    };

    void fetchRecentEventsWithRevisions(false, scopeKey, categoriesKey, regionsKey)
      .then(({ events: freshEvents, observedRevisions, fetchSeq }) => {
        if (cancelled) return;
        if (fetchSeq < latestAppliedHookSeq) {
          reconcileStaleObservedRevisions(observedRevisions);
          return;
        }
        latestAppliedHookSeq = fetchSeq;
        applyFreshSnapshot(freshEvents, observedRevisions);
      })
      .catch((err) => {
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : 'Failed to load recent events';
        setRecentError(`Recent events unavailable: ${msg}`);
      });

    // 2. Open SSE connection
    const url = buildEventStreamUrl({
      categories: categoriesKey ? categoriesKey.split(',') : undefined,
      regions: regionsKey ? regionsKey.split(',') : undefined,
    });
    const es = new EventSource(url);
    eventSourceRef.current = es;

    es.addEventListener('event', (e) => {
      try {
        const parsed = JSON.parse(e.data) as unknown;
        if (!isValidEvent(parsed)) return;
        for (const buf of activeFetchLiveBuffers) {
          buf.push(parsed);
        }
        if (!matchesScope(parsed, categoriesKey, regionsKey)) return;
        recordRevisions([parsed]);
        updateEventsState((prev) => {
          const merged = filterEventsForScope(
            mergeEvents(prev, [parsed], knownRevisionsRef.current),
            categoriesKey,
            regionsKey,
          );
          // Preserve existing fetchedAt — a single streamed event does NOT prove
          // the full recent-events cache is fresh.
          const existingFetchedAt = readRecentEventsCache(scopeKey)?.fetchedAt ?? 0;
          writeRecentEventsCache(scopeKey, merged, existingFetchedAt);
          return merged;
        });
      } catch {
        // Ignore malformed events
      }
    });

    es.onopen = () => {
      setConnected(true);
      setStreamError(null);
      if (needsReconnectRefresh && !cancelled) {
        needsReconnectRefresh = false;
        void fetchRecentEventsWithRevisions(true, scopeKey, categoriesKey, regionsKey, true)
          .then(({ events: freshEvents, observedRevisions, fetchSeq }) => {
            if (cancelled) return;
            if (fetchSeq < latestAppliedHookSeq) {
              reconcileStaleObservedRevisions(observedRevisions);
              return;
            }
            latestAppliedHookSeq = fetchSeq;
            applyFreshSnapshot(freshEvents, observedRevisions);
          })
          .catch(() => {
            // Keep existing state during transient reconnect refresh errors.
          });
      }
    };
    es.onerror = () => {
      needsReconnectRefresh = true;
      setConnected(false);
      setStreamError(
        es.readyState === EventSource.CLOSED
          ? 'Stream closed — live updates unavailable'
          : 'Connection lost — reconnecting...',
      );
    };

    const refreshInterval = setInterval(() => {
      if (cancelled) return;
      void fetchRecentEventsWithRevisions(true, scopeKey, categoriesKey, regionsKey)
        .then(({ events: freshEvents, observedRevisions, fetchSeq }) => {
          if (cancelled) return;
          if (fetchSeq < latestAppliedHookSeq) {
            reconcileStaleObservedRevisions(observedRevisions);
            return;
          }
          latestAppliedHookSeq = fetchSeq;
          applyFreshSnapshot(freshEvents, observedRevisions);
        })
        .catch(() => {
          // Keep existing state during transient background refresh errors.
        });
    }, RECENT_EVENTS_REFRESH_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearInterval(refreshInterval);
      es.close();
    };
  }, [scopeKey, categoriesKey, regionsKey, recordRevisions, updateEventsState]);

  const knownRevisions = useMemo(() => Array.from(knownRevisionsMap.values()), [knownRevisionsMap]);
  return {
    events,
    knownRevisions,
    recordOverlayRevisions,
    connected,
    error: streamError ?? recentError,
  };
}
