import { createHash, randomUUID } from 'node:crypto';
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import type { GlobalEvent } from '@veritas/analysis';
import { DatabaseService, Repository } from '@veritas/database';
import {
  buildNetworkEventSignatureSuffix,
  canonicalizeSubstantiveMetadata,
  clampIngestedAtMs,
  type EventRevisionLike,
  isRevisionAwareEvent,
  MAX_CANONICAL_METADATA_DEPTH,
  MAX_INGESTED_AT_FUTURE_SKEW_MS,
  normalizeEventLifecycleMetadata,
  normalizeIsoTimestamp,
  ONGOING_EVENT_STALE_WINDOW_MS,
  readEventLifecycleState,
  readMetadataProvenanceIngestedAt,
  readSidecarCollectorNodeId,
  readSidecarCollectorOrderMs,
  resolveEventActivityMs,
  selectBoundedEventsWithOngoingReserve,
  shouldAcceptEventRevision,
  shouldPreferCrossIdDuplicateEvent,
  type TelemetryProvenance,
} from '@veritas/shared/types';
import { mongo } from 'mongoose';
import { type FoldJournalEntry, FoldJournalModel } from '../schemas/fold-journal.schema';
import { GlobalEventModel } from '../schemas/global-event.schema';
import {
  type GlobalEventArchiveDoc,
  GlobalEventArchiveModel,
  type GlobalEventClosureDoc,
  GlobalEventClosureModel,
  type GlobalEventFoldOutboxDoc,
  GlobalEventFoldOutboxModel,
  type GlobalEventHistoryDoc,
  GlobalEventHistoryModel,
  type GlobalEventRevisionSnapshot,
} from '../schemas/global-event-history.schema';

// ---------------------------------------------------------------------------
// Stored document shape (what Mongo actually holds)
// ---------------------------------------------------------------------------

interface CandidateMetaDoc {
  hasExactCoordinates?: boolean;
  mag?: number;
  earthquakeLike?: boolean;
  sourceEventId?: string;
  asn?: string;
  iodaDatasource?: string;
  feedOwnership?: string;
  feedAudience?: string;
  collectorNodeId?: string;
  collectorIngestedAt?: Date;
  metaProvenanceIngestedAt?: Date;
  metaProvenanceObservedAt?: Date;
}

interface GlobalEventDoc {
  _id: string;
  eventId: string;
  source: string;
  category: string;
  severity: string;
  title: string;
  description: string;
  timestamp: Date;
  endTimestamp?: Date | null;
  ongoing?: boolean;
  ongoingUntil?: Date | null;
  revisionSeq?: number;
  committedSeq?: number;
  payloadBytes?: number;
  livePayloadBytes?: number;
  fallbackPayloadBytes?: number | null;
  payloadBytesVersion?: number;
  hasStoredPayloadBytes?: boolean;
  hasStoredFallbackPayloadBytes?: boolean;
  isFallbackCandidate?: boolean;
  eventIdTruncated?: boolean;
  candidateMeta?: CandidateMetaDoc;
  lastCommittedSnapshot?: Record<string, unknown> | null;
  hasLastCommittedSnapshot?: boolean;
  location: {
    lat: number;
    lng: number;
    label: string;
    countryCode?: string;
    region?: string;
  };
  magnitude: number;
  metadata: Record<string, unknown>;
  expiresAt: Date;
  provenance?: {
    sourceTier: string;
    observationType: string;
    observedAt: Date | string;
    ingestedAt: Date | string;
    rawRef?: string | null;
    degradedMode: boolean;
    privacyScope?: string | null;
  } | null;
  createdAt: Date;
}

function canonicalFiniteNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Object.is(value, -0) ? 0 : value;
}

const MAX_CONCURRENCY_FILTER_COMMAND_BUDGET_BYTES = 15 * 1024 * 1024;
const ABANDONED_OUTBOX_FINGERPRINT = '0'.repeat(64);

function normalizeTitle(title: string): string {
  return typeof title === 'string' ? title.trim().toLowerCase().replace(/\s+/g, ' ') : '';
}

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function hasLoneSurrogate(value: string): boolean {
  return LONE_SURROGATE_RE.test(value);
}

function toWellFormedUnicode(value: string): string {
  return LONE_SURROGATE_RE.test(value) ? value.replace(LONE_SURROGATE_GLOBAL_RE, '\uFFFD') : value;
}

const RESERVED_METADATA_KEYS = new Set([
  '_bsontype',
  'prototype',
  '__proto__',
  'constructor',
  ...Object.getOwnPropertyNames(Object.prototype),
]);

function checkMetadataDepthAndNodes(
  value: unknown,
  maxDepth: number,
  maxNodes: number,
): { tooDeep: boolean; tooManyNodes: boolean } {
  let nodes = 0;
  const seen = new WeakSet<object>();
  const walk = (node: unknown, depth: number): 'ok' | 'depth' | 'nodes' => {
    nodes += 1;
    if (nodes > maxNodes) return 'nodes';
    if (node === null || typeof node !== 'object' || node instanceof Date) return 'ok';
    if (depth > maxDepth) return 'depth';
    if (seen.has(node)) return 'depth';
    seen.add(node);
    try {
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i += 1) {
          const res = walk(node[i], depth + 1);
          if (res !== 'ok') return res;
        }
        return 'ok';
      }
      const rec = node as Record<string, unknown>;
      for (const k in rec) {
        if (!Object.prototype.hasOwnProperty.call(rec, k)) continue;
        const res = walk(rec[k], depth + 1);
        if (res !== 'ok') return res;
      }
      return 'ok';
    } finally {
      seen.delete(node);
    }
  };
  const outcome = walk(value, 0);
  return { tooDeep: outcome === 'depth', tooManyNodes: outcome === 'nodes' };
}

function sanitizeWellFormedValue(
  value: unknown,
  maxDepth: number,
  eventId: string,
  depth = 0,
  seen = new WeakSet<object>(),
  nodeBudget = { remaining: MAX_PERSISTED_METADATA_NODES },
): unknown {
  nodeBudget.remaining -= 1;
  if (nodeBudget.remaining < 0) {
    throw new InvalidEventPayloadError(
      eventId,
      `Metadata exceeds maximum structural node count (${MAX_PERSISTED_METADATA_NODES})`,
    );
  }
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return toWellFormedUnicode(value);
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value !== 'object') {
    throw new InvalidEventPayloadError(eventId, 'Metadata contains unsupported non-JSON value');
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new InvalidEventPayloadError(eventId, 'Metadata contains invalid Date');
    }
    return value;
  }
  if (depth > maxDepth) {
    return value;
  }
  if (seen.has(value)) {
    throw new EventMetadataTooDeepError(eventId, maxDepth);
  }
  if (!Array.isArray(value)) {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new InvalidEventPayloadError(
        eventId,
        'Metadata contains unsupported non-plain object value',
      );
    }
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      let changed = false;
      const mapped = new Array<unknown>(value.length);
      for (let i = 0; i < value.length; i += 1) {
        const item = value[i];
        const next = sanitizeWellFormedValue(
          item === undefined ? null : item,
          maxDepth,
          eventId,
          depth + 1,
          seen,
          nodeBudget,
        );
        if (next !== item) changed = true;
        mapped[i] = next;
      }
      return changed ? mapped : value;
    }
    const rec = value as Record<string, unknown>;
    let changed = false;
    const out: Record<string, unknown> = {};
    const seenKeys = new Set<string>();
    for (const [k, v] of Object.entries(rec)) {
      const safeKey = toWellFormedUnicode(k);
      if (
        safeKey.includes('\0') ||
        safeKey.startsWith('$') ||
        RESERVED_METADATA_KEYS.has(safeKey)
      ) {
        throw new InvalidEventPayloadError(
          eventId,
          'Metadata contains unsupported or BSON-incompatible key (null byte, leading "$", or reserved property)',
        );
      }
      if (seenKeys.has(safeKey)) {
        throw new InvalidEventPayloadError(
          eventId,
          'Metadata contains keys that collide after Unicode normalization',
        );
      }
      seenKeys.add(safeKey);
      if (v === undefined) {
        nodeBudget.remaining -= 1;
        if (nodeBudget.remaining < 0) {
          throw new InvalidEventPayloadError(
            eventId,
            `Metadata exceeds maximum structural node count (${MAX_PERSISTED_METADATA_NODES})`,
          );
        }
        changed = true;
        continue;
      }
      const safeVal = sanitizeWellFormedValue(v, maxDepth, eventId, depth + 1, seen, nodeBudget);
      if (safeKey !== k || safeVal !== v) changed = true;
      out[safeKey] = safeVal;
    }
    return changed ? out : value;
  } finally {
    seen.delete(value);
  }
}

function normalizeText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9,\s-]/g, ' ')
    .replace(/\s+/g, ' ');
}

function roundCoord(value: number): string {
  return Number.isFinite(value) ? value.toFixed(1) : '0.0';
}

function bucketTimestamp(timestamp: Date): string {
  if (!(timestamp instanceof Date)) return 'invalid';
  const time = timestamp.getTime();
  if (!Number.isFinite(time)) return 'invalid';
  const bucketMs = 15 * 60 * 1000;
  return String(Math.floor(time / bucketMs));
}

function boundCandidateString(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function boundCandidateSourceEventId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= 256) return trimmed;
  return `${trimmed.slice(0, 180)}#${createHash('sha256').update(trimmed).digest('hex').slice(0, 16)}`;
}

function parseCandidateDate(val: unknown): Date | undefined {
  if (val instanceof Date) {
    return Number.isFinite(val.getTime()) ? val : undefined;
  }
  if (typeof val === 'string') {
    const ms = Date.parse(val);
    return Number.isFinite(ms) ? new Date(ms) : undefined;
  }
  return undefined;
}

function buildBoundedCandidateMeta(
  category: string,
  metadata: Record<string, unknown>,
  title: string,
  description: string,
  locationLabel: string,
): CandidateMetaDoc {
  const out: CandidateMetaDoc = {};
  const coords = metadata['coordinates'] as { latitude?: unknown; longitude?: unknown } | undefined;
  if (
    coords &&
    typeof coords === 'object' &&
    typeof coords.latitude === 'number' &&
    Number.isFinite(coords.latitude) &&
    typeof coords.longitude === 'number' &&
    Number.isFinite(coords.longitude)
  ) {
    out.hasExactCoordinates = true;
  } else {
    out.hasExactCoordinates = false;
  }
  const rawMag = metadata['mag'];
  if (typeof rawMag === 'number' && Number.isFinite(rawMag)) {
    out.mag = rawMag;
  }
  if (category === 'environmental') {
    const metadataType = normalizeText(
      typeof metadata['type'] === 'string' ? metadata['type'] : '',
    );
    const text = `${normalizeText(title)} ${normalizeText(description)} ${normalizeText(locationLabel)}`;
    out.earthquakeLike =
      metadataType.includes('earthquake') ||
      text.includes('earthquake') ||
      text.includes(' seismic ');
  }
  const sourceEventId = boundCandidateSourceEventId(metadata['sourceEventId']);
  if (sourceEventId !== undefined) out.sourceEventId = sourceEventId;
  const rawAsn = metadata['asn'];
  if (typeof rawAsn === 'string' || typeof rawAsn === 'number') {
    const asn = String(rawAsn).trim().slice(0, 64);
    if (asn) out.asn = asn;
  }
  const rawDatasource = boundCandidateString(metadata['iodaDatasource'], 64);
  if (rawDatasource !== undefined) out.iodaDatasource = rawDatasource.toLowerCase();
  const feedOwnership = boundCandidateString(metadata['feedOwnership'], 64);
  if (feedOwnership !== undefined) out.feedOwnership = feedOwnership;
  const feedAudience = boundCandidateString(metadata['feedAudience'], 64);
  if (feedAudience !== undefined) out.feedAudience = feedAudience;
  const collectorNodeId = boundCandidateString(readSidecarCollectorNodeId({ metadata }), 128);
  if (collectorNodeId !== undefined) out.collectorNodeId = collectorNodeId;
  const collectorIngestedAt = parseCandidateDate(metadata['collectorIngestedAt']);
  if (collectorIngestedAt) out.collectorIngestedAt = collectorIngestedAt;
  const metaProv =
    metadata['provenance'] &&
    typeof metadata['provenance'] === 'object' &&
    !Array.isArray(metadata['provenance'])
      ? (metadata['provenance'] as Record<string, unknown>)
      : undefined;
  const metaProvIngested = parseCandidateDate(metaProv?.['ingestedAt']);
  if (metaProvIngested) out.metaProvenanceIngestedAt = metaProvIngested;
  const metaProvObserved = parseCandidateDate(metaProv?.['observedAt']);
  if (metaProvObserved) out.metaProvenanceObservedAt = metaProvObserved;
  return out;
}

function buildCandidateMetadataView(doc: GlobalEventDoc): Record<string, unknown> {
  const meta: Record<string, unknown> = {};
  if (doc.ongoing === true) {
    meta['ongoing'] = true;
  }
  if (doc.endTimestamp instanceof Date && Number.isFinite(doc.endTimestamp.getTime())) {
    meta['ongoing'] = false;
    meta['endDate'] = doc.endTimestamp.toISOString();
  }
  const cm = doc.candidateMeta;
  if (cm && typeof cm === 'object') {
    if (cm.hasExactCoordinates === true) {
      meta['coordinates'] = { latitude: doc.location.lat, longitude: doc.location.lng };
    }
    if (typeof cm.mag === 'number' && Number.isFinite(cm.mag)) {
      meta['mag'] = cm.mag;
    }
    if (cm.earthquakeLike === true) {
      meta['type'] = 'earthquake';
    }
    if (typeof cm.sourceEventId === 'string' && cm.sourceEventId) {
      meta['sourceEventId'] = cm.sourceEventId;
    }
    if (typeof cm.asn === 'string' && cm.asn) {
      meta['asn'] = cm.asn;
    }
    if (typeof cm.iodaDatasource === 'string' && cm.iodaDatasource) {
      meta['iodaDatasource'] = cm.iodaDatasource;
    }
    if (typeof cm.feedOwnership === 'string' && cm.feedOwnership) {
      meta['feedOwnership'] = cm.feedOwnership;
    }
    if (typeof cm.feedAudience === 'string' && cm.feedAudience) {
      meta['feedAudience'] = cm.feedAudience;
    }
    if (typeof cm.collectorNodeId === 'string' && cm.collectorNodeId) {
      meta['collectorNodeId'] = cm.collectorNodeId;
    }
    const collectorIngestedAt = parseCandidateDate(cm.collectorIngestedAt);
    if (collectorIngestedAt) {
      meta['collectorIngestedAt'] = collectorIngestedAt.toISOString();
    }
    const metaProvIngested = parseCandidateDate(cm.metaProvenanceIngestedAt);
    const metaProvObserved = parseCandidateDate(cm.metaProvenanceObservedAt);
    if (metaProvIngested || metaProvObserved) {
      meta['provenance'] = {
        ...(metaProvIngested ? { ingestedAt: metaProvIngested.toISOString() } : {}),
        ...(metaProvObserved ? { observedAt: metaProvObserved.toISOString() } : {}),
      };
    }
  }
  return meta;
}

function eventSignature(doc: GlobalEventDoc): string {
  const base = [
    doc.source,
    doc.category,
    normalizeTitle(doc.title),
    roundCoord(doc.location.lat),
    roundCoord(doc.location.lng),
    bucketTimestamp(doc.timestamp),
  ].join('|');
  if (doc.category === 'network') {
    const netMeta = doc.candidateMeta
      ? {
          sourceEventId: doc.candidateMeta.sourceEventId,
          asn: doc.candidateMeta.asn,
          iodaDatasource: doc.candidateMeta.iodaDatasource,
        }
      : (doc.metadata ?? {});
    return `${base}${buildNetworkEventSignatureSuffix(doc.eventId, netMeta)}`;
  }
  return base;
}

function hasExactCoordinates(doc: GlobalEventDoc): boolean {
  if (typeof doc.candidateMeta?.hasExactCoordinates === 'boolean') {
    return doc.candidateMeta.hasExactCoordinates;
  }
  const coords = (doc.metadata ?? {})['coordinates'] as
    | { latitude?: number; longitude?: number }
    | undefined;
  return Number.isFinite(coords?.latitude) && Number.isFinite(coords?.longitude);
}

function locationSpecificityScore(doc: GlobalEventDoc): number {
  const label = typeof doc.location?.label === 'string' ? doc.location.label.trim() : '';
  let score = 0;
  if (hasExactCoordinates(doc)) score += 100;
  if (label.length >= 24) score += 5;
  if (/[0-9]/.test(label)) score += 3;
  if (label.includes(',')) score += 2;
  return score;
}

function sourcePriority(source: string): number {
  if (typeof source !== 'string') return 0;
  if (source === 'USGS') return 5;
  if (source === 'GDACS') return 4;
  if (source === 'ReliefWeb') return 3;
  if (source === 'GDELT') return 2;
  if (source.startsWith('RSS:')) return 1;
  return 0;
}

function earthquakeMagnitude(doc: GlobalEventDoc): number | null {
  if (typeof doc.candidateMeta?.mag === 'number' && Number.isFinite(doc.candidateMeta.mag)) {
    return doc.candidateMeta.mag;
  }
  const raw = (doc.metadata ?? {})['mag'];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
}

function isEarthquakeLike(doc: GlobalEventDoc): boolean {
  if (doc.category !== 'environmental') return false;
  if (typeof doc.candidateMeta?.earthquakeLike === 'boolean') {
    return doc.candidateMeta.earthquakeLike;
  }

  const meta = doc.metadata ?? {};
  const metadataType = normalizeText(typeof meta['type'] === 'string' ? meta['type'] : '');
  const text = `${normalizeText(doc.title)} ${normalizeText(doc.description ?? '')} ${normalizeText(doc.location?.label)}`;
  return (
    metadataType.includes('earthquake') || text.includes('earthquake') || text.includes(' seismic ')
  );
}

function geoDistanceDegrees(a: GlobalEventDoc, b: GlobalEventDoc): number {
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

function labelsOverlap(a: GlobalEventDoc, b: GlobalEventDoc): boolean {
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

function sameCountryHint(a: GlobalEventDoc, b: GlobalEventDoc): boolean {
  if (a.location.countryCode && b.location.countryCode) {
    return a.location.countryCode.toLowerCase() === b.location.countryCode.toLowerCase();
  }
  return labelsOverlap(a, b);
}

function areCorrelatedEarthquakeDocs(a: GlobalEventDoc, b: GlobalEventDoc): boolean {
  if (a.source === b.source) return false;
  if (!isEarthquakeLike(a) || !isEarthquakeLike(b)) return false;

  const aTs = a.timestamp.getTime();
  const bTs = b.timestamp.getTime();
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

function compareDocQuality(a: GlobalEventDoc, b: GlobalEventDoc): number {
  const specificityDelta = locationSpecificityScore(a) - locationSpecificityScore(b);
  if (specificityDelta !== 0) return specificityDelta;

  const sourceDelta = sourcePriority(a.source) - sourcePriority(b.source);
  if (sourceDelta !== 0) return sourceDelta;

  const magA = earthquakeMagnitude(a) ?? a.magnitude ?? 0;
  const magB = earthquakeMagnitude(b) ?? b.magnitude ?? 0;
  if (magA !== magB) return magA - magB;

  return a.timestamp.getTime() - b.timestamp.getTime();
}

/**
 * Field-level changes between the stored version of an event and its
 * re-ingested version. Only substantive changes count: retitles, severity
 * moves, and location moves beyond coordinate noise. Powers the append-only
 * history — a source revising its framing after publication is signal.
 */
export function diffEventChanges(
  prev: { title: string; severity: string; location: { lat: number; lng: number; label: string } },
  next: { title: string; severity: string; location: { lat: number; lng: number; label: string } },
): Array<{ field: string; previous: string; next: string }> {
  const changes: Array<{ field: string; previous: string; next: string }> = [];
  if (normalizeTitle(prev.title) !== normalizeTitle(next.title)) {
    changes.push({ field: 'title', previous: prev.title, next: next.title });
  }
  if (prev.severity !== next.severity) {
    changes.push({ field: 'severity', previous: prev.severity, next: next.severity });
  }
  const labelChanged = (prev.location.label ?? '') !== (next.location.label ?? '');
  const moved =
    Math.abs((prev.location.lat ?? 0) - (next.location.lat ?? 0)) > 0.5 ||
    Math.abs((prev.location.lng ?? 0) - (next.location.lng ?? 0)) > 0.5;
  if (labelChanged || moved) {
    changes.push({
      field: 'location',
      previous: `${prev.location.label} (${prev.location.lat?.toFixed?.(2)}, ${prev.location.lng?.toFixed?.(2)})`,
      next: `${next.location.label} (${next.location.lat?.toFixed?.(2)}, ${next.location.lng?.toFixed?.(2)})`,
    });
  }
  return changes;
}

// ---------------------------------------------------------------------------
// Query options
// ---------------------------------------------------------------------------

export interface GlobalEventQueryOptions {
  category?: string;
  region?: string;
  severity?: string;
  limit?: number;
  since?: string;
  /** Optional clock override (ISO-8601) for deterministic ongoing staleness evaluation. */
  now?: string;
  /** Aggregate UTF-8 serialized byte ceiling for Phase 2 hydration. */
  maxHydratedBytes?: number;
  /** Optional selector executed against lightweight projected candidates before full hydration. */
  selectCandidates?: (candidates: GlobalEvent[], nowMs: number) => GlobalEvent[];
  /** Return projected candidates without running Phase 2 full-document hydration. */
  projectedOnly?: boolean;
  /** Throw RecentEventsTimeoutError if candidate queries time out instead of returning []. */
  throwOnCandidateTimeout?: boolean;
  /** Throw RecentEventsReadError if a transient read error prevents verifying returned events. */
  throwOnReadError?: boolean;
  /** Invoked when a timeout or transient read error caused partial results to be returned so callers skip caching. */
  onIncompleteRead?: () => void;
}

export const MAX_PERSISTED_EVENT_BSON_BYTES = 12 * 1024 * 1024;
export const MAX_PERSISTED_METADATA_NODES = 32_768;
export const DEFAULT_MAX_RECENT_HYDRATED_BYTES = 8 * 1024 * 1024;
const PAYLOAD_BYTES_VERSION = 2;
export const MAX_EVENT_ID_BYTES = 1024;
export const MAX_EVENT_SOURCE_BYTES = 1024;
export const MAX_EVENT_TITLE_BYTES = 2048;
export const MAX_EVENT_LOCATION_LABEL_BYTES = 1280;
export const MAX_EVENT_LOCATION_REGION_BYTES = 512;
export const MAX_EVENT_LOCATION_COUNTRY_BYTES = 64;
const FIND_CANDIDATE_PAGE_SIZE = 50;

function truncateUtf8Bytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0 || !value) return '';
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  let bytes = 0;
  let out = '';
  for (const ch of value) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out;
}

function boundedAggStr(fieldPath: string, maxChars: number): Record<string, unknown> {
  return {
    $cond: [
      { $eq: [{ $type: fieldPath }, 'string'] },
      { $substrCP: [fieldPath, 0, maxChars] },
      '$$REMOVE',
    ],
  };
}

function boundedAggStrOrDate(fieldPath: string, maxChars: number): Record<string, unknown> {
  return {
    $switch: {
      branches: [
        { case: { $eq: [{ $type: fieldPath }, 'date'] }, then: fieldPath },
        {
          case: { $eq: [{ $type: fieldPath }, 'string'] },
          then: { $substrCP: [fieldPath, 0, maxChars] },
        },
      ],
      default: '$$REMOVE',
    },
  };
}

function boundedAggDate(fieldPath: string): Record<string, unknown> {
  return {
    $cond: [
      { $in: [{ $type: fieldPath }, ['date', 'string']] },
      {
        $convert: {
          input: {
            $cond: [
              { $eq: [{ $type: fieldPath }, 'string'] },
              { $substrCP: [fieldPath, 0, 64] },
              fieldPath,
            ],
          },
          to: 'date',
          onError: null,
          onNull: null,
        },
      },
      '$$REMOVE',
    ],
  };
}

const MAX_SAFE_BSON_INT = Number.MAX_SAFE_INTEGER;

function aggIsValidIntSeqExpr(expr: unknown, minValue: number): Record<string, unknown> {
  const isSupportedNumType: Record<string, unknown> = {
    $in: [{ $type: expr }, ['int', 'long', 'double']],
  };
  const safeNum: Record<string, unknown> = {
    $cond: [isSupportedNumType, expr, -1],
  };
  return {
    $and: [
      isSupportedNumType,
      { $eq: [{ $subtract: [safeNum, safeNum] }, 0] },
      { $gte: [safeNum, minValue] },
      { $lte: [safeNum, MAX_SAFE_BSON_INT] },
      { $eq: [{ $floor: safeNum }, safeNum] },
    ],
  };
}

function aggSafeNullableNonNegativeInt(
  fieldPath: string,
  invalidFallback: number,
): Record<string, unknown> {
  return {
    $cond: [
      { $in: [{ $type: fieldPath }, ['missing', 'null']] },
      0,
      {
        $cond: [aggIsValidIntSeqExpr(fieldPath, 0), fieldPath, invalidFallback],
      },
    ],
  };
}

const VERSIONED_PAYLOAD_BYTES_PREDICATE: Record<string, unknown> = {
  $and: [
    aggIsValidIntSeqExpr('$payloadBytes', 1),
    aggIsValidIntSeqExpr('$payloadBytesVersion', PAYLOAD_BYTES_VERSION),
  ],
};

const VERSIONED_LIVE_PAYLOAD_BYTES_PREDICATE: Record<string, unknown> = {
  $and: [
    aggIsValidIntSeqExpr('$livePayloadBytes', 1),
    aggIsValidIntSeqExpr('$payloadBytesVersion', PAYLOAD_BYTES_VERSION),
  ],
};

const VERSIONED_ANY_PAYLOAD_BYTES_PREDICATE: Record<string, unknown> = {
  $or: [VERSIONED_LIVE_PAYLOAD_BYTES_PREDICATE, VERSIONED_PAYLOAD_BYTES_PREDICATE],
};

const VERSIONED_PAYLOAD_BYTES_EXPR: Record<string, unknown> = {
  $cond: [VERSIONED_PAYLOAD_BYTES_PREDICATE, '$payloadBytes', { $bsonSize: '$$ROOT' }],
};

const VERSIONED_LIVE_PAYLOAD_BYTES_EXPR: Record<string, unknown> = {
  $cond: [
    VERSIONED_LIVE_PAYLOAD_BYTES_PREDICATE,
    '$livePayloadBytes',
    VERSIONED_PAYLOAD_BYTES_EXPR,
  ],
};

const HAS_PLAIN_LAST_COMMITTED_SNAPSHOT_EXPR: Record<string, unknown> = {
  $and: [
    { $eq: [{ $type: '$lastCommittedSnapshot' }, 'object'] },
    { $eq: [{ $type: '$lastCommittedSnapshot._bsontype' }, 'missing'] },
  ],
};

const VERSIONED_FALLBACK_PAYLOAD_BYTES_PREDICATE: Record<string, unknown> = {
  $and: [
    aggIsValidIntSeqExpr('$fallbackPayloadBytes', 1),
    aggIsValidIntSeqExpr('$payloadBytesVersion', PAYLOAD_BYTES_VERSION),
  ],
};

const VERSIONED_FALLBACK_PAYLOAD_BYTES_EXPR: Record<string, unknown> = {
  $cond: [
    VERSIONED_FALLBACK_PAYLOAD_BYTES_PREDICATE,
    '$fallbackPayloadBytes',
    {
      $cond: [HAS_PLAIN_LAST_COMMITTED_SNAPSHOT_EXPR, { $bsonSize: '$lastCommittedSnapshot' }, 0],
    },
  ],
};

const RECENT_CANDIDATE_AGGREGATE_PROJECT: Record<string, unknown> = {
  _id: 1,
  eventIdTruncated: {
    $gt: [
      { $strLenCP: { $cond: [{ $eq: [{ $type: '$eventId' }, 'string'] }, '$eventId', ''] } },
      MAX_EVENT_ID_BYTES,
    ],
  },
  eventId: {
    $cond: [
      { $eq: [{ $type: '$eventId' }, 'string'] },
      {
        $cond: [
          {
            $gt: [
              {
                $strLenCP: { $cond: [{ $eq: [{ $type: '$eventId' }, 'string'] }, '$eventId', ''] },
              },
              MAX_EVENT_ID_BYTES,
            ],
          },
          {
            $concat: [
              {
                $substrCP: [
                  { $cond: [{ $eq: [{ $type: '$eventId' }, 'string'] }, '$eventId', ''] },
                  0,
                  Math.max(1, MAX_EVENT_ID_BYTES - 40),
                ],
              },
              '#',
              { $convert: { input: '$_id', to: 'string', onError: '', onNull: '' } },
            ],
          },
          '$eventId',
        ],
      },
      '$$REMOVE',
    ],
  },
  source: boundedAggStr('$source', MAX_EVENT_SOURCE_BYTES),
  category: 1,
  severity: 1,
  title: boundedAggStr('$title', MAX_EVENT_TITLE_BYTES),
  timestamp: 1,
  endTimestamp: 1,
  ongoing: 1,
  ongoingUntil: 1,
  revisionSeq: 1,
  hasLastCommittedSnapshot: HAS_PLAIN_LAST_COMMITTED_SNAPSHOT_EXPR,
  fallbackPayloadBytes: VERSIONED_FALLBACK_PAYLOAD_BYTES_EXPR,
  hasStoredFallbackPayloadBytes: VERSIONED_FALLBACK_PAYLOAD_BYTES_PREDICATE,
  magnitude: 1,
  expiresAt: 1,
  hasStoredPayloadBytes: VERSIONED_ANY_PAYLOAD_BYTES_PREDICATE,
  payloadBytes: VERSIONED_LIVE_PAYLOAD_BYTES_EXPR,
  location: {
    lat: '$location.lat',
    lng: '$location.lng',
    label: boundedAggStr('$location.label', MAX_EVENT_LOCATION_LABEL_BYTES),
    countryCode: boundedAggStr('$location.countryCode', MAX_EVENT_LOCATION_COUNTRY_BYTES),
    region: boundedAggStr('$location.region', MAX_EVENT_LOCATION_REGION_BYTES),
  },
  provenance: {
    $cond: [
      { $eq: [{ $type: '$provenance' }, 'object'] },
      {
        sourceTier: boundedAggStr('$provenance.sourceTier', 64),
        observationType: boundedAggStr('$provenance.observationType', 64),
        observedAt: boundedAggStrOrDate('$provenance.observedAt', 64),
        ingestedAt: boundedAggStrOrDate('$provenance.ingestedAt', 64),
        degradedMode: {
          $cond: [
            { $eq: [{ $type: '$provenance.degradedMode' }, 'bool'] },
            '$provenance.degradedMode',
            '$$REMOVE',
          ],
        },
        privacyScope: boundedAggStr('$provenance.privacyScope', 64),
      },
      '$$REMOVE',
    ],
  },
  candidateMeta: {
    $ifNull: [
      '$candidateMeta',
      {
        hasExactCoordinates: {
          $and: [
            { $isNumber: '$metadata.coordinates.latitude' },
            { $isNumber: '$metadata.coordinates.longitude' },
          ],
        },
        mag: {
          $cond: [{ $isNumber: '$metadata.mag' }, '$metadata.mag', '$$REMOVE'],
        },
        earthquakeLike: {
          $cond: [
            { $eq: ['$category', 'environmental'] },
            {
              $or: [
                {
                  $regexMatch: {
                    input: {
                      $cond: [
                        { $eq: [{ $type: '$metadata.type' }, 'string'] },
                        { $substrCP: ['$metadata.type', 0, 128] },
                        '',
                      ],
                    },
                    regex: 'earthquake',
                    options: 'i',
                  },
                },
                {
                  $regexMatch: {
                    input: {
                      $concat: [
                        {
                          $cond: [
                            { $eq: [{ $type: '$title' }, 'string'] },
                            { $substrCP: ['$title', 0, 512] },
                            '',
                          ],
                        },
                        ' ',
                        {
                          $cond: [
                            { $eq: [{ $type: '$description' }, 'string'] },
                            { $substrCP: ['$description', 0, 512] },
                            '',
                          ],
                        },
                        ' ',
                        {
                          $cond: [
                            { $eq: [{ $type: '$location.label' }, 'string'] },
                            { $substrCP: ['$location.label', 0, 512] },
                            '',
                          ],
                        },
                      ],
                    },
                    regex: 'earthquake|[^a-z0-9,-]seismic[^a-z0-9,-]',
                    options: 'i',
                  },
                },
              ],
            },
            '$$REMOVE',
          ],
        },
        sourceEventId: boundedAggStr('$metadata.sourceEventId', 256),
        asn: {
          $switch: {
            branches: [
              {
                case: { $eq: [{ $type: '$metadata.asn' }, 'string'] },
                then: { $substrCP: ['$metadata.asn', 0, 64] },
              },
              {
                case: { $isNumber: '$metadata.asn' },
                then: {
                  $substrCP: [
                    { $convert: { input: '$metadata.asn', to: 'string', onError: '', onNull: '' } },
                    0,
                    64,
                  ],
                },
              },
            ],
            default: '$$REMOVE',
          },
        },
        iodaDatasource: {
          $cond: [
            { $eq: [{ $type: '$metadata.iodaDatasource' }, 'string'] },
            { $toLower: { $substrCP: ['$metadata.iodaDatasource', 0, 64] } },
            '$$REMOVE',
          ],
        },
        feedOwnership: boundedAggStr('$metadata.feedOwnership', 64),
        feedAudience: boundedAggStr('$metadata.feedAudience', 64),
        collectorNodeId: {
          $ifNull: [
            boundedAggStr('$metadata.collectorNodeId', 128),
            boundedAggStr('$metadata.sidecar.collectorNodeId', 128),
          ],
        },
        collectorIngestedAt: boundedAggDate('$metadata.collectorIngestedAt'),
        metaProvenanceIngestedAt: boundedAggDate('$metadata.provenance.ingestedAt'),
        metaProvenanceObservedAt: boundedAggDate('$metadata.provenance.observedAt'),
      },
    ],
  },
};

function hasSelectionFieldDrift(
  cand: GlobalEvent,
  hydrated: GlobalEvent,
  candDoc?: GlobalEventDoc,
  hydratedDoc?: GlobalEventDoc,
): boolean {
  const cMeta = cand.metadata ?? {};
  const hMeta = hydrated.metadata ?? {};
  const boundedEq = (a: string | undefined, b: string | undefined, maxBytes: number): boolean =>
    truncateUtf8Bytes(a ?? '', maxBytes) === truncateUtf8Bytes(b ?? '', maxBytes);
  const cProv = cand.provenance;
  const hProv = hydrated.provenance;
  const baseDrift =
    cand.revisionSeq !== hydrated.revisionSeq ||
    !boundedEq(cand.source, hydrated.source, MAX_EVENT_SOURCE_BYTES) ||
    cand.category !== hydrated.category ||
    cand.severity !== hydrated.severity ||
    !boundedEq(cand.title, hydrated.title, MAX_EVENT_TITLE_BYTES) ||
    cand.timestamp !== hydrated.timestamp ||
    cand.expiresAt !== hydrated.expiresAt ||
    cand.magnitude !== hydrated.magnitude ||
    cand.location?.lat !== hydrated.location?.lat ||
    cand.location?.lng !== hydrated.location?.lng ||
    !boundedEq(cand.location?.label, hydrated.location?.label, MAX_EVENT_LOCATION_LABEL_BYTES) ||
    !boundedEq(
      cand.location?.countryCode,
      hydrated.location?.countryCode,
      MAX_EVENT_LOCATION_COUNTRY_BYTES,
    ) ||
    !boundedEq(cand.location?.region, hydrated.location?.region, MAX_EVENT_LOCATION_REGION_BYTES) ||
    (cProv?.sourceTier ?? null) !== (hProv?.sourceTier ?? null) ||
    (cProv?.observationType ?? null) !== (hProv?.observationType ?? null) ||
    (cProv?.privacyScope ?? null) !== (hProv?.privacyScope ?? null) ||
    (cProv?.ingestedAt ?? null) !== (hProv?.ingestedAt ?? null) ||
    (cProv?.observedAt ?? null) !== (hProv?.observedAt ?? null) ||
    (cProv?.degradedMode ?? null) !== (hProv?.degradedMode ?? null) ||
    Boolean(cMeta['ongoing'] === true) !== Boolean(hMeta['ongoing'] === true) ||
    Boolean(cMeta['ongoingStale'] === true) !== Boolean(hMeta['ongoingStale'] === true) ||
    (cMeta['ongoingUntil'] ?? null) !== (hMeta['ongoingUntil'] ?? null) ||
    (cMeta['endDate'] ?? null) !== (hMeta['endDate'] ?? null) ||
    (cMeta['feedOwnership'] ?? null) !== (hMeta['feedOwnership'] ?? null) ||
    (cMeta['feedAudience'] ?? null) !== (hMeta['feedAudience'] ?? null) ||
    (readMetadataProvenanceIngestedAt(cMeta) ?? null) !==
      (readMetadataProvenanceIngestedAt(hMeta) ?? null);
  if (baseDrift) return true;

  const hCm = buildBoundedCandidateMeta(
    hydrated.category,
    hMeta,
    hydratedDoc?.title ?? hydrated.title ?? '',
    hydratedDoc?.description ?? hydrated.description ?? '',
    hydratedDoc?.location?.label ?? hydrated.location?.label ?? '',
  );
  const cCm =
    candDoc?.candidateMeta ??
    buildBoundedCandidateMeta(
      cand.category,
      cMeta,
      cand.title ?? '',
      cand.description ?? '',
      cand.location?.label ?? '',
    );
  const dateMsOrNull = (val: unknown): number | null => {
    const d = parseCandidateDate(val);
    return d ? d.getTime() : null;
  };
  return (
    Boolean(cCm.hasExactCoordinates) !== Boolean(hCm.hasExactCoordinates) ||
    (cCm.mag ?? null) !== (hCm.mag ?? null) ||
    Boolean(cCm.earthquakeLike) !== Boolean(hCm.earthquakeLike) ||
    (cCm.sourceEventId ?? null) !== (hCm.sourceEventId ?? null) ||
    (cCm.asn ?? null) !== (hCm.asn ?? null) ||
    (cCm.iodaDatasource ?? null) !== (hCm.iodaDatasource ?? null) ||
    (cCm.feedOwnership ?? null) !== (hCm.feedOwnership ?? null) ||
    (cCm.feedAudience ?? null) !== (hCm.feedAudience ?? null) ||
    (cCm.collectorNodeId ?? null) !== (hCm.collectorNodeId ?? null) ||
    dateMsOrNull(cCm.collectorIngestedAt) !== dateMsOrNull(hCm.collectorIngestedAt) ||
    dateMsOrNull(cCm.metaProvenanceIngestedAt) !== dateMsOrNull(hCm.metaProvenanceIngestedAt) ||
    dateMsOrNull(cCm.metaProvenanceObservedAt) !== dateMsOrNull(hCm.metaProvenanceObservedAt)
  );
}

const RECENT_CANDIDATE_PROJECTION: Record<string, 1> = {
  _id: 1,
  eventId: 1,
  source: 1,
  category: 1,
  severity: 1,
  title: 1,
  timestamp: 1,
  endTimestamp: 1,
  ongoing: 1,
  ongoingUntil: 1,
  revisionSeq: 1,
  location: 1,
  magnitude: 1,
  expiresAt: 1,
  'provenance.sourceTier': 1,
  'provenance.observationType': 1,
  'provenance.observedAt': 1,
  'provenance.ingestedAt': 1,
  'provenance.degradedMode': 1,
  'provenance.privacyScope': 1,
  payloadBytes: 1,
  livePayloadBytes: 1,
  fallbackPayloadBytes: 1,
  payloadBytesVersion: 1,
  candidateMeta: 1,
  'lastCommittedSnapshot.revisionSeq': 1,
  'lastCommittedSnapshot._bsontype': 1,
};

const LAST_COMMITTED_CANDIDATE_PROJECTION: Record<string, 1> = {
  _id: 1,
  eventId: 1,
  revisionSeq: 1,
  fallbackPayloadBytes: 1,
  payloadBytesVersion: 1,
  'lastCommittedSnapshot._bsontype': 1,
  'lastCommittedSnapshot.eventId': 1,
  'lastCommittedSnapshot.revisionSeq': 1,
  'lastCommittedSnapshot.source': 1,
  'lastCommittedSnapshot.category': 1,
  'lastCommittedSnapshot.severity': 1,
  'lastCommittedSnapshot.title': 1,
  'lastCommittedSnapshot.timestamp': 1,
  'lastCommittedSnapshot.endTimestamp': 1,
  'lastCommittedSnapshot.ongoing': 1,
  'lastCommittedSnapshot.ongoingUntil': 1,
  'lastCommittedSnapshot.magnitude': 1,
  'lastCommittedSnapshot.expiresAt': 1,
  'lastCommittedSnapshot.location': 1,
  'lastCommittedSnapshot.candidateMeta': 1,
  'lastCommittedSnapshot.provenance._bsontype': 1,
  'lastCommittedSnapshot.provenance.sourceTier': 1,
  'lastCommittedSnapshot.provenance.observationType': 1,
  'lastCommittedSnapshot.provenance.observedAt': 1,
  'lastCommittedSnapshot.provenance.ingestedAt': 1,
  'lastCommittedSnapshot.provenance.degradedMode': 1,
  'lastCommittedSnapshot.provenance.privacyScope': 1,
};

export class EventPayloadTooLargeError extends Error {
  readonly isPermanentValidationError = true;
  readonly eventId: string;
  readonly byteLength: number;
  readonly maxBytes: number;

  constructor(eventId: string, byteLength: number, maxBytes = MAX_PERSISTED_EVENT_BSON_BYTES) {
    super(
      `Event ${eventId} exceeds maximum persisted BSON size (${byteLength} > ${maxBytes} bytes)`,
    );
    this.name = 'EventPayloadTooLargeError';
    this.eventId = eventId;
    this.byteLength = byteLength;
    this.maxBytes = maxBytes;
  }
}

export class EventMetadataTooDeepError extends Error {
  readonly isPermanentValidationError = true;
  readonly eventId: string;
  readonly maxDepth: number;

  constructor(eventId: string, maxDepth = MAX_CANONICAL_METADATA_DEPTH) {
    super(`Event ${eventId} metadata exceeds maximum nesting depth (${maxDepth})`);
    this.name = 'EventMetadataTooDeepError';
    this.eventId = eventId;
    this.maxDepth = maxDepth;
  }
}

export class InvalidEventPayloadError extends Error {
  readonly isPermanentValidationError = true;
  readonly eventId: string;

  constructor(eventId: string, reason: string) {
    super(`Event ${eventId} rejected: ${reason}`);
    this.name = 'InvalidEventPayloadError';
    this.eventId = eventId;
  }
}

class OutboxCollisionError extends Error {
  readonly isOutboxCollision = true;

  constructor(message: string) {
    super(message);
    this.name = 'OutboxCollisionError';
  }
}

export class ZoneAggregationTimeoutError extends Error {
  readonly code = 'ZONE_AGGREGATION_TIMEOUT';

  constructor(message: string) {
    super(message);
    this.name = 'ZoneAggregationTimeoutError';
  }
}

export class ZoneAggregationReadError extends Error {
  readonly code = 'ZONE_AGGREGATION_READ_ERROR';

  constructor(message: string) {
    super(message);
    this.name = 'ZoneAggregationReadError';
  }
}

export class RecentEventsTimeoutError extends Error {
  readonly code = 'RECENT_EVENTS_TIMEOUT';

  constructor(message: string) {
    super(message);
    this.name = 'RecentEventsTimeoutError';
  }
}

export class RecentEventsReadError extends Error {
  readonly code = 'RECENT_EVENTS_READ_ERROR';

  constructor(message: string) {
    super(message);
    this.name = 'RecentEventsReadError';
  }
}

export interface GlobalEventUpsertResult {
  accepted: boolean;
  current?: GlobalEvent;
  revisionSeq?: number;
  ledgerRevisionSeq?: number;
  contentChanged?: boolean;
  createdFresh?: boolean;
  supersededByUncommitted?: boolean;
}

// ---------------------------------------------------------------------------
// Repository
// ---------------------------------------------------------------------------

const MAX_UNPUBLISHED_SNAPSHOTS = 1000;
const MAX_TRACKED_ABANDONED_SEQS = 64;

/**
 * Persists and queries GlobalEvent records with durable lifecycle/outbox CAS guarantees.
 *
 * Requires MongoDB 5.2+ (staging promotion CAS uses `$sortArray` and bounded zone
 * aggregation uses `$topN`).
 */
@Injectable()
export class GlobalEventRepository implements OnModuleInit {
  private readonly logger = new Logger(GlobalEventRepository.name);
  private repo!: Repository<GlobalEventDoc>;
  private historyRepo?: Repository<GlobalEventHistoryDoc>;
  private archiveRepo?: Repository<GlobalEventArchiveDoc>;
  private closureRepo?: Repository<GlobalEventClosureDoc>;
  private outboxRepo?: Repository<GlobalEventFoldOutboxDoc>;
  private foldJournalRepo?: Repository<FoldJournalEntry>;
  private readonly writeLocks = new Map<string, Promise<void>>();
  private readonly localContentPersistedHrNs = new Map<string, bigint>();
  private readonly instanceId = randomUUID();
  private legacySnapshotScanCursorEventId: string | null = null;
  private committedLegacyFallbackCursorEventId: string | null = null;
  private staleUncommittedTipCursorEventId: string | null = null;
  private outboxSweepSeq = 0;
  private lastOutboxBacklogWarnMs = 0;
  private outboxScanCursor: {
    nextAttemptAtMs: number | null;
    seq: number;
    eventId: string;
  } | null = null;
  private initialized = false;
  private initPromise: Promise<void> | null = null;

  constructor(private readonly databaseService: DatabaseService) {}

  private recordLocalContentPersistedHrNs(eventId: string): void {
    if (this.localContentPersistedHrNs.has(eventId)) {
      this.localContentPersistedHrNs.delete(eventId);
    }
    this.localContentPersistedHrNs.set(eventId, process.hrtime.bigint());
    if (this.localContentPersistedHrNs.size > 2000) {
      const oldest = this.localContentPersistedHrNs.keys().next().value;
      if (oldest !== undefined) {
        this.localContentPersistedHrNs.delete(oldest);
      }
    }
  }

  private isLedgerClosed(doc: GlobalEventClosureDoc): boolean {
    return Boolean(
      doc.closed === true || doc.closedAt instanceof Date || doc.endTimestamp instanceof Date,
    );
  }

  private readClosedWatermarkMs(doc: GlobalEventClosureDoc): number | null {
    if (doc.closedIngestedAt !== undefined && doc.closedIngestedAt !== null) {
      return this.toComparableMs(doc.closedIngestedAt);
    }
    return this.isLedgerClosed(doc) ? this.toComparableMs(doc.ingestedAt) : null;
  }

  private readDocIngestedAtMs(doc: {
    provenance?: { ingestedAt?: unknown } | null;
    metadata?: unknown;
  }): number | null {
    return this.toComparableMs(
      doc.provenance?.ingestedAt ?? readMetadataProvenanceIngestedAt(doc.metadata),
    );
  }

  private isSupersededByLedgerWatermark(
    ledger: GlobalEventClosureDoc,
    candClosed: boolean,
    candIngestedMs: number | null,
    candCollectorNodeId: string | null,
    candCollectorOrderMs: number | null,
    candFingerprint?: string,
  ): boolean {
    const ledgerClosed = this.isLedgerClosed(ledger);
    if (ledgerClosed && !candClosed) {
      return true;
    }
    if (!ledgerClosed && candClosed) {
      return false;
    }
    const parsedRevSeq = this.readValidLiveRevisionSeq(ledger);
    const parsedCommittedSeq = this.readNonNegativeIntCounter(ledger.liveCommittedSeq);
    const isTipAbandonedAfterCommitted =
      parsedCommittedSeq !== null &&
      parsedCommittedSeq >= 1 &&
      parsedRevSeq > parsedCommittedSeq &&
      this.isSeqAbandonedInLedger(ledger, parsedRevSeq);
    const isIncompleteMatchingRevision =
      candFingerprint !== undefined &&
      ledger.contentFingerprint === candFingerprint &&
      ledgerClosed === candClosed &&
      !isTipAbandonedAfterCommitted &&
      (parsedRevSeq < 1 ||
        parsedCommittedSeq === null ||
        parsedCommittedSeq < parsedRevSeq ||
        this.isSeqAbandonedInLedger(ledger, parsedRevSeq));
    if (
      ledger.collectorNodeId &&
      candCollectorNodeId &&
      ledger.collectorNodeId === candCollectorNodeId &&
      candCollectorOrderMs !== null
    ) {
      const collectorWm = ledgerClosed
        ? this.toComparableMs(ledger.closedCollectorOrderAt ?? ledger.collectorOrderAt)
        : this.toComparableMs(ledger.collectorOrderAt);
      if (collectorWm !== null) {
        if (candCollectorOrderMs < collectorWm) return true;
        if (candCollectorOrderMs > collectorWm) return false;
        if (isIncompleteMatchingRevision) return false;
        const pairedIngestedWm = ledgerClosed
          ? this.toComparableMs(
              ledger.closedCollectorOrderIngestedAt ?? ledger.closedIngestedAt ?? ledger.ingestedAt,
            )
          : this.toComparableMs(ledger.collectorOrderIngestedAt ?? ledger.ingestedAt);
        return (
          pairedIngestedWm !== null && candIngestedMs !== null && candIngestedMs < pairedIngestedWm
        );
      }
    }
    if (isIncompleteMatchingRevision) {
      return false;
    }
    if (ledgerClosed && candClosed) {
      const closedWm = this.readClosedWatermarkMs(ledger);
      return closedWm !== null && candIngestedMs !== null && candIngestedMs < closedWm;
    }
    if (!ledgerClosed && !candClosed) {
      const openWm = this.toComparableMs(ledger.ingestedAt);
      return openWm !== null && candIngestedMs !== null && candIngestedMs < openWm;
    }
    return false;
  }

  private async withEventWriteLock<T>(eventId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.writeLocks.get(eventId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.catch(() => undefined).then(() => next);
    this.writeLocks.set(eventId, chained);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.writeLocks.get(eventId) === chained) {
        this.writeLocks.delete(eventId);
      }
    }
  }

  async onModuleInit() {
    await this.initializeRepository();
  }

  private async ensureRepoIndexes(repo: unknown): Promise<void> {
    const r = repo as {
      ensureIndexes?: () => Promise<void>;
      createIndexes?: () => Promise<void>;
    } | null;
    if (r && typeof r.ensureIndexes === 'function') {
      await r.ensureIndexes();
    } else if (r && typeof r.createIndexes === 'function') {
      await r.createIndexes();
    }
  }

  private initializeRepository(): Promise<void> {
    if (this.initialized) {
      return Promise.resolve();
    }
    if (this.initPromise) {
      return this.initPromise;
    }
    let settled = false;
    const pending = (async () => {
      try {
        try {
          this.databaseService.registerModel('GlobalEvent', GlobalEventModel);
        } catch {
          this.logger.warn('GlobalEvent model already registered');
        }

        this.repo = this.databaseService.getRepository<GlobalEventDoc>('GlobalEvent');
        try {
          this.databaseService.registerModel('GlobalEventHistory', GlobalEventHistoryModel);
          this.databaseService.registerModel('GlobalEventArchive', GlobalEventArchiveModel);
          this.databaseService.registerModel('GlobalEventClosure', GlobalEventClosureModel);
          this.databaseService.registerModel('GlobalEventFoldOutbox', GlobalEventFoldOutboxModel);
        } catch {
          this.logger.warn('GlobalEvent history/archive/closure/outbox models already registered');
        }
        this.historyRepo =
          this.databaseService.getRepository<GlobalEventHistoryDoc>('GlobalEventHistory');
        this.archiveRepo =
          this.databaseService.getRepository<GlobalEventArchiveDoc>('GlobalEventArchive');
        this.closureRepo =
          this.databaseService.getRepository<GlobalEventClosureDoc>('GlobalEventClosure');
        this.outboxRepo =
          this.databaseService.getRepository<GlobalEventFoldOutboxDoc>('GlobalEventFoldOutbox');
        try {
          this.databaseService.registerModel('FoldJournal', FoldJournalModel);
        } catch {
          this.logger.debug('FoldJournal model already registered');
        }
        try {
          this.foldJournalRepo =
            this.databaseService.getRepository<FoldJournalEntry>('FoldJournal');
        } catch {
          this.foldJournalRepo = undefined;
        }
        await Promise.all([
          this.ensureRepoIndexes(this.repo),
          this.ensureRepoIndexes(this.historyRepo),
          this.ensureRepoIndexes(this.archiveRepo),
          this.ensureRepoIndexes(this.closureRepo),
          this.ensureRepoIndexes(this.outboxRepo),
        ]);
        this.initialized = true;
        this.logger.log('GlobalEvent repository initialized');
      } catch (error: unknown) {
        this.closureRepo = undefined;
        this.outboxRepo = undefined;
        this.initialized = false;
        this.initPromise = null;
        const err = error as Error;
        this.logger.error(`Failed to initialize GlobalEvent repository: ${err.message}`, err.stack);
        throw error;
      } finally {
        settled = true;
      }
    })();
    if (!settled) {
      this.initPromise = pending;
    }
    return pending;
  }

  private async ensureInitialized(): Promise<void> {
    if (!this.initialized) {
      await this.initializeRepository();
    }
  }

  // ---------------------------------------------------------------------------
  // Write
  // ---------------------------------------------------------------------------

  /**
   * Per-zone activity counts computed IN the database: events binned into
   * `cellDeg`° lat/lng cells, split into last-24h vs prior counts, with the
   * distinct recent sources per cell. Powers surge detection — fetching a
   * week of raw events to count them in memory stopped working once volume
   * meant the newest-N cap couldn't span the baseline window.
   *
   * Applies the same placement-honesty rules as the maps: no global anchors,
   * and RSS events only when the headline geocoded (a feed-home fallback
   * would register the OUTLET's publish volume as zone activity).
   */
  async aggregateZoneActivity(options: {
    cellDeg: number;
    sinceMs: number;
    recentMs: number;
    throwOnTimeout?: boolean;
    throwOnReadError?: boolean;
  }): Promise<
    Array<{
      row: number;
      col: number;
      recent: number;
      prior: number;
      recentSources: string[];
      oldest: Date;
    }>
  > {
    await this.ensureInitialized();
    if (!this.repo.aggregate) return [];
    const ZONE_DEADLINE_MS = 15_000;
    const now = Date.now();
    const deadlineMs = now + ZONE_DEADLINE_MS;
    const remainingDeadlineMs = (): number => Math.max(1, deadlineMs - Date.now());
    const isMaxTimeError = (err: unknown): boolean =>
      (err as { code?: unknown } | null)?.code === 50 ||
      /MaxTimeMSExpired|exceeded time limit/i.test(String(err));
    const since = new Date(now - options.sinceMs);
    const recentCutoff = new Date(now - options.recentMs);

    interface ZoneAggRow {
      _id:
        | { kind?: 'zone'; row: number; col: number }
        | { kind: 'pending_summary' }
        | {
            kind: 'pending';
            row: number;
            col: number;
            eventId: string;
            liveSeq: number;
            liveEligible?: boolean;
            hasLegacySnap?: boolean;
            hasFallback?: boolean;
          };
      recent: number;
      prior: number;
      recentSources: string[];
      oldest: Date;
      pendingCount?: number;
    }
    interface PendingZoneRow {
      docId?: unknown;
      eventId: string;
      liveSeq: number;
      liveEligible: boolean;
      hasLegacySnap: boolean;
      hasFallback: boolean;
      row: number;
      col: number;
      recent: number;
      prior: number;
      recentSources: string[];
      oldest: Date;
    }
    const validLiveRevisionSeqExpr: Record<string, unknown> = {
      $or: [
        { $eq: [{ $type: '$revisionSeq' }, 'missing'] },
        { $eq: [{ $type: '$revisionSeq' }, 'null'] },
        aggIsValidIntSeqExpr('$revisionSeq', 1),
      ],
    };
    const hasClosureLedger = Boolean(
      this.closureRepo && this.closureRepo !== (this.repo as unknown),
    );
    const MAX_ZONE_RECENT_SOURCES = 16;
    const MAX_ZONE_PENDING_VALIDATE = 2_000;
    const normalizeZoneSource = (src: string): string =>
      Buffer.byteLength(src, 'utf8') <= MAX_EVENT_SOURCE_BYTES
        ? src
        : Array.from(src).slice(0, 256).join('');
    const boundedZoneSourceExpr = (fieldPath: string): Record<string, unknown> => ({
      $cond: [
        { $eq: [{ $type: fieldPath }, 'string'] },
        {
          $cond: [
            { $lte: [{ $strLenBytes: fieldPath }, MAX_EVENT_SOURCE_BYTES] },
            fieldPath,
            { $substrCP: [fieldPath, 0, 256] },
          ],
        },
        null,
      ],
    });
    const baseStage0Match: Record<string, unknown> = hasClosureLedger
      ? {
          $or: [
            { timestamp: { $gte: since } },
            {
              'lastCommittedSnapshot.revisionSeq': { $gte: 1 },
              'lastCommittedSnapshot.timestamp': { $gte: since },
            },
          ],
        }
      : {
          timestamp: { $gte: since },
        };
    const pipeline: Array<Record<string, unknown>> = [{ $match: baseStage0Match }];

    if (hasClosureLedger) {
      const safeAbandonedSeqsExpr = (prefix: string): Record<string, unknown> => ({
        $filter: {
          input: { $cond: [{ $isArray: `${prefix}abandonedSeqs` }, `${prefix}abandonedSeqs`, []] },
          as: 's',
          cond: aggIsValidIntSeqExpr('$$s', 1),
        },
      });
      const safeRevisionSnapshotsExpr: Record<string, unknown> = {
        $cond: [{ $isArray: '$_l.revisionSnapshots' }, '$_l.revisionSnapshots', []],
      };
      const safeLiveCommittedSeqExpr = aggSafeNullableNonNegativeInt('$_l.liveCommittedSeq', -1);
      const safeFoldPublishedSeqExpr = aggSafeNullableNonNegativeInt('$_l.foldPublishedSeq', -1);
      const safeLastAbandonedSeqExpr = aggSafeNullableNonNegativeInt('$_l.lastAbandonedSeq', 0);
      const safeOverflowThroughExpr = aggSafeNullableNonNegativeInt(
        '$_l.abandonedSeqsOverflowThroughSeq',
        0,
      );
      const isValidCompactedThroughExpr: Record<string, unknown> = {
        $or: [
          { $in: [{ $type: '$_l.outboxCompactedThroughSeq' }, ['missing', 'null']] },
          aggIsValidIntSeqExpr('$_l.outboxCompactedThroughSeq', 0),
        ],
      };
      const safeCompactedThroughExpr = aggSafeNullableNonNegativeInt(
        '$_l.outboxCompactedThroughSeq',
        0,
      );
      const isSnapEmitTsSupportedType: Record<string, unknown> = {
        $in: [{ $type: '$$snap.emitTs' }, ['int', 'long', 'double']],
      };
      const safeSnapEmitTsExpr: Record<string, unknown> = {
        $cond: [isSnapEmitTsSupportedType, '$$snap.emitTs', 0],
      };
      const buildIsDefinitivelyAbandonedExpr = (seqExpr: unknown): Record<string, unknown> => ({
        $and: [
          {
            $or: [
              { $gt: [safeLastAbandonedSeqExpr, 0] },
              { $gt: [safeOverflowThroughExpr, 0] },
              { $gt: [{ $size: safeAbandonedSeqsExpr('$_l.') }, 0] },
            ],
          },
          {
            $cond: [
              {
                $or: [
                  { $gt: [{ $size: safeAbandonedSeqsExpr('$_l.') }, 0] },
                  {
                    $and: [
                      { $isArray: '$_l.abandonedSeqs' },
                      { $gt: [safeOverflowThroughExpr, 0] },
                    ],
                  },
                ],
              },
              { $in: [seqExpr, safeAbandonedSeqsExpr('$_l.')] },
              {
                $and: [
                  { $eq: [safeLastAbandonedSeqExpr, seqExpr] },
                  { $ne: [safeLiveCommittedSeqExpr, seqExpr] },
                ],
              },
            ],
          },
        ],
      });
      const buildIsCoarselyAbandonedExpr = (seqExpr: unknown): Record<string, unknown> => ({
        $and: [
          { $not: [{ $in: [seqExpr, safeAbandonedSeqsExpr('$_l.')] }] },
          {
            $cond: [
              {
                $or: [
                  { $gt: [{ $size: safeAbandonedSeqsExpr('$_l.') }, 0] },
                  {
                    $and: [
                      { $isArray: '$_l.abandonedSeqs' },
                      { $gt: [safeOverflowThroughExpr, 0] },
                    ],
                  },
                ],
              },
              {
                $and: [
                  { $ne: [safeLiveCommittedSeqExpr, seqExpr] },
                  { $gte: [safeOverflowThroughExpr, seqExpr] },
                ],
              },
              {
                $and: [
                  { $gt: [safeLastAbandonedSeqExpr, seqExpr] },
                  { $ne: [safeLiveCommittedSeqExpr, seqExpr] },
                ],
              },
            ],
          },
        ],
      });
      const buildIsAbandonedExpr = (seqExpr: unknown): Record<string, unknown> => ({
        $or: [buildIsDefinitivelyAbandonedExpr(seqExpr), buildIsCoarselyAbandonedExpr(seqExpr)],
      });
      const isCommittedFromLedgerExpr: Record<string, unknown> = {
        $or: [
          { $gte: [safeLiveCommittedSeqExpr, '$_liveSeq'] },
          {
            $and: [
              { $gte: [safeFoldPublishedSeqExpr, '$_liveSeq'] },
              isValidCompactedThroughExpr,
              { $lt: [safeCompactedThroughExpr, '$_liveSeq'] },
            ],
          },
        ],
      };
      const buildHasPlausibleLegacySnapForSeqExpr = (
        seqExpr: unknown,
      ): Record<string, unknown> => ({
        $and: [
          isValidCompactedThroughExpr,
          { $gt: [seqExpr, safeCompactedThroughExpr] },
          {
            $in: [
              seqExpr,
              {
                $map: {
                  input: safeRevisionSnapshotsExpr,
                  as: 'snap',
                  in: {
                    $cond: [
                      {
                        $and: [
                          { $eq: [{ $type: '$$snap' }, 'object'] },
                          { $eq: [{ $type: '$$snap._bsontype' }, 'missing'] },
                          aggIsValidIntSeqExpr('$$snap.seq', 1),
                          { $gt: ['$$snap.seq', safeCompactedThroughExpr] },
                          { $eq: [{ $type: '$$snap.fingerprint' }, 'string'] },
                          { $ne: ['$$snap.fingerprint', ''] },
                          isSnapEmitTsSupportedType,
                          { $eq: [{ $subtract: [safeSnapEmitTsExpr, safeSnapEmitTsExpr] }, 0] },
                          { $gte: [safeSnapEmitTsExpr, -MAX_SAFE_BSON_INT] },
                          { $lte: [safeSnapEmitTsExpr, MAX_SAFE_BSON_INT] },
                          { $eq: [{ $type: '$$snap.event' }, 'object'] },
                          { $eq: [{ $type: '$$snap.event._bsontype' }, 'missing'] },
                          { $eq: [{ $type: '$$snap.event.id' }, 'string'] },
                          { $eq: ['$$snap.event.id', '$eventId'] },
                        ],
                      },
                      '$$snap.seq',
                      null,
                    ],
                  },
                },
              },
            ],
          },
        ],
      });
      const hasPlausibleLegacySnapshotExpr: Record<string, unknown> =
        buildHasPlausibleLegacySnapForSeqExpr('$_liveSeq');
      const isFastCommittedAndCleanExpr: Record<string, unknown> = {
        $and: [
          aggIsValidIntSeqExpr('$_l.liveCommittedSeq', 1),
          { $gte: ['$_l.liveCommittedSeq', '$_liveSeq'] },
          {
            $or: [
              { $in: [{ $type: '$_l.lastAbandonedSeq' }, ['missing', 'null']] },
              { $eq: ['$_l.lastAbandonedSeq', 0] },
            ],
          },
          {
            $or: [
              { $in: [{ $type: '$_l.abandonedSeqsOverflowThroughSeq' }, ['missing', 'null']] },
              { $eq: ['$_l.abandonedSeqsOverflowThroughSeq', 0] },
            ],
          },
          {
            $or: [
              { $in: [{ $type: '$_l.abandonedSeqs' }, ['missing', 'null']] },
              {
                $and: [
                  { $isArray: '$_l.abandonedSeqs' },
                  {
                    $eq: [
                      {
                        $size: {
                          $cond: [{ $isArray: '$_l.abandonedSeqs' }, '$_l.abandonedSeqs', []],
                        },
                      },
                      0,
                    ],
                  },
                ],
              },
            ],
          },
        ],
      };
      const isSourceNonRssOrGeocodedExpr = (
        sourceExpr: string,
        regionExpr: string,
      ): Record<string, unknown> => ({
        $or: [
          {
            $ne: [
              {
                $substrCP: [
                  { $cond: [{ $eq: [{ $type: sourceExpr }, 'string'] }, sourceExpr, ''] },
                  0,
                  4,
                ],
              },
              'RSS:',
            ],
          },
          { $eq: [regionExpr, 'geocoded'] },
        ],
      });
      const finiteNumberExpr = (fieldPath: string): Record<string, unknown> => ({
        $cond: [
          { $isNumber: fieldPath },
          { $eq: [{ $subtract: [fieldPath, fieldPath] }, 0] },
          false,
        ],
      });
      const isLiveZoneEligibleExpr: Record<string, unknown> = {
        $and: [
          { $gte: ['$_liveSeq', 1] },
          { $eq: [{ $type: '$source' }, 'string'] },
          { $eq: [{ $type: '$timestamp' }, 'date'] },
          { $gte: ['$timestamp', since] },
          finiteNumberExpr('$location.lat'),
          finiteNumberExpr('$location.lng'),
          { $ne: ['$location.region', 'global'] },
          { $ne: ['$location.label', 'Global'] },
          isSourceNonRssOrGeocodedExpr('$source', '$location.region'),
        ],
      };
      const hasPlausibleLegacyFallbackSnapshotExpr: Record<string, unknown> = {
        $and: [
          HAS_PLAIN_LAST_COMMITTED_SNAPSHOT_EXPR,
          { $eq: ['$lastCommittedSnapshot.eventId', '$eventId'] },
          aggIsValidIntSeqExpr('$lastCommittedSnapshot.revisionSeq', 1),
          {
            $or: [
              { $lt: ['$_liveSeq', 1] },
              { $lt: ['$lastCommittedSnapshot.revisionSeq', '$_liveSeq'] },
            ],
          },
          {
            $or: [
              { $not: [buildIsAbandonedExpr('$lastCommittedSnapshot.revisionSeq')] },
              {
                $and: [
                  buildIsCoarselyAbandonedExpr('$lastCommittedSnapshot.revisionSeq'),
                  buildHasPlausibleLegacySnapForSeqExpr('$lastCommittedSnapshot.revisionSeq'),
                ],
              },
            ],
          },
          buildHasPlausibleLegacySnapForSeqExpr('$lastCommittedSnapshot.revisionSeq'),
        ],
      };
      const isFallbackStructurallyEligibleExpr: Record<string, unknown> = {
        $and: [
          { $eq: [{ $type: '$lastCommittedSnapshot' }, 'object'] },
          { $eq: [{ $type: '$lastCommittedSnapshot._bsontype' }, 'missing'] },
          { $eq: ['$lastCommittedSnapshot.eventId', '$eventId'] },
          aggIsValidIntSeqExpr('$lastCommittedSnapshot.revisionSeq', 1),
          { $eq: [{ $type: '$lastCommittedSnapshot.source' }, 'string'] },
          { $eq: [{ $type: '$lastCommittedSnapshot.timestamp' }, 'date'] },
          { $gte: ['$lastCommittedSnapshot.timestamp', since] },
          finiteNumberExpr('$lastCommittedSnapshot.location.lat'),
          finiteNumberExpr('$lastCommittedSnapshot.location.lng'),
          { $ne: ['$lastCommittedSnapshot.location.region', 'global'] },
          { $ne: ['$lastCommittedSnapshot.location.label', 'Global'] },
          isSourceNonRssOrGeocodedExpr(
            '$lastCommittedSnapshot.source',
            '$lastCommittedSnapshot.location.region',
          ),
          {
            $or: [
              { $lt: ['$_liveSeq', 1] },
              { $lt: ['$lastCommittedSnapshot.revisionSeq', '$_liveSeq'] },
            ],
          },
          {
            $or: [
              { $not: [buildIsAbandonedExpr('$lastCommittedSnapshot.revisionSeq')] },
              {
                $and: [
                  buildIsCoarselyAbandonedExpr('$lastCommittedSnapshot.revisionSeq'),
                  buildHasPlausibleLegacySnapForSeqExpr('$lastCommittedSnapshot.revisionSeq'),
                ],
              },
            ],
          },
        ],
      };
      const isFallbackCommittedAndValidExpr: Record<string, unknown> = {
        $and: [
          isFallbackStructurallyEligibleExpr,
          { $not: [buildIsAbandonedExpr('$lastCommittedSnapshot.revisionSeq')] },
          {
            $or: [
              { $gte: [safeLiveCommittedSeqExpr, '$lastCommittedSnapshot.revisionSeq'] },
              {
                $and: [
                  { $gte: [safeFoldPublishedSeqExpr, '$lastCommittedSnapshot.revisionSeq'] },
                  isValidCompactedThroughExpr,
                  { $lt: [safeCompactedThroughExpr, '$lastCommittedSnapshot.revisionSeq'] },
                ],
              },
              ...(this.outboxRepo
                ? []
                : [{ $in: [{ $type: '$_l.liveCommittedSeq' }, ['missing', 'null']] }]),
            ],
          },
        ],
      };
      const needsFallbackPendingValidationExpr: Record<string, unknown> = this.outboxRepo
        ? isFallbackStructurallyEligibleExpr
        : {
            $and: [
              isFallbackStructurallyEligibleExpr,
              buildHasPlausibleLegacySnapForSeqExpr('$lastCommittedSnapshot.revisionSeq'),
            ],
          };
      const directCommittedExpr: Record<string, unknown> = {
        $and: [
          { $eq: [{ $type: '$eventId' }, 'string'] },
          { $ne: ['$eventId', ''] },
          aggIsValidIntSeqExpr('$revisionSeq', 1),
          aggIsValidIntSeqExpr('$committedSeq', 1),
          { $eq: ['$committedSeq', '$revisionSeq'] },
        ],
      };
      const preLiveEligibleExpr: Record<string, unknown> = {
        $and: [
          { $eq: [{ $type: '$source' }, 'string'] },
          { $eq: [{ $type: '$timestamp' }, 'date'] },
          { $gte: ['$timestamp', since] },
          finiteNumberExpr('$location.lat'),
          finiteNumberExpr('$location.lng'),
          { $ne: ['$location.region', 'global'] },
          { $ne: ['$location.label', 'Global'] },
          isSourceNonRssOrGeocodedExpr('$source', '$location.region'),
        ],
      };
      const preLiveCandidateMatchExpr: Record<string, unknown> = {
        $and: [
          { $eq: [{ $type: '$timestamp' }, 'date'] },
          { $gte: ['$timestamp', since] },
          { $ne: ['$location.region', 'global'] },
          { $ne: ['$location.label', 'Global'] },
          isSourceNonRssOrGeocodedExpr('$source', '$location.region'),
        ],
      };
      const preFallbackCandidateMatchExpr: Record<string, unknown> = {
        $and: [
          aggIsValidIntSeqExpr('$lastCommittedSnapshot.revisionSeq', 1),
          { $eq: [{ $type: '$lastCommittedSnapshot.timestamp' }, 'date'] },
          { $gte: ['$lastCommittedSnapshot.timestamp', since] },
          { $ne: ['$lastCommittedSnapshot.location.region', 'global'] },
          { $ne: ['$lastCommittedSnapshot.location.label', 'Global'] },
          isSourceNonRssOrGeocodedExpr(
            '$lastCommittedSnapshot.source',
            '$lastCommittedSnapshot.location.region',
          ),
        ],
      };
      const boundedLiveSourceExpr: Record<string, unknown> = boundedZoneSourceExpr('$source');
      const preLookupSlimProjectStage: Record<string, unknown> = {
        $project: {
          _id: 1,
          eventId: 1,
          revisionSeq: 1,
          committedSeq: 1,
          source: 1,
          timestamp: 1,
          'location.lat': 1,
          'location.lng': 1,
          'location.region': 1,
          'location.label': 1,
          'lastCommittedSnapshot._bsontype': 1,
          'lastCommittedSnapshot.eventId': 1,
          'lastCommittedSnapshot.revisionSeq': 1,
          'lastCommittedSnapshot.source': 1,
          'lastCommittedSnapshot.timestamp': 1,
          'lastCommittedSnapshot.location.lat': 1,
          'lastCommittedSnapshot.location.lng': 1,
          'lastCommittedSnapshot.location.region': 1,
          'lastCommittedSnapshot.location.label': 1,
        },
      };
      const lookupAndVisBaseStages: Array<Record<string, unknown>> = [
        preLookupSlimProjectStage,
        {
          $addFields: {
            _directCommitted: directCommittedExpr,
            _preLiveEligible: preLiveEligibleExpr,
            _liveRow: {
              $cond: [
                finiteNumberExpr('$location.lat'),
                { $floor: { $divide: [{ $subtract: [90, '$location.lat'] }, options.cellDeg] } },
                null,
              ],
            },
            _liveCol: {
              $cond: [
                finiteNumberExpr('$location.lng'),
                { $floor: { $divide: [{ $add: ['$location.lng', 180] }, options.cellDeg] } },
                null,
              ],
            },
            _liveRecent: {
              $and: [
                { $eq: [{ $type: '$timestamp' }, 'date'] },
                { $gte: ['$timestamp', recentCutoff] },
              ],
            },
          },
        },
        {
          $match: {
            $expr: {
              $and: [
                { $eq: [{ $type: '$eventId' }, 'string'] },
                { $ne: ['$eventId', ''] },
                {
                  $or: [
                    {
                      $and: [
                        '$_directCommitted',
                        '$_preLiveEligible',
                        { $ne: ['$_liveRow', null] },
                        { $ne: ['$_liveCol', null] },
                      ],
                    },
                    {
                      $and: [
                        { $not: ['$_directCommitted'] },
                        { $or: [preLiveCandidateMatchExpr, preFallbackCandidateMatchExpr] },
                      ],
                    },
                  ],
                },
              ],
            },
          },
        },
        {
          $group: {
            _id: {
              $cond: [
                '$_directCommitted',
                {
                  kind: 'zone_src',
                  row: '$_liveRow',
                  col: '$_liveCol',
                  src: { $cond: ['$_liveRecent', boundedLiveSourceExpr, null] },
                },
                {
                  kind: 'pending_lookup',
                  docId: {
                    $ifNull: [
                      '$_id',
                      {
                        $cond: [
                          { $lte: [{ $strLenBytes: '$eventId' }, MAX_EVENT_ID_BYTES] },
                          '$eventId',
                          null,
                        ],
                      },
                    ],
                  },
                },
              ],
            },
            recent: {
              $sum: { $cond: [{ $and: ['$_directCommitted', '$_liveRecent'] }, 1, 0] },
            },
            prior: {
              $sum: {
                $cond: [{ $and: ['$_directCommitted', { $not: ['$_liveRecent'] }] }, 1, 0],
              },
            },
            oldest: {
              $min: {
                $cond: [
                  { $and: ['$_directCommitted', { $eq: [{ $type: '$timestamp' }, 'date'] }] },
                  '$timestamp',
                  null,
                ],
              },
            },
            hasRecentSrc: {
              $max: {
                $cond: [
                  {
                    $and: [
                      '$_directCommitted',
                      '$_liveRecent',
                      { $eq: [{ $type: '$source' }, 'string'] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
            src: {
              $first: {
                $cond: [
                  { $and: ['$_directCommitted', '$_liveRecent'] },
                  boundedLiveSourceExpr,
                  null,
                ],
              },
            },
            _origDocId: { $first: { $cond: ['$_directCommitted', null, '$_id'] } },
            eventId: {
              $first: { $cond: ['$_directCommitted', { _skipLookup: 1 }, '$eventId'] },
            },
            revisionSeq: { $first: { $cond: ['$_directCommitted', null, '$revisionSeq'] } },
            source: { $first: { $cond: ['$_directCommitted', null, '$source'] } },
            timestamp: { $first: { $cond: ['$_directCommitted', null, '$timestamp'] } },
            location: { $first: { $cond: ['$_directCommitted', null, '$location'] } },
            lastCommittedSnapshot: {
              $first: { $cond: ['$_directCommitted', null, '$lastCommittedSnapshot'] },
            },
          },
        },
        {
          $lookup: {
            from: 'global_event_closures',
            localField: 'eventId',
            foreignField: 'eventId',
            pipeline: [
              {
                $project: {
                  _id: 0,
                  eventId: 1,
                  liveCommittedSeq: 1,
                  foldPublishedSeq: 1,
                  lastAbandonedSeq: 1,
                  abandonedSeqs: 1,
                  abandonedSeqsOverflowThroughSeq: 1,
                  outboxCompactedThroughSeq: 1,
                  'revisionSnapshots._bsontype': 1,
                  'revisionSnapshots.seq': 1,
                  'revisionSnapshots.fingerprint': 1,
                  'revisionSnapshots.emitTs': 1,
                  'revisionSnapshots.event.id': 1,
                  'revisionSnapshots.event._bsontype': 1,
                },
              },
              { $limit: 1 },
            ],
            as: '_ledger',
          },
        },
        {
          $addFields: {
            _isPreGrouped: { $eq: ['$_id.kind', 'zone_src'] },
            _liveSeq: {
              $cond: [
                {
                  $or: [
                    { $eq: ['$revisionSeq', null] },
                    { $eq: [{ $type: '$revisionSeq' }, 'missing'] },
                  ],
                },
                1,
                { $cond: [aggIsValidIntSeqExpr('$revisionSeq', 1), '$revisionSeq', -1] },
              ],
            },
            _l: { $arrayElemAt: ['$_ledger', 0] },
          },
        },
        {
          $addFields: {
            _visState: {
              $cond: [
                '$_isPreGrouped',
                'pre_grouped',
                {
                  $cond: [
                    {
                      $and: [
                        { $not: [{ $in: [{ $type: '$_l' }, ['missing', 'null']] }] },
                        {
                          $not: [
                            {
                              $and: [
                                { $eq: [{ $type: '$_l.eventId' }, 'string'] },
                                { $eq: ['$_l.eventId', '$eventId'] },
                              ],
                            },
                          ],
                        },
                      ],
                    },
                    'hidden',
                    {
                      $cond: [
                        { $lt: ['$_liveSeq', 1] },
                        {
                          $cond: [
                            isFallbackCommittedAndValidExpr,
                            'visible_fallback',
                            {
                              $cond: [needsFallbackPendingValidationExpr, 'check_outbox', 'hidden'],
                            },
                          ],
                        },
                        {
                          $cond: [
                            { $in: [{ $type: '$_l' }, ['missing', 'null']] },
                            { $cond: [isLiveZoneEligibleExpr, 'visible', 'hidden'] },
                            {
                              $cond: [
                                isFastCommittedAndCleanExpr,
                                { $cond: [isLiveZoneEligibleExpr, 'visible', 'hidden'] },
                                {
                                  $cond: [
                                    buildIsAbandonedExpr('$_liveSeq'),
                                    {
                                      $cond: [
                                        {
                                          $and: [
                                            buildIsCoarselyAbandonedExpr('$_liveSeq'),
                                            hasPlausibleLegacySnapshotExpr,
                                          ],
                                        },
                                        'check_outbox',
                                        {
                                          $cond: [
                                            isFallbackCommittedAndValidExpr,
                                            'visible_fallback',
                                            {
                                              $cond: [
                                                needsFallbackPendingValidationExpr,
                                                'check_outbox',
                                                'hidden',
                                              ],
                                            },
                                          ],
                                        },
                                      ],
                                    },
                                    {
                                      $cond: [
                                        isCommittedFromLedgerExpr,
                                        { $cond: [isLiveZoneEligibleExpr, 'visible', 'hidden'] },
                                        this.outboxRepo
                                          ? 'check_outbox'
                                          : {
                                              $cond: [
                                                {
                                                  $in: [
                                                    { $type: '$_l.liveCommittedSeq' },
                                                    ['missing', 'null'],
                                                  ],
                                                },
                                                {
                                                  $cond: [
                                                    isLiveZoneEligibleExpr,
                                                    'visible',
                                                    'hidden',
                                                  ],
                                                },
                                                {
                                                  $cond: [
                                                    hasPlausibleLegacySnapshotExpr,
                                                    'check_outbox',
                                                    {
                                                      $cond: [
                                                        isFallbackCommittedAndValidExpr,
                                                        'visible_fallback',
                                                        {
                                                          $cond: [
                                                            needsFallbackPendingValidationExpr,
                                                            'check_outbox',
                                                            'hidden',
                                                          ],
                                                        },
                                                      ],
                                                    },
                                                  ],
                                                },
                                              ],
                                            },
                                      ],
                                    },
                                  ],
                                },
                              ],
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          },
        },
      ];
      const effAndGeoStages: Array<Record<string, unknown>> = [
        {
          $addFields: {
            _effLat: {
              $cond: [
                { $eq: ['$_visState', 'visible_fallback'] },
                '$lastCommittedSnapshot.location.lat',
                '$location.lat',
              ],
            },
            _effLng: {
              $cond: [
                { $eq: ['$_visState', 'visible_fallback'] },
                '$lastCommittedSnapshot.location.lng',
                '$location.lng',
              ],
            },
            _effSource: {
              $cond: [
                { $eq: ['$_visState', 'visible_fallback'] },
                '$lastCommittedSnapshot.source',
                '$source',
              ],
            },
            _effTimestamp: {
              $cond: [
                { $eq: ['$_visState', 'visible_fallback'] },
                '$lastCommittedSnapshot.timestamp',
                '$timestamp',
              ],
            },
          },
        },
        {
          $addFields: {
            row: {
              $cond: [
                finiteNumberExpr('$_effLat'),
                { $floor: { $divide: [{ $subtract: [90, '$_effLat'] }, options.cellDeg] } },
                null,
              ],
            },
            col: {
              $cond: [
                finiteNumberExpr('$_effLng'),
                { $floor: { $divide: [{ $add: ['$_effLng', 180] }, options.cellDeg] } },
                null,
              ],
            },
            isRecent: { $gte: ['$_effTimestamp', recentCutoff] },
          },
        },
      ];
      const boundedEffSourceExpr: Record<string, unknown> = boundedZoneSourceExpr('$_effSource');
      const safeEffTimestampExpr: Record<string, unknown> = {
        $cond: [{ $eq: [{ $type: '$_effTimestamp' }, 'date'] }, '$_effTimestamp', null],
      };
      const pendingSortTsExpr: Record<string, unknown> = {
        $cond: [
          { $eq: [{ $type: '$_effTimestamp' }, 'date'] },
          '$_effTimestamp',
          {
            $cond: [
              { $eq: [{ $type: '$lastCommittedSnapshot.timestamp' }, 'date'] },
              '$lastCommittedSnapshot.timestamp',
              new Date(0),
            ],
          },
        ],
      };
      pipeline.push(
        ...lookupAndVisBaseStages,
        { $match: { _visState: { $ne: 'hidden' } } },
        ...effAndGeoStages,
        {
          $match: {
            $or: [
              { _visState: 'pre_grouped' },
              { _visState: 'check_outbox' },
              {
                _visState: { $in: ['visible', 'visible_fallback'] },
                row: { $ne: null },
                col: { $ne: null },
              },
            ],
          },
        },
        {
          $group: {
            _id: {
              $cond: [
                { $eq: ['$_visState', 'check_outbox'] },
                { kind: 'pending', docId: '$_id.docId' },
                {
                  $cond: [
                    { $eq: ['$_visState', 'pre_grouped'] },
                    { kind: 'zone_src', row: '$_id.row', col: '$_id.col', src: '$_id.src' },
                    {
                      kind: 'zone_src',
                      row: '$row',
                      col: '$col',
                      src: { $cond: ['$isRecent', boundedEffSourceExpr, null] },
                    },
                  ],
                },
              ],
            },
            recent: {
              $sum: {
                $cond: [
                  { $eq: ['$_visState', 'pre_grouped'] },
                  '$recent',
                  {
                    $cond: [{ $and: [{ $ne: ['$_visState', 'check_outbox'] }, '$isRecent'] }, 1, 0],
                  },
                ],
              },
            },
            prior: {
              $sum: {
                $cond: [
                  { $eq: ['$_visState', 'pre_grouped'] },
                  '$prior',
                  {
                    $cond: [
                      {
                        $and: [{ $ne: ['$_visState', 'check_outbox'] }, { $not: ['$isRecent'] }],
                      },
                      1,
                      0,
                    ],
                  },
                ],
              },
            },
            oldest: {
              $min: {
                $cond: [{ $eq: ['$_visState', 'pre_grouped'] }, '$oldest', safeEffTimestampExpr],
              },
            },
            hasRecentSrc: {
              $max: {
                $cond: [
                  { $eq: ['$_visState', 'pre_grouped'] },
                  '$hasRecentSrc',
                  {
                    $cond: [
                      {
                        $and: [
                          { $ne: ['$_visState', 'check_outbox'] },
                          '$isRecent',
                          { $eq: [{ $type: '$_effSource' }, 'string'] },
                        ],
                      },
                      1,
                      0,
                    ],
                  },
                ],
              },
            },
            src: {
              $first: {
                $cond: [
                  { $eq: ['$_visState', 'pre_grouped'] },
                  '$src',
                  {
                    $cond: [
                      { $and: [{ $ne: ['$_visState', 'check_outbox'] }, '$isRecent'] },
                      boundedEffSourceExpr,
                      null,
                    ],
                  },
                ],
              },
            },
            pendingSortTs: {
              $max: {
                $cond: [{ $eq: ['$_visState', 'check_outbox'] }, pendingSortTsExpr, new Date(0)],
              },
            },
            pendingSortId: {
              $first: {
                $cond: [
                  { $eq: ['$_visState', 'check_outbox'] },
                  {
                    $cond: [
                      { $eq: [{ $type: '$eventId' }, 'string'] },
                      { $substrCP: ['$eventId', 0, 128] },
                      null,
                    ],
                  },
                  null,
                ],
              },
            },
            pendingCount: {
              $sum: { $cond: [{ $eq: ['$_visState', 'check_outbox'] }, 1, 0] },
            },
            pendingDoc: {
              $first: {
                $cond: [
                  { $eq: ['$_visState', 'check_outbox'] },
                  {
                    docId: '$_origDocId',
                    eventId: {
                      $cond: [
                        { $eq: [{ $type: '$eventId' }, 'string'] },
                        {
                          $cond: [
                            { $lte: [{ $strLenBytes: '$eventId' }, MAX_EVENT_ID_BYTES] },
                            '$eventId',
                            null,
                          ],
                        },
                        null,
                      ],
                    },
                    liveSeq: '$_liveSeq',
                    liveEligible: isLiveZoneEligibleExpr,
                    hasLegacySnap: hasPlausibleLegacySnapshotExpr,
                    hasLegacyFallbackSnap: hasPlausibleLegacyFallbackSnapshotExpr,
                    hasFallback: HAS_PLAIN_LAST_COMMITTED_SNAPSHOT_EXPR,
                    row: '$row',
                    col: '$col',
                    isRecent: '$isRecent',
                    source: boundedEffSourceExpr,
                    timestamp: safeEffTimestampExpr,
                  },
                  null,
                ],
              },
            },
          },
        },
        {
          $group: {
            _id: {
              $cond: [
                { $eq: ['$_id.kind', 'pending'] },
                { kind: 'pending_bucket' },
                { kind: 'zone', row: '$_id.row', col: '$_id.col' },
              ],
            },
            recent: { $sum: '$recent' },
            prior: { $sum: '$prior' },
            oldest: { $min: '$oldest' },
            pendingTotal: { $sum: '$pendingCount' },
            recentSources: {
              $topN: {
                n: MAX_ZONE_RECENT_SOURCES,
                sortBy: { hasRecentSrc: -1, recent: -1, src: 1 },
                output: '$src',
              },
            },
            pendingItems: {
              $topN: {
                n: MAX_ZONE_PENDING_VALIDATE,
                sortBy: { pendingSortTs: -1, pendingSortId: 1 },
                output: '$pendingDoc',
              },
            },
          },
        },
        {
          $project: {
            _id: 1,
            recent: 1,
            prior: 1,
            oldest: 1,
            pendingTotal: {
              $cond: [{ $eq: ['$_id.kind', 'pending_bucket'] }, '$pendingTotal', '$$REMOVE'],
            },
            recentSources: {
              $cond: [
                { $eq: ['$_id.kind', 'zone'] },
                {
                  $filter: {
                    input: '$recentSources',
                    as: 's',
                    cond: { $eq: [{ $type: '$$s' }, 'string'] },
                  },
                },
                '$$REMOVE',
              ],
            },
            pendingItems: {
              $cond: [
                { $eq: ['$_id.kind', 'pending_bucket'] },
                {
                  $filter: {
                    input: '$pendingItems',
                    as: 'p',
                    cond: { $ne: ['$$p', null] },
                  },
                },
                '$$REMOVE',
              ],
            },
          },
        },
      );
    } else {
      const boundedSourceExpr: Record<string, unknown> = boundedZoneSourceExpr('$source');
      pipeline.push(
        {
          $match: {
            'location.region': { $ne: 'global' },
            'location.label': { $ne: 'Global' },
            $or: [{ source: { $not: /^RSS:/ } }, { 'location.region': 'geocoded' }],
            $expr: {
              $and: [
                { $eq: [{ $type: '$eventId' }, 'string'] },
                { $ne: ['$eventId', ''] },
                { $eq: [{ $type: '$source' }, 'string'] },
                { $eq: [{ $type: '$timestamp' }, 'date'] },
                { $gte: ['$timestamp', since] },
                {
                  $cond: [
                    { $isNumber: '$location.lat' },
                    { $eq: [{ $subtract: ['$location.lat', '$location.lat'] }, 0] },
                    false,
                  ],
                },
                {
                  $cond: [
                    { $isNumber: '$location.lng' },
                    { $eq: [{ $subtract: ['$location.lng', '$location.lng'] }, 0] },
                    false,
                  ],
                },
                validLiveRevisionSeqExpr,
              ],
            },
          },
        },
        {
          $project: {
            _id: 0,
            source: 1,
            timestamp: 1,
            location: 1,
          },
        },
        {
          $addFields: {
            row: {
              $cond: [
                { $isNumber: '$location.lat' },
                { $floor: { $divide: [{ $subtract: [90, '$location.lat'] }, options.cellDeg] } },
                null,
              ],
            },
            col: {
              $cond: [
                { $isNumber: '$location.lng' },
                { $floor: { $divide: [{ $add: ['$location.lng', 180] }, options.cellDeg] } },
                null,
              ],
            },
            isRecent: { $gte: ['$timestamp', recentCutoff] },
          },
        },
        {
          $match: { row: { $ne: null }, col: { $ne: null } },
        },
        {
          $group: {
            _id: {
              kind: 'zone_src',
              row: '$row',
              col: '$col',
              src: { $cond: ['$isRecent', boundedSourceExpr, null] },
            },
            recent: { $sum: { $cond: ['$isRecent', 1, 0] } },
            prior: { $sum: { $cond: ['$isRecent', 0, 1] } },
            oldest: { $min: '$timestamp' },
            hasRecentSrc: {
              $max: {
                $cond: [{ $and: ['$isRecent', { $eq: [{ $type: '$source' }, 'string'] }] }, 1, 0],
              },
            },
            src: { $first: { $cond: ['$isRecent', boundedSourceExpr, null] } },
          },
        },
        {
          $group: {
            _id: { kind: 'zone', row: '$_id.row', col: '$_id.col' },
            recent: { $sum: '$recent' },
            prior: { $sum: '$prior' },
            oldest: { $min: '$oldest' },
            recentSources: {
              $topN: {
                n: MAX_ZONE_RECENT_SOURCES,
                sortBy: { hasRecentSrc: -1, recent: -1, src: 1 },
                output: '$src',
              },
            },
          },
        },
        {
          $project: {
            _id: 1,
            recent: 1,
            prior: 1,
            oldest: 1,
            recentSources: {
              $filter: {
                input: '$recentSources',
                as: 's',
                cond: { $eq: [{ $type: '$$s' }, 'string'] },
              },
            },
          },
        },
      );
    }

    let rawAggRows: unknown[];
    try {
      rawAggRows = await this.repo.aggregate<unknown>(pipeline, { maxTimeMS: ZONE_DEADLINE_MS });
    } catch (err) {
      if (isMaxTimeError(err)) {
        const msg = `aggregateZoneActivity hit ${ZONE_DEADLINE_MS}ms deadline during initial aggregation`;
        this.logger.warn(
          `${msg}; ${options.throwOnTimeout ? 'throwing timeout error' : 'returning partial empty zone counts'}`,
        );
        if (options.throwOnTimeout) {
          throw new ZoneAggregationTimeoutError(msg);
        }
        return [];
      }
      if (options.throwOnReadError) {
        const msg = `aggregateZoneActivity failed during initial aggregation: ${
          err instanceof Error ? err.message : String(err)
        }`;
        this.logger.warn(`${msg}; throwing read error`);
        throw new ZoneAggregationReadError(msg);
      }
      throw err;
    }
    const zoneMap = new Map<
      string,
      {
        row: number;
        col: number;
        recent: number;
        prior: number;
        recentSources: Set<string>;
        oldest: Date;
      }
    >();
    const mergeBucket = (
      row: number,
      col: number,
      recent: number,
      prior: number,
      recentSources: string[],
      oldest: Date,
    ): void => {
      if (!Number.isFinite(row) || !Number.isFinite(col)) return;
      const key = `${row}:${col}`;
      const existing = zoneMap.get(key);
      if (!existing) {
        const initialSources = new Set<string>();
        for (const s of recentSources) {
          if (typeof s !== 'string') continue;
          if (initialSources.size >= MAX_ZONE_RECENT_SOURCES) break;
          initialSources.add(normalizeZoneSource(s));
        }
        zoneMap.set(key, {
          row,
          col,
          recent,
          prior,
          recentSources: initialSources,
          oldest,
        });
        return;
      }
      existing.recent += recent;
      existing.prior += prior;
      for (const s of recentSources) {
        if (typeof s !== 'string') continue;
        if (existing.recentSources.size >= MAX_ZONE_RECENT_SOURCES) break;
        existing.recentSources.add(normalizeZoneSource(s));
      }
      if (oldest instanceof Date && oldest.getTime() < existing.oldest.getTime()) {
        existing.oldest = oldest;
      }
    };

    const inlinePendingRows: PendingZoneRow[] = [];
    let pendingTotal = 0;
    type RawPendingItem = {
      docId?: unknown;
      eventId?: string | null;
      liveSeq?: number;
      liveEligible?: boolean;
      hasLegacySnap?: boolean;
      hasLegacyFallbackSnap?: boolean;
      hasFallback?: boolean;
      row?: number | null;
      col?: number | null;
      isRecent?: boolean;
      source?: string;
      timestamp?: Date;
    };
    const pushInlinePendingItem = (p: RawPendingItem | null | undefined): void => {
      if (!p) return;
      const hasEventId = typeof p.eventId === 'string' && p.eventId.length > 0;
      const hasDocId = p.docId !== undefined && p.docId !== null;
      if (!hasEventId && !hasDocId) return;
      if (typeof p.liveSeq !== 'number') return;
      const hasCoords =
        typeof p.row === 'number' &&
        Number.isFinite(p.row) &&
        typeof p.col === 'number' &&
        Number.isFinite(p.col);
      const isRec = p.isRecent === true;
      inlinePendingRows.push({
        ...(hasDocId ? { docId: p.docId } : {}),
        eventId: hasEventId ? p.eventId! : '',
        liveSeq: p.liveSeq,
        liveEligible: p.liveEligible !== false && hasCoords,
        hasLegacySnap: p.hasLegacySnap === true,
        hasFallback: p.hasFallback === true || p.hasLegacyFallbackSnap === true,
        row: hasCoords ? p.row! : 0,
        col: hasCoords ? p.col! : 0,
        recent: isRec ? 1 : 0,
        prior: isRec ? 0 : 1,
        recentSources: isRec && typeof p.source === 'string' ? [normalizeZoneSource(p.source)] : [],
        oldest: p.timestamp instanceof Date ? p.timestamp : new Date(now),
      });
    };
    const firstRow = rawAggRows[0] as
      | {
          zones?: ZoneAggRow[];
          pending?: RawPendingItem[];
          pendingStats?: Array<{ total?: number }>;
        }
      | undefined;
    if (
      rawAggRows.length === 1 &&
      firstRow &&
      typeof firstRow === 'object' &&
      Array.isArray(firstRow.zones) &&
      Array.isArray(firstRow.pending)
    ) {
      for (const z of firstRow.zones) {
        if (z?._id && z._id.kind !== 'pending' && z._id.kind !== 'pending_summary') {
          mergeBucket(z._id.row, z._id.col, z.recent, z.prior, z.recentSources ?? [], z.oldest);
        }
      }
      for (const p of firstRow.pending) {
        pushInlinePendingItem(p);
      }
      pendingTotal = firstRow.pendingStats?.[0]?.total ?? inlinePendingRows.length;
    } else {
      for (const rawRow of rawAggRows) {
        const r = rawRow as Omit<ZoneAggRow, '_id'> & {
          _id: ZoneAggRow['_id'] | { kind: 'pending_bucket' };
          pendingItems?: RawPendingItem[];
          pendingTotal?: number;
        };
        if (r?._id?.kind === 'pending_bucket') {
          const items = Array.isArray(r.pendingItems) ? r.pendingItems : [];
          for (const p of items) {
            pushInlinePendingItem(p);
          }
          pendingTotal +=
            typeof r.pendingTotal === 'number' && Number.isFinite(r.pendingTotal)
              ? r.pendingTotal
              : items.length;
        } else if (r._id.kind === 'pending_summary') {
          pendingTotal +=
            typeof r.pendingCount === 'number' && Number.isFinite(r.pendingCount)
              ? r.pendingCount
              : (r.recent ?? 0) + (r.prior ?? 0);
        } else if (r._id.kind === 'pending') {
          inlinePendingRows.push({
            eventId: r._id.eventId,
            liveSeq: r._id.liveSeq,
            liveEligible: r._id.liveEligible !== false,
            hasLegacySnap: r._id.hasLegacySnap === true,
            hasFallback: r._id.hasFallback === true,
            row: r._id.row,
            col: r._id.col,
            recent: r.recent,
            prior: r.prior,
            recentSources: r.recentSources ?? [],
            oldest: r.oldest,
          });
        } else {
          mergeBucket(r._id.row, r._id.col, r.recent, r.prior, r.recentSources ?? [], r.oldest);
        }
      }
    }
    if (pendingTotal > inlinePendingRows.length) {
      this.logger.warn(
        `aggregateZoneActivity capped pending validation at ${inlinePendingRows.length}/${pendingTotal} events`,
      );
    }
    const pendingSummaryCount = pendingTotal;

    let deadlineExceeded = false;
    let transientReadError = false;
    let processedPending = 0;
    const isFallbackZoneEligible = (fb: GlobalEventDoc | null): fb is GlobalEventDoc =>
      Boolean(
        fb &&
          fb.timestamp instanceof Date &&
          Number.isFinite(fb.timestamp.getTime()) &&
          fb.timestamp.getTime() >= since.getTime() &&
          typeof fb.source === 'string' &&
          Number.isFinite(fb.location?.lat) &&
          Number.isFinite(fb.location?.lng) &&
          fb.location.region !== 'global' &&
          fb.location.label !== 'Global' &&
          (!/^RSS:/.test(fb.source) || fb.location.region === 'geocoded'),
      );

    const processPendingChunk = async (chunk: PendingZoneRow[]): Promise<void> => {
      if (chunk.length === 0) return;
      if (Date.now() >= deadlineMs) {
        deadlineExceeded = true;
        return;
      }
      const unresolvedRows = chunk.filter((p) => !p.eventId && this.safeDocIdKey(p.docId) !== null);
      if (unresolvedRows.length > 0) {
        const unresolvedByKey = new Map<string, unknown>();
        for (const p of unresolvedRows) {
          const dk = this.safeDocIdKey(p.docId);
          if (dk !== null && !unresolvedByKey.has(dk)) {
            unresolvedByKey.set(dk, p.docId);
          }
        }
        const unresolvedDocIds = Array.from(unresolvedByKey.values());
        const resolvedEventIdByDocId = new Map<string, string>();
        const { docs: idRows } = await this.fetchDocsByRawIds(
          unresolvedDocIds,
          { _id: 1, eventId: 1 },
          {
            getRemainingMs: () => (Date.now() >= deadlineMs ? null : remainingDeadlineMs()),
            isTimeoutErr: isMaxTimeError,
            onTimeout: () => {
              deadlineExceeded = true;
            },
            onReadError: () => {
              transientReadError = true;
            },
            logLabel: 'aggregateZoneActivity oversized pending eventIds',
          },
        );
        if (deadlineExceeded) {
          return;
        }
        for (const row of idRows) {
          const rk = row ? this.safeDocIdKey(row._id) : null;
          if (rk !== null && typeof row.eventId === 'string' && row.eventId) {
            resolvedEventIdByDocId.set(rk, row.eventId);
          }
        }
        chunk = chunk
          .map((p) => {
            if (p.eventId) return p;
            const dk = this.safeDocIdKey(p.docId);
            const resolved = dk !== null ? resolvedEventIdByDocId.get(dk) : undefined;
            return resolved ? { ...p, eventId: resolved } : null;
          })
          .filter((p): p is PendingZoneRow => p !== null);
        if (chunk.length === 0) return;
      }
      const chunkIds = Array.from(new Set(chunk.map((p) => p.eventId)));
      const ledgerById = new Map<string, GlobalEventClosureDoc>();
      const fullLedgerLoadedIds = new Set<string>();
      const ledgerReadFailedIds = new Set<string>();
      const ledgerProjection: Record<string, 1> = {
        eventId: 1,
        revisionSeq: 1,
        contentFingerprint: 1,
        liveCommittedSeq: 1,
        foldPublishedSeq: 1,
        outboxCompactedThroughSeq: 1,
        lastAbandonedSeq: 1,
        abandonedSeqs: 1,
        abandonedSeqsOverflowThroughSeq: 1,
        'revisionSnapshots._bsontype': 1,
        'revisionSnapshots.seq': 1,
        'revisionSnapshots.fingerprint': 1,
        'revisionSnapshots.emitTs': 1,
        'revisionSnapshots.event.id': 1,
        'revisionSnapshots.event._bsontype': 1,
      };
      const fetchSingleLedgers = async (targetIds: string[]): Promise<void> => {
        if (!this.closureRepo || typeof this.closureRepo.findOne !== 'function') {
          transientReadError = true;
          for (const eid of targetIds) ledgerReadFailedIds.add(eid);
          return;
        }
        for (const eid of targetIds) {
          if (Date.now() >= deadlineMs) {
            deadlineExceeded = true;
            ledgerReadFailedIds.add(eid);
            continue;
          }
          try {
            const l = await this.closureRepo.findOne(
              { eventId: eid } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
              { lean: true, maxTimeMS: remainingDeadlineMs() },
            );
            if (l && typeof l === 'object' && l.eventId === eid) {
              ledgerById.set(eid, l);
              fullLedgerLoadedIds.add(eid);
            } else if (l !== null) {
              ledgerReadFailedIds.add(eid);
            }
          } catch (err) {
            if (isMaxTimeError(err)) {
              deadlineExceeded = true;
            } else {
              transientReadError = true;
            }
            ledgerReadFailedIds.add(eid);
          }
        }
      };
      const chunkIdSet = new Set(chunkIds);
      if (this.closureRepo && typeof this.closureRepo.find === 'function') {
        try {
          const ledgers = await this.closureRepo.find(
            { eventId: { $in: chunkIds } } as unknown as Partial<GlobalEventClosureDoc> &
              Record<string, unknown>,
            {
              limit: chunkIds.length,
              lean: true,
              projection: ledgerProjection,
              maxTimeMS: remainingDeadlineMs(),
            },
          );
          if (this.isValidBatchLedgerResponse(ledgers, chunkIdSet)) {
            for (const l of ledgers) {
              ledgerById.set(l.eventId, l);
            }
          } else {
            await fetchSingleLedgers(chunkIds);
          }
        } catch (err) {
          if (isMaxTimeError(err)) deadlineExceeded = true;
          await fetchSingleLedgers(chunkIds);
        }
      } else if (this.closureRepo && typeof this.closureRepo.findOne === 'function') {
        await fetchSingleLedgers(chunkIds);
      }
      if (ledgerReadFailedIds.size > 0) {
        this.logger.warn(
          `aggregateZoneActivity failed closed for ${ledgerReadFailedIds.size} event(s) due to ledger read error/timeout`,
        );
      }

      const verifiableChunk = chunk.filter((p) => !ledgerReadFailedIds.has(p.eventId));
      const legacyValidKeys = new Set<string>();
      const outboxCandidates: Array<{
        eventId: string;
        seq: number;
        outboxKey: string;
        ledger: GlobalEventClosureDoc | null;
      }> = [];

      for (const p of verifiableChunk) {
        if (p.liveSeq < 1) {
          continue;
        }
        const key = `${p.eventId}#${p.liveSeq}`;
        const projectedLedger = ledgerById.get(p.eventId) ?? null;
        if (
          projectedLedger &&
          this.isSeqDefinitivelyAbandonedInLedger(projectedLedger, p.liveSeq)
        ) {
          continue;
        }
        const isProjectedCoarse = Boolean(
          projectedLedger && this.isSeqCoarselyAbandonedInLedger(projectedLedger, p.liveSeq),
        );
        if (
          !isProjectedCoarse &&
          projectedLedger &&
          this.isLiveSeqCommittedByCounters(projectedLedger, p.liveSeq)
        ) {
          legacyValidKeys.add(key);
          continue;
        }
        const hasProjectedSnap = Boolean(
          p.hasLegacySnap ||
            (projectedLedger &&
              Array.isArray(projectedLedger.revisionSnapshots) &&
              projectedLedger.revisionSnapshots.some((s) => {
                const parsed = this.parseValidLegacyRevisionSnapshot(s, p.eventId);
                return parsed !== null && parsed.seq === p.liveSeq;
              })),
        );
        if (isProjectedCoarse && !hasProjectedSnap) {
          continue;
        }
        if (
          hasProjectedSnap &&
          this.closureRepo &&
          typeof this.closureRepo.findOne === 'function'
        ) {
          if (Date.now() >= deadlineMs) {
            deadlineExceeded = true;
            ledgerReadFailedIds.add(p.eventId);
            continue;
          }
          try {
            const fullLedger = await this.closureRepo.findOne(
              { eventId: p.eventId } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
              { lean: true, maxTimeMS: remainingDeadlineMs() },
            );
            if (
              fullLedger !== null &&
              (!fullLedger || typeof fullLedger !== 'object' || fullLedger.eventId !== p.eventId)
            ) {
              ledgerReadFailedIds.add(p.eventId);
              continue;
            }
            if (fullLedger) {
              ledgerById.set(p.eventId, fullLedger);
              fullLedgerLoadedIds.add(p.eventId);
              if (this.isSeqDefinitivelyAbandonedInLedger(fullLedger, p.liveSeq)) {
                continue;
              }
              const isFullCoarse = this.isSeqCoarselyAbandonedInLedger(fullLedger, p.liveSeq);
              if (isFullCoarse) {
                const vis = await this.isRevisionVisibleAgainstLedger(
                  p.eventId,
                  fullLedger,
                  p.liveSeq,
                  { verifyFingerprintOnCoarse: true, deadlineMs },
                );
                if (vis) {
                  legacyValidKeys.add(key);
                }
                continue;
              }
              if (
                this.isLiveSeqCommittedByCounters(fullLedger, p.liveSeq) ||
                this.findAuthoritativeLegacySnapshot(p.eventId, fullLedger, p.liveSeq) !== null
              ) {
                legacyValidKeys.add(key);
                continue;
              }
            }
          } catch (err) {
            if (isMaxTimeError(err)) {
              deadlineExceeded = true;
            } else {
              transientReadError = true;
            }
            ledgerReadFailedIds.add(p.eventId);
            continue;
          }
        }
        if (isProjectedCoarse) {
          if (
            projectedLedger &&
            (await this.isRevisionVisibleAgainstLedger(p.eventId, projectedLedger, p.liveSeq, {
              verifyFingerprintOnCoarse: true,
              deadlineMs,
            }).catch((err) => {
              if (isMaxTimeError(err)) {
                deadlineExceeded = true;
              } else {
                transientReadError = true;
              }
              ledgerReadFailedIds.add(p.eventId);
              return false;
            }))
          ) {
            legacyValidKeys.add(key);
          }
          continue;
        }
        if (this.outboxRepo) {
          outboxCandidates.push({
            eventId: p.eventId,
            seq: p.liveSeq,
            outboxKey: key,
            ledger: ledgerById.get(p.eventId) ?? null,
          });
        }
      }

      const validation =
        outboxCandidates.length > 0 && this.outboxRepo
          ? await this.validateCommittedOutboxCandidates(outboxCandidates, deadlineMs)
          : {
              validKeys: new Set<string>(),
              presentKeys: new Set<string>(),
              batchFailedKeys: new Set<string>(),
              timedOut: false,
              readError: false,
            };
      if (validation.timedOut) {
        deadlineExceeded = true;
      }
      if (validation.readError) {
        transientReadError = true;
      }

      const fallbackIds: string[] = [];
      const fallbackRows: PendingZoneRow[] = [];
      for (const p of verifiableChunk) {
        if (ledgerReadFailedIds.has(p.eventId)) continue;
        const key = `${p.eventId}#${p.liveSeq}`;
        if (legacyValidKeys.has(key) || validation.validKeys.has(key)) {
          if (p.liveEligible) {
            mergeBucket(p.row, p.col, p.recent, p.prior, p.recentSources, p.oldest);
          }
        } else if (p.hasFallback) {
          fallbackIds.push(p.eventId);
          fallbackRows.push(p);
        }
      }
      if (fallbackIds.length > 0 && Date.now() < deadlineMs) {
        const uniqueFbIds = Array.from(new Set(fallbackIds));
        const fbLiveById = new Map<string, GlobalEventDoc>();
        if (typeof this.repo.find === 'function') {
          try {
            const fbDocs = await this.repo.find(
              { eventId: { $in: uniqueFbIds } } as unknown as Partial<GlobalEventDoc> &
                Record<string, unknown>,
              {
                projection: LAST_COMMITTED_CANDIDATE_PROJECTION,
                limit: uniqueFbIds.length,
                lean: true,
                maxTimeMS: remainingDeadlineMs(),
              },
            );
            if (Array.isArray(fbDocs)) {
              for (const d of fbDocs) {
                if (d && typeof d.eventId === 'string') {
                  fbLiveById.set(d.eventId, d);
                }
              }
            }
          } catch (err) {
            if (isMaxTimeError(err)) {
              deadlineExceeded = true;
            } else {
              transientReadError = true;
              this.logger.warn(
                `aggregateZoneActivity fallback batch lookup failed for ${uniqueFbIds.length} event(s): ${err}`,
              );
            }
          }
        } else if (typeof this.repo.findOne === 'function') {
          for (const eid of uniqueFbIds) {
            if (Date.now() >= deadlineMs) {
              deadlineExceeded = true;
              break;
            }
            try {
              const d = await this.repo.findOne(
                { eventId: eid } as Partial<GlobalEventDoc> & Record<string, unknown>,
                {
                  projection: LAST_COMMITTED_CANDIDATE_PROJECTION,
                  lean: true,
                  maxTimeMS: remainingDeadlineMs(),
                },
              );
              if (d && typeof d.eventId === 'string') {
                fbLiveById.set(d.eventId, d);
              }
            } catch (err) {
              if (isMaxTimeError(err)) {
                deadlineExceeded = true;
              } else {
                transientReadError = true;
                this.logger.warn(`aggregateZoneActivity fallback lookup failed for ${eid}: ${err}`);
              }
            }
          }
        }
        const recoverFreshZoneEvent = async (
          p: PendingZoneRow,
          fallbackLedger: GlobalEventClosureDoc | null,
        ): Promise<boolean> => {
          if (Date.now() >= deadlineMs) {
            deadlineExceeded = true;
            return true;
          }
          try {
            const freshLiveProj: Record<string, 1> = {
              _id: 1,
              eventId: 1,
              revisionSeq: 1,
              committedSeq: 1,
              source: 1,
              timestamp: 1,
              location: 1,
              lastCommittedSnapshot: 1,
            };
            const freshLive =
              typeof this.repo.findOne === 'function'
                ? await this.repo.findOne(
                    { eventId: p.eventId } as Partial<GlobalEventDoc> & Record<string, unknown>,
                    {
                      projection: freshLiveProj,
                      lean: true,
                      maxTimeMS: remainingDeadlineMs(),
                    },
                  )
                : typeof this.repo.find === 'function'
                  ? ((
                      await this.repo.find(
                        { eventId: p.eventId } as Partial<GlobalEventDoc> & Record<string, unknown>,
                        {
                          projection: freshLiveProj,
                          limit: 1,
                          lean: true,
                          maxTimeMS: remainingDeadlineMs(),
                        },
                      )
                    )[0] ?? null)
                  : null;
            if (!freshLive) {
              return false;
            }
            const freshLedger =
              this.closureRepo && typeof this.closureRepo.findOne === 'function'
                ? await this.closureRepo.findOne(
                    { eventId: p.eventId } as Partial<GlobalEventClosureDoc> &
                      Record<string, unknown>,
                    { lean: true, maxTimeMS: remainingDeadlineMs() },
                  )
                : fallbackLedger;
            if (
              freshLedger !== null &&
              (!freshLedger || typeof freshLedger !== 'object' || freshLedger.eventId !== p.eventId)
            ) {
              transientReadError = true;
              return false;
            }
            const freshLiveSeq = this.readValidLiveRevisionSeq(freshLive);
            const freshLiveVisible =
              freshLiveSeq >= 1 &&
              (!freshLedger ||
                (await this.isRevisionVisibleAgainstLedger(p.eventId, freshLedger, freshLiveSeq, {
                  verifyFingerprintOnCoarse: true,
                  deadlineMs,
                })));
            if (freshLiveVisible) {
              if (isFallbackZoneEligible(freshLive)) {
                const flRow = Math.floor((90 - freshLive.location.lat) / options.cellDeg);
                const flCol = Math.floor((freshLive.location.lng + 180) / options.cellDeg);
                const isFlRecent = freshLive.timestamp.getTime() >= recentCutoff.getTime();
                mergeBucket(
                  flRow,
                  flCol,
                  isFlRecent ? 1 : 0,
                  isFlRecent ? 0 : 1,
                  isFlRecent ? [freshLive.source] : [],
                  freshLive.timestamp,
                );
              }
              return false;
            }
            let freshFbSource = freshLive;
            const freshSnap = this.parseLastCommittedLiveSnapshot(
              freshLive.lastCommittedSnapshot,
              p.eventId,
            );
            const freshSnapSeq = freshSnap ? this.readValidLiveRevisionSeq(freshSnap) : 0;
            if (
              freshLedger &&
              freshSnapSeq >= 1 &&
              this.isSeqCoarselyAbandonedInLedger(freshLedger, freshSnapSeq)
            ) {
              const fullSnapRes = await this.loadBoundedFallbackSnapshotDoc(
                p.eventId,
                MAX_PERSISTED_EVENT_BSON_BYTES,
                { deadlineMs, onTimeout: () => (deadlineExceeded = true) },
              );
              if (fullSnapRes.status === 'cleared_or_missing') {
                transientReadError = true;
                return false;
              }
              if (fullSnapRes.status === 'oversized') {
                return false;
              }
              const fullSnapRow = fullSnapRes.doc;
              const fullSnapSeq = this.readValidLiveRevisionSeq(fullSnapRow);
              if (fullSnapSeq >= 1 && freshLiveSeq >= 1 && fullSnapSeq !== freshLiveSeq) {
                transientReadError = true;
                return false;
              }
              freshFbSource = {
                ...freshLive,
                lastCommittedSnapshot: fullSnapRow.lastCommittedSnapshot,
                fallbackPayloadBytes:
                  fullSnapRow.fallbackPayloadBytes ?? freshLive.fallbackPayloadBytes,
              };
            }
            const freshFb = await this.resolveVisibleFallbackDoc(
              freshFbSource,
              freshLedger,
              deadlineMs,
            );
            if (freshFb) {
              if (isFallbackZoneEligible(freshFb)) {
                const fbRow = Math.floor((90 - freshFb.location.lat) / options.cellDeg);
                const fbCol = Math.floor((freshFb.location.lng + 180) / options.cellDeg);
                const isFbRecent = freshFb.timestamp.getTime() >= recentCutoff.getTime();
                mergeBucket(
                  fbRow,
                  fbCol,
                  isFbRecent ? 1 : 0,
                  isFbRecent ? 0 : 1,
                  isFbRecent ? [freshFb.source] : [],
                  freshFb.timestamp,
                );
              }
              return false;
            }
            transientReadError = true;
          } catch (err) {
            if (isMaxTimeError(err)) {
              deadlineExceeded = true;
              return true;
            }
            transientReadError = true;
          }
          return false;
        };
        for (const p of fallbackRows) {
          if (Date.now() >= deadlineMs) {
            deadlineExceeded = true;
            break;
          }
          const liveDoc = fbLiveById.get(p.eventId);
          if (!liveDoc) continue;
          let fbLedger = ledgerById.get(p.eventId) ?? null;
          const fetchedLiveSeq = this.readValidLiveRevisionSeq(liveDoc);
          const fbSnap = this.parseLastCommittedLiveSnapshot(
            liveDoc.lastCommittedSnapshot,
            p.eventId,
          );
          const fbSnapSeq = fbSnap ? this.readValidLiveRevisionSeq(fbSnap) : 0;
          const revisionChanged =
            (fetchedLiveSeq >= 1 && p.liveSeq >= 1 && fetchedLiveSeq !== p.liveSeq) ||
            (fbSnapSeq >= 1 && p.liveSeq >= 1 && fbSnapSeq >= p.liveSeq);
          if (!fbSnap || revisionChanged) {
            // Snapshot cleared or replaced between aggregation and fallback lookup; re-read live + ledger once.
            if (await recoverFreshZoneEvent(p, fbLedger)) {
              break;
            }
            continue;
          }
          const isFbCoarseProjected = Boolean(
            fbLedger && fbSnapSeq >= 1 && this.isSeqCoarselyAbandonedInLedger(fbLedger, fbSnapSeq),
          );
          if (
            fbLedger &&
            !fullLedgerLoadedIds.has(p.eventId) &&
            fbSnapSeq >= 1 &&
            !this.isSeqDefinitivelyAbandonedInLedger(fbLedger, fbSnapSeq) &&
            (isFbCoarseProjected || !this.isLiveSeqCommittedByCounters(fbLedger, fbSnapSeq)) &&
            Array.isArray(fbLedger.revisionSnapshots) &&
            fbLedger.revisionSnapshots.some((s) => {
              const parsed = this.parseValidLegacyRevisionSnapshot(s, p.eventId);
              return parsed !== null && parsed.seq === fbSnapSeq;
            }) &&
            this.closureRepo &&
            typeof this.closureRepo.findOne === 'function'
          ) {
            try {
              const loadedFull = await this.closureRepo.findOne(
                { eventId: p.eventId } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
                { lean: true, maxTimeMS: remainingDeadlineMs() },
              );
              if (
                loadedFull !== null &&
                (!loadedFull || typeof loadedFull !== 'object' || loadedFull.eventId !== p.eventId)
              ) {
                continue;
              }
              if (loadedFull) {
                fbLedger = loadedFull;
                ledgerById.set(p.eventId, loadedFull);
                fullLedgerLoadedIds.add(p.eventId);
              }
            } catch (err) {
              if (isMaxTimeError(err)) {
                deadlineExceeded = true;
                break;
              }
              transientReadError = true;
              this.logger.warn(
                `aggregateZoneActivity failed closed on fallback ledger read for ${p.eventId}: ${err}`,
              );
              continue;
            }
          }
          let fbSourceDoc = liveDoc;
          if (
            fbLedger &&
            fbSnapSeq >= 1 &&
            this.isSeqCoarselyAbandonedInLedger(fbLedger, fbSnapSeq)
          ) {
            let fullSnapRes: Awaited<ReturnType<typeof this.loadBoundedFallbackSnapshotDoc>>;
            try {
              fullSnapRes = await this.loadBoundedFallbackSnapshotDoc(
                p.eventId,
                MAX_PERSISTED_EVENT_BSON_BYTES,
                { deadlineMs, onTimeout: () => (deadlineExceeded = true) },
              );
            } catch (err) {
              if (isMaxTimeError(err)) {
                deadlineExceeded = true;
                break;
              }
              transientReadError = true;
              this.logger.warn(
                `aggregateZoneActivity failed closed loading coarse fallback payload for ${p.eventId}: ${err}`,
              );
              continue;
            }
            if (deadlineExceeded) break;
            if (fullSnapRes.status === 'cleared_or_missing') {
              if (await recoverFreshZoneEvent(p, fbLedger)) {
                break;
              }
              continue;
            }
            if (fullSnapRes.status === 'oversized') {
              continue;
            }
            const fullSnapRow = fullSnapRes.doc;
            const fullSnapRowSeq = this.readValidLiveRevisionSeq(fullSnapRow);
            const fullSnapParsed = this.parseLastCommittedLiveSnapshot(
              fullSnapRow.lastCommittedSnapshot,
              p.eventId,
            );
            const fullSnapParsedSeq = fullSnapParsed
              ? this.readValidLiveRevisionSeq(fullSnapParsed)
              : 0;
            const snapChanged =
              !fullSnapParsed ||
              (fullSnapRowSeq >= 1 && fetchedLiveSeq >= 1 && fullSnapRowSeq !== fetchedLiveSeq) ||
              (fullSnapParsedSeq >= 1 && p.liveSeq >= 1 && fullSnapParsedSeq >= p.liveSeq);
            if (snapChanged) {
              if (await recoverFreshZoneEvent(p, fbLedger)) {
                break;
              }
              continue;
            }
            fbSourceDoc = {
              ...liveDoc,
              lastCommittedSnapshot: fullSnapRow.lastCommittedSnapshot,
              fallbackPayloadBytes:
                fullSnapRow.fallbackPayloadBytes ?? liveDoc.fallbackPayloadBytes,
            };
          }
          let fb: GlobalEventDoc | null;
          try {
            fb = await this.resolveVisibleFallbackDoc(fbSourceDoc, fbLedger, deadlineMs);
          } catch (err) {
            if (isMaxTimeError(err)) {
              deadlineExceeded = true;
              break;
            }
            transientReadError = true;
            this.logger.warn(
              `aggregateZoneActivity failed closed on fallback validation for ${p.eventId}: ${err}`,
            );
            continue;
          }
          if (isFallbackZoneEligible(fb)) {
            const fbRow = Math.floor((90 - fb.location.lat) / options.cellDeg);
            const fbCol = Math.floor((fb.location.lng + 180) / options.cellDeg);
            const isFbRecent = fb.timestamp.getTime() >= recentCutoff.getTime();
            mergeBucket(
              fbRow,
              fbCol,
              isFbRecent ? 1 : 0,
              isFbRecent ? 0 : 1,
              isFbRecent ? [fb.source] : [],
              fb.timestamp,
            );
          }
        }
      } else if (fallbackIds.length > 0) {
        deadlineExceeded = true;
      }
    };

    if (inlinePendingRows.length > 0) {
      for (let i = 0; i < inlinePendingRows.length; i += 200) {
        if (Date.now() >= deadlineMs) {
          deadlineExceeded = true;
          break;
        }
        const slice = inlinePendingRows.slice(i, i + 200);
        await processPendingChunk(slice);
        processedPending += slice.length;
      }
    }

    if (deadlineExceeded) {
      const msg = `aggregateZoneActivity hit ${ZONE_DEADLINE_MS}ms deadline (processed ${processedPending}/${Math.max(pendingSummaryCount, inlinePendingRows.length)} pending events)`;
      this.logger.warn(
        `${msg}; ${options.throwOnTimeout ? 'throwing timeout error' : 'returning partial zone counts'}`,
      );
      if (options.throwOnTimeout) {
        throw new ZoneAggregationTimeoutError(msg);
      }
    }

    if (transientReadError && options.throwOnReadError) {
      const msg = `aggregateZoneActivity encountered a transient read error while verifying pending events`;
      this.logger.warn(`${msg}; throwing read error`);
      throw new ZoneAggregationReadError(msg);
    }

    return Array.from(zoneMap.values()).map((z) => ({
      row: z.row,
      col: z.col,
      recent: z.recent,
      prior: z.prior,
      recentSources: Array.from(z.recentSources),
      oldest: z.oldest,
    }));
  }

  private measureStrictSerializedBsonBytes(doc: Record<string, unknown>): number | null {
    try {
      return mongo.BSON.serialize(doc, { ignoreUndefined: false }).byteLength;
    } catch {
      return null;
    }
  }

  private measureBsonBytes(doc: Record<string, unknown>): number {
    try {
      return mongo.BSON.calculateObjectSize(doc, { ignoreUndefined: false });
    } catch {
      return Buffer.byteLength(JSON.stringify(doc), 'utf8');
    }
  }

  private measureSnapshotPayloadBytes(snap: Record<string, unknown>, nowMs = Date.now()): number {
    const bsonBytes = this.measureBsonBytes(snap);
    let jsonBytes = bsonBytes;
    try {
      const eventId = typeof snap['eventId'] === 'string' ? snap['eventId'] : '';
      const parsed = eventId ? this.parseLastCommittedLiveSnapshot(snap, eventId) : null;
      jsonBytes = Buffer.byteLength(
        JSON.stringify(parsed ? this.toGlobalEvent(parsed, nowMs) : snap),
        'utf8',
      );
    } catch {
      jsonBytes = bsonBytes;
    }
    return Math.max(bsonBytes, jsonBytes);
  }

  private computeOutboxRowPayloadBytes(row: Record<string, unknown>): number {
    const bsonBytes = this.measureBsonBytes(row);
    let jsonBytes = 2;
    try {
      jsonBytes = Buffer.byteLength(JSON.stringify(row['event'] ?? {}), 'utf8');
    } catch {
      jsonBytes = 2;
    }
    return Math.max(2, jsonBytes, bsonBytes);
  }

  private async abandonStagingOutboxRowIfUncommitted(
    eventId: string,
    seq: number,
  ): Promise<'claimed' | 'already_abandoned' | 'committed'> {
    if (seq <= 0) {
      return 'already_abandoned';
    }
    // Never swallow claimDurableAbandonment errors: callers must not roll back or delete
    // a live document when abandonment outcome is unknown.
    const abandonClaim = await this.claimDurableAbandonment(eventId, seq);
    if (abandonClaim === 'committed') {
      return 'committed';
    }
    if (!this.outboxRepo || typeof this.outboxRepo.updateMany !== 'function') {
      return abandonClaim;
    }
    try {
      await this.outboxRepo.updateMany(
        { outboxKey: `${eventId}#${seq}`, status: 'staging' } as Partial<GlobalEventFoldOutboxDoc> &
          Record<string, unknown>,
        {
          status: 'abandoned',
          event: {},
          payloadBytes: 2,
          fingerprint: ABANDONED_OUTBOX_FINGERPRINT,
          nextAttemptAt: new Date(),
        },
      );
    } catch (err) {
      this.logger.warn(`Failed to abandon superseded staging row ${eventId}#${seq}: ${err}`);
    }
    return abandonClaim;
  }

  private toPlainLedger(doc: GlobalEventClosureDoc): GlobalEventClosureDoc {
    if (!doc || typeof doc !== 'object') return doc;
    if (typeof (doc as unknown as { toObject?: unknown }).toObject === 'function') {
      return (doc as unknown as { toObject: () => GlobalEventClosureDoc }).toObject();
    }
    if ('_doc' in (doc as unknown as Record<string, unknown>)) {
      return (doc as unknown as { _doc?: GlobalEventClosureDoc })._doc ?? doc;
    }
    return doc;
  }

  private isPlainDocumentObject(value: unknown): value is Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    if ('_bsontype' in (value as Record<string, unknown>)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  }

  private readSafeBsonInteger(value: unknown): number | null {
    if (typeof value === 'number') {
      return Number.isSafeInteger(value) ? value : null;
    }
    if (value && typeof value === 'object' && '_bsontype' in (value as Record<string, unknown>)) {
      const bsonVal = value as {
        _bsontype: unknown;
        valueOf?: () => unknown;
        toNumber?: () => number;
        toString?: () => string;
      };
      if (bsonVal._bsontype === 'Int32' || bsonVal._bsontype === 'Double') {
        const n = typeof bsonVal.valueOf === 'function' ? Number(bsonVal.valueOf()) : Number.NaN;
        return Number.isSafeInteger(n) ? n : null;
      }
      if (
        bsonVal._bsontype === 'Long' &&
        typeof bsonVal.toNumber === 'function' &&
        typeof bsonVal.toString === 'function'
      ) {
        const n = bsonVal.toNumber();
        return Number.isSafeInteger(n) && String(n) === bsonVal.toString() ? n : null;
      }
    }
    return null;
  }

  private readFiniteBsonNumber(value: unknown): number | null {
    if (typeof value === 'number') {
      return Number.isFinite(value) && Math.abs(value) <= MAX_SAFE_BSON_INT ? value : null;
    }
    if (value && typeof value === 'object' && '_bsontype' in (value as Record<string, unknown>)) {
      const bsonVal = value as { _bsontype: unknown; valueOf?: () => unknown };
      if (bsonVal._bsontype === 'Int32' || bsonVal._bsontype === 'Double') {
        const n = typeof bsonVal.valueOf === 'function' ? Number(bsonVal.valueOf()) : Number.NaN;
        return Number.isFinite(n) && Math.abs(n) <= MAX_SAFE_BSON_INT ? n : null;
      }
      if (bsonVal._bsontype === 'Long') {
        return this.readSafeBsonInteger(value);
      }
    }
    return null;
  }

  private readNonNegativeIntCounter(value: unknown): number | null {
    if (value === undefined || value === null) return 0;
    const n = this.readSafeBsonInteger(value);
    return n !== null && n >= 0 ? n : null;
  }

  private readValidPositiveIntSeq(value: unknown): number | null {
    const n = this.readSafeBsonInteger(value);
    return n !== null && n >= 1 ? n : null;
  }

  private readValidLiveRevisionSeq(doc: { revisionSeq?: unknown } | null | undefined): number {
    if (!doc) return 0;
    const raw = doc.revisionSeq;
    if (raw === undefined || raw === null) return 1;
    return this.readValidPositiveIntSeq(raw) ?? -1;
  }

  private attachCasExprs(
    condFilter: Record<string, unknown>,
    casExprs: Array<Record<string, unknown>>,
  ): void {
    if (casExprs.length === 1) {
      condFilter['$expr'] = casExprs[0];
    } else if (casExprs.length > 1) {
      condFilter['$expr'] = { $and: casExprs };
    }
  }

  private applyCasCounterCondition(
    condFilter: Record<string, unknown>,
    casExprs: Array<Record<string, unknown>>,
    fieldName: string,
    rawVal: unknown,
    parsed: number | null,
    defaultVal = 0,
  ): void {
    if (parsed !== null) {
      condFilter[fieldName] = parsed === defaultVal ? { $in: [defaultVal, null] } : parsed;
      casExprs.push({
        $let: {
          vars: { v: `$${fieldName}` },
          in:
            parsed === defaultVal
              ? {
                  $or: [
                    { $in: [{ $type: '$$v' }, ['missing', 'null']] },
                    {
                      $and: [
                        { $in: [{ $type: '$$v' }, ['int', 'long', 'double']] },
                        { $eq: ['$$v', { $literal: defaultVal }] },
                      ],
                    },
                  ],
                }
              : {
                  $and: [
                    { $in: [{ $type: '$$v' }, ['int', 'long', 'double']] },
                    { $eq: ['$$v', { $literal: parsed }] },
                  ],
                },
        },
      });
      return;
    }
    if (rawVal === undefined) {
      casExprs.push({ $eq: [{ $type: `$${fieldName}` }, 'missing'] });
      return;
    }
    const typeCheck =
      typeof rawVal === 'number'
        ? { $in: [{ $type: '$$v' }, ['double', 'int', 'long']] }
        : { $eq: [{ $type: '$$v' }, { $type: { $literal: rawVal } }] };
    casExprs.push({
      $let: {
        vars: { v: `$${fieldName}` },
        in: {
          $and: [typeCheck, { $eq: ['$$v', { $literal: rawVal }] }],
        },
      },
    });
  }

  private isValidCommittedOutboxRow(
    row: unknown,
    expectedEventId: string,
    expectedSeq: number,
  ): row is GlobalEventFoldOutboxDoc {
    return this.isValidOutboxRowWithStatus(row, expectedEventId, expectedSeq, 'committed');
  }

  private isValidStagingOutboxRow(
    row: unknown,
    expectedEventId: string,
    expectedSeq: number,
  ): row is GlobalEventFoldOutboxDoc {
    return this.isValidOutboxRowWithStatus(row, expectedEventId, expectedSeq, 'staging');
  }

  private isValidOutboxRowWithStatus(
    row: unknown,
    expectedEventId: string,
    expectedSeq: number,
    expectedStatus: 'staging' | 'committed',
  ): row is GlobalEventFoldOutboxDoc {
    if (!row || typeof row !== 'object') return false;
    const rec = row as Record<string, unknown>;
    if (rec['status'] !== expectedStatus) return false;
    const rowSeq = this.readValidPositiveIntSeq(rec['seq']);
    if (rowSeq === null || rowSeq !== expectedSeq) return false;
    if (rec['eventId'] !== expectedEventId) return false;
    if (rec['outboxKey'] !== `${expectedEventId}#${expectedSeq}`) return false;
    const ev = rec['event'];
    if (!this.isPlainDocumentObject(ev)) return false;
    return typeof ev['id'] === 'string' && ev['id'] === expectedEventId;
  }

  private isCommittedOutboxRowSubstantivelyValid(
    row: unknown,
    expectedEventId: string,
    expectedSeq: number,
    ledger: GlobalEventClosureDoc | null | undefined,
  ): boolean {
    if (!this.isValidCommittedOutboxRow(row, expectedEventId, expectedSeq)) {
      return false;
    }
    const rec = row as GlobalEventFoldOutboxDoc;
    if (typeof rec.fingerprint !== 'string' || rec.fingerprint.length === 0) {
      return false;
    }
    if (ledger) {
      const ledgerSeq = this.readValidLiveRevisionSeq(ledger);
      if (
        expectedSeq === ledgerSeq &&
        typeof ledger.contentFingerprint === 'string' &&
        ledger.contentFingerprint.length > 0 &&
        rec.fingerprint !== ledger.contentFingerprint
      ) {
        return false;
      }
    }
    return this.doesOutboxPayloadMatchFingerprint(rec.event, rec.fingerprint);
  }

  private isValidBatchLedgerResponse(
    ledgers: unknown,
    requestedIds: ReadonlySet<string>,
  ): ledgers is GlobalEventClosureDoc[] {
    if (!Array.isArray(ledgers)) return false;
    const seen = new Set<string>();
    for (const l of ledgers) {
      if (!l || typeof l !== 'object') return false;
      const eid = (l as { eventId?: unknown }).eventId;
      if (typeof eid !== 'string' || eid.length === 0) return false;
      if (!requestedIds.has(eid) || seen.has(eid)) return false;
      seen.add(eid);
    }
    return true;
  }

  private async validateCommittedOutboxCandidates(
    candidates: ReadonlyArray<{
      eventId: string;
      seq: number;
      outboxKey: string;
      ledger: GlobalEventClosureDoc | null | undefined;
    }>,
    deadlineMs?: number,
  ): Promise<{
    validKeys: Set<string>;
    presentKeys: Set<string>;
    batchFailedKeys: Set<string>;
    timedOut: boolean;
    readError: boolean;
  }> {
    const validKeys = new Set<string>();
    const presentKeys = new Set<string>();
    const batchFailedKeys = new Set<string>();
    let timedOut = false;
    let readError = false;
    if (candidates.length === 0 || !this.outboxRepo) {
      return { validKeys, presentKeys, batchFailedKeys, timedOut, readError };
    }
    const canAggregate = typeof this.outboxRepo.aggregate === 'function';
    const canBatch = canAggregate || typeof this.outboxRepo.find === 'function';
    const canFindOne = typeof this.outboxRepo.findOne === 'function';
    const MAX_OUTBOX_VALIDATE_BYTES = 4 * 1024 * 1024;
    const MAX_OUTBOX_VALIDATE_BATCH_KEYS = 50;
    const remainingMs = (): number | undefined =>
      deadlineMs !== undefined ? Math.max(1, deadlineMs - Date.now()) : undefined;

    const validateSingleFallback = async (cand: (typeof candidates)[number]): Promise<void> => {
      if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
        timedOut = true;
        return;
      }
      if (!canFindOne) return;
      try {
        const rem = remainingMs();
        const row = await this.outboxRepo!.findOne!(
          { outboxKey: cand.outboxKey } as Partial<GlobalEventFoldOutboxDoc> &
            Record<string, unknown>,
          { lean: true, ...(rem !== undefined ? { maxTimeMS: rem } : {}) },
        );
        if (row) {
          presentKeys.add(cand.outboxKey);
          if (
            this.isCommittedOutboxRowSubstantivelyValid(row, cand.eventId, cand.seq, cand.ledger)
          ) {
            validKeys.add(cand.outboxKey);
          }
        }
      } catch (err) {
        if (
          (err as { code?: unknown } | null)?.code === 50 ||
          /MaxTimeMSExpired|exceeded time limit/i.test(String(err))
        ) {
          timedOut = true;
        } else {
          readError = true;
        }
        // Fail closed for this key.
      }
    };

    if (!canBatch) {
      for (const cand of candidates) {
        await validateSingleFallback(cand);
        if (timedOut) break;
      }
      return { validKeys, presentKeys, batchFailedKeys, timedOut, readError };
    }

    for (let i = 0; i < candidates.length; i += 200) {
      if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
        timedOut = true;
        break;
      }
      const slice = candidates.slice(i, i + 200);
      const sliceKeys = slice.map((c) => c.outboxKey);
      const candByKey = new Map(slice.map((c) => [c.outboxKey, c]));
      type OutboxMetaRow = GlobalEventFoldOutboxDoc & { actualBsonBytes?: unknown };
      let metaRows: OutboxMetaRow[] | undefined;
      try {
        const rem = remainingMs();
        const fetched = canAggregate
          ? await this.outboxRepo.aggregate!<OutboxMetaRow>(
              [
                { $match: { outboxKey: { $in: sliceKeys } } },
                { $limit: slice.length },
                {
                  $project: {
                    outboxKey: 1,
                    eventId: 1,
                    seq: 1,
                    status: 1,
                    fingerprint: 1,
                    payloadBytes: 1,
                    actualBsonBytes: { $bsonSize: '$$ROOT' },
                    'event.id': 1,
                    'event._bsontype': 1,
                  },
                },
              ],
              rem !== undefined ? { maxTimeMS: rem } : undefined,
            )
          : await this.outboxRepo.find(
              {
                outboxKey: { $in: sliceKeys },
              } as unknown as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
              {
                limit: slice.length,
                lean: true,
                ...(rem !== undefined ? { maxTimeMS: rem } : {}),
                projection: {
                  outboxKey: 1,
                  eventId: 1,
                  seq: 1,
                  status: 1,
                  fingerprint: 1,
                  payloadBytes: 1,
                  'event.id': 1,
                  'event._bsontype': 1,
                },
              },
            );
        if (Array.isArray(fetched)) {
          metaRows = fetched;
        }
      } catch (err) {
        if (
          (err as { code?: unknown } | null)?.code === 50 ||
          /MaxTimeMSExpired|exceeded time limit/i.test(String(err))
        ) {
          timedOut = true;
        }
        metaRows = undefined;
      }
      if (!metaRows) {
        if (!canFindOne && !timedOut) {
          readError = true;
        }
        for (const cand of slice) {
          batchFailedKeys.add(cand.outboxKey);
          await validateSingleFallback(cand);
          if (timedOut) break;
        }
        continue;
      }
      const payloadTargets: Array<{
        cand: (typeof candidates)[number];
        estBytes: number;
        hasTrustedSize: boolean;
      }> = [];
      for (const meta of metaRows) {
        if (!meta || typeof meta.outboxKey !== 'string') continue;
        const cand = candByKey.get(meta.outboxKey);
        if (!cand) continue;
        presentKeys.add(cand.outboxKey);
        if (!this.isValidCommittedOutboxRow(meta, cand.eventId, cand.seq)) {
          continue;
        }
        if (typeof meta.fingerprint !== 'string' || meta.fingerprint.length === 0) {
          continue;
        }
        if (cand.ledger) {
          const ledgerSeq = this.readValidLiveRevisionSeq(cand.ledger);
          if (
            cand.seq === ledgerSeq &&
            typeof cand.ledger.contentFingerprint === 'string' &&
            cand.ledger.contentFingerprint.length > 0 &&
            meta.fingerprint !== cand.ledger.contentFingerprint
          ) {
            continue;
          }
        }
        const validStoredBytes =
          typeof meta.payloadBytes === 'number' &&
          Number.isFinite(meta.payloadBytes) &&
          meta.payloadBytes > 0
            ? Math.ceil(meta.payloadBytes)
            : null;
        const validActualBytes =
          typeof meta.actualBsonBytes === 'number' &&
          Number.isFinite(meta.actualBsonBytes) &&
          meta.actualBsonBytes > 0
            ? Math.ceil(meta.actualBsonBytes)
            : null;
        const hasTrustedSize = canAggregate && validActualBytes !== null;
        const estBytes = hasTrustedSize
          ? Math.max(validStoredBytes ?? 0, validActualBytes)
          : MAX_OUTBOX_VALIDATE_BYTES;
        payloadTargets.push({ cand, estBytes, hasTrustedSize });
      }
      let cursor = 0;
      while (cursor < payloadTargets.length) {
        if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
          timedOut = true;
          break;
        }
        const microBatch: Array<(typeof candidates)[number]> = [];
        let batchBytes = 0;
        let batchMaxBytes = 0;
        while (
          cursor < payloadTargets.length &&
          microBatch.length < MAX_OUTBOX_VALIDATE_BATCH_KEYS
        ) {
          const item = payloadTargets[cursor]!;
          if (!item.hasTrustedSize || item.estBytes >= MAX_OUTBOX_VALIDATE_BYTES) {
            if (microBatch.length > 0) break;
            microBatch.push(item.cand);
            batchBytes = item.estBytes;
            batchMaxBytes = item.estBytes;
            cursor += 1;
            break;
          }
          const nextCount = microBatch.length + 1;
          const nextMax = Math.max(batchMaxBytes, item.estBytes);
          if (
            microBatch.length > 0 &&
            (batchBytes + item.estBytes > MAX_OUTBOX_VALIDATE_BYTES ||
              nextCount * nextMax > MAX_OUTBOX_VALIDATE_BYTES)
          ) {
            break;
          }
          microBatch.push(item.cand);
          batchBytes += item.estBytes;
          batchMaxBytes = nextMax;
          cursor += 1;
        }
        const microKeys = microBatch.map((c) => c.outboxKey);
        const microPerDocCap =
          microBatch.length === 1
            ? MAX_PERSISTED_EVENT_BSON_BYTES
            : Math.floor(MAX_OUTBOX_VALIDATE_BYTES / microBatch.length);
        let payloadRows: GlobalEventFoldOutboxDoc[] | undefined;
        try {
          const rem = remainingMs();
          const fetchedPayloads = canAggregate
            ? await this.outboxRepo.aggregate!<GlobalEventFoldOutboxDoc>(
                [
                  { $match: { outboxKey: { $in: microKeys } } },
                  { $match: { $expr: { $lte: [{ $bsonSize: '$$ROOT' }, microPerDocCap] } } },
                  { $limit: microBatch.length },
                  {
                    $project: {
                      outboxKey: 1,
                      eventId: 1,
                      seq: 1,
                      status: 1,
                      fingerprint: 1,
                      event: 1,
                    },
                  },
                ],
                rem !== undefined ? { maxTimeMS: rem } : undefined,
              )
            : await this.outboxRepo.find(
                (microBatch.length > 1
                  ? {
                      outboxKey: { $in: microKeys },
                      payloadBytes: { $lte: microPerDocCap },
                    }
                  : {
                      outboxKey: { $in: microKeys },
                    }) as unknown as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
                {
                  limit: microBatch.length,
                  lean: true,
                  ...(rem !== undefined ? { maxTimeMS: rem } : {}),
                  projection: {
                    outboxKey: 1,
                    eventId: 1,
                    seq: 1,
                    status: 1,
                    fingerprint: 1,
                    event: 1,
                  },
                },
              );
          if (Array.isArray(fetchedPayloads)) {
            payloadRows = fetchedPayloads;
          }
        } catch (err) {
          if (
            (err as { code?: unknown } | null)?.code === 50 ||
            /MaxTimeMSExpired|exceeded time limit/i.test(String(err))
          ) {
            timedOut = true;
          }
          payloadRows = undefined;
        }
        if (!payloadRows) {
          if (!canFindOne && !timedOut) {
            readError = true;
          }
          for (const cand of microBatch) {
            await validateSingleFallback(cand);
            if (timedOut) break;
          }
          continue;
        }
        const microByKey = new Map(microBatch.map((c) => [c.outboxKey, c]));
        const seenPayloadKeys = new Set<string>();
        for (const pRow of payloadRows) {
          if (!pRow || typeof pRow.outboxKey !== 'string') continue;
          const cand = microByKey.get(pRow.outboxKey);
          if (!cand) continue;
          seenPayloadKeys.add(cand.outboxKey);
          if (
            this.isCommittedOutboxRowSubstantivelyValid(pRow, cand.eventId, cand.seq, cand.ledger)
          ) {
            validKeys.add(cand.outboxKey);
          }
        }
        if (microBatch.length > 1 && seenPayloadKeys.size < microBatch.length) {
          for (const cand of microBatch) {
            if (seenPayloadKeys.has(cand.outboxKey)) continue;
            await validateSingleFallback(cand);
            if (timedOut) break;
          }
        }
      }
    }
    return { validKeys, presentKeys, batchFailedKeys, timedOut, readError };
  }

  private async ensureAbandonedOutboxTombstone(
    eventId: string,
    seq: number,
    nowMs = Date.now(),
  ): Promise<'created' | 'already_abandoned' | 'conflict'> {
    if (!this.outboxRepo || seq <= 0) {
      return 'already_abandoned';
    }
    const outboxKey = `${eventId}#${seq}`;
    const existingRow =
      typeof this.outboxRepo.findOne === 'function'
        ? await this.outboxRepo.findOne(
            { outboxKey } as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
            { lean: true },
          )
        : null;
    if (existingRow) {
      if (this.isValidAbandonedOutboxRow(existingRow, eventId, seq)) {
        return 'already_abandoned';
      }
      if (existingRow.status === 'staging' && typeof this.outboxRepo.updateMany === 'function') {
        const mod = await this.outboxRepo
          .updateMany(
            this.buildOutboxIdentityFilter(eventId, seq, {
              status: 'staging',
            }) as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
            {
              status: 'abandoned',
              event: {},
              payloadBytes: 2,
              fingerprint: ABANDONED_OUTBOX_FINGERPRINT,
              nextAttemptAt: new Date(nowMs),
            },
          )
          .catch(() => 0);
        if (mod > 0) return 'created';
        if (typeof this.outboxRepo.findOne === 'function') {
          const reread = await this.outboxRepo.findOne(
            { outboxKey } as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
            { lean: true },
          );
          if (this.isValidAbandonedOutboxRow(reread, eventId, seq)) {
            return 'already_abandoned';
          }
        }
      }
      return 'conflict';
    }
    if (typeof this.outboxRepo.create !== 'function') {
      return 'conflict';
    }
    try {
      await this.outboxRepo.create({
        outboxKey,
        eventId,
        seq,
        fingerprint: ABANDONED_OUTBOX_FINGERPRINT,
        emitTs: nowMs,
        event: {},
        payloadBytes: 2,
        status: 'abandoned',
        attemptCount: 0,
        nextAttemptAt: new Date(nowMs),
      });
      return 'created';
    } catch (err) {
      const errCode = (err as { code?: unknown } | null)?.code;
      const isDuplicate = errCode === 11000 || /E11000|duplicate key/i.test(String(err));
      if (!isDuplicate) {
        throw err;
      }
      if (typeof this.outboxRepo.findOne === 'function') {
        const reread = await this.outboxRepo.findOne(
          { outboxKey } as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
          { lean: true },
        );
        if (this.isValidAbandonedOutboxRow(reread, eventId, seq)) {
          return 'already_abandoned';
        }
      }
      return 'conflict';
    }
  }

  private async clearUncommittedTipFlag(eventId: string, expectedTipSeq: number): Promise<void> {
    if (
      !this.closureRepo ||
      typeof this.closureRepo.updateMany !== 'function' ||
      expectedTipSeq < 1
    ) {
      return;
    }
    try {
      const filter: Record<string, unknown> = { eventId, hasUncommittedTip: true };
      const casExprs: Array<Record<string, unknown>> = [];
      this.applyCasCounterCondition(
        filter,
        casExprs,
        'revisionSeq',
        expectedTipSeq,
        expectedTipSeq,
        1,
      );
      this.attachCasExprs(filter, casExprs);
      await this.closureRepo.updateMany(
        filter as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
        { hasUncommittedTip: false },
      );
    } catch (err) {
      this.logger.warn(
        `Failed to clear hasUncommittedTip for ${eventId}#${expectedTipSeq}: ${err}`,
      );
    }
  }

  private async clearCommittedSnapshotPostCommit(
    idFilter: Record<string, unknown>,
    committedSeq: number,
    liveBytes: number,
    fallbackDocId?: string,
  ): Promise<void> {
    if (committedSeq < 1) return;
    try {
      if (typeof this.repo.updateMany === 'function') {
        const filter: Record<string, unknown> = { ...idFilter };
        const casExprs: Array<Record<string, unknown>> = [];
        this.applyCasCounterCondition(
          filter,
          casExprs,
          'revisionSeq',
          committedSeq,
          committedSeq,
          0,
        );
        this.attachCasExprs(filter, casExprs);
        await this.repo.updateMany(
          filter as Partial<GlobalEventDoc> & Record<string, unknown>,
          {
            $set: {
              payloadBytes: liveBytes,
              livePayloadBytes: liveBytes,
              ...(this.closureRepo ? { committedSeq } : {}),
            },
            $unset: { lastCommittedSnapshot: 1, fallbackPayloadBytes: 1 },
          } as unknown as Partial<GlobalEventDoc>,
        );
      } else if (
        fallbackDocId &&
        typeof this.repo.updateById === 'function' &&
        typeof this.repo.findOne === 'function'
      ) {
        const liveNow = await this.repo.findOne(
          idFilter as Partial<GlobalEventDoc> & Record<string, unknown>,
          { lean: true, projection: { revisionSeq: 1 } },
        );
        if (
          liveNow &&
          this.readValidLiveRevisionSeq(liveNow) === committedSeq &&
          liveNow.revisionSeq === committedSeq
        ) {
          await this.repo.updateById(fallbackDocId, {
            $set: {
              payloadBytes: liveBytes,
              livePayloadBytes: liveBytes,
              ...(this.closureRepo ? { committedSeq } : {}),
            },
            $unset: { lastCommittedSnapshot: 1, fallbackPayloadBytes: 1 },
          } as unknown as Partial<GlobalEventDoc>);
        }
      }
    } catch (err) {
      this.logger.warn(
        `Failed to clear lastCommittedSnapshot post-commit for seq ${committedSeq}: ${err}`,
      );
    }
  }

  private async stampLiveCommittedSeq(
    idFilter: Record<string, unknown>,
    committedSeq: number,
    fallbackDocId?: string,
  ): Promise<void> {
    if (committedSeq < 1 || !this.closureRepo) return;
    try {
      if (typeof this.repo.updateMany === 'function') {
        const filter: Record<string, unknown> = { ...idFilter };
        const casExprs: Array<Record<string, unknown>> = [];
        this.applyCasCounterCondition(
          filter,
          casExprs,
          'revisionSeq',
          committedSeq,
          committedSeq,
          0,
        );
        this.attachCasExprs(filter, casExprs);
        await this.repo.updateMany(
          filter as Partial<GlobalEventDoc> & Record<string, unknown>,
          { $set: { committedSeq } } as unknown as Partial<GlobalEventDoc>,
        );
      } else if (
        fallbackDocId &&
        typeof this.repo.updateById === 'function' &&
        typeof this.repo.findOne === 'function'
      ) {
        const liveNow = await this.repo.findOne(
          idFilter as Partial<GlobalEventDoc> & Record<string, unknown>,
          { lean: true, projection: { revisionSeq: 1 } },
        );
        if (
          liveNow &&
          this.readValidLiveRevisionSeq(liveNow) === committedSeq &&
          liveNow.revisionSeq === committedSeq
        ) {
          await this.repo.updateById(fallbackDocId, {
            $set: { committedSeq },
          } as unknown as Partial<GlobalEventDoc>);
        }
      }
    } catch (err) {
      this.logger.warn(`Failed to stamp committedSeq=${committedSeq} post-commit: ${err}`);
    }
  }

  private buildStagingRowCasBinding(row: GlobalEventFoldOutboxDoc): {
    id?: unknown;
    emitTs?: number;
    payloadBytes?: number;
    createdAt?: Date;
    event?: Record<string, unknown>;
  } {
    return {
      ...(row._id !== undefined ? { id: row._id } : {}),
      ...(row.emitTs !== undefined ? { emitTs: row.emitTs } : {}),
      ...(row.payloadBytes !== undefined ? { payloadBytes: row.payloadBytes } : {}),
      ...(row.createdAt instanceof Date ? { createdAt: row.createdAt } : {}),
      ...(this.isPlainDocumentObject(row.event)
        ? { event: row.event as Record<string, unknown> }
        : {}),
    };
  }

  private buildStrictBsonEqualsExpr(
    fieldPath: string,
    expected: unknown,
  ): { expr: Record<string, unknown>; astStub: Record<string, unknown> } | null {
    const maxStrictDepth = MAX_CANONICAL_METADATA_DEPTH + 4;
    const compareUtf8Keys = (a: string, b: string): number => {
      const minLen = Math.min(a.length, b.length);
      for (let i = 0; i < minLen; i += 1) {
        const ca = a.charCodeAt(i);
        const cb = b.charCodeAt(i);
        if (ca !== cb) {
          if ((ca >= 0xd800 && ca <= 0xdfff) || (cb >= 0xd800 && cb <= 0xdfff)) {
            return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
          }
          return ca < cb ? -1 : 1;
        }
      }
      return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
    };

    const canonLevels: Array<{ hasArr: boolean; hasObj: boolean }> = [];
    const guardLevels: Array<{ hasArr: boolean; hasObj: boolean }> = [];
    const ensureLevel = (
      levels: Array<{ hasArr: boolean; hasObj: boolean }>,
      depth: number,
    ): { hasArr: boolean; hasObj: boolean } => {
      while (levels.length <= depth) {
        levels.push({ hasArr: false, hasObj: false });
      }
      return levels[depth]!;
    };

    const seen = new WeakSet<object>();
    const analyzeAndCanonicalize = (
      node: unknown,
      depth: number,
    ): { literal: unknown; hasObj: boolean } | null => {
      if (depth > maxStrictDepth) {
        return null;
      }
      if (node === null || node === undefined) {
        return { literal: null, hasObj: false };
      }
      if (typeof node === 'string' || typeof node === 'boolean') {
        return { literal: node, hasObj: false };
      }
      if (typeof node === 'number') {
        return Number.isFinite(node) ? { literal: node, hasObj: false } : null;
      }
      if (node instanceof Date) {
        const ms = node.getTime();
        return Number.isNaN(ms) ? null : { literal: new Date(ms), hasObj: false };
      }
      if (typeof node !== 'object') {
        return null;
      }
      const nodeRec = node as Record<string, unknown>;
      if (typeof nodeRec['_bsontype'] === 'string') {
        const bsonVal = node as {
          _bsontype: string;
          valueOf?: () => unknown;
          toNumber?: () => number;
        };
        if (bsonVal._bsontype === 'Int32' || bsonVal._bsontype === 'Double') {
          const n = typeof bsonVal.valueOf === 'function' ? Number(bsonVal.valueOf()) : Number.NaN;
          return Number.isFinite(n) ? { literal: node, hasObj: false } : null;
        }
        if (bsonVal._bsontype === 'Long') {
          const n = typeof bsonVal.toNumber === 'function' ? bsonVal.toNumber() : Number.NaN;
          return Number.isSafeInteger(n) ? { literal: node, hasObj: false } : null;
        }
        return null;
      }
      if (seen.has(node)) {
        return null;
      }
      seen.add(node);
      try {
        if (Array.isArray(node)) {
          const out: unknown[] = new Array(node.length);
          let hasObj = false;
          for (let i = 0; i < node.length; i += 1) {
            const elem = node[i];
            const sub = analyzeAndCanonicalize(elem === undefined ? null : elem, depth + 1);
            if (!sub) return null;
            out[i] = sub.literal;
            if (sub.hasObj) hasObj = true;
          }
          if (hasObj) {
            ensureLevel(canonLevels, depth).hasArr = true;
          }
          ensureLevel(guardLevels, depth).hasArr = true;
          return { literal: out, hasObj };
        }
        const proto = Object.getPrototypeOf(node);
        const isCanonicalPlainObj =
          (proto === Object.prototype || proto === null) &&
          typeof nodeRec['_bsontype'] !== 'string';
        if (isCanonicalPlainObj) {
          const keys = Object.keys(nodeRec)
            .filter((k) => nodeRec[k] !== undefined)
            .sort(compareUtf8Keys);
          let useMap = false;
          const entries: Array<[string, unknown]> = new Array(keys.length);
          for (let i = 0; i < keys.length; i += 1) {
            const k = keys[i]!;
            if (RESERVED_METADATA_KEYS.has(k) || k.startsWith('$') || k.includes('.')) {
              useMap = true;
            }
            const sub = analyzeAndCanonicalize(nodeRec[k], depth + 1);
            if (!sub) return null;
            entries[i] = [k, sub.literal];
          }
          ensureLevel(canonLevels, depth).hasObj = true;
          ensureLevel(guardLevels, depth).hasObj = true;
          if (!useMap) {
            const plain: Record<string, unknown> = {};
            for (const [k, val] of entries) {
              plain[k] = val;
            }
            const actualKeys = Object.keys(plain);
            let sameOrder = actualKeys.length === keys.length;
            if (sameOrder) {
              for (let i = 0; i < keys.length; i += 1) {
                if (actualKeys[i] !== keys[i]) {
                  sameOrder = false;
                  break;
                }
              }
            }
            if (sameOrder) {
              return { literal: plain, hasObj: true };
            }
          }
          return { literal: new Map<string, unknown>(entries), hasObj: true };
        }
        return null;
      } finally {
        seen.delete(node);
      }
    };

    const analyzed = analyzeAndCanonicalize(expected, 0);
    if (!analyzed) {
      return null;
    }

    const buildCanonicalizeExpr = (ref: string, idx: number): unknown => {
      if (idx >= canonLevels.length) return ref;
      const { hasArr, hasObj } = canonLevels[idx]!;
      if (!hasArr && !hasObj) return ref;
      const ve = `e${idx}`;
      if (hasArr && !hasObj) {
        return {
          $cond: [
            { $isArray: ref },
            {
              $map: {
                input: ref,
                as: ve,
                in: buildCanonicalizeExpr(`$$${ve}`, idx + 1),
              },
            },
            ref,
          ],
        };
      }
      if (hasObj && !hasArr) {
        return {
          $cond: [
            { $eq: [{ $type: ref }, 'object'] },
            {
              $arrayToObject: {
                $map: {
                  input: { $sortArray: { input: { $objectToArray: ref }, sortBy: { k: 1 } } },
                  as: ve,
                  in: {
                    k: `$$${ve}.k`,
                    v: buildCanonicalizeExpr(`$$${ve}.v`, idx + 1),
                  },
                },
              },
            },
            ref,
          ],
        };
      }
      const vm = `m${idx}`;
      return {
        $cond: [
          { $or: [{ $isArray: ref }, { $eq: [{ $type: ref }, 'object'] }] },
          {
            $let: {
              vars: {
                [vm]: {
                  $map: {
                    input: {
                      $cond: [
                        { $isArray: ref },
                        { $map: { input: ref, as: 'a', in: { v: '$$a' } } },
                        { $sortArray: { input: { $objectToArray: ref }, sortBy: { k: 1 } } },
                      ],
                    },
                    as: ve,
                    in: {
                      k: `$$${ve}.k`,
                      v: buildCanonicalizeExpr(`$$${ve}.v`, idx + 1),
                    },
                  },
                },
              },
              in: {
                $cond: [
                  { $isArray: ref },
                  { $map: { input: `$$${vm}`, as: 'r', in: '$$r.v' } },
                  { $arrayToObject: `$$${vm}` },
                ],
              },
            },
          },
          ref,
        ],
      };
    };

    const minSafeLong = mongo.Long.fromNumber(Number.MIN_SAFE_INTEGER);
    const maxSafeLong = mongo.Long.fromNumber(Number.MAX_SAFE_INTEGER);
    const makeLeafGuard = (ref: string): Record<string, unknown> => ({
      $or: [
        { $in: [{ $type: ref }, ['null', 'string', 'bool', 'date', 'int', 'double']] },
        {
          $and: [
            { $eq: [{ $type: ref }, 'long'] },
            { $gte: [ref, { $literal: minSafeLong }] },
            { $lte: [ref, { $literal: maxSafeLong }] },
          ],
        },
      ],
    });

    const buildStrictLeafTypeGuardExpr = (ref: string, idx: number): Record<string, unknown> => {
      if (idx >= guardLevels.length) {
        return makeLeafGuard(ref);
      }
      const { hasArr, hasObj } = guardLevels[idx]!;
      if (!hasArr && !hasObj) {
        return makeLeafGuard(ref);
      }
      const ve = `d${idx}`;
      if (hasArr && !hasObj) {
        return {
          $cond: [
            { $isArray: ref },
            {
              $allElementsTrue: {
                $map: {
                  input: ref,
                  as: ve,
                  in: buildStrictLeafTypeGuardExpr(`$$${ve}`, idx + 1),
                },
              },
            },
            makeLeafGuard(ref),
          ],
        };
      }
      if (hasObj && !hasArr) {
        return {
          $cond: [
            { $eq: [{ $type: ref }, 'object'] },
            {
              $allElementsTrue: {
                $map: {
                  input: { $objectToArray: ref },
                  as: ve,
                  in: buildStrictLeafTypeGuardExpr(`$$${ve}.v`, idx + 1),
                },
              },
            },
            makeLeafGuard(ref),
          ],
        };
      }
      return {
        $cond: [
          { $or: [{ $isArray: ref }, { $eq: [{ $type: ref }, 'object'] }] },
          {
            $allElementsTrue: {
              $map: {
                input: {
                  $cond: [
                    { $isArray: ref },
                    ref,
                    { $map: { input: { $objectToArray: ref }, as: 'kv', in: '$$kv.v' } },
                  ],
                },
                as: ve,
                in: buildStrictLeafTypeGuardExpr(`$$${ve}`, idx + 1),
              },
            },
          },
          makeLeafGuard(ref),
        ],
      };
    };

    const canonExpr = buildCanonicalizeExpr(fieldPath, 0);
    const leafGuardExpr = buildStrictLeafTypeGuardExpr(fieldPath, 0);
    const eqClause = { $eq: [canonExpr, { $literal: analyzed.literal }] };
    const stubEqClause = { $eq: [canonExpr, { $literal: {} }] };
    return {
      expr: { $and: [eqClause, leafGuardExpr] },
      astStub: { $and: [stubEqClause, leafGuardExpr] },
    };
  }

  private buildValidStagingPromotionFilter(
    eventId: string,
    revisionSeq: number,
    expectedFingerprint?: string,
    casBinding?: {
      id?: unknown;
      emitTs?: number;
      payloadBytes?: number;
      createdAt?: Date;
      event?: Record<string, unknown>;
    },
  ): Record<string, unknown> {
    const outboxKey = `${eventId}#${revisionSeq}`;
    const filter: Record<string, unknown> = {
      ...(casBinding?.id !== undefined ? { _id: casBinding.id } : {}),
      outboxKey,
      eventId,
      seq: revisionSeq,
      status: 'staging',
      'event.id': eventId,
    };
    const exprs: Array<Record<string, unknown>> = [
      { $eq: [{ $type: '$outboxKey' }, 'string'] },
      { $eq: ['$outboxKey', { $literal: outboxKey }] },
      { $eq: [{ $type: '$eventId' }, 'string'] },
      { $eq: ['$eventId', { $literal: eventId }] },
      { $eq: [{ $type: '$status' }, 'string'] },
      { $eq: ['$status', 'staging'] },
      { $in: [{ $type: '$seq' }, ['int', 'long', 'double']] },
      { $eq: ['$seq', { $literal: revisionSeq }] },
      { $eq: [{ $type: '$event' }, 'object'] },
      { $eq: [{ $type: '$event._bsontype' }, 'missing'] },
      { $eq: [{ $type: '$event.id' }, 'string'] },
      { $eq: ['$event.id', { $literal: eventId }] },
    ];
    if (typeof expectedFingerprint === 'string' && expectedFingerprint.length > 0) {
      filter['fingerprint'] = expectedFingerprint;
      exprs.push(
        { $eq: [{ $type: '$fingerprint' }, 'string'] },
        { $eq: ['$fingerprint', { $literal: expectedFingerprint }] },
      );
    }
    if (casBinding?.emitTs !== undefined && Number.isFinite(casBinding.emitTs)) {
      filter['emitTs'] = casBinding.emitTs;
      exprs.push(
        { $in: [{ $type: '$emitTs' }, ['int', 'long', 'double']] },
        { $eq: ['$emitTs', { $literal: casBinding.emitTs }] },
      );
    }
    if (casBinding?.payloadBytes !== undefined && Number.isFinite(casBinding.payloadBytes)) {
      filter['payloadBytes'] = casBinding.payloadBytes;
      exprs.push(
        { $in: [{ $type: '$payloadBytes' }, ['int', 'long', 'double']] },
        { $eq: ['$payloadBytes', { $literal: casBinding.payloadBytes }] },
      );
    }
    if (casBinding?.createdAt instanceof Date) {
      filter['createdAt'] = casBinding.createdAt;
      exprs.push({ $eq: ['$createdAt', { $literal: casBinding.createdAt }] });
    }
    if (casBinding && this.isPlainDocumentObject(casBinding.event)) {
      const boundEvent = casBinding.event;
      const strictResult = this.buildStrictBsonEqualsExpr('$event', boundEvent);
      const strictExprBytes = strictResult
        ? this.measureStrictSerializedBsonBytes(strictResult.expr)
        : null;
      if (strictResult && strictExprBytes !== null && strictExprBytes <= 14 * 1024 * 1024) {
        exprs.push(strictResult.expr);
      } else {
        // Fail closed when the full payload cannot be strictly bound inside the $expr budget.
        exprs.push({ $eq: [1, 0] });
      }
    }
    this.attachCasExprs(filter, exprs);
    return filter;
  }

  private buildOutboxIdentityFilter(
    eventId: string,
    seq: number,
    extra?: { id?: unknown; status?: string; maxSeq?: number },
  ): Record<string, unknown> {
    const outboxKey = `${eventId}#${seq}`;
    const filter: Record<string, unknown> = {
      ...(extra?.id !== undefined ? { _id: extra.id } : {}),
      outboxKey,
      eventId,
      seq,
      ...(extra?.status !== undefined ? { status: extra.status } : {}),
    };
    const exprs: Array<Record<string, unknown>> = [
      { $eq: [{ $type: '$outboxKey' }, 'string'] },
      { $eq: ['$outboxKey', { $literal: outboxKey }] },
      { $eq: [{ $type: '$eventId' }, 'string'] },
      { $eq: ['$eventId', { $literal: eventId }] },
      { $in: [{ $type: '$seq' }, ['int', 'long', 'double']] },
      { $eq: ['$seq', { $literal: seq }] },
    ];
    if (extra?.status !== undefined) {
      exprs.push(
        { $eq: [{ $type: '$status' }, 'string'] },
        { $eq: ['$status', { $literal: extra.status }] },
      );
    }
    if (extra?.maxSeq !== undefined) {
      exprs.push({ $lte: ['$seq', { $literal: extra.maxSeq }] });
    }
    this.attachCasExprs(filter, exprs);
    return filter;
  }

  private async resolveBootstrapOutboxState(
    eventId: string,
    liveSeq: number,
  ): Promise<
    | {
        ok: true;
        initialFoldPublishedSeq: number;
        candidateRows: GlobalEventFoldOutboxDoc[];
        oldest?: GlobalEventFoldOutboxDoc;
      }
    | { ok: false; reason: string }
  > {
    if (!this.outboxRepo || typeof this.outboxRepo.find !== 'function') {
      return {
        ok: true,
        initialFoldPublishedSeq: Math.max(0, liveSeq - 1),
        candidateRows: [],
      };
    }
    const candidateRows = await this.outboxRepo.find(
      { eventId } as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
      {
        sort: { seq: 1 },
        limit: 50,
        projection: {
          _id: 1,
          outboxKey: 1,
          eventId: 1,
          seq: 1,
          status: 1,
          fingerprint: 1,
          createdAt: 1,
          emitTs: 1,
        },
        lean: true,
      },
    );
    if (!Array.isArray(candidateRows)) {
      return { ok: false, reason: 'non-array outbox lookup result' };
    }
    if (candidateRows.length === 0) {
      return {
        ok: true,
        initialFoldPublishedSeq: Math.max(0, liveSeq - 1),
        candidateRows: [],
      };
    }
    const parsedSeqs: number[] = [];
    for (const row of candidateRows) {
      const parsedSeq = row ? this.readValidPositiveIntSeq(row.seq) : null;
      if (
        !row ||
        row.eventId !== eventId ||
        parsedSeq === null ||
        typeof row.outboxKey !== 'string' ||
        row.outboxKey !== `${eventId}#${parsedSeq}`
      ) {
        return { ok: false, reason: 'malformed or mismatched outbox row' };
      }
      parsedSeqs.push(parsedSeq);
    }
    const oldestSeq = Math.min(...parsedSeqs);
    return {
      ok: true,
      initialFoldPublishedSeq: Math.max(0, Math.min(liveSeq, oldestSeq) - 1),
      candidateRows,
      oldest: candidateRows[0],
    };
  }

  private parseValidLegacyRevisionSnapshot(
    value: unknown,
    expectedEventId?: string,
  ): GlobalEventRevisionSnapshot | null {
    if (!this.isPlainDocumentObject(value)) return null;
    const seq = this.readValidPositiveIntSeq(value['seq']);
    if (seq === null) return null;
    const fingerprint = value['fingerprint'];
    if (typeof fingerprint !== 'string' || fingerprint.length === 0) return null;
    const emitTs = this.readFiniteBsonNumber(value['emitTs']);
    if (emitTs === null) return null;
    const ev = value['event'];
    if (!this.isPlainDocumentObject(ev)) return null;
    if (typeof ev['id'] !== 'string' || ev['id'].length === 0) return null;
    if (expectedEventId !== undefined && ev['id'] !== expectedEventId) return null;
    return { seq, fingerprint, emitTs, event: ev };
  }

  private isValidProjectedLegacySnapshot(
    value: unknown,
    expectedEventId?: string,
  ): value is { seq: number } {
    return this.parseValidLegacyRevisionSnapshot(value, expectedEventId) !== null;
  }

  private isValidLegacyRevisionSnapshot(
    value: unknown,
    expectedEventId?: string,
  ): value is GlobalEventRevisionSnapshot {
    return this.parseValidLegacyRevisionSnapshot(value, expectedEventId) !== null;
  }

  private safeDocIdKey(rawId: unknown): string | null {
    if (rawId === null || rawId === undefined) return null;
    if (typeof rawId === 'string') return rawId.length > 0 ? `s:${rawId}` : null;
    if (typeof rawId === 'number') return Number.isFinite(rawId) ? `n:${rawId}` : null;
    if (typeof rawId === 'bigint') return `bi:${rawId.toString()}`;
    if (typeof rawId === 'boolean') return rawId ? 'b:1' : 'b:0';
    if (rawId instanceof Date) {
      const ms = rawId.getTime();
      return Number.isFinite(ms) ? `d:${ms}` : null;
    }
    if (typeof rawId !== 'object' || Array.isArray(rawId)) return null;
    const obj = rawId as Record<string, unknown>;
    const bsonType = obj['_bsontype'];
    if (typeof bsonType === 'string') {
      if (
        bsonType !== 'ObjectId' &&
        bsonType !== 'ObjectID' &&
        bsonType !== 'UUID' &&
        bsonType !== 'Binary' &&
        bsonType !== 'Long' &&
        bsonType !== 'Int32' &&
        bsonType !== 'Double' &&
        bsonType !== 'Decimal128'
      ) {
        return null;
      }
      try {
        let s: unknown;
        if (bsonType === 'Binary') {
          const subType = obj['sub_type'];
          if (typeof subType !== 'number' || !Number.isInteger(subType)) {
            return null;
          }
          if (typeof obj['toString'] !== 'function') {
            return null;
          }
          s = (obj['toString'] as (enc?: string) => unknown)('base64');
          return typeof s === 'string' && s !== '[object Object]'
            ? `bson:Binary:${subType}:${s}`
            : null;
        }
        if (typeof obj['toHexString'] === 'function') {
          s = (obj['toHexString'] as () => unknown)();
        } else if (typeof obj['toString'] === 'function') {
          s = (obj['toString'] as () => unknown)();
        }
        return typeof s === 'string' && s.length > 0 && s !== '[object Object]'
          ? `bson:${bsonType}:${s}`
          : null;
      } catch {
        return null;
      }
    }
    try {
      if (typeof obj['toHexString'] === 'function') {
        const hex = (obj['toHexString'] as () => unknown)();
        if (typeof hex === 'string' && hex.length > 0) {
          return `hex:${hex}`;
        }
      }
      if (typeof obj['toString'] === 'function' && obj['toString'] !== Object.prototype.toString) {
        const str = (obj['toString'] as () => unknown)();
        if (typeof str === 'string' && str.length > 0 && str !== '[object Object]') {
          return `obj:${str}`;
        }
      }
    } catch {
      return null;
    }
    return null;
  }

  private isMongooseCastError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const name = (err as { name?: unknown }).name;
    if (name === 'CastError' || name === 'BSONError') return true;
    const msg = (err as { message?: unknown }).message;
    return typeof msg === 'string' && /Cast to ObjectId failed/i.test(msg);
  }

  private async fetchDocsByRawIds(
    rawIds: readonly unknown[],
    projection: Record<string, 1 | 0>,
    opts: {
      extraFindFilter?: Record<string, unknown>;
      getRemainingMs: () => number | null;
      isTimeoutErr: (err: unknown) => boolean;
      onTimeout: () => void;
      onReadError: () => void;
      logLabel: string;
    },
  ): Promise<{ docs: GlobalEventDoc[]; readFailed: boolean }> {
    if (rawIds.length === 0) {
      return { docs: [], readFailed: false };
    }
    const rem0 = opts.getRemainingMs();
    if (rem0 === null) {
      opts.onTimeout();
      return { docs: [], readFailed: false };
    }
    if (typeof this.repo.aggregate === 'function') {
      try {
        const rows = await this.repo.aggregate<GlobalEventDoc>(
          [
            { $match: { _id: { $in: [...rawIds] } } },
            { $limit: rawIds.length },
            { $project: projection },
          ],
          { maxTimeMS: rem0 },
        );
        return { docs: Array.isArray(rows) ? rows : [], readFailed: false };
      } catch (err) {
        if (opts.isTimeoutErr(err)) {
          opts.onTimeout();
          return { docs: [], readFailed: false };
        }
        opts.onReadError();
        this.logger.warn(`Failed closed resolving ${opts.logLabel}: ${err}`);
        return { docs: [], readFailed: true };
      }
    }
    const runSingle = async (): Promise<{ docs: GlobalEventDoc[]; readFailed: boolean }> => {
      const collected: GlobalEventDoc[] = [];
      let readFailed = false;
      for (const did of rawIds) {
        const rem = opts.getRemainingMs();
        if (rem === null) {
          opts.onTimeout();
          return { docs: collected, readFailed: false };
        }
        const singleFilter = {
          _id: did,
          ...(opts.extraFindFilter ?? {}),
        } as unknown as Partial<GlobalEventDoc> & Record<string, unknown>;
        try {
          const row =
            typeof this.repo.findOne === 'function'
              ? await this.repo.findOne(singleFilter, {
                  projection,
                  lean: true,
                  maxTimeMS: rem,
                })
              : typeof this.repo.find === 'function'
                ? ((
                    await this.repo.find(singleFilter, {
                      projection,
                      limit: 1,
                      lean: true,
                      maxTimeMS: rem,
                    })
                  )[0] ?? null)
                : null;
          if (row) {
            collected.push(row);
          }
        } catch (innerErr) {
          if (opts.isTimeoutErr(innerErr)) {
            opts.onTimeout();
            return { docs: collected, readFailed: false };
          }
          if (this.isMongooseCastError(innerErr)) {
            continue;
          }
          opts.onReadError();
          readFailed = true;
          this.logger.warn(`Failed closed resolving ${opts.logLabel}: ${innerErr}`);
          break;
        }
      }
      return { docs: collected, readFailed };
    };
    if (typeof this.repo.find === 'function') {
      try {
        const rows = await this.repo.find(
          {
            _id: { $in: [...rawIds] },
            ...(opts.extraFindFilter ?? {}),
          } as unknown as Partial<GlobalEventDoc> & Record<string, unknown>,
          {
            projection,
            limit: rawIds.length,
            lean: true,
            maxTimeMS: rem0,
          },
        );
        return { docs: Array.isArray(rows) ? rows : [], readFailed: false };
      } catch (err) {
        if (opts.isTimeoutErr(err)) {
          opts.onTimeout();
          return { docs: [], readFailed: false };
        }
        if (this.isMongooseCastError(err)) {
          return runSingle();
        }
        opts.onReadError();
        this.logger.warn(`Failed closed resolving ${opts.logLabel}: ${err}`);
        return { docs: [], readFailed: true };
      }
    }
    if (typeof this.repo.findOne === 'function') {
      return runSingle();
    }
    return { docs: [], readFailed: false };
  }

  private isSeqDefinitivelyAbandonedInLedger(ledger: GlobalEventClosureDoc, seq: number): boolean {
    const normSeq = this.readValidPositiveIntSeq(seq);
    if (normSeq === null) return false;
    if (this.isSeqExplicitlyAbandonedInLedger(ledger, normSeq)) return true;
    return (
      !this.isSeqCoarselyAbandonedInLedger(ledger, normSeq) &&
      this.isSeqAbandonedInLedger(ledger, normSeq)
    );
  }

  private isSeqExplicitlyAbandonedInLedger(ledger: GlobalEventClosureDoc, seq: number): boolean {
    const normSeq = this.readValidPositiveIntSeq(seq);
    if (normSeq === null || !Array.isArray(ledger.abandonedSeqs)) return false;
    for (const s of ledger.abandonedSeqs) {
      if (this.readValidPositiveIntSeq(s) === normSeq) {
        return true;
      }
    }
    return false;
  }

  private isSeqCoarselyAbandonedInLedger(ledger: GlobalEventClosureDoc, seq: number): boolean {
    const normSeq = this.readValidPositiveIntSeq(seq);
    if (normSeq === null || this.isSeqExplicitlyAbandonedInLedger(ledger, normSeq)) return false;
    const rawList = Array.isArray(ledger.abandonedSeqs) ? ledger.abandonedSeqs : null;
    const hasValidList = rawList
      ? rawList.some((s) => this.readValidPositiveIntSeq(s) !== null)
      : false;
    const overflowThrough =
      this.readNonNegativeIntCounter(ledger.abandonedSeqsOverflowThroughSeq) ?? 0;
    const committedSeq = this.readNonNegativeIntCounter(ledger.liveCommittedSeq) ?? -1;
    if (rawList && (hasValidList || overflowThrough > 0)) {
      return committedSeq !== normSeq && overflowThrough >= normSeq;
    }
    const lastAbandoned = this.readNonNegativeIntCounter(ledger.lastAbandonedSeq) ?? 0;
    return lastAbandoned > normSeq && committedSeq !== normSeq;
  }

  private isSeqAbandonedInLedger(ledger: GlobalEventClosureDoc, seq: number): boolean {
    const normSeq = this.readValidPositiveIntSeq(seq);
    if (normSeq === null) return false;
    const rawList = Array.isArray(ledger.abandonedSeqs) ? ledger.abandonedSeqs : null;
    const validList: number[] | null = rawList
      ? rawList.reduce<number[]>((acc, s) => {
          const parsed = this.readValidPositiveIntSeq(s);
          if (parsed !== null) acc.push(parsed);
          return acc;
        }, [])
      : null;
    const overflowThrough =
      this.readNonNegativeIntCounter(ledger.abandonedSeqsOverflowThroughSeq) ?? 0;
    const committedSeq = this.readNonNegativeIntCounter(ledger.liveCommittedSeq) ?? -1;
    if (validList && (validList.length > 0 || overflowThrough > 0)) {
      if (validList.includes(normSeq)) return true;
      if (committedSeq === normSeq) return false;
      return overflowThrough >= normSeq;
    }
    const lastAbandoned = this.readNonNegativeIntCounter(ledger.lastAbandonedSeq) ?? 0;
    if (lastAbandoned < normSeq) return false;
    if (committedSeq === normSeq) return false;
    return lastAbandoned >= normSeq;
  }

  private buildAbandonedLedgerPatch(
    existing: GlobalEventClosureDoc,
    seq: number,
  ): { patch: Partial<GlobalEventClosureDoc>; changed: boolean } {
    const prevAbandoned = this.readNonNegativeIntCounter(existing.lastAbandonedSeq) ?? 0;
    const prevCount = this.readNonNegativeIntCounter(existing.abandonedCount) ?? 0;
    const rawList = Array.isArray(existing.abandonedSeqs) ? existing.abandonedSeqs : [];
    const nextList: number[] = [];
    for (const s of rawList) {
      const parsed = this.readValidPositiveIntSeq(s);
      if (parsed !== null) {
        nextList.push(parsed);
      }
    }
    let nextOverflow =
      this.readNonNegativeIntCounter(existing.abandonedSeqsOverflowThroughSeq) ?? 0;
    const committedSeq = this.readNonNegativeIntCounter(existing.liveCommittedSeq) ?? -1;
    let legacyInit = false;
    if (nextList.length === 0 && nextOverflow === 0 && prevAbandoned > 0) {
      if (prevAbandoned !== committedSeq) {
        nextList.push(prevAbandoned);
      }
      nextOverflow = Math.max(0, prevAbandoned - 1);
      legacyInit = true;
    }
    let added = false;
    if (
      !nextList.includes(seq) &&
      (seq > nextOverflow || nextList.length < MAX_TRACKED_ABANDONED_SEQS)
    ) {
      nextList.push(seq);
      nextList.sort((a, b) => a - b);
      added = true;
    }
    while (nextList.length > MAX_TRACKED_ABANDONED_SEQS) {
      const evicted = nextList.shift();
      if (typeof evicted === 'number') {
        nextOverflow = Math.max(nextOverflow, evicted);
      }
    }
    const nextAbandoned = Math.max(prevAbandoned, seq);
    const changed = added || legacyInit || nextAbandoned !== prevAbandoned;
    return {
      changed,
      patch: {
        lastAbandonedSeq: nextAbandoned,
        abandonedSeqs: nextList,
        abandonedSeqsOverflowThroughSeq: nextOverflow,
        abandonedCount: changed ? prevCount + 1 : prevCount,
      },
    };
  }

  private async claimDurableAbandonment(
    eventId: string,
    seq: number,
    options?: { keepUncommittedTipUntilTombstone?: boolean },
  ): Promise<'claimed' | 'already_abandoned' | 'committed'> {
    if (seq <= 0 || !this.closureRepo || typeof this.closureRepo.findOne !== 'function') {
      return 'claimed';
    }
    for (let attempt = 0; attempt < 8; attempt++) {
      const ledger = await this.closureRepo.findOne(
        { eventId } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
        { lean: true },
      );
      if (!ledger) return 'claimed';
      const parsedCompacted = this.readNonNegativeIntCounter(ledger.outboxCompactedThroughSeq);
      const parsedCommitted = this.readNonNegativeIntCounter(ledger.liveCommittedSeq);
      const parsedPublished = this.readNonNegativeIntCounter(ledger.foldPublishedSeq);
      if (this.isSeqDefinitivelyAbandonedInLedger(ledger, seq)) {
        return 'already_abandoned';
      }
      if (
        (parsedCommitted !== null && parsedCommitted === seq) ||
        (!this.isSeqCoarselyAbandonedInLedger(ledger, seq) &&
          parsedPublished !== null &&
          parsedPublished >= seq)
      ) {
        return 'committed';
      }
      if (parsedCompacted !== null && parsedCompacted >= seq) {
        return 'already_abandoned';
      }
      if (parsedPublished !== null && parsedPublished >= seq) {
        return 'committed';
      }
      if (this.findAuthoritativeLegacySnapshot(eventId, ledger, seq) !== null) {
        return 'committed';
      }
      const isCoarseAbandoned = this.isSeqCoarselyAbandonedInLedger(ledger, seq);
      if (this.outboxRepo && typeof this.outboxRepo.findOne === 'function') {
        const existingOutbox = await this.outboxRepo.findOne(
          { outboxKey: `${eventId}#${seq}` } as Partial<GlobalEventFoldOutboxDoc> &
            Record<string, unknown>,
          { lean: true },
        );
        if (isCoarseAbandoned) {
          const rawLiveCommitted = (ledger as unknown as Record<string, unknown>)[
            'liveCommittedSeq'
          ];
          const hasPersistedLiveCommitted =
            rawLiveCommitted !== undefined && rawLiveCommitted !== null;
          if (
            this.isCommittedOutboxRowSubstantivelyValid(existingOutbox, eventId, seq, ledger) &&
            (!hasPersistedLiveCommitted || seq <= (parsedCommitted ?? 0))
          ) {
            return 'committed';
          }
          return 'already_abandoned';
        }
        if (this.isValidCommittedOutboxRow(existingOutbox, eventId, seq)) {
          return 'committed';
        }
      } else if (isCoarseAbandoned) {
        return 'already_abandoned';
      }
      const { patch } = this.buildAbandonedLedgerPatch(ledger, seq);
      const parsedLedgerSeq = this.readValidLiveRevisionSeq(ledger);
      const isUnappliedTip =
        parsedLedgerSeq === seq && (parsedCommitted === null || parsedCommitted < seq);
      const isUnappliedClosingTip = ledger.closed === true && isUnappliedTip;
      const isUnappliedOpenTip = ledger.closed !== true && isUnappliedTip;
      const rollbackPatch: Record<string, unknown> = {};
      let requiresTipCas = false;
      let requiresPriorOpenCas = false;
      const applyWatermarkRollbackFromLive = (liveDoc: GlobalEventDoc): void => {
        const liveIngestedMs =
          this.readDocIngestedAtMs(liveDoc) ??
          this.toComparableMs(liveDoc.createdAt) ??
          this.toComparableMs(liveDoc.timestamp);
        const liveIngestedDate = liveIngestedMs !== null ? new Date(liveIngestedMs) : null;
        const liveCollectorNodeId = readSidecarCollectorNodeId(liveDoc);
        const rawLiveCollectorMs = readSidecarCollectorOrderMs(liveDoc);
        const liveCollectorOrderDate = Number.isFinite(rawLiveCollectorMs)
          ? new Date(rawLiveCollectorMs)
          : null;
        rollbackPatch['ingestedAt'] = liveIngestedDate;
        rollbackPatch['collectorNodeId'] = liveCollectorNodeId;
        rollbackPatch['collectorOrderAt'] = liveCollectorOrderDate;
        rollbackPatch['collectorOrderIngestedAt'] = liveCollectorOrderDate
          ? liveIngestedDate
          : null;
        rollbackPatch['contentFingerprint'] = this.computeSubstantiveFingerprint(liveDoc);
      };
      const applyWatermarkRollbackFromSnapshot = (ev: Record<string, unknown>): void => {
        const evMeta = this.isPlainDocumentObject(ev['metadata'])
          ? (ev['metadata'] as Record<string, unknown>)
          : undefined;
        const evProv = this.isPlainDocumentObject(ev['provenance'])
          ? (ev['provenance'] as Record<string, unknown>)
          : undefined;
        const evIngestedMs =
          this.readDocIngestedAtMs({
            metadata: evMeta,
            provenance: evProv as GlobalEventDoc['provenance'],
          }) ?? this.toComparableMs(ev['timestamp']);
        const evIngestedDate = evIngestedMs !== null ? new Date(evIngestedMs) : null;
        const evCollectorNodeId = readSidecarCollectorNodeId(ev as unknown as GlobalEvent);
        const rawEvCollectorMs = readSidecarCollectorOrderMs(ev as unknown as GlobalEvent);
        const evCollectorOrderDate = Number.isFinite(rawEvCollectorMs)
          ? new Date(rawEvCollectorMs)
          : null;
        rollbackPatch['ingestedAt'] = evIngestedDate;
        rollbackPatch['collectorNodeId'] = evCollectorNodeId;
        rollbackPatch['collectorOrderAt'] = evCollectorOrderDate;
        rollbackPatch['collectorOrderIngestedAt'] = evCollectorOrderDate ? evIngestedDate : null;
        rollbackPatch['contentFingerprint'] = this.computeSnapshotEventFingerprint(ev);
      };
      const clearWatermarkRollbackFields = (): void => {
        rollbackPatch['ingestedAt'] = null;
        rollbackPatch['collectorNodeId'] = null;
        rollbackPatch['collectorOrderAt'] = null;
        rollbackPatch['collectorOrderIngestedAt'] = null;
        rollbackPatch['contentFingerprint'] = null;
      };
      const loadPriorCommittedEvent = async (
        priorSeq: number,
      ): Promise<Record<string, unknown> | null> => {
        let priorEv: Record<string, unknown> | null = null;
        let priorOutboxErr: unknown;
        if (this.outboxRepo && typeof this.outboxRepo.findOne === 'function') {
          try {
            const priorRow = await this.outboxRepo.findOne(
              { outboxKey: `${eventId}#${priorSeq}` } as Partial<GlobalEventFoldOutboxDoc> &
                Record<string, unknown>,
              { lean: true },
            );
            if (
              priorRow &&
              this.isCommittedOutboxRowSubstantivelyValid(priorRow, eventId, priorSeq, ledger) &&
              this.isPlainDocumentObject(priorRow.event)
            ) {
              priorEv = priorRow.event as Record<string, unknown>;
            }
          } catch (outboxErr) {
            priorOutboxErr = outboxErr;
            this.logger.warn(
              `claimDurableAbandonment failed to read prior committed outbox row ${eventId}#${priorSeq}: ${outboxErr}`,
            );
          }
        }
        if (!priorEv) {
          const priorLegacy = this.findAuthoritativeLegacySnapshot(eventId, ledger, priorSeq);
          if (priorLegacy && this.isPlainDocumentObject(priorLegacy.event)) {
            priorEv = priorLegacy.event as Record<string, unknown>;
          }
        }
        if (!priorEv && priorOutboxErr !== undefined) {
          throw priorOutboxErr;
        }
        return priorEv;
      };
      if (isUnappliedClosingTip && typeof this.repo?.findOne === 'function') {
        const live = await this.repo.findOne(
          { eventId } as Partial<GlobalEventDoc> & Record<string, unknown>,
          { lean: true },
        );
        const liveSeq = this.readValidLiveRevisionSeq(live);
        const liveClosed = live
          ? readEventLifecycleState({
              timestamp: live.timestamp,
              ongoing: live.ongoing,
              endTimestamp: live.endTimestamp,
              metadata: live.metadata,
            }).isClosed
          : false;
        if (live !== null && liveSeq === seq) {
          if (liveClosed) {
            const liveFp = this.computeSubstantiveFingerprint(live);
            await this.claimDurableLiveCommit(eventId, seq, {
              closed: liveClosed,
              contentFingerprint: liveFp,
            }).catch(() => undefined);
          }
          return 'committed';
        }
        const liveIsAbandoned =
          live !== null &&
          liveSeq >= 1 &&
          (this.isSeqDefinitivelyAbandonedInLedger(ledger, liveSeq) ||
            (this.isSeqCoarselyAbandonedInLedger(ledger, liveSeq) &&
              !this.isLiveDocAuthorizedByLegacySnapshot(eventId, ledger, liveSeq, live)));
        if (live !== null && liveSeq >= 1 && liveSeq < seq && !liveIsAbandoned && !liveClosed) {
          requiresTipCas = true;
          rollbackPatch['closed'] = false;
          rollbackPatch['endTimestamp'] = null;
          rollbackPatch['closedAt'] = null;
          rollbackPatch['closedIngestedAt'] = null;
          rollbackPatch['closedCollectorOrderAt'] = null;
          rollbackPatch['closedCollectorOrderIngestedAt'] = null;
          applyWatermarkRollbackFromLive(live);
        } else if (
          live !== null &&
          liveSeq >= 1 &&
          liveSeq < seq &&
          !liveIsAbandoned &&
          liveClosed
        ) {
          requiresTipCas = true;
          rollbackPatch['closed'] = true;
          rollbackPatch['committedClosed'] = true;
          rollbackPatch['endTimestamp'] = live.endTimestamp ?? null;
          applyWatermarkRollbackFromLive(live);
          rollbackPatch['closedIngestedAt'] = rollbackPatch['ingestedAt'] ?? null;
          rollbackPatch['closedCollectorOrderAt'] = rollbackPatch['collectorOrderAt'] ?? null;
          rollbackPatch['closedCollectorOrderIngestedAt'] =
            rollbackPatch['collectorOrderIngestedAt'] ?? null;
        } else if (
          (live === null || liveIsAbandoned) &&
          (parsedCommitted === null || parsedCommitted === 0)
        ) {
          requiresTipCas = true;
          rollbackPatch['closed'] = false;
          rollbackPatch['endTimestamp'] = null;
          rollbackPatch['closedAt'] = null;
          rollbackPatch['closedIngestedAt'] = null;
          rollbackPatch['closedCollectorOrderAt'] = null;
          rollbackPatch['closedCollectorOrderIngestedAt'] = null;
          clearWatermarkRollbackFields();
        } else if (
          (live === null || liveIsAbandoned) &&
          parsedCommitted !== null &&
          parsedCommitted >= 1 &&
          parsedCommitted < seq
        ) {
          const priorEv = await loadPriorCommittedEvent(parsedCommitted);
          let priorCommittedWasOpen = false;
          if (ledger.committedClosed === true) {
            priorCommittedWasOpen = false;
          } else if (priorEv) {
            const priorMeta = this.isPlainDocumentObject(priorEv['metadata'])
              ? (priorEv['metadata'] as Record<string, unknown>)
              : undefined;
            const priorIsClosed = readEventLifecycleState({
              timestamp: priorEv['timestamp'],
              ongoing: typeof priorEv['ongoing'] === 'boolean' ? priorEv['ongoing'] : undefined,
              endTimestamp: priorEv['endTimestamp'],
              metadata: priorMeta,
            }).isClosed;
            priorCommittedWasOpen = !priorIsClosed;
            if (priorIsClosed) {
              (patch as Partial<GlobalEventClosureDoc>).committedClosed = true;
            }
          } else {
            priorCommittedWasOpen = ledger.committedClosed === false;
          }
          if (priorCommittedWasOpen) {
            requiresTipCas = true;
            requiresPriorOpenCas = true;
            rollbackPatch['closed'] = false;
            rollbackPatch['endTimestamp'] = null;
            rollbackPatch['closedAt'] = null;
            rollbackPatch['closedIngestedAt'] = null;
            rollbackPatch['closedCollectorOrderAt'] = null;
            rollbackPatch['closedCollectorOrderIngestedAt'] = null;
            rollbackPatch['contentFingerprint'] = null;
          } else if (priorEv) {
            requiresTipCas = true;
            rollbackPatch['closed'] = true;
            rollbackPatch['committedClosed'] = true;
            applyWatermarkRollbackFromSnapshot(priorEv);
            const priorMeta = this.isPlainDocumentObject(priorEv['metadata'])
              ? (priorEv['metadata'] as Record<string, unknown>)
              : undefined;
            const priorEndMs = this.toComparableMs(
              priorEv['endTimestamp'] ?? priorMeta?.['endDate'],
            );
            rollbackPatch['endTimestamp'] =
              priorEndMs !== null ? new Date(priorEndMs) : (ledger.endTimestamp ?? null);
            rollbackPatch['closedIngestedAt'] = rollbackPatch['ingestedAt'] ?? null;
            rollbackPatch['closedCollectorOrderAt'] = rollbackPatch['collectorOrderAt'] ?? null;
            rollbackPatch['closedCollectorOrderIngestedAt'] =
              rollbackPatch['collectorOrderIngestedAt'] ?? null;
          }
        }
      } else if (isUnappliedOpenTip && typeof this.repo?.findOne === 'function') {
        const live = await this.repo.findOne(
          { eventId } as Partial<GlobalEventDoc> & Record<string, unknown>,
          { lean: true },
        );
        const liveSeq = this.readValidLiveRevisionSeq(live);
        const liveIsAbandoned =
          live !== null &&
          liveSeq >= 1 &&
          (this.isSeqDefinitivelyAbandonedInLedger(ledger, liveSeq) ||
            (this.isSeqCoarselyAbandonedInLedger(ledger, liveSeq) &&
              !this.isLiveDocAuthorizedByLegacySnapshot(eventId, ledger, liveSeq, live)));
        if (live !== null && liveSeq >= 1 && liveSeq < seq && !liveIsAbandoned) {
          requiresTipCas = true;
          applyWatermarkRollbackFromLive(live);
        } else if (
          (live === null || liveIsAbandoned || liveSeq === seq) &&
          (parsedCommitted === null || parsedCommitted === 0)
        ) {
          requiresTipCas = true;
          clearWatermarkRollbackFields();
        } else if (
          (live === null || liveIsAbandoned || liveSeq === seq) &&
          parsedCommitted !== null &&
          parsedCommitted >= 1 &&
          parsedCommitted < seq
        ) {
          const liveFb = live
            ? await this.resolveVisibleFallbackDoc(live, ledger).catch(() => null)
            : null;
          if (liveFb && this.readValidLiveRevisionSeq(liveFb) === parsedCommitted) {
            requiresTipCas = true;
            applyWatermarkRollbackFromLive(liveFb);
          } else {
            const priorEv = await loadPriorCommittedEvent(parsedCommitted);
            requiresTipCas = true;
            if (priorEv) {
              applyWatermarkRollbackFromSnapshot(priorEv);
            } else if (liveFb) {
              applyWatermarkRollbackFromLive(liveFb);
            } else {
              clearWatermarkRollbackFields();
            }
          }
        }
      }
      const isTipAbandonment = parsedLedgerSeq === seq;
      const shouldClearTipNow =
        isTipAbandonment && !(options?.keepUncommittedTipUntilTombstone && this.outboxRepo);
      const combinedPatch = (
        requiresTipCas
          ? {
              ...patch,
              ...rollbackPatch,
              ...(shouldClearTipNow ? { hasUncommittedTip: false } : {}),
            }
          : shouldClearTipNow
            ? { ...patch, hasUncommittedTip: false }
            : patch
      ) as Partial<GlobalEventClosureDoc>;
      if (typeof this.closureRepo.updateMany === 'function') {
        const parsedAbandoned = this.readNonNegativeIntCounter(ledger.lastAbandonedSeq);
        const parsedAbandonedCount = this.readNonNegativeIntCounter(ledger.abandonedCount);
        const condFilter: Record<string, unknown> = {
          ...(ledger._id !== undefined ? { _id: ledger._id } : { eventId }),
          ...(requiresTipCas
            ? {
                closed: isUnappliedClosingTip ? true : { $ne: true },
                contentFingerprint: ledger.contentFingerprint ?? null,
                ...(requiresPriorOpenCas
                  ? { committedClosed: ledger.committedClosed === false ? false : { $ne: true } }
                  : {}),
              }
            : {}),
        };
        const malformedExprs: Array<Record<string, unknown>> = [];
        if (requiresTipCas || isTipAbandonment) {
          this.applyCasCounterCondition(
            condFilter,
            malformedExprs,
            'revisionSeq',
            ledger.revisionSeq,
            parsedLedgerSeq >= 1 ? parsedLedgerSeq : null,
            1,
          );
        }
        this.applyCasCounterCondition(
          condFilter,
          malformedExprs,
          'liveCommittedSeq',
          ledger.liveCommittedSeq,
          parsedCommitted,
        );
        this.applyCasCounterCondition(
          condFilter,
          malformedExprs,
          'foldPublishedSeq',
          ledger.foldPublishedSeq,
          parsedPublished,
        );
        this.applyCasCounterCondition(
          condFilter,
          malformedExprs,
          'lastAbandonedSeq',
          ledger.lastAbandonedSeq,
          parsedAbandoned,
        );
        this.applyCasCounterCondition(
          condFilter,
          malformedExprs,
          'outboxCompactedThroughSeq',
          ledger.outboxCompactedThroughSeq,
          parsedCompacted,
        );
        this.applyCasCounterCondition(
          condFilter,
          malformedExprs,
          'abandonedCount',
          ledger.abandonedCount,
          parsedAbandonedCount,
        );
        this.attachCasExprs(condFilter, malformedExprs);
        const modified = await this.closureRepo.updateMany(
          condFilter as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
          combinedPatch,
        );
        if (modified > 0) return 'claimed';
        continue;
      }
      const tombId =
        ledger._id?.toString() ??
        ((ledger as unknown as Record<string, unknown>)['id'] as string | undefined);
      if (tombId && typeof this.closureRepo.updateById === 'function') {
        await this.closureRepo.updateById(tombId, combinedPatch);
      }
      return 'claimed';
    }
    throw new Error(`Exhausted CAS retries claiming abandonment for ${eventId}#${seq}`);
  }

  private computeOngoingUntil(expiresAt: Date, rawIngested: unknown, nowMs: number): Date {
    const expiresAtMs = expiresAt.getTime();
    const rawIngestedMs =
      typeof rawIngested === 'string'
        ? Date.parse(rawIngested)
        : rawIngested instanceof Date
          ? rawIngested.getTime()
          : Number.NaN;
    const clampedIngestedMs = clampIngestedAtMs(rawIngestedMs, nowMs);
    const staleCapMs = Number.isFinite(clampedIngestedMs)
      ? Math.min(expiresAtMs, clampedIngestedMs + ONGOING_EVENT_STALE_WINDOW_MS)
      : expiresAtMs;
    return Number.isFinite(staleCapMs) ? new Date(staleCapMs) : expiresAt;
  }

  private isSupersededByCurrentLedger(
    ledger: GlobalEventClosureDoc | null,
    seq: number,
    check?: { closed?: boolean; contentFingerprint?: string },
  ): boolean {
    if (!ledger) return false;
    const revSeq = this.readValidLiveRevisionSeq(ledger);
    const commSeq = this.readNonNegativeIntCounter(ledger.liveCommittedSeq);
    return (
      (revSeq >= 1 && revSeq > seq) ||
      (commSeq !== null && commSeq > seq) ||
      (check?.closed === false && this.isLedgerClosed(ledger)) ||
      Boolean(
        check?.contentFingerprint &&
          ledger.contentFingerprint &&
          ledger.contentFingerprint !== check.contentFingerprint &&
          revSeq >= seq,
      )
    );
  }

  private buildPlainRollbackUpdate(
    existing: GlobalEventDoc,
    fallbackLocation: GlobalEventDoc['location'],
  ): Record<string, unknown> {
    const unwrap = <T>(val: T): T =>
      val && typeof val === 'object' && '_doc' in (val as Record<string, unknown>)
        ? ((val as unknown as { _doc?: T })._doc ?? val)
        : val;
    const raw = unwrap(existing);
    const rawLoc = unwrap(raw.location ?? fallbackLocation);
    const plainLocation: GlobalEventDoc['location'] = {
      lat: rawLoc.lat,
      lng: rawLoc.lng,
      label: rawLoc.label,
      ...(rawLoc.countryCode !== undefined ? { countryCode: rawLoc.countryCode } : {}),
      ...(rawLoc.region !== undefined ? { region: rawLoc.region } : {}),
    };
    const setDoc: Record<string, unknown> = {
      eventId: raw.eventId,
      source: raw.source,
      category: raw.category,
      severity: raw.severity,
      title: raw.title,
      description: raw.description,
      timestamp: raw.timestamp,
      ongoing: raw.ongoing,
      endTimestamp: raw.endTimestamp ?? null,
      ongoingUntil: raw.ongoingUntil ?? null,
      committedSeq: 0,
      location: plainLocation,
      magnitude: raw.magnitude,
      metadata: raw.metadata,
      expiresAt: raw.expiresAt,
    };
    const unsetDoc: Record<string, 1> = {};
    if (raw.revisionSeq !== undefined) {
      setDoc['revisionSeq'] = raw.revisionSeq;
    } else {
      unsetDoc['revisionSeq'] = 1;
    }
    if (raw.payloadBytes !== undefined) {
      setDoc['payloadBytes'] = raw.payloadBytes;
    } else {
      unsetDoc['payloadBytes'] = 1;
    }
    if (raw.livePayloadBytes !== undefined) {
      setDoc['livePayloadBytes'] = raw.livePayloadBytes;
    } else {
      unsetDoc['livePayloadBytes'] = 1;
    }
    if (raw.fallbackPayloadBytes !== undefined && raw.fallbackPayloadBytes !== null) {
      setDoc['fallbackPayloadBytes'] = raw.fallbackPayloadBytes;
    } else {
      unsetDoc['fallbackPayloadBytes'] = 1;
    }
    if (raw.payloadBytesVersion !== undefined) {
      setDoc['payloadBytesVersion'] = raw.payloadBytesVersion;
    } else {
      unsetDoc['payloadBytesVersion'] = 1;
    }
    if (raw.candidateMeta !== undefined) {
      setDoc['candidateMeta'] = { ...unwrap(raw.candidateMeta) };
    } else {
      unsetDoc['candidateMeta'] = 1;
    }
    if (raw.provenance !== undefined && raw.provenance !== null) {
      setDoc['provenance'] = { ...unwrap(raw.provenance) };
    } else {
      unsetDoc['provenance'] = 1;
    }
    setDoc['lastCommittedSnapshot'] =
      raw.lastCommittedSnapshot !== undefined && raw.lastCommittedSnapshot !== null
        ? { ...unwrap(raw.lastCommittedSnapshot) }
        : null;
    return Object.keys(unsetDoc).length > 0 ? { $set: setDoc, $unset: unsetDoc } : setDoc;
  }

  private resolveWrittenTopIngestedAt(
    writtenDoc: Partial<GlobalEventDoc>,
    existingDoc?: GlobalEventDoc,
  ): Date | string | undefined {
    if (writtenDoc.provenance !== undefined) {
      const rawIngested = writtenDoc.provenance?.ingestedAt;
      return normalizeIsoTimestamp(rawIngested) ?? rawIngested;
    }
    return existingDoc?.provenance?.ingestedAt;
  }

  private areConcurrencyFieldValuesEqual(a: unknown, b: unknown, depth = 0): boolean {
    if ((a === undefined || a === null) && (b === undefined || b === null)) {
      return true;
    }
    if (a === undefined || a === null || b === undefined || b === null) {
      return false;
    }
    if (depth > MAX_CANONICAL_METADATA_DEPTH + 4) {
      return false;
    }
    if (a instanceof Date || b instanceof Date) {
      return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
    }
    if (typeof a === 'string' || typeof b === 'string') {
      return a === b;
    }
    if (typeof a === 'boolean' || typeof b === 'boolean') {
      return a === b;
    }
    const extractNumeric = (
      x: unknown,
    ): { kind: 'big'; v: bigint } | { kind: 'num'; v: number } | null => {
      if (typeof x === 'number') {
        return Number.isFinite(x) ? { kind: 'num', v: Object.is(x, -0) ? 0 : x } : null;
      }
      if (x && typeof x === 'object' && '_bsontype' in (x as Record<string, unknown>)) {
        const rec = x as {
          _bsontype: unknown;
          valueOf?: () => unknown;
          toString?: () => string;
        };
        if (rec._bsontype === 'Int32' || rec._bsontype === 'Double') {
          const n = typeof rec.valueOf === 'function' ? Number(rec.valueOf()) : Number.NaN;
          return Number.isFinite(n) ? { kind: 'num', v: Object.is(n, -0) ? 0 : n } : null;
        }
        if (rec._bsontype === 'Long' && typeof rec.toString === 'function') {
          try {
            return { kind: 'big', v: BigInt(rec.toString()) };
          } catch {
            return null;
          }
        }
      }
      return null;
    };
    const an = extractNumeric(a);
    const bn = extractNumeric(b);
    if (an !== null || bn !== null) {
      if (an === null || bn === null) return false;
      if (an.kind === 'big' && bn.kind === 'big') return an.v === bn.v;
      if (an.kind === 'num' && bn.kind === 'num') return an.v === bn.v;
      const big = an.kind === 'big' ? an.v : bn.v;
      const num = an.kind === 'num' ? an.v : bn.v;
      return Number.isInteger(num) && BigInt(num) === big;
    }
    if (typeof a !== 'object' || typeof b !== 'object') {
      return false;
    }
    const aRec = a as Record<string, unknown>;
    const bRec = b as Record<string, unknown>;
    const aBsonType = typeof aRec['_bsontype'] === 'string' ? aRec['_bsontype'] : null;
    const bBsonType = typeof bRec['_bsontype'] === 'string' ? bRec['_bsontype'] : null;
    if (aBsonType !== null || bBsonType !== null) {
      if (aBsonType !== bBsonType) return false;
      try {
        return Buffer.compare(mongo.BSON.serialize({ v: a }), mongo.BSON.serialize({ v: b })) === 0;
      } catch {
        return false;
      }
    }
    if (Array.isArray(a) || Array.isArray(b)) {
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
      for (let i = 0; i < a.length; i += 1) {
        if (
          !this.areConcurrencyFieldValuesEqual(
            a[i] === undefined ? null : a[i],
            b[i] === undefined ? null : b[i],
            depth + 1,
          )
        ) {
          return false;
        }
      }
      return true;
    }
    const toPlainEntries = (x: object): Array<[string, unknown]> | null => {
      if (x instanceof Map) {
        return Array.from(x.entries()).filter(([, v]) => v !== undefined);
      }
      const proto = Object.getPrototypeOf(x);
      if (proto === Object.prototype || proto === null) {
        return Object.entries(x as Record<string, unknown>).filter(([, v]) => v !== undefined);
      }
      return null;
    };
    const ea = toPlainEntries(a);
    const eb = toPlainEntries(b);
    if (!ea || !eb || ea.length !== eb.length) {
      return false;
    }
    const mapB = new Map<string, unknown>(eb);
    for (const [k, va] of ea) {
      if (!mapB.has(k)) return false;
      if (!this.areConcurrencyFieldValuesEqual(va, mapB.get(k), depth + 1)) {
        return false;
      }
    }
    return true;
  }

  private buildConcurrencyFieldExprs(): {
    topProvIngestedExpr: Record<string, unknown>;
    metaProvIngestedExpr: Record<string, unknown>;
    metaCollectorExpr: Record<string, unknown>;
  } {
    return {
      topProvIngestedExpr: {
        $cond: [
          { $eq: [{ $type: '$provenance' }, 'object'] },
          { $getField: { field: { $literal: 'ingestedAt' }, input: '$provenance' } },
          null,
        ],
      },
      metaProvIngestedExpr: {
        $cond: [
          { $eq: [{ $type: '$metadata' }, 'object'] },
          {
            $let: {
              vars: {
                mp: { $getField: { field: { $literal: 'provenance' }, input: '$metadata' } },
              },
              in: {
                $cond: [
                  { $eq: [{ $type: '$$mp' }, 'object'] },
                  { $getField: { field: { $literal: 'ingestedAt' }, input: '$$mp' } },
                  null,
                ],
              },
            },
          },
          null,
        ],
      },
      metaCollectorExpr: {
        $cond: [
          { $eq: [{ $type: '$metadata' }, 'object'] },
          { $getField: { field: { $literal: 'collectorIngestedAt' }, input: '$metadata' } },
          null,
        ],
      },
    };
  }

  private appendConcurrencyFieldCasExpr(
    casExprs: Array<Record<string, unknown>>,
    fieldExpr: Record<string, unknown>,
    expectedVal: unknown,
    varName: string,
  ): boolean {
    const ref = `$$${varName}`;
    if (expectedVal === undefined || expectedVal === null) {
      casExprs.push({ $in: [{ $type: fieldExpr }, ['missing', 'null']] });
      return true;
    }
    if (typeof expectedVal === 'string') {
      casExprs.push({
        $let: {
          vars: { [varName]: fieldExpr },
          in: {
            $and: [{ $eq: [{ $type: ref }, 'string'] }, { $eq: [ref, { $literal: expectedVal }] }],
          },
        },
      });
      return true;
    }
    if (expectedVal instanceof Date && Number.isFinite(expectedVal.getTime())) {
      casExprs.push({
        $let: {
          vars: { [varName]: fieldExpr },
          in: {
            $and: [{ $eq: [{ $type: ref }, 'date'] }, { $eq: [ref, { $literal: expectedVal }] }],
          },
        },
      });
      return true;
    }
    if (typeof expectedVal === 'boolean') {
      casExprs.push({
        $let: {
          vars: { [varName]: fieldExpr },
          in: {
            $and: [{ $eq: [{ $type: ref }, 'bool'] }, { $eq: [ref, { $literal: expectedVal }] }],
          },
        },
      });
      return true;
    }
    if (typeof expectedVal === 'number' && Number.isFinite(expectedVal)) {
      casExprs.push({
        $let: {
          vars: { [varName]: fieldExpr },
          in: {
            $and: [
              { $in: [{ $type: ref }, ['int', 'long', 'double']] },
              { $eq: [ref, { $literal: expectedVal }] },
            ],
          },
        },
      });
      return true;
    }
    if (typeof expectedVal === 'object') {
      const strict = this.buildStrictBsonEqualsExpr(ref, expectedVal);
      if (strict !== null) {
        casExprs.push({
          $let: {
            vars: { [varName]: fieldExpr },
            in: strict.expr,
          },
        });
        return true;
      }
      if (typeof (expectedVal as Record<string, unknown>)['_bsontype'] === 'string') {
        casExprs.push({
          $let: {
            vars: { [varName]: fieldExpr },
            in: {
              $and: [
                { $eq: [{ $type: ref }, { $type: { $literal: expectedVal } }] },
                { $eq: [ref, { $literal: expectedVal }] },
              ],
            },
          },
        });
        return true;
      }
      return false;
    }
    return false;
  }

  private appendConcurrencyFieldCasExprsWithBudget(
    filter: Record<string, unknown>,
    casExprs: Array<Record<string, unknown>>,
    fields: { topIngested: unknown; metaIngested: unknown; collectorIngested: unknown },
    updatePayloadBytes: number | null = 0,
  ): boolean {
    if (
      updatePayloadBytes === null ||
      typeof updatePayloadBytes !== 'number' ||
      !Number.isFinite(updatePayloadBytes) ||
      updatePayloadBytes < 0 ||
      updatePayloadBytes > MAX_CONCURRENCY_FILTER_COMMAND_BUDGET_BYTES
    ) {
      // Fail closed when update payload size cannot be strictly measured within the command budget.
      casExprs.length = 0;
      casExprs.push({ $eq: [1, 0] });
      return false;
    }
    const { topProvIngestedExpr, metaProvIngestedExpr, metaCollectorExpr } =
      this.buildConcurrencyFieldExprs();
    const ok1 = this.appendConcurrencyFieldCasExpr(
      casExprs,
      topProvIngestedExpr,
      fields.topIngested,
      'tpi',
    );
    const ok2 = this.appendConcurrencyFieldCasExpr(
      casExprs,
      metaProvIngestedExpr,
      fields.metaIngested,
      'mpi',
    );
    const ok3 = this.appendConcurrencyFieldCasExpr(
      casExprs,
      metaCollectorExpr,
      fields.collectorIngested,
      'mci',
    );
    if (!ok1 || !ok2 || !ok3) {
      // Fail closed when exact concurrency token equality cannot be expressed.
      casExprs.length = 0;
      casExprs.push({ $eq: [1, 0] });
      return false;
    }
    const candidateFilter: Record<string, unknown> = {
      ...filter,
      ...(casExprs.length === 1
        ? { $expr: casExprs[0] }
        : casExprs.length > 1
          ? { $expr: { $and: casExprs } }
          : {}),
    };
    const actualFilterBytes = this.measureStrictSerializedBsonBytes(candidateFilter);
    if (
      actualFilterBytes === null ||
      actualFilterBytes + updatePayloadBytes > MAX_CONCURRENCY_FILTER_COMMAND_BUDGET_BYTES
    ) {
      // Fail closed when exact concurrency token equality cannot fit within the command budget.
      casExprs.length = 0;
      casExprs.push({ $eq: [1, 0] });
      return false;
    }
    return true;
  }

  private buildWrittenConcurrencyFilter(
    baseIdFilter: Record<string, unknown>,
    writtenDoc: Partial<GlobalEventDoc>,
    existingDoc: GlobalEventDoc | undefined,
    writtenSeq: number,
    updatePayloadBytes: number | null = 0,
  ): Record<string, unknown> {
    const writtenTopIngested = this.resolveWrittenTopIngestedAt(writtenDoc, existingDoc);
    const writtenMetaIngested = readMetadataProvenanceIngestedAt(writtenDoc.metadata);
    const writtenCollectorIngested = (writtenDoc.metadata ?? {})['collectorIngestedAt'];
    const filter: Record<string, unknown> = {
      ...baseIdFilter,
      ongoing: writtenDoc.ongoing === true ? true : { $ne: true },
      endTimestamp: writtenDoc.endTimestamp instanceof Date ? writtenDoc.endTimestamp : null,
      ongoingUntil: writtenDoc.ongoingUntil instanceof Date ? writtenDoc.ongoingUntil : null,
    };
    const casExprs: Array<Record<string, unknown>> = [];
    this.applyCasCounterCondition(filter, casExprs, 'revisionSeq', writtenSeq, writtenSeq, 1);
    this.appendConcurrencyFieldCasExprsWithBudget(
      filter,
      casExprs,
      {
        topIngested: writtenTopIngested,
        metaIngested: writtenMetaIngested,
        collectorIngested: writtenCollectorIngested,
      },
      updatePayloadBytes,
    );
    this.attachCasExprs(filter, casExprs);
    return filter;
  }

  private matchesWrittenConcurrencyToken(
    liveNow: GlobalEventDoc,
    writtenDoc: Partial<GlobalEventDoc>,
    existingDoc: GlobalEventDoc | undefined,
    writtenSeq: number,
  ): boolean {
    const writtenTopIngested = this.resolveWrittenTopIngestedAt(writtenDoc, existingDoc);
    const writtenMetaIngested = readMetadataProvenanceIngestedAt(writtenDoc.metadata);
    const writtenCollectorIngested = (writtenDoc.metadata ?? {})['collectorIngestedAt'];
    return (
      Boolean(liveNow.ongoing) === Boolean(writtenDoc.ongoing) &&
      this.readValidLiveRevisionSeq(liveNow) === writtenSeq &&
      this.toComparableMs(liveNow.endTimestamp) === this.toComparableMs(writtenDoc.endTimestamp) &&
      this.toComparableMs(liveNow.ongoingUntil) === this.toComparableMs(writtenDoc.ongoingUntil) &&
      this.areConcurrencyFieldValuesEqual(liveNow.provenance?.ingestedAt, writtenTopIngested) &&
      this.areConcurrencyFieldValuesEqual(
        readMetadataProvenanceIngestedAt(liveNow.metadata),
        writtenMetaIngested,
      ) &&
      this.areConcurrencyFieldValuesEqual(
        (liveNow.metadata ?? {})['collectorIngestedAt'],
        writtenCollectorIngested,
      )
    );
  }

  private async isAllocationStillLive(
    eventId: string,
    seq: number,
    check?: { closed?: boolean; contentFingerprint?: string },
  ): Promise<'live' | 'abandoned' | 'superseded'> {
    if (!this.closureRepo || typeof this.closureRepo.findOne !== 'function') {
      return 'live';
    }
    const ledger = await this.closureRepo.findOne(
      { eventId } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
      { lean: true },
    );
    if (!ledger) {
      return 'live';
    }
    if (this.isSupersededByCurrentLedger(ledger, seq, check)) {
      return 'superseded';
    }
    const compacted = this.readNonNegativeIntCounter(ledger.outboxCompactedThroughSeq);
    const published = this.readNonNegativeIntCounter(ledger.foldPublishedSeq);
    if (this.isSeqAbandonedInLedger(ledger, seq) || (compacted !== null && compacted >= seq)) {
      return 'abandoned';
    }
    if (published !== null && published >= seq) {
      return 'live';
    }
    if (this.outboxRepo && typeof this.outboxRepo.findOne === 'function') {
      const row = await this.outboxRepo.findOne(
        { outboxKey: `${eventId}#${seq}` } as Partial<GlobalEventFoldOutboxDoc> &
          Record<string, unknown>,
        { lean: true },
      );
      if (!row || row.status === 'abandoned') {
        return 'abandoned';
      }
    }
    return 'live';
  }

  private valueContainsDate(value: unknown): boolean {
    const seen = new WeakSet<object>();
    const walk = (node: unknown): boolean => {
      if (node === null || typeof node !== 'object') return false;
      if (node instanceof Date) return true;
      if (seen.has(node)) return false;
      seen.add(node);
      try {
        if (Array.isArray(node)) {
          for (let i = 0; i < node.length; i += 1) {
            if (walk(node[i])) return true;
          }
          return false;
        }
        const rec = node as Record<string, unknown>;
        for (const k in rec) {
          if (!Object.prototype.hasOwnProperty.call(rec, k)) continue;
          if (walk(rec[k])) return true;
        }
        return false;
      } finally {
        seen.delete(node);
      }
    };
    return walk(value);
  }

  private computeEventSizeMetrics(
    canonicalEvent: GlobalEvent,
    doc: Partial<GlobalEventDoc>,
    candIngestedMs: number | null,
    cachedMeta?: {
      metadataRef: Record<string, unknown>;
      bsonBytes: number;
      snapshotBsonBytes: number;
      jsonBytes: number;
      bsonValidated: boolean;
    },
  ): {
    persistedPayloadBytes: number;
    maxMeasuredBytes: number;
    metaSizes: {
      metadataRef: Record<string, unknown>;
      bsonBytes: number;
      snapshotBsonBytes: number;
      jsonBytes: number;
      bsonValidated: boolean;
    };
  } {
    const metaObj = (doc.metadata ?? canonicalEvent.metadata ?? {}) as Record<string, unknown>;
    const reuseMeta = cachedMeta !== undefined && cachedMeta.metadataRef === metaObj;
    let metaBsonBytes = reuseMeta ? cachedMeta.bsonBytes : this.measureBsonBytes(metaObj);
    let snapshotMetaBsonBytes = reuseMeta ? cachedMeta.snapshotBsonBytes : metaBsonBytes;
    let metaJsonBytes = reuseMeta ? cachedMeta.jsonBytes : metaBsonBytes;
    let bsonValidated = reuseMeta ? cachedMeta.bsonValidated : false;
    if (metaBsonBytes > MAX_PERSISTED_EVENT_BSON_BYTES) {
      return {
        persistedPayloadBytes: metaBsonBytes,
        maxMeasuredBytes: metaBsonBytes,
        metaSizes: {
          metadataRef: metaObj,
          bsonBytes: metaBsonBytes,
          snapshotBsonBytes: metaBsonBytes,
          jsonBytes: metaJsonBytes,
          bsonValidated,
        },
      };
    }
    if (!reuseMeta) {
      const serializedMetaBytes = this.measureStrictSerializedBsonBytes(metaObj);
      if (serializedMetaBytes !== null) {
        metaBsonBytes = serializedMetaBytes;
        snapshotMetaBsonBytes = serializedMetaBytes;
        bsonValidated = true;
      }
      if (metaBsonBytes > MAX_PERSISTED_EVENT_BSON_BYTES) {
        return {
          persistedPayloadBytes: metaBsonBytes,
          maxMeasuredBytes: metaBsonBytes,
          metaSizes: {
            metadataRef: metaObj,
            bsonBytes: metaBsonBytes,
            snapshotBsonBytes: metaBsonBytes,
            jsonBytes: metaJsonBytes,
            bsonValidated,
          },
        };
      }
      try {
        const metaJsonStr = JSON.stringify(metaObj);
        metaJsonBytes =
          metaJsonStr !== undefined ? Buffer.byteLength(metaJsonStr, 'utf8') : metaBsonBytes;
        snapshotMetaBsonBytes =
          metaJsonStr !== undefined && this.valueContainsDate(metaObj)
            ? (this.measureStrictSerializedBsonBytes(
                JSON.parse(metaJsonStr) as Record<string, unknown>,
              ) ?? metaBsonBytes)
            : metaBsonBytes;
      } catch {
        metaJsonBytes = metaBsonBytes;
        snapshotMetaBsonBytes = metaBsonBytes;
      }
    }
    if (snapshotMetaBsonBytes > MAX_PERSISTED_EVENT_BSON_BYTES) {
      return {
        persistedPayloadBytes: Math.max(metaBsonBytes, snapshotMetaBsonBytes, metaJsonBytes),
        maxMeasuredBytes: Math.max(metaBsonBytes, snapshotMetaBsonBytes),
        metaSizes: {
          metadataRef: metaObj,
          bsonBytes: metaBsonBytes,
          snapshotBsonBytes: snapshotMetaBsonBytes,
          jsonBytes: metaJsonBytes,
          bsonValidated,
        },
      };
    }
    const metaDeltaBson = metaBsonBytes - 5;
    const snapshotMetaDeltaBson = snapshotMetaBsonBytes - 5;
    const headerDoc = { ...doc, metadata: {} };
    const headerCanonicalEvent: GlobalEvent = { ...canonicalEvent, metadata: {} };
    const liveHeaderBsonBytes = this.measureBsonBytes({
      ...headerDoc,
      revisionSeq: 1,
      committedSeq: 1,
      livePayloadBytes: 0,
      payloadBytes: 0,
      payloadBytesVersion: PAYLOAD_BYTES_VERSION,
    } as Record<string, unknown>);
    const liveBsonBytes = liveHeaderBsonBytes + metaDeltaBson;
    const previewHeaderLiveDoc: GlobalEventDoc = {
      ...(headerDoc as GlobalEventDoc),
      _id: '',
      eventId: canonicalEvent.id,
      source: doc.source ?? canonicalEvent.source,
      category: doc.category ?? canonicalEvent.category,
      severity: doc.severity ?? canonicalEvent.severity,
      title: doc.title ?? canonicalEvent.title,
      description: doc.description ?? canonicalEvent.description ?? '',
      timestamp: doc.timestamp ?? new Date(canonicalEvent.timestamp),
      location: doc.location ?? canonicalEvent.location,
      magnitude: doc.magnitude ?? canonicalEvent.magnitude ?? 0,
      metadata: {},
      expiresAt: doc.expiresAt ?? new Date(canonicalEvent.expiresAt),
      createdAt: new Date(),
      revisionSeq: 1,
      payloadBytes: 0,
      payloadBytesVersion: PAYLOAD_BYTES_VERSION,
    };
    let liveJsonBytes = liveBsonBytes;
    try {
      const headerJsonBytes = Buffer.byteLength(
        JSON.stringify(this.toGlobalEvent(previewHeaderLiveDoc, Date.now(), true)),
        'utf8',
      );
      liveJsonBytes = headerJsonBytes + metaJsonBytes;
    } catch {
      liveJsonBytes = liveBsonBytes;
    }
    const persistedPayloadBytes = Math.max(liveBsonBytes, liveJsonBytes);
    const previewHeaderSnap = this.buildRevisionSnapshot(
      headerCanonicalEvent,
      headerDoc,
      999999,
      '0'.repeat(64),
      candIngestedMs,
    );
    const outboxHeaderBsonBytes = this.measureBsonBytes({
      outboxKey: `${canonicalEvent.id}#999999`,
      eventId: canonicalEvent.id,
      seq: 999999,
      fingerprint: '0'.repeat(64),
      emitTs: previewHeaderSnap.emitTs,
      event: previewHeaderSnap.event,
      payloadBytes: 0,
      status: 'staging',
      attemptCount: 0,
      nextAttemptAt: new Date(),
    });
    const outboxBsonBytes = outboxHeaderBsonBytes + snapshotMetaDeltaBson;
    // Conservative Fold journal BSON preflight mirroring globalEventToFold (which duplicates
    // title into x.veritas.headline and description into x.veritas.summary) + journal wrapper.
    const foldId = `urn:veritas:event-rev:${encodeURIComponent(toWellFormedUnicode(canonicalEvent.id))}:rev:999999:${'0'.repeat(12)}`;
    const foldObservedProv = {
      basis: 'observed',
      method: { kind: 'sensor', id: canonicalEvent.source },
    };
    const foldDerivedProv = {
      basis: 'derived',
      method: { kind: 'system', id: 'veritas.global-event-aggregation' },
    };
    const foldHeaderBsonBytes = this.measureBsonBytes({
      workspace: 'veritas',
      eventId: foldId,
      kind: 'x.veritas.global-event',
      atT: previewHeaderSnap.emitTs,
      worldDate: '2026-01-01',
      authorId: `urn:veritas:connector:${canonicalEvent.source}`,
      event: {
        specVersion: '0.7',
        id: foldId,
        kind: 'x.veritas.global-event',
        title: canonicalEvent.title,
        description: canonicalEvent.description,
        at: { t: previewHeaderSnap.emitTs, worldDate: '2026-01-01' },
        location: canonicalEvent.location?.label ?? '',
        author: { kind: 'ingest', id: `urn:veritas:connector:${canonicalEvent.source}` },
        magnitude: { value: canonicalEvent.magnitude ?? 0, basis: 'estimated' },
        changes: [
          {
            verb: 'create',
            subject: foldId,
            nodeKind: 'x.veritas.global-event',
            provenance: foldObservedProv,
          },
          {
            verb: 'set',
            subject: foldId,
            component: 'x.veritas.headline',
            value: canonicalEvent.title,
            provenance: foldObservedProv,
          },
          {
            verb: 'set',
            subject: foldId,
            component: 'x.veritas.category',
            value: canonicalEvent.category,
            provenance: foldDerivedProv,
          },
          {
            verb: 'set',
            subject: foldId,
            component: 'x.veritas.severity',
            value: canonicalEvent.severity,
            provenance: foldDerivedProv,
          },
          {
            verb: 'set',
            subject: foldId,
            component: 'x.veritas.summary',
            value: canonicalEvent.description,
            provenance: foldObservedProv,
          },
          {
            verb: 'set',
            subject: foldId,
            component: 'core.position',
            value: canonicalEvent.location ?? {},
            provenance: {
              basis: 'derived',
              method: { kind: 'classifier', id: 'veritas.geocodeFromText' },
            },
          },
          {
            verb: 'set',
            subject: foldId,
            component: 'x.veritas.ongoing',
            value: false,
            provenance: foldObservedProv,
          },
          {
            verb: 'set',
            subject: foldId,
            component: 'x.veritas.end-date',
            value: '2026-01-01T00:00:00.000Z',
            provenance: foldObservedProv,
          },
        ],
        tags: [canonicalEvent.category, canonicalEvent.severity, canonicalEvent.source],
        extra: { metadata: {} },
      },
      createdAt: new Date(),
    });
    const foldBsonBytes = foldHeaderBsonBytes + snapshotMetaDeltaBson;
    const maxMeasuredBytes = Math.max(liveBsonBytes, outboxBsonBytes, foldBsonBytes);
    if (maxMeasuredBytes <= MAX_PERSISTED_EVENT_BSON_BYTES) {
      try {
        if (!bsonValidated) {
          mongo.BSON.serialize(metaObj);
          bsonValidated = true;
        }
        mongo.BSON.serialize(previewHeaderLiveDoc);
        mongo.BSON.serialize(previewHeaderSnap);
      } catch (err) {
        throw new InvalidEventPayloadError(
          canonicalEvent.id,
          `Event payload is not valid BSON: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return {
      persistedPayloadBytes,
      maxMeasuredBytes,
      metaSizes: {
        metadataRef: metaObj,
        bsonBytes: metaBsonBytes,
        snapshotBsonBytes: snapshotMetaBsonBytes,
        jsonBytes: metaJsonBytes,
        bsonValidated,
      },
    };
  }

  private isLiveSeqCommittedByCounters(ledger: GlobalEventClosureDoc, liveSeq: number): boolean {
    if (this.readValidPositiveIntSeq(liveSeq) === null) return false;
    const liveCommitted = this.readNonNegativeIntCounter(ledger.liveCommittedSeq);
    if (liveCommitted !== null && liveCommitted >= liveSeq) {
      return true;
    }
    const foldPublished = this.readNonNegativeIntCounter(ledger.foldPublishedSeq);
    const compactedThrough = this.readNonNegativeIntCounter(ledger.outboxCompactedThroughSeq);
    return (
      foldPublished !== null &&
      compactedThrough !== null &&
      foldPublished >= liveSeq &&
      compactedThrough < liveSeq
    );
  }

  private isLiveSeqCommittedFromLedger(ledger: GlobalEventClosureDoc, liveSeq: number): boolean {
    if (this.readValidPositiveIntSeq(liveSeq) === null) return false;
    if (this.isLiveSeqCommittedByCounters(ledger, liveSeq)) {
      return true;
    }
    return this.findAuthoritativeLegacySnapshot(ledger.eventId, ledger, liveSeq) !== null;
  }

  private async isLiveSeqDurablyCommitted(
    eventId: string,
    ledger: GlobalEventClosureDoc,
    liveSeq: number,
    deadlineMs?: number,
  ): Promise<boolean> {
    if (this.readValidPositiveIntSeq(liveSeq) === null) return false;
    if (this.isLiveSeqCommittedFromLedger(ledger, liveSeq)) {
      return true;
    }
    if (this.outboxRepo && typeof this.outboxRepo.findOne === 'function') {
      if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
        return false;
      }
      const rem = deadlineMs !== undefined ? Math.max(1, deadlineMs - Date.now()) : undefined;
      const row = await this.outboxRepo.findOne(
        { outboxKey: `${eventId}#${liveSeq}` } as Partial<GlobalEventFoldOutboxDoc> &
          Record<string, unknown>,
        { lean: true, ...(rem !== undefined ? { maxTimeMS: rem } : {}) },
      );
      if (this.isCommittedOutboxRowSubstantivelyValid(row, eventId, liveSeq, ledger)) {
        return true;
      }
      if (row) {
        return false;
      }
    }
    const rawLiveCommitted = (ledger as unknown as Record<string, unknown>)['liveCommittedSeq'];
    if (rawLiveCommitted !== undefined && rawLiveCommitted !== null) {
      return false;
    }
    return !this.outboxRepo || typeof this.outboxRepo.findOne !== 'function';
  }

  private isLiveDocAuthorizedByLegacySnapshot(
    eventId: string,
    ledger: GlobalEventClosureDoc,
    seq: number,
    fullDoc?: GlobalEventDoc | null,
  ): boolean {
    const authLegacy = this.findAuthoritativeLegacySnapshot(eventId, ledger, seq);
    if (!authLegacy) return false;
    if (fullDoc) {
      return this.computeSubstantiveFingerprint(fullDoc) === authLegacy.fingerprint;
    }
    return true;
  }

  private async loadBoundedFallbackSnapshotDoc(
    eventId: string,
    maxBytes = MAX_PERSISTED_EVENT_BSON_BYTES,
    options?: {
      deadlineMs?: number;
      useAggregateProjection?: boolean;
      onTimeout?: () => void;
    },
  ): Promise<
    | { status: 'ok'; doc: GlobalEventDoc }
    | { status: 'oversized'; doc: GlobalEventDoc }
    | { status: 'cleared_or_missing'; doc: GlobalEventDoc | null }
  > {
    if (!this.repo) return { status: 'cleared_or_missing', doc: null };
    if (options?.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
      options.onTimeout?.();
      return { status: 'cleared_or_missing', doc: null };
    }
    const rem =
      options?.deadlineMs !== undefined ? Math.max(1, options.deadlineMs - Date.now()) : undefined;
    const isTimeoutErr = (err: unknown): boolean =>
      (err as { code?: unknown } | null)?.code === 50 ||
      /MaxTimeMSExpired|exceeded time limit/i.test(String(err));
    const checkSize = (
      doc: GlobalEventDoc | null,
      isAgg = false,
    ):
      | { status: 'ok'; doc: GlobalEventDoc }
      | { status: 'oversized'; doc: GlobalEventDoc }
      | { status: 'cleared_or_missing'; doc: GlobalEventDoc | null } => {
      if (!doc) return { status: 'cleared_or_missing', doc: null };
      const rawSnap = doc.lastCommittedSnapshot;
      if (rawSnap == null) {
        if (isAgg && doc.hasLastCommittedSnapshot === true) {
          return { status: 'oversized', doc };
        }
        return { status: 'cleared_or_missing', doc };
      }
      if (typeof rawSnap !== 'object') {
        return { status: 'cleared_or_missing', doc };
      }
      const snapBytes = this.measureBsonBytes(rawSnap as Record<string, unknown>);
      return snapBytes <= maxBytes ? { status: 'ok', doc } : { status: 'oversized', doc };
    };
    try {
      if (options?.useAggregateProjection && typeof this.repo.aggregate === 'function') {
        const rows = await this.repo.aggregate<GlobalEventDoc>(
          [
            { $match: { eventId } },
            { $limit: 1 },
            {
              $project: {
                _id: 1,
                eventId: 1,
                revisionSeq: 1,
                fallbackPayloadBytes: VERSIONED_FALLBACK_PAYLOAD_BYTES_EXPR,
                hasLastCommittedSnapshot: HAS_PLAIN_LAST_COMMITTED_SNAPSHOT_EXPR,
                lastCommittedSnapshot: {
                  $cond: [
                    {
                      $and: [
                        HAS_PLAIN_LAST_COMMITTED_SNAPSHOT_EXPR,
                        { $lte: [VERSIONED_FALLBACK_PAYLOAD_BYTES_EXPR, maxBytes] },
                      ],
                    },
                    '$lastCommittedSnapshot',
                    '$$REMOVE',
                  ],
                },
              },
            },
          ],
          rem !== undefined ? { maxTimeMS: rem } : undefined,
        );
        return checkSize(rows[0] ?? null, true);
      }
      const projection: Record<string, 1> = {
        _id: 1,
        eventId: 1,
        revisionSeq: 1,
        fallbackPayloadBytes: 1,
        lastCommittedSnapshot: 1,
      };
      if (typeof this.repo.findOne === 'function') {
        const doc = await this.repo.findOne(
          { eventId } as Partial<GlobalEventDoc> & Record<string, unknown>,
          { projection, lean: true, ...(rem !== undefined ? { maxTimeMS: rem } : {}) },
        );
        return checkSize(doc);
      }
      if (typeof this.repo.find === 'function') {
        const rows = await this.repo.find(
          { eventId } as Partial<GlobalEventDoc> & Record<string, unknown>,
          { projection, limit: 1, lean: true, ...(rem !== undefined ? { maxTimeMS: rem } : {}) },
        );
        return checkSize(rows[0] ?? null);
      }
      return { status: 'cleared_or_missing', doc: null };
    } catch (err) {
      if (isTimeoutErr(err)) {
        options?.onTimeout?.();
        throw err;
      }
      throw err;
    }
  }

  private matchesProjectedFallbackSnapshot(
    projected: GlobalEventDoc,
    loadedSnap: GlobalEventDoc,
  ): boolean {
    const locEq = (a: GlobalEventDoc['location'], b: GlobalEventDoc['location']): boolean => {
      if (!a || !b) return false;
      return (
        a.lat === b.lat &&
        a.lng === b.lng &&
        a.label === b.label &&
        (a.countryCode ?? undefined) === (b.countryCode ?? undefined) &&
        (a.region ?? undefined) === (b.region ?? undefined)
      );
    };
    const tsMs = (v: unknown): number | null => this.toComparableMs(v);
    const provEq = (
      a: GlobalEventDoc['provenance'] | undefined,
      b: GlobalEventDoc['provenance'] | undefined,
    ): boolean => {
      if (a === undefined && b === undefined) return true;
      if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
      const obsA = tsMs(a.observedAt) ?? a.observedAt ?? null;
      const obsB = tsMs(b.observedAt) ?? b.observedAt ?? null;
      const ingA = tsMs(a.ingestedAt) ?? a.ingestedAt ?? null;
      const ingB = tsMs(b.ingestedAt) ?? b.ingestedAt ?? null;
      return (
        a.sourceTier === b.sourceTier &&
        a.observationType === b.observationType &&
        obsA === obsB &&
        ingA === ingB &&
        Boolean(a.degradedMode) === Boolean(b.degradedMode) &&
        (a.privacyScope ?? undefined) === (b.privacyScope ?? undefined)
      );
    };
    const candMetaEq = (a: unknown, b: unknown): boolean => {
      if (a === undefined && b === undefined) return true;
      if (!this.isPlainDocumentObject(a) || !this.isPlainDocumentObject(b)) return false;
      const dateKeys = new Set([
        'collectorIngestedAt',
        'metaProvenanceIngestedAt',
        'metaProvenanceObservedAt',
      ]);
      const normCandMetaVal = (v: unknown, key?: string): unknown => {
        if (key && dateKeys.has(key)) {
          if (v === undefined || v === null) return null;
          return tsMs(v) ?? v;
        }
        if (v === undefined || v === null) return null;
        if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.getTime() : null;
        if (typeof v === 'number') return Object.is(v, -0) ? 0 : v;
        if (Array.isArray(v)) return v.map((item) => normCandMetaVal(item));
        if (this.isPlainDocumentObject(v)) {
          const out: Record<string, unknown> = {};
          for (const k of Object.keys(v).sort()) {
            const normChild = normCandMetaVal(v[k], k);
            if (normChild !== null && normChild !== undefined) {
              out[k] = normChild;
            }
          }
          return out;
        }
        return v;
      };
      const knownKeys: ReadonlyArray<keyof CandidateMetaDoc> = [
        'hasExactCoordinates',
        'mag',
        'earthquakeLike',
        'sourceEventId',
        'asn',
        'iodaDatasource',
        'feedOwnership',
        'feedAudience',
        'collectorNodeId',
        'collectorIngestedAt',
        'metaProvenanceIngestedAt',
        'metaProvenanceObservedAt',
      ];
      for (const k of knownKeys) {
        if (JSON.stringify(normCandMetaVal(a[k], k)) !== JSON.stringify(normCandMetaVal(b[k], k))) {
          return false;
        }
      }
      try {
        return JSON.stringify(normCandMetaVal(a)) === JSON.stringify(normCandMetaVal(b));
      } catch {
        return false;
      }
    };
    return (
      projected.source === loadedSnap.source &&
      projected.category === loadedSnap.category &&
      projected.severity === loadedSnap.severity &&
      projected.title === loadedSnap.title &&
      tsMs(projected.timestamp) === tsMs(loadedSnap.timestamp) &&
      Boolean(projected.ongoing) === Boolean(loadedSnap.ongoing) &&
      tsMs(projected.endTimestamp) === tsMs(loadedSnap.endTimestamp) &&
      tsMs(projected.ongoingUntil) === tsMs(loadedSnap.ongoingUntil) &&
      tsMs(projected.expiresAt) === tsMs(loadedSnap.expiresAt) &&
      (projected.magnitude ?? 0) === (loadedSnap.magnitude ?? 0) &&
      locEq(projected.location, loadedSnap.location) &&
      provEq(projected.provenance, loadedSnap.provenance) &&
      candMetaEq(projected.candidateMeta, loadedSnap.candidateMeta)
    );
  }

  private async isRevisionVisibleAgainstLedger(
    eventId: string,
    ledger: GlobalEventClosureDoc,
    seq: number,
    options?: {
      fullDoc?: GlobalEventDoc | null;
      verifyFingerprintOnCoarse?: boolean;
      verifyFallbackFingerprintOnCoarse?: boolean;
      projectedFallbackDoc?: GlobalEventDoc | null;
      maxFallbackBytes?: number;
      useAggregateProjection?: boolean;
      deadlineMs?: number;
      onCoarseFallbackStaleOrCleared?: () => void;
    },
  ): Promise<boolean> {
    const normSeq = this.readValidPositiveIntSeq(seq);
    if (normSeq === null || this.isSeqDefinitivelyAbandonedInLedger(ledger, normSeq)) {
      return false;
    }
    if (this.isSeqCoarselyAbandonedInLedger(ledger, normSeq)) {
      const authLegacy = this.findAuthoritativeLegacySnapshot(eventId, ledger, normSeq);
      if (!authLegacy) return false;
      if (options?.fullDoc) {
        return this.computeSubstantiveFingerprint(options.fullDoc) === authLegacy.fingerprint;
      }
      if (options?.verifyFallbackFingerprintOnCoarse) {
        const loadRes = await this.loadBoundedFallbackSnapshotDoc(
          eventId,
          options.maxFallbackBytes ?? MAX_PERSISTED_EVENT_BSON_BYTES,
          {
            deadlineMs: options.deadlineMs,
            useAggregateProjection: options.useAggregateProjection,
          },
        );
        if (loadRes.status === 'cleared_or_missing') {
          options.onCoarseFallbackStaleOrCleared?.();
          return false;
        }
        if (loadRes.status === 'oversized') {
          return false;
        }
        const loadedRow = loadRes.doc;
        const loadedSnap = this.parseLastCommittedLiveSnapshot(
          loadedRow.lastCommittedSnapshot,
          eventId,
        );
        if (!loadedSnap) {
          options.onCoarseFallbackStaleOrCleared?.();
          return false;
        }
        const loadedSnapSeq = this.readValidLiveRevisionSeq(loadedSnap);
        const loadedLiveSeq = this.readValidLiveRevisionSeq(loadedRow);
        if (loadedSnapSeq !== normSeq || (loadedLiveSeq >= 1 && normSeq >= loadedLiveSeq)) {
          options.onCoarseFallbackStaleOrCleared?.();
          return false;
        }
        if (this.computeSubstantiveFingerprint(loadedSnap) !== authLegacy.fingerprint) {
          return false;
        }
        if (
          options.projectedFallbackDoc &&
          !this.matchesProjectedFallbackSnapshot(options.projectedFallbackDoc, loadedSnap)
        ) {
          options.onCoarseFallbackStaleOrCleared?.();
          return false;
        }
        return true;
      }
      if (options?.verifyFingerprintOnCoarse && typeof this.repo?.findOne === 'function') {
        if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
          return false;
        }
        const rem =
          options.deadlineMs !== undefined
            ? Math.max(1, options.deadlineMs - Date.now())
            : undefined;
        const loadedLive = await this.repo.findOne(
          { eventId } as Partial<GlobalEventDoc> & Record<string, unknown>,
          { lean: true, ...(rem !== undefined ? { maxTimeMS: rem } : {}) },
        );
        return Boolean(
          loadedLive &&
            this.readValidLiveRevisionSeq(loadedLive) === normSeq &&
            this.computeSubstantiveFingerprint(loadedLive) === authLegacy.fingerprint,
        );
      }
      return true;
    }
    return this.isLiveSeqDurablyCommitted(eventId, ledger, normSeq, options?.deadlineMs);
  }

  private async resolveAcceptanceBaseline(
    liveDoc: GlobalEventDoc,
    ledger: GlobalEventClosureDoc | null | undefined,
  ): Promise<{
    baseline: EventRevisionLike | null;
    liveIsAbandoned: boolean;
    fallbackDoc: GlobalEventDoc | null;
  }> {
    const liveSeq = this.readValidLiveRevisionSeq(liveDoc);
    const liveIsAbandoned = Boolean(
      ledger &&
        liveSeq >= 1 &&
        (this.isSeqDefinitivelyAbandonedInLedger(ledger, liveSeq) ||
          (this.isSeqCoarselyAbandonedInLedger(ledger, liveSeq) &&
            !this.isLiveDocAuthorizedByLegacySnapshot(liveDoc.eventId, ledger, liveSeq, liveDoc))),
    );
    if (!liveIsAbandoned || !ledger) {
      return { baseline: liveDoc, liveIsAbandoned: false, fallbackDoc: null };
    }
    const fb = await this.resolveVisibleFallbackDoc(liveDoc, ledger);
    if (fb) {
      return { baseline: fb, liveIsAbandoned: true, fallbackDoc: fb };
    }
    const committedSeq = this.readNonNegativeIntCounter(ledger.liveCommittedSeq);
    if (committedSeq !== null && committedSeq >= 1) {
      if (this.outboxRepo && typeof this.outboxRepo.findOne === 'function') {
        const priorRow = await this.outboxRepo.findOne(
          {
            outboxKey: `${liveDoc.eventId}#${committedSeq}`,
          } as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
          { lean: true },
        );
        if (
          priorRow &&
          this.isCommittedOutboxRowSubstantivelyValid(
            priorRow,
            liveDoc.eventId,
            committedSeq,
            ledger,
          ) &&
          this.isPlainDocumentObject(priorRow.event)
        ) {
          return {
            baseline: priorRow.event as unknown as EventRevisionLike,
            liveIsAbandoned: true,
            fallbackDoc: null,
          };
        }
      }
      const priorLegacy = this.findAuthoritativeLegacySnapshot(
        liveDoc.eventId,
        ledger,
        committedSeq,
      );
      if (priorLegacy && this.isPlainDocumentObject(priorLegacy.event)) {
        return {
          baseline: priorLegacy.event as unknown as EventRevisionLike,
          liveIsAbandoned: true,
          fallbackDoc: null,
        };
      }
    }
    return { baseline: null, liveIsAbandoned: true, fallbackDoc: null };
  }

  private async isSupersededOnlyByUncommittedRevision(
    eventId: string,
    canonicalEvent: GlobalEvent,
    candDoc: Partial<GlobalEventDoc>,
    candFp: string,
    ledger: GlobalEventClosureDoc | null | undefined,
    liveDoc?: GlobalEventDoc | null,
  ): Promise<boolean> {
    if (!ledger) {
      return false;
    }
    const parsedLedgerSeq = this.readValidLiveRevisionSeq(ledger);
    if (parsedLedgerSeq < 1) {
      return false;
    }
    const rawLiveCommitted = (ledger as unknown as Record<string, unknown>)['liveCommittedSeq'];
    const hasPersistedLiveCommitted = rawLiveCommitted !== undefined && rawLiveCommitted !== null;
    if (!hasPersistedLiveCommitted && ledger.hasUncommittedTip !== true) {
      return false;
    }
    const committedSeq = this.readNonNegativeIntCounter(ledger.liveCommittedSeq) ?? 0;
    const liveSeq = liveDoc ? this.readValidLiveRevisionSeq(liveDoc) : 0;
    if (Math.max(parsedLedgerSeq, liveSeq) <= committedSeq) {
      return false;
    }
    const tipAbandoned =
      this.isSeqDefinitivelyAbandonedInLedger(ledger, parsedLedgerSeq) ||
      (this.isSeqCoarselyAbandonedInLedger(ledger, parsedLedgerSeq) &&
        this.findAuthoritativeLegacySnapshot(eventId, ledger, parsedLedgerSeq) === null);
    if (tipAbandoned && liveSeq <= committedSeq) {
      return false;
    }
    const candClosed = readEventLifecycleState(canonicalEvent).isClosed;
    if (ledger.committedClosed === true && !candClosed) {
      return false;
    }
    if (committedSeq === 0) {
      return true;
    }
    try {
      let committedBaseline: unknown = null;
      let isDocShape = false;
      if (
        liveDoc &&
        liveSeq === committedSeq &&
        !this.isSeqDefinitivelyAbandonedInLedger(ledger, committedSeq)
      ) {
        committedBaseline = liveDoc;
        isDocShape = true;
      } else if (liveDoc && liveDoc.lastCommittedSnapshot != null) {
        const snap = this.parseLastCommittedLiveSnapshot(liveDoc.lastCommittedSnapshot, eventId);
        if (snap && this.readValidLiveRevisionSeq(snap) === committedSeq) {
          committedBaseline = snap;
          isDocShape = true;
        }
      }
      if (!committedBaseline && this.outboxRepo && typeof this.outboxRepo.findOne === 'function') {
        const row = await this.outboxRepo.findOne(
          {
            outboxKey: `${eventId}#${committedSeq}`,
          } as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
          { lean: true },
        );
        if (
          row &&
          this.isCommittedOutboxRowSubstantivelyValid(row, eventId, committedSeq, ledger) &&
          this.isPlainDocumentObject(row.event)
        ) {
          committedBaseline = row.event;
          isDocShape = false;
        }
      }
      if (!committedBaseline) {
        const legacy = this.findAuthoritativeLegacySnapshot(eventId, ledger, committedSeq);
        if (legacy && this.isPlainDocumentObject(legacy.event)) {
          committedBaseline = legacy.event;
          isDocShape = false;
        }
      }
      if (!committedBaseline) {
        return true;
      }
      if (
        !shouldAcceptEventRevision(committedBaseline as EventRevisionLike, canonicalEvent, true)
      ) {
        return false;
      }
      const candIngestedMs = this.readDocIngestedAtMs(candDoc);
      const candNodeId = readSidecarCollectorNodeId(canonicalEvent);
      const candOrderMs = readSidecarCollectorOrderMs(canonicalEvent);
      const baseIngestedMs = this.readDocIngestedAtMs(
        committedBaseline as { provenance?: { ingestedAt?: unknown } | null; metadata?: unknown },
      );
      const baseNodeId = readSidecarCollectorNodeId(
        committedBaseline as { metadata?: Record<string, unknown> },
      );
      const baseOrderMs = readSidecarCollectorOrderMs(
        committedBaseline as { metadata?: Record<string, unknown> },
      );
      const watermarkAdvanced =
        (candNodeId !== null &&
          baseNodeId === candNodeId &&
          candOrderMs !== null &&
          (baseOrderMs === null || candOrderMs > baseOrderMs)) ||
        (candIngestedMs !== null && (baseIngestedMs === null || candIngestedMs > baseIngestedMs));
      const sameContent = isDocShape
        ? this.hasSameSubstantiveContent(committedBaseline as GlobalEventDoc, candDoc) &&
          Boolean((committedBaseline as GlobalEventDoc).ongoing) === Boolean(candDoc.ongoing) &&
          this.toComparableMs((committedBaseline as GlobalEventDoc).endTimestamp) ===
            this.toComparableMs(candDoc.endTimestamp)
        : this.doesOutboxPayloadMatchFingerprint(
            committedBaseline as Record<string, unknown>,
            candFp,
          ) &&
          readEventLifecycleState(committedBaseline as EventRevisionLike).isClosed === candClosed;
      if (sameContent && !watermarkAdvanced) {
        return false;
      }
      return true;
    } catch {
      return true;
    }
  }

  private async toVisibleLiveEvent(
    doc: GlobalEventDoc,
    ledger: GlobalEventClosureDoc | null | undefined,
  ): Promise<GlobalEvent | undefined> {
    const liveSeq = this.readValidLiveRevisionSeq(doc);
    if (liveSeq < 1) {
      return undefined;
    }
    if (
      ledger &&
      !(await this.isRevisionVisibleAgainstLedger(doc.eventId, ledger, liveSeq, {
        fullDoc: doc,
      }))
    ) {
      return undefined;
    }
    return this.toGlobalEvent(doc, Date.now(), true);
  }

  /**
   * Upsert a GlobalEvent by its unique event id using a per-event mutex and
   * atomic conditional update (CAS) when `updateMany` is available.
   */
  async upsertEvent(event: GlobalEvent): Promise<GlobalEventUpsertResult> {
    await this.ensureInitialized();
    return this.withEventWriteLock(event.id, async () => {
      try {
        if (typeof event.id === 'string' && hasLoneSurrogate(event.id)) {
          throw new InvalidEventPayloadError(
            event.id,
            'Event id contains ill-formed UTF-16 lone surrogate',
          );
        }
        if (event.metadata !== undefined) {
          const metaCheck = checkMetadataDepthAndNodes(
            event.metadata,
            MAX_CANONICAL_METADATA_DEPTH,
            MAX_PERSISTED_METADATA_NODES,
          );
          if (metaCheck.tooDeep) {
            throw new EventMetadataTooDeepError(event.id, MAX_CANONICAL_METADATA_DEPTH);
          }
          if (metaCheck.tooManyNodes) {
            throw new InvalidEventPayloadError(
              event.id,
              `Metadata exceeds maximum structural node count (${MAX_PERSISTED_METADATA_NODES})`,
            );
          }
        }
        const doc = this.toDocument(event);
        const canonicalEvent: GlobalEvent = {
          ...event,
          source: doc.source ?? event.source,
          title: doc.title ?? event.title,
          description: doc.description ?? event.description,
          location: doc.location ? { ...doc.location } : event.location,
          metadata: doc.metadata ?? event.metadata,
          ...(doc.provenance ? { provenance: doc.provenance as TelemetryProvenance } : {}),
        };
        const docMetaCheck = checkMetadataDepthAndNodes(
          doc.metadata,
          MAX_CANONICAL_METADATA_DEPTH,
          MAX_PERSISTED_METADATA_NODES,
        );
        if (docMetaCheck.tooDeep) {
          throw new EventMetadataTooDeepError(canonicalEvent.id, MAX_CANONICAL_METADATA_DEPTH);
        }
        if (docMetaCheck.tooManyNodes) {
          throw new InvalidEventPayloadError(
            canonicalEvent.id,
            `Metadata exceeds maximum structural node count (${MAX_PERSISTED_METADATA_NODES})`,
          );
        }
        const headerChecks: Array<[string | undefined, number]> = [
          [canonicalEvent.id, MAX_EVENT_ID_BYTES],
          [doc.source, MAX_EVENT_SOURCE_BYTES],
          [doc.title, MAX_EVENT_TITLE_BYTES],
          [doc.location?.label, MAX_EVENT_LOCATION_LABEL_BYTES],
          [doc.location?.region, MAX_EVENT_LOCATION_REGION_BYTES],
          [doc.location?.countryCode, MAX_EVENT_LOCATION_COUNTRY_BYTES],
        ];
        for (const [val, maxBytes] of headerChecks) {
          if (typeof val === 'string') {
            const len = Buffer.byteLength(val, 'utf8');
            if (len > maxBytes) {
              throw new EventPayloadTooLargeError(canonicalEvent.id, len, maxBytes);
            }
          }
        }
        const candClosed = readEventLifecycleState({
          timestamp: doc.timestamp,
          ongoing: doc.ongoing,
          endTimestamp: doc.endTimestamp,
          metadata: doc.metadata,
        }).isClosed;
        const isLifecycleRelevantEvent = isRevisionAwareEvent({
          category: canonicalEvent.category,
          provenance: canonicalEvent.provenance,
          metadata: doc.metadata,
          ongoing: doc.ongoing,
          endTimestamp: doc.endTimestamp,
        });
        const candIngestedMs = this.readDocIngestedAtMs(doc);
        const candCollectorNodeId = readSidecarCollectorNodeId(canonicalEvent);
        const rawCandCollectorMs = readSidecarCollectorOrderMs(canonicalEvent);
        const candCollectorOrderMs = Number.isFinite(rawCandCollectorMs)
          ? rawCandCollectorMs
          : null;
        const { persistedPayloadBytes, maxMeasuredBytes, metaSizes } = this.computeEventSizeMetrics(
          canonicalEvent,
          doc,
          candIngestedMs,
        );
        if (maxMeasuredBytes > MAX_PERSISTED_EVENT_BSON_BYTES) {
          throw new EventPayloadTooLargeError(
            canonicalEvent.id,
            maxMeasuredBytes,
            MAX_PERSISTED_EVENT_BSON_BYTES,
          );
        }
        const docFp = this.computeSubstantiveFingerprint(doc);
        let allocatedByThisCallSeq: number | null = null;
        let needsReallocationAfterAbandon = false;
        for (let attempt = 0; attempt < 6; attempt++) {
          const existing = await this.repo.findOne(
            { eventId: canonicalEvent.id } as Partial<GlobalEventDoc> & Record<string, unknown>,
            { lean: true },
          );

          if (existing) {
            if (
              isLifecycleRelevantEvent &&
              (!this.closureRepo || typeof this.closureRepo.create !== 'function')
            ) {
              throw new Error('GlobalEventClosure lifecycle ledger repository is not initialized');
            }
            const existingLifecycle =
              this.closureRepo && typeof this.closureRepo.findOne === 'function'
                ? await this.closureRepo.findOne(
                    { eventId: canonicalEvent.id } as Partial<GlobalEventClosureDoc> &
                      Record<string, unknown>,
                    { lean: true },
                  )
                : null;
            const parsedExistingLiveSeq = this.readValidLiveRevisionSeq(existing);
            const parsedExistingLedgerSeq = existingLifecycle
              ? this.readValidLiveRevisionSeq(existingLifecycle)
              : 0;
            if (parsedExistingLiveSeq < 1 && (!existingLifecycle || parsedExistingLedgerSeq < 1)) {
              await this.deferFoldOutboxRetry(canonicalEvent.id, undefined, 5_000).catch(
                () => undefined,
              );
              throw new Error(
                `Cannot upsert event ${canonicalEvent.id}: malformed live revisionSeq without valid lifecycle ledger`,
              );
            }
            const existingSeq =
              parsedExistingLiveSeq >= 1
                ? parsedExistingLiveSeq
                : parsedExistingLedgerSeq >= 1
                  ? parsedExistingLedgerSeq
                  : 1;
            const normalizedLedgerSeq = existingLifecycle
              ? Math.max(existingSeq, parsedExistingLedgerSeq >= 1 ? parsedExistingLedgerSeq : 1)
              : existingSeq;
            if (
              allocatedByThisCallSeq !== null &&
              (existingSeq > allocatedByThisCallSeq ||
                (parsedExistingLedgerSeq >= 1 && parsedExistingLedgerSeq > allocatedByThisCallSeq))
            ) {
              const visibleCurrent = await this.toVisibleLiveEvent(existing, existingLifecycle);
              const supersededByUncommitted = await this.isSupersededOnlyByUncommittedRevision(
                canonicalEvent.id,
                canonicalEvent,
                doc,
                docFp,
                existingLifecycle,
                existing,
              );
              return {
                accepted: false,
                ...(visibleCurrent ? { current: visibleCurrent } : {}),
                revisionSeq: existingSeq,
                ...(existingLifecycle ? { ledgerRevisionSeq: normalizedLedgerSeq } : {}),
                contentChanged: false,
                ...(supersededByUncommitted ? { supersededByUncommitted: true } : {}),
              };
            }
            if (existingLifecycle) {
              if (
                this.isSupersededByLedgerWatermark(
                  existingLifecycle,
                  candClosed,
                  candIngestedMs,
                  candCollectorNodeId,
                  candCollectorOrderMs,
                  docFp,
                )
              ) {
                const visibleCurrent = await this.toVisibleLiveEvent(existing, existingLifecycle);
                const supersededByUncommitted = await this.isSupersededOnlyByUncommittedRevision(
                  canonicalEvent.id,
                  canonicalEvent,
                  doc,
                  docFp,
                  existingLifecycle,
                  existing,
                );
                return {
                  accepted: false,
                  ...(visibleCurrent ? { current: visibleCurrent } : {}),
                  revisionSeq: existingSeq,
                  ledgerRevisionSeq: normalizedLedgerSeq,
                  contentChanged: false,
                  ...(supersededByUncommitted ? { supersededByUncommitted: true } : {}),
                };
              }
            }
            const acceptanceInfo = existingLifecycle
              ? await this.resolveAcceptanceBaseline(existing, existingLifecycle)
              : { baseline: existing, liveIsAbandoned: false, fallbackDoc: null };
            const existingIsAbandoned = acceptanceInfo.liveIsAbandoned;
            if (
              acceptanceInfo.baseline &&
              !shouldAcceptEventRevision(acceptanceInfo.baseline, canonicalEvent, true)
            ) {
              const visibleCurrent =
                (await this.toVisibleLiveEvent(existing, existingLifecycle)) ??
                (acceptanceInfo.fallbackDoc
                  ? this.toGlobalEvent(acceptanceInfo.fallbackDoc, Date.now(), true)
                  : undefined);
              const supersededByUncommitted = await this.isSupersededOnlyByUncommittedRevision(
                canonicalEvent.id,
                canonicalEvent,
                doc,
                docFp,
                existingLifecycle,
                existing,
              );
              return {
                accepted: false,
                ...(visibleCurrent ? { current: visibleCurrent } : {}),
                revisionSeq: existingSeq,
                ...(existingLifecycle ? { ledgerRevisionSeq: normalizedLedgerSeq } : {}),
                contentChanged: false,
                ...(supersededByUncommitted ? { supersededByUncommitted: true } : {}),
              };
            }
            const contentChanged =
              existingIsAbandoned || !this.hasSameSubstantiveContent(existing, doc);
            const hasDurableLedger = Boolean(
              this.closureRepo && typeof this.closureRepo.create === 'function',
            );
            const isLifecycleRelevant =
              isLifecycleRelevantEvent ||
              contentChanged ||
              existingSeq > 1 ||
              Boolean(existingLifecycle) ||
              hasDurableLedger;
            let authoritativeSeq = contentChanged ? existingSeq + 1 : existingSeq;
            let effectiveContentChanged = contentChanged;
            const id =
              existing._id?.toString() ??
              ((existing as unknown as Record<string, unknown>)['id'] as string);

            // Promote any previously crashed staging row for the existing live revision BEFORE
            // live can advance past `existingSeq`.
            const lcCommitted = existingLifecycle
              ? this.readNonNegativeIntCounter(existingLifecycle.liveCommittedSeq)
              : null;
            const lcPublished = existingLifecycle
              ? this.readNonNegativeIntCounter(existingLifecycle.foldPublishedSeq)
              : null;
            const lcCompacted = existingLifecycle
              ? this.readNonNegativeIntCounter(existingLifecycle.outboxCompactedThroughSeq)
              : null;
            const existingAlreadyCommittedAndCovered = Boolean(
              existingLifecycle &&
                !this.isSeqAbandonedInLedger(existingLifecycle, existingSeq) &&
                lcCommitted !== null &&
                lcCommitted >= existingSeq &&
                lcPublished !== null &&
                lcCompacted !== null &&
                Math.max(lcPublished, lcCompacted) >= existingSeq,
            );
            const existingCommittedAndPublished = Boolean(
              !contentChanged &&
                !needsReallocationAfterAbandon &&
                allocatedByThisCallSeq === null &&
                existingLifecycle &&
                parsedExistingLiveSeq >= 1 &&
                parsedExistingLedgerSeq === parsedExistingLiveSeq &&
                existing.committedSeq === parsedExistingLiveSeq &&
                (existing.lastCommittedSnapshot === undefined ||
                  existing.lastCommittedSnapshot === null) &&
                existing.payloadBytesVersion === PAYLOAD_BYTES_VERSION &&
                existingLifecycle.hasUncommittedTip !== true &&
                existingLifecycle.contentFingerprint === docFp &&
                this.isLedgerClosed(existingLifecycle) === candClosed &&
                existingLifecycle.closed === candClosed &&
                !(
                  Array.isArray(existingLifecycle.revisionSnapshots) &&
                  existingLifecycle.revisionSnapshots.length > 0
                ) &&
                !this.isSeqAbandonedInLedger(existingLifecycle, parsedExistingLiveSeq) &&
                lcCommitted !== null &&
                lcCommitted >= parsedExistingLiveSeq &&
                lcPublished !== null &&
                lcPublished >= parsedExistingLiveSeq &&
                (lcCompacted === null || lcCompacted < parsedExistingLiveSeq),
            );
            let existingPromotedCommitted = false;
            if (existingIsAbandoned) {
              if (this.outboxRepo && typeof this.outboxRepo.updateMany === 'function') {
                await this.outboxRepo
                  .updateMany(
                    this.buildOutboxIdentityFilter(canonicalEvent.id, existingSeq, {
                      status: 'staging',
                    }) as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
                    {
                      status: 'abandoned',
                      event: {},
                      payloadBytes: 2,
                      fingerprint: ABANDONED_OUTBOX_FINGERPRINT,
                      nextAttemptAt: new Date(),
                    },
                  )
                  .catch((err) => {
                    this.logger.warn(
                      `Failed to tombstone abandoned staging row ${canonicalEvent.id}#${existingSeq}: ${err}`,
                    );
                  });
              }
            } else if (
              hasDurableLedger &&
              existingLifecycle &&
              !existingAlreadyCommittedAndCovered
            ) {
              const existingClosed = readEventLifecycleState({
                timestamp: existing.timestamp,
                ongoing: existing.ongoing,
                endTimestamp: existing.endTimestamp,
                metadata: existing.metadata,
              }).isClosed;
              const existingFp = this.computeSubstantiveFingerprint(existing);
              const existingPromoteOpts = {
                verifyLiveOwnership: true,
                expectUnclosed: !existingClosed,
                expectedFingerprint: existingFp,
              };
              const tombstoneAbandonedPriorStaging = async (): Promise<void> => {
                if (this.outboxRepo && typeof this.outboxRepo.updateMany === 'function') {
                  await this.outboxRepo
                    .updateMany(
                      this.buildOutboxIdentityFilter(canonicalEvent.id, existingSeq, {
                        status: 'staging',
                      }) as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
                      {
                        status: 'abandoned',
                        event: {},
                        payloadBytes: 2,
                        fingerprint: ABANDONED_OUTBOX_FINGERPRINT,
                        nextAttemptAt: new Date(),
                      },
                    )
                    .catch((err) => {
                      this.logger.warn(
                        `Failed to tombstone abandoned staging row ${canonicalEvent.id}#${existingSeq}: ${err}`,
                      );
                    });
                }
              };
              const checkPriorAbandonmentStatus = async (): Promise<
                'truly_abandoned' | 'authorized_legacy' | 'not_abandoned'
              > => {
                const freshLedger =
                  this.closureRepo && typeof this.closureRepo.findOne === 'function'
                    ? await this.closureRepo.findOne(
                        { eventId: canonicalEvent.id } as Partial<GlobalEventClosureDoc> &
                          Record<string, unknown>,
                        { lean: true },
                      )
                    : existingLifecycle;
                if (!freshLedger) {
                  return 'not_abandoned';
                }
                if (this.isSeqDefinitivelyAbandonedInLedger(freshLedger, existingSeq)) {
                  return 'truly_abandoned';
                }
                if (this.isSeqCoarselyAbandonedInLedger(freshLedger, existingSeq)) {
                  return this.isLiveDocAuthorizedByLegacySnapshot(
                    canonicalEvent.id,
                    freshLedger,
                    existingSeq,
                    existing,
                  )
                    ? 'authorized_legacy'
                    : 'truly_abandoned';
                }
                return 'not_abandoned';
              };
              if (contentChanged) {
                const promoteRes = await this.markRevisionLiveCommitted(
                  canonicalEvent.id,
                  existingSeq,
                  existingPromoteOpts,
                );
                if (promoteRes === 'committed') {
                  existingPromotedCommitted = true;
                }
                if (this.outboxRepo && typeof this.outboxRepo.findOne === 'function') {
                  const priorRow = await this.outboxRepo.findOne(
                    {
                      outboxKey: `${canonicalEvent.id}#${existingSeq}`,
                    } as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
                    { lean: true },
                  );
                  if (priorRow && priorRow.status === 'staging') {
                    const abandonStatus = await checkPriorAbandonmentStatus();
                    if (abandonStatus === 'truly_abandoned') {
                      await tombstoneAbandonedPriorStaging();
                      allocatedByThisCallSeq = null;
                      needsReallocationAfterAbandon = true;
                      continue;
                    }
                    if (abandonStatus === 'authorized_legacy') {
                      const recStatus = await this.reconcileStagingOutboxRow(
                        canonicalEvent.id,
                        priorRow,
                      );
                      if (recStatus === 'committed') {
                        existingPromotedCommitted = true;
                      } else {
                        throw new Error(
                          `Cannot advance live event ${canonicalEvent.id} past unpromoted staging revision ${existingSeq}`,
                        );
                      }
                    } else {
                      throw new Error(
                        `Cannot advance live event ${canonicalEvent.id} past unpromoted staging revision ${existingSeq}`,
                      );
                    }
                  }
                }
              } else {
                const promoteRes = await this.markRevisionLiveCommitted(
                  canonicalEvent.id,
                  existingSeq,
                  existingPromoteOpts,
                );
                if (promoteRes === 'committed') {
                  existingPromotedCommitted = true;
                } else if (promoteRes === 'abandoned_lost') {
                  const abandonStatus = await checkPriorAbandonmentStatus();
                  if (abandonStatus === 'truly_abandoned') {
                    await tombstoneAbandonedPriorStaging();
                    allocatedByThisCallSeq = null;
                    needsReallocationAfterAbandon = true;
                    continue;
                  }
                  if (
                    abandonStatus === 'authorized_legacy' &&
                    this.outboxRepo &&
                    typeof this.outboxRepo.findOne === 'function'
                  ) {
                    const priorRow = await this.outboxRepo.findOne(
                      {
                        outboxKey: `${canonicalEvent.id}#${existingSeq}`,
                      } as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
                      { lean: true },
                    );
                    if (priorRow && priorRow.status === 'staging') {
                      const recStatus = await this.reconcileStagingOutboxRow(
                        canonicalEvent.id,
                        priorRow,
                      );
                      if (recStatus === 'committed') {
                        existingPromotedCommitted = true;
                      }
                    }
                  }
                }
              }
            }

            // Preserve existing provenance when partial updates omit it so sizing, snapshots,
            // returned state, and persisted storage all describe the same effective document.
            let effectiveCanonicalEvent = canonicalEvent;
            let effectiveDoc: Partial<GlobalEventDoc> = doc;
            let effectivePersistedPayloadBytes = persistedPayloadBytes;
            if (
              existing.provenance !== undefined &&
              existing.provenance !== null &&
              doc.provenance === undefined
            ) {
              const prevProvRaw =
                existing.provenance &&
                typeof existing.provenance === 'object' &&
                '_doc' in (existing.provenance as unknown as Record<string, unknown>)
                  ? ((existing.provenance as unknown as { _doc?: typeof existing.provenance })
                      ._doc ?? existing.provenance)
                  : existing.provenance;
              const prevIngestedIso =
                normalizeIsoTimestamp(prevProvRaw.ingestedAt) ?? String(prevProvRaw.ingestedAt);
              const metaIngestedRaw = readMetadataProvenanceIngestedAt(doc.metadata);
              const metaIngestedIso =
                metaIngestedRaw !== undefined ? normalizeIsoTimestamp(metaIngestedRaw) : null;
              const prevIngestedMs = this.toComparableMs(prevIngestedIso);
              const metaIngestedMs =
                metaIngestedIso !== null ? this.toComparableMs(metaIngestedIso) : null;
              const chosenIngestedIso =
                metaIngestedIso !== null &&
                metaIngestedMs !== null &&
                (prevIngestedMs === null || metaIngestedMs > prevIngestedMs)
                  ? metaIngestedIso
                  : prevIngestedIso;
              const preservedProv: TelemetryProvenance = {
                sourceTier: prevProvRaw.sourceTier as TelemetryProvenance['sourceTier'],
                observationType:
                  prevProvRaw.observationType as TelemetryProvenance['observationType'],
                observedAt:
                  normalizeIsoTimestamp(prevProvRaw.observedAt) ?? String(prevProvRaw.observedAt),
                ingestedAt: chosenIngestedIso,
                degradedMode: prevProvRaw.degradedMode,
                ...(prevProvRaw.rawRef !== undefined && prevProvRaw.rawRef !== null
                  ? { rawRef: prevProvRaw.rawRef }
                  : {}),
                ...(prevProvRaw.privacyScope !== undefined && prevProvRaw.privacyScope !== null
                  ? {
                      privacyScope: prevProvRaw.privacyScope as TelemetryProvenance['privacyScope'],
                    }
                  : {}),
              };
              const effectiveOngoingUntil =
                doc.ongoing === true && doc.expiresAt instanceof Date
                  ? this.computeOngoingUntil(doc.expiresAt, preservedProv.ingestedAt, Date.now())
                  : doc.ongoingUntil;
              effectiveDoc = {
                ...doc,
                provenance: preservedProv,
                ...(doc.ongoing === true ? { ongoingUntil: effectiveOngoingUntil } : {}),
              };
              effectiveCanonicalEvent = { ...canonicalEvent, provenance: preservedProv };
              const effectiveSizing = this.computeEventSizeMetrics(
                effectiveCanonicalEvent,
                effectiveDoc,
                this.readDocIngestedAtMs(effectiveDoc),
                metaSizes,
              );
              if (effectiveSizing.maxMeasuredBytes > MAX_PERSISTED_EVENT_BSON_BYTES) {
                throw new EventPayloadTooLargeError(
                  effectiveCanonicalEvent.id,
                  effectiveSizing.maxMeasuredBytes,
                  MAX_PERSISTED_EVENT_BSON_BYTES,
                );
              }
              effectivePersistedPayloadBytes = effectiveSizing.persistedPayloadBytes;
            }

            // Persist durable lifecycle ledger + per-revision outbox staging row BEFORE updating
            // the live document so failures stay retryable and concurrent stale writes cannot
            // overwrite committed closures or collide on revisionSeq.
            let latestLedgerAfterUpsert: GlobalEventClosureDoc | null = existingLifecycle;
            if (isLifecycleRelevant && hasDurableLedger) {
              const bootstrapExisting = !existingLifecycle
                ? {
                    seq: existingSeq,
                    event: this.toGlobalEvent(existing, Date.now(), true),
                    doc: existing,
                    fingerprint: this.computeSubstantiveFingerprint(existing),
                    ingestedMs:
                      this.readDocIngestedAtMs(existing) ??
                      this.toComparableMs(existing.createdAt) ??
                      this.toComparableMs(existing.timestamp),
                  }
                : undefined;
              const ledgerRes = await this.upsertLifecycleLedger(
                effectiveCanonicalEvent,
                effectiveDoc,
                {
                  closed:
                    candClosed ||
                    Boolean(existingLifecycle && this.isLedgerClosed(existingLifecycle)),
                  contentFingerprint: docFp,
                  contentChanged,
                  forceReallocate: needsReallocationAfterAbandon || existingIsAbandoned,
                  bootstrapExisting,
                  prefetchedLedger: { loaded: true, ledger: existingLifecycle },
                },
              );
              if (!ledgerRes.accepted) {
                const latest = await this.repo.findOne(
                  { eventId: canonicalEvent.id } as Partial<GlobalEventDoc> &
                    Record<string, unknown>,
                  { lean: true },
                );
                const parsedLedgerResSeq = this.readValidLiveRevisionSeq(ledgerRes.ledger);
                const normalizedLedgerResSeq = parsedLedgerResSeq >= 1 ? parsedLedgerResSeq : 1;
                const parsedLatestSeq = latest ? this.readValidLiveRevisionSeq(latest) : 0;
                const liveSeq = latest
                  ? parsedLatestSeq >= 1
                    ? parsedLatestSeq
                    : normalizedLedgerResSeq
                  : normalizedLedgerResSeq;
                const ledgerSeq = Math.max(liveSeq, normalizedLedgerResSeq);
                const visibleCurrent = latest
                  ? await this.toVisibleLiveEvent(latest, ledgerRes.ledger)
                  : undefined;
                const supersededByUncommitted = await this.isSupersededOnlyByUncommittedRevision(
                  canonicalEvent.id,
                  effectiveCanonicalEvent,
                  effectiveDoc,
                  docFp,
                  ledgerRes.ledger,
                  latest ?? existing,
                );
                return {
                  accepted: false,
                  ...(visibleCurrent ? { current: visibleCurrent } : {}),
                  revisionSeq: liveSeq,
                  ledgerRevisionSeq: ledgerSeq,
                  contentChanged: false,
                  ...(supersededByUncommitted ? { supersededByUncommitted: true } : {}),
                };
              }
              latestLedgerAfterUpsert = ledgerRes.ledger ?? existingLifecycle;
              authoritativeSeq = ledgerRes.allocatedSeq;
              effectiveContentChanged = contentChanged || ledgerRes.contentChanged;
              if (
                ledgerRes.allocatedNew === true ||
                (allocatedByThisCallSeq === null &&
                  (ledgerRes.contentChanged || authoritativeSeq > existingSeq))
              ) {
                allocatedByThisCallSeq = authoritativeSeq;
                if (ledgerRes.allocatedNew === true) {
                  needsReallocationAfterAbandon = false;
                }
              }
            }
            const fastUnchangedCommitted =
              existingCommittedAndPublished &&
              !effectiveContentChanged &&
              authoritativeSeq === parsedExistingLiveSeq &&
              typeof this.repo.updateMany === 'function';
            if (fastUnchangedCommitted) {
              const provMatches = (
                a: GlobalEventDoc['provenance'] | undefined,
                b: GlobalEventDoc['provenance'] | undefined,
              ): boolean => {
                if (!a && !b) return true;
                if (!a || !b) return false;
                return (
                  a.sourceTier === b.sourceTier &&
                  a.observationType === b.observationType &&
                  this.toComparableMs(a.observedAt) === this.toComparableMs(b.observedAt) &&
                  this.toComparableMs(a.ingestedAt) === this.toComparableMs(b.ingestedAt) &&
                  Boolean(a.degradedMode) === Boolean(b.degradedMode) &&
                  (a.rawRef ?? undefined) === (b.rawRef ?? undefined) &&
                  (a.privacyScope ?? undefined) === (b.privacyScope ?? undefined)
                );
              };
              const fullLiveUnchanged =
                this.isDocEquivalent(existing, effectiveDoc) &&
                Boolean(existing.ongoing) === Boolean(effectiveDoc.ongoing) &&
                this.toComparableMs(existing.endTimestamp) ===
                  this.toComparableMs(effectiveDoc.endTimestamp) &&
                provMatches(existing.provenance, effectiveDoc.provenance);
              if (fullLiveUnchanged) {
                return {
                  accepted: true,
                  current: effectiveCanonicalEvent,
                  revisionSeq: authoritativeSeq,
                  contentChanged: false,
                };
              }
            }
            const docToWrite: Partial<GlobalEventDoc> = {
              ...effectiveDoc,
              revisionSeq: authoritativeSeq,
              committedSeq: fastUnchangedCommitted ? authoritativeSeq : 0,
              payloadBytes: effectivePersistedPayloadBytes,
              livePayloadBytes: effectivePersistedPayloadBytes,
              payloadBytesVersion: PAYLOAD_BYTES_VERSION,
            };
            const effectiveExistingLedger = latestLedgerAfterUpsert;
            const existingCommittedSeq = this.readNonNegativeIntCounter(
              effectiveExistingLedger?.liveCommittedSeq,
            );
            const existingIsCommitted =
              parsedExistingLiveSeq >= 1 &&
              (!effectiveExistingLedger ||
                existingPromotedCommitted ||
                (!this.isSeqAbandonedInLedger(effectiveExistingLedger, parsedExistingLiveSeq) &&
                  (existingCommittedSeq !== null
                    ? existingCommittedSeq >= parsedExistingLiveSeq
                    : await this.isLiveSeqDurablyCommitted(
                        canonicalEvent.id,
                        effectiveExistingLedger,
                        parsedExistingLiveSeq,
                      ))));
            const preserveExistingSnapIfFits = (): void => {
              if (
                existing.lastCommittedSnapshot !== undefined &&
                existing.lastCommittedSnapshot !== null
              ) {
                const withExistingSnapBytes =
                  this.measureStrictSerializedBsonBytes({
                    ...docToWrite,
                    lastCommittedSnapshot: existing.lastCommittedSnapshot,
                  }) ?? Number.POSITIVE_INFINITY;
                if (withExistingSnapBytes <= MAX_PERSISTED_EVENT_BSON_BYTES) {
                  docToWrite.lastCommittedSnapshot = existing.lastCommittedSnapshot;
                  docToWrite.fallbackPayloadBytes =
                    typeof existing.fallbackPayloadBytes === 'number' &&
                    Number.isFinite(existing.fallbackPayloadBytes) &&
                    existing.fallbackPayloadBytes > 0
                      ? existing.fallbackPayloadBytes
                      : this.measureSnapshotPayloadBytes(existing.lastCommittedSnapshot);
                  docToWrite.payloadBytes = Math.max(
                    effectivePersistedPayloadBytes,
                    withExistingSnapBytes,
                  );
                  return;
                }
              }
              docToWrite.lastCommittedSnapshot = null;
              docToWrite.fallbackPayloadBytes = null;
            };
            if (authoritativeSeq > parsedExistingLiveSeq) {
              if (existingIsCommitted) {
                const prevSnap = this.buildLastCommittedLiveSnapshot(
                  existing,
                  parsedExistingLiveSeq,
                );
                const withPrevSnapBytes =
                  this.measureStrictSerializedBsonBytes({
                    ...docToWrite,
                    lastCommittedSnapshot: prevSnap,
                  }) ?? Number.POSITIVE_INFINITY;
                if (withPrevSnapBytes <= MAX_PERSISTED_EVENT_BSON_BYTES) {
                  docToWrite.lastCommittedSnapshot = prevSnap;
                  docToWrite.fallbackPayloadBytes = this.measureSnapshotPayloadBytes(prevSnap);
                  docToWrite.payloadBytes = Math.max(
                    effectivePersistedPayloadBytes,
                    withPrevSnapBytes,
                  );
                } else {
                  preserveExistingSnapIfFits();
                }
              } else {
                preserveExistingSnapIfFits();
              }
            } else if (existingIsCommitted) {
              docToWrite.lastCommittedSnapshot = null;
              docToWrite.fallbackPayloadBytes = null;
            } else {
              preserveExistingSnapIfFits();
            }

            if (hasDurableLedger && !fastUnchangedCommitted) {
              if (allocatedByThisCallSeq !== null && authoritativeSeq === allocatedByThisCallSeq) {
                const allocStatus = await this.isAllocationStillLive(
                  canonicalEvent.id,
                  authoritativeSeq,
                  { closed: candClosed, contentFingerprint: docFp },
                );
                if (allocStatus !== 'live') {
                  if (allocStatus === 'superseded') {
                    await this.abandonStagingOutboxRowIfUncommitted(
                      canonicalEvent.id,
                      authoritativeSeq,
                    ).catch((err) => {
                      this.logger.warn(
                        `Failed to abandon superseded staging row ${canonicalEvent.id}#${authoritativeSeq}: ${err}`,
                      );
                    });
                  }
                  allocatedByThisCallSeq = null;
                  needsReallocationAfterAbandon = true;
                  continue;
                }
              } else if (this.closureRepo && typeof this.closureRepo.findOne === 'function') {
                const preLedger = await this.closureRepo.findOne(
                  { eventId: canonicalEvent.id } as Partial<GlobalEventClosureDoc> &
                    Record<string, unknown>,
                  { lean: true },
                );
                if (
                  this.isSupersededByCurrentLedger(preLedger, authoritativeSeq, {
                    closed: candClosed,
                    contentFingerprint: docFp,
                  })
                ) {
                  needsReallocationAfterAbandon = true;
                  continue;
                }
              }
            }

            if (typeof this.repo.updateMany === 'function') {
              const existingTopIngested = existing.provenance?.ingestedAt;
              const existingMetaIngested = readMetadataProvenanceIngestedAt(existing.metadata);
              const existingCollectorIngested = (existing.metadata ?? {})['collectorIngestedAt'];
              const buildLiveCondFilter = (
                targetDoc: Partial<GlobalEventDoc>,
              ): { condFilter: Record<string, unknown>; fitInBudget: boolean } => {
                const candidateCondFilter: Record<string, unknown> = {
                  ...(existing._id !== undefined
                    ? { _id: existing._id }
                    : { eventId: canonicalEvent.id }),
                  ongoing: existing.ongoing === true ? true : { $ne: true },
                  endTimestamp:
                    existing.endTimestamp instanceof Date ? existing.endTimestamp : null,
                };
                const casExprs: Array<Record<string, unknown>> = [];
                this.applyCasCounterCondition(
                  candidateCondFilter,
                  casExprs,
                  'revisionSeq',
                  existing.revisionSeq,
                  parsedExistingLiveSeq >= 1 ? parsedExistingLiveSeq : null,
                  1,
                );
                const fitInBudget = this.appendConcurrencyFieldCasExprsWithBudget(
                  candidateCondFilter,
                  casExprs,
                  {
                    topIngested: existingTopIngested,
                    metaIngested: existingMetaIngested,
                    collectorIngested: existingCollectorIngested,
                  },
                  this.measureStrictSerializedBsonBytes(targetDoc as Record<string, unknown>),
                );
                this.attachCasExprs(candidateCondFilter, casExprs);
                return { condFilter: candidateCondFilter, fitInBudget };
              };
              let built = buildLiveCondFilter(docToWrite);
              if (!built.fitInBudget && docToWrite.lastCommittedSnapshot != null) {
                docToWrite.lastCommittedSnapshot = null;
                docToWrite.fallbackPayloadBytes = null;
                docToWrite.payloadBytes = effectivePersistedPayloadBytes;
                built = buildLiveCondFilter(docToWrite);
              }
              const condFilter = built.condFilter;
              const modified = await this.repo.updateMany(
                condFilter as Partial<GlobalEventDoc> & Record<string, unknown>,
                docToWrite,
              );
              if (modified === 0) {
                const latest = await this.repo.findOne(
                  { eventId: canonicalEvent.id } as Partial<GlobalEventDoc> &
                    Record<string, unknown>,
                  { lean: true },
                );
                if (!latest) {
                  continue;
                }
                const parsedLatestSeq = this.readValidLiveRevisionSeq(latest);
                const normalizedLatestSeq = parsedLatestSeq >= 1 ? parsedLatestSeq : 1;
                if (
                  allocatedByThisCallSeq !== null &&
                  parsedLatestSeq >= 1 &&
                  parsedLatestSeq > allocatedByThisCallSeq
                ) {
                  const latestLifecycle =
                    this.closureRepo &&
                    this.closureRepo !== (this.repo as unknown) &&
                    typeof this.closureRepo.findOne === 'function'
                      ? await this.closureRepo.findOne(
                          { eventId: canonicalEvent.id } as Partial<GlobalEventClosureDoc> &
                            Record<string, unknown>,
                          { lean: true },
                        )
                      : null;
                  const visibleCurrent = await this.toVisibleLiveEvent(latest, latestLifecycle);
                  const supersededByUncommitted = await this.isSupersededOnlyByUncommittedRevision(
                    canonicalEvent.id,
                    effectiveCanonicalEvent,
                    effectiveDoc,
                    docFp,
                    latestLifecycle,
                    latest,
                  );
                  return {
                    accepted: false,
                    ...(visibleCurrent ? { current: visibleCurrent } : {}),
                    revisionSeq: normalizedLatestSeq,
                    contentChanged: false,
                    ...(supersededByUncommitted ? { supersededByUncommitted: true } : {}),
                  };
                }
                if (!shouldAcceptEventRevision(latest, effectiveCanonicalEvent, true)) {
                  const latestLifecycle =
                    this.closureRepo &&
                    this.closureRepo !== (this.repo as unknown) &&
                    typeof this.closureRepo.findOne === 'function'
                      ? await this.closureRepo.findOne(
                          { eventId: canonicalEvent.id } as Partial<GlobalEventClosureDoc> &
                            Record<string, unknown>,
                          { lean: true },
                        )
                      : null;
                  const latestAcceptance = latestLifecycle
                    ? await this.resolveAcceptanceBaseline(latest, latestLifecycle)
                    : { baseline: latest, liveIsAbandoned: false, fallbackDoc: null };
                  if (
                    latestAcceptance.liveIsAbandoned &&
                    (!latestAcceptance.baseline ||
                      shouldAcceptEventRevision(
                        latestAcceptance.baseline,
                        effectiveCanonicalEvent,
                        true,
                      ))
                  ) {
                    allocatedByThisCallSeq = null;
                    needsReallocationAfterAbandon = true;
                    continue;
                  }
                  const visibleCurrent =
                    (await this.toVisibleLiveEvent(latest, latestLifecycle)) ??
                    (latestAcceptance.fallbackDoc
                      ? this.toGlobalEvent(latestAcceptance.fallbackDoc, Date.now(), true)
                      : undefined);
                  const supersededByUncommitted = await this.isSupersededOnlyByUncommittedRevision(
                    canonicalEvent.id,
                    effectiveCanonicalEvent,
                    effectiveDoc,
                    docFp,
                    latestLifecycle,
                    latest,
                  );
                  return {
                    accepted: false,
                    ...(visibleCurrent ? { current: visibleCurrent } : {}),
                    revisionSeq: normalizedLatestSeq,
                    contentChanged: false,
                    ...(supersededByUncommitted ? { supersededByUncommitted: true } : {}),
                  };
                }
                if (
                  !needsReallocationAfterAbandon &&
                  this.hasSameConcurrencyToken(latest, existing) &&
                  this.isDocEquivalent(latest, docToWrite)
                ) {
                  if (isLifecycleRelevant) {
                    const matchedSeq = normalizedLatestSeq;
                    const isAllocatedMatch =
                      allocatedByThisCallSeq !== null && matchedSeq === allocatedByThisCallSeq;
                    const commitOutcome = await this.markRevisionLiveCommitted(
                      canonicalEvent.id,
                      matchedSeq,
                      {
                        requireOutbox: isAllocatedMatch,
                        verifyLiveOwnership: true,
                        requireTipOwnership: !isAllocatedMatch,
                        expectUnclosed: !candClosed,
                        expectedFingerprint: docFp,
                      },
                    );
                    if (commitOutcome === 'committed' && matchedSeq > existingSeq + 1) {
                      try {
                        await this.abandonStagingRevisionsBetween(
                          canonicalEvent.id,
                          existingSeq,
                          matchedSeq,
                          Math.max(
                            this.readNonNegativeIntCounter(existingLifecycle?.foldPublishedSeq) ??
                              0,
                            this.readNonNegativeIntCounter(
                              existingLifecycle?.outboxCompactedThroughSeq,
                            ) ?? 0,
                          ),
                        );
                      } catch (err) {
                        this.logger.warn(
                          `Failed to abandon skipped staging rows for ${canonicalEvent.id}: ${err}`,
                        );
                      }
                    }
                    if (commitOutcome === 'abandoned_lost' || commitOutcome === 'superseded_lost') {
                      allocatedByThisCallSeq = null;
                      needsReallocationAfterAbandon = true;
                      continue;
                    }
                    if (commitOutcome === 'committed') {
                      if (
                        latest.lastCommittedSnapshot !== undefined &&
                        latest.lastCommittedSnapshot !== null
                      ) {
                        await this.clearCommittedSnapshotPostCommit(
                          existing._id !== undefined
                            ? { _id: existing._id }
                            : { eventId: canonicalEvent.id },
                          matchedSeq,
                          effectivePersistedPayloadBytes,
                          id,
                        );
                      } else {
                        await this.stampLiveCommittedSeq(
                          existing._id !== undefined
                            ? { _id: existing._id }
                            : { eventId: canonicalEvent.id },
                          matchedSeq,
                          id,
                        );
                      }
                    }
                  }
                  return {
                    accepted: true,
                    current: this.toGlobalEvent(latest, Date.now(), true),
                    revisionSeq: normalizedLatestSeq,
                    contentChanged: false,
                  };
                }
                continue;
              }
            } else {
              await this.repo.updateById(id, docToWrite);
            }

            if (isLifecycleRelevant) {
              const isNewlyAllocated =
                allocatedByThisCallSeq !== null && authoritativeSeq === allocatedByThisCallSeq;
              const commitOutcome = await this.markRevisionLiveCommitted(
                canonicalEvent.id,
                authoritativeSeq,
                {
                  requireOutbox: isNewlyAllocated,
                  verifyLiveOwnership: true,
                  requireTipOwnership: !isNewlyAllocated,
                  expectUnclosed: !candClosed,
                  expectedFingerprint: docFp,
                  ...(fastUnchangedCommitted ? { skipOutboxForAlreadyPublishedTip: true } : {}),
                },
              );
              if (commitOutcome === 'abandoned_lost' || commitOutcome === 'superseded_lost') {
                const rollbackUpdate = this.buildPlainRollbackUpdate(
                  existing,
                  effectiveDoc.location ?? effectiveCanonicalEvent.location,
                );
                if (typeof this.repo.updateMany === 'function') {
                  const rollbackFilter = this.buildWrittenConcurrencyFilter(
                    existing._id !== undefined
                      ? { _id: existing._id }
                      : { eventId: canonicalEvent.id },
                    docToWrite,
                    existing,
                    authoritativeSeq,
                    this.measureStrictSerializedBsonBytes(
                      rollbackUpdate as Record<string, unknown>,
                    ),
                  );
                  await this.repo.updateMany(
                    rollbackFilter as Partial<GlobalEventDoc> & Record<string, unknown>,
                    rollbackUpdate as Partial<GlobalEventDoc>,
                  );
                } else if (id && typeof this.repo.updateById === 'function') {
                  const liveNow = await this.repo.findOne(
                    { eventId: canonicalEvent.id } as Partial<GlobalEventDoc> &
                      Record<string, unknown>,
                    { lean: true },
                  );
                  if (
                    liveNow &&
                    this.matchesWrittenConcurrencyToken(
                      liveNow,
                      docToWrite,
                      existing,
                      authoritativeSeq,
                    )
                  ) {
                    await this.repo.updateById(id, rollbackUpdate as Partial<GlobalEventDoc>);
                  }
                }
                allocatedByThisCallSeq = null;
                needsReallocationAfterAbandon = true;
                continue;
              }
              needsReallocationAfterAbandon = false;
              if (
                docToWrite.lastCommittedSnapshot !== undefined &&
                docToWrite.lastCommittedSnapshot !== null
              ) {
                await this.clearCommittedSnapshotPostCommit(
                  existing._id !== undefined
                    ? { _id: existing._id }
                    : { eventId: canonicalEvent.id },
                  authoritativeSeq,
                  effectivePersistedPayloadBytes,
                  id,
                );
              } else if (!fastUnchangedCommitted) {
                await this.stampLiveCommittedSeq(
                  existing._id !== undefined
                    ? { _id: existing._id }
                    : { eventId: canonicalEvent.id },
                  authoritativeSeq,
                  id,
                );
              }
              try {
                if (authoritativeSeq > existingSeq + 1) {
                  await this.abandonStagingRevisionsBetween(
                    canonicalEvent.id,
                    existingSeq,
                    authoritativeSeq,
                    Math.max(
                      this.readNonNegativeIntCounter(existingLifecycle?.foldPublishedSeq) ?? 0,
                      this.readNonNegativeIntCounter(
                        existingLifecycle?.outboxCompactedThroughSeq,
                      ) ?? 0,
                    ),
                  );
                }
              } catch (err) {
                this.logger.warn(`Failed to mark live commit for ${canonicalEvent.id}: ${err}`);
              }
            }

            if (effectiveContentChanged) {
              this.recordLocalContentPersistedHrNs(canonicalEvent.id);
            }

            // Append-only edit history: record substantive editorial changes.
            if (effectiveContentChanged && this.historyRepo) {
              const historyBase = existingIsAbandoned
                ? (acceptanceInfo.fallbackDoc ?? existing)
                : existing;
              let changes =
                canonicalEvent.source === 'CoinGecko'
                  ? []
                  : diffEventChanges(historyBase, docToWrite as GlobalEventDoc);
              const originalTitle = docToWrite.metadata?.['originalTitle'];
              if (
                typeof originalTitle === 'string' &&
                normalizeTitle(originalTitle) === normalizeTitle(historyBase.title)
              ) {
                changes = changes.filter((c) => c.field !== 'title');
              }
              if (changes.length > 0) {
                try {
                  await this.historyRepo.createMany(
                    changes.map((c) => ({
                      ...c,
                      eventId: canonicalEvent.id,
                      source: canonicalEvent.source,
                    })),
                  );
                } catch (err) {
                  this.logger.warn(`Event history append failed for ${canonicalEvent.id}: ${err}`);
                }
              }
            }
            return {
              accepted: true,
              current: effectiveCanonicalEvent,
              revisionSeq: authoritativeSeq,
              contentChanged: effectiveContentChanged,
            };
          }

          // Check durable no-TTL lifecycle ledger before inserting (post-TTL closure, watermark & revisionSeq continuity).
          if (
            isLifecycleRelevantEvent &&
            (!this.closureRepo || typeof this.closureRepo.create !== 'function')
          ) {
            throw new Error('GlobalEventClosure lifecycle ledger repository is not initialized');
          }
          let lifecycle: GlobalEventClosureDoc | null = null;
          if (this.closureRepo && typeof this.closureRepo.findOne === 'function') {
            lifecycle = await this.closureRepo.findOne(
              { eventId: canonicalEvent.id } as Partial<GlobalEventClosureDoc> &
                Record<string, unknown>,
              { lean: true },
            );
          }
          let createSeq = 1;
          let createContentChanged = true;
          let ledgerClosed = candClosed;
          if (lifecycle) {
            const isDurablyClosed = this.isLedgerClosed(lifecycle);
            if (
              this.isSupersededByLedgerWatermark(
                lifecycle,
                candClosed,
                candIngestedMs,
                candCollectorNodeId,
                candCollectorOrderMs,
                docFp,
              )
            ) {
              const supersededByUncommitted = await this.isSupersededOnlyByUncommittedRevision(
                canonicalEvent.id,
                canonicalEvent,
                doc,
                docFp,
                lifecycle,
                null,
              );
              return {
                accepted: false,
                contentChanged: false,
                ...(supersededByUncommitted ? { supersededByUncommitted: true } : {}),
              };
            }
            ledgerClosed = isDurablyClosed || candClosed;
            createContentChanged = lifecycle.contentFingerprint
              ? lifecycle.contentFingerprint !== docFp
              : true;
            const prevSeqRaw = this.readValidLiveRevisionSeq(lifecycle);
            const prevSeq = prevSeqRaw >= 1 ? prevSeqRaw : 1;
            createSeq = createContentChanged ? prevSeq + 1 : prevSeq;
          }

          const hasDurableLedgerCreate = Boolean(
            this.closureRepo && typeof this.closureRepo.create === 'function',
          );
          if (hasDurableLedgerCreate && lifecycle) {
            await this.ensureCommittedStagingOutboxPromoted(
              canonicalEvent.id,
              this.readNonNegativeIntCounter(lifecycle.liveCommittedSeq) ?? 0,
              lifecycle,
            );
          }
          let postUpsertCommittedSeq =
            this.readNonNegativeIntCounter(lifecycle?.liveCommittedSeq) ?? 0;
          let postUpsertPublishedSeq =
            this.readNonNegativeIntCounter(lifecycle?.foldPublishedSeq) ?? 0;
          let postUpsertCompactedSeq =
            this.readNonNegativeIntCounter(lifecycle?.outboxCompactedThroughSeq) ?? 0;
          let createdFresh = false;
          if (hasDurableLedgerCreate) {
            const ledgerRes = await this.upsertLifecycleLedger(canonicalEvent, doc, {
              closed: ledgerClosed,
              contentFingerprint: docFp,
              contentChanged: createContentChanged,
              forceReallocate: needsReallocationAfterAbandon,
              prefetchedLedger: { loaded: true, ledger: lifecycle },
            });
            if (!ledgerRes.accepted) {
              const supersededByUncommitted = await this.isSupersededOnlyByUncommittedRevision(
                canonicalEvent.id,
                canonicalEvent,
                doc,
                docFp,
                ledgerRes.ledger,
                null,
              );
              return {
                accepted: false,
                contentChanged: false,
                ...(supersededByUncommitted ? { supersededByUncommitted: true } : {}),
              };
            }
            createdFresh = ledgerRes.createdFresh === true;
            createSeq = ledgerRes.allocatedSeq;
            createContentChanged = ledgerRes.contentChanged;
            const prevCommittedSeq =
              this.readNonNegativeIntCounter(lifecycle?.liveCommittedSeq) ?? 0;
            const updatedCommittedSeq =
              this.readNonNegativeIntCounter(ledgerRes.ledger.liveCommittedSeq) ?? 0;
            postUpsertCommittedSeq = Math.max(postUpsertCommittedSeq, updatedCommittedSeq);
            postUpsertPublishedSeq = Math.max(
              postUpsertPublishedSeq,
              this.readNonNegativeIntCounter(ledgerRes.ledger.foldPublishedSeq) ?? 0,
            );
            postUpsertCompactedSeq = Math.max(
              postUpsertCompactedSeq,
              this.readNonNegativeIntCounter(ledgerRes.ledger.outboxCompactedThroughSeq) ?? 0,
            );
            if (updatedCommittedSeq > prevCommittedSeq && updatedCommittedSeq < createSeq) {
              await this.ensureCommittedStagingOutboxPromoted(
                canonicalEvent.id,
                updatedCommittedSeq,
                ledgerRes.ledger,
              );
            }
            const isIncompleteUncommittedReuse =
              ledgerRes.reusedUnpublished === true && updatedCommittedSeq < createSeq;
            if (
              ledgerRes.allocatedNew === true ||
              (allocatedByThisCallSeq === null &&
                (!lifecycle || ledgerRes.contentChanged || isIncompleteUncommittedReuse))
            ) {
              allocatedByThisCallSeq = createSeq;
              if (ledgerRes.allocatedNew === true) {
                needsReallocationAfterAbandon = false;
              }
            }
          }
          const docToCreate: Partial<GlobalEventDoc> = {
            ...doc,
            revisionSeq: createSeq,
            committedSeq: 0,
            payloadBytes: persistedPayloadBytes,
            livePayloadBytes: persistedPayloadBytes,
            payloadBytesVersion: PAYLOAD_BYTES_VERSION,
          };
          if (hasDurableLedgerCreate && !createdFresh) {
            if (allocatedByThisCallSeq !== null && createSeq === allocatedByThisCallSeq) {
              const allocStatus = await this.isAllocationStillLive(canonicalEvent.id, createSeq, {
                closed: candClosed,
                contentFingerprint: docFp,
              });
              if (allocStatus !== 'live') {
                if (allocStatus === 'superseded') {
                  await this.abandonStagingOutboxRowIfUncommitted(
                    canonicalEvent.id,
                    createSeq,
                  ).catch((err) => {
                    this.logger.warn(
                      `Failed to abandon superseded staging row ${canonicalEvent.id}#${createSeq}: ${err}`,
                    );
                  });
                }
                allocatedByThisCallSeq = null;
                needsReallocationAfterAbandon = true;
                continue;
              }
            } else if (this.closureRepo && typeof this.closureRepo.findOne === 'function') {
              const preLedger = await this.closureRepo.findOne(
                { eventId: canonicalEvent.id } as Partial<GlobalEventClosureDoc> &
                  Record<string, unknown>,
                { lean: true },
              );
              if (
                this.isSupersededByCurrentLedger(preLedger, createSeq, {
                  closed: candClosed,
                  contentFingerprint: docFp,
                })
              ) {
                needsReallocationAfterAbandon = true;
                continue;
              }
            }
          }
          let createdDoc: GlobalEventDoc;
          try {
            createdDoc = await this.repo.create(docToCreate);
          } catch (createErr) {
            const errCode = (createErr as { code?: unknown } | null)?.code;
            const isDuplicate =
              errCode === 11000 || /E11000|duplicate key/i.test(String(createErr));
            if (isDuplicate && attempt < 5) {
              continue;
            }
            throw createErr;
          }

          if (hasDurableLedgerCreate) {
            const isNewlyAllocated =
              allocatedByThisCallSeq !== null && createSeq === allocatedByThisCallSeq;
            const commitOutcome = await this.markRevisionLiveCommitted(
              canonicalEvent.id,
              createSeq,
              {
                requireOutbox: isNewlyAllocated,
                verifyLiveOwnership: true,
                requireTipOwnership: !isNewlyAllocated,
                expectUnclosed: !candClosed,
                expectedFingerprint: docFp,
                ...(createdFresh && createSeq === 1 ? { fastUncontestedFreshSeq1: true } : {}),
              },
            );
            if (commitOutcome === 'abandoned_lost' || commitOutcome === 'superseded_lost') {
              const createdId =
                (createdDoc as unknown as { _id?: unknown; id?: unknown } | null)?._id ??
                (createdDoc as unknown as { id?: unknown } | null)?.id;
              const rawCreatedObj =
                createdDoc &&
                typeof (createdDoc as unknown as { toObject?: () => unknown }).toObject ===
                  'function'
                  ? ((
                      createdDoc as unknown as { toObject: () => unknown }
                    ).toObject() as Partial<GlobalEventDoc>)
                  : createdDoc &&
                      typeof createdDoc === 'object' &&
                      '_doc' in (createdDoc as unknown as Record<string, unknown>) &&
                      (createdDoc as unknown as { _doc?: unknown })._doc &&
                      typeof (createdDoc as unknown as { _doc?: unknown })._doc === 'object'
                    ? (createdDoc as unknown as { _doc: Partial<GlobalEventDoc> })._doc
                    : createdDoc;
              const effectiveCreatedDoc: Partial<GlobalEventDoc> =
                rawCreatedObj && typeof rawCreatedObj === 'object' && 'metadata' in rawCreatedObj
                  ? rawCreatedObj
                  : docToCreate;
              if (typeof this.repo.deleteMany === 'function') {
                const deleteFilter = this.buildWrittenConcurrencyFilter(
                  {
                    ...(createdId !== undefined ? { _id: createdId } : {}),
                    eventId: canonicalEvent.id,
                  },
                  effectiveCreatedDoc,
                  undefined,
                  createSeq,
                  0,
                );
                await this.repo.deleteMany(
                  deleteFilter as Partial<GlobalEventDoc> & Record<string, unknown>,
                );
              } else if (
                createdId !== undefined &&
                typeof this.repo.deleteById === 'function' &&
                typeof this.repo.findOne === 'function'
              ) {
                const liveNow = await this.repo.findOne(
                  { eventId: canonicalEvent.id } as Partial<GlobalEventDoc> &
                    Record<string, unknown>,
                  { lean: true },
                );
                if (
                  liveNow &&
                  String(liveNow._id ?? '') === String(createdId) &&
                  this.matchesWrittenConcurrencyToken(
                    liveNow,
                    effectiveCreatedDoc,
                    undefined,
                    createSeq,
                  )
                ) {
                  await this.repo.deleteById(String(createdId));
                }
              }
              allocatedByThisCallSeq = null;
              needsReallocationAfterAbandon = true;
              continue;
            }
            if (commitOutcome === 'committed') {
              const createdId =
                (createdDoc as unknown as { _id?: unknown; id?: unknown } | null)?._id ??
                (createdDoc as unknown as { id?: unknown } | null)?.id;
              await this.stampLiveCommittedSeq(
                createdId !== undefined ? { _id: createdId } : { eventId: canonicalEvent.id },
                createSeq,
                createdId !== undefined ? String(createdId) : undefined,
              );
            }
            if (commitOutcome === 'committed' && createSeq > 1) {
              try {
                await this.abandonStagingRevisionsBetween(
                  canonicalEvent.id,
                  Math.max(postUpsertCommittedSeq, postUpsertPublishedSeq, postUpsertCompactedSeq),
                  createSeq,
                  Math.max(postUpsertPublishedSeq, postUpsertCompactedSeq),
                );
              } catch (err) {
                this.logger.warn(
                  `Failed to abandon skipped staging rows on create for ${canonicalEvent.id}: ${err}`,
                );
              }
            }
            needsReallocationAfterAbandon = false;
          }

          if (createContentChanged) {
            this.recordLocalContentPersistedHrNs(canonicalEvent.id);
          }

          // Slim no-TTL archive row on first sight — the long-term memory the
          // live collection's 7-day TTL deliberately lacks.
          if (this.archiveRepo) {
            try {
              await this.archiveRepo.create({
                eventId: canonicalEvent.id,
                title: canonicalEvent.title,
                source: canonicalEvent.source,
                category: canonicalEvent.category,
                severity: canonicalEvent.severity,
                ownership:
                  typeof canonicalEvent.metadata?.['feedOwnership'] === 'string'
                    ? (canonicalEvent.metadata['feedOwnership'] as string)
                    : undefined,
                audience:
                  typeof canonicalEvent.metadata?.['feedAudience'] === 'string'
                    ? (canonicalEvent.metadata['feedAudience'] as string)
                    : undefined,
                lat: canonicalEvent.location?.lat,
                lng: canonicalEvent.location?.lng,
                label: canonicalEvent.location?.label,
                countryCode: canonicalEvent.location?.countryCode,
                timestamp: new Date(canonicalEvent.timestamp),
              });
            } catch (err) {
              this.logger.warn(`Event archive append failed for ${canonicalEvent.id}: ${err}`);
            }
          }
          return {
            accepted: true,
            current: canonicalEvent,
            revisionSeq: createSeq,
            contentChanged: createContentChanged,
            ...(createdFresh ? { createdFresh: true } : {}),
          };
        }

        const latest = await this.repo.findOne(
          { eventId: canonicalEvent.id } as Partial<GlobalEventDoc> & Record<string, unknown>,
          { lean: true },
        );
        const latestLifecycle =
          this.closureRepo && typeof this.closureRepo.findOne === 'function'
            ? await this.closureRepo.findOne(
                { eventId: canonicalEvent.id } as Partial<GlobalEventClosureDoc> &
                  Record<string, unknown>,
                { lean: true },
              )
            : null;
        if (latest) {
          const parsedLatestSeq = this.readValidLiveRevisionSeq(latest);
          const liveLatestSeq = parsedLatestSeq >= 1 ? parsedLatestSeq : 1;
          const parsedLatestLifecycleSeq = latestLifecycle
            ? this.readValidLiveRevisionSeq(latestLifecycle)
            : 0;
          const latestSeq = Math.max(
            liveLatestSeq,
            parsedLatestLifecycleSeq >= 1 ? parsedLatestLifecycleSeq : 1,
          );
          const supersededByLedger = latestLifecycle
            ? this.isSupersededByLedgerWatermark(
                latestLifecycle,
                candClosed,
                candIngestedMs,
                candCollectorNodeId,
                candCollectorOrderMs,
                docFp,
              )
            : false;
          let rejectedByRevision = !shouldAcceptEventRevision(latest, canonicalEvent, true);
          let fallbackForReject: GlobalEventDoc | null = null;
          if (rejectedByRevision && latestLifecycle) {
            const latestAcceptance = await this.resolveAcceptanceBaseline(latest, latestLifecycle);
            fallbackForReject = latestAcceptance.fallbackDoc;
            if (
              latestAcceptance.liveIsAbandoned &&
              (!latestAcceptance.baseline ||
                shouldAcceptEventRevision(latestAcceptance.baseline, canonicalEvent, true))
            ) {
              rejectedByRevision = false;
            }
          }
          if (
            (allocatedByThisCallSeq !== null && latestSeq > allocatedByThisCallSeq) ||
            supersededByLedger ||
            rejectedByRevision
          ) {
            const visibleCurrent =
              (await this.toVisibleLiveEvent(latest, latestLifecycle)) ??
              (fallbackForReject
                ? this.toGlobalEvent(fallbackForReject, Date.now(), true)
                : undefined);
            const supersededByUncommitted = await this.isSupersededOnlyByUncommittedRevision(
              canonicalEvent.id,
              canonicalEvent,
              doc,
              docFp,
              latestLifecycle,
              latest,
            );
            return {
              accepted: false,
              ...(visibleCurrent ? { current: visibleCurrent } : {}),
              revisionSeq: liveLatestSeq,
              ...(latestLifecycle ? { ledgerRevisionSeq: latestSeq } : {}),
              contentChanged: false,
              ...(supersededByUncommitted ? { supersededByUncommitted: true } : {}),
            };
          }
          const docToCheck: Partial<GlobalEventDoc> = {
            ...doc,
            revisionSeq: allocatedByThisCallSeq ?? liveLatestSeq,
          };
          if (
            !needsReallocationAfterAbandon &&
            this.isDocEquivalent(latest, docToCheck) &&
            (allocatedByThisCallSeq === null || liveLatestSeq >= allocatedByThisCallSeq)
          ) {
            if (
              isLifecycleRelevantEvent ||
              Boolean(this.closureRepo && typeof this.closureRepo.create === 'function') ||
              Boolean(latestLifecycle)
            ) {
              const isAllocatedMatch =
                allocatedByThisCallSeq !== null && liveLatestSeq === allocatedByThisCallSeq;
              const commitOutcome = await this.markRevisionLiveCommitted(
                canonicalEvent.id,
                liveLatestSeq,
                {
                  requireOutbox: isAllocatedMatch,
                  verifyLiveOwnership: true,
                  requireTipOwnership: !isAllocatedMatch,
                  expectUnclosed: !candClosed,
                  expectedFingerprint: docFp,
                },
              );
              if (commitOutcome === 'abandoned_lost' || commitOutcome === 'superseded_lost') {
                throw new Error(
                  `Exhausted CAS retries updating live event ${canonicalEvent.id}; retry required`,
                );
              }
              if (commitOutcome === 'committed') {
                await this.stampLiveCommittedSeq(
                  latest._id !== undefined ? { _id: latest._id } : { eventId: canonicalEvent.id },
                  liveLatestSeq,
                  latest._id !== undefined ? String(latest._id) : undefined,
                );
              }
            }
            return {
              accepted: true,
              current: this.toGlobalEvent(latest, Date.now(), true),
              revisionSeq: liveLatestSeq,
              contentChanged: false,
            };
          }
        } else if (latestLifecycle && this.isLedgerClosed(latestLifecycle) && !candClosed) {
          const parsedLatestLifecycleSeq = this.readValidLiveRevisionSeq(latestLifecycle);
          const supersededByUncommitted = await this.isSupersededOnlyByUncommittedRevision(
            canonicalEvent.id,
            canonicalEvent,
            doc,
            docFp,
            latestLifecycle,
            null,
          );
          return {
            accepted: false,
            revisionSeq: parsedLatestLifecycleSeq >= 1 ? parsedLatestLifecycleSeq : 1,
            contentChanged: false,
            ...(supersededByUncommitted ? { supersededByUncommitted: true } : {}),
          };
        }
        throw new Error(
          `Exhausted CAS retries updating live event ${canonicalEvent.id}; retry required`,
        );
      } catch (error: unknown) {
        const err = error as Error;
        this.logger.error(`Error in upsertEvent: ${err.message}`, err.stack);
        throw error;
      }
    });
  }

  private toComparableMs(val: unknown): number | null {
    if (val instanceof Date) {
      const ms = val.getTime();
      return Number.isFinite(ms) ? ms : null;
    }
    if (typeof val === 'string') {
      const ms = Date.parse(val);
      return Number.isFinite(ms) ? ms : null;
    }
    return null;
  }

  private hasSameConcurrencyToken(a: GlobalEventDoc, b: GlobalEventDoc): boolean {
    const aSeq = this.readValidLiveRevisionSeq(a);
    const bSeq = this.readValidLiveRevisionSeq(b);
    return (
      Boolean(a.ongoing) === Boolean(b.ongoing) &&
      aSeq >= 1 &&
      aSeq === bSeq &&
      this.toComparableMs(a.endTimestamp) === this.toComparableMs(b.endTimestamp) &&
      this.areConcurrencyFieldValuesEqual(a.provenance?.ingestedAt, b.provenance?.ingestedAt) &&
      this.areConcurrencyFieldValuesEqual(
        readMetadataProvenanceIngestedAt(a.metadata),
        readMetadataProvenanceIngestedAt(b.metadata),
      ) &&
      this.areConcurrencyFieldValuesEqual(
        (a.metadata ?? {})['collectorIngestedAt'],
        (b.metadata ?? {})['collectorIngestedAt'],
      ) &&
      this.toComparableMs(a.timestamp) === this.toComparableMs(b.timestamp)
    );
  }

  private canonicalizeMetadata(value: unknown, depth = 0): unknown {
    return canonicalizeSubstantiveMetadata(value, MAX_CANONICAL_METADATA_DEPTH, depth);
  }

  private resolveEffectiveEndTimestamp(doc: Partial<GlobalEventDoc>): Date | null {
    const rawMeta =
      doc.metadata && typeof doc.metadata === 'object' && !Array.isArray(doc.metadata)
        ? (doc.metadata as Record<string, unknown>)
        : {};
    const lifecycleState = readEventLifecycleState({
      timestamp: doc.timestamp,
      ongoing: typeof doc.ongoing === 'boolean' ? doc.ongoing : undefined,
      endTimestamp: doc.endTimestamp,
      metadata: rawMeta,
    });
    if (!lifecycleState.isClosed) {
      return null;
    }
    const ms = this.toComparableMs(doc.endTimestamp ?? rawMeta['endDate']);
    return ms !== null ? new Date(ms) : null;
  }

  private canonicalSubstantiveJson(doc: Partial<GlobalEventDoc>): string {
    const loc = doc.location;
    const lat = canonicalFiniteNumber(loc?.lat);
    const lng = canonicalFiniteNumber(loc?.lng);
    const mag = canonicalFiniteNumber(doc.magnitude);
    const rawMeta =
      doc.metadata && typeof doc.metadata === 'object' && !Array.isArray(doc.metadata)
        ? (doc.metadata as Record<string, unknown>)
        : {};
    const lifecycleState = readEventLifecycleState({
      timestamp: doc.timestamp,
      ongoing: typeof doc.ongoing === 'boolean' ? doc.ongoing : undefined,
      endTimestamp: doc.endTimestamp,
      metadata: rawMeta,
    });
    const endTimestampMs = lifecycleState.isClosed
      ? this.toComparableMs(doc.endTimestamp ?? rawMeta['endDate'])
      : null;
    return JSON.stringify({
      source: doc.source ?? '',
      category: doc.category ?? '',
      severity: doc.severity ?? '',
      timestamp: this.toComparableMs(doc.timestamp),
      endTimestamp: endTimestampMs,
      ongoing: lifecycleState.isOngoing,
      title: doc.title ?? '',
      description: typeof doc.description === 'string' ? doc.description : '',
      lat,
      lng,
      label: loc?.label ?? '',
      countryCode: loc?.countryCode ?? '',
      region: loc?.region ?? '',
      mag,
      metadata: this.canonicalizeMetadata(doc.metadata ?? {}) ?? {},
    });
  }

  private computeSubstantiveFingerprint(doc: Partial<GlobalEventDoc>): string {
    return createHash('sha256').update(this.canonicalSubstantiveJson(doc)).digest('hex');
  }

  matchesContentFingerprint(event: GlobalEvent, expectedFingerprint: string): boolean {
    if (!expectedFingerprint) return true;
    try {
      return this.computeSubstantiveFingerprint(this.toDocument(event)) === expectedFingerprint;
    } catch {
      return false;
    }
  }

  private buildLastCommittedLiveSnapshot(
    doc: GlobalEventDoc,
    seq: number,
  ): Record<string, unknown> {
    const unwrap = <T>(val: T): T =>
      val && typeof val === 'object' && '_doc' in (val as Record<string, unknown>)
        ? ((val as unknown as { _doc?: T })._doc ?? val)
        : val;
    const raw = unwrap(doc);
    const rawLoc = unwrap(raw.location);
    const plainLoc: Record<string, unknown> = {
      lat: rawLoc.lat,
      lng: rawLoc.lng,
      label: rawLoc.label,
      ...(rawLoc.countryCode !== undefined ? { countryCode: rawLoc.countryCode } : {}),
      ...(rawLoc.region !== undefined ? { region: rawLoc.region } : {}),
    };
    const snap: Record<string, unknown> = {
      eventId: raw.eventId,
      source: raw.source,
      category: raw.category,
      severity: raw.severity,
      title: raw.title,
      description: raw.description,
      timestamp: raw.timestamp instanceof Date ? new Date(raw.timestamp.getTime()) : raw.timestamp,
      endTimestamp: raw.endTimestamp instanceof Date ? new Date(raw.endTimestamp.getTime()) : null,
      ongoing: raw.ongoing === true,
      ongoingUntil: raw.ongoingUntil instanceof Date ? new Date(raw.ongoingUntil.getTime()) : null,
      revisionSeq: seq,
      location: plainLoc,
      magnitude: raw.magnitude,
      metadata: raw.metadata ? JSON.parse(JSON.stringify(raw.metadata)) : {},
      expiresAt: raw.expiresAt instanceof Date ? new Date(raw.expiresAt.getTime()) : raw.expiresAt,
      ...(raw.provenance ? { provenance: { ...unwrap(raw.provenance) } } : {}),
      ...(raw.candidateMeta ? { candidateMeta: { ...unwrap(raw.candidateMeta) } } : {}),
      ...(raw.createdAt instanceof Date
        ? { createdAt: new Date(raw.createdAt.getTime()) }
        : raw.createdAt !== undefined
          ? { createdAt: raw.createdAt }
          : {}),
    };
    return snap;
  }

  private parseLastCommittedLiveSnapshot(
    raw: unknown,
    expectedEventId: string,
  ): GlobalEventDoc | null {
    if (!this.isPlainDocumentObject(raw)) return null;
    if (raw['eventId'] !== expectedEventId) return null;
    const snapSeq = this.readValidLiveRevisionSeq(raw);
    if (snapSeq < 1) return null;
    if (
      typeof raw['source'] !== 'string' ||
      typeof raw['category'] !== 'string' ||
      typeof raw['severity'] !== 'string' ||
      typeof raw['title'] !== 'string'
    ) {
      return null;
    }
    const rawLoc = raw['location'];
    if (
      !this.isPlainDocumentObject(rawLoc) ||
      typeof rawLoc['lat'] !== 'number' ||
      !Number.isFinite(rawLoc['lat']) ||
      typeof rawLoc['lng'] !== 'number' ||
      !Number.isFinite(rawLoc['lng']) ||
      typeof rawLoc['label'] !== 'string'
    ) {
      return null;
    }
    const toValidDate = (v: unknown): Date | null => {
      if (v instanceof Date && Number.isFinite(v.getTime())) return v;
      if (typeof v === 'string' || typeof v === 'number') {
        const ms = typeof v === 'number' ? v : Date.parse(v);
        if (Number.isFinite(ms)) {
          const d = new Date(ms);
          if (Number.isFinite(d.getTime())) return d;
        }
      }
      return null;
    };
    const ts = toValidDate(raw['timestamp']);
    const expires = toValidDate(raw['expiresAt']);
    if (!ts || !expires) return null;
    const endTs = raw['endTimestamp'] == null ? null : toValidDate(raw['endTimestamp']);
    const ongoingUntil = raw['ongoingUntil'] == null ? null : toValidDate(raw['ongoingUntil']);
    const createdAt = toValidDate(raw['createdAt']) ?? ts;
    return {
      _id: `fallback:${expectedEventId}#${snapSeq}`,
      eventId: expectedEventId,
      source: raw['source'],
      category: raw['category'],
      severity: raw['severity'],
      title: raw['title'],
      description: typeof raw['description'] === 'string' ? raw['description'] : '',
      timestamp: ts,
      endTimestamp: endTs,
      ongoing: raw['ongoing'] === true,
      ongoingUntil,
      revisionSeq: snapSeq,
      location: {
        lat: rawLoc['lat'],
        lng: rawLoc['lng'],
        label: rawLoc['label'],
        ...(typeof rawLoc['countryCode'] === 'string'
          ? { countryCode: rawLoc['countryCode'] }
          : {}),
        ...(typeof rawLoc['region'] === 'string' ? { region: rawLoc['region'] } : {}),
      },
      magnitude:
        typeof raw['magnitude'] === 'number' && Number.isFinite(raw['magnitude'])
          ? raw['magnitude']
          : 0,
      metadata: this.isPlainDocumentObject(raw['metadata']) ? raw['metadata'] : {},
      expiresAt: expires,
      ...(this.isPlainDocumentObject(raw['provenance'])
        ? { provenance: raw['provenance'] as GlobalEventDoc['provenance'] }
        : {}),
      ...(this.isPlainDocumentObject(raw['candidateMeta'])
        ? { candidateMeta: raw['candidateMeta'] as CandidateMetaDoc }
        : {}),
      createdAt,
    };
  }

  private async resolveVisibleFallbackDoc(
    doc: GlobalEventDoc,
    ledger: GlobalEventClosureDoc | null,
    deadlineMs?: number,
  ): Promise<GlobalEventDoc | null> {
    const snap = this.parseLastCommittedLiveSnapshot(doc.lastCommittedSnapshot, doc.eventId);
    if (!snap) return null;
    const snapSeq = this.readValidLiveRevisionSeq(snap);
    const liveSeq = this.readValidLiveRevisionSeq(doc);
    if (snapSeq < 1 || (liveSeq >= 1 && snapSeq >= liveSeq)) {
      return null;
    }
    if (ledger) {
      if (
        !(await this.isRevisionVisibleAgainstLedger(doc.eventId, ledger, snapSeq, {
          fullDoc: snap,
          deadlineMs,
        }))
      ) {
        return null;
      }
    }
    return snap;
  }

  private computeSnapshotEventFingerprint(rowEvent: unknown): string | null {
    if (!this.isPlainDocumentObject(rowEvent)) {
      return null;
    }
    try {
      const rawMeta = this.isPlainDocumentObject(rowEvent['metadata'])
        ? (rowEvent['metadata'] as Record<string, unknown>)
        : {};
      const rawTs = rowEvent['timestamp'];
      const tsMs = this.toComparableMs(rawTs);
      const lifecycleState = readEventLifecycleState({
        timestamp: rawTs,
        ongoing: typeof rowEvent['ongoing'] === 'boolean' ? rowEvent['ongoing'] : undefined,
        endTimestamp: rowEvent['endTimestamp'],
        metadata: rawMeta,
      });
      const endTimestamp = lifecycleState.isClosed
        ? (() => {
            const ms = this.toComparableMs(rowEvent['endTimestamp'] ?? rawMeta['endDate']);
            return ms !== null ? new Date(ms) : null;
          })()
        : null;
      const rawLoc = this.isPlainDocumentObject(rowEvent['location'])
        ? (rowEvent['location'] as Record<string, unknown>)
        : undefined;
      const docLike: Partial<GlobalEventDoc> = {
        source: typeof rowEvent['source'] === 'string' ? rowEvent['source'] : '',
        category: typeof rowEvent['category'] === 'string' ? rowEvent['category'] : '',
        severity: typeof rowEvent['severity'] === 'string' ? rowEvent['severity'] : '',
        title: typeof rowEvent['title'] === 'string' ? rowEvent['title'] : '',
        description: typeof rowEvent['description'] === 'string' ? rowEvent['description'] : '',
        timestamp: tsMs !== null ? new Date(tsMs) : undefined,
        endTimestamp,
        ongoing: lifecycleState.isOngoing,
        location: rawLoc
          ? {
              lat: typeof rawLoc['lat'] === 'number' ? rawLoc['lat'] : 0,
              lng: typeof rawLoc['lng'] === 'number' ? rawLoc['lng'] : 0,
              label: typeof rawLoc['label'] === 'string' ? rawLoc['label'] : '',
              ...(typeof rawLoc['countryCode'] === 'string'
                ? { countryCode: rawLoc['countryCode'] }
                : {}),
              ...(typeof rawLoc['region'] === 'string' ? { region: rawLoc['region'] } : {}),
            }
          : undefined,
        magnitude: typeof rowEvent['magnitude'] === 'number' ? rowEvent['magnitude'] : 0,
        metadata: rawMeta,
      };
      return this.computeSubstantiveFingerprint(docLike);
    } catch {
      return null;
    }
  }

  private doesOutboxPayloadMatchFingerprint(
    rowEvent: unknown,
    expectedFingerprint: string,
  ): boolean {
    const computed = this.computeSnapshotEventFingerprint(rowEvent);
    return computed !== null && computed === expectedFingerprint;
  }

  private isValidAbandonedOutboxRow(
    row: unknown,
    expectedEventId: string,
    expectedSeq: number,
  ): boolean {
    if (!row || typeof row !== 'object') return false;
    const rec = row as Record<string, unknown>;
    if (rec['status'] !== 'abandoned') return false;
    const rowSeq = this.readValidPositiveIntSeq(rec['seq']);
    if (rowSeq === null || rowSeq !== expectedSeq) return false;
    if (rec['eventId'] !== expectedEventId) return false;
    return rec['outboxKey'] === `${expectedEventId}#${expectedSeq}`;
  }

  private buildLegacySnapshotSeqIndex(snapshots: readonly unknown[]): Map<number, number[]> {
    const index = new Map<number, number[]>();
    for (let i = 0; i < snapshots.length; i += 1) {
      const raw = snapshots[i];
      if (!raw || typeof raw !== 'object') {
        continue;
      }
      const rawSeq = this.readValidPositiveIntSeq((raw as Record<string, unknown>)['seq']);
      if (rawSeq === null) {
        continue;
      }
      let bucket = index.get(rawSeq);
      if (!bucket) {
        bucket = [];
        index.set(rawSeq, bucket);
      }
      bucket.push(i);
    }
    return index;
  }

  private findAuthoritativeLegacySnapshot(
    eventId: string,
    ledger: GlobalEventClosureDoc,
    targetSeq: number,
    seqIndex?: ReadonlyMap<number, readonly number[]>,
  ): GlobalEventRevisionSnapshot | null {
    const snapshots = ledger.revisionSnapshots;
    if (!Array.isArray(snapshots) || snapshots.length === 0) {
      return null;
    }
    const seq = this.readValidPositiveIntSeq(targetSeq);
    if (seq === null || this.isSeqDefinitivelyAbandonedInLedger(ledger, seq)) {
      return null;
    }
    if (this.isSeqCoarselyAbandonedInLedger(ledger, seq)) {
      const rawLiveCommitted = (ledger as unknown as Record<string, unknown>)['liveCommittedSeq'];
      const hasPersistedLiveCommitted = rawLiveCommitted !== undefined && rawLiveCommitted !== null;
      const liveCommittedSeq = this.readNonNegativeIntCounter(ledger.liveCommittedSeq) ?? 0;
      if (hasPersistedLiveCommitted && seq > liveCommittedSeq) {
        return null;
      }
    }
    const compactedThrough = this.readNonNegativeIntCounter(ledger.outboxCompactedThroughSeq) ?? 0;
    if (seq <= compactedThrough) {
      return null;
    }
    const ledgerSeq = this.readValidLiveRevisionSeq(ledger);
    if (ledgerSeq >= 1 && seq > ledgerSeq) {
      return null;
    }
    const tipFp =
      typeof ledger.contentFingerprint === 'string' && ledger.contentFingerprint.length > 0
        ? ledger.contentFingerprint
        : null;
    const readRawSeq = (raw: unknown): number | null => {
      if (!raw || typeof raw !== 'object') {
        return null;
      }
      return this.readValidPositiveIntSeq((raw as Record<string, unknown>)['seq']);
    };
    const tryCandidateAt = (idx: number): GlobalEventRevisionSnapshot | null => {
      const parsed = this.parseValidLegacyRevisionSnapshot(snapshots[idx], eventId);
      if (!parsed || parsed.seq !== seq) {
        return null;
      }
      if (seq === ledgerSeq && tipFp !== null && parsed.fingerprint !== tipFp) {
        return null;
      }
      return this.doesOutboxPayloadMatchFingerprint(parsed.event, parsed.fingerprint)
        ? parsed
        : null;
    };
    if (seqIndex !== undefined) {
      const candidates = seqIndex.get(seq);
      if (!candidates || candidates.length === 0) {
        return null;
      }
      for (const idx of candidates) {
        const hit = tryCandidateAt(idx);
        if (hit) {
          return hit;
        }
      }
      return null;
    }
    for (let i = 0; i < snapshots.length; i += 1) {
      if (readRawSeq(snapshots[i]) !== seq) {
        continue;
      }
      const hit = tryCandidateAt(i);
      if (hit) {
        return hit;
      }
    }
    return null;
  }

  private evaluateCommittedOutboxOwnership(
    eventId: string,
    ledger: GlobalEventClosureDoc,
    row: unknown,
    rSeq: number,
    ctx: {
      ledgerSeq: number;
      liveCommittedSeq: number;
      hasPersistedLiveCommitted: boolean;
      legacySnapshotFingerprints: ReadonlyMap<number, string>;
    },
  ): 'ok' | 'abandoned' | 'reject' {
    if (this.isSeqDefinitivelyAbandonedInLedger(ledger, rSeq)) {
      return 'abandoned';
    }
    const coarseAbandoned = this.isSeqCoarselyAbandonedInLedger(ledger, rSeq);
    const legacyFp = ctx.legacySnapshotFingerprints.get(rSeq);
    const hasAuthoritativeLegacy = legacyFp !== undefined;
    const failVerdict: 'abandoned' | 'reject' =
      coarseAbandoned && !hasAuthoritativeLegacy ? 'abandoned' : 'reject';
    if (!this.isValidCommittedOutboxRow(row, eventId, rSeq)) {
      return failVerdict;
    }
    if (ctx.ledgerSeq >= 1 && rSeq > ctx.ledgerSeq) {
      return 'reject';
    }
    if (ctx.hasPersistedLiveCommitted && rSeq > ctx.liveCommittedSeq) {
      if (!legacyFp || row.fingerprint !== legacyFp) {
        return failVerdict;
      }
    } else if (legacyFp !== undefined && row.fingerprint !== legacyFp) {
      return failVerdict;
    }
    if (
      rSeq === ctx.ledgerSeq &&
      typeof ledger.contentFingerprint === 'string' &&
      ledger.contentFingerprint.length > 0 &&
      row.fingerprint !== ledger.contentFingerprint
    ) {
      return failVerdict;
    }
    if (
      typeof row.fingerprint !== 'string' ||
      row.fingerprint.length === 0 ||
      !this.doesOutboxPayloadMatchFingerprint(row.event, row.fingerprint)
    ) {
      return failVerdict;
    }
    return 'ok';
  }

  private async findAvailableOutboxSeqForStaging(
    eventId: string,
    startSeq: number,
    expectedFingerprint: string,
    ledger?: GlobalEventClosureDoc,
  ): Promise<{ seq: number; available: boolean }> {
    const advancePastLedgerAbandoned = (s: number): number => {
      if (!ledger) {
        return s;
      }
      let cur = s;
      const rawList = Array.isArray(ledger.abandonedSeqs) ? ledger.abandonedSeqs : null;
      const validCount = rawList
        ? rawList.filter((x) => this.readValidPositiveIntSeq(x) !== null).length
        : 0;
      const overflowThrough =
        this.readNonNegativeIntCounter(ledger.abandonedSeqsOverflowThroughSeq) ?? 0;
      const lastAbandoned = this.readNonNegativeIntCounter(ledger.lastAbandonedSeq) ?? 0;
      const committedSeq = this.readNonNegativeIntCounter(ledger.liveCommittedSeq) ?? -1;
      if (this.isSeqAbandonedInLedger(ledger, cur)) {
        if (validCount > 0 || overflowThrough > 0) {
          if (overflowThrough >= cur) {
            cur =
              committedSeq >= cur && committedSeq <= overflowThrough
                ? committedSeq
                : overflowThrough + 1;
          }
        } else if (lastAbandoned >= cur) {
          cur =
            committedSeq >= cur && committedSeq <= lastAbandoned ? committedSeq : lastAbandoned + 1;
        }
      }
      for (let step = 0; step < validCount + 2; step++) {
        if (this.isSeqAbandonedInLedger(ledger, cur)) {
          cur += 1;
        } else {
          break;
        }
      }
      return cur;
    };
    const isSelfMatchingRow = (row: unknown, seq: number): boolean =>
      (this.isValidStagingOutboxRow(row, eventId, seq) ||
        this.isValidCommittedOutboxRow(row, eventId, seq)) &&
      row.fingerprint === expectedFingerprint &&
      this.doesOutboxPayloadMatchFingerprint(row.event, expectedFingerprint);

    let seq = advancePastLedgerAbandoned(startSeq);
    if (!this.outboxRepo || typeof this.outboxRepo.findOne !== 'function') {
      return { seq, available: true };
    }
    const firstRow = await this.outboxRepo.findOne(
      { outboxKey: `${eventId}#${seq}` } as Partial<GlobalEventFoldOutboxDoc> &
        Record<string, unknown>,
      { lean: true },
    );
    if (!firstRow) {
      return { seq, available: true };
    }
    if (isSelfMatchingRow(firstRow, seq)) {
      return { seq, available: true };
    }
    if (!this.isValidAbandonedOutboxRow(firstRow, eventId, seq)) {
      return { seq, available: false };
    }
    seq = advancePastLedgerAbandoned(seq + 1);
    const canPageOutbox = typeof this.outboxRepo.find === 'function';
    const PAGE_SIZE = 256;
    let needPage = canPageOutbox;
    let singleConfirmStreak = 0;
    while (seq < Number.MAX_SAFE_INTEGER) {
      if (needPage && canPageOutbox) {
        needPage = false;
        singleConfirmStreak = 0;
        while (seq < Number.MAX_SAFE_INTEGER) {
          const pageStartSeq = seq;
          const rows = await this.outboxRepo.find!(
            { eventId, seq: { $gt: seq - 1 } } as unknown as Partial<GlobalEventFoldOutboxDoc> &
              Record<string, unknown>,
            {
              sort: { seq: 1 },
              limit: PAGE_SIZE,
              projection: { outboxKey: 1, eventId: 1, seq: 1, status: 1, fingerprint: 1 },
              lean: true,
            },
          );
          if (!Array.isArray(rows) || rows.length === 0) {
            break;
          }
          let stoppedOnGapOrNonAbandoned = false;
          for (const row of rows) {
            const rowSeq = row ? this.readValidPositiveIntSeq(row.seq) : null;
            if (rowSeq === null || rowSeq < seq) {
              continue;
            }
            if (rowSeq > seq) {
              stoppedOnGapOrNonAbandoned = true;
              break;
            }
            if (this.isValidAbandonedOutboxRow(row, eventId, seq)) {
              const nextSeq = advancePastLedgerAbandoned(seq + 1);
              seq = nextSeq > seq ? nextSeq : seq + 1;
              continue;
            }
            stoppedOnGapOrNonAbandoned = true;
            break;
          }
          if (stoppedOnGapOrNonAbandoned || rows.length < PAGE_SIZE || seq <= pageStartSeq) {
            break;
          }
        }
      }
      const checkRow = await this.outboxRepo.findOne(
        { outboxKey: `${eventId}#${seq}` } as Partial<GlobalEventFoldOutboxDoc> &
          Record<string, unknown>,
        { lean: true },
      );
      if (!checkRow) {
        if (ledger && this.isSeqAbandonedInLedger(ledger, seq)) {
          const nextSeq = advancePastLedgerAbandoned(seq + 1);
          seq = nextSeq > seq ? nextSeq : seq + 1;
          singleConfirmStreak += 1;
          if (canPageOutbox && singleConfirmStreak > 4) {
            needPage = true;
          }
          continue;
        }
        return { seq, available: true };
      }
      if (isSelfMatchingRow(checkRow, seq)) {
        return { seq, available: true };
      }
      if (this.isValidAbandonedOutboxRow(checkRow, eventId, seq)) {
        const nextSeq = advancePastLedgerAbandoned(seq + 1);
        seq = nextSeq > seq ? nextSeq : seq + 1;
        singleConfirmStreak += 1;
        if (canPageOutbox && singleConfirmStreak > 4) {
          needPage = true;
        }
        continue;
      }
      return { seq, available: false };
    }
    return { seq, available: false };
  }

  private async isOutboxSlotAvailableForStaging(
    eventId: string,
    seq: number,
    expectedFingerprint: string,
  ): Promise<boolean> {
    if (!this.outboxRepo || typeof this.outboxRepo.findOne !== 'function') {
      return true;
    }
    const outboxKey = `${eventId}#${seq}`;
    const existingRow = await this.outboxRepo.findOne(
      { outboxKey } as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
      { lean: true },
    );
    if (!existingRow) {
      return true;
    }
    return (
      (this.isValidStagingOutboxRow(existingRow, eventId, seq) ||
        this.isValidCommittedOutboxRow(existingRow, eventId, seq)) &&
      existingRow.fingerprint === expectedFingerprint &&
      this.doesOutboxPayloadMatchFingerprint(existingRow.event, expectedFingerprint)
    );
  }

  private hasSameSubstantiveContent(
    existing: GlobalEventDoc,
    next: Partial<GlobalEventDoc>,
  ): boolean {
    try {
      return this.canonicalSubstantiveJson(existing) === this.canonicalSubstantiveJson(next);
    } catch {
      return false;
    }
  }

  private async stageOutboxRow(
    event: GlobalEvent,
    doc: Partial<GlobalEventDoc>,
    seq: number,
    fingerprint: string,
    ingestedMs: number | null,
    status: 'staging' | 'committed' = 'staging',
  ): Promise<void> {
    if (!this.outboxRepo || typeof this.outboxRepo.create !== 'function') {
      return;
    }
    const snap = this.buildRevisionSnapshot(event, doc, seq, fingerprint, ingestedMs);
    const outboxKey = `${event.id}#${seq}`;
    const nextAttemptAt = new Date();
    const outboxPayload = {
      outboxKey,
      eventId: event.id,
      seq,
      fingerprint: snap.fingerprint,
      emitTs: snap.emitTs,
      event: snap.event,
      status,
      attemptCount: 0,
      nextAttemptAt,
    };
    const payloadBytes = this.computeOutboxRowPayloadBytes(outboxPayload);
    try {
      await this.outboxRepo.create({
        ...outboxPayload,
        payloadBytes,
      });
    } catch (err) {
      const errCode = (err as { code?: unknown } | null)?.code;
      const isDuplicate = errCode === 11000 || /E11000|duplicate key/i.test(String(err));
      if (!isDuplicate) {
        if (typeof this.outboxRepo.findOne === 'function') {
          const persisted = await this.outboxRepo
            .findOne({ outboxKey } as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>, {
              lean: true,
            })
            .catch(() => null);
          const matchesPersisted =
            status === 'committed'
              ? this.isValidCommittedOutboxRow(persisted, event.id, seq)
              : this.isValidStagingOutboxRow(persisted, event.id, seq) ||
                this.isValidCommittedOutboxRow(persisted, event.id, seq);
          if (
            matchesPersisted &&
            persisted &&
            persisted.fingerprint === snap.fingerprint &&
            this.doesOutboxPayloadMatchFingerprint(persisted.event, snap.fingerprint)
          ) {
            return;
          }
        }
        throw err;
      }
      if (typeof this.outboxRepo.findOne !== 'function') {
        throw new OutboxCollisionError(
          `Outbox sequence collision at ${outboxKey}: cannot verify existing row`,
        );
      }
      const existingRow: GlobalEventFoldOutboxDoc | null = await this.outboxRepo.findOne(
        { outboxKey } as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
        { lean: true },
      );
      if (status === 'committed') {
        if (this.isValidCommittedOutboxRow(existingRow, event.id, seq)) {
          if (
            existingRow.fingerprint === snap.fingerprint &&
            this.doesOutboxPayloadMatchFingerprint(existingRow.event, snap.fingerprint)
          ) {
            return;
          }
          throw new OutboxCollisionError(
            `Outbox committed collision at ${outboxKey}: fingerprint or payload mismatch`,
          );
        }
        const stagingCand = existingRow as GlobalEventFoldOutboxDoc | null;
        if (
          stagingCand &&
          this.isValidStagingOutboxRow(stagingCand, event.id, seq) &&
          stagingCand.fingerprint === snap.fingerprint &&
          this.doesOutboxPayloadMatchFingerprint(stagingCand.event, snap.fingerprint)
        ) {
          if (typeof this.outboxRepo.updateMany !== 'function') {
            throw new Error(
              `Cannot promote existing staging outbox row ${outboxKey}: updateMany unavailable`,
            );
          }
          const modified = await this.outboxRepo.updateMany(
            this.buildValidStagingPromotionFilter(
              event.id,
              seq,
              snap.fingerprint,
              this.buildStagingRowCasBinding(stagingCand),
            ) as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
            { status: 'committed', nextAttemptAt: new Date() },
          );
          if (modified === 0) {
            const fresh = await this.outboxRepo.findOne(
              { outboxKey } as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
              { lean: true },
            );
            if (
              !this.isValidCommittedOutboxRow(fresh, event.id, seq) ||
              fresh.fingerprint !== snap.fingerprint ||
              !this.doesOutboxPayloadMatchFingerprint(fresh.event, snap.fingerprint)
            ) {
              throw new OutboxCollisionError(
                `Failed to establish committed outbox row ${outboxKey} from staging`,
              );
            }
          }
          return;
        }
        throw new OutboxCollisionError(
          `Outbox sequence collision at ${outboxKey}: incompatible existing row`,
        );
      }
      if (
        (this.isValidStagingOutboxRow(existingRow, event.id, seq) ||
          this.isValidCommittedOutboxRow(existingRow, event.id, seq)) &&
        existingRow.fingerprint === snap.fingerprint &&
        this.doesOutboxPayloadMatchFingerprint(existingRow.event, snap.fingerprint)
      ) {
        return;
      }
      if (
        existingRow &&
        this.isValidAbandonedOutboxRow(existingRow, event.id, seq) &&
        this.closureRepo &&
        typeof this.closureRepo.findOne === 'function'
      ) {
        const freshLedger = await this.closureRepo.findOne(
          { eventId: event.id } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
          { lean: true },
        );
        if (
          freshLedger &&
          (this.isSeqAbandonedInLedger(freshLedger, seq) ||
            this.readValidLiveRevisionSeq(freshLedger) > seq ||
            (this.readNonNegativeIntCounter(freshLedger.outboxCompactedThroughSeq) ?? 0) >= seq ||
            (this.readNonNegativeIntCounter(freshLedger.foldPublishedSeq) ?? 0) >= seq)
        ) {
          return;
        }
      }
      throw new OutboxCollisionError(
        `Outbox sequence collision at ${outboxKey}: existing row does not match allocated revision`,
      );
    }
  }

  private async ensureCommittedStagingOutboxPromoted(
    eventId: string,
    committedSeq: number,
    ledger: GlobalEventClosureDoc | null,
  ): Promise<void> {
    if (committedSeq <= 0) return;
    const published = ledger ? this.readNonNegativeIntCounter(ledger.foldPublishedSeq) : null;
    const compacted = ledger
      ? this.readNonNegativeIntCounter(ledger.outboxCompactedThroughSeq)
      : null;
    if (
      ledger &&
      ((published !== null && published >= committedSeq) ||
        (compacted !== null && compacted >= committedSeq) ||
        this.isSeqAbandonedInLedger(ledger, committedSeq))
    ) {
      return;
    }
    if (!this.outboxRepo || typeof this.outboxRepo.updateMany !== 'function') {
      return;
    }
    const outboxKey = `${eventId}#${committedSeq}`;
    const expectedFp =
      ledger &&
      this.readValidLiveRevisionSeq(ledger) === committedSeq &&
      typeof ledger.contentFingerprint === 'string' &&
      ledger.contentFingerprint.length > 0
        ? ledger.contentFingerprint
        : undefined;
    const legacyForCommitted = ledger
      ? this.findAuthoritativeLegacySnapshot(eventId, ledger, committedSeq)
      : null;
    const effectiveExpectedFp = expectedFp ?? legacyForCommitted?.fingerprint;
    if (typeof this.outboxRepo.findOne === 'function') {
      const preRow = await this.outboxRepo.findOne(
        { outboxKey } as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
        { lean: true },
      );
      if (!preRow || preRow.status === 'abandoned') {
        return;
      }
      if (preRow.status === 'committed') {
        const checkFp =
          effectiveExpectedFp ?? (typeof preRow.fingerprint === 'string' ? preRow.fingerprint : '');
        if (
          !this.isValidCommittedOutboxRow(preRow, eventId, committedSeq) ||
          typeof preRow.fingerprint !== 'string' ||
          preRow.fingerprint.length === 0 ||
          (effectiveExpectedFp !== undefined && preRow.fingerprint !== effectiveExpectedFp) ||
          checkFp.length === 0 ||
          !this.doesOutboxPayloadMatchFingerprint(preRow.event, checkFp)
        ) {
          throw new Error(
            `Cannot advance post-TTL event ${eventId} past unpromoted committed revision ${committedSeq}`,
          );
        }
        return;
      }
      if (preRow.status !== 'staging') {
        throw new Error(
          `Cannot advance post-TTL event ${eventId} past unpromoted committed revision ${committedSeq}`,
        );
      }
      const targetFp =
        effectiveExpectedFp ?? (typeof preRow.fingerprint === 'string' ? preRow.fingerprint : '');
      if (
        !this.isValidStagingOutboxRow(preRow, eventId, committedSeq) ||
        targetFp.length === 0 ||
        preRow.fingerprint !== targetFp ||
        !this.doesOutboxPayloadMatchFingerprint(preRow.event, targetFp)
      ) {
        throw new Error(
          `Cannot advance post-TTL event ${eventId} past unpromoted committed revision ${committedSeq}`,
        );
      }
      await this.outboxRepo.updateMany(
        this.buildValidStagingPromotionFilter(
          eventId,
          committedSeq,
          targetFp,
          this.buildStagingRowCasBinding(preRow),
        ) as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
        { status: 'committed', nextAttemptAt: new Date() },
      );
    } else {
      await this.outboxRepo.updateMany(
        this.buildValidStagingPromotionFilter(
          eventId,
          committedSeq,
          effectiveExpectedFp,
        ) as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
        { status: 'committed', nextAttemptAt: new Date() },
      );
    }
    if (typeof this.outboxRepo.findOne === 'function') {
      const row = await this.outboxRepo.findOne(
        { outboxKey } as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
        { lean: true },
      );
      const verifyFp =
        effectiveExpectedFp ?? (row && typeof row.fingerprint === 'string' ? row.fingerprint : '');
      if (
        row &&
        (row.status === 'staging' ||
          (row.status === 'committed' &&
            (!this.isValidCommittedOutboxRow(row, eventId, committedSeq) ||
              typeof row.fingerprint !== 'string' ||
              row.fingerprint.length === 0 ||
              (effectiveExpectedFp !== undefined && row.fingerprint !== effectiveExpectedFp) ||
              verifyFp.length === 0 ||
              !this.doesOutboxPayloadMatchFingerprint(row.event, verifyFp))) ||
          (row.status !== 'committed' && row.status !== 'abandoned'))
      ) {
        throw new Error(
          `Cannot advance post-TTL event ${eventId} past unpromoted committed revision ${committedSeq}`,
        );
      }
    }
  }

  private async tryAbandonStaleUnappliedClosingTip(
    eventId: string,
    ledger: GlobalEventClosureDoc | null,
    liveSeq: number,
    liveClosed: boolean,
    nowMs: number,
  ): Promise<boolean> {
    if (!ledger || ledger.closed !== true || liveClosed) {
      return false;
    }
    const tipSeq = this.readValidLiveRevisionSeq(ledger);
    const committed = this.readNonNegativeIntCounter(ledger.liveCommittedSeq);
    if (tipSeq <= liveSeq || (committed !== null && committed >= tipSeq)) {
      return false;
    }
    const tipKey = `${eventId}#${tipSeq}`;
    const tipRow: GlobalEventFoldOutboxDoc | null =
      this.outboxRepo && typeof this.outboxRepo.findOne === 'function'
        ? await this.outboxRepo.findOne(
            { outboxKey: tipKey } as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
            { lean: true },
          )
        : null;
    const rawTipRow: unknown = tipRow;
    if (tipRow && this.isValidCommittedOutboxRow(rawTipRow, eventId, tipSeq)) {
      return false;
    }
    const tipRefMs =
      (tipRow
        ? (this.toComparableMs(tipRow.createdAt) ?? this.readFiniteBsonNumber(tipRow.emitTs))
        : null) ??
      this.toComparableMs(ledger.contentPersistedAt ?? ledger.closedAt ?? ledger.createdAt) ??
      nowMs;
    if (nowMs - tipRefMs <= 60_000) {
      return false;
    }
    const abandonRes = await this.claimDurableAbandonment(eventId, tipSeq, {
      keepUncommittedTipUntilTombstone: true,
    });
    if (abandonRes === 'committed') {
      return false;
    }
    const tombstoneRes = await this.ensureAbandonedOutboxTombstone(eventId, tipSeq, nowMs).catch(
      () => 'conflict' as const,
    );
    if (tombstoneRes !== 'conflict') {
      await this.clearUncommittedTipFlag(eventId, tipSeq);
    }
    return true;
  }

  private async claimDurableLiveCommit(
    eventId: string,
    seq: number,
    options?: {
      closed?: boolean;
      committedClosedHint?: boolean;
      contentFingerprint?: string;
      requireTipOwnership?: boolean;
      allowSupersededUncommittedLive?: boolean;
      fastUncontestedFreshSeq1?: boolean;
    },
  ): Promise<
    'claimed' | 'already_committed' | 'abandoned_lost' | 'superseded_lost' | 'deferred_closing_tip'
  > {
    if (!this.closureRepo || typeof this.closureRepo.findOne !== 'function') {
      return 'already_committed';
    }
    const ownershipCheck = {
      closed: options?.closed,
      contentFingerprint: options?.contentFingerprint,
    };
    const fastClosed = options?.closed ?? options?.committedClosedHint;
    if (
      seq === 1 &&
      options?.fastUncontestedFreshSeq1 === true &&
      typeof fastClosed === 'boolean' &&
      !options?.requireTipOwnership &&
      typeof this.closureRepo.updateMany === 'function'
    ) {
      const fastFilter: Record<string, unknown> = {
        eventId,
        closed: fastClosed ? true : { $ne: true },
        ...(options.contentFingerprint !== undefined
          ? { contentFingerprint: options.contentFingerprint }
          : {}),
      };
      const fastExprs: Array<Record<string, unknown>> = [];
      this.applyCasCounterCondition(fastFilter, fastExprs, 'revisionSeq', 1, 1, 1);
      this.applyCasCounterCondition(fastFilter, fastExprs, 'liveCommittedSeq', 0, 0);
      this.applyCasCounterCondition(fastFilter, fastExprs, 'lastAbandonedSeq', 0, 0);
      this.applyCasCounterCondition(fastFilter, fastExprs, 'outboxCompactedThroughSeq', 0, 0);
      this.applyCasCounterCondition(fastFilter, fastExprs, 'abandonedCount', 0, 0);
      this.attachCasExprs(fastFilter, fastExprs);
      const fastModified = await this.closureRepo.updateMany(
        fastFilter as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
        {
          liveCommittedSeq: 1,
          hasUncommittedTip: false,
          committedClosed: fastClosed,
        },
      );
      if (fastModified > 0) return 'claimed';
    }
    for (let attempt = 0; attempt < 6; attempt++) {
      const ledger = await this.closureRepo.findOne(
        { eventId } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
        { lean: true },
      );
      if (!ledger) return 'already_committed';
      const parsedAbandoned = this.readNonNegativeIntCounter(ledger.lastAbandonedSeq);
      const parsedCompacted = this.readNonNegativeIntCounter(ledger.outboxCompactedThroughSeq);
      const parsedCommitted = this.readNonNegativeIntCounter(ledger.liveCommittedSeq);
      const parsedLedgerSeq = this.readValidLiveRevisionSeq(ledger);
      if (
        this.isSeqAbandonedInLedger(ledger, seq) ||
        (parsedCompacted !== null && parsedCompacted >= seq)
      ) {
        return 'abandoned_lost';
      }
      if (parsedCommitted !== null && parsedCommitted > seq) {
        return 'superseded_lost';
      }
      const commitIsClosed =
        options?.closed === true ||
        options?.committedClosedHint === true ||
        (options?.closed === undefined &&
          options?.committedClosedHint === undefined &&
          parsedLedgerSeq === seq &&
          ledger.closed === true);
      if (parsedCommitted !== null && parsedCommitted === seq) {
        if (options?.requireTipOwnership) {
          if (this.isSupersededByCurrentLedger(ledger, seq, ownershipCheck)) {
            return 'superseded_lost';
          }
        } else if (
          parsedLedgerSeq === seq &&
          this.isSupersededByCurrentLedger(ledger, seq, ownershipCheck)
        ) {
          return 'superseded_lost';
        }
        if (commitIsClosed && ledger.committedClosed !== true) {
          try {
            if (typeof this.closureRepo.updateMany === 'function') {
              await this.closureRepo.updateMany(
                {
                  ...(ledger._id !== undefined ? { _id: ledger._id } : { eventId }),
                  liveCommittedSeq: seq,
                  committedClosed: { $ne: true },
                } as unknown as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
                { committedClosed: true },
              );
            } else {
              const repairId =
                ledger._id?.toString() ??
                ((ledger as unknown as Record<string, unknown>)['id'] as string | undefined);
              if (repairId && typeof this.closureRepo.updateById === 'function') {
                await this.closureRepo.updateById(repairId, { committedClosed: true });
              }
            }
          } catch (repairErr) {
            this.logger.warn(
              `Failed to repair committedClosed for ${eventId}#${seq}: ${repairErr}`,
            );
          }
        }
        return 'already_committed';
      }
      if (
        options?.allowSupersededUncommittedLive === true &&
        parsedLedgerSeq > seq &&
        (parsedCommitted === null || parsedCommitted < seq) &&
        ledger.closed === true &&
        options?.closed === false
      ) {
        return 'deferred_closing_tip';
      }
      const allowSupersededRecovery =
        options?.allowSupersededUncommittedLive === true &&
        parsedLedgerSeq > seq &&
        (parsedCommitted === null || parsedCommitted < seq) &&
        !(ledger.closed === true && options?.closed === false);
      if (
        !allowSupersededRecovery &&
        (parsedLedgerSeq !== seq || this.isSupersededByCurrentLedger(ledger, seq, ownershipCheck))
      ) {
        return 'superseded_lost';
      }
      const committedClosedPatch = commitIsClosed
        ? { committedClosed: true }
        : ledger.committedClosed === true
          ? {}
          : { committedClosed: false };
      if (typeof this.closureRepo.updateMany === 'function') {
        const parsedAbandonedCount = this.readNonNegativeIntCounter(ledger.abandonedCount);
        const condFilter: Record<string, unknown> = {
          ...(ledger._id !== undefined ? { _id: ledger._id } : { eventId }),
          ...(options?.closed === false ? { closed: { $ne: true } } : {}),
          ...(allowSupersededRecovery
            ? {}
            : { contentFingerprint: ledger.contentFingerprint ?? null }),
        };
        const malformedExprs: Array<Record<string, unknown>> = [];
        this.applyCasCounterCondition(
          condFilter,
          malformedExprs,
          'revisionSeq',
          ledger.revisionSeq,
          parsedLedgerSeq >= 1 ? parsedLedgerSeq : null,
          1,
        );
        this.applyCasCounterCondition(
          condFilter,
          malformedExprs,
          'liveCommittedSeq',
          ledger.liveCommittedSeq,
          parsedCommitted,
        );
        this.applyCasCounterCondition(
          condFilter,
          malformedExprs,
          'lastAbandonedSeq',
          ledger.lastAbandonedSeq,
          parsedAbandoned,
        );
        this.applyCasCounterCondition(
          condFilter,
          malformedExprs,
          'outboxCompactedThroughSeq',
          ledger.outboxCompactedThroughSeq,
          parsedCompacted,
        );
        this.applyCasCounterCondition(
          condFilter,
          malformedExprs,
          'abandonedCount',
          ledger.abandonedCount,
          parsedAbandonedCount,
        );
        this.attachCasExprs(condFilter, malformedExprs);
        const modified = await this.closureRepo.updateMany(
          condFilter as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
          parsedLedgerSeq === seq
            ? { liveCommittedSeq: seq, hasUncommittedTip: false, ...committedClosedPatch }
            : { liveCommittedSeq: seq, ...committedClosedPatch },
        );
        if (modified > 0) return 'claimed';
        continue;
      }
      const tombId =
        ledger._id?.toString() ??
        ((ledger as unknown as Record<string, unknown>)['id'] as string | undefined);
      if (tombId && typeof this.closureRepo.updateById === 'function') {
        await this.closureRepo.updateById(
          tombId,
          parsedLedgerSeq === seq
            ? { liveCommittedSeq: seq, hasUncommittedTip: false, ...committedClosedPatch }
            : { liveCommittedSeq: seq, ...committedClosedPatch },
        );
      }
      return 'claimed';
    }
    throw new Error(`Exhausted CAS retries claiming liveCommittedSeq for ${eventId}#${seq}`);
  }

  private async markRevisionLiveCommitted(
    eventId: string,
    revisionSeq: number,
    options?: {
      requireOutbox?: boolean;
      verifyLiveOwnership?: boolean;
      requireTipOwnership?: boolean;
      expectUnclosed?: boolean;
      expectedFingerprint?: string;
      fastUncontestedFreshSeq1?: boolean;
      skipOutboxForAlreadyPublishedTip?: boolean;
    },
  ): Promise<'committed' | 'abandoned_lost' | 'superseded_lost'> {
    if (revisionSeq <= 0) return 'committed';
    let outboxConfirmed = false;
    const expectedFp =
      typeof options?.expectedFingerprint === 'string' && options.expectedFingerprint.length > 0
        ? options.expectedFingerprint
        : undefined;
    const committedClosedHint =
      options?.expectUnclosed === false
        ? true
        : options?.expectUnclosed === true
          ? false
          : undefined;
    const ownershipCheck = {
      closed: options?.expectUnclosed === true ? false : undefined,
      contentFingerprint: expectedFp,
    };
    const outboxKey = `${eventId}#${revisionSeq}`;
    let preRow: GlobalEventFoldOutboxDoc | null = null;
    if (
      options?.skipOutboxForAlreadyPublishedTip !== true &&
      this.outboxRepo &&
      typeof this.outboxRepo.updateMany === 'function' &&
      typeof this.outboxRepo.findOne === 'function'
    ) {
      preRow = await this.outboxRepo.findOne(
        { outboxKey } as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
        { lean: true },
      );
      if (preRow && preRow.status === 'abandoned') {
        return 'abandoned_lost';
      }
      if (preRow && preRow.status === 'committed') {
        if (
          !this.isValidCommittedOutboxRow(preRow, eventId, revisionSeq) ||
          (expectedFp !== undefined &&
            (preRow.fingerprint !== expectedFp ||
              !this.doesOutboxPayloadMatchFingerprint(preRow.event, expectedFp)))
        ) {
          throw new Error(`Invalid or mismatched committed outbox row ${outboxKey}`);
        }
      } else if (preRow && preRow.status === 'staging') {
        if (
          !this.isValidStagingOutboxRow(preRow, eventId, revisionSeq) ||
          (expectedFp !== undefined &&
            (preRow.fingerprint !== expectedFp ||
              !this.doesOutboxPayloadMatchFingerprint(preRow.event, expectedFp)))
        ) {
          throw new Error(`Invalid or mismatched staging outbox row ${outboxKey}`);
        }
      } else if (preRow) {
        throw new Error(`Invalid or mismatched outbox row ${outboxKey}`);
      }
      if (
        options?.requireOutbox === true &&
        !options?.requireTipOwnership &&
        preRow &&
        preRow.status === 'committed'
      ) {
        outboxConfirmed = true;
      } else if (options?.requireOutbox === true && !options?.requireTipOwnership && !preRow) {
        const preLedger =
          this.closureRepo && typeof this.closureRepo.findOne === 'function'
            ? await this.closureRepo.findOne(
                { eventId } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
                { lean: true },
              )
            : null;
        if (!preLedger) {
          throw new Error(`Cannot verify durable outbox commitment for ${outboxKey}`);
        }
        const isAbandoned = this.isSeqAbandonedInLedger(preLedger, revisionSeq);
        const parsedPublished = this.readNonNegativeIntCounter(preLedger.foldPublishedSeq);
        const parsedCompacted = this.readNonNegativeIntCounter(preLedger.outboxCompactedThroughSeq);
        const parsedCommitted = this.readNonNegativeIntCounter(preLedger.liveCommittedSeq);
        const isPublishedAndNotAbandoned =
          !isAbandoned &&
          parsedPublished !== null &&
          parsedCompacted !== null &&
          parsedPublished >= revisionSeq &&
          (parsedCompacted < revisionSeq ||
            (parsedCommitted !== null && parsedCommitted === revisionSeq));
        if (isPublishedAndNotAbandoned) {
          outboxConfirmed = true;
        } else {
          return 'abandoned_lost';
        }
      }
    }

    if (!outboxConfirmed) {
      const claimOutcome = await this.claimDurableLiveCommit(eventId, revisionSeq, {
        ...ownershipCheck,
        committedClosedHint,
        requireTipOwnership: options?.requireTipOwnership,
        ...(options?.fastUncontestedFreshSeq1 ? { fastUncontestedFreshSeq1: true } : {}),
      });
      if (claimOutcome === 'abandoned_lost') {
        return 'abandoned_lost';
      }
      if (claimOutcome === 'superseded_lost') {
        if (!options?.requireTipOwnership) {
          const abandonOutcome = await this.abandonStagingOutboxRowIfUncommitted(
            eventId,
            revisionSeq,
          );
          if (abandonOutcome !== 'committed') {
            return 'superseded_lost';
          }
          // Outbox sweep durably committed this revision before abandonment could claim it;
          // fall through to confirm/promote the outbox row and return 'committed'.
        } else {
          return 'superseded_lost';
        }
      }
      if (
        options?.skipOutboxForAlreadyPublishedTip !== true &&
        this.outboxRepo &&
        typeof this.outboxRepo.updateMany === 'function'
      ) {
        const hasOutboxFindOne = typeof this.outboxRepo.findOne === 'function';
        let modified = 0;
        if (!hasOutboxFindOne || (preRow && preRow.status === 'staging')) {
          const preRowCasBinding =
            preRow && preRow.status === 'staging'
              ? this.buildStagingRowCasBinding(preRow)
              : undefined;
          modified = await this.outboxRepo.updateMany(
            this.buildValidStagingPromotionFilter(
              eventId,
              revisionSeq,
              expectedFp,
              preRowCasBinding,
            ) as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
            { status: 'committed', nextAttemptAt: new Date() },
          );
        }
        if (modified > 0) {
          outboxConfirmed = true;
        } else if (typeof this.outboxRepo.findOne === 'function') {
          let row = await this.outboxRepo.findOne(
            { outboxKey } as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
            { lean: true },
          );
          const ledger =
            this.closureRepo && typeof this.closureRepo.findOne === 'function'
              ? await this.closureRepo.findOne(
                  { eventId } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
                  { lean: true },
                )
              : null;
          if (row && row.status === 'committed') {
            if (
              !this.isValidCommittedOutboxRow(row, eventId, revisionSeq) ||
              (expectedFp !== undefined &&
                (row.fingerprint !== expectedFp ||
                  !this.doesOutboxPayloadMatchFingerprint(row.event, expectedFp)))
            ) {
              throw new Error(`Invalid or mismatched committed outbox row ${outboxKey}`);
            }
            outboxConfirmed = true;
          } else if (row && row.status === 'abandoned') {
            return 'abandoned_lost';
          } else if (row && row.status === 'staging') {
            if (
              !this.isValidStagingOutboxRow(row, eventId, revisionSeq) ||
              (expectedFp !== undefined &&
                (row.fingerprint !== expectedFp ||
                  !this.doesOutboxPayloadMatchFingerprint(row.event, expectedFp)))
            ) {
              throw new Error(`Invalid or mismatched staging outbox row ${outboxKey}`);
            }
            const rowCasBinding = this.buildStagingRowCasBinding(row);
            const retried = await this.outboxRepo.updateMany(
              this.buildValidStagingPromotionFilter(
                eventId,
                revisionSeq,
                expectedFp,
                rowCasBinding,
              ) as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
              { status: 'committed', nextAttemptAt: new Date() },
            );
            if (retried > 0) {
              outboxConfirmed = true;
            } else {
              row = await this.outboxRepo.findOne(
                { outboxKey } as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
                { lean: true },
              );
              if (row && row.status === 'committed') {
                if (
                  !this.isValidCommittedOutboxRow(row, eventId, revisionSeq) ||
                  (expectedFp !== undefined &&
                    (row.fingerprint !== expectedFp ||
                      !this.doesOutboxPayloadMatchFingerprint(row.event, expectedFp)))
                ) {
                  throw new Error(`Invalid or mismatched committed outbox row ${outboxKey}`);
                }
                outboxConfirmed = true;
              } else if (row && row.status === 'abandoned') {
                return 'abandoned_lost';
              } else {
                throw new Error(
                  `Failed to promote outbox row ${outboxKey} from staging to committed`,
                );
              }
            }
          } else if (row) {
            throw new Error(`Invalid or mismatched outbox row ${outboxKey}`);
          } else if (!row) {
            if (ledger && this.isSeqAbandonedInLedger(ledger, revisionSeq)) {
              return 'abandoned_lost';
            }
            const parsedPublished = ledger
              ? this.readNonNegativeIntCounter(ledger.foldPublishedSeq)
              : null;
            const parsedCompacted = ledger
              ? this.readNonNegativeIntCounter(ledger.outboxCompactedThroughSeq)
              : null;
            const parsedCommitted = ledger
              ? this.readNonNegativeIntCounter(ledger.liveCommittedSeq)
              : null;
            if (
              ledger &&
              ((parsedPublished !== null &&
                parsedCompacted !== null &&
                parsedPublished >= revisionSeq &&
                parsedCompacted < revisionSeq) ||
                (parsedCompacted !== null &&
                  parsedCompacted >= revisionSeq &&
                  parsedCommitted !== null &&
                  parsedCommitted >= revisionSeq))
            ) {
              outboxConfirmed = true;
            } else if (options?.requireOutbox) {
              if (ledger) {
                return 'abandoned_lost';
              }
              throw new Error(`Cannot verify durable outbox commitment for ${outboxKey}`);
            }
          }
        }
      }
      return 'committed';
    }

    // Best-effort mirror sync when the outbox row is already durably committed or published.
    if (this.closureRepo && typeof this.closureRepo.findOne === 'function') {
      try {
        for (let attempt = 0; attempt < 6; attempt++) {
          const existing = await this.closureRepo.findOne(
            { eventId } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
            { lean: true },
          );
          if (!existing) return 'committed';
          const parsedPrevCommitted = this.readNonNegativeIntCounter(existing.liveCommittedSeq);
          const parsedExistingSeq = this.readValidLiveRevisionSeq(existing);
          const preRowClosed =
            preRow && this.isPlainDocumentObject(preRow.event)
              ? readEventLifecycleState({
                  timestamp: preRow.event['timestamp'],
                  ongoing:
                    typeof preRow.event['ongoing'] === 'boolean'
                      ? preRow.event['ongoing']
                      : undefined,
                  endTimestamp: preRow.event['endTimestamp'],
                  metadata: this.isPlainDocumentObject(preRow.event['metadata'])
                    ? (preRow.event['metadata'] as Record<string, unknown>)
                    : undefined,
                }).isClosed
              : false;
          const mirrorClosed =
            committedClosedHint === true ||
            preRowClosed ||
            (committedClosedHint === undefined &&
              parsedExistingSeq === revisionSeq &&
              existing.closed === true);
          if (parsedPrevCommitted !== null && parsedPrevCommitted >= revisionSeq) {
            const canRepairClosed =
              existing.committedClosed !== true &&
              ((parsedPrevCommitted === revisionSeq && mirrorClosed) ||
                (parsedExistingSeq === parsedPrevCommitted && existing.closed === true));
            if (canRepairClosed) {
              if (typeof this.closureRepo.updateMany === 'function') {
                const repairFilter: Record<string, unknown> = {
                  ...(existing._id !== undefined ? { _id: existing._id } : { eventId }),
                  committedClosed: { $ne: true },
                };
                const repairExprs: Array<Record<string, unknown>> = [];
                this.applyCasCounterCondition(
                  repairFilter,
                  repairExprs,
                  'liveCommittedSeq',
                  existing.liveCommittedSeq,
                  parsedPrevCommitted,
                );
                this.attachCasExprs(repairFilter, repairExprs);
                await this.closureRepo.updateMany(
                  repairFilter as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
                  { committedClosed: true },
                );
              } else {
                const repairId =
                  existing._id?.toString() ??
                  ((existing as unknown as Record<string, unknown>)['id'] as string | undefined);
                if (repairId && typeof this.closureRepo.updateById === 'function') {
                  await this.closureRepo.updateById(repairId, { committedClosed: true });
                }
              }
            }
            return 'committed';
          }
          const clearsUncommittedTip = parsedExistingSeq === revisionSeq;
          const mirrorClosedPatch = mirrorClosed
            ? { committedClosed: true }
            : existing.committedClosed === true
              ? {}
              : { committedClosed: false };
          const mirrorPatch: Partial<GlobalEventClosureDoc> = {
            liveCommittedSeq: revisionSeq,
            ...(clearsUncommittedTip ? { hasUncommittedTip: false } : {}),
            ...mirrorClosedPatch,
          };
          if (typeof this.closureRepo.updateMany === 'function') {
            const condFilter: Record<string, unknown> = {
              ...(existing._id !== undefined ? { _id: existing._id } : { eventId }),
              ...(mirrorClosedPatch.committedClosed === false
                ? { committedClosed: { $ne: true } }
                : {}),
            };
            const casExprs: Array<Record<string, unknown>> = [];
            this.applyCasCounterCondition(
              condFilter,
              casExprs,
              'liveCommittedSeq',
              existing.liveCommittedSeq,
              parsedPrevCommitted,
            );
            if (clearsUncommittedTip) {
              this.applyCasCounterCondition(
                condFilter,
                casExprs,
                'revisionSeq',
                existing.revisionSeq,
                parsedExistingSeq >= 1 ? parsedExistingSeq : null,
                1,
              );
            }
            this.attachCasExprs(condFilter, casExprs);
            const modified = await this.closureRepo.updateMany(
              condFilter as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
              mirrorPatch,
            );
            if (modified > 0) return 'committed';
            continue;
          }
          const tombId =
            existing._id?.toString() ??
            ((existing as unknown as Record<string, unknown>)['id'] as string | undefined);
          if (tombId && typeof this.closureRepo.updateById === 'function') {
            await this.closureRepo.updateById(tombId, mirrorPatch);
          }
          return 'committed';
        }
        this.logger.warn(
          `Exhausted CAS retries updating liveCommittedSeq for ${eventId}#${revisionSeq}; outbox row is already committed`,
        );
      } catch (err) {
        this.logger.warn(
          `Failed to sync liveCommittedSeq mirror for ${eventId}#${revisionSeq}: ${err}`,
        );
      }
    }
    return 'committed';
  }

  private async abandonStagingRevisionsBetween(
    eventId: string,
    fromSeqExclusive: number,
    toSeqExclusive: number,
    minExclusiveSeq = 0,
  ): Promise<void> {
    if (!this.outboxRepo || typeof this.outboxRepo.updateMany !== 'function') {
      return;
    }
    const startSeq = Math.max(fromSeqExclusive, minExclusiveSeq) + 1;
    for (let s = startSeq; s < toSeqExclusive; s += 1) {
      const abandonClaim = await this.claimDurableAbandonment(eventId, s);
      if (abandonClaim === 'committed') {
        continue;
      }
      const outboxKey = `${eventId}#${s}`;
      const modified = await this.outboxRepo.updateMany(
        { outboxKey, status: 'staging' } as Partial<GlobalEventFoldOutboxDoc> &
          Record<string, unknown>,
        {
          status: 'abandoned',
          event: {},
          payloadBytes: 2,
          fingerprint: ABANDONED_OUTBOX_FINGERPRINT,
          nextAttemptAt: new Date(),
        },
      );
      if (
        modified === 0 &&
        typeof this.outboxRepo.findOne === 'function' &&
        typeof this.outboxRepo.create === 'function'
      ) {
        const existingRow = await this.outboxRepo.findOne(
          { outboxKey } as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
          { lean: true },
        );
        if (!existingRow) {
          try {
            await this.outboxRepo.create({
              outboxKey,
              eventId,
              seq: s,
              fingerprint: ABANDONED_OUTBOX_FINGERPRINT,
              emitTs: Date.now(),
              event: {},
              payloadBytes: 2,
              status: 'abandoned',
              attemptCount: 0,
              nextAttemptAt: new Date(),
            });
          } catch (err) {
            const errCode = (err as { code?: unknown } | null)?.code;
            const isDuplicate = errCode === 11000 || /E11000|duplicate key/i.test(String(err));
            if (!isDuplicate) {
              throw err;
            }
          }
        }
      }
    }
  }

  private async compactOutboxIfNeeded(eventId: string, maxKeep: number): Promise<void> {
    if (
      !this.outboxRepo ||
      typeof this.outboxRepo.find !== 'function' ||
      typeof this.outboxRepo.deleteMany !== 'function' ||
      !this.closureRepo ||
      typeof this.closureRepo.findOne !== 'function'
    ) {
      return;
    }
    if (typeof this.closureRepo.updateMany !== 'function') {
      this.logger.warn(
        `Aborting outbox compaction for ${eventId}: closure repository lacks atomic updateMany CAS`,
      );
      return;
    }
    if (!this.foldJournalRepo || typeof this.foldJournalRepo.deleteMany !== 'function') {
      try {
        this.databaseService.registerModel('FoldJournal', FoldJournalModel);
      } catch {
        this.logger.debug('FoldJournal model already registered');
      }
      try {
        this.foldJournalRepo = this.databaseService.getRepository<FoldJournalEntry>('FoldJournal');
      } catch {
        this.foldJournalRepo = undefined;
      }
    }
    if (!this.foldJournalRepo || typeof this.foldJournalRepo.deleteMany !== 'function') {
      this.logger.warn(
        `Aborting outbox compaction for ${eventId}: FoldJournal repository unavailable to purge staged rows`,
      );
      return;
    }
    const pendingRows = await this.outboxRepo.find(
      {
        eventId,
        status: { $in: ['staging', 'committed'] },
      } as unknown as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
      {
        sort: { seq: 1 },
        limit: maxKeep + 500,
        projection: { _id: 1, eventId: 1, seq: 1, outboxKey: 1, status: 1 },
        lean: true,
      },
    );
    if (!Array.isArray(pendingRows) || pendingRows.length <= maxKeep) {
      return;
    }
    const validatedRows: Array<{ seq: number; outboxKey: string }> = [];
    for (const row of pendingRows) {
      const parsedSeq = row ? this.readValidPositiveIntSeq(row.seq) : null;
      if (
        !row ||
        row.eventId !== eventId ||
        parsedSeq === null ||
        typeof row.outboxKey !== 'string' ||
        row.outboxKey !== `${eventId}#${parsedSeq}` ||
        (row.status !== 'staging' && row.status !== 'committed')
      ) {
        this.logger.warn(
          `Aborting outbox compaction for ${eventId}: encountered malformed or mismatched outbox row`,
        );
        return;
      }
      validatedRows.push({ seq: parsedSeq, outboxKey: row.outboxKey });
    }
    validatedRows.sort((a, b) => a.seq - b.seq);
    const dropCount = validatedRows.length - maxKeep;
    const dropped = validatedRows.slice(0, dropCount);
    const maxDroppedSeq = dropped[dropped.length - 1]!.seq;

    // Phase 1: Fence active drainers WITHOUT advancing outboxCompactedThroughSeq until
    // unpublished staged Fold rows for the compacted range are durably purged.
    const compactionOwner = `compact:${this.instanceId}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
    const compactionExpiresAt = Date.now() + 5_000;
    let fenced = false;
    let fencedEpoch = 0;
    let prevCompactedSeq = 0;
    let prevCompactedRaw: unknown = 0;
    let prevCompactedParsed: number | null = 0;
    let nextCompactedSeq = 0;
    let fencedLedgerId: unknown;
    for (let attempt = 0; attempt < 8; attempt++) {
      const ledger = await this.closureRepo.findOne(
        { eventId } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
        { lean: true },
      );
      if (!ledger) return;
      const parsedCompacted = this.readNonNegativeIntCounter(ledger.outboxCompactedThroughSeq);
      const parsedEpoch = this.readNonNegativeIntCounter(ledger.drainLeaseEpoch);
      if (parsedCompacted === null || parsedEpoch === null) {
        this.logger.warn(
          `Aborting outbox compaction for ${eventId}: malformed compaction watermark or drain epoch`,
        );
        return;
      }
      const prevCompacted = parsedCompacted;
      const prevEpoch = parsedEpoch;
      const nextCompacted = Math.max(prevCompacted, maxDroppedSeq);
      const nextEpoch = prevEpoch + 1;
      const condFilter: Record<string, unknown> = {
        ...(ledger._id !== undefined ? { _id: ledger._id } : { eventId }),
      };
      const casExprs: Array<Record<string, unknown>> = [];
      this.applyCasCounterCondition(
        condFilter,
        casExprs,
        'outboxCompactedThroughSeq',
        ledger.outboxCompactedThroughSeq,
        parsedCompacted,
      );
      this.applyCasCounterCondition(
        condFilter,
        casExprs,
        'drainLeaseEpoch',
        ledger.drainLeaseEpoch,
        parsedEpoch,
      );
      this.attachCasExprs(condFilter, casExprs);
      const modified = await this.closureRepo.updateMany(
        condFilter as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
        {
          drainLeaseEpoch: nextEpoch,
          drainLeaseOwner: compactionOwner,
          drainLeaseExpiresAt: compactionExpiresAt,
        },
      );
      if (modified > 0) {
        fenced = true;
        fencedEpoch = nextEpoch;
        prevCompactedSeq = prevCompacted;
        prevCompactedRaw = ledger.outboxCompactedThroughSeq;
        prevCompactedParsed = parsedCompacted;
        nextCompactedSeq = nextCompacted;
        fencedLedgerId = ledger._id;
        break;
      }
    }
    if (!fenced) {
      this.logger.warn(
        `Could not fence outbox compaction for ${eventId} through seq ${maxDroppedSeq}`,
      );
      return;
    }
    try {
      // Phase 2: Purge any unpublished staged Fold journal rows for the compacted range.
      // Fail closed: abort compaction without advancing watermark or deleting outbox rows on error.
      try {
        await this.foldJournalRepo.deleteMany({
          drainEventId: eventId,
          published: false,
          drainSeq: { $lte: maxDroppedSeq },
        } as Record<string, unknown>);
      } catch (err) {
        this.logger.warn(
          `Aborting outbox compaction for ${eventId}: failed to purge staged Fold rows: ${err}`,
        );
        return;
      }
      if (Date.now() >= compactionExpiresAt) {
        this.logger.warn(
          `Aborting outbox compaction for ${eventId}: compaction lease expired before advancing watermark`,
        );
        return;
      }
      // Phase 3: Advance outboxCompactedThroughSeq ONLY after staged Fold rows are purged and lease is valid.
      const commitFilter: Record<string, unknown> = {
        ...(fencedLedgerId !== undefined ? { _id: fencedLedgerId } : { eventId }),
        drainLeaseOwner: compactionOwner,
      };
      const commitCasExprs: Array<Record<string, unknown>> = [
        { $eq: [{ $type: '$drainLeaseOwner' }, 'string'] },
        { $eq: ['$drainLeaseOwner', { $literal: compactionOwner }] },
      ];
      this.applyCasCounterCondition(
        commitFilter,
        commitCasExprs,
        'outboxCompactedThroughSeq',
        prevCompactedRaw ?? prevCompactedSeq,
        prevCompactedParsed,
      );
      this.applyCasCounterCondition(
        commitFilter,
        commitCasExprs,
        'drainLeaseEpoch',
        fencedEpoch,
        fencedEpoch,
      );
      this.attachCasExprs(commitFilter, commitCasExprs);
      const committed = await this.closureRepo.updateMany(
        commitFilter as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
        { outboxCompactedThroughSeq: nextCompactedSeq },
      );
      if (committed === 0) {
        this.logger.warn(
          `Aborting outbox compaction for ${eventId}: compaction lease lost before advancing watermark`,
        );
        return;
      }
      // Phase 4: Delete compacted outbox rows (including any abandoned rows <= maxDroppedSeq).
      const toDelete = await this.outboxRepo.find(
        { eventId, seq: { $lte: maxDroppedSeq } } as unknown as Partial<GlobalEventFoldOutboxDoc> &
          Record<string, unknown>,
        {
          sort: { seq: 1 },
          limit: dropCount + 100,
          projection: { _id: 1, outboxKey: 1, eventId: 1, seq: 1 },
          lean: true,
        },
      );
      if (Array.isArray(toDelete)) {
        for (const row of toDelete) {
          const rowSeq = row ? this.readValidPositiveIntSeq(row.seq) : null;
          if (
            !row ||
            row.eventId !== eventId ||
            rowSeq === null ||
            rowSeq > maxDroppedSeq ||
            typeof row.outboxKey !== 'string' ||
            row.outboxKey !== `${eventId}#${rowSeq}`
          ) {
            continue;
          }
          await this.outboxRepo.deleteMany(
            this.buildOutboxIdentityFilter(eventId, rowSeq, {
              id: row._id,
              maxSeq: maxDroppedSeq,
            }) as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
          );
        }
      }
      this.logger.error(
        `Unpublished Fold revision outbox compacted ${dropCount} oldest snapshot(s) through seq ${maxDroppedSeq} for ${eventId} (queue cap ${maxKeep})`,
      );
    } finally {
      try {
        await this.closureRepo.updateMany(
          {
            ...(fencedLedgerId !== undefined ? { _id: fencedLedgerId } : { eventId }),
            drainLeaseOwner: compactionOwner,
            drainLeaseEpoch: fencedEpoch,
          } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
          { drainLeaseOwner: null, drainLeaseExpiresAt: 0 },
        );
      } catch (releaseErr) {
        this.logger.warn(`Failed to release compaction drain lease for ${eventId}: ${releaseErr}`);
      }
    }
  }

  private async upsertLifecycleLedger(
    event: GlobalEvent,
    doc: Partial<GlobalEventDoc>,
    state: {
      closed: boolean;
      contentFingerprint: string;
      contentChanged: boolean;
      forceReallocate?: boolean;
      bootstrapExisting?: {
        seq: number;
        event: GlobalEvent;
        doc: GlobalEventDoc;
        fingerprint: string;
        ingestedMs: number | null;
      };
      prefetchedLedger?: { loaded: true; ledger: GlobalEventClosureDoc | null };
    },
  ): Promise<{
    accepted: boolean;
    ledger: GlobalEventClosureDoc;
    allocatedSeq: number;
    contentChanged: boolean;
    reusedUnpublished?: boolean;
    createdFresh?: boolean;
    allocatedNew?: boolean;
  }> {
    if (!this.closureRepo || typeof this.closureRepo.create !== 'function') {
      throw new Error('GlobalEventClosure lifecycle ledger repository is not initialized');
    }
    const ingestedMs = this.readDocIngestedAtMs(doc);
    const ingestedDate = ingestedMs !== null ? new Date(ingestedMs) : null;
    const candCollectorNodeId = readSidecarCollectorNodeId(event);
    const rawCollectorMs = readSidecarCollectorOrderMs(event);
    const candCollectorOrderMs = Number.isFinite(rawCollectorMs) ? rawCollectorMs : null;
    const candCollectorOrderDate =
      candCollectorOrderMs !== null ? new Date(candCollectorOrderMs) : null;

    for (let attempt = 0; attempt < 8; attempt++) {
      const existing =
        attempt === 0 && state.prefetchedLedger?.loaded
          ? state.prefetchedLedger.ledger
          : typeof this.closureRepo.findOne === 'function'
            ? await this.closureRepo.findOne(
                { eventId: event.id } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
                { lean: true },
              )
            : null;

      if (!existing) {
        const now = new Date();
        let allocSeq = 1;
        let initialFoldPublishedSeq = 0;
        let createdContentChanged = true;
        let bootstrapPrevSeq: number | null = null;
        if (state.bootstrapExisting) {
          const prevSeq = Math.max(1, state.bootstrapExisting.seq);
          const bootstrapOutbox = await this.resolveBootstrapOutboxState(event.id, prevSeq);
          if (!bootstrapOutbox.ok) {
            await this.deferFoldOutboxRetry(event.id, undefined, 5_000).catch(() => undefined);
            throw new Error(
              `Cannot bootstrap lifecycle ledger for ${event.id}: ${bootstrapOutbox.reason}`,
            );
          }
          const prevClosed = readEventLifecycleState({
            timestamp: state.bootstrapExisting.doc.timestamp,
            ongoing: state.bootstrapExisting.doc.ongoing,
            endTimestamp: state.bootstrapExisting.doc.endTimestamp,
            metadata: state.bootstrapExisting.doc.metadata,
          }).isClosed;
          const sameAsExisting =
            state.bootstrapExisting.fingerprint === state.contentFingerprint &&
            prevClosed === state.closed;
          allocSeq = sameAsExisting ? prevSeq : prevSeq + 1;
          createdContentChanged = !sameAsExisting;
          initialFoldPublishedSeq = bootstrapOutbox.initialFoldPublishedSeq;
          bootstrapPrevSeq = prevSeq;
        }
        let precheckedBootstrapSlot = false;
        let bootstrapSlotAvailable = true;
        if (
          allocSeq !== bootstrapPrevSeq &&
          this.outboxRepo &&
          typeof this.outboxRepo.findOne === 'function'
        ) {
          const slotProbe = await this.findAvailableOutboxSeqForStaging(
            event.id,
            allocSeq,
            state.contentFingerprint,
          );
          allocSeq = slotProbe.seq;
          bootstrapSlotAvailable = slotProbe.available;
          precheckedBootstrapSlot = true;
        }
        const initialLiveCommittedSeq = state.bootstrapExisting
          ? Math.max(1, state.bootstrapExisting.seq)
          : 0;
        const bootstrapPrevClosed = state.bootstrapExisting
          ? readEventLifecycleState({
              timestamp: state.bootstrapExisting.doc.timestamp,
              ongoing: state.bootstrapExisting.doc.ongoing,
              endTimestamp: state.bootstrapExisting.doc.endTimestamp,
              metadata: state.bootstrapExisting.doc.metadata,
            }).isClosed
          : false;
        const createPayload: Partial<GlobalEventClosureDoc> = {
          eventId: event.id,
          closed: state.closed,
          endTimestamp: state.closed ? (doc.endTimestamp ?? null) : null,
          ingestedAt: ingestedDate,
          closedIngestedAt: state.closed ? ingestedDate : null,
          collectorNodeId: candCollectorNodeId,
          collectorOrderAt: candCollectorOrderDate,
          closedCollectorOrderAt: state.closed ? candCollectorOrderDate : null,
          collectorOrderIngestedAt: candCollectorOrderDate ? ingestedDate : null,
          closedCollectorOrderIngestedAt:
            state.closed && candCollectorOrderDate ? ingestedDate : null,
          closedAt: state.closed ? now : null,
          revisionSeq: allocSeq,
          foldPublishedSeq: initialFoldPublishedSeq,
          lastAbandonedSeq: 0,
          abandonedSeqs: [],
          abandonedSeqsOverflowThroughSeq: 0,
          abandonedCount: 0,
          liveCommittedSeq: initialLiveCommittedSeq,
          committedClosed: state.bootstrapExisting ? bootstrapPrevClosed : false,
          hasPendingFoldSnapshots: false,
          hasUncommittedTip: allocSeq > initialLiveCommittedSeq,
          outboxCompactedThroughSeq: 0,
          drainLeaseOwner: null,
          drainLeaseExpiresAt: 0,
          drainLeaseEpoch: 0,
          contentPersistedAt: now,
          contentFingerprint: state.contentFingerprint,
          source: event.source,
        };
        try {
          if (
            allocSeq !== bootstrapPrevSeq &&
            (precheckedBootstrapSlot
              ? !bootstrapSlotAvailable
              : !(await this.isOutboxSlotAvailableForStaging(
                  event.id,
                  allocSeq,
                  state.contentFingerprint,
                )))
          ) {
            const freshLedger =
              typeof this.closureRepo.findOne === 'function'
                ? await this.closureRepo.findOne(
                    { eventId: event.id } as Partial<GlobalEventClosureDoc> &
                      Record<string, unknown>,
                    { lean: true },
                  )
                : null;
            if (freshLedger !== null) {
              continue;
            }
            throw new OutboxCollisionError(
              `Outbox sequence collision at ${event.id}#${allocSeq}: existing row does not match allocated revision`,
            );
          }
          // Stage pre-ledger snapshot BEFORE creating the ledger so a crash after
          // ledger creation never leaves an unrecoverable gap at bootstrapPrevSeq.
          if (bootstrapPrevSeq !== null && state.bootstrapExisting) {
            await this.stageOutboxRow(
              state.bootstrapExisting.event,
              state.bootstrapExisting.doc,
              bootstrapPrevSeq,
              state.bootstrapExisting.fingerprint,
              state.bootstrapExisting.ingestedMs,
              'committed',
            );
          }
          const createdLedgerDoc = await this.closureRepo.create(createPayload);
          if (allocSeq !== bootstrapPrevSeq) {
            try {
              await this.stageOutboxRow(
                event,
                doc,
                allocSeq,
                state.contentFingerprint,
                ingestedMs,
                'staging',
              );
            } catch (stageErr) {
              if (!(stageErr instanceof OutboxCollisionError)) {
                throw stageErr;
              }
              const createdId =
                (createdLedgerDoc as unknown as { _id?: unknown; id?: unknown } | null)?._id ??
                (createdLedgerDoc as unknown as { id?: unknown } | null)?.id;
              let rolledBack = false;
              let ownershipStillIntact = true;
              for (let rbAttempt = 0; rbAttempt < 4; rbAttempt++) {
                if (rbAttempt === 0 && typeof this.closureRepo.deleteMany === 'function') {
                  const rbFilter: Record<string, unknown> = {
                    ...(createdId !== undefined ? { _id: createdId } : {}),
                    eventId: event.id,
                    closed: state.closed ? true : { $ne: true },
                    contentFingerprint: state.contentFingerprint,
                  };
                  const rbExprs: Array<Record<string, unknown>> = [];
                  this.applyCasCounterCondition(
                    rbFilter,
                    rbExprs,
                    'revisionSeq',
                    allocSeq,
                    allocSeq,
                    1,
                  );
                  this.applyCasCounterCondition(
                    rbFilter,
                    rbExprs,
                    'liveCommittedSeq',
                    initialLiveCommittedSeq,
                    initialLiveCommittedSeq,
                  );
                  this.applyCasCounterCondition(
                    rbFilter,
                    rbExprs,
                    'foldPublishedSeq',
                    initialFoldPublishedSeq,
                    initialFoldPublishedSeq,
                  );
                  this.applyCasCounterCondition(
                    rbFilter,
                    rbExprs,
                    'outboxCompactedThroughSeq',
                    0,
                    0,
                  );
                  this.applyCasCounterCondition(rbFilter, rbExprs, 'abandonedCount', 0, 0);
                  this.attachCasExprs(rbFilter, rbExprs);
                  const deleted = await this.closureRepo
                    .deleteMany(
                      rbFilter as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
                    )
                    .catch(() => 0);
                  if (deleted > 0) {
                    rolledBack = true;
                    break;
                  }
                }
                const fresh =
                  typeof this.closureRepo.findOne === 'function'
                    ? await this.closureRepo
                        .findOne(
                          { eventId: event.id } as Partial<GlobalEventClosureDoc> &
                            Record<string, unknown>,
                          { lean: true },
                        )
                        .catch(() => null)
                    : null;
                if (
                  !fresh ||
                  this.readValidLiveRevisionSeq(fresh) !== allocSeq ||
                  (fresh.contentFingerprint ?? null) !== state.contentFingerprint ||
                  this.isLedgerClosed(fresh) !== state.closed
                ) {
                  ownershipStillIntact = false;
                  break;
                }
                const freshCommitted = this.readNonNegativeIntCounter(fresh.liveCommittedSeq);
                if (
                  freshCommitted !== initialLiveCommittedSeq ||
                  (freshCommitted !== null && freshCommitted >= allocSeq) ||
                  this.isSeqAbandonedInLedger(fresh, allocSeq)
                ) {
                  ownershipStillIntact = false;
                  break;
                }
                const freshPublished = this.readNonNegativeIntCounter(fresh.foldPublishedSeq);
                const freshCompacted = this.readNonNegativeIntCounter(
                  fresh.outboxCompactedThroughSeq,
                );
                const freshAbandonedCount = this.readNonNegativeIntCounter(fresh.abandonedCount);
                if (
                  (freshPublished !== null && freshPublished >= allocSeq) ||
                  (freshCompacted !== null && freshCompacted >= allocSeq)
                ) {
                  ownershipStillIntact = false;
                  break;
                }
                const rbFilter: Record<string, unknown> = {
                  ...(fresh._id !== undefined ? { _id: fresh._id } : { eventId: event.id }),
                  eventId: event.id,
                  closed: state.closed ? true : { $ne: true },
                  contentFingerprint: state.contentFingerprint,
                };
                const rbExprs: Array<Record<string, unknown>> = [];
                this.applyCasCounterCondition(
                  rbFilter,
                  rbExprs,
                  'revisionSeq',
                  allocSeq,
                  allocSeq,
                  1,
                );
                this.applyCasCounterCondition(
                  rbFilter,
                  rbExprs,
                  'liveCommittedSeq',
                  fresh.liveCommittedSeq,
                  freshCommitted,
                );
                this.applyCasCounterCondition(
                  rbFilter,
                  rbExprs,
                  'foldPublishedSeq',
                  fresh.foldPublishedSeq,
                  freshPublished,
                );
                this.applyCasCounterCondition(
                  rbFilter,
                  rbExprs,
                  'outboxCompactedThroughSeq',
                  fresh.outboxCompactedThroughSeq,
                  freshCompacted,
                );
                this.applyCasCounterCondition(
                  rbFilter,
                  rbExprs,
                  'abandonedCount',
                  fresh.abandonedCount,
                  freshAbandonedCount,
                );
                this.attachCasExprs(rbFilter, rbExprs);
                const noProgress =
                  freshPublished === initialFoldPublishedSeq &&
                  (freshCompacted ?? 0) === 0 &&
                  (freshAbandonedCount ?? 0) === 0;
                if (noProgress && typeof this.closureRepo.deleteMany === 'function') {
                  const deleted = await this.closureRepo
                    .deleteMany(
                      rbFilter as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
                    )
                    .catch(() => 0);
                  if (deleted > 0) {
                    rolledBack = true;
                    break;
                  }
                } else if (
                  bootstrapPrevSeq !== null &&
                  state.bootstrapExisting &&
                  typeof this.closureRepo.updateMany === 'function'
                ) {
                  const prevDoc = state.bootstrapExisting.doc;
                  const prevClosed = readEventLifecycleState({
                    timestamp: prevDoc.timestamp,
                    ongoing: prevDoc.ongoing,
                    endTimestamp: prevDoc.endTimestamp,
                    metadata: prevDoc.metadata,
                  }).isClosed;
                  const prevIngestedDate =
                    state.bootstrapExisting.ingestedMs !== null
                      ? new Date(state.bootstrapExisting.ingestedMs)
                      : null;
                  const prevCollectorNodeId = readSidecarCollectorNodeId(prevDoc);
                  const rawPrevCollectorMs = readSidecarCollectorOrderMs(prevDoc);
                  const prevCollectorOrderDate = Number.isFinite(rawPrevCollectorMs)
                    ? new Date(rawPrevCollectorMs)
                    : null;
                  const prevEndTimestamp = prevClosed
                    ? this.resolveEffectiveEndTimestamp(prevDoc)
                    : null;
                  const modified = await this.closureRepo
                    .updateMany(
                      rbFilter as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
                      {
                        closed: prevClosed,
                        endTimestamp: prevEndTimestamp,
                        ingestedAt: prevIngestedDate,
                        closedAt: prevClosed ? now : null,
                        closedIngestedAt: prevClosed ? prevIngestedDate : null,
                        collectorNodeId: prevCollectorNodeId,
                        collectorOrderAt: prevCollectorOrderDate,
                        closedCollectorOrderAt: prevClosed ? prevCollectorOrderDate : null,
                        collectorOrderIngestedAt: prevCollectorOrderDate ? prevIngestedDate : null,
                        closedCollectorOrderIngestedAt:
                          prevClosed && prevCollectorOrderDate ? prevIngestedDate : null,
                        revisionSeq: bootstrapPrevSeq,
                        committedClosed: prevClosed,
                        hasUncommittedTip: false,
                        contentPersistedAt: prevIngestedDate ?? now,
                        contentFingerprint: state.bootstrapExisting.fingerprint,
                        source: prevDoc.source,
                      },
                    )
                    .catch(() => 0);
                  if (modified > 0) {
                    rolledBack = true;
                    break;
                  }
                } else if (
                  !state.bootstrapExisting &&
                  (freshPublished ?? 0) === 0 &&
                  typeof this.closureRepo.deleteMany === 'function'
                ) {
                  const deleted = await this.closureRepo
                    .deleteMany(
                      rbFilter as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
                    )
                    .catch(() => 0);
                  if (deleted > 0) {
                    rolledBack = true;
                    break;
                  }
                } else {
                  break;
                }
              }
              if (!rolledBack && ownershipStillIntact) {
                this.logger.warn(
                  `Bootstrap ledger rollback did not match for ${event.id}#${allocSeq}`,
                );
              }
              throw stageErr;
            }
          }
          return {
            accepted: true,
            ledger: createdLedgerDoc
              ? this.toPlainLedger(createdLedgerDoc)
              : (createPayload as GlobalEventClosureDoc),
            allocatedSeq: allocSeq,
            contentChanged: createdContentChanged,
            createdFresh: !state.bootstrapExisting && allocSeq === 1,
            allocatedNew: !state.bootstrapExisting || createdContentChanged,
          };
        } catch (err) {
          const errCode = (err as { code?: unknown } | null)?.code;
          const isDuplicate = errCode === 11000 || /E11000|duplicate key/i.test(String(err));
          if (!isDuplicate) {
            throw err;
          }
          continue;
        }
      }

      const existingClosed = this.isLedgerClosed(existing);
      const parsedPrevSeq = this.readValidLiveRevisionSeq(existing);
      const prevSeq = parsedPrevSeq >= 1 ? parsedPrevSeq : 1;
      if (
        this.isSupersededByLedgerWatermark(
          existing,
          state.closed,
          ingestedMs,
          candCollectorNodeId,
          candCollectorOrderMs,
          state.contentFingerprint,
        )
      ) {
        return {
          accepted: false,
          ledger: this.toPlainLedger(existing),
          allocatedSeq: prevSeq,
          contentChanged: false,
          allocatedNew: false,
        };
      }

      const parsedFoldPublished = this.readNonNegativeIntCounter(existing.foldPublishedSeq);
      const parsedCompacted = this.readNonNegativeIntCounter(existing.outboxCompactedThroughSeq);
      const parsedCommitted = this.readNonNegativeIntCounter(existing.liveCommittedSeq);
      const parsedAbandoned = this.readNonNegativeIntCounter(existing.lastAbandonedSeq);
      const parsedAbandonedCount = this.readNonNegativeIntCounter(existing.abandonedCount);
      const prevFoldPublished = parsedFoldPublished ?? 0;
      const prevCompacted = parsedCompacted ?? 0;
      const isClosed = existingClosed || state.closed;
      let nextIngested: Date | null;
      let nextClosedIngested: Date | null;
      let nextEnd: Date | null;
      let nextClosedAt: Date | null;
      const nextFp = state.contentFingerprint;

      const maxDate = (a: Date | null | undefined, b: Date | null | undefined): Date | null => {
        const aMs = this.toComparableMs(a);
        const bMs = this.toComparableMs(b);
        if (aMs !== null && bMs !== null) {
          return bMs >= aMs ? (b ?? null) : (a ?? null);
        }
        return b ?? a ?? null;
      };
      if (!existingClosed && state.closed) {
        nextClosedIngested = ingestedDate;
        nextIngested = existing.ingestedAt ?? ingestedDate;
        nextEnd = doc.endTimestamp ?? existing.endTimestamp ?? null;
        nextClosedAt = existing.closedAt ?? new Date();
      } else if (existingClosed && state.closed) {
        nextClosedIngested = maxDate(existing.closedIngestedAt, ingestedDate);
        nextIngested = maxDate(existing.ingestedAt, ingestedDate);
        nextEnd = doc.endTimestamp ?? existing.endTimestamp ?? null;
        nextClosedAt = existing.closedAt ?? new Date();
      } else {
        nextClosedIngested = null;
        nextIngested = maxDate(existing.ingestedAt, ingestedDate);
        nextEnd = null;
        nextClosedAt = null;
      }

      let nextCollectorNodeId: string | null = existing.collectorNodeId ?? null;
      let nextCollectorOrderAt: Date | null = existing.collectorOrderAt ?? null;
      let nextClosedCollectorOrderAt: Date | null = existing.closedCollectorOrderAt ?? null;
      let nextCollectorOrderIngestedAt: Date | null =
        existing.collectorOrderIngestedAt ??
        (existing.collectorOrderAt ? (existing.ingestedAt ?? null) : null);
      let nextClosedCollectorOrderIngestedAt: Date | null =
        existing.closedCollectorOrderIngestedAt ??
        (existing.closedCollectorOrderAt
          ? (existing.closedIngestedAt ?? existing.ingestedAt ?? null)
          : null);
      const prevOpenColMs = this.toComparableMs(existing.collectorOrderAt);
      const prevClosedColMs = this.toComparableMs(existing.closedCollectorOrderAt);
      const sameCollectorNode = Boolean(
        candCollectorNodeId &&
          (!existing.collectorNodeId || existing.collectorNodeId === candCollectorNodeId),
      );
      if (!existingClosed && state.closed) {
        nextCollectorNodeId = candCollectorNodeId ?? nextCollectorNodeId;
        nextClosedCollectorOrderAt = candCollectorOrderDate;
        nextClosedCollectorOrderIngestedAt = candCollectorOrderDate ? ingestedDate : null;
        if (!existing.collectorOrderAt && candCollectorOrderDate) {
          nextCollectorOrderAt = candCollectorOrderDate;
          nextCollectorOrderIngestedAt = ingestedDate;
        }
      } else if (existingClosed && state.closed) {
        if (candCollectorNodeId) {
          nextCollectorNodeId = candCollectorNodeId;
          if (!sameCollectorNode) {
            nextClosedCollectorOrderAt = candCollectorOrderDate;
            nextClosedCollectorOrderIngestedAt = candCollectorOrderDate ? ingestedDate : null;
            nextCollectorOrderAt = candCollectorOrderDate;
            nextCollectorOrderIngestedAt = candCollectorOrderDate ? ingestedDate : null;
          } else if (candCollectorOrderMs !== null) {
            if (prevClosedColMs === null || candCollectorOrderMs > prevClosedColMs) {
              nextClosedCollectorOrderAt = candCollectorOrderDate;
              nextClosedCollectorOrderIngestedAt = ingestedDate;
            } else if (candCollectorOrderMs === prevClosedColMs) {
              nextClosedCollectorOrderIngestedAt = maxDate(
                nextClosedCollectorOrderIngestedAt,
                ingestedDate,
              );
            }
            if (prevOpenColMs === null || candCollectorOrderMs > prevOpenColMs) {
              nextCollectorOrderAt = candCollectorOrderDate;
              nextCollectorOrderIngestedAt = ingestedDate;
            } else if (candCollectorOrderMs === prevOpenColMs) {
              nextCollectorOrderIngestedAt = maxDate(nextCollectorOrderIngestedAt, ingestedDate);
            }
          }
        }
      } else if (candCollectorNodeId) {
        nextCollectorNodeId = candCollectorNodeId;
        if (!sameCollectorNode) {
          nextCollectorOrderAt = candCollectorOrderDate;
          nextCollectorOrderIngestedAt = candCollectorOrderDate ? ingestedDate : null;
        } else if (candCollectorOrderMs !== null) {
          if (prevOpenColMs === null || candCollectorOrderMs > prevOpenColMs) {
            nextCollectorOrderAt = candCollectorOrderDate;
            nextCollectorOrderIngestedAt = ingestedDate;
          } else if (candCollectorOrderMs === prevOpenColMs) {
            nextCollectorOrderIngestedAt = maxDate(nextCollectorOrderIngestedAt, ingestedDate);
          }
        }
      }

      const fpMatchesTip = existing.contentFingerprint
        ? existing.contentFingerprint === nextFp
        : false;
      const lifecycleClosedTransition = !existingClosed && isClosed;
      let tipWasAbandoned =
        state.forceReallocate === true || this.isSeqAbandonedInLedger(existing, prevSeq);
      const tipAlreadyCommittedOrPublished =
        (parsedCommitted !== null && parsedCommitted >= prevSeq) ||
        (parsedFoldPublished !== null && parsedFoldPublished >= prevSeq && prevCompacted < prevSeq);
      if (
        !tipWasAbandoned &&
        !tipAlreadyCommittedOrPublished &&
        fpMatchesTip &&
        !lifecycleClosedTransition &&
        this.outboxRepo &&
        typeof this.outboxRepo.findOne === 'function'
      ) {
        const tipRow = await this.outboxRepo.findOne(
          { outboxKey: `${event.id}#${prevSeq}` } as Partial<GlobalEventFoldOutboxDoc> &
            Record<string, unknown>,
          { lean: true },
        );
        if (tipRow && tipRow.status === 'abandoned') {
          tipWasAbandoned = true;
        }
      }
      const substantiveChange = !fpMatchesTip || lifecycleClosedTransition || tipWasAbandoned;
      let nextSeq = substantiveChange ? prevSeq + 1 : prevSeq;
      let precheckedNextSlot = false;
      let nextSlotAvailable = true;
      if (substantiveChange && this.outboxRepo && typeof this.outboxRepo.findOne === 'function') {
        const slotProbe = await this.findAvailableOutboxSeqForStaging(
          event.id,
          nextSeq,
          nextFp,
          existing,
        );
        nextSeq = slotProbe.seq;
        nextSlotAvailable = slotProbe.available;
        precheckedNextSlot = true;
      }
      const nextContentPersistedAt =
        substantiveChange || !existing.contentPersistedAt
          ? new Date()
          : existing.contentPersistedAt;
      const maxKeep = lifecycleClosedTransition
        ? MAX_UNPUBLISHED_SNAPSHOTS + 1
        : MAX_UNPUBLISHED_SNAPSHOTS;

      const unchanged =
        existingClosed === isClosed &&
        existing.closed === isClosed &&
        prevSeq === nextSeq &&
        this.toComparableMs(existing.endTimestamp) === this.toComparableMs(nextEnd) &&
        this.toComparableMs(existing.ingestedAt) === this.toComparableMs(nextIngested) &&
        this.toComparableMs(existing.closedIngestedAt) ===
          this.toComparableMs(nextClosedIngested) &&
        (existing.collectorNodeId ?? null) === nextCollectorNodeId &&
        this.toComparableMs(existing.collectorOrderAt) ===
          this.toComparableMs(nextCollectorOrderAt) &&
        this.toComparableMs(existing.closedCollectorOrderAt) ===
          this.toComparableMs(nextClosedCollectorOrderAt) &&
        this.toComparableMs(existing.collectorOrderIngestedAt) ===
          this.toComparableMs(nextCollectorOrderIngestedAt) &&
        this.toComparableMs(existing.closedCollectorOrderIngestedAt) ===
          this.toComparableMs(nextClosedCollectorOrderIngestedAt) &&
        existing.contentFingerprint === nextFp &&
        Boolean(existing.contentPersistedAt);
      if (unchanged) {
        const reusedUnpublished = nextSeq > Math.max(prevFoldPublished, prevCompacted);
        if (reusedUnpublished) {
          await this.stageOutboxRow(event, doc, nextSeq, nextFp, ingestedMs, 'staging');
        }
        return {
          accepted: true,
          ledger: this.toPlainLedger(existing),
          allocatedSeq: prevSeq,
          contentChanged: false,
          reusedUnpublished,
          allocatedNew: false,
        };
      }

      // Slim ledger update: snapshots live in GlobalEventFoldOutbox, and foldPublishedSeq,
      // liveCommittedSeq, outboxCompactedThroughSeq, and drainLease* are owned by dedicated CAS methods.
      const reusedUnpublished =
        !substantiveChange && nextSeq > Math.max(prevFoldPublished, prevCompacted);
      const hasLedgerMoved = async (): Promise<boolean> => {
        if (typeof this.closureRepo?.findOne !== 'function') {
          return false;
        }
        const freshLedger = await this.closureRepo.findOne(
          { eventId: event.id } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
          { lean: true },
        );
        if (!freshLedger) {
          return true;
        }
        return (
          this.readValidLiveRevisionSeq(freshLedger) !== prevSeq ||
          this.isLedgerClosed(freshLedger) !== existingClosed ||
          (freshLedger.contentFingerprint ?? null) !== (existing.contentFingerprint ?? null) ||
          this.readNonNegativeIntCounter(freshLedger.liveCommittedSeq) !== parsedCommitted ||
          this.readNonNegativeIntCounter(freshLedger.foldPublishedSeq) !== parsedFoldPublished ||
          this.readNonNegativeIntCounter(freshLedger.outboxCompactedThroughSeq) !==
            parsedCompacted ||
          this.readNonNegativeIntCounter(freshLedger.abandonedCount) !== parsedAbandonedCount
        );
      };
      if (
        substantiveChange &&
        parsedCommitted !== null &&
        parsedCommitted < prevSeq &&
        prevSeq > prevFoldPublished &&
        !this.isSeqAbandonedInLedger(existing, prevSeq) &&
        this.outboxRepo &&
        typeof this.outboxRepo.findOne === 'function'
      ) {
        const prevRow = await this.outboxRepo.findOne(
          { outboxKey: `${event.id}#${prevSeq}` } as Partial<GlobalEventFoldOutboxDoc> &
            Record<string, unknown>,
          { lean: true },
        );
        if (prevRow && prevRow.status === 'committed') {
          if (await hasLedgerMoved()) {
            continue;
          }
          throw new OutboxCollisionError(
            `Outbox sequence collision at ${event.id}#${prevSeq}: uncommitted committed outbox row blocks sequence advancement`,
          );
        }
      }
      if (
        (substantiveChange || reusedUnpublished) &&
        (precheckedNextSlot
          ? !nextSlotAvailable
          : !(await this.isOutboxSlotAvailableForStaging(event.id, nextSeq, nextFp)))
      ) {
        if (await hasLedgerMoved()) {
          continue;
        }
        throw new OutboxCollisionError(
          `Outbox sequence collision at ${event.id}#${nextSeq}: existing row does not match allocated revision`,
        );
      }
      const rollbackExistingLedger = async (): Promise<void> => {
        if (typeof this.closureRepo?.updateMany !== 'function') {
          return;
        }
        let rolledBack = false;
        let ownershipStillIntact = true;
        for (let rbAttempt = 0; rbAttempt < 4; rbAttempt++) {
          const fresh =
            typeof this.closureRepo.findOne === 'function'
              ? await this.closureRepo
                  .findOne(
                    { eventId: event.id } as Partial<GlobalEventClosureDoc> &
                      Record<string, unknown>,
                    { lean: true },
                  )
                  .catch(() => null)
              : null;
          const targetLedger = fresh ?? existing;
          if (fresh) {
            const freshCommitted = this.readNonNegativeIntCounter(fresh.liveCommittedSeq);
            const freshPublished = this.readNonNegativeIntCounter(fresh.foldPublishedSeq);
            const freshCompacted = this.readNonNegativeIntCounter(fresh.outboxCompactedThroughSeq);
            if (
              this.readValidLiveRevisionSeq(fresh) !== nextSeq ||
              (fresh.contentFingerprint ?? null) !== nextFp ||
              this.isLedgerClosed(fresh) !== isClosed ||
              this.isSeqAbandonedInLedger(fresh, nextSeq) ||
              freshCommitted !== parsedCommitted ||
              (freshCommitted !== null && freshCommitted >= nextSeq) ||
              (freshPublished !== null && freshPublished >= nextSeq) ||
              (freshCompacted !== null && freshCompacted >= nextSeq)
            ) {
              ownershipStillIntact = false;
              return;
            }
          }
          const rbFilter: Record<string, unknown> = {
            ...(targetLedger._id !== undefined ? { _id: targetLedger._id } : { eventId: event.id }),
            closed: isClosed ? true : { $ne: true },
            contentFingerprint: nextFp,
          };
          const rbExprs: Array<Record<string, unknown>> = [];
          this.applyCasCounterCondition(rbFilter, rbExprs, 'revisionSeq', nextSeq, nextSeq, 1);
          this.applyCasCounterCondition(
            rbFilter,
            rbExprs,
            'liveCommittedSeq',
            targetLedger.liveCommittedSeq,
            parsedCommitted,
          );
          this.applyCasCounterCondition(
            rbFilter,
            rbExprs,
            'foldPublishedSeq',
            targetLedger.foldPublishedSeq,
            this.readNonNegativeIntCounter(targetLedger.foldPublishedSeq),
          );
          this.applyCasCounterCondition(
            rbFilter,
            rbExprs,
            'outboxCompactedThroughSeq',
            targetLedger.outboxCompactedThroughSeq,
            this.readNonNegativeIntCounter(targetLedger.outboxCompactedThroughSeq),
          );
          this.applyCasCounterCondition(
            rbFilter,
            rbExprs,
            'lastAbandonedSeq',
            targetLedger.lastAbandonedSeq,
            this.readNonNegativeIntCounter(targetLedger.lastAbandonedSeq),
          );
          this.applyCasCounterCondition(
            rbFilter,
            rbExprs,
            'abandonedCount',
            targetLedger.abandonedCount,
            this.readNonNegativeIntCounter(targetLedger.abandonedCount),
          );
          this.attachCasExprs(rbFilter, rbExprs);
          const modified = await this.closureRepo
            .updateMany(rbFilter as Partial<GlobalEventClosureDoc> & Record<string, unknown>, {
              closed: existing.closed === true,
              endTimestamp: existing.endTimestamp ?? null,
              ingestedAt: existing.ingestedAt ?? null,
              closedIngestedAt: existing.closedIngestedAt ?? null,
              collectorNodeId: existing.collectorNodeId ?? null,
              collectorOrderAt: existing.collectorOrderAt ?? null,
              closedCollectorOrderAt: existing.closedCollectorOrderAt ?? null,
              collectorOrderIngestedAt: existing.collectorOrderIngestedAt ?? null,
              closedCollectorOrderIngestedAt: existing.closedCollectorOrderIngestedAt ?? null,
              closedAt: existing.closedAt ?? null,
              revisionSeq: existing.revisionSeq,
              contentPersistedAt: existing.contentPersistedAt ?? null,
              contentFingerprint: existing.contentFingerprint ?? null,
              source: existing.source,
            })
            .catch(() => 0);
          if (modified > 0) {
            rolledBack = true;
            return;
          }
          if (typeof this.closureRepo.findOne !== 'function') {
            break;
          }
        }
        if (!rolledBack && ownershipStillIntact) {
          this.logger.warn(`Existing ledger rollback did not match for ${event.id}#${nextSeq}`);
        }
      };
      const existingCommittedSeq = this.readNonNegativeIntCounter(existing.liveCommittedSeq);
      const shouldSetUncommittedTip =
        substantiveChange ||
        (reusedUnpublished && (existingCommittedSeq === null || existingCommittedSeq < nextSeq));
      const shouldClearUncommittedTip =
        !shouldSetUncommittedTip &&
        existingCommittedSeq !== null &&
        existingCommittedSeq >= nextSeq &&
        existing.hasUncommittedTip === true;
      const payload: Partial<GlobalEventClosureDoc> = {
        eventId: event.id,
        closed: isClosed,
        endTimestamp: nextEnd,
        ingestedAt: nextIngested,
        closedIngestedAt: nextClosedIngested,
        collectorNodeId: nextCollectorNodeId,
        collectorOrderAt: nextCollectorOrderAt,
        closedCollectorOrderAt: nextClosedCollectorOrderAt,
        collectorOrderIngestedAt: nextCollectorOrderIngestedAt,
        closedCollectorOrderIngestedAt: nextClosedCollectorOrderIngestedAt,
        closedAt: nextClosedAt,
        revisionSeq: nextSeq,
        contentPersistedAt: nextContentPersistedAt,
        contentFingerprint: nextFp,
        source: event.source,
        ...(shouldSetUncommittedTip
          ? { hasUncommittedTip: true }
          : shouldClearUncommittedTip
            ? { hasUncommittedTip: false }
            : {}),
      };

      if (typeof this.closureRepo.updateMany === 'function') {
        const condFilter: Record<string, unknown> = {
          ...(existing._id !== undefined ? { _id: existing._id } : { eventId: event.id }),
          closed: existing.closed === true ? true : { $ne: true },
          ingestedAt:
            existing.ingestedAt !== undefined && existing.ingestedAt !== null
              ? existing.ingestedAt
              : null,
          closedIngestedAt:
            existing.closedIngestedAt !== undefined && existing.closedIngestedAt !== null
              ? existing.closedIngestedAt
              : null,
          collectorOrderAt:
            existing.collectorOrderAt !== undefined && existing.collectorOrderAt !== null
              ? existing.collectorOrderAt
              : null,
          closedCollectorOrderAt:
            existing.closedCollectorOrderAt !== undefined &&
            existing.closedCollectorOrderAt !== null
              ? existing.closedCollectorOrderAt
              : null,
          collectorOrderIngestedAt:
            existing.collectorOrderIngestedAt !== undefined &&
            existing.collectorOrderIngestedAt !== null
              ? existing.collectorOrderIngestedAt
              : null,
          closedCollectorOrderIngestedAt:
            existing.closedCollectorOrderIngestedAt !== undefined &&
            existing.closedCollectorOrderIngestedAt !== null
              ? existing.closedCollectorOrderIngestedAt
              : null,
          contentFingerprint: existing.contentFingerprint ?? null,
        };
        const casExprs: Array<Record<string, unknown>> = [];
        this.applyCasCounterCondition(
          condFilter,
          casExprs,
          'revisionSeq',
          existing.revisionSeq,
          parsedPrevSeq >= 1 ? parsedPrevSeq : null,
          1,
        );
        this.applyCasCounterCondition(
          condFilter,
          casExprs,
          'liveCommittedSeq',
          existing.liveCommittedSeq,
          parsedCommitted,
        );
        this.applyCasCounterCondition(
          condFilter,
          casExprs,
          'foldPublishedSeq',
          existing.foldPublishedSeq,
          parsedFoldPublished,
        );
        this.applyCasCounterCondition(
          condFilter,
          casExprs,
          'outboxCompactedThroughSeq',
          existing.outboxCompactedThroughSeq,
          parsedCompacted,
        );
        this.applyCasCounterCondition(
          condFilter,
          casExprs,
          'lastAbandonedSeq',
          existing.lastAbandonedSeq,
          parsedAbandoned,
        );
        this.applyCasCounterCondition(
          condFilter,
          casExprs,
          'abandonedCount',
          existing.abandonedCount,
          parsedAbandonedCount,
        );
        this.attachCasExprs(condFilter, casExprs);
        const modified = await this.closureRepo.updateMany(
          condFilter as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
          payload,
        );
        if (modified > 0) {
          if (substantiveChange || reusedUnpublished) {
            try {
              await this.stageOutboxRow(event, doc, nextSeq, nextFp, ingestedMs, 'staging');
            } catch (stageErr) {
              if (stageErr instanceof OutboxCollisionError) {
                await rollbackExistingLedger();
              }
              throw stageErr;
            }
          }
          if (nextSeq - Math.max(prevFoldPublished, prevCompacted) > maxKeep) {
            await this.compactOutboxIfNeeded(event.id, maxKeep);
          }
          return {
            accepted: true,
            ledger: { ...this.toPlainLedger(existing), ...payload },
            allocatedSeq: nextSeq,
            contentChanged: substantiveChange,
            reusedUnpublished,
            allocatedNew: substantiveChange,
          };
        }
        continue;
      }

      const tombId =
        existing._id?.toString() ??
        ((existing as unknown as Record<string, unknown>)['id'] as string | undefined);
      if (tombId && typeof this.closureRepo.updateById === 'function') {
        await this.closureRepo.updateById(tombId, payload);
      }
      if (substantiveChange || reusedUnpublished) {
        try {
          await this.stageOutboxRow(event, doc, nextSeq, nextFp, ingestedMs, 'staging');
        } catch (stageErr) {
          if (stageErr instanceof OutboxCollisionError) {
            await rollbackExistingLedger();
          }
          throw stageErr;
        }
      }
      if (nextSeq - Math.max(prevFoldPublished, prevCompacted) > maxKeep) {
        await this.compactOutboxIfNeeded(event.id, maxKeep);
      }
      const refreshedLedger =
        typeof this.closureRepo.findOne === 'function'
          ? await this.closureRepo.findOne(
              { eventId: event.id } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
              { lean: true },
            )
          : null;
      return {
        accepted: true,
        ledger: refreshedLedger
          ? this.toPlainLedger(refreshedLedger)
          : { ...this.toPlainLedger(existing), ...payload },
        allocatedSeq: nextSeq,
        contentChanged: substantiveChange,
        reusedUnpublished,
        allocatedNew: substantiveChange,
      };
    }
    throw new Error(`Failed to CAS-update lifecycle ledger for ${event.id}`);
  }

  async acquireFoldDrainLease(
    eventId: string,
    leaseMs = 5_000,
    options?: { fastUncontestedForSeq?: number },
  ): Promise<{ owner: string; epoch: number; expiresAt?: number } | 'missing' | null> {
    await this.ensureInitialized();
    if (!this.closureRepo || typeof this.closureRepo.findOne !== 'function') {
      return 'missing';
    }
    if (options?.fastUncontestedForSeq === 1 && typeof this.closureRepo.updateMany === 'function') {
      const now = Date.now();
      const owner = `${this.instanceId}:${now}:${Math.random().toString(36).slice(2, 8)}`;
      const expiresAt = now + leaseMs;
      const fastFilter: Record<string, unknown> = {
        eventId,
        drainLeaseOwner: null,
      };
      const fastExprs: Array<Record<string, unknown>> = [
        { $in: [{ $type: '$drainLeaseOwner' }, ['missing', 'null']] },
      ];
      this.applyCasCounterCondition(fastFilter, fastExprs, 'drainLeaseExpiresAt', 0, 0);
      this.applyCasCounterCondition(fastFilter, fastExprs, 'drainLeaseEpoch', 0, 0);
      this.applyCasCounterCondition(fastFilter, fastExprs, 'revisionSeq', 1, 1, 1);
      this.applyCasCounterCondition(fastFilter, fastExprs, 'foldPublishedSeq', 0, 0);
      this.applyCasCounterCondition(fastFilter, fastExprs, 'outboxCompactedThroughSeq', 0, 0);
      this.attachCasExprs(fastFilter, fastExprs);
      const modified = await this.closureRepo.updateMany(
        fastFilter as unknown as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
        {
          drainLeaseOwner: owner,
          drainLeaseExpiresAt: expiresAt,
          drainLeaseEpoch: 1,
        },
      );
      if (modified > 0) {
        return { owner, epoch: 1, expiresAt };
      }
      return null;
    }
    for (let attempt = 0; attempt < 6; attempt++) {
      const ledger = await this.closureRepo.findOne(
        { eventId } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
        { lean: true },
      );
      if (!ledger) return 'missing';
      const now = Date.now();
      const parsedExpiresAt = this.readFiniteBsonNumber(ledger.drainLeaseExpiresAt);
      const expired =
        !ledger.drainLeaseOwner ||
        typeof ledger.drainLeaseOwner !== 'string' ||
        (parsedExpiresAt !== null ? parsedExpiresAt <= now : ledger.drainLeaseExpiresAt == null);
      if (!expired) {
        return null;
      }
      const owner = `${this.instanceId}:${now}:${Math.random().toString(36).slice(2, 8)}`;
      const parsedEpoch = this.readNonNegativeIntCounter(ledger.drainLeaseEpoch);
      const prevEpoch = parsedEpoch ?? 0;
      const nextEpoch = prevEpoch + 1;
      const expiresAt = now + leaseMs;
      if (typeof this.closureRepo.updateMany === 'function') {
        const condFilter: Record<string, unknown> = {
          ...(ledger._id !== undefined ? { _id: ledger._id } : { eventId }),
        };
        const casExprs: Array<Record<string, unknown>> = [];
        if (ledger.drainLeaseOwner === undefined || ledger.drainLeaseOwner === null) {
          condFilter['drainLeaseOwner'] = null;
          casExprs.push({ $in: [{ $type: '$drainLeaseOwner' }, ['missing', 'null']] });
        } else if (typeof ledger.drainLeaseOwner === 'string') {
          condFilter['drainLeaseOwner'] = ledger.drainLeaseOwner;
          casExprs.push({
            $and: [
              { $eq: [{ $type: '$drainLeaseOwner' }, 'string'] },
              { $eq: ['$drainLeaseOwner', { $literal: ledger.drainLeaseOwner }] },
            ],
          });
        } else {
          casExprs.push({
            $let: {
              vars: { v: '$drainLeaseOwner' },
              in: {
                $and: [
                  { $eq: [{ $type: '$$v' }, { $type: { $literal: ledger.drainLeaseOwner } }] },
                  { $eq: ['$$v', { $literal: ledger.drainLeaseOwner }] },
                ],
              },
            },
          });
        }
        const rawExp = ledger.drainLeaseExpiresAt;
        const parsedExp =
          rawExp === undefined || rawExp === null ? 0 : this.readFiniteBsonNumber(rawExp);
        this.applyCasCounterCondition(
          condFilter,
          casExprs,
          'drainLeaseExpiresAt',
          rawExp,
          parsedExp,
        );
        this.applyCasCounterCondition(
          condFilter,
          casExprs,
          'drainLeaseEpoch',
          ledger.drainLeaseEpoch,
          parsedEpoch,
        );
        this.attachCasExprs(condFilter, casExprs);
        const modified = await this.closureRepo.updateMany(
          condFilter as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
          {
            drainLeaseOwner: owner,
            drainLeaseExpiresAt: expiresAt,
            drainLeaseEpoch: nextEpoch,
          },
        );
        if (modified > 0) {
          return { owner, epoch: nextEpoch, expiresAt };
        }
        continue;
      }
      const tombId =
        ledger._id?.toString() ??
        ((ledger as unknown as Record<string, unknown>)['id'] as string | undefined);
      if (tombId && typeof this.closureRepo.updateById === 'function') {
        await this.closureRepo.updateById(tombId, {
          drainLeaseOwner: owner,
          drainLeaseExpiresAt: expiresAt,
          drainLeaseEpoch: nextEpoch,
        });
        return { owner, epoch: nextEpoch, expiresAt };
      }
      return null;
    }
    return null;
  }

  async verifyFoldDrainLease(
    eventId: string,
    lease: { owner: string; epoch: number; expiresAt?: number },
    seq: number,
    extendMs = 5_000,
  ): Promise<boolean> {
    await this.ensureInitialized();
    if (!this.closureRepo || typeof this.closureRepo.findOne !== 'function') {
      return false;
    }
    if (typeof this.closureRepo.updateMany === 'function') {
      const nowFast = Date.now();
      const nextExpiresFast = Math.max(nowFast + extendMs, (lease.expiresAt ?? 0) + 1);
      const fastFilter: Record<string, unknown> = {
        eventId,
        drainLeaseOwner: lease.owner,
        drainLeaseEpoch: lease.epoch,
        drainLeaseExpiresAt: { $gt: nowFast },
        foldPublishedSeq: { $lt: seq },
        outboxCompactedThroughSeq: { $lt: seq },
        $expr: {
          $and: [
            { $eq: [{ $type: '$drainLeaseOwner' }, 'string'] },
            { $eq: ['$drainLeaseOwner', { $literal: lease.owner }] },
            { $in: [{ $type: '$drainLeaseEpoch' }, ['int', 'long', 'double']] },
            { $eq: ['$drainLeaseEpoch', { $literal: lease.epoch }] },
            {
              $let: {
                vars: {
                  expOk: { $in: [{ $type: '$drainLeaseExpiresAt' }, ['int', 'long', 'double']] },
                  safeExp: {
                    $cond: [
                      { $in: [{ $type: '$drainLeaseExpiresAt' }, ['int', 'long', 'double']] },
                      '$drainLeaseExpiresAt',
                      -1,
                    ],
                  },
                },
                in: {
                  $and: [
                    '$$expOk',
                    { $eq: [{ $subtract: ['$$safeExp', '$$safeExp'] }, 0] },
                    { $gt: ['$$safeExp', { $literal: nowFast }] },
                  ],
                },
              },
            },
            {
              $or: [
                { $in: [{ $type: '$foldPublishedSeq' }, ['missing', 'null']] },
                {
                  $and: [
                    aggIsValidIntSeqExpr('$foldPublishedSeq', 0),
                    { $lt: ['$foldPublishedSeq', { $literal: seq }] },
                  ],
                },
              ],
            },
            {
              $or: [
                { $in: [{ $type: '$outboxCompactedThroughSeq' }, ['missing', 'null']] },
                {
                  $and: [
                    aggIsValidIntSeqExpr('$outboxCompactedThroughSeq', 0),
                    { $lt: ['$outboxCompactedThroughSeq', { $literal: seq }] },
                  ],
                },
              ],
            },
          ],
        },
      };
      const fastMod = await this.closureRepo.updateMany(
        fastFilter as unknown as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
        { drainLeaseExpiresAt: nextExpiresFast },
      );
      if (fastMod > 0) {
        lease.expiresAt = nextExpiresFast;
        return true;
      }
    }
    const ledger = await this.closureRepo.findOne(
      { eventId } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
      { lean: true },
    );
    if (!ledger) return false;
    const now = Date.now();
    const parsedEpoch = this.readNonNegativeIntCounter(ledger.drainLeaseEpoch);
    const parsedExpiresAt = this.readFiniteBsonNumber(ledger.drainLeaseExpiresAt);
    if (
      typeof ledger.drainLeaseOwner !== 'string' ||
      ledger.drainLeaseOwner !== lease.owner ||
      parsedEpoch === null ||
      parsedEpoch !== lease.epoch ||
      parsedExpiresAt === null ||
      parsedExpiresAt <= now
    ) {
      return false;
    }
    const parsedPublished = this.readNonNegativeIntCounter(ledger.foldPublishedSeq);
    const parsedCompacted = this.readNonNegativeIntCounter(ledger.outboxCompactedThroughSeq);
    if (
      parsedPublished === null ||
      parsedCompacted === null ||
      seq <= parsedPublished ||
      seq <= parsedCompacted
    ) {
      return false;
    }
    if (typeof this.closureRepo.updateMany === 'function') {
      const nextExpiresAt = Math.max(now + extendMs, parsedExpiresAt + 1);
      const condFilter: Record<string, unknown> = {
        ...(ledger._id !== undefined ? { _id: ledger._id } : { eventId }),
        drainLeaseOwner: lease.owner,
      };
      const casExprs: Array<Record<string, unknown>> = [
        { $eq: [{ $type: '$drainLeaseOwner' }, 'string'] },
        { $eq: ['$drainLeaseOwner', { $literal: lease.owner }] },
      ];
      this.applyCasCounterCondition(
        condFilter,
        casExprs,
        'drainLeaseEpoch',
        ledger.drainLeaseEpoch,
        parsedEpoch,
      );
      this.applyCasCounterCondition(
        condFilter,
        casExprs,
        'drainLeaseExpiresAt',
        ledger.drainLeaseExpiresAt,
        parsedExpiresAt,
      );
      this.applyCasCounterCondition(
        condFilter,
        casExprs,
        'foldPublishedSeq',
        ledger.foldPublishedSeq,
        parsedPublished,
      );
      this.applyCasCounterCondition(
        condFilter,
        casExprs,
        'outboxCompactedThroughSeq',
        ledger.outboxCompactedThroughSeq,
        parsedCompacted,
      );
      this.attachCasExprs(condFilter, casExprs);
      const modified = await this.closureRepo.updateMany(
        condFilter as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
        { drainLeaseExpiresAt: nextExpiresAt },
      );
      if (modified > 0) {
        lease.expiresAt = nextExpiresAt;
        return true;
      }
      return false;
    }
    return true;
  }

  async releaseFoldDrainLease(
    eventId: string,
    lease: { owner: string; epoch: number },
  ): Promise<void> {
    if (!this.closureRepo || typeof this.closureRepo.updateMany !== 'function') {
      return;
    }
    await this.closureRepo.updateMany(
      {
        eventId,
        drainLeaseOwner: lease.owner,
        drainLeaseEpoch: lease.epoch,
      } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
      { drainLeaseOwner: null, drainLeaseExpiresAt: 0 },
    );
  }

  async getPendingFoldOutboxRows(
    eventId: string,
    afterSeq: number,
    options?: { upToSeq?: number; limit?: number },
  ): Promise<GlobalEventFoldOutboxDoc[]> {
    await this.ensureInitialized();
    if (this.outboxRepo && typeof this.outboxRepo.find === 'function') {
      const seqCond: Record<string, number> = { $gt: afterSeq };
      if (typeof options?.upToSeq === 'number' && Number.isFinite(options.upToSeq)) {
        seqCond['$lte'] = options.upToSeq;
      }
      const safeLimit = Math.max(1, Math.min(MAX_UNPUBLISHED_SNAPSHOTS + 5, options?.limit ?? 25));
      return this.outboxRepo.find(
        { eventId, seq: seqCond } as unknown as Partial<GlobalEventFoldOutboxDoc> &
          Record<string, unknown>,
        { sort: { seq: 1 }, limit: safeLimit, lean: true },
      );
    }
    return [];
  }

  async getPendingFoldOutboxIndex(
    eventId: string,
    afterSeq: number,
    options?: { upToSeq?: number; limit?: number },
  ): Promise<
    Array<{
      outboxKey: string;
      eventId: string;
      seq: number;
      status: GlobalEventFoldOutboxDoc['status'];
      payloadBytes?: number;
      nextAttemptAt?: Date;
      createdAt?: Date;
    }>
  > {
    await this.ensureInitialized();
    if (this.outboxRepo && typeof this.outboxRepo.find === 'function') {
      const seqCond: Record<string, number> = { $gt: afterSeq };
      if (typeof options?.upToSeq === 'number' && Number.isFinite(options.upToSeq)) {
        seqCond['$lte'] = options.upToSeq;
      }
      const safeLimit = Math.max(1, Math.min(MAX_UNPUBLISHED_SNAPSHOTS + 5, options?.limit ?? 25));
      return this.outboxRepo.find(
        { eventId, seq: seqCond } as unknown as Partial<GlobalEventFoldOutboxDoc> &
          Record<string, unknown>,
        {
          sort: { seq: 1 },
          limit: safeLimit,
          projection: {
            outboxKey: 1,
            eventId: 1,
            seq: 1,
            status: 1,
            payloadBytes: 1,
            nextAttemptAt: 1,
            createdAt: 1,
          },
          lean: true,
        },
      );
    }
    return [];
  }

  async getFoldOutboxIndexByKeys(outboxKeys: string[]): Promise<
    Array<{
      outboxKey: string;
      eventId: string;
      seq: number;
      status: GlobalEventFoldOutboxDoc['status'];
      payloadBytes?: number;
    }>
  > {
    await this.ensureInitialized();
    if (outboxKeys.length === 0 || !this.outboxRepo || typeof this.outboxRepo.find !== 'function') {
      return [];
    }
    return this.outboxRepo.find(
      { outboxKey: { $in: outboxKeys } } as unknown as Partial<GlobalEventFoldOutboxDoc> &
        Record<string, unknown>,
      {
        limit: outboxKeys.length,
        projection: { outboxKey: 1, eventId: 1, seq: 1, status: 1, payloadBytes: 1 },
        lean: true,
      },
    );
  }

  async getFoldOutboxRowsByKeys(outboxKeys: string[]): Promise<GlobalEventFoldOutboxDoc[]> {
    await this.ensureInitialized();
    if (outboxKeys.length === 0 || !this.outboxRepo || typeof this.outboxRepo.find !== 'function') {
      return [];
    }
    return this.outboxRepo.find(
      { outboxKey: { $in: outboxKeys } } as unknown as Partial<GlobalEventFoldOutboxDoc> &
        Record<string, unknown>,
      { sort: { seq: 1 }, limit: outboxKeys.length, lean: true },
    );
  }

  async repairOrDeferMissingLedgerOutbox(
    eventId: string,
    nowMs = Date.now(),
  ): Promise<'bootstrapped' | 'cleaned' | 'deferred' | 'noop'> {
    await this.ensureInitialized();
    if (!this.outboxRepo || typeof this.outboxRepo.find !== 'function') {
      return 'noop';
    }
    if (this.closureRepo && typeof this.closureRepo.findOne === 'function') {
      const existingLedger = await this.closureRepo.findOne(
        { eventId } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
        { lean: true },
      );
      if (existingLedger) {
        return 'bootstrapped';
      }
    }
    const live = await this.repo.findOne(
      { eventId } as Partial<GlobalEventDoc> & Record<string, unknown>,
      { lean: true },
    );
    const validLiveSeq = live ? this.readValidLiveRevisionSeq(live) : 0;
    if (live && validLiveSeq < 1) {
      await this.deferFoldOutboxRetry(eventId, undefined, 5_000);
      return 'deferred';
    }
    let candidateRows: GlobalEventFoldOutboxDoc[];
    let oldest: GlobalEventFoldOutboxDoc | undefined;
    if (
      live &&
      validLiveSeq >= 1 &&
      this.closureRepo &&
      typeof this.closureRepo.create === 'function'
    ) {
      const bootstrapOutbox = await this.resolveBootstrapOutboxState(eventId, validLiveSeq);
      if (!bootstrapOutbox.ok) {
        await this.deferFoldOutboxRetry(eventId, undefined, 5_000);
        return 'deferred';
      }
      candidateRows = bootstrapOutbox.candidateRows;
      oldest = bootstrapOutbox.oldest;
      const liveSeq = validLiveSeq;
      const initialFoldPublishedSeq = bootstrapOutbox.initialFoldPublishedSeq;
      const liveState = readEventLifecycleState({
        timestamp: live.timestamp,
        ongoing: live.ongoing,
        endTimestamp: live.endTimestamp,
        metadata: live.metadata,
      });
      const liveIngestedMs =
        this.readDocIngestedAtMs(live) ??
        this.toComparableMs(live.createdAt) ??
        this.toComparableMs(live.timestamp);
      const liveIngestedDate = liveIngestedMs !== null ? new Date(liveIngestedMs) : null;
      const liveCollectorNodeId = readSidecarCollectorNodeId(live);
      const rawLiveCollectorMs = readSidecarCollectorOrderMs(live);
      const liveCollectorOrderDate = Number.isFinite(rawLiveCollectorMs)
        ? new Date(rawLiveCollectorMs)
        : null;
      const now = new Date(nowMs);
      try {
        await this.closureRepo.create({
          eventId,
          closed: liveState.isClosed,
          endTimestamp: liveState.isClosed ? this.resolveEffectiveEndTimestamp(live) : null,
          ingestedAt: liveIngestedDate,
          closedIngestedAt: liveState.isClosed ? liveIngestedDate : null,
          collectorNodeId: liveCollectorNodeId,
          collectorOrderAt: liveCollectorOrderDate,
          closedCollectorOrderAt: liveState.isClosed ? liveCollectorOrderDate : null,
          collectorOrderIngestedAt: liveCollectorOrderDate ? liveIngestedDate : null,
          closedCollectorOrderIngestedAt:
            liveState.isClosed && liveCollectorOrderDate ? liveIngestedDate : null,
          closedAt: liveState.isClosed ? now : null,
          revisionSeq: liveSeq,
          foldPublishedSeq: initialFoldPublishedSeq,
          lastAbandonedSeq: 0,
          abandonedSeqs: [],
          abandonedSeqsOverflowThroughSeq: 0,
          abandonedCount: 0,
          liveCommittedSeq: liveSeq,
          hasPendingFoldSnapshots: Boolean(oldest),
          outboxCompactedThroughSeq: 0,
          drainLeaseOwner: null,
          drainLeaseExpiresAt: 0,
          drainLeaseEpoch: 0,
          contentPersistedAt: now,
          contentFingerprint: this.computeSubstantiveFingerprint(live),
          source: live.source,
        });
      } catch (err) {
        const errCode = (err as { code?: unknown } | null)?.code;
        const isDuplicate = errCode === 11000 || /E11000|duplicate key/i.test(String(err));
        if (!isDuplicate) {
          throw err;
        }
      }
      if (typeof this.closureRepo.findOne === 'function') {
        const persisted = await this.closureRepo.findOne(
          { eventId } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
          { lean: true },
        );
        if (persisted) {
          return 'bootstrapped';
        }
      }
    } else {
      const foundRows = await this.outboxRepo.find(
        { eventId } as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
        {
          sort: { seq: 1 },
          limit: 50,
          projection: {
            _id: 1,
            outboxKey: 1,
            eventId: 1,
            seq: 1,
            status: 1,
            fingerprint: 1,
            createdAt: 1,
            emitTs: 1,
          },
          lean: true,
        },
      );
      if (!Array.isArray(foundRows)) {
        await this.deferFoldOutboxRetry(eventId, undefined, 5_000);
        return 'deferred';
      }
      candidateRows = foundRows;
      oldest = candidateRows[0];
    }
    if (!oldest) {
      return 'cleaned';
    }
    if (!live && typeof this.outboxRepo.deleteMany === 'function') {
      const staleRows = candidateRows.filter((r) => {
        const rowMs = this.toComparableMs(r.createdAt) ?? r.emitTs ?? nowMs;
        return nowMs - rowMs > 60_000;
      });
      if (staleRows.length > 0) {
        if (this.closureRepo && typeof this.closureRepo.findOne === 'function') {
          const concurrentLedger = await this.closureRepo.findOne(
            { eventId } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
            { lean: true },
          );
          if (concurrentLedger) {
            return 'bootstrapped';
          }
        }
        const concurrentLive = await this.repo.findOne(
          { eventId } as Partial<GlobalEventDoc> & Record<string, unknown>,
          { lean: true },
        );
        if (concurrentLive) {
          return 'deferred';
        }
        for (const r of staleRows) {
          if (this.closureRepo && typeof this.closureRepo.findOne === 'function') {
            const concurrentLedger = await this.closureRepo.findOne(
              { eventId } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
              { lean: true },
            );
            if (concurrentLedger) {
              return 'bootstrapped';
            }
          }
          const deleteFilter: Record<string, unknown> = {
            ...(r._id !== undefined ? { _id: r._id } : {}),
            outboxKey: r.outboxKey,
            eventId,
            seq: r.seq,
            status: r.status,
            ...(r.fingerprint !== undefined ? { fingerprint: r.fingerprint } : {}),
            ...(r.createdAt instanceof Date ? { createdAt: r.createdAt } : {}),
          };
          await this.outboxRepo.deleteMany(
            deleteFilter as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
          );
        }
        if (staleRows.length === candidateRows.length) {
          return 'cleaned';
        }
      }
    }
    await this.deferFoldOutboxRetry(eventId, undefined, 5_000);
    return 'deferred';
  }

  async reconcileOutboxGap(
    eventId: string,
    missingSeq: number,
    nextRowCreatedAt?: Date,
    nowMs = Date.now(),
  ): Promise<'repaired_committed' | 'repaired_abandoned' | 'in_flight'> {
    await this.ensureInitialized();
    if (!this.outboxRepo || typeof this.outboxRepo.findOne !== 'function') {
      return 'in_flight';
    }
    const outboxKey = `${eventId}#${missingSeq}`;
    const existingRow = await this.outboxRepo.findOne(
      { outboxKey } as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
      { lean: true },
    );
    if (existingRow) {
      return 'in_flight';
    }
    const live = await this.repo.findOne(
      { eventId } as Partial<GlobalEventDoc> & Record<string, unknown>,
      { lean: true },
    );
    const ledger =
      this.closureRepo && typeof this.closureRepo.findOne === 'function'
        ? await this.closureRepo.findOne(
            { eventId } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
            { lean: true },
          )
        : null;
    const legacySnap = ledger
      ? this.findAuthoritativeLegacySnapshot(eventId, ledger, missingSeq)
      : null;
    if (legacySnap && typeof this.outboxRepo.create === 'function') {
      const nextAttemptAt = new Date(nowMs);
      const outboxPayload = {
        outboxKey,
        eventId,
        seq: legacySnap.seq,
        fingerprint: legacySnap.fingerprint,
        emitTs: legacySnap.emitTs,
        event: legacySnap.event,
        status: 'committed' as const,
        attemptCount: 0,
        nextAttemptAt,
      };
      const payloadBytes = this.computeOutboxRowPayloadBytes(outboxPayload);
      try {
        await this.outboxRepo.create({
          ...outboxPayload,
          payloadBytes,
        });
        return 'repaired_committed';
      } catch (err) {
        const errCode = (err as { code?: unknown } | null)?.code;
        const isDuplicate = errCode === 11000 || /E11000|duplicate key/i.test(String(err));
        if (isDuplicate) {
          return 'repaired_committed';
        }
        this.logger.warn(`Failed to repair gap ${outboxKey} from legacy inline snapshot: ${err}`);
        return 'in_flight';
      }
    }
    let claimSuperseded = false;
    const ledgerRevSeq = ledger ? this.readValidLiveRevisionSeq(ledger) : 0;
    if (ledger && this.isSeqAbandonedInLedger(ledger, missingSeq)) {
      const tombstoneRes = await this.ensureAbandonedOutboxTombstone(eventId, missingSeq, nowMs);
      if (tombstoneRes === 'conflict') {
        return 'in_flight';
      }
      if (ledgerRevSeq === missingSeq) {
        await this.clearUncommittedTipFlag(eventId, missingSeq);
      }
      return 'repaired_abandoned';
    }
    const liveSeq = this.readValidLiveRevisionSeq(live);
    if (live && liveSeq === missingSeq) {
      const liveFp = this.computeSubstantiveFingerprint(live);
      const liveClosed = readEventLifecycleState({
        timestamp: live.timestamp,
        ongoing: live.ongoing,
        endTimestamp: live.endTimestamp,
        metadata: live.metadata,
      }).isClosed;
      await this.tryAbandonStaleUnappliedClosingTip(eventId, ledger, missingSeq, liveClosed, nowMs);
      const claimOutcome = await this.claimDurableLiveCommit(eventId, missingSeq, {
        closed: liveClosed,
        contentFingerprint: liveFp,
        allowSupersededUncommittedLive: true,
      });
      if (claimOutcome === 'deferred_closing_tip') {
        await this.deferFoldOutboxRetry(eventId, missingSeq, 5_000).catch(() => undefined);
        return 'in_flight';
      }
      if (claimOutcome === 'claimed' || claimOutcome === 'already_committed') {
        const liveEv = this.toGlobalEvent(live, nowMs, true);
        const ingestedMs =
          this.readDocIngestedAtMs(live) ??
          this.toComparableMs(live.createdAt) ??
          this.toComparableMs(live.timestamp);
        await this.stageOutboxRow(liveEv, live, missingSeq, liveFp, ingestedMs, 'committed');
        return 'repaired_committed';
      }
      claimSuperseded = true;
    }
    const livePassed = Boolean(live && liveSeq > missingSeq);
    const ledgerCommittedSeq = ledger
      ? this.readNonNegativeIntCounter(ledger.liveCommittedSeq)
      : null;
    const ledgerRefMs =
      this.toComparableMs(nextRowCreatedAt ?? ledger?.contentPersistedAt ?? ledger?.createdAt) ??
      nowMs;
    const ledgerPassedAndSafe = Boolean(
      ledger &&
        ledgerRevSeq > missingSeq &&
        ((ledgerCommittedSeq !== null && ledgerCommittedSeq > missingSeq) ||
          claimSuperseded ||
          ((!live || (liveSeq >= 1 && liveSeq < missingSeq)) && nowMs - ledgerRefMs > 60_000)),
    );
    const tipRefMs =
      this.toComparableMs(ledger?.contentPersistedAt ?? ledger?.closedAt ?? ledger?.createdAt) ??
      nowMs;
    const staleUnappliedTipSafe = Boolean(
      ledger &&
        ledgerRevSeq === missingSeq &&
        (ledgerCommittedSeq === null || ledgerCommittedSeq < missingSeq) &&
        (!live || liveSeq < missingSeq) &&
        !this.isSeqAbandonedInLedger(ledger, missingSeq) &&
        nowMs - tipRefMs > 60_000,
    );
    if (
      (livePassed || ledgerPassedAndSafe || staleUnappliedTipSafe) &&
      typeof this.outboxRepo.create === 'function'
    ) {
      const isTipGap = ledgerRevSeq === missingSeq;
      const abandonClaim = await this.claimDurableAbandonment(eventId, missingSeq, {
        keepUncommittedTipUntilTombstone: isTipGap,
      });
      if (abandonClaim === 'committed') {
        return 'in_flight';
      }
      const tombstoneRes = await this.ensureAbandonedOutboxTombstone(eventId, missingSeq, nowMs);
      if (tombstoneRes === 'conflict') {
        return 'in_flight';
      }
      if (isTipGap) {
        await this.clearUncommittedTipFlag(eventId, missingSeq);
      }
      return 'repaired_abandoned';
    }
    return 'in_flight';
  }

  async reconcileStagingOutboxRow(
    eventId: string,
    row: GlobalEventFoldOutboxDoc,
    nowMs = Date.now(),
  ): Promise<'committed' | 'abandoned' | 'in_flight'> {
    await this.ensureInitialized();
    const rowSeq = this.readValidPositiveIntSeq(row?.seq);
    if (rowSeq === null || row.eventId !== eventId || row.outboxKey !== `${eventId}#${rowSeq}`) {
      await this.deferFoldOutboxRetry(eventId, rowSeq ?? undefined, 5_000).catch(() => undefined);
      return 'in_flight';
    }
    const live = await this.repo.findOne(
      { eventId } as Partial<GlobalEventDoc> & Record<string, unknown>,
      { lean: true },
    );
    const ledger =
      this.closureRepo && typeof this.closureRepo.findOne === 'function'
        ? await this.closureRepo.findOne(
            { eventId } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
            { lean: true },
          )
        : null;
    const liveSeq = this.readValidLiveRevisionSeq(live);
    const ledgerCompacted = ledger
      ? this.readNonNegativeIntCounter(ledger.outboxCompactedThroughSeq)
      : null;
    const ledgerCommitted = ledger ? this.readNonNegativeIntCounter(ledger.liveCommittedSeq) : null;
    const createdMs =
      this.toComparableMs(row.createdAt) ?? this.readFiniteBsonNumber(row.emitTs) ?? nowMs;
    const isStale = nowMs - createdMs > 60_000;
    const rowCasBinding = this.buildStagingRowCasBinding(row);
    const markStatus = async (
      status: 'committed' | 'abandoned',
      expectedFingerprint?: string,
    ): Promise<boolean> => {
      if (!this.outboxRepo || typeof this.outboxRepo.updateMany !== 'function') {
        return true;
      }
      if (
        status === 'committed' &&
        (typeof expectedFingerprint !== 'string' || expectedFingerprint.length === 0)
      ) {
        return false;
      }
      const update: Partial<GlobalEventFoldOutboxDoc> =
        status === 'abandoned'
          ? {
              status: 'abandoned',
              event: {},
              payloadBytes: 2,
              fingerprint: ABANDONED_OUTBOX_FINGERPRINT,
              nextAttemptAt: new Date(nowMs),
            }
          : { status: 'committed', nextAttemptAt: new Date(nowMs) };
      const modified = await this.outboxRepo.updateMany(
        (status === 'committed'
          ? this.buildValidStagingPromotionFilter(
              eventId,
              rowSeq,
              expectedFingerprint,
              rowCasBinding,
            )
          : this.buildOutboxIdentityFilter(eventId, rowSeq, {
              status: 'staging',
            })) as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
        update,
      );
      if (modified > 0 && status === 'abandoned') {
        row.event = {};
        row.payloadBytes = 2;
        row.fingerprint = ABANDONED_OUTBOX_FINGERPRINT;
        row.status = 'abandoned';
      } else if (modified > 0 && status === 'committed') {
        row.status = 'committed';
      }
      return modified > 0;
    };
    const legacySnap = ledger
      ? this.findAuthoritativeLegacySnapshot(eventId, ledger, rowSeq)
      : null;
    const resolveLostCas = async (): Promise<'committed' | 'abandoned' | 'in_flight'> => {
      const effLedger =
        this.closureRepo && typeof this.closureRepo.findOne === 'function'
          ? await this.closureRepo
              .findOne({ eventId } as Partial<GlobalEventClosureDoc> & Record<string, unknown>, {
                lean: true,
              })
              .catch(() => ledger)
          : ledger;
      const freshLegacySnap = effLedger
        ? this.findAuthoritativeLegacySnapshot(eventId, effLedger, rowSeq)
        : null;
      if (effLedger && this.isSeqDefinitivelyAbandonedInLedger(effLedger, rowSeq)) {
        return 'abandoned';
      }
      if (this.outboxRepo && typeof this.outboxRepo.findOne === 'function') {
        const fresh = await this.outboxRepo.findOne(
          { outboxKey: row.outboxKey } as Partial<GlobalEventFoldOutboxDoc> &
            Record<string, unknown>,
          { lean: true },
        );
        if (this.isValidCommittedOutboxRow(fresh, eventId, rowSeq)) {
          const ledgerSeq = effLedger ? this.readValidLiveRevisionSeq(effLedger) : 0;
          const matchesTip =
            !effLedger ||
            rowSeq !== ledgerSeq ||
            typeof effLedger.contentFingerprint !== 'string' ||
            effLedger.contentFingerprint.length === 0 ||
            fresh.fingerprint === effLedger.contentFingerprint;
          const matchesLegacy =
            !freshLegacySnap || fresh.fingerprint === freshLegacySnap.fingerprint;
          if (
            matchesTip &&
            matchesLegacy &&
            typeof fresh.fingerprint === 'string' &&
            fresh.fingerprint.length > 0 &&
            this.doesOutboxPayloadMatchFingerprint(fresh.event, fresh.fingerprint)
          ) {
            row.fingerprint = fresh.fingerprint;
            row.emitTs = fresh.emitTs;
            row.event = fresh.event;
            row.payloadBytes = fresh.payloadBytes;
            row.status = 'committed';
            return 'committed';
          }
          return 'in_flight';
        }
        if ((fresh as { status?: unknown } | null)?.status === 'abandoned') {
          return freshLegacySnap !== null ? 'in_flight' : 'abandoned';
        }
      }
      if (effLedger && !freshLegacySnap && this.isSeqAbandonedInLedger(effLedger, rowSeq)) {
        return 'abandoned';
      }
      return 'in_flight';
    };
    const abandonViaLedger = async (): Promise<'committed' | 'abandoned' | 'in_flight'> => {
      const abandonClaim = await this.claimDurableAbandonment(eventId, rowSeq);
      if (abandonClaim === 'committed') {
        if (
          this.isValidStagingOutboxRow(row, eventId, rowSeq) &&
          typeof row.fingerprint === 'string' &&
          row.fingerprint.length > 0 &&
          (!legacySnap || row.fingerprint === legacySnap.fingerprint) &&
          this.doesOutboxPayloadMatchFingerprint(row.event, row.fingerprint)
        ) {
          return (await markStatus('committed', legacySnap?.fingerprint ?? row.fingerprint))
            ? 'committed'
            : resolveLostCas();
        }
        return resolveLostCas();
      }
      return (await markStatus('abandoned')) ? 'abandoned' : resolveLostCas();
    };
    if (ledgerCompacted !== null && ledgerCompacted >= rowSeq) {
      return (await markStatus('abandoned')) ? 'abandoned' : resolveLostCas();
    }
    if (legacySnap !== null) {
      const rowMatchesLegacy =
        this.isValidStagingOutboxRow(row, eventId, rowSeq) &&
        row.fingerprint === legacySnap.fingerprint &&
        this.doesOutboxPayloadMatchFingerprint(row.event, legacySnap.fingerprint);
      if (rowMatchesLegacy) {
        return (await markStatus('committed', legacySnap.fingerprint))
          ? 'committed'
          : resolveLostCas();
      }
      if (this.outboxRepo && typeof this.outboxRepo.updateMany === 'function') {
        await this.outboxRepo.updateMany(
          this.buildOutboxIdentityFilter(eventId, rowSeq, {
            status: 'staging',
          }) as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
          { nextAttemptAt: new Date(nowMs + 5_000) },
        );
      }
      return 'in_flight';
    }
    if (ledger && this.isSeqAbandonedInLedger(ledger, rowSeq)) {
      return (await markStatus('abandoned')) ? 'abandoned' : resolveLostCas();
    }
    if (live && liveSeq === rowSeq) {
      const liveFp = this.computeSubstantiveFingerprint(live);
      const liveClosed = readEventLifecycleState({
        timestamp: live.timestamp,
        ongoing: live.ongoing,
        endTimestamp: live.endTimestamp,
        metadata: live.metadata,
      }).isClosed;
      await this.tryAbandonStaleUnappliedClosingTip(eventId, ledger, rowSeq, liveClosed, nowMs);
      const claimOutcome = await this.claimDurableLiveCommit(eventId, rowSeq, {
        closed: liveClosed,
        contentFingerprint: liveFp,
        allowSupersededUncommittedLive: true,
      });
      if (claimOutcome === 'deferred_closing_tip') {
        await this.deferFoldOutboxRetry(eventId, rowSeq, 5_000).catch(() => undefined);
        return 'in_flight';
      }
      if (claimOutcome === 'abandoned_lost' || claimOutcome === 'superseded_lost') {
        return abandonViaLedger();
      }
      if (
        liveFp === row.fingerprint &&
        this.isValidStagingOutboxRow(row, eventId, rowSeq) &&
        this.doesOutboxPayloadMatchFingerprint(row.event, liveFp)
      ) {
        return (await markStatus('committed', liveFp)) ? 'committed' : resolveLostCas();
      }
      const liveEv = this.toGlobalEvent(live, nowMs, true);
      const ingestedMs =
        this.readDocIngestedAtMs(live) ??
        this.toComparableMs(live.createdAt) ??
        this.toComparableMs(live.timestamp);
      const snap = this.buildRevisionSnapshot(liveEv, live, rowSeq, liveFp, ingestedMs);
      const nextAttemptAt = new Date(nowMs);
      const payloadBytes = this.computeOutboxRowPayloadBytes({
        outboxKey: row.outboxKey,
        eventId,
        seq: rowSeq,
        fingerprint: snap.fingerprint,
        emitTs: snap.emitTs,
        event: snap.event,
        status: 'committed',
        attemptCount: row.attemptCount ?? 0,
        nextAttemptAt,
      });
      if (!this.outboxRepo || typeof this.outboxRepo.updateMany !== 'function') {
        row.fingerprint = snap.fingerprint;
        row.emitTs = snap.emitTs;
        row.event = snap.event;
        row.payloadBytes = payloadBytes;
        row.status = 'committed';
        return 'committed';
      }
      const modified = await this.outboxRepo.updateMany(
        this.buildOutboxIdentityFilter(eventId, rowSeq, {
          status: 'staging',
        }) as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
        {
          fingerprint: snap.fingerprint,
          emitTs: snap.emitTs,
          event: snap.event,
          payloadBytes,
          status: 'committed',
          nextAttemptAt: new Date(nowMs),
        },
      );
      if (modified > 0) {
        row.fingerprint = snap.fingerprint;
        row.emitTs = snap.emitTs;
        row.event = snap.event;
        row.payloadBytes = payloadBytes;
        row.status = 'committed';
        return 'committed';
      }
      return resolveLostCas();
    }
    if (ledger && ledgerCommitted !== null && ledgerCommitted === rowSeq) {
      const ledgerTipFp =
        this.readValidLiveRevisionSeq(ledger) === rowSeq &&
        typeof ledger.contentFingerprint === 'string' &&
        ledger.contentFingerprint.length > 0
          ? ledger.contentFingerprint
          : undefined;
      if (
        this.isValidStagingOutboxRow(row, eventId, rowSeq) &&
        typeof row.fingerprint === 'string' &&
        row.fingerprint.length > 0 &&
        (ledgerTipFp === undefined
          ? this.doesOutboxPayloadMatchFingerprint(row.event, row.fingerprint)
          : ledgerTipFp === row.fingerprint &&
            this.doesOutboxPayloadMatchFingerprint(row.event, ledgerTipFp))
      ) {
        return (await markStatus('committed', ledgerTipFp ?? row.fingerprint))
          ? 'committed'
          : resolveLostCas();
      }
      const freshLive = await this.repo.findOne(
        { eventId } as Partial<GlobalEventDoc> & Record<string, unknown>,
        { lean: true },
      );
      if (freshLive && this.readValidLiveRevisionSeq(freshLive) === rowSeq) {
        const liveFp = this.computeSubstantiveFingerprint(freshLive);
        if (
          liveFp === row.fingerprint &&
          this.isValidStagingOutboxRow(row, eventId, rowSeq) &&
          this.doesOutboxPayloadMatchFingerprint(row.event, liveFp)
        ) {
          return (await markStatus('committed', liveFp)) ? 'committed' : resolveLostCas();
        }
        const liveEv = this.toGlobalEvent(freshLive, nowMs, true);
        const ingestedMs =
          this.readDocIngestedAtMs(freshLive) ??
          this.toComparableMs(freshLive.createdAt) ??
          this.toComparableMs(freshLive.timestamp);
        const snap = this.buildRevisionSnapshot(liveEv, freshLive, rowSeq, liveFp, ingestedMs);
        const nextAttemptAt = new Date(nowMs);
        const payloadBytes = this.computeOutboxRowPayloadBytes({
          outboxKey: row.outboxKey,
          eventId,
          seq: rowSeq,
          fingerprint: snap.fingerprint,
          emitTs: snap.emitTs,
          event: snap.event,
          status: 'committed',
          attemptCount: row.attemptCount ?? 0,
          nextAttemptAt,
        });
        if (!this.outboxRepo || typeof this.outboxRepo.updateMany !== 'function') {
          row.fingerprint = snap.fingerprint;
          row.emitTs = snap.emitTs;
          row.event = snap.event;
          row.payloadBytes = payloadBytes;
          row.status = 'committed';
          return 'committed';
        }
        const modified = await this.outboxRepo.updateMany(
          this.buildOutboxIdentityFilter(eventId, rowSeq, {
            status: 'staging',
          }) as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
          {
            fingerprint: snap.fingerprint,
            emitTs: snap.emitTs,
            event: snap.event,
            payloadBytes,
            status: 'committed',
            nextAttemptAt: new Date(nowMs),
          },
        );
        if (modified > 0) {
          row.fingerprint = snap.fingerprint;
          row.emitTs = snap.emitTs;
          row.event = snap.event;
          row.payloadBytes = payloadBytes;
          row.status = 'committed';
          return 'committed';
        }
        return resolveLostCas();
      }
      if (this.outboxRepo && typeof this.outboxRepo.updateMany === 'function') {
        await this.outboxRepo.updateMany(
          this.buildOutboxIdentityFilter(eventId, rowSeq, {
            status: 'staging',
          }) as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
          { nextAttemptAt: new Date(nowMs + 5_000) },
        );
      }
      return 'in_flight';
    }
    if (live && liveSeq > rowSeq) {
      return abandonViaLedger();
    }
    if (!live && ledger) {
      if (ledgerCommitted !== null && ledgerCommitted > rowSeq) {
        return abandonViaLedger();
      }
      const rowClosed = readEventLifecycleState(
        (row.event as Record<string, unknown> | undefined) ?? {},
      ).isClosed;
      if (
        this.isSupersededByCurrentLedger(ledger, rowSeq, {
          closed: rowClosed,
          contentFingerprint: row.fingerprint,
        })
      ) {
        return abandonViaLedger();
      }
    }
    if (isStale) {
      return abandonViaLedger();
    }
    if (this.outboxRepo && typeof this.outboxRepo.updateMany === 'function') {
      await this.outboxRepo.updateMany(
        this.buildOutboxIdentityFilter(eventId, rowSeq, {
          status: 'staging',
        }) as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
        { nextAttemptAt: new Date(nowMs + 5_000) },
      );
    }
    return 'in_flight';
  }

  async deferFoldOutboxRetry(eventId: string, seq?: number, delayMs?: number): Promise<void> {
    if (!this.outboxRepo || typeof this.outboxRepo.find !== 'function') {
      return;
    }
    const filter: Record<string, unknown> = {
      eventId,
      status: { $in: ['staging', 'committed', 'abandoned'] },
      ...(typeof seq === 'number' ? { seq: { $gte: seq } } : {}),
    };
    const headRows = await this.outboxRepo.find(
      filter as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
      {
        sort: { seq: 1 },
        limit: 1,
        projection: { attemptCount: 1, outboxKey: 1, _id: 1 },
        lean: true,
      },
    );
    if (!Array.isArray(headRows) || headRows.length === 0) return;
    const head = headRows[0];
    if (!head) return;
    const now = Date.now();
    const nextAttempts = (head.attemptCount ?? 0) + 1;
    const backoff = delayMs ?? Math.min(300_000, 15_000 * 2 ** Math.min(nextAttempts, 5));
    const update = { attemptCount: nextAttempts, nextAttemptAt: new Date(now + backoff) };
    if (typeof this.outboxRepo.updateMany === 'function') {
      await this.outboxRepo.updateMany(
        filter as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
        update,
      );
    } else if (head._id && typeof this.outboxRepo.updateById === 'function') {
      await this.outboxRepo.updateById(head._id, update);
    }
  }

  async cleanupCoveredFoldOutboxRows(eventId: string, coveredThroughSeq: number): Promise<number> {
    await this.ensureInitialized();
    if (
      !Number.isSafeInteger(coveredThroughSeq) ||
      coveredThroughSeq <= 0 ||
      !this.outboxRepo ||
      typeof this.outboxRepo.find !== 'function' ||
      typeof this.outboxRepo.deleteMany !== 'function'
    ) {
      return 0;
    }
    const stale = await this.outboxRepo.find(
      {
        eventId,
        seq: { $gte: 1, $lte: coveredThroughSeq },
      } as unknown as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
      {
        sort: { seq: 1 },
        limit: 200,
        projection: { _id: 1, outboxKey: 1, eventId: 1, seq: 1 },
        lean: true,
      },
    );
    if (!Array.isArray(stale)) {
      return 0;
    }
    let deleted = 0;
    for (const row of stale) {
      const rowSeq = row ? this.readValidPositiveIntSeq(row.seq) : null;
      if (
        !row ||
        row.eventId !== eventId ||
        rowSeq === null ||
        rowSeq > coveredThroughSeq ||
        typeof row.outboxKey !== 'string' ||
        row.outboxKey !== `${eventId}#${rowSeq}`
      ) {
        continue;
      }
      deleted += await this.outboxRepo.deleteMany(
        this.buildOutboxIdentityFilter(eventId, rowSeq, {
          id: row._id,
          maxSeq: coveredThroughSeq,
        }) as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
      );
    }
    return deleted;
  }

  async deleteFoldOutboxRowsByKeys(outboxKeys: string[]): Promise<void> {
    if (
      outboxKeys.length === 0 ||
      !this.outboxRepo ||
      typeof this.outboxRepo.deleteMany !== 'function'
    ) {
      return;
    }
    await this.outboxRepo.deleteMany({
      outboxKey: { $in: outboxKeys },
    } as unknown as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>);
  }

  async markFoldPublished(
    eventId: string,
    revisionSeq: number,
    options?: {
      abandoned?: boolean;
      expectedPrevPublished?: number;
      releaseLease?: { owner: string; epoch: number };
      skipOutboxCleanup?: boolean;
    },
  ): Promise<boolean> {
    await this.ensureInitialized();
    if (!this.closureRepo || typeof this.closureRepo.findOne !== 'function' || revisionSeq <= 0) {
      return false;
    }
    if (
      !options?.abandoned &&
      typeof options?.expectedPrevPublished === 'number' &&
      typeof this.closureRepo.updateMany === 'function'
    ) {
      const fastFilter: Record<string, unknown> = {
        eventId,
      };
      const fastExprs: Array<Record<string, unknown>> = [];
      this.applyCasCounterCondition(
        fastFilter,
        fastExprs,
        'revisionSeq',
        revisionSeq,
        revisionSeq,
        1,
      );
      this.applyCasCounterCondition(fastFilter, fastExprs, 'outboxCompactedThroughSeq', 0, 0);
      this.applyCasCounterCondition(
        fastFilter,
        fastExprs,
        'foldPublishedSeq',
        options.expectedPrevPublished,
        options.expectedPrevPublished,
      );
      if (options.releaseLease) {
        fastFilter['drainLeaseOwner'] = options.releaseLease.owner;
        fastExprs.push(
          { $eq: [{ $type: '$drainLeaseOwner' }, 'string'] },
          { $eq: ['$drainLeaseOwner', { $literal: options.releaseLease.owner }] },
        );
        this.applyCasCounterCondition(
          fastFilter,
          fastExprs,
          'drainLeaseEpoch',
          options.releaseLease.epoch,
          options.releaseLease.epoch,
        );
      }
      this.attachCasExprs(fastFilter, fastExprs);
      const modified = await this.closureRepo.updateMany(
        fastFilter as unknown as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
        {
          foldPublishedSeq: revisionSeq,
          hasPendingFoldSnapshots: false,
          hasUncommittedTip: false,
          ...(options.releaseLease ? { drainLeaseOwner: null, drainLeaseExpiresAt: 0 } : {}),
        },
      );
      if (modified > 0) {
        if (
          !options.skipOutboxCleanup &&
          this.outboxRepo &&
          typeof this.outboxRepo.deleteMany === 'function'
        ) {
          await this.cleanupCoveredFoldOutboxRows(eventId, revisionSeq);
        }
        return true;
      }
    }
    let releasedLease = false;
    try {
      for (let attempt = 0; attempt < 8; attempt++) {
        const existing = await this.closureRepo.findOne(
          { eventId } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
          { lean: true },
        );
        if (!existing) return false;
        const parsedPublished = this.readNonNegativeIntCounter(existing.foldPublishedSeq);
        const parsedCompacted = this.readNonNegativeIntCounter(existing.outboxCompactedThroughSeq);
        const prevPublished = parsedPublished ?? 0;
        const compactedThrough = parsedCompacted ?? 0;
        const expectedNext = Math.max(prevPublished, compactedThrough) + 1;
        if (revisionSeq > expectedNext) {
          this.logger.warn(
            `Ignoring non-contiguous markFoldPublished(${eventId}, seq=${revisionSeq}); expected <= ${expectedNext} (foldPublishedSeq=${prevPublished}, outboxCompactedThroughSeq=${compactedThrough})`,
          );
          return false;
        }
        const nextPublished = Math.max(prevPublished, revisionSeq);
        let abandonedTrackingPatch: Partial<GlobalEventClosureDoc> = {};
        if (options?.abandoned) {
          const existingCommitted = this.readNonNegativeIntCounter(existing.liveCommittedSeq);
          if (
            (existingCommitted !== null && existingCommitted === revisionSeq) ||
            this.findAuthoritativeLegacySnapshot(eventId, existing, revisionSeq) !== null
          ) {
            this.logger.warn(
              `Refusing to mark committed or authoritative legacy revision ${eventId}#${revisionSeq} as abandoned in markFoldPublished`,
            );
            return false;
          }
          abandonedTrackingPatch = this.buildAbandonedLedgerPatch(existing, revisionSeq).patch;
        }
        const existingRevSeq = this.readValidLiveRevisionSeq(existing);
        const casPayload: Partial<GlobalEventClosureDoc> = {
          foldPublishedSeq: nextPublished,
          ...abandonedTrackingPatch,
          ...(existingRevSeq >= 1 && nextPublished >= existingRevSeq
            ? { hasUncommittedTip: false }
            : {}),
        };
        let advanced = prevPublished >= revisionSeq;
        if (!advanced) {
          if (typeof this.closureRepo.updateMany === 'function') {
            const parsedRevSeq = existingRevSeq;
            const parsedCommitted = this.readNonNegativeIntCounter(existing.liveCommittedSeq);
            const parsedAbandoned = this.readNonNegativeIntCounter(existing.lastAbandonedSeq);
            const parsedAbandonedCount = this.readNonNegativeIntCounter(existing.abandonedCount);
            const shouldUnsetLegacySnapshots =
              Array.isArray(existing.revisionSnapshots) &&
              existing.revisionSnapshots.length > 0 &&
              (() => {
                const nextLedgerView: GlobalEventClosureDoc = {
                  ...this.toPlainLedger(existing),
                  ...casPayload,
                };
                const nextCovered = Math.max(nextPublished, compactedThrough);
                const rawNextCommitted = (nextLedgerView as unknown as Record<string, unknown>)[
                  'liveCommittedSeq'
                ];
                const hasPersistedNextCommitted =
                  rawNextCommitted !== undefined && rawNextCommitted !== null;
                const nextCommitted =
                  this.readNonNegativeIntCounter(nextLedgerView.liveCommittedSeq) ?? 0;
                const hasUnpublishedValidSnap = existing.revisionSnapshots.some((s) => {
                  const parsed = this.parseValidLegacyRevisionSnapshot(s, eventId);
                  return (
                    parsed !== null &&
                    parsed.seq > nextCovered &&
                    !this.isSeqDefinitivelyAbandonedInLedger(nextLedgerView, parsed.seq) &&
                    (!this.isSeqCoarselyAbandonedInLedger(nextLedgerView, parsed.seq) ||
                      !hasPersistedNextCommitted ||
                      parsed.seq <= nextCommitted)
                  );
                });
                if (hasUnpublishedValidSnap) return false;
                if (nextCommitted > nextCovered) {
                  if (!this.isSeqAbandonedInLedger(nextLedgerView, nextCommitted)) {
                    return false;
                  }
                  const overflowThrough =
                    this.readNonNegativeIntCounter(
                      nextLedgerView.abandonedSeqsOverflowThroughSeq,
                    ) ?? 0;
                  const scanStart = Math.max(nextCovered + 1, overflowThrough + 1);
                  if (scanStart <= nextCommitted - 1) {
                    const scanLimit = Math.min(nextCommitted - 1, scanStart + 1024);
                    for (let cand = scanStart; cand <= scanLimit; cand += 1) {
                      if (!this.isSeqAbandonedInLedger(nextLedgerView, cand)) {
                        return false;
                      }
                    }
                    if (scanLimit < nextCommitted - 1) {
                      return false;
                    }
                  }
                }
                return true;
              })();
            const condFilter: Record<string, unknown> = {
              ...(existing._id !== undefined ? { _id: existing._id } : { eventId }),
              contentFingerprint: existing.contentFingerprint ?? null,
            };
            const malformedExprs: Array<Record<string, unknown>> = [];
            this.applyCasCounterCondition(
              condFilter,
              malformedExprs,
              'foldPublishedSeq',
              existing.foldPublishedSeq,
              parsedPublished,
            );
            this.applyCasCounterCondition(
              condFilter,
              malformedExprs,
              'revisionSeq',
              existing.revisionSeq,
              parsedRevSeq >= 1 ? parsedRevSeq : null,
              1,
            );
            this.applyCasCounterCondition(
              condFilter,
              malformedExprs,
              'outboxCompactedThroughSeq',
              existing.outboxCompactedThroughSeq,
              parsedCompacted,
            );
            if (options?.abandoned || shouldUnsetLegacySnapshots) {
              this.applyCasCounterCondition(
                condFilter,
                malformedExprs,
                'liveCommittedSeq',
                existing.liveCommittedSeq,
                parsedCommitted,
              );
            }
            if (options?.abandoned) {
              this.applyCasCounterCondition(
                condFilter,
                malformedExprs,
                'lastAbandonedSeq',
                existing.lastAbandonedSeq,
                parsedAbandoned,
              );
              this.applyCasCounterCondition(
                condFilter,
                malformedExprs,
                'abandonedCount',
                existing.abandonedCount,
                parsedAbandonedCount,
              );
            }
            this.attachCasExprs(condFilter, malformedExprs);
            const updatePayload = shouldUnsetLegacySnapshots
              ? ({
                  $set: casPayload,
                  $unset: { revisionSnapshots: 1 },
                } as unknown as Partial<GlobalEventClosureDoc>)
              : casPayload;
            const modified = await this.closureRepo.updateMany(
              condFilter as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
              updatePayload,
            );
            if (modified === 0) continue;
            advanced = true;
          } else {
            const tombId =
              existing._id?.toString() ??
              ((existing as unknown as Record<string, unknown>)['id'] as string | undefined);
            if (tombId && typeof this.closureRepo.updateById === 'function') {
              await this.closureRepo.updateById(tombId, casPayload);
            }
            advanced = true;
          }
        }
        if (
          advanced &&
          !options?.skipOutboxCleanup &&
          this.outboxRepo &&
          typeof this.outboxRepo.deleteMany === 'function'
        ) {
          await this.cleanupCoveredFoldOutboxRows(eventId, nextPublished);
        }
        return advanced;
      }
      throw new Error(`Exhausted CAS retries in markFoldPublished(${eventId}, seq=${revisionSeq})`);
    } finally {
      if (options?.releaseLease && !releasedLease) {
        releasedLease = true;
        await this.releaseFoldDrainLease(eventId, options.releaseLease).catch(() => undefined);
      }
    }
  }

  async listPendingFoldOutboxEventIds(limit = 50, nowMs = Date.now()): Promise<string[]> {
    await this.ensureInitialized();
    if (!this.outboxRepo || typeof this.outboxRepo.find !== 'function') {
      return [];
    }
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const batchSize = Math.max(30, Math.min(300, safeLimit * 3));
    const checkedEventIds = new Set<string>();
    const ids: string[] = [];
    const nowDate = new Date(nowMs);
    const sweepSeq = ++this.outboxSweepSeq;
    type OutboxCursor = { nextAttemptAtMs: number | null; seq: number; eventId: string };
    const cmpCursor = (a: OutboxCursor, b: OutboxCursor): number => {
      if (a.nextAttemptAtMs !== b.nextAttemptAtMs) {
        if (a.nextAttemptAtMs === null) return -1;
        if (b.nextAttemptAtMs === null) return 1;
        return a.nextAttemptAtMs < b.nextAttemptAtMs ? -1 : 1;
      }
      if (a.seq !== b.seq) return a.seq < b.seq ? -1 : 1;
      return a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0;
    };
    const scanIndexedOutbox = async (targetCap: number): Promise<void> => {
      const initialCursor: OutboxCursor | null =
        this.outboxScanCursor &&
        (this.outboxScanCursor.nextAttemptAtMs === null ||
          this.outboxScanCursor.nextAttemptAtMs <= nowMs)
          ? this.outboxScanCursor
          : null;
      let outboxCursor: OutboxCursor | null = initialCursor;
      let wrappedOutbox = false;
      let doneOutbox = false;
      for (let page = 0; page < 8 && ids.length < targetCap && !doneOutbox; page++) {
        const baseDueClause = {
          $or: [{ nextAttemptAt: { $lte: nowDate } }, { nextAttemptAt: null }],
        };
        const filter: Record<string, unknown> = {
          status: { $in: ['committed', 'staging', 'abandoned'] },
          eventId: {
            $type: 'string',
            $gt: '',
            ...(checkedEventIds.size > 0 ? { $nin: Array.from(checkedEventIds) } : {}),
          },
          $expr: {
            $and: [
              { $eq: [{ $type: '$eventId' }, 'string'] },
              { $ne: ['$eventId', { $literal: '' }] },
            ],
          },
        };
        if (outboxCursor === null) {
          filter['$or'] = baseDueClause.$or;
        } else if (outboxCursor.nextAttemptAtMs === null) {
          filter['$or'] = [
            { nextAttemptAt: null, seq: { $gt: outboxCursor.seq } },
            { nextAttemptAt: null, seq: outboxCursor.seq, eventId: { $gt: outboxCursor.eventId } },
            { nextAttemptAt: { $lte: nowDate } },
          ];
        } else {
          const cursorDate = new Date(outboxCursor.nextAttemptAtMs);
          filter['$or'] = [
            { nextAttemptAt: { $gt: cursorDate, $lte: nowDate } },
            { nextAttemptAt: cursorDate, seq: { $gt: outboxCursor.seq } },
            {
              nextAttemptAt: cursorDate,
              seq: outboxCursor.seq,
              eventId: { $gt: outboxCursor.eventId },
            },
          ];
        }
        const rows = await this.outboxRepo!.find(
          filter as unknown as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
          {
            limit: batchSize,
            sort: { nextAttemptAt: 1, seq: 1, eventId: 1 },
            projection: { eventId: 1, seq: 1, nextAttemptAt: 1 },
            lean: true,
          },
        );
        if (!Array.isArray(rows) || rows.length === 0) {
          if (outboxCursor !== null && initialCursor !== null && !wrappedOutbox) {
            outboxCursor = null;
            wrappedOutbox = true;
            continue;
          }
          outboxCursor = null;
          break;
        }
        const pageOrder: string[] = [];
        const minDueSeqByEvent = new Map<string, number>();
        const firstCursorByEvent = new Map<string, OutboxCursor>();
        let lastRowCursor: OutboxCursor | null = null;
        let hitWrapCutoff = false;
        for (const r of rows) {
          if (!r || typeof r.eventId !== 'string' || r.eventId.length === 0) continue;
          const seqVal = this.readValidPositiveIntSeq(r.seq) ?? 1;
          const attMs = this.toComparableMs(r.nextAttemptAt);
          const rowCur: OutboxCursor = { nextAttemptAtMs: attMs, seq: seqVal, eventId: r.eventId };
          if (wrappedOutbox && initialCursor !== null && cmpCursor(rowCur, initialCursor) > 0) {
            hitWrapCutoff = true;
            break;
          }
          lastRowCursor = rowCur;
          if (!firstCursorByEvent.has(r.eventId)) {
            firstCursorByEvent.set(r.eventId, rowCur);
          }
          if (checkedEventIds.has(r.eventId)) continue;
          const prevMin = minDueSeqByEvent.get(r.eventId);
          if (prevMin === undefined) {
            pageOrder.push(r.eventId);
            minDueSeqByEvent.set(r.eventId, seqVal);
          } else if (seqVal < prevMin) {
            minDueSeqByEvent.set(r.eventId, seqVal);
          }
        }
        const pendingCheckIds = pageOrder.filter((eid) => (minDueSeqByEvent.get(eid) ?? 1) > 1);
        const blockedEvents = new Set<string>();
        const CHUNK_SIZE = 50;
        for (let i = 0; i < pendingCheckIds.length; i += CHUNK_SIZE) {
          const chunkIds = pendingCheckIds.slice(i, i + CHUNK_SIZE);
          if (typeof this.outboxRepo!.aggregate === 'function') {
            let grouped:
              | Array<{ _id?: unknown; minSeq?: unknown; nextAttemptAt?: unknown }>
              | undefined;
            try {
              grouped = await this.outboxRepo!.aggregate<{
                _id?: unknown;
                minSeq?: unknown;
                nextAttemptAt?: unknown;
              }>([
                {
                  $match: {
                    $or: chunkIds.map((eid) => ({
                      eventId: eid,
                      seq: { $lt: minDueSeqByEvent.get(eid)! },
                    })),
                    status: { $in: ['committed', 'staging', 'abandoned'] },
                  },
                },
                { $sort: { eventId: 1, seq: 1 } },
                {
                  $group: {
                    _id: '$eventId',
                    minSeq: { $first: '$seq' },
                    nextAttemptAt: { $first: '$nextAttemptAt' },
                  },
                },
              ]);
            } catch {
              grouped = undefined;
            }
            if (!Array.isArray(grouped)) {
              for (const eid of chunkIds) {
                blockedEvents.add(eid);
              }
              continue;
            }
            for (const g of grouped) {
              if (!g || typeof g._id !== 'string') continue;
              const earliestAttemptMs = this.toComparableMs(g.nextAttemptAt);
              if (earliestAttemptMs !== null && earliestAttemptMs > nowMs) {
                blockedEvents.add(g._id);
              }
            }
            continue;
          }
          const remaining = new Set(chunkIds);
          let needsIndividualFallback = false;
          for (let round = 0; round < 10 && remaining.size > 0; round++) {
            const remList = Array.from(remaining);
            // Query ALL earlier pending rows (not only deferred ones) sorted by seq asc so the
            // first row returned per event is its earliest pending sequence.
            let earlierRows: GlobalEventFoldOutboxDoc[] | undefined;
            try {
              earlierRows = await this.outboxRepo!.find(
                {
                  $or: remList.map((eid) => ({
                    eventId: eid,
                    seq: { $lt: minDueSeqByEvent.get(eid)! },
                  })),
                  status: { $in: ['committed', 'staging', 'abandoned'] },
                } as unknown as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
                {
                  sort: { seq: 1 },
                  limit: 200,
                  projection: { eventId: 1, seq: 1, nextAttemptAt: 1 },
                  lean: true,
                },
              );
            } catch {
              needsIndividualFallback = true;
              break;
            }
            if (!Array.isArray(earlierRows)) {
              needsIndividualFallback = true;
              break;
            }
            let resolvedThisRound = 0;
            for (const er of earlierRows) {
              const erSeq = this.readValidPositiveIntSeq(er?.seq);
              if (
                er &&
                typeof er.eventId === 'string' &&
                er.eventId.length > 0 &&
                erSeq !== null &&
                erSeq < (minDueSeqByEvent.get(er.eventId) ?? 1) &&
                remaining.has(er.eventId)
              ) {
                const earliestAttemptMs = this.toComparableMs(er.nextAttemptAt);
                if (earliestAttemptMs !== null && earliestAttemptMs > nowMs) {
                  blockedEvents.add(er.eventId);
                }
                remaining.delete(er.eventId);
                resolvedThisRound += 1;
              }
            }
            needsIndividualFallback = earlierRows.length >= 200;
            if (!needsIndividualFallback || resolvedThisRound === 0) {
              break;
            }
          }
          if (needsIndividualFallback && remaining.size > 0) {
            for (const eid of Array.from(remaining)) {
              try {
                const earliest = await this.outboxRepo!.find(
                  {
                    eventId: eid,
                    seq: { $lt: minDueSeqByEvent.get(eid)! },
                    status: { $in: ['committed', 'staging', 'abandoned'] },
                  } as unknown as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
                  {
                    sort: { seq: 1 },
                    limit: 1,
                    projection: { eventId: 1, seq: 1, nextAttemptAt: 1 },
                    lean: true,
                  },
                );
                if (Array.isArray(earliest)) {
                  if (earliest.length > 0) {
                    const earliestAttemptMs = this.toComparableMs(earliest[0]?.nextAttemptAt);
                    if (earliestAttemptMs !== null && earliestAttemptMs > nowMs) {
                      blockedEvents.add(eid);
                    }
                  }
                  remaining.delete(eid);
                }
              } catch {
                // Indeterminate read stays in `remaining` and fails closed below.
              }
            }
            for (const eid of remaining) {
              blockedEvents.add(eid);
            }
          }
        }
        for (const eid of pageOrder) {
          checkedEventIds.add(eid);
          if (blockedEvents.has(eid)) continue;
          ids.push(eid);
          if (ids.length >= targetCap) {
            outboxCursor = firstCursorByEvent.get(eid) ?? lastRowCursor;
            doneOutbox = true;
            break;
          }
        }
        if (doneOutbox) break;
        if (hitWrapCutoff) {
          outboxCursor = null;
          break;
        }
        if (rows.length < batchSize) {
          if (initialCursor !== null && !wrappedOutbox) {
            outboxCursor = null;
            wrappedOutbox = true;
            continue;
          }
          outboxCursor = null;
          break;
        }
        if (
          !lastRowCursor ||
          (outboxCursor !== null && cmpCursor(lastRowCursor, outboxCursor) <= 0)
        ) {
          outboxCursor = null;
          break;
        }
        outboxCursor = lastRowCursor;
      }
      this.outboxScanCursor = outboxCursor;
      if (
        ids.length >= targetCap &&
        targetCap >= 100 &&
        nowMs - this.lastOutboxBacklogWarnMs >= 5 * 60_000
      ) {
        this.lastOutboxBacklogWarnMs = nowMs;
        this.logger.warn(
          `Fold outbox backlog reached scan cap (${ids.length}/${targetCap}); verify Fold journal availability`,
        );
      }
    };

    const scanLegacySnapshots = async (targetCap: number): Promise<void> => {
      if (
        ids.length >= targetCap ||
        !this.closureRepo ||
        typeof this.closureRepo.find !== 'function'
      ) {
        return;
      }
      try {
        const legacyPageSize = Math.max(50, Math.min(200, (targetCap - ids.length) * 2));
        const maxLegacyPages = 20;
        const initialCursor = this.legacySnapshotScanCursorEventId;
        let cursor = initialCursor;
        let wrapped = false;
        let done = false;
        for (let page = 0; page < maxLegacyPages && ids.length < targetCap && !done; page += 1) {
          const legacyFilter: Record<string, unknown> = {
            'revisionSnapshots.seq': { $gt: 0 },
            eventId:
              cursor !== null ? { $type: 'string', $gt: cursor } : { $type: 'string', $gt: '' },
            $expr: {
              $and: [
                { $eq: [{ $type: '$eventId' }, 'string'] },
                { $gt: ['$eventId', { $literal: cursor ?? '' }] },
              ],
            },
          };
          const legacyRows = await this.closureRepo.find(
            legacyFilter as unknown as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
            {
              sort: { eventId: 1 },
              limit: legacyPageSize,
              lean: true,
              projection: {
                eventId: 1,
                revisionSeq: 1,
                foldPublishedSeq: 1,
                outboxCompactedThroughSeq: 1,
                lastAbandonedSeq: 1,
                abandonedSeqs: 1,
                abandonedSeqsOverflowThroughSeq: 1,
                liveCommittedSeq: 1,
                'revisionSnapshots._bsontype': 1,
                'revisionSnapshots.seq': 1,
                'revisionSnapshots.fingerprint': 1,
                'revisionSnapshots.emitTs': 1,
                'revisionSnapshots.event.id': 1,
                'revisionSnapshots.event._bsontype': 1,
              },
            },
          );
          if (!Array.isArray(legacyRows) || legacyRows.length === 0) {
            if (cursor !== null && !wrapped) {
              cursor = null;
              wrapped = true;
              continue;
            }
            cursor = null;
            break;
          }
          let lastSeenEventId: string | null = null;
          let hitWrapCutoff = false;
          const pageSlots: Array<{
            candidate: { eventId: string; outboxKey: string } | null;
            liveFallback?: {
              doc: GlobalEventClosureDoc;
              minSeq: number;
              committedSeq: number;
            };
          }> = [];
          for (const c of legacyRows) {
            if (!c || typeof c.eventId !== 'string' || c.eventId.length === 0) continue;
            if (wrapped && initialCursor !== null && c.eventId > initialCursor) {
              hitWrapCutoff = true;
              break;
            }
            lastSeenEventId = c.eventId;
            if (checkedEventIds.has(c.eventId)) continue;
            if (!Array.isArray(c.revisionSnapshots) || c.revisionSnapshots.length === 0) continue;
            const parsedPublished = this.readNonNegativeIntCounter(c.foldPublishedSeq);
            const parsedCompacted = this.readNonNegativeIntCounter(c.outboxCompactedThroughSeq);
            if (parsedPublished === null || parsedCompacted === null) continue;
            const minSeq = Math.max(parsedPublished, parsedCompacted);
            const rawLegacyCommitted = (c as unknown as Record<string, unknown>)[
              'liveCommittedSeq'
            ];
            const hasPersistedCommitted =
              rawLegacyCommitted !== undefined && rawLegacyCommitted !== null;
            const persistedCommittedVal = this.readNonNegativeIntCounter(c.liveCommittedSeq) ?? 0;
            const pendingSeqs: number[] = [];
            for (const s of c.revisionSnapshots) {
              const parsed = this.parseValidLegacyRevisionSnapshot(s, c.eventId);
              if (
                parsed !== null &&
                parsed.seq > minSeq &&
                !this.isSeqDefinitivelyAbandonedInLedger(c, parsed.seq) &&
                (!this.isSeqCoarselyAbandonedInLedger(c, parsed.seq) ||
                  !hasPersistedCommitted ||
                  parsed.seq <= persistedCommittedVal)
              ) {
                pendingSeqs.push(parsed.seq);
              }
            }
            if (pendingSeqs.length > 0) {
              const earliestSeq = Math.min(...pendingSeqs);
              pageSlots.push({
                candidate: {
                  eventId: c.eventId,
                  outboxKey: `${c.eventId}#${earliestSeq}`,
                },
              });
            } else {
              const persistedCommitted = this.readNonNegativeIntCounter(c.liveCommittedSeq) ?? 0;
              if (persistedCommitted > minSeq) {
                pageSlots.push({
                  candidate: null,
                  liveFallback: {
                    doc: c,
                    minSeq,
                    committedSeq: persistedCommitted,
                  },
                });
              }
            }
          }
          const fallbackSlots = pageSlots.filter((slot) => slot.liveFallback !== undefined);
          if (fallbackSlots.length > 0) {
            const fallbackIds = fallbackSlots.map((slot) => slot.liveFallback!.doc.eventId);
            const liveById = new Map<string, GlobalEventDoc>();
            try {
              if (typeof this.repo?.find === 'function') {
                const liveDocs = await this.repo.find(
                  { eventId: { $in: fallbackIds } } as unknown as Partial<GlobalEventDoc> &
                    Record<string, unknown>,
                  { lean: true, projection: { eventId: 1, revisionSeq: 1 } },
                );
                if (Array.isArray(liveDocs)) {
                  for (const live of liveDocs) {
                    if (live && typeof live.eventId === 'string') {
                      liveById.set(live.eventId, live);
                    }
                  }
                }
              } else if (typeof this.repo?.findOne === 'function') {
                for (const eid of fallbackIds) {
                  const live = await this.repo.findOne(
                    { eventId: eid } as Partial<GlobalEventDoc> & Record<string, unknown>,
                    { lean: true, projection: { eventId: 1, revisionSeq: 1 } },
                  );
                  if (live && typeof live.eventId === 'string') {
                    liveById.set(live.eventId, live);
                  }
                }
              }
            } catch {
              liveById.clear();
            }
            for (const slot of fallbackSlots) {
              const fb = slot.liveFallback!;
              const live = liveById.get(fb.doc.eventId);
              if (!live) continue;
              const liveSeq = this.readValidLiveRevisionSeq(live);
              if (
                liveSeq > fb.minSeq &&
                liveSeq <= fb.committedSeq &&
                !this.isSeqAbandonedInLedger(fb.doc, liveSeq)
              ) {
                const overflowThrough =
                  this.readNonNegativeIntCounter(fb.doc.abandonedSeqsOverflowThroughSeq) ?? 0;
                let earliestSeq = Math.max(fb.minSeq + 1, overflowThrough + 1);
                const maxSteps =
                  (Array.isArray(fb.doc.abandonedSeqs) ? fb.doc.abandonedSeqs.length : 0) + 2;
                let steps = 0;
                while (
                  steps < maxSteps &&
                  earliestSeq < liveSeq &&
                  this.isSeqAbandonedInLedger(fb.doc, earliestSeq)
                ) {
                  earliestSeq += 1;
                  steps += 1;
                }
                if (earliestSeq > liveSeq || this.isSeqAbandonedInLedger(fb.doc, earliestSeq)) {
                  earliestSeq = liveSeq;
                }
                slot.candidate = {
                  eventId: fb.doc.eventId,
                  outboxKey: `${fb.doc.eventId}#${earliestSeq}`,
                };
              }
            }
          }
          const pageCandidates = pageSlots
            .map((slot) => slot.candidate)
            .filter((cand): cand is { eventId: string; outboxKey: string } => cand !== null);
          if (pageCandidates.length > 0) {
            const existingByKey = new Map<string, GlobalEventFoldOutboxDoc>();
            let batchReadOk = false;
            try {
              const existingRows = await this.outboxRepo!.find(
                {
                  outboxKey: { $in: pageCandidates.map((cand) => cand.outboxKey) },
                } as unknown as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
                {
                  limit: pageCandidates.length,
                  projection: { outboxKey: 1, nextAttemptAt: 1, status: 1 },
                  lean: true,
                },
              );
              if (Array.isArray(existingRows)) {
                batchReadOk = true;
                for (const row of existingRows) {
                  if (row && typeof row.outboxKey === 'string') {
                    existingByKey.set(row.outboxKey, row);
                  }
                }
              }
            } catch {
              batchReadOk = false;
            }
            for (const cand of pageCandidates) {
              let existing: GlobalEventFoldOutboxDoc | null | undefined;
              if (batchReadOk) {
                existing = existingByKey.get(cand.outboxKey);
              } else if (typeof this.outboxRepo!.findOne === 'function') {
                try {
                  const singleRow = await this.outboxRepo!.findOne(
                    { outboxKey: cand.outboxKey } as Partial<GlobalEventFoldOutboxDoc> &
                      Record<string, unknown>,
                    { lean: true, projection: { outboxKey: 1, nextAttemptAt: 1, status: 1 } },
                  );
                  if (singleRow !== null && (!singleRow || typeof singleRow !== 'object')) {
                    continue;
                  }
                  existing = singleRow;
                } catch {
                  continue;
                }
              } else {
                continue;
              }
              const nextAttemptMs = existing ? this.toComparableMs(existing.nextAttemptAt) : null;
              if (existing && nextAttemptMs !== null && nextAttemptMs > nowMs) {
                continue;
              }
              checkedEventIds.add(cand.eventId);
              ids.push(cand.eventId);
              if (ids.length >= targetCap) {
                cursor = cand.eventId;
                done = true;
                break;
              }
            }
          }
          if (done) break;
          if (hitWrapCutoff) {
            cursor = null;
            done = true;
            break;
          }
          if (!lastSeenEventId || (cursor !== null && lastSeenEventId <= cursor)) {
            cursor = null;
            break;
          }
          if (legacyRows.length < legacyPageSize) {
            if (initialCursor !== null && !wrapped) {
              cursor = null;
              wrapped = true;
              continue;
            }
            cursor = null;
            break;
          }
          cursor = lastSeenEventId;
        }
        this.legacySnapshotScanCursorEventId = cursor;
      } catch (err) {
        this.logger.warn(`Failed to scan legacy inline Fold snapshots: ${err}`);
      }
    };

    const scanCommittedLegacyFallback = async (targetCap: number): Promise<void> => {
      if (
        ids.length >= targetCap ||
        !this.closureRepo ||
        typeof this.closureRepo.find !== 'function'
      ) {
        return;
      }
      try {
        const legacyPageSize = Math.max(50, Math.min(200, (targetCap - ids.length) * 2));
        const maxLegacyPages = 20;
        const initialCursor = this.committedLegacyFallbackCursorEventId;
        let cursor = initialCursor;
        let wrapped = false;
        let done = false;
        for (let page = 0; page < maxLegacyPages && ids.length < targetCap && !done; page += 1) {
          const fallbackFilter: Record<string, unknown> = {
            revisionSnapshots: { $exists: true },
            liveCommittedSeq: { $gt: 0 },
            eventId:
              cursor !== null ? { $type: 'string', $gt: cursor } : { $type: 'string', $gt: '' },
            $expr: {
              $and: [
                { $eq: [{ $type: '$eventId' }, 'string'] },
                { $gt: ['$eventId', { $literal: cursor ?? '' }] },
              ],
            },
          };
          const legacyRows = await this.closureRepo.find(
            fallbackFilter as unknown as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
            {
              sort: { eventId: 1 },
              limit: legacyPageSize,
              lean: true,
              projection: {
                eventId: 1,
                revisionSeq: 1,
                foldPublishedSeq: 1,
                outboxCompactedThroughSeq: 1,
                lastAbandonedSeq: 1,
                abandonedSeqs: 1,
                abandonedSeqsOverflowThroughSeq: 1,
                liveCommittedSeq: 1,
                'revisionSnapshots._bsontype': 1,
              },
            },
          );
          if (!Array.isArray(legacyRows) || legacyRows.length === 0) {
            if (cursor !== null && !wrapped) {
              cursor = null;
              wrapped = true;
              continue;
            }
            cursor = null;
            break;
          }
          let lastSeenEventId: string | null = null;
          let hitWrapCutoff = false;
          const liveCheckItems: Array<{
            doc: GlobalEventClosureDoc;
            minSeq: number;
            committedSeq: number;
          }> = [];
          for (const c of legacyRows) {
            if (!c || typeof c.eventId !== 'string' || c.eventId.length === 0) continue;
            if (wrapped && initialCursor !== null && c.eventId > initialCursor) {
              hitWrapCutoff = true;
              break;
            }
            lastSeenEventId = c.eventId;
            if (checkedEventIds.has(c.eventId)) continue;
            if (!Array.isArray(c.revisionSnapshots) || c.revisionSnapshots.length === 0) continue;
            const parsedPublished = this.readNonNegativeIntCounter(c.foldPublishedSeq);
            const parsedCompacted = this.readNonNegativeIntCounter(c.outboxCompactedThroughSeq);
            if (parsedPublished === null || parsedCompacted === null) continue;
            const minSeq = Math.max(parsedPublished, parsedCompacted);
            const persistedCommitted = this.readNonNegativeIntCounter(c.liveCommittedSeq) ?? 0;
            if (persistedCommitted > minSeq) {
              liveCheckItems.push({ doc: c, minSeq, committedSeq: persistedCommitted });
            }
          }
          const pageCandidates: Array<{ eventId: string; outboxKey: string }> = [];
          if (liveCheckItems.length > 0) {
            const fallbackIds = liveCheckItems.map((item) => item.doc.eventId);
            const liveById = new Map<string, GlobalEventDoc>();
            try {
              if (typeof this.repo?.find === 'function') {
                const liveDocs = await this.repo.find(
                  { eventId: { $in: fallbackIds } } as unknown as Partial<GlobalEventDoc> &
                    Record<string, unknown>,
                  { lean: true, projection: { eventId: 1, revisionSeq: 1 } },
                );
                if (Array.isArray(liveDocs)) {
                  for (const live of liveDocs) {
                    if (live && typeof live.eventId === 'string') {
                      liveById.set(live.eventId, live);
                    }
                  }
                }
              } else if (typeof this.repo?.findOne === 'function') {
                for (const eid of fallbackIds) {
                  const live = await this.repo.findOne(
                    { eventId: eid } as Partial<GlobalEventDoc> & Record<string, unknown>,
                    { lean: true, projection: { eventId: 1, revisionSeq: 1 } },
                  );
                  if (live && typeof live.eventId === 'string') {
                    liveById.set(live.eventId, live);
                  }
                }
              }
            } catch {
              liveById.clear();
            }
            for (const item of liveCheckItems) {
              const live = liveById.get(item.doc.eventId);
              if (!live) continue;
              const liveSeq = this.readValidLiveRevisionSeq(live);
              if (
                liveSeq > item.minSeq &&
                liveSeq <= item.committedSeq &&
                !this.isSeqAbandonedInLedger(item.doc, liveSeq)
              ) {
                const overflowThrough =
                  this.readNonNegativeIntCounter(item.doc.abandonedSeqsOverflowThroughSeq) ?? 0;
                let earliestSeq = Math.max(item.minSeq + 1, overflowThrough + 1);
                const maxSteps =
                  (Array.isArray(item.doc.abandonedSeqs) ? item.doc.abandonedSeqs.length : 0) + 2;
                let steps = 0;
                while (
                  steps < maxSteps &&
                  earliestSeq < liveSeq &&
                  this.isSeqAbandonedInLedger(item.doc, earliestSeq)
                ) {
                  earliestSeq += 1;
                  steps += 1;
                }
                if (earliestSeq > liveSeq || this.isSeqAbandonedInLedger(item.doc, earliestSeq)) {
                  earliestSeq = liveSeq;
                }
                pageCandidates.push({
                  eventId: item.doc.eventId,
                  outboxKey: `${item.doc.eventId}#${earliestSeq}`,
                });
              }
            }
          }
          if (pageCandidates.length > 0) {
            const existingByKey = new Map<string, GlobalEventFoldOutboxDoc>();
            let batchReadOk = false;
            try {
              const existingRows = await this.outboxRepo!.find(
                {
                  outboxKey: { $in: pageCandidates.map((cand) => cand.outboxKey) },
                } as unknown as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
                {
                  limit: pageCandidates.length,
                  projection: { outboxKey: 1, nextAttemptAt: 1, status: 1 },
                  lean: true,
                },
              );
              if (Array.isArray(existingRows)) {
                batchReadOk = true;
                for (const row of existingRows) {
                  if (row && typeof row.outboxKey === 'string') {
                    existingByKey.set(row.outboxKey, row);
                  }
                }
              }
            } catch {
              batchReadOk = false;
            }
            for (const cand of pageCandidates) {
              let existing: GlobalEventFoldOutboxDoc | null | undefined;
              if (batchReadOk) {
                existing = existingByKey.get(cand.outboxKey);
              } else if (typeof this.outboxRepo!.findOne === 'function') {
                try {
                  const singleRow = await this.outboxRepo!.findOne(
                    { outboxKey: cand.outboxKey } as Partial<GlobalEventFoldOutboxDoc> &
                      Record<string, unknown>,
                    { lean: true, projection: { outboxKey: 1, nextAttemptAt: 1, status: 1 } },
                  );
                  if (singleRow !== null && (!singleRow || typeof singleRow !== 'object')) {
                    continue;
                  }
                  existing = singleRow;
                } catch {
                  continue;
                }
              } else {
                continue;
              }
              const nextAttemptMs = existing ? this.toComparableMs(existing.nextAttemptAt) : null;
              if (existing && nextAttemptMs !== null && nextAttemptMs > nowMs) {
                continue;
              }
              checkedEventIds.add(cand.eventId);
              ids.push(cand.eventId);
              if (ids.length >= targetCap) {
                cursor = cand.eventId;
                done = true;
                break;
              }
            }
          }
          if (done) break;
          if (hitWrapCutoff) {
            cursor = null;
            done = true;
            break;
          }
          if (!lastSeenEventId || (cursor !== null && lastSeenEventId <= cursor)) {
            cursor = null;
            break;
          }
          if (legacyRows.length < legacyPageSize) {
            if (initialCursor !== null && !wrapped) {
              cursor = null;
              wrapped = true;
              continue;
            }
            cursor = null;
            break;
          }
          cursor = lastSeenEventId;
        }
        this.committedLegacyFallbackCursorEventId = cursor;
      } catch (err) {
        this.logger.warn(`Failed to scan committed legacy snapshot fallbacks: ${err}`);
      }
    };

    const scanStaleUncommittedTips = async (targetCap: number): Promise<void> => {
      if (
        ids.length >= targetCap ||
        !this.closureRepo ||
        typeof this.closureRepo.find !== 'function'
      ) {
        return;
      }
      try {
        const pageSize = Math.max(50, Math.min(200, (targetCap - ids.length) * 2));
        const maxPages = 10;
        const initialCursor = this.staleUncommittedTipCursorEventId;
        let cursor = initialCursor;
        let wrapped = false;
        let done = false;
        for (let page = 0; page < maxPages && ids.length < targetCap && !done; page += 1) {
          const tipFilter: Record<string, unknown> = {
            hasUncommittedTip: true,
            eventId:
              cursor !== null ? { $type: 'string', $gt: cursor } : { $type: 'string', $gt: '' },
          };
          const tipRows = await this.closureRepo.find(
            tipFilter as unknown as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
            {
              sort: { eventId: 1 },
              limit: pageSize,
              lean: true,
              projection: {
                eventId: 1,
                revisionSeq: 1,
                liveCommittedSeq: 1,
                foldPublishedSeq: 1,
                outboxCompactedThroughSeq: 1,
                contentFingerprint: 1,
                lastAbandonedSeq: 1,
                abandonedSeqs: 1,
                abandonedSeqsOverflowThroughSeq: 1,
                closed: 1,
                contentPersistedAt: 1,
                closedAt: 1,
                createdAt: 1,
              },
            },
          );
          if (!Array.isArray(tipRows) || tipRows.length === 0) {
            if (cursor !== null && !wrapped) {
              cursor = null;
              wrapped = true;
              continue;
            }
            cursor = null;
            break;
          }
          let lastSeenEventId: string | null = null;
          let hitWrapCutoff = false;
          const eligibleStale: Array<{ eventId: string; outboxKey: string }> = [];
          const freshCheck: Array<{ eventId: string; tipSeq: number; outboxKey: string }> = [];
          for (const c of tipRows) {
            if (!c || typeof c.eventId !== 'string' || c.eventId.length === 0) continue;
            if (wrapped && initialCursor !== null && c.eventId > initialCursor) {
              hitWrapCutoff = true;
              break;
            }
            lastSeenEventId = c.eventId;
            if (checkedEventIds.has(c.eventId)) continue;
            const tipSeq = this.readValidLiveRevisionSeq(c);
            const committed = this.readNonNegativeIntCounter(c.liveCommittedSeq) ?? 0;
            const published = this.readNonNegativeIntCounter(c.foldPublishedSeq) ?? 0;
            const compacted = this.readNonNegativeIntCounter(c.outboxCompactedThroughSeq) ?? 0;
            const covered = Math.max(published, compacted);
            const isTipAbandoned = this.isSeqAbandonedInLedger(c, tipSeq);
            if (tipSeq <= covered || (!isTipAbandoned && tipSeq <= committed)) {
              continue;
            }
            const outboxKey = `${c.eventId}#${covered + 1}`;
            if (isTipAbandoned) {
              eligibleStale.push({ eventId: c.eventId, outboxKey });
              continue;
            }
            const tipRefMs = this.toComparableMs(c.contentPersistedAt ?? c.closedAt ?? c.createdAt);
            if (tipRefMs !== null && nowMs - tipRefMs > 60_000) {
              eligibleStale.push({ eventId: c.eventId, outboxKey });
            } else {
              freshCheck.push({ eventId: c.eventId, tipSeq, outboxKey });
            }
          }
          const pageCandidates = [...eligibleStale];
          if (freshCheck.length > 0 && typeof this.repo?.find === 'function') {
            const liveDocs = await this.repo.find(
              {
                eventId: { $in: freshCheck.map((f) => f.eventId) },
              } as unknown as Partial<GlobalEventDoc> & Record<string, unknown>,
              { lean: true, projection: { eventId: 1, revisionSeq: 1 } },
            );
            const liveSeqById = new Map<string, number>();
            if (Array.isArray(liveDocs)) {
              for (const ld of liveDocs) {
                if (ld && typeof ld.eventId === 'string') {
                  liveSeqById.set(ld.eventId, this.readValidLiveRevisionSeq(ld));
                }
              }
            }
            for (const fc of freshCheck) {
              if (liveSeqById.get(fc.eventId) === fc.tipSeq) {
                pageCandidates.push({ eventId: fc.eventId, outboxKey: fc.outboxKey });
              }
            }
          }
          if (pageCandidates.length > 0) {
            const existingByKey = new Map<string, GlobalEventFoldOutboxDoc>();
            if (this.outboxRepo && typeof this.outboxRepo.find === 'function') {
              const existingRows = await this.outboxRepo.find(
                {
                  outboxKey: { $in: pageCandidates.map((cand) => cand.outboxKey) },
                } as unknown as Partial<GlobalEventFoldOutboxDoc> & Record<string, unknown>,
                {
                  limit: pageCandidates.length,
                  projection: { outboxKey: 1, nextAttemptAt: 1, status: 1 },
                  lean: true,
                },
              );
              if (Array.isArray(existingRows)) {
                for (const row of existingRows) {
                  if (row && typeof row.outboxKey === 'string') {
                    existingByKey.set(row.outboxKey, row);
                  }
                }
              }
            }
            for (const cand of pageCandidates) {
              const existing = existingByKey.get(cand.outboxKey);
              const nextAttemptMs = existing ? this.toComparableMs(existing.nextAttemptAt) : null;
              if (existing && nextAttemptMs !== null && nextAttemptMs > nowMs) {
                continue;
              }
              checkedEventIds.add(cand.eventId);
              ids.push(cand.eventId);
              if (ids.length >= targetCap) {
                cursor = cand.eventId;
                done = true;
                break;
              }
            }
          }
          if (done) break;
          if (hitWrapCutoff) {
            cursor = null;
            done = true;
            break;
          }
          if (!lastSeenEventId || (cursor !== null && lastSeenEventId <= cursor)) {
            cursor = null;
            break;
          }
          if (tipRows.length < pageSize) {
            if (initialCursor !== null && !wrapped) {
              cursor = null;
              wrapped = true;
              continue;
            }
            cursor = null;
            break;
          }
          cursor = lastSeenEventId;
        }
        this.staleUncommittedTipCursorEventId = cursor;
      } catch (err) {
        this.logger.warn(`Failed to scan stale uncommitted tips: ${err}`);
      }
    };

    if (sweepSeq % 4 === 0 && this.closureRepo && typeof this.closureRepo.find === 'function') {
      const legacyReserve = Math.max(1, Math.min(safeLimit, Math.ceil(safeLimit / 4)));
      if (sweepSeq % 12 === 8) {
        await scanStaleUncommittedTips(Math.max(1, Math.ceil(legacyReserve / 2)));
        if (ids.length < legacyReserve) {
          await scanLegacySnapshots(legacyReserve);
        }
        if (ids.length < legacyReserve) {
          await scanCommittedLegacyFallback(legacyReserve);
        }
      } else if (sweepSeq % 8 === 4) {
        const committedReserve = Math.max(1, Math.ceil(legacyReserve / 2));
        await scanCommittedLegacyFallback(committedReserve);
        if (ids.length < legacyReserve) {
          await scanStaleUncommittedTips(legacyReserve);
        }
        if (ids.length < legacyReserve) {
          await scanLegacySnapshots(legacyReserve);
        }
        if (ids.length < legacyReserve) {
          await scanCommittedLegacyFallback(legacyReserve);
        }
      } else {
        await scanLegacySnapshots(legacyReserve);
        if (ids.length < legacyReserve) {
          await scanStaleUncommittedTips(legacyReserve);
        }
        if (ids.length < legacyReserve) {
          await scanCommittedLegacyFallback(legacyReserve);
        }
      }
      if (ids.length < safeLimit) {
        await scanIndexedOutbox(safeLimit);
      }
      if (ids.length < safeLimit) {
        await scanLegacySnapshots(safeLimit);
      }
      if (ids.length < safeLimit) {
        await scanCommittedLegacyFallback(safeLimit);
      }
      if (ids.length < safeLimit) {
        await scanStaleUncommittedTips(safeLimit);
      }
    } else {
      await scanIndexedOutbox(safeLimit);
      if (ids.length < safeLimit) {
        await scanLegacySnapshots(safeLimit);
      }
      if (ids.length < safeLimit) {
        await scanCommittedLegacyFallback(safeLimit);
      }
      if (ids.length < safeLimit) {
        await scanStaleUncommittedTips(safeLimit);
      }
    }
    return ids;
  }

  private buildRevisionSnapshot(
    event: GlobalEvent,
    doc: Partial<GlobalEventDoc>,
    seq: number,
    fingerprint: string,
    ingestedMs: number | null,
  ): GlobalEventRevisionSnapshot {
    const normalizedEvent: Record<string, unknown> = {
      ...event,
      timestamp:
        doc.timestamp instanceof Date && Number.isFinite(doc.timestamp.getTime())
          ? doc.timestamp.toISOString()
          : event.timestamp,
      metadata: doc.metadata ?? event.metadata,
    };
    return {
      seq,
      fingerprint,
      emitTs: ingestedMs ?? Date.now(),
      event: JSON.parse(JSON.stringify(normalizedEvent)) as Record<string, unknown>,
    };
  }

  private async resolveLiveCommittedOverrideForPublish(
    eventId: string,
    ledger: GlobalEventClosureDoc,
    live: GlobalEventDoc | null,
  ): Promise<{ liveSeq: number; liveFp: string | null }> {
    const liveSeq = live ? this.readValidLiveRevisionSeq(live) : 0;
    if (
      !live ||
      liveSeq < 1 ||
      !(await this.isRevisionVisibleAgainstLedger(eventId, ledger, liveSeq, { fullDoc: live }))
    ) {
      return { liveSeq: 0, liveFp: null };
    }
    return { liveSeq, liveFp: this.computeSubstantiveFingerprint(live) };
  }

  private evaluatePublishRowAgainstLedger(
    eventId: string,
    ledger: GlobalEventClosureDoc,
    row: {
      outboxKey?: string;
      eventId?: string;
      seq: number;
      fingerprint: string;
      emitTs: number;
      event: Record<string, unknown>;
      status?: string;
    },
    rSeq: number,
    liveOverride?: { liveSeq: number; liveFp: string | null },
    legacySeqIndex?: ReadonlyMap<number, readonly number[]>,
    legacySnapCache?: Map<number, GlobalEventRevisionSnapshot | null>,
  ): 'ok' | 'abandoned' | 'reject' {
    const ledgerSeq = this.readValidLiveRevisionSeq(ledger);
    const foldPublishedSeq = this.readNonNegativeIntCounter(ledger.foldPublishedSeq) ?? 0;
    const outboxCompactedThroughSeq =
      this.readNonNegativeIntCounter(ledger.outboxCompactedThroughSeq) ?? 0;
    const rawLiveCommitted = (ledger as unknown as Record<string, unknown>)['liveCommittedSeq'];
    const hasPersistedLiveCommitted = rawLiveCommitted !== undefined && rawLiveCommitted !== null;
    const persistedCommitted = this.readNonNegativeIntCounter(ledger.liveCommittedSeq) ?? 0;
    const overrideSeq = liveOverride?.liveSeq ?? 0;
    const overrideAuthorizesRow =
      overrideSeq > 0 &&
      (overrideSeq !== rSeq ||
        (typeof liveOverride?.liveFp === 'string' &&
          liveOverride.liveFp.length > 0 &&
          row.fingerprint === liveOverride.liveFp));
    const liveCommittedSeq = Math.max(persistedCommitted, overrideAuthorizesRow ? overrideSeq : 0);
    const minSeq = Math.max(foldPublishedSeq, outboxCompactedThroughSeq);
    const legacySnapshotFingerprints = new Map<number, string>();
    if (
      Array.isArray(ledger.revisionSnapshots) &&
      ledger.revisionSnapshots.length > 0 &&
      rSeq > minSeq
    ) {
      let legacySnap: GlobalEventRevisionSnapshot | null;
      if (legacySnapCache && legacySnapCache.has(rSeq)) {
        legacySnap = legacySnapCache.get(rSeq) ?? null;
      } else {
        legacySnap = this.findAuthoritativeLegacySnapshot(eventId, ledger, rSeq, legacySeqIndex);
        legacySnapCache?.set(rSeq, legacySnap);
      }
      if (legacySnap) {
        legacySnapshotFingerprints.set(rSeq, legacySnap.fingerprint);
      }
    }
    return this.evaluateCommittedOutboxOwnership(eventId, ledger, row, rSeq, {
      ledgerSeq,
      liveCommittedSeq,
      hasPersistedLiveCommitted,
      legacySnapshotFingerprints,
    });
  }

  async validateOutboxRowForPublish(
    eventId: string,
    row: {
      outboxKey?: string;
      eventId?: string;
      seq: number;
      fingerprint: string;
      emitTs: number;
      event: Record<string, unknown>;
      status?: string;
    },
  ): Promise<'ok' | 'abandoned' | 'reject'> {
    await this.ensureInitialized();
    if (!this.closureRepo || typeof this.closureRepo.findOne !== 'function') {
      return 'reject';
    }
    const rSeq = this.readValidPositiveIntSeq(row?.seq);
    if (rSeq === null) {
      return 'reject';
    }
    const ledger = await this.closureRepo.findOne(
      { eventId } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
      { lean: true },
    );
    if (!ledger) {
      return 'reject';
    }
    const rawLiveCommitted = (ledger as unknown as Record<string, unknown>)['liveCommittedSeq'];
    const persistedCommitted = this.readNonNegativeIntCounter(ledger.liveCommittedSeq) ?? 0;
    let liveOverride: { liveSeq: number; liveFp: string | null } | undefined;
    if (rawLiveCommitted === undefined || rawLiveCommitted === null || persistedCommitted < rSeq) {
      const live = await this.repo.findOne(
        { eventId } as Partial<GlobalEventDoc> & Record<string, unknown>,
        { lean: true },
      );
      liveOverride = await this.resolveLiveCommittedOverrideForPublish(eventId, ledger, live);
    }
    return this.evaluatePublishRowAgainstLedger(eventId, ledger, row, rSeq, liveOverride);
  }

  async validateOutboxRowsForPublishBatch(
    items: Array<{
      eventId: string;
      row: {
        outboxKey?: string;
        eventId?: string;
        seq: number;
        fingerprint: string;
        emitTs: number;
        event: Record<string, unknown>;
        status?: string;
      };
    }>,
  ): Promise<Map<string, 'ok' | 'abandoned' | 'reject'>> {
    await this.ensureInitialized();
    const out = new Map<string, 'ok' | 'abandoned' | 'reject'>();
    if (items.length === 0) {
      return out;
    }
    if (!this.closureRepo || typeof this.closureRepo.find !== 'function') {
      for (const item of items) {
        const key = item.row.outboxKey ?? `${item.eventId}#${String(item.row.seq)}`;
        out.set(key, await this.validateOutboxRowForPublish(item.eventId, item.row));
      }
      return out;
    }
    const uniqueIds = Array.from(new Set(items.map((it) => it.eventId)));
    const ledgers = await this.closureRepo.find(
      { eventId: { $in: uniqueIds } } as unknown as Partial<GlobalEventClosureDoc> &
        Record<string, unknown>,
      { lean: true },
    );
    const ledgerById = new Map<string, GlobalEventClosureDoc>();
    if (Array.isArray(ledgers)) {
      for (const l of ledgers) {
        if (l && typeof l.eventId === 'string') {
          ledgerById.set(l.eventId, l);
        }
      }
    }
    const needLiveIdsSet = new Set<string>();
    for (const item of items) {
      const rSeq = this.readValidPositiveIntSeq(item.row?.seq);
      const ledger = ledgerById.get(item.eventId);
      if (!ledger || rSeq === null) {
        continue;
      }
      const rawLiveCommitted = (ledger as unknown as Record<string, unknown>)['liveCommittedSeq'];
      const persistedCommitted = this.readNonNegativeIntCounter(ledger.liveCommittedSeq) ?? 0;
      if (
        rawLiveCommitted === undefined ||
        rawLiveCommitted === null ||
        persistedCommitted < rSeq
      ) {
        needLiveIdsSet.add(item.eventId);
      }
    }
    const liveOverrideByEventId = new Map<string, { liveSeq: number; liveFp: string | null }>();
    if (needLiveIdsSet.size > 0) {
      const needLiveIds = Array.from(needLiveIdsSet);
      const liveById = new Map<string, GlobalEventDoc>();
      if (typeof this.repo.find === 'function') {
        const liveDocs = await this.repo.find(
          { eventId: { $in: needLiveIds } } as unknown as Partial<GlobalEventDoc> &
            Record<string, unknown>,
          { lean: true },
        );
        if (Array.isArray(liveDocs)) {
          for (const d of liveDocs) {
            if (d && typeof d.eventId === 'string') {
              liveById.set(d.eventId, d);
            }
          }
        }
      } else {
        for (const eid of needLiveIds) {
          const doc = await this.repo.findOne(
            { eventId: eid } as Partial<GlobalEventDoc> & Record<string, unknown>,
            { lean: true },
          );
          if (doc) {
            liveById.set(eid, doc);
          }
        }
      }
      for (const eid of needLiveIds) {
        const ledger = ledgerById.get(eid)!;
        liveOverrideByEventId.set(
          eid,
          await this.resolveLiveCommittedOverrideForPublish(eid, ledger, liveById.get(eid) ?? null),
        );
      }
    }
    const legacySeqIndexByEventId = new Map<string, Map<number, number[]>>();
    const legacySnapCacheByEventId = new Map<
      string,
      Map<number, GlobalEventRevisionSnapshot | null>
    >();
    for (const item of items) {
      const rSeq = this.readValidPositiveIntSeq(item.row?.seq);
      const key = item.row.outboxKey ?? `${item.eventId}#${String(item.row.seq)}`;
      const ledger = ledgerById.get(item.eventId);
      if (!ledger || rSeq === null) {
        out.set(key, 'reject');
        continue;
      }
      let legacySeqIndex: Map<number, number[]> | undefined;
      let legacySnapCache: Map<number, GlobalEventRevisionSnapshot | null> | undefined;
      if (Array.isArray(ledger.revisionSnapshots) && ledger.revisionSnapshots.length > 0) {
        legacySeqIndex = legacySeqIndexByEventId.get(item.eventId);
        if (!legacySeqIndex) {
          legacySeqIndex = this.buildLegacySnapshotSeqIndex(ledger.revisionSnapshots);
          legacySeqIndexByEventId.set(item.eventId, legacySeqIndex);
        }
        legacySnapCache = legacySnapCacheByEventId.get(item.eventId);
        if (!legacySnapCache) {
          legacySnapCache = new Map<number, GlobalEventRevisionSnapshot | null>();
          legacySnapCacheByEventId.set(item.eventId, legacySnapCache);
        }
      }
      out.set(
        key,
        this.evaluatePublishRowAgainstLedger(
          item.eventId,
          ledger,
          item.row,
          rSeq,
          liveOverrideByEventId.get(item.eventId),
          legacySeqIndex,
          legacySnapCache,
        ),
      );
    }
    return out;
  }

  async getLifecycleState(
    eventId: string,
    options?: { includeSnapshots?: boolean },
  ): Promise<{
    revisionSeq: number;
    foldPublishedSeq: number;
    liveCommittedSeq: number;
    liveCommittedSeqPersisted?: boolean;
    outboxCompactedThroughSeq: number;
    legacySnapshotSeqs?: number[];
    legacySnapshotFingerprints?: Record<number, string>;
    abandonedSeqs?: number[];
    closed: boolean;
    committedClosed?: boolean;
    contentFingerprint?: string;
    contentPersistedAtMs?: number;
    contentPersistedHrNs?: bigint;
    liveMatchesLedger: boolean;
    liveEvent: GlobalEvent | null;
    revisionSnapshots: GlobalEventRevisionSnapshot[];
  } | null> {
    await this.ensureInitialized();
    if (!this.closureRepo || typeof this.closureRepo.findOne !== 'function') {
      return null;
    }
    const ledger = await this.closureRepo.findOne(
      { eventId } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
      { lean: true },
    );
    if (!ledger) return null;
    const live = await this.repo.findOne(
      { eventId } as Partial<GlobalEventDoc> & Record<string, unknown>,
      { lean: true },
    );
    const ledgerSeq = this.readValidLiveRevisionSeq(ledger);
    const liveSeq = live ? this.readValidLiveRevisionSeq(live) : 0;
    const liveVisible = Boolean(
      live &&
        liveSeq >= 1 &&
        (await this.isRevisionVisibleAgainstLedger(eventId, ledger, liveSeq, { fullDoc: live })),
    );
    const ledgerTipAbandoned =
      ledgerSeq >= 1 &&
      (this.isSeqDefinitivelyAbandonedInLedger(ledger, ledgerSeq) ||
        (this.isSeqCoarselyAbandonedInLedger(ledger, ledgerSeq) &&
          this.findAuthoritativeLegacySnapshot(eventId, ledger, ledgerSeq) === null));
    const foldPublishedSeq = this.readNonNegativeIntCounter(ledger.foldPublishedSeq) ?? 0;
    const outboxCompactedThroughSeq =
      this.readNonNegativeIntCounter(ledger.outboxCompactedThroughSeq) ?? 0;
    const liveMatchesLedger = Boolean(
      live &&
        liveSeq >= 1 &&
        ledgerSeq >= 1 &&
        liveVisible &&
        !ledgerTipAbandoned &&
        liveSeq === ledgerSeq &&
        (!ledger.contentFingerprint ||
          this.computeSubstantiveFingerprint(live) === ledger.contentFingerprint),
    );
    const rawLiveCommitted = (ledger as unknown as Record<string, unknown>)['liveCommittedSeq'];
    const hasPersistedLiveCommitted = rawLiveCommitted !== undefined && rawLiveCommitted !== null;
    const liveCommittedSeq = Math.max(
      this.readNonNegativeIntCounter(ledger.liveCommittedSeq) ?? 0,
      liveVisible ? liveSeq : 0,
    );
    const minSeq = Math.max(foldPublishedSeq, outboxCompactedThroughSeq);
    const legacyInlineSnapshots: GlobalEventRevisionSnapshot[] = [];
    const legacySnapshotFingerprints = new Map<number, string>();
    if (Array.isArray(ledger.revisionSnapshots)) {
      const tipFp =
        typeof ledger.contentFingerprint === 'string' && ledger.contentFingerprint.length > 0
          ? ledger.contentFingerprint
          : null;
      for (const raw of ledger.revisionSnapshots) {
        const parsed = this.parseValidLegacyRevisionSnapshot(raw, eventId);
        if (!parsed || parsed.seq <= minSeq) {
          continue;
        }
        if (ledgerSeq >= 1 && parsed.seq > ledgerSeq) {
          continue;
        }
        if (this.isSeqDefinitivelyAbandonedInLedger(ledger, parsed.seq)) {
          continue;
        }
        if (
          this.isSeqCoarselyAbandonedInLedger(ledger, parsed.seq) &&
          hasPersistedLiveCommitted &&
          parsed.seq > liveCommittedSeq
        ) {
          continue;
        }
        if (parsed.seq === ledgerSeq && tipFp !== null && parsed.fingerprint !== tipFp) {
          continue;
        }
        if (legacySnapshotFingerprints.has(parsed.seq)) {
          continue;
        }
        if (!this.doesOutboxPayloadMatchFingerprint(parsed.event, parsed.fingerprint)) {
          continue;
        }
        legacySnapshotFingerprints.set(parsed.seq, parsed.fingerprint);
        legacyInlineSnapshots.push(parsed);
      }
      legacyInlineSnapshots.sort((a, b) => a.seq - b.seq);
    }
    const abandonedSeqSet = new Set<number>();
    const rawAbandonedSeqs = ledger.abandonedSeqs;
    if (Array.isArray(rawAbandonedSeqs)) {
      for (const s of rawAbandonedSeqs) {
        const parsed = this.readValidPositiveIntSeq(s);
        if (parsed !== null && parsed > minSeq && (ledgerSeq < 1 || parsed <= ledgerSeq)) {
          abandonedSeqSet.add(parsed);
        }
      }
    }
    const overflowThrough =
      this.readNonNegativeIntCounter(ledger.abandonedSeqsOverflowThroughSeq) ?? 0;
    if (overflowThrough > minSeq && ledgerSeq >= 1) {
      const upper = Math.min(ledgerSeq, overflowThrough, minSeq + MAX_UNPUBLISHED_SNAPSHOTS + 10);
      for (let s = minSeq + 1; s <= upper; s++) {
        if (
          (s === liveCommittedSeq || legacySnapshotFingerprints.has(s)) &&
          !this.isSeqExplicitlyAbandonedInLedger(ledger, s)
        ) {
          continue;
        }
        abandonedSeqSet.add(s);
      }
    }
    const ownershipCtx = {
      ledgerSeq,
      liveCommittedSeq,
      hasPersistedLiveCommitted,
      legacySnapshotFingerprints,
    };
    if (
      legacyInlineSnapshots.length > 0 &&
      this.outboxRepo &&
      typeof this.outboxRepo.create === 'function'
    ) {
      const LEGACY_MIGRATION_BYTE_BUDGET = 4 * 1024 * 1024;
      let migratedCount = 0;
      let migratedBytes = 0;
      for (const snap of legacyInlineSnapshots) {
        const outboxKey = `${eventId}#${snap.seq}`;
        const nextAttemptAt = new Date();
        const outboxPayload = {
          outboxKey,
          eventId,
          seq: snap.seq,
          fingerprint: snap.fingerprint,
          emitTs: snap.emitTs,
          event: snap.event,
          status: 'committed' as const,
          attemptCount: 0,
          nextAttemptAt,
        };
        const payloadBytes = this.computeOutboxRowPayloadBytes(outboxPayload);
        if (migratedCount > 0 && migratedBytes + payloadBytes > LEGACY_MIGRATION_BYTE_BUDGET) {
          break;
        }
        try {
          await this.outboxRepo.create({
            ...outboxPayload,
            payloadBytes,
          });
          migratedCount += 1;
          migratedBytes += payloadBytes;
        } catch (err) {
          const errCode = (err as { code?: unknown } | null)?.code;
          const isDuplicate = errCode === 11000 || /E11000|duplicate key/i.test(String(err));
          if (!isDuplicate) {
            this.logger.warn(`Failed to materialize legacy inline snapshot ${outboxKey}: ${err}`);
            break;
          }
        }
      }
    }
    const includeSnapshots = options?.includeSnapshots !== false;
    let revisionSnapshots: GlobalEventRevisionSnapshot[] = [];
    if (includeSnapshots) {
      const merged = new Map<number, GlobalEventRevisionSnapshot>();
      for (const snap of legacyInlineSnapshots) {
        merged.set(snap.seq, snap);
      }
      if (this.outboxRepo && typeof this.outboxRepo.find === 'function') {
        const pendingRows = await this.getPendingFoldOutboxRows(eventId, minSeq, {
          limit: MAX_UNPUBLISHED_SNAPSHOTS + 5,
        });
        for (const r of pendingRows) {
          const rSeq = this.readValidPositiveIntSeq(r.seq);
          if (rSeq === null || r.outboxKey !== `${eventId}#${rSeq}` || r.eventId !== eventId) {
            continue;
          }
          if (r.status === 'abandoned') {
            if (!legacySnapshotFingerprints.has(rSeq)) {
              merged.delete(rSeq);
            }
          } else if (r.status === 'committed') {
            const verdict = this.evaluateCommittedOutboxOwnership(
              eventId,
              ledger,
              r,
              rSeq,
              ownershipCtx,
            );
            if (verdict === 'abandoned') {
              if (!legacySnapshotFingerprints.has(rSeq)) {
                merged.delete(rSeq);
              }
              continue;
            }
            if (verdict !== 'ok') {
              continue;
            }
            const emitTs = this.readFiniteBsonNumber(r.emitTs);
            if (emitTs === null) continue;
            merged.set(rSeq, {
              seq: rSeq,
              fingerprint: r.fingerprint,
              emitTs,
              event: r.event,
            });
            abandonedSeqSet.delete(rSeq);
          } else if (r.status === 'staging') {
            if (
              this.isSeqDefinitivelyAbandonedInLedger(ledger, rSeq) ||
              (this.isSeqCoarselyAbandonedInLedger(ledger, rSeq) &&
                !legacySnapshotFingerprints.has(rSeq))
            ) {
              merged.delete(rSeq);
            } else if (this.isLiveSeqCommittedFromLedger(ledger, rSeq)) {
              const stagingRow: GlobalEventFoldOutboxDoc = { ...r, seq: rSeq };
              const recStatus = await this.reconcileStagingOutboxRow(eventId, stagingRow);
              if (recStatus === 'abandoned') {
                if (!legacySnapshotFingerprints.has(rSeq)) {
                  merged.delete(rSeq);
                }
              } else if (
                recStatus === 'committed' &&
                this.evaluateCommittedOutboxOwnership(
                  eventId,
                  ledger,
                  stagingRow,
                  rSeq,
                  ownershipCtx,
                ) === 'ok'
              ) {
                const emitTs = this.readFiniteBsonNumber(stagingRow.emitTs);
                if (emitTs === null) continue;
                merged.set(rSeq, {
                  seq: rSeq,
                  fingerprint: stagingRow.fingerprint,
                  emitTs,
                  event: stagingRow.event,
                });
                abandonedSeqSet.delete(rSeq);
              }
            }
          }
        }
      }
      revisionSnapshots = Array.from(merged.values()).sort((a, b) => a.seq - b.seq);
    }
    return {
      revisionSeq: ledgerSeq >= 1 ? ledgerSeq : 1,
      foldPublishedSeq,
      liveCommittedSeq,
      liveCommittedSeqPersisted: hasPersistedLiveCommitted,
      outboxCompactedThroughSeq,
      legacySnapshotSeqs: Array.from(legacySnapshotFingerprints.keys()),
      legacySnapshotFingerprints: Object.fromEntries(legacySnapshotFingerprints),
      abandonedSeqs: Array.from(abandonedSeqSet).sort((a, b) => a - b),
      closed: this.isLedgerClosed(ledger),
      committedClosed:
        ledger.committedClosed === true ||
        (ledger.committedClosed === undefined &&
          this.isLedgerClosed(ledger) &&
          (!hasPersistedLiveCommitted || (ledgerSeq >= 1 && liveCommittedSeq >= ledgerSeq))),
      contentFingerprint: ledger.contentFingerprint ?? undefined,
      contentPersistedAtMs:
        this.toComparableMs(ledger.contentPersistedAt ?? ledger.createdAt) ?? undefined,
      contentPersistedHrNs: this.localContentPersistedHrNs.get(eventId),
      liveMatchesLedger,
      liveEvent: live && liveVisible ? this.toGlobalEvent(live, Date.now(), true) : null,
      revisionSnapshots,
    };
  }

  private isDocEquivalent(existing: GlobalEventDoc, next: Partial<GlobalEventDoc>): boolean {
    const locA = existing.location;
    const locB = next.location;
    if (
      existing.source !== next.source ||
      existing.category !== next.category ||
      existing.title !== next.title ||
      existing.description !== next.description ||
      existing.severity !== next.severity ||
      existing.magnitude !== next.magnitude ||
      this.toComparableMs(existing.timestamp) !== this.toComparableMs(next.timestamp) ||
      this.toComparableMs(existing.ongoingUntil) !== this.toComparableMs(next.ongoingUntil) ||
      this.toComparableMs(existing.expiresAt) !== this.toComparableMs(next.expiresAt) ||
      locA?.lat !== locB?.lat ||
      locA?.lng !== locB?.lng ||
      locA?.label !== locB?.label ||
      locA?.countryCode !== locB?.countryCode ||
      locA?.region !== locB?.region
    ) {
      return false;
    }
    try {
      return (
        JSON.stringify(this.canonicalizeMetadata(existing.metadata ?? {}) ?? {}) ===
        JSON.stringify(this.canonicalizeMetadata(next.metadata ?? {}) ?? {})
      );
    } catch {
      return false;
    }
  }

  private toDocument(event: GlobalEvent): Partial<GlobalEventDoc> {
    const nowMs = Date.now();
    const startMs = new Date(event.timestamp).getTime();
    const expiresAtDate = new Date(event.expiresAt);
    const maxFutureMs = nowMs + MAX_INGESTED_AT_FUTURE_SKEW_MS;
    let metadata = normalizeEventLifecycleMetadata(event.timestamp, event.metadata, maxFutureMs);
    const metaProvObj =
      metadata['provenance'] &&
      typeof metadata['provenance'] === 'object' &&
      !Array.isArray(metadata['provenance'])
        ? (metadata['provenance'] as Record<string, unknown>)
        : undefined;
    const rawIngested = event.provenance?.ingestedAt ?? metaProvObj?.['ingestedAt'];
    const rawIngestedMs =
      typeof rawIngested === 'string'
        ? Date.parse(rawIngested)
        : rawIngested instanceof Date
          ? rawIngested.getTime()
          : Number.NaN;
    const clampedIngestedMs = clampIngestedAtMs(rawIngestedMs, nowMs);
    let storedProvenance = event.provenance;
    if (
      Number.isFinite(rawIngestedMs) &&
      Number.isFinite(clampedIngestedMs) &&
      rawIngestedMs > maxFutureMs
    ) {
      const clampedIso = new Date(clampedIngestedMs).toISOString();
      if (metadata['collectorIngestedAt'] === undefined) {
        metadata = { ...metadata, collectorIngestedAt: new Date(rawIngestedMs).toISOString() };
      }
      if (metaProvObj && 'ingestedAt' in metaProvObj && metaProvObj['ingestedAt'] !== undefined) {
        metadata = { ...metadata, provenance: { ...metaProvObj, ingestedAt: clampedIso } };
      }
      if (event.provenance !== undefined && event.provenance.ingestedAt !== undefined) {
        storedProvenance = { ...event.provenance, ingestedAt: clampedIso };
      }
    } else if (metaProvObj && typeof metaProvObj['ingestedAt'] === 'string') {
      const normalizedMetaIngested = normalizeIsoTimestamp(metaProvObj['ingestedAt']);
      if (normalizedMetaIngested && normalizedMetaIngested !== metaProvObj['ingestedAt']) {
        metadata = {
          ...metadata,
          provenance: { ...metaProvObj, ingestedAt: normalizedMetaIngested },
        };
      }
    }

    const lifecycleState = readEventLifecycleState(
      {
        timestamp: event.timestamp,
        metadata,
      },
      maxFutureMs,
    );
    const rawEnd = metadata['endDate'];
    let ongoing = false;
    let endTimestamp: Date | null = null;
    let ongoingUntil: Date | null = null;

    if (lifecycleState.isOngoing) {
      ongoing = true;
      ongoingUntil = this.computeOngoingUntil(
        expiresAtDate,
        storedProvenance?.ingestedAt ?? metaProvObj?.['ingestedAt'],
        nowMs,
      );
    } else if (lifecycleState.isClosed && typeof rawEnd === 'string') {
      const normalizedEnd = normalizeIsoTimestamp(rawEnd);
      const endMs = normalizedEnd ? Date.parse(normalizedEnd) : Number.NaN;
      if (
        normalizedEnd &&
        Number.isFinite(endMs) &&
        (!Number.isFinite(startMs) || endMs >= startMs) &&
        endMs <= maxFutureMs
      ) {
        ongoing = false;
        endTimestamp = new Date(endMs);
        ongoingUntil = null;
      }
    }
    const safeSource = toWellFormedUnicode(event.source);
    const safeRawTitle = event.title ? toWellFormedUnicode(event.title).trim() : '';
    const safeRawDesc = event.description ? toWellFormedUnicode(event.description).trim() : '';
    const resolvedTitle = safeRawTitle || `${safeSource} event`;
    const resolvedDescription = safeRawDesc || `${safeSource}: ${safeRawTitle || 'Untitled event'}`;
    const resolvedLabel = toWellFormedUnicode(
      event.location.label?.trim() || event.location.region?.trim() || 'Unknown',
    );
    metadata = sanitizeWellFormedValue(metadata, MAX_CANONICAL_METADATA_DEPTH, event.id) as Record<
      string,
      unknown
    >;
    const safeStoredProvenance =
      storedProvenance !== undefined && storedProvenance !== null
        ? (sanitizeWellFormedValue(storedProvenance, 4, event.id) as TelemetryProvenance)
        : storedProvenance;
    const candidateMeta = buildBoundedCandidateMeta(
      event.category,
      metadata,
      resolvedTitle,
      resolvedDescription,
      resolvedLabel,
    );
    const rawCountry =
      typeof event.location.countryCode === 'string' && event.location.countryCode.trim()
        ? truncateUtf8Bytes(
            toWellFormedUnicode(event.location.countryCode.trim()),
            MAX_EVENT_LOCATION_COUNTRY_BYTES,
          )
        : '';
    const rawRegion =
      typeof event.location.region === 'string' && event.location.region.trim()
        ? truncateUtf8Bytes(
            toWellFormedUnicode(event.location.region.trim()),
            MAX_EVENT_LOCATION_REGION_BYTES,
          )
        : '';
    return {
      eventId: event.id,
      source: safeSource,
      category: event.category,
      severity: event.severity,
      title: resolvedTitle,
      description: resolvedDescription,
      timestamp: new Date(event.timestamp),
      ongoing,
      endTimestamp,
      ongoingUntil,
      location: {
        lat: canonicalFiniteNumber(event.location.lat),
        lng: canonicalFiniteNumber(event.location.lng),
        label: resolvedLabel,
        ...(rawCountry ? { countryCode: rawCountry } : {}),
        ...(rawRegion ? { region: rawRegion } : {}),
      },
      magnitude: canonicalFiniteNumber(event.magnitude),
      metadata,
      candidateMeta,
      expiresAt: expiresAtDate,
      ...(safeStoredProvenance !== undefined ? { provenance: safeStoredProvenance } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // Read
  // ---------------------------------------------------------------------------

  private revisionVisibilityKey(doc: { eventId?: string; revisionSeq?: unknown }): string {
    const eid = typeof doc.eventId === 'string' ? doc.eventId : '';
    const liveSeq = this.readValidLiveRevisionSeq(doc);
    return `${eid}#${liveSeq >= 1 ? liveSeq : 'invalid'}`;
  }

  private async findNonVisibleRevisionKeys(
    docs: ReadonlyArray<{ eventId?: string; revisionSeq?: unknown }>,
    options?: {
      deadlineMs?: number;
      onTimeout?: () => void;
      onReadError?: () => void;
      hasFullDocs?: boolean;
      isFallbackSnapshots?: boolean;
      useAggregateProjection?: boolean;
      maxFallbackBytes?: number;
      onFallbackStaleOrCleared?: (eventId: string) => void;
    },
  ): Promise<Set<string>> {
    const hidden = new Set<string>();
    if (docs.length === 0) {
      return hidden;
    }
    const deadlineMs = options?.deadlineMs;
    const isTimedOut = (): boolean => deadlineMs !== undefined && Date.now() >= deadlineMs;
    const remMs = (): number | undefined =>
      deadlineMs !== undefined ? Math.max(1, deadlineMs - Date.now()) : undefined;
    const isTimeoutErr = (err: unknown): boolean =>
      (err as { code?: unknown } | null)?.code === 50 ||
      /MaxTimeMSExpired|exceeded time limit/i.test(String(err));
    const seqsByEventId = new Map<string, Set<number>>();
    const fullDocByRevKey = new Map<string, GlobalEventDoc>();
    const fallbackDocByRevKey = new Map<string, GlobalEventDoc>();
    for (const d of docs) {
      if (!d || typeof d.eventId !== 'string' || !d.eventId) continue;
      const liveSeq = this.readValidLiveRevisionSeq(d);
      if (liveSeq < 1) {
        hidden.add(`${d.eventId}#invalid`);
        continue;
      }
      if (options?.hasFullDocs) {
        fullDocByRevKey.set(`${d.eventId}#${liveSeq}`, d as GlobalEventDoc);
      } else if (options?.isFallbackSnapshots) {
        fallbackDocByRevKey.set(`${d.eventId}#${liveSeq}`, d as GlobalEventDoc);
      }
      let set = seqsByEventId.get(d.eventId);
      if (!set) {
        set = new Set<number>();
        seqsByEventId.set(d.eventId, set);
      }
      set.add(liveSeq);
    }
    if (!this.closureRepo || this.closureRepo === (this.repo as unknown)) {
      return hidden;
    }
    const eventIds = Array.from(seqsByEventId.keys());
    if (eventIds.length === 0) return hidden;
    const hideRemaining = (ids: ReadonlyArray<string>): void => {
      for (const eid of ids) {
        const s = seqsByEventId.get(eid);
        if (!s) continue;
        for (const seq of s) hidden.add(`${eid}#${seq}`);
      }
    };
    if (typeof this.closureRepo.find === 'function') {
      const needOutboxCheck: Array<{
        eventId: string;
        ledger: GlobalEventClosureDoc;
        liveSeq: number;
        outboxKey: string;
      }> = [];
      let timedOutDuringInspect = false;
      const inspectLedger = async (ledger: GlobalEventClosureDoc): Promise<void> => {
        if (!ledger || typeof ledger.eventId !== 'string') return;
        const seqSet = seqsByEventId.get(ledger.eventId);
        if (!seqSet || seqSet.size === 0) return;
        const fullLedgerCache: {
          loaded: boolean;
          doc: GlobalEventClosureDoc | null;
          error: boolean;
        } = {
          loaded: false,
          doc: null,
          error: false,
        };
        for (const liveSeq of seqSet) {
          const revKey = `${ledger.eventId}#${liveSeq}`;
          if (this.isSeqDefinitivelyAbandonedInLedger(ledger, liveSeq)) {
            hidden.add(revKey);
            continue;
          }
          const isCoarse = this.isSeqCoarselyAbandonedInLedger(ledger, liveSeq);
          if (!isCoarse && this.isLiveSeqCommittedByCounters(ledger, liveSeq)) {
            continue;
          }
          const hasProjectedSnapCandidate =
            Array.isArray(ledger.revisionSnapshots) &&
            ledger.revisionSnapshots.some((s) => {
              const parsed = this.parseValidLegacyRevisionSnapshot(s, ledger.eventId);
              return parsed !== null && parsed.seq === liveSeq;
            });
          if (isCoarse && !hasProjectedSnapCandidate) {
            hidden.add(revKey);
            continue;
          }
          if (hasProjectedSnapCandidate && typeof this.closureRepo?.findOne === 'function') {
            if (!fullLedgerCache.loaded) {
              fullLedgerCache.loaded = true;
              if (isTimedOut()) {
                timedOutDuringInspect = true;
                options?.onTimeout?.();
                fullLedgerCache.error = true;
              } else {
                try {
                  const rem = remMs();
                  const loaded = await this.closureRepo.findOne(
                    { eventId: ledger.eventId } as Partial<GlobalEventClosureDoc> &
                      Record<string, unknown>,
                    { lean: true, ...(rem !== undefined ? { maxTimeMS: rem } : {}) },
                  );
                  if (
                    loaded !== null &&
                    (!loaded || typeof loaded !== 'object' || loaded.eventId !== ledger.eventId)
                  ) {
                    fullLedgerCache.error = true;
                  } else {
                    fullLedgerCache.doc = loaded;
                  }
                } catch (err) {
                  if (isTimeoutErr(err)) {
                    timedOutDuringInspect = true;
                    options?.onTimeout?.();
                  } else {
                    options?.onReadError?.();
                  }
                  fullLedgerCache.error = true;
                }
              }
            }
            if (fullLedgerCache.error) {
              hidden.add(revKey);
              continue;
            }
            if (fullLedgerCache.doc) {
              if (this.isSeqDefinitivelyAbandonedInLedger(fullLedgerCache.doc, liveSeq)) {
                hidden.add(revKey);
                continue;
              }
              if (this.isSeqCoarselyAbandonedInLedger(fullLedgerCache.doc, liveSeq)) {
                try {
                  const vis = await this.isRevisionVisibleAgainstLedger(
                    ledger.eventId,
                    fullLedgerCache.doc,
                    liveSeq,
                    {
                      fullDoc: options?.hasFullDocs ? fullDocByRevKey.get(revKey) : undefined,
                      verifyFingerprintOnCoarse:
                        !options?.hasFullDocs && !options?.isFallbackSnapshots,
                      verifyFallbackFingerprintOnCoarse:
                        !options?.hasFullDocs && Boolean(options?.isFallbackSnapshots),
                      projectedFallbackDoc: options?.isFallbackSnapshots
                        ? fallbackDocByRevKey.get(revKey)
                        : undefined,
                      maxFallbackBytes: options?.maxFallbackBytes,
                      useAggregateProjection: options?.useAggregateProjection,
                      deadlineMs,
                      onCoarseFallbackStaleOrCleared: () =>
                        options?.onFallbackStaleOrCleared?.(ledger.eventId),
                    },
                  );
                  if (!vis) {
                    hidden.add(revKey);
                  }
                } catch (err) {
                  hidden.add(revKey);
                  if (isTimeoutErr(err)) {
                    timedOutDuringInspect = true;
                    options?.onTimeout?.();
                  } else {
                    options?.onReadError?.();
                  }
                }
                continue;
              }
              if (this.isLiveSeqCommittedFromLedger(fullLedgerCache.doc, liveSeq)) {
                continue;
              }
            }
          }
          if (isCoarse) {
            try {
              const vis = await this.isRevisionVisibleAgainstLedger(
                ledger.eventId,
                fullLedgerCache.doc ?? ledger,
                liveSeq,
                {
                  fullDoc: options?.hasFullDocs ? fullDocByRevKey.get(revKey) : undefined,
                  verifyFingerprintOnCoarse: !options?.hasFullDocs && !options?.isFallbackSnapshots,
                  verifyFallbackFingerprintOnCoarse:
                    !options?.hasFullDocs && Boolean(options?.isFallbackSnapshots),
                  projectedFallbackDoc: options?.isFallbackSnapshots
                    ? fallbackDocByRevKey.get(revKey)
                    : undefined,
                  maxFallbackBytes: options?.maxFallbackBytes,
                  useAggregateProjection: options?.useAggregateProjection,
                  deadlineMs,
                  onCoarseFallbackStaleOrCleared: () =>
                    options?.onFallbackStaleOrCleared?.(ledger.eventId),
                },
              );
              if (!vis) {
                hidden.add(revKey);
              }
            } catch (err) {
              hidden.add(revKey);
              if (isTimeoutErr(err)) {
                timedOutDuringInspect = true;
                options?.onTimeout?.();
              } else {
                options?.onReadError?.();
              }
            }
            continue;
          }
          needOutboxCheck.push({
            eventId: ledger.eventId,
            ledger: fullLedgerCache.doc ?? ledger,
            liveSeq,
            outboxKey: revKey,
          });
        }
      };
      for (let i = 0; i < eventIds.length; i += 200) {
        const chunk = eventIds.slice(i, i + 200);
        if (isTimedOut() || timedOutDuringInspect) {
          options?.onTimeout?.();
          hideRemaining(eventIds.slice(i));
          for (const item of needOutboxCheck) hidden.add(item.outboxKey);
          return hidden;
        }
        let ledgers: GlobalEventClosureDoc[] | undefined;
        let batchFindReadFailed = false;
        try {
          const rem = remMs();
          ledgers = await this.closureRepo.find(
            { eventId: { $in: chunk } } as unknown as Partial<GlobalEventClosureDoc> &
              Record<string, unknown>,
            {
              limit: chunk.length,
              lean: true,
              projection: {
                eventId: 1,
                revisionSeq: 1,
                lastAbandonedSeq: 1,
                abandonedSeqs: 1,
                abandonedSeqsOverflowThroughSeq: 1,
                liveCommittedSeq: 1,
                foldPublishedSeq: 1,
                outboxCompactedThroughSeq: 1,
                contentFingerprint: 1,
                'revisionSnapshots._bsontype': 1,
                'revisionSnapshots.seq': 1,
                'revisionSnapshots.fingerprint': 1,
                'revisionSnapshots.emitTs': 1,
                'revisionSnapshots.event.id': 1,
                'revisionSnapshots.event._bsontype': 1,
              },
              ...(rem !== undefined ? { maxTimeMS: rem } : {}),
            },
          );
        } catch (err) {
          if (isTimeoutErr(err)) {
            options?.onTimeout?.();
            hideRemaining(eventIds.slice(i));
            for (const item of needOutboxCheck) hidden.add(item.outboxKey);
            return hidden;
          }
          batchFindReadFailed = true;
          ledgers = undefined;
        }
        const chunkIdSet = new Set(chunk);
        if (this.isValidBatchLedgerResponse(ledgers, chunkIdSet)) {
          // Valid batch response; fall through to inspect each returned ledger.
        } else {
          if (typeof this.closureRepo.findOne === 'function') {
            for (let ci = 0; ci < chunk.length; ci += 1) {
              const eid = chunk[ci]!;
              const seqSet = seqsByEventId.get(eid);
              if (!seqSet) continue;
              if (isTimedOut()) {
                options?.onTimeout?.();
                hideRemaining(chunk.slice(ci));
                hideRemaining(eventIds.slice(i + 200));
                for (const item of needOutboxCheck) hidden.add(item.outboxKey);
                return hidden;
              }
              try {
                const rem = remMs();
                const singleLedger = await this.closureRepo.findOne(
                  { eventId: eid } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
                  { lean: true, ...(rem !== undefined ? { maxTimeMS: rem } : {}) },
                );
                if (singleLedger === null) continue;
                if (
                  !singleLedger ||
                  typeof singleLedger !== 'object' ||
                  singleLedger.eventId !== eid
                ) {
                  for (const s of seqSet) hidden.add(`${eid}#${s}`);
                  continue;
                }
                for (const liveSeq of seqSet) {
                  const revKey = `${eid}#${liveSeq}`;
                  if (
                    !(await this.isRevisionVisibleAgainstLedger(eid, singleLedger, liveSeq, {
                      fullDoc: options?.hasFullDocs ? fullDocByRevKey.get(revKey) : undefined,
                      verifyFingerprintOnCoarse:
                        !options?.hasFullDocs && !options?.isFallbackSnapshots,
                      verifyFallbackFingerprintOnCoarse:
                        !options?.hasFullDocs && Boolean(options?.isFallbackSnapshots),
                      projectedFallbackDoc: options?.isFallbackSnapshots
                        ? fallbackDocByRevKey.get(revKey)
                        : undefined,
                      maxFallbackBytes: options?.maxFallbackBytes,
                      useAggregateProjection: options?.useAggregateProjection,
                      deadlineMs,
                      onCoarseFallbackStaleOrCleared: () =>
                        options?.onFallbackStaleOrCleared?.(eid),
                    }))
                  ) {
                    hidden.add(revKey);
                  }
                }
              } catch (err) {
                for (const s of seqSet) hidden.add(`${eid}#${s}`);
                if (isTimeoutErr(err)) {
                  options?.onTimeout?.();
                  hideRemaining(chunk.slice(ci + 1));
                  hideRemaining(eventIds.slice(i + 200));
                  for (const item of needOutboxCheck) hidden.add(item.outboxKey);
                  return hidden;
                }
                options?.onReadError?.();
              }
            }
          } else {
            if (batchFindReadFailed) {
              options?.onReadError?.();
            }
            hideRemaining(chunk);
          }
          continue;
        }
        for (let li = 0; li < ledgers.length; li += 1) {
          if (isTimedOut() || timedOutDuringInspect) {
            options?.onTimeout?.();
            for (const remLedger of ledgers.slice(li)) {
              if (remLedger && typeof remLedger.eventId === 'string') {
                hideRemaining([remLedger.eventId]);
              }
            }
            hideRemaining(eventIds.slice(i + 200));
            for (const item of needOutboxCheck) hidden.add(item.outboxKey);
            return hidden;
          }
          await inspectLedger(ledgers[li]!);
        }
      }
      if (needOutboxCheck.length > 0) {
        if (isTimedOut()) {
          options?.onTimeout?.();
          for (const item of needOutboxCheck) hidden.add(item.outboxKey);
          return hidden;
        }
        const usedBatchedOutboxFind = Boolean(
          this.outboxRepo &&
            (typeof this.outboxRepo.aggregate === 'function' ||
              typeof this.outboxRepo.find === 'function'),
        );
        const validation = await this.validateCommittedOutboxCandidates(
          needOutboxCheck.map((item) => ({
            eventId: item.eventId,
            seq: item.liveSeq,
            outboxKey: item.outboxKey,
            ledger: item.ledger,
          })),
          deadlineMs,
        );
        if (validation.timedOut) {
          options?.onTimeout?.();
        }
        if (validation.readError) {
          options?.onReadError?.();
        }
        for (const item of needOutboxCheck) {
          if (validation.validKeys.has(item.outboxKey)) continue;
          if (validation.timedOut) {
            hidden.add(item.outboxKey);
            continue;
          }
          if (validation.presentKeys.has(item.outboxKey)) {
            hidden.add(item.outboxKey);
            continue;
          }
          if (usedBatchedOutboxFind && validation.batchFailedKeys.has(item.outboxKey)) {
            hidden.add(item.outboxKey);
            continue;
          }
          const rawLiveCommitted = (item.ledger as unknown as Record<string, unknown>)[
            'liveCommittedSeq'
          ];
          if (rawLiveCommitted !== undefined && rawLiveCommitted !== null) {
            hidden.add(item.outboxKey);
            continue;
          }
          if (
            usedBatchedOutboxFind ||
            (this.outboxRepo && typeof this.outboxRepo.findOne === 'function')
          ) {
            hidden.add(item.outboxKey);
          }
        }
      }
      return hidden;
    }
    if (typeof this.closureRepo.findOne === 'function') {
      const entries = Array.from(seqsByEventId.entries());
      for (let i = 0; i < entries.length; i += 1) {
        const [eventId, seqSet] = entries[i]!;
        if (isTimedOut()) {
          options?.onTimeout?.();
          for (const [remId, remSet] of entries.slice(i)) {
            for (const s of remSet) hidden.add(`${remId}#${s}`);
          }
          return hidden;
        }
        try {
          const rem = remMs();
          const ledger = await this.closureRepo.findOne(
            { eventId } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
            { lean: true, ...(rem !== undefined ? { maxTimeMS: rem } : {}) },
          );
          if (!ledger) continue;
          if (typeof ledger !== 'object' || ledger.eventId !== eventId) {
            for (const liveSeq of seqSet) hidden.add(`${eventId}#${liveSeq}`);
            continue;
          }
          for (const liveSeq of seqSet) {
            const revKey = `${eventId}#${liveSeq}`;
            if (
              !(await this.isRevisionVisibleAgainstLedger(eventId, ledger, liveSeq, {
                fullDoc: options?.hasFullDocs ? fullDocByRevKey.get(revKey) : undefined,
                verifyFingerprintOnCoarse: !options?.hasFullDocs && !options?.isFallbackSnapshots,
                verifyFallbackFingerprintOnCoarse:
                  !options?.hasFullDocs && Boolean(options?.isFallbackSnapshots),
                projectedFallbackDoc: options?.isFallbackSnapshots
                  ? fallbackDocByRevKey.get(revKey)
                  : undefined,
                maxFallbackBytes: options?.maxFallbackBytes,
                useAggregateProjection: options?.useAggregateProjection,
                deadlineMs,
                onCoarseFallbackStaleOrCleared: () => options?.onFallbackStaleOrCleared?.(eventId),
              }))
            ) {
              hidden.add(revKey);
            }
          }
        } catch (err) {
          for (const s of seqSet) hidden.add(`${eventId}#${s}`);
          if (isTimeoutErr(err)) {
            options?.onTimeout?.();
            for (const [remId, remSet] of entries.slice(i + 1)) {
              for (const s of remSet) hidden.add(`${remId}#${s}`);
            }
            return hidden;
          }
          options?.onReadError?.();
        }
      }
    }
    return hidden;
  }

  /**
   * Query recent events with optional filters.
   */
  async getRecentEvents(options?: GlobalEventQueryOptions): Promise<GlobalEvent[]> {
    await this.ensureInitialized();
    try {
      const baseFilter: Record<string, unknown> = {};

      if (options?.category) {
        baseFilter['category'] = options.category;
      }
      if (options?.severity) {
        baseFilter['severity'] = options.severity;
      }
      if (options?.region) {
        baseFilter['location.region'] = options.region;
      }
      const rawLimit = options?.limit;
      const requestedLimit =
        typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit > 0
          ? Math.max(1, Math.min(Math.floor(rawLimit), 2000))
          : 200;
      const parsedNow = options?.now ? Date.parse(options.now) : Number.NaN;
      const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
      const nowDate = new Date(nowMs);
      const filter: Record<string, unknown> = { ...baseFilter };
      let sinceDate: Date | undefined;
      if (options?.since) {
        const parsedSince = Date.parse(options.since);
        if (!Number.isFinite(parsedSince)) {
          throw new Error(`Invalid 'since' timestamp: ${options.since}`);
        }
        sinceDate = new Date(parsedSince);
      }
      const activeOngoingCutoff = sinceDate && sinceDate.getTime() > nowMs ? sinceDate : nowDate;
      if (sinceDate) {
        filter['$or'] = [
          { timestamp: { $gte: sinceDate } },
          { ongoing: true, ongoingUntil: { $gt: activeOngoingCutoff } },
          { endTimestamp: { $gte: sinceDate } },
        ];
      }

      const rawMaxHydratedBytes = options?.maxHydratedBytes;
      if (rawMaxHydratedBytes !== undefined) {
        if (
          typeof rawMaxHydratedBytes !== 'number' ||
          !Number.isFinite(rawMaxHydratedBytes) ||
          rawMaxHydratedBytes <= 0
        ) {
          return [];
        }
      }
      const maxHydratedBytes =
        rawMaxHydratedBytes === undefined ? DEFAULT_MAX_RECENT_HYDRATED_BYTES : rawMaxHydratedBytes;
      const HYDRATION_DEADLINE_MS = 15_000;
      const hydrationDeadlineMs = Date.now() + HYDRATION_DEADLINE_MS;
      const remainingHydrationMs = (): number => Math.max(1, hydrationDeadlineMs - Date.now());
      const isHydrationTimeoutError = (err: unknown): boolean =>
        (err as { code?: unknown } | null)?.code === 50 ||
        /MaxTimeMSExpired|exceeded time limit/i.test(String(err));
      let hydrationTimedOut = false;
      let candidateQueryTimedOut = false;
      let transientReadError = false;
      const visibilityCheckOpts = {
        deadlineMs: hydrationDeadlineMs,
        onTimeout: () => {
          hydrationTimedOut = true;
        },
        onReadError: () => {
          transientReadError = true;
        },
      };

      const measureRawDocBytes = (doc: unknown): number => {
        if (!doc || typeof doc !== 'object') return 0;
        const plain =
          (doc as { _doc?: Record<string, unknown> })._doc ?? (doc as Record<string, unknown>);
        return this.measureBsonBytes(plain);
      };

      const sanitizeFindCandidateDoc = (raw: GlobalEventDoc): GlobalEventDoc => {
        const rawLoc = raw.location ?? { lat: 0, lng: 0, label: 'Unknown' };
        const rawId = typeof raw.eventId === 'string' ? raw.eventId : '';
        const isTruncatedId = Buffer.byteLength(rawId, 'utf8') > MAX_EVENT_ID_BYTES;
        const idKey = isTruncatedId ? this.safeDocIdKey(raw._id) : null;
        const safeEventId = isTruncatedId
          ? idKey !== null
            ? `${truncateUtf8Bytes(rawId, Math.max(1, MAX_EVENT_ID_BYTES - 40))}#${idKey}`
            : ''
          : rawId;
        const safeSource =
          typeof raw.source === 'string'
            ? truncateUtf8Bytes(raw.source, MAX_EVENT_SOURCE_BYTES)
            : '';
        const safeTitle =
          typeof raw.title === 'string' ? truncateUtf8Bytes(raw.title, MAX_EVENT_TITLE_BYTES) : '';
        const safeLabel =
          typeof rawLoc.label === 'string'
            ? truncateUtf8Bytes(rawLoc.label, MAX_EVENT_LOCATION_LABEL_BYTES)
            : 'Unknown';
        const safeCountry =
          typeof rawLoc.countryCode === 'string'
            ? truncateUtf8Bytes(rawLoc.countryCode, MAX_EVENT_LOCATION_COUNTRY_BYTES)
            : undefined;
        const safeRegion =
          typeof rawLoc.region === 'string'
            ? truncateUtf8Bytes(rawLoc.region, MAX_EVENT_LOCATION_REGION_BYTES)
            : undefined;
        const rawProv = raw.provenance;
        const safeProv =
          rawProv && typeof rawProv === 'object'
            ? {
                sourceTier:
                  typeof rawProv.sourceTier === 'string'
                    ? truncateUtf8Bytes(rawProv.sourceTier, 64)
                    : '',
                observationType:
                  typeof rawProv.observationType === 'string'
                    ? truncateUtf8Bytes(rawProv.observationType, 64)
                    : '',
                observedAt:
                  rawProv.observedAt instanceof Date
                    ? rawProv.observedAt
                    : typeof rawProv.observedAt === 'string'
                      ? truncateUtf8Bytes(rawProv.observedAt, 64)
                      : rawProv.observedAt,
                ingestedAt:
                  rawProv.ingestedAt instanceof Date
                    ? rawProv.ingestedAt
                    : typeof rawProv.ingestedAt === 'string'
                      ? truncateUtf8Bytes(rawProv.ingestedAt, 64)
                      : rawProv.ingestedAt,
                degradedMode: Boolean(rawProv.degradedMode),
                ...(typeof rawProv.privacyScope === 'string'
                  ? { privacyScope: truncateUtf8Bytes(rawProv.privacyScope, 64) }
                  : {}),
              }
            : undefined;
        const hasRawLivePayloadBytes =
          typeof raw.livePayloadBytes === 'number' &&
          Number.isFinite(raw.livePayloadBytes) &&
          raw.livePayloadBytes > 0;
        const hasRawPayloadBytes =
          hasRawLivePayloadBytes ||
          (typeof raw.payloadBytes === 'number' &&
            Number.isFinite(raw.payloadBytes) &&
            raw.payloadBytes > 0);
        const hasStoredPayloadBytes =
          hasRawPayloadBytes &&
          (raw.hasStoredPayloadBytes === true ||
            (typeof raw.payloadBytesVersion === 'number' &&
              raw.payloadBytesVersion >= PAYLOAD_BYTES_VERSION));
        const effectiveCandPayloadBytes =
          hasStoredPayloadBytes && hasRawLivePayloadBytes
            ? raw.livePayloadBytes
            : hasRawPayloadBytes
              ? raw.payloadBytes
              : undefined;
        const rawMeta =
          raw.metadata && typeof raw.metadata === 'object' && !Array.isArray(raw.metadata)
            ? raw.metadata
            : undefined;
        const computedMeta =
          raw.candidateMeta !== undefined
            ? raw.candidateMeta
            : rawMeta && Object.keys(rawMeta).length > 0
              ? buildBoundedCandidateMeta(
                  raw.category,
                  rawMeta,
                  raw.title ?? '',
                  raw.description ?? '',
                  rawLoc.label ?? '',
                )
              : undefined;
        return {
          _id: raw._id,
          eventId: safeEventId,
          ...(isTruncatedId ? { eventIdTruncated: true } : {}),
          source: safeSource,
          category: raw.category,
          severity: raw.severity,
          title: safeTitle,
          description: '',
          timestamp: raw.timestamp,
          ...(raw.endTimestamp !== undefined ? { endTimestamp: raw.endTimestamp } : {}),
          ...(raw.ongoing !== undefined ? { ongoing: raw.ongoing } : {}),
          ...(raw.ongoingUntil !== undefined ? { ongoingUntil: raw.ongoingUntil } : {}),
          ...(raw.revisionSeq !== undefined ? { revisionSeq: raw.revisionSeq } : {}),
          ...(effectiveCandPayloadBytes !== undefined
            ? { payloadBytes: effectiveCandPayloadBytes }
            : {}),
          ...(hasRawLivePayloadBytes ? { livePayloadBytes: raw.livePayloadBytes } : {}),
          ...(typeof raw.fallbackPayloadBytes === 'number' &&
          Number.isFinite(raw.fallbackPayloadBytes) &&
          raw.fallbackPayloadBytes > 0
            ? { fallbackPayloadBytes: raw.fallbackPayloadBytes }
            : {}),
          ...(typeof raw.payloadBytesVersion === 'number'
            ? { payloadBytesVersion: raw.payloadBytesVersion }
            : {}),
          hasStoredPayloadBytes,
          hasStoredFallbackPayloadBytes:
            raw.hasStoredFallbackPayloadBytes === true ||
            (typeof raw.fallbackPayloadBytes === 'number' &&
              Number.isFinite(raw.fallbackPayloadBytes) &&
              raw.fallbackPayloadBytes > 0 &&
              typeof raw.payloadBytesVersion === 'number' &&
              raw.payloadBytesVersion >= PAYLOAD_BYTES_VERSION),
          ...(raw.isFallbackCandidate === true ? { isFallbackCandidate: true } : {}),
          ...(computedMeta !== undefined ? { candidateMeta: computedMeta } : {}),
          location: {
            lat: rawLoc.lat,
            lng: rawLoc.lng,
            label: safeLabel,
            ...(safeCountry !== undefined ? { countryCode: safeCountry } : {}),
            ...(safeRegion !== undefined ? { region: safeRegion } : {}),
          },
          magnitude: raw.magnitude,
          metadata: {},
          expiresAt: raw.expiresAt,
          ...(safeProv !== undefined ? { provenance: safeProv } : {}),
          ...(this.isPlainDocumentObject(raw.lastCommittedSnapshot)
            ? { lastCommittedSnapshot: raw.lastCommittedSnapshot }
            : {}),
          hasLastCommittedSnapshot:
            raw.hasLastCommittedSnapshot === true ||
            (raw.lastCommittedSnapshot !== undefined &&
              raw.lastCommittedSnapshot !== null &&
              typeof raw.lastCommittedSnapshot === 'object'),
          createdAt: raw.createdAt,
        };
      };

      const useAggregateProjection = typeof this.repo.aggregate === 'function';
      const maxCandidateBytes = Math.min(
        Math.max(maxHydratedBytes * 2, 512 * 1024),
        16 * 1024 * 1024,
      );
      let candidateRawBytesRead = 0;

      const fetchCandidateBatch = async (
        queryFilter: Record<string, unknown>,
        sort: Record<string, 1 | -1>,
        limit: number,
      ): Promise<GlobalEventDoc[]> => {
        if (hydrationTimedOut || Date.now() >= hydrationDeadlineMs) {
          hydrationTimedOut = true;
          candidateQueryTimedOut = true;
          return [];
        }
        if (useAggregateProjection && this.repo.aggregate) {
          try {
            return await this.repo.aggregate<GlobalEventDoc>(
              [
                { $match: queryFilter },
                { $sort: sort },
                { $limit: limit },
                { $project: RECENT_CANDIDATE_AGGREGATE_PROJECT },
              ],
              { maxTimeMS: remainingHydrationMs() },
            );
          } catch (err) {
            if (isHydrationTimeoutError(err)) {
              hydrationTimedOut = true;
              candidateQueryTimedOut = true;
              return [];
            }
            if (options?.throwOnReadError) {
              throw new RecentEventsReadError(
                `getRecentEvents candidate aggregate failed: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
            throw err;
          }
        }
        if (candidateRawBytesRead >= maxCandidateBytes) {
          return [];
        }
        if (limit <= FIND_CANDIDATE_PAGE_SIZE) {
          let rows: GlobalEventDoc[];
          try {
            rows = await this.repo.find(
              queryFilter as Partial<GlobalEventDoc> & Record<string, unknown>,
              {
                limit,
                sort,
                projection: RECENT_CANDIDATE_PROJECTION,
                lean: true,
                maxTimeMS: remainingHydrationMs(),
              },
            );
          } catch (err) {
            if (isHydrationTimeoutError(err)) {
              hydrationTimedOut = true;
              candidateQueryTimedOut = true;
              return [];
            }
            if (options?.throwOnReadError) {
              throw new RecentEventsReadError(
                `getRecentEvents candidate query failed: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
            throw err;
          }
          const sanitized: GlobalEventDoc[] = [];
          for (const row of rows) {
            candidateRawBytesRead += measureRawDocBytes(row);
            sanitized.push(sanitizeFindCandidateDoc(row));
            if (candidateRawBytesRead >= maxCandidateBytes) break;
          }
          return sanitized;
        }
        const collected: GlobalEventDoc[] = [];
        const seenKeys = new Set<string>();
        const keyFor = (row: GlobalEventDoc, fallbackIdx: number): string => {
          const idKey = this.safeDocIdKey(row._id);
          if (idKey !== null) return `_id:${idKey}`;
          if (typeof row.eventId === 'string' && row.eventId) return `eid:${row.eventId}`;
          return `idx:${fallbackIdx}`;
        };
        let offset = 0;
        let skipIgnored = false;
        while (collected.length < limit && candidateRawBytesRead < maxCandidateBytes) {
          if (hydrationTimedOut || Date.now() >= hydrationDeadlineMs) {
            hydrationTimedOut = true;
            candidateQueryTimedOut = true;
            break;
          }
          const pageLimit = Math.min(FIND_CANDIDATE_PAGE_SIZE, limit - collected.length);
          const findOpts: {
            limit: number;
            skip?: number;
            sort: Record<string, 1 | -1>;
            projection: Record<string, 1>;
            lean: boolean;
            maxTimeMS: number;
          } = {
            limit: pageLimit,
            sort,
            projection: RECENT_CANDIDATE_PROJECTION,
            lean: true,
            maxTimeMS: remainingHydrationMs(),
          };
          if (offset > 0) {
            findOpts.skip = offset;
          }
          let page: GlobalEventDoc[];
          try {
            page = await this.repo.find(
              queryFilter as Partial<GlobalEventDoc> & Record<string, unknown>,
              findOpts,
            );
          } catch (err) {
            if (isHydrationTimeoutError(err)) {
              hydrationTimedOut = true;
              candidateQueryTimedOut = true;
              break;
            }
            if (options?.throwOnReadError) {
              throw new RecentEventsReadError(
                `getRecentEvents candidate page query failed: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
            throw err;
          }
          if (page.length === 0) break;
          let addedThisPage = 0;
          for (let i = 0; i < page.length; i += 1) {
            const row = page[i]!;
            candidateRawBytesRead += measureRawDocBytes(row);
            const k = keyFor(row, offset + i);
            if (!seenKeys.has(k)) {
              seenKeys.add(k);
              collected.push(sanitizeFindCandidateDoc(row));
              addedThisPage += 1;
            }
            if (candidateRawBytesRead >= maxCandidateBytes) break;
          }
          if (offset > 0 && addedThisPage === 0) {
            skipIgnored = true;
            break;
          }
          if (page.length < pageLimit) break;
          offset += page.length;
        }
        if (skipIgnored && candidateRawBytesRead < maxCandidateBytes && !hydrationTimedOut) {
          if (Date.now() >= hydrationDeadlineMs) {
            hydrationTimedOut = true;
            return collected;
          }
          let fullPage: GlobalEventDoc[];
          try {
            fullPage = await this.repo.find(
              queryFilter as Partial<GlobalEventDoc> & Record<string, unknown>,
              {
                limit,
                sort,
                projection: RECENT_CANDIDATE_PROJECTION,
                lean: true,
                maxTimeMS: remainingHydrationMs(),
              },
            );
          } catch (err) {
            if (isHydrationTimeoutError(err)) {
              hydrationTimedOut = true;
              return collected;
            }
            if (options?.throwOnReadError) {
              throw new RecentEventsReadError(
                `getRecentEvents candidate retry query failed: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
            throw err;
          }
          for (let i = 0; i < fullPage.length && collected.length < limit; i += 1) {
            const row = fullPage[i]!;
            candidateRawBytesRead += measureRawDocBytes(row);
            const k = keyFor(row, i);
            if (!seenKeys.has(k)) {
              seenKeys.add(k);
              collected.push(sanitizeFindCandidateDoc(row));
            }
            if (candidateRawBytesRead >= maxCandidateBytes) break;
          }
        }
        return collected;
      };

      const docs = await fetchCandidateBatch(filter, { timestamp: -1 }, requestedLimit);

      // Always fetch bounded active ongoing outages (including on the base feed without `since`)
      // so long-running confirmed outages are not pushed off the page by newer point-in-time events.
      const ongoingFilter: Record<string, unknown> = {
        ...baseFilter,
        ongoing: true,
        ongoingUntil: { $gt: activeOngoingCutoff },
      };
      const ongoingReserve = Math.min(50, Math.floor(requestedLimit / 4));
      const ongoingDocs =
        ongoingReserve > 0
          ? await fetchCandidateBatch(ongoingFilter, { timestamp: -1 }, ongoingReserve)
          : [];
      const recentlyClosedDocs = sinceDate
        ? await fetchCandidateBatch(
            {
              ...baseFilter,
              endTimestamp: { $gte: sinceDate },
            },
            { endTimestamp: -1 },
            requestedLimit,
          )
        : [];
      const hasClosureLedger = Boolean(
        this.closureRepo && this.closureRepo !== (this.repo as unknown),
      );
      const hasMutableRecentFilter = Boolean(
        options?.category || options?.severity || options?.region || sinceDate,
      );
      const snapshotDiscoveryDocs: GlobalEventDoc[] = [];
      if (hasClosureLedger && hasMutableRecentFilter) {
        const snapshotFilter: Record<string, unknown> = {
          'lastCommittedSnapshot.revisionSeq': { $gte: 1 },
        };
        if (options?.category) snapshotFilter['lastCommittedSnapshot.category'] = options.category;
        if (options?.severity) snapshotFilter['lastCommittedSnapshot.severity'] = options.severity;
        if (options?.region)
          snapshotFilter['lastCommittedSnapshot.location.region'] = options.region;
        if (sinceDate) {
          snapshotFilter['$or'] = [
            { 'lastCommittedSnapshot.timestamp': { $gte: sinceDate } },
            {
              'lastCommittedSnapshot.ongoing': true,
              'lastCommittedSnapshot.ongoingUntil': { $gt: activeOngoingCutoff },
            },
            { 'lastCommittedSnapshot.endTimestamp': { $gte: sinceDate } },
          ];
        }
        snapshotDiscoveryDocs.push(
          ...(await fetchCandidateBatch(
            snapshotFilter,
            { 'lastCommittedSnapshot.timestamp': -1 },
            requestedLimit,
          )),
        );
      }
      let mergedDocs =
        ongoingDocs.length > 0 || recentlyClosedDocs.length > 0 || snapshotDiscoveryDocs.length > 0
          ? [...docs, ...ongoingDocs, ...recentlyClosedDocs, ...snapshotDiscoveryDocs]
          : docs;

      // Bounded legacy fallback for find-only repositories when documents lack precomputed candidateMeta.
      if (!useAggregateProjection && mergedDocs.length > 0) {
        const legacyCache = new Map<string, { cm: CandidateMetaDoc; bytes: number }>();
        let legacyBytesRead = 0;
        const maxLegacyBytes = maxHydratedBytes;
        const enriched: GlobalEventDoc[] = [];
        for (const d of mergedDocs) {
          if (
            d &&
            d.candidateMeta === undefined &&
            (!d.metadata || Object.keys(d.metadata).length === 0) &&
            typeof d.eventId === 'string' &&
            legacyBytesRead < maxLegacyBytes
          ) {
            const truncIdKey = d.eventIdTruncated ? this.safeDocIdKey(d._id) : null;
            if (d.eventIdTruncated && truncIdKey === null) {
              continue;
            }
            const lookupKey = d.eventIdTruncated ? `_id:${truncIdKey}` : `eid:${d.eventId}`;
            let cached = legacyCache.get(lookupKey);
            if (!cached) {
              const legacyFilter = d.eventIdTruncated
                ? ({ _id: d._id } as Partial<GlobalEventDoc> & Record<string, unknown>)
                : ({ eventId: d.eventId } as Partial<GlobalEventDoc> & Record<string, unknown>);
              if (hydrationTimedOut || Date.now() >= hydrationDeadlineMs) {
                hydrationTimedOut = true;
                enriched.push(d);
                continue;
              }
              let fullLegacy: GlobalEventDoc | null = null;
              try {
                fullLegacy =
                  typeof this.repo.findOne === 'function'
                    ? await this.repo.findOne(legacyFilter, {
                        lean: true,
                        maxTimeMS: remainingHydrationMs(),
                      })
                    : ((
                        await this.repo.find(legacyFilter, {
                          limit: 1,
                          lean: true,
                          maxTimeMS: remainingHydrationMs(),
                        })
                      )[0] ?? null);
              } catch (err) {
                if (isHydrationTimeoutError(err)) {
                  hydrationTimedOut = true;
                  enriched.push(d);
                  continue;
                }
                if (d.eventIdTruncated && this.isMongooseCastError(err)) {
                  enriched.push(d);
                  continue;
                }
                if (options?.throwOnReadError) {
                  throw new RecentEventsReadError(
                    `getRecentEvents legacy metadata read failed: ${err instanceof Error ? err.message : String(err)}`,
                  );
                }
                throw err;
              }
              if (fullLegacy) {
                const measuredBytes = Math.max(1, measureRawDocBytes(fullLegacy));
                let measuredJsonBytes = measuredBytes;
                try {
                  measuredJsonBytes = Buffer.byteLength(
                    JSON.stringify(this.toGlobalEvent(fullLegacy, nowMs)),
                    'utf8',
                  );
                } catch {
                  measuredJsonBytes = measuredBytes;
                }
                legacyBytesRead += measuredBytes;
                const cm = buildBoundedCandidateMeta(
                  fullLegacy.category,
                  fullLegacy.metadata ?? {},
                  fullLegacy.title ?? '',
                  fullLegacy.description ?? '',
                  fullLegacy.location?.label ?? '',
                );
                cached = { cm, bytes: Math.max(measuredBytes, measuredJsonBytes) };
                legacyCache.set(lookupKey, cached);
              }
            }
            if (cached) {
              enriched.push({
                _id: d._id,
                eventId: d.eventId,
                ...(d.eventIdTruncated ? { eventIdTruncated: true } : {}),
                source: d.source,
                category: d.category,
                severity: d.severity,
                title: d.title,
                description: '',
                timestamp: d.timestamp,
                endTimestamp: d.endTimestamp,
                ongoing: d.ongoing,
                ongoingUntil: d.ongoingUntil,
                revisionSeq: d.revisionSeq,
                payloadBytes: d.hasStoredPayloadBytes === true ? d.payloadBytes : cached.bytes,
                ...(typeof d.payloadBytesVersion === 'number'
                  ? { payloadBytesVersion: d.payloadBytesVersion }
                  : {}),
                hasStoredPayloadBytes: d.hasStoredPayloadBytes === true,
                candidateMeta: cached.cm,
                location: d.location,
                magnitude: d.magnitude,
                metadata: {},
                expiresAt: d.expiresAt,
                provenance: d.provenance,
                createdAt: d.createdAt,
              });
              continue;
            }
          }
          enriched.push(d);
        }
        mergedDocs = enriched;
      }

      mergedDocs = mergedDocs.filter(
        (d) =>
          Boolean(d) &&
          typeof d.eventId === 'string' &&
          d.eventId.length > 0 &&
          (this.readValidLiveRevisionSeq(d) >= 1 ||
            (hasClosureLedger && d.hasLastCommittedSnapshot !== false)),
      );
      const matchesRecentQueryFilter = (fd: GlobalEventDoc): boolean => {
        if (options?.category && fd.category !== options.category) return false;
        if (options?.severity && fd.severity !== options.severity) return false;
        if (options?.region && fd.location?.region !== options.region) return false;
        if (sinceDate) {
          const sinceMs = sinceDate.getTime();
          const hasRecentStart =
            fd.timestamp instanceof Date &&
            Number.isFinite(fd.timestamp.getTime()) &&
            fd.timestamp.getTime() >= sinceMs;
          const hasActiveOngoing =
            fd.ongoing === true &&
            fd.ongoingUntil instanceof Date &&
            Number.isFinite(fd.ongoingUntil.getTime()) &&
            fd.ongoingUntil.getTime() > activeOngoingCutoff.getTime();
          const hasRecentEnd =
            fd.endTimestamp instanceof Date &&
            Number.isFinite(fd.endTimestamp.getTime()) &&
            fd.endTimestamp.getTime() >= sinceMs;
          if (!hasRecentStart && !hasActiveOngoing && !hasRecentEnd) {
            return false;
          }
        }
        return true;
      };

      const truncatedDocs = hasClosureLedger ? mergedDocs.filter((d) => d.eventIdTruncated) : [];
      const resolvedTruncEventIdById = new Map<string, string>();
      if (truncatedDocs.length > 0 && !hydrationTimedOut) {
        const uniqueTruncByKey = new Map<string, unknown>();
        for (const d of truncatedDocs) {
          const dk = this.safeDocIdKey(d._id);
          if (dk !== null && !uniqueTruncByKey.has(dk)) {
            uniqueTruncByKey.set(dk, d._id);
          }
        }
        const uniqueTruncIds = Array.from(uniqueTruncByKey.values());
        if (uniqueTruncIds.length > 0) {
          const { docs: rows } = await this.fetchDocsByRawIds(
            uniqueTruncIds,
            { _id: 1, eventId: 1 },
            {
              getRemainingMs: () =>
                Date.now() >= hydrationDeadlineMs ? null : remainingHydrationMs(),
              isTimeoutErr: isHydrationTimeoutError,
              onTimeout: () => {
                hydrationTimedOut = true;
              },
              onReadError: () => {
                transientReadError = true;
              },
              logLabel: 'getRecentEvents truncated eventIds',
            },
          );
          for (const row of rows) {
            const rk = row ? this.safeDocIdKey(row._id) : null;
            if (rk !== null && typeof row.eventId === 'string' && row.eventId) {
              resolvedTruncEventIdById.set(rk, row.eventId);
            }
          }
        }
      }
      if (
        (candidateQueryTimedOut || (hydrationTimedOut && mergedDocs.length === 0)) &&
        options?.throwOnCandidateTimeout
      ) {
        throw new RecentEventsTimeoutError(
          'getRecentEvents timed out before returning verified events',
        );
      }
      const visibilityCheckDocs: Array<{ eventId?: string; revisionSeq?: unknown }> = [
        ...mergedDocs.filter((d) => !d.eventIdTruncated),
        ...truncatedDocs
          .map((d) => {
            const dk = this.safeDocIdKey(d._id);
            const realEventId = dk !== null ? resolvedTruncEventIdById.get(dk) : undefined;
            return realEventId ? { eventId: realEventId, revisionSeq: d.revisionSeq } : null;
          })
          .filter((x): x is { eventId: string; revisionSeq: number | undefined } => x !== null),
      ];
      let nonVisibleRevKeys: Set<string>;
      if (hydrationTimedOut) {
        mergedDocs = [];
        nonVisibleRevKeys = new Set<string>();
      } else {
        nonVisibleRevKeys = await this.findNonVisibleRevisionKeys(
          visibilityCheckDocs,
          visibilityCheckOpts,
        );
      }
      const isSafeDateOrStr = (v: unknown): boolean =>
        typeof v === 'string' || (v instanceof Date && Number.isFinite(v.getTime()));
      const isWellFormedLiveEventDoc = (doc: unknown): doc is GlobalEventDoc => {
        if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return false;
        const d = doc as Partial<GlobalEventDoc>;
        if (
          !(
            typeof d.eventId === 'string' &&
            d.eventId.length > 0 &&
            typeof d.source === 'string' &&
            typeof d.category === 'string' &&
            typeof d.severity === 'string' &&
            typeof d.title === 'string' &&
            (d.description === undefined ||
              d.description === null ||
              typeof d.description === 'string') &&
            d.timestamp instanceof Date &&
            Number.isFinite(d.timestamp.getTime()) &&
            d.expiresAt instanceof Date &&
            Number.isFinite(d.expiresAt.getTime()) &&
            (d.endTimestamp === undefined ||
              d.endTimestamp === null ||
              (d.endTimestamp instanceof Date && Number.isFinite(d.endTimestamp.getTime()))) &&
            (d.ongoingUntil === undefined ||
              d.ongoingUntil === null ||
              (d.ongoingUntil instanceof Date && Number.isFinite(d.ongoingUntil.getTime()))) &&
            Boolean(d.location) &&
            typeof d.location === 'object' &&
            !Array.isArray(d.location) &&
            typeof d.location.lat === 'number' &&
            Number.isFinite(d.location.lat) &&
            typeof d.location.lng === 'number' &&
            Number.isFinite(d.location.lng) &&
            typeof d.location.label === 'string' &&
            (d.location.countryCode === undefined ||
              d.location.countryCode === null ||
              typeof d.location.countryCode === 'string') &&
            (d.location.region === undefined ||
              d.location.region === null ||
              typeof d.location.region === 'string') &&
            (d.magnitude === undefined ||
              d.magnitude === null ||
              (typeof d.magnitude === 'number' && Number.isFinite(d.magnitude))) &&
            (d.metadata === undefined ||
              d.metadata === null ||
              (typeof d.metadata === 'object' && !Array.isArray(d.metadata)))
          )
        ) {
          return false;
        }
        if (d.provenance !== undefined && d.provenance !== null) {
          const p = d.provenance;
          if (
            typeof p !== 'object' ||
            Array.isArray(p) ||
            typeof p.sourceTier !== 'string' ||
            typeof p.observationType !== 'string' ||
            !isSafeDateOrStr(p.observedAt) ||
            !isSafeDateOrStr(p.ingestedAt) ||
            typeof p.degradedMode !== 'boolean' ||
            (p.rawRef !== undefined && p.rawRef !== null && typeof p.rawRef !== 'string') ||
            (p.privacyScope !== undefined &&
              p.privacyScope !== null &&
              typeof p.privacyScope !== 'string')
          ) {
            return false;
          }
        }
        return true;
      };
      const realEventIdFor = (d: GlobalEventDoc): string | null => {
        if (!d.eventIdTruncated) return d.eventId;
        const dk = this.safeDocIdKey(d._id);
        return dk !== null ? (resolvedTruncEventIdById.get(dk) ?? null) : null;
      };
      const visKeyFor = (d: GlobalEventDoc): string | null => {
        const realId = realEventIdFor(d);
        return realId
          ? this.revisionVisibilityKey({ eventId: realId, revisionSeq: d.revisionSeq })
          : null;
      };
      if (hasClosureLedger && truncatedDocs.length > 0) {
        mergedDocs = mergedDocs.filter((d) => !d.eventIdTruncated || realEventIdFor(d) !== null);
      }
      mergedDocs = mergedDocs.filter(
        (d) => !d.eventIdTruncated || this.safeDocIdKey(d._id) !== null,
      );
      if (nonVisibleRevKeys.size > 0) {
        const visibleRealEventIds = new Set<string>();
        for (const d of mergedDocs) {
          const realId = realEventIdFor(d);
          const visKey = visKeyFor(d);
          if (realId && visKey && !nonVisibleRevKeys.has(visKey)) {
            visibleRealEventIds.add(realId);
          }
        }
        const missingSnapIds: string[] = [];
        const missingSnapTruncDocIds: unknown[] = [];
        for (const d of mergedDocs) {
          const realId = realEventIdFor(d);
          const visKey = visKeyFor(d);
          if (!realId || !visKey || !nonVisibleRevKeys.has(visKey)) continue;
          if (visibleRealEventIds.has(realId)) continue;
          if (
            !this.parseLastCommittedLiveSnapshot(d.lastCommittedSnapshot, realId) &&
            d.hasLastCommittedSnapshot !== false
          ) {
            if (d.eventIdTruncated) {
              if (d._id !== undefined && d._id !== null) missingSnapTruncDocIds.push(d._id);
            } else {
              missingSnapIds.push(realId);
            }
          }
        }
        const fetchedSnapInfoById = new Map<
          string,
          {
            snap: unknown;
            liveSeq?: number;
            fallbackPayloadBytes?: number | null;
            payloadBytesVersion?: number;
          }
        >();
        const recordFetchedSnapRows = (rows: unknown): void => {
          if (!Array.isArray(rows)) return;
          for (const row of rows as GlobalEventDoc[]) {
            if (row && typeof row.eventId === 'string') {
              const rowLiveSeq = this.readValidLiveRevisionSeq(row);
              fetchedSnapInfoById.set(row.eventId, {
                snap: row.lastCommittedSnapshot,
                ...(rowLiveSeq >= 1 ? { liveSeq: rowLiveSeq } : {}),
                fallbackPayloadBytes: row.fallbackPayloadBytes,
                payloadBytesVersion: row.payloadBytesVersion,
              });
            }
          }
        };
        if (missingSnapIds.length > 0 && !hydrationTimedOut) {
          const uniqueMissingIds = Array.from(new Set(missingSnapIds));
          if (Date.now() >= hydrationDeadlineMs) {
            hydrationTimedOut = true;
          } else if (typeof this.repo.find === 'function') {
            try {
              const snapRows = await this.repo.find(
                { eventId: { $in: uniqueMissingIds } } as unknown as Partial<GlobalEventDoc> &
                  Record<string, unknown>,
                {
                  projection: LAST_COMMITTED_CANDIDATE_PROJECTION,
                  limit: uniqueMissingIds.length,
                  lean: true,
                  maxTimeMS: remainingHydrationMs(),
                },
              );
              recordFetchedSnapRows(snapRows);
            } catch (err) {
              if (isHydrationTimeoutError(err)) {
                hydrationTimedOut = true;
              } else {
                transientReadError = true;
              }
            }
          } else if (typeof this.repo.findOne === 'function') {
            for (const eid of uniqueMissingIds) {
              if (hydrationTimedOut || Date.now() >= hydrationDeadlineMs) {
                hydrationTimedOut = true;
                break;
              }
              try {
                const row = await this.repo.findOne(
                  { eventId: eid } as Partial<GlobalEventDoc> & Record<string, unknown>,
                  {
                    projection: LAST_COMMITTED_CANDIDATE_PROJECTION,
                    lean: true,
                    maxTimeMS: remainingHydrationMs(),
                  },
                );
                if (row) recordFetchedSnapRows([row]);
              } catch (err) {
                if (isHydrationTimeoutError(err)) {
                  hydrationTimedOut = true;
                  break;
                }
                transientReadError = true;
              }
            }
          }
        }
        if (missingSnapTruncDocIds.length > 0 && !hydrationTimedOut) {
          const uniqueMissingTruncByKey = new Map<string, unknown>();
          for (const tid of missingSnapTruncDocIds) {
            const dk = this.safeDocIdKey(tid);
            if (dk !== null && !uniqueMissingTruncByKey.has(dk)) {
              uniqueMissingTruncByKey.set(dk, tid);
            }
          }
          const uniqueMissingTruncIds = Array.from(uniqueMissingTruncByKey.values());
          if (uniqueMissingTruncIds.length > 0) {
            const { docs: snapRows } = await this.fetchDocsByRawIds(
              uniqueMissingTruncIds,
              LAST_COMMITTED_CANDIDATE_PROJECTION,
              {
                getRemainingMs: () =>
                  Date.now() >= hydrationDeadlineMs ? null : remainingHydrationMs(),
                isTimeoutErr: isHydrationTimeoutError,
                onTimeout: () => {
                  hydrationTimedOut = true;
                },
                onReadError: () => {
                  transientReadError = true;
                },
                logLabel: 'getRecentEvents fallback snapshots for truncated eventIds',
              },
            );
            recordFetchedSnapRows(snapRows);
          }
        }
        const fallbackCandidates: Array<{
          snap: GlobalEventDoc;
          fbBytes?: number;
          fbHasStored: boolean;
          fbVersion?: number;
        }> = [];
        const revisionChangedRealIds = new Set<string>();
        for (const d of mergedDocs) {
          const realId = realEventIdFor(d);
          const visKey = visKeyFor(d);
          if (!realId || !visKey || !nonVisibleRevKeys.has(visKey)) continue;
          if (visibleRealEventIds.has(realId)) continue;
          const fetchedInfo = fetchedSnapInfoById.get(realId);
          const inlineSnap = this.parseLastCommittedLiveSnapshot(d.lastCommittedSnapshot, realId);
          const snap = inlineSnap ?? this.parseLastCommittedLiveSnapshot(fetchedInfo?.snap, realId);
          const origLiveSeq = this.readValidLiveRevisionSeq(d);
          const fetchedLiveSeq = fetchedInfo?.liveSeq ?? 0;
          const snapSeq = snap ? this.readValidLiveRevisionSeq(snap) : 0;
          const revisionChangedMidRead =
            (!inlineSnap &&
              fetchedLiveSeq >= 1 &&
              origLiveSeq >= 1 &&
              fetchedLiveSeq !== origLiveSeq) ||
            (snap !== null && origLiveSeq >= 1 && snapSeq >= origLiveSeq);
          if (revisionChangedMidRead) {
            revisionChangedRealIds.add(realId);
            continue;
          }
          if (
            snap &&
            (origLiveSeq < 1 || snapSeq < origLiveSeq) &&
            matchesRecentQueryFilter(snap)
          ) {
            const rawFbBytes =
              typeof d.fallbackPayloadBytes === 'number' &&
              Number.isFinite(d.fallbackPayloadBytes) &&
              d.fallbackPayloadBytes > 0
                ? d.fallbackPayloadBytes
                : typeof fetchedInfo?.fallbackPayloadBytes === 'number' &&
                    Number.isFinite(fetchedInfo.fallbackPayloadBytes) &&
                    fetchedInfo.fallbackPayloadBytes > 0
                  ? fetchedInfo.fallbackPayloadBytes
                  : undefined;
            const fbVersion =
              typeof d.payloadBytesVersion === 'number'
                ? d.payloadBytesVersion
                : fetchedInfo?.payloadBytesVersion;
            const fbHasStored =
              d.hasStoredFallbackPayloadBytes === true ||
              (rawFbBytes !== undefined &&
                typeof fbVersion === 'number' &&
                fbVersion >= PAYLOAD_BYTES_VERSION);
            fallbackCandidates.push({
              snap,
              fbBytes: rawFbBytes,
              fbHasStored,
              fbVersion,
            });
          }
        }
        const staleCoarseFallbackRealIds = new Set<string>();
        const hiddenFallbackKeys =
          fallbackCandidates.length > 0 && !hydrationTimedOut
            ? await this.findNonVisibleRevisionKeys(
                fallbackCandidates.map((c) => c.snap),
                {
                  ...visibilityCheckOpts,
                  isFallbackSnapshots: true,
                  useAggregateProjection,
                  maxFallbackBytes: MAX_PERSISTED_EVENT_BSON_BYTES,
                  onFallbackStaleOrCleared: (eid) => {
                    staleCoarseFallbackRealIds.add(eid);
                  },
                },
              )
            : new Set<string>();
        const visibleFallbackById = new Map<
          string,
          { snap: GlobalEventDoc; fbBytes?: number; fbHasStored: boolean; fbVersion?: number }
        >();
        if (!hydrationTimedOut) {
          for (const cand of fallbackCandidates) {
            if (!hiddenFallbackKeys.has(this.revisionVisibilityKey(cand.snap))) {
              visibleFallbackById.set(cand.snap.eventId, cand);
            }
          }
        }
        // Snapshot cleared or replaced mid-read (writer committed rev N+1): re-read live candidate rows once.
        const clearedSnapDocs: Array<{ doc: GlobalEventDoc; realId: string }> = [];
        for (const d of mergedDocs) {
          const realId = realEventIdFor(d);
          const visKey = visKeyFor(d);
          if (!realId || !visKey || !nonVisibleRevKeys.has(visKey)) continue;
          if (visibleRealEventIds.has(realId) || visibleFallbackById.has(realId)) continue;
          const hadInlineOrFetchedSnap =
            Boolean(this.parseLastCommittedLiveSnapshot(d.lastCommittedSnapshot, realId)) ||
            Boolean(
              this.parseLastCommittedLiveSnapshot(fetchedSnapInfoById.get(realId)?.snap, realId),
            );
          if (
            revisionChangedRealIds.has(realId) ||
            staleCoarseFallbackRealIds.has(realId) ||
            (!hadInlineOrFetchedSnap && d.hasLastCommittedSnapshot !== false)
          ) {
            clearedSnapDocs.push({ doc: d, realId });
          }
        }
        const recoveredLiveByRealId = new Map<string, GlobalEventDoc>();
        const recoveredFallbackByRealId = new Map<
          string,
          { snap: GlobalEventDoc; fbBytes?: number; fbHasStored: boolean; fbVersion?: number }
        >();
        if (clearedSnapDocs.length > 0 && !hydrationTimedOut) {
          const nonTruncIds = Array.from(
            new Set(clearedSnapDocs.filter((x) => !x.doc.eventIdTruncated).map((x) => x.realId)),
          );
          const truncByDocKey = new Map<string, unknown>();
          for (const x of clearedSnapDocs) {
            if (x.doc.eventIdTruncated && x.doc._id !== undefined && x.doc._id !== null) {
              const dk = this.safeDocIdKey(x.doc._id);
              if (dk !== null && !truncByDocKey.has(dk)) {
                truncByDocKey.set(dk, x.doc._id);
              }
            }
          }
          const truncIds = Array.from(truncByDocKey.values());
          const freshCandByRealId = new Map<string, GlobalEventDoc>();
          const recordFreshCands = (rows: unknown, sanitize: boolean): void => {
            if (!Array.isArray(rows)) return;
            for (const rawRow of rows as GlobalEventDoc[]) {
              if (!rawRow || typeof rawRow !== 'object') continue;
              const cand = sanitize ? sanitizeFindCandidateDoc(rawRow) : rawRow;
              const rid = realEventIdFor(cand);
              if (rid) freshCandByRealId.set(rid, cand);
            }
          };
          if (nonTruncIds.length > 0 && Date.now() < hydrationDeadlineMs) {
            if (useAggregateProjection && this.repo.aggregate) {
              try {
                const rows = await this.repo.aggregate<GlobalEventDoc>(
                  [
                    { $match: { eventId: { $in: nonTruncIds } } },
                    { $limit: nonTruncIds.length },
                    { $project: RECENT_CANDIDATE_AGGREGATE_PROJECT },
                  ],
                  { maxTimeMS: remainingHydrationMs() },
                );
                recordFreshCands(rows, false);
              } catch (err) {
                if (isHydrationTimeoutError(err)) {
                  hydrationTimedOut = true;
                } else {
                  transientReadError = true;
                }
              }
            } else if (typeof this.repo.find === 'function') {
              try {
                const rows = await this.repo.find(
                  { eventId: { $in: nonTruncIds } } as unknown as Partial<GlobalEventDoc> &
                    Record<string, unknown>,
                  {
                    projection: RECENT_CANDIDATE_PROJECTION,
                    limit: nonTruncIds.length,
                    lean: true,
                    maxTimeMS: remainingHydrationMs(),
                  },
                );
                recordFreshCands(rows, true);
              } catch (err) {
                if (isHydrationTimeoutError(err)) {
                  hydrationTimedOut = true;
                } else {
                  transientReadError = true;
                }
              }
            } else if (typeof this.repo.findOne === 'function') {
              for (const rid of nonTruncIds) {
                if (Date.now() >= hydrationDeadlineMs) {
                  hydrationTimedOut = true;
                  break;
                }
                try {
                  const row = await this.repo.findOne(
                    { eventId: rid } as Partial<GlobalEventDoc> & Record<string, unknown>,
                    {
                      projection: RECENT_CANDIDATE_PROJECTION,
                      lean: true,
                      maxTimeMS: remainingHydrationMs(),
                    },
                  );
                  if (row) recordFreshCands([row], true);
                } catch (err) {
                  if (isHydrationTimeoutError(err)) {
                    hydrationTimedOut = true;
                    break;
                  }
                  transientReadError = true;
                }
              }
            }
          }
          if (truncIds.length > 0 && !hydrationTimedOut && Date.now() < hydrationDeadlineMs) {
            if (useAggregateProjection && this.repo.aggregate) {
              try {
                const rows = await this.repo.aggregate<GlobalEventDoc>(
                  [
                    { $match: { _id: { $in: truncIds } } },
                    { $limit: truncIds.length },
                    { $project: RECENT_CANDIDATE_AGGREGATE_PROJECT },
                  ],
                  { maxTimeMS: remainingHydrationMs() },
                );
                recordFreshCands(rows, false);
              } catch (err) {
                if (isHydrationTimeoutError(err)) {
                  hydrationTimedOut = true;
                } else {
                  transientReadError = true;
                }
              }
            } else {
              const { docs: rows } = await this.fetchDocsByRawIds(
                truncIds,
                RECENT_CANDIDATE_PROJECTION,
                {
                  getRemainingMs: () =>
                    Date.now() >= hydrationDeadlineMs ? null : remainingHydrationMs(),
                  isTimeoutErr: isHydrationTimeoutError,
                  onTimeout: () => {
                    hydrationTimedOut = true;
                  },
                  onReadError: () => {
                    transientReadError = true;
                  },
                  logLabel: 'getRecentEvents cleared-snapshot recovery for truncated eventIds',
                },
              );
              recordFreshCands(rows, true);
            }
          }
          if (!hydrationTimedOut && freshCandByRealId.size > 0) {
            const refreshedVisDocs = Array.from(freshCandByRealId.entries()).map(([rid, c]) => ({
              eventId: rid,
              revisionSeq: c.revisionSeq,
            }));
            const refreshedHidden = await this.findNonVisibleRevisionKeys(
              refreshedVisDocs,
              visibilityCheckOpts,
            );
            for (const { doc: origDoc, realId } of clearedSnapDocs) {
              const freshCand = freshCandByRealId.get(realId);
              if (!freshCand) continue;
              const freshVisKey = this.revisionVisibilityKey({
                eventId: realId,
                revisionSeq: freshCand.revisionSeq,
              });
              if (!refreshedHidden.has(freshVisKey)) {
                if (matchesRecentQueryFilter(freshCand)) {
                  recoveredLiveByRealId.set(realId, { ...freshCand, isFallbackCandidate: false });
                }
                continue;
              }
              let recoveredFb = false;
              if (freshCand.hasLastCommittedSnapshot === true && !hydrationTimedOut) {
                try {
                  const snapRes = freshCand.eventIdTruncated
                    ? await this.fetchDocsByRawIds(
                        [freshCand._id],
                        LAST_COMMITTED_CANDIDATE_PROJECTION,
                        {
                          getRemainingMs: () =>
                            Date.now() >= hydrationDeadlineMs ? null : remainingHydrationMs(),
                          isTimeoutErr: isHydrationTimeoutError,
                          onTimeout: () => {
                            hydrationTimedOut = true;
                          },
                          onReadError: () => {
                            transientReadError = true;
                          },
                          logLabel: 'getRecentEvents secondary cleared-snapshot fallback',
                        },
                      )
                    : {
                        docs:
                          typeof this.repo.findOne === 'function'
                            ? [
                                await this.repo.findOne(
                                  { eventId: realId } as Partial<GlobalEventDoc> &
                                    Record<string, unknown>,
                                  {
                                    projection: LAST_COMMITTED_CANDIDATE_PROJECTION,
                                    lean: true,
                                    maxTimeMS: remainingHydrationMs(),
                                  },
                                ),
                              ].filter((x): x is GlobalEventDoc => Boolean(x))
                            : [],
                        readFailed: false,
                      };
                  const snapRow = snapRes.docs[0];
                  const snapRowSeq = snapRow ? this.readValidLiveRevisionSeq(snapRow) : 0;
                  const freshSnap = this.parseLastCommittedLiveSnapshot(
                    snapRow?.lastCommittedSnapshot,
                    realId,
                  );
                  const freshLiveSeq = this.readValidLiveRevisionSeq(freshCand);
                  const freshSnapSeq = freshSnap ? this.readValidLiveRevisionSeq(freshSnap) : 0;
                  if (
                    freshSnap &&
                    (snapRowSeq < 1 || freshLiveSeq < 1 || snapRowSeq === freshLiveSeq) &&
                    (freshLiveSeq < 1 || freshSnapSeq < freshLiveSeq)
                  ) {
                    const hiddenFreshSnap = await this.findNonVisibleRevisionKeys([freshSnap], {
                      ...visibilityCheckOpts,
                      isFallbackSnapshots: true,
                      useAggregateProjection,
                      maxFallbackBytes: MAX_PERSISTED_EVENT_BSON_BYTES,
                      onFallbackStaleOrCleared: () => {
                        transientReadError = true;
                      },
                    });
                    if (!hiddenFreshSnap.has(this.revisionVisibilityKey(freshSnap))) {
                      recoveredFb = true;
                      if (matchesRecentQueryFilter(freshSnap)) {
                        const rawFbBytes =
                          typeof snapRow?.fallbackPayloadBytes === 'number' &&
                          Number.isFinite(snapRow.fallbackPayloadBytes) &&
                          snapRow.fallbackPayloadBytes > 0
                            ? snapRow.fallbackPayloadBytes
                            : undefined;
                        const fbVer = snapRow?.payloadBytesVersion;
                        recoveredFallbackByRealId.set(realId, {
                          snap: freshSnap,
                          fbBytes: rawFbBytes,
                          fbHasStored:
                            rawFbBytes !== undefined &&
                            typeof fbVer === 'number' &&
                            fbVer >= PAYLOAD_BYTES_VERSION,
                          fbVersion: fbVer,
                        });
                      }
                    }
                  }
                } catch (err) {
                  if (isHydrationTimeoutError(err)) {
                    hydrationTimedOut = true;
                  } else {
                    transientReadError = true;
                  }
                }
              }
              if (!recoveredFb) {
                let hadPriorCommitted =
                  origDoc.hasLastCommittedSnapshot === true ||
                  revisionChangedRealIds.has(realId) ||
                  staleCoarseFallbackRealIds.has(realId);
                if (
                  !hadPriorCommitted &&
                  this.closureRepo &&
                  typeof this.closureRepo.findOne === 'function' &&
                  !hydrationTimedOut
                ) {
                  try {
                    const freshLedger = await this.closureRepo.findOne(
                      { eventId: realId } as Partial<GlobalEventClosureDoc> &
                        Record<string, unknown>,
                      { lean: true, maxTimeMS: remainingHydrationMs() },
                    );
                    if (freshLedger) {
                      hadPriorCommitted =
                        (this.readNonNegativeIntCounter(freshLedger.liveCommittedSeq) ?? 0) >= 1 ||
                        (this.readNonNegativeIntCounter(freshLedger.foldPublishedSeq) ?? 0) >= 1;
                    }
                  } catch (err) {
                    if (isHydrationTimeoutError(err)) {
                      hydrationTimedOut = true;
                    } else {
                      transientReadError = true;
                    }
                  }
                }
                if (hadPriorCommitted) {
                  transientReadError = true;
                }
              }
            }
          }
        }
        const nextMerged: GlobalEventDoc[] = [];
        const substitutedEventIds = new Set<string>();
        for (const d of mergedDocs) {
          const realId = realEventIdFor(d);
          const visKey = visKeyFor(d);
          if (!realId || !visKey || !nonVisibleRevKeys.has(visKey)) {
            nextMerged.push(d);
            continue;
          }
          if (visibleRealEventIds.has(realId) || substitutedEventIds.has(realId)) {
            continue;
          }
          const recLive = recoveredLiveByRealId.get(realId);
          if (recLive) {
            substitutedEventIds.add(realId);
            nextMerged.push(recLive);
            continue;
          }
          const fbEntry = visibleFallbackById.get(realId) ?? recoveredFallbackByRealId.get(realId);
          if (fbEntry) {
            substitutedEventIds.add(realId);
            const sanitizedFb = sanitizeFindCandidateDoc({
              ...fbEntry.snap,
              _id: d._id,
              payloadBytes: fbEntry.fbBytes,
              fallbackPayloadBytes: fbEntry.fbBytes,
              payloadBytesVersion: fbEntry.fbVersion,
              hasStoredFallbackPayloadBytes: fbEntry.fbHasStored,
              isFallbackCandidate: true,
            });
            sanitizedFb.hasStoredPayloadBytes = fbEntry.fbHasStored;
            sanitizedFb.isFallbackCandidate = true;
            nextMerged.push(sanitizedFb);
          }
        }
        mergedDocs = nextMerged;
      }
      if (hasClosureLedger && hasMutableRecentFilter) {
        mergedDocs = mergedDocs.filter((d) => matchesRecentQueryFilter(d));
      }
      const validMergedDocs: GlobalEventDoc[] = [];
      let skippedMalformedPhase1 = 0;
      for (const d of mergedDocs) {
        if (isWellFormedLiveEventDoc(d)) {
          validMergedDocs.push(d);
        } else {
          skippedMalformedPhase1 += 1;
        }
      }
      if (skippedMalformedPhase1 > 0) {
        this.logger.warn(
          `getRecentEvents skipped ${skippedMalformedPhase1} malformed document(s) during candidate projection`,
        );
      }
      const truncCandNamespace = `__trunc_${randomUUID()}`;
      const ordinaryIds = new Set<string>(
        validMergedDocs.filter((x) => !x.eventIdTruncated).map((x) => x.eventId),
      );
      const usedProjectedIds = new Set<string>(ordinaryIds);
      const projectedDisplayIdByCandKey = new Map<string, string>();
      const preparedDocs: GlobalEventDoc[] = [];
      for (const d of validMergedDocs) {
        if (d.eventIdTruncated) {
          const dk = this.safeDocIdKey(d._id);
          if (dk === null) continue;
          const synthCandKey = `${truncCandNamespace}:${dk}`;
          const resolvedDurableId = resolvedTruncEventIdById.get(dk);
          if (resolvedDurableId !== undefined) {
            projectedDisplayIdByCandKey.set(synthCandKey, resolvedDurableId);
            usedProjectedIds.add(resolvedDurableId);
          } else {
            const hashIdx = d.eventId.lastIndexOf('#');
            const rawPrefix = hashIdx > 0 ? d.eventId.slice(0, hashIdx) : d.eventId;
            const prefix = truncateUtf8Bytes(rawPrefix, Math.max(1, MAX_EVENT_ID_BYTES - 64));
            const tag =
              Buffer.byteLength(dk, 'utf8') <= 48
                ? dk
                : `h:${createHash('sha256').update(dk).digest('hex').slice(0, 32)}`;
            let candidateId = `${prefix}#_bson:${tag}`;
            let disambig = 0;
            while (usedProjectedIds.has(candidateId)) {
              disambig += 1;
              const disambigTag = createHash('sha256')
                .update(`${dk}:${disambig}`)
                .digest('hex')
                .slice(0, 16);
              candidateId = `${truncateUtf8Bytes(prefix, Math.max(1, MAX_EVENT_ID_BYTES - 64))}#_bson:${disambigTag}`;
            }
            usedProjectedIds.add(candidateId);
            projectedDisplayIdByCandKey.set(synthCandKey, candidateId);
          }
          preparedDocs.push({ ...d, eventId: synthCandKey });
        } else {
          preparedDocs.push(d);
        }
      }
      mergedDocs = preparedDocs;

      const dedupedDocs = this.dedupeDocs(mergedDocs);
      const boundedDocs = selectBoundedEventsWithOngoingReserve(
        dedupedDocs,
        requestedLimit,
        (d) =>
          d.ongoing === true && d.ongoingUntil instanceof Date && d.ongoingUntil.getTime() > nowMs,
        (d) => resolveEventActivityMs(d, Boolean(sinceDate)),
      );
      const projectedBytesById = new Map<string, number>();
      const hasStoredPayloadBytesById = new Map<string, boolean>();
      const candidateDocById = new Map<string, GlobalEventDoc>();
      for (const d of boundedDocs) {
        candidateDocById.set(d.eventId, d);
        if (
          typeof d.payloadBytes === 'number' &&
          Number.isFinite(d.payloadBytes) &&
          d.payloadBytes > 0
        ) {
          projectedBytesById.set(d.eventId, d.payloadBytes);
        }
        hasStoredPayloadBytesById.set(d.eventId, d.hasStoredPayloadBytes === true);
      }
      const candKeyByEventObj = new WeakMap<GlobalEvent, string>();
      const projectedEvents: GlobalEvent[] = [];
      for (const d of boundedDocs) {
        try {
          const pe = this.toGlobalEvent(d, nowMs, false, true);
          candKeyByEventObj.set(pe, d.eventId);
          projectedEvents.push(pe);
        } catch (err) {
          const safeId = typeof d.eventId === 'string' ? d.eventId : '';
          this.logger.warn(
            `getRecentEvents skipped document ${safeId} failing candidate normalization: ${err instanceof Error ? err.message : 'invalid field'}`,
          );
        }
      }
      let selected = options?.selectCandidates
        ? options.selectCandidates(projectedEvents, nowMs)
        : projectedEvents;
      if (options?.projectedOnly || selected.length === 0) {
        if (hydrationTimedOut || transientReadError) {
          options?.onIncompleteRead?.();
          if (hydrationTimedOut) {
            this.logger.warn(
              `getRecentEvents hit ${HYDRATION_DEADLINE_MS}ms fallback hydration deadline; ${options?.throwOnCandidateTimeout && selected.length === 0 ? 'throwing timeout error' : 'returning partial projected events'}`,
            );
            if (options?.throwOnCandidateTimeout && selected.length === 0) {
              throw new RecentEventsTimeoutError(
                'getRecentEvents timed out before returning verified events',
              );
            }
          } else {
            this.logger.warn(
              `getRecentEvents encountered a transient read error; ${options?.throwOnReadError && selected.length === 0 ? 'throwing read error' : 'returning partial projected events'}`,
            );
            if (options?.throwOnReadError && selected.length === 0) {
              throw new RecentEventsReadError(
                'getRecentEvents failed to verify events due to a transient read error',
              );
            }
          }
        }
        return selected.map((ev) => {
          const ck = candKeyByEventObj.get(ev) ?? ev.id;
          const dispId = projectedDisplayIdByCandKey.get(ck);
          return dispId !== undefined ? { ...ev, id: dispId } : ev;
        });
      }

      const projectedById = new Map<string, GlobalEvent>(
        projectedEvents.map((cand) => [cand.id, cand]),
      );

      const maxChunkPlannedBytes = Math.min(maxHydratedBytes, 4 * 1024 * 1024);
      const hydratedByCandKey = new Map<string, GlobalEvent>();
      const hydratedBytesByCandKey = new Map<string, number>();
      const hydratedEventIdToCandKey = new Map<string, string>();
      const droppedCandKeys = new Set<string>();
      let fetchedBytes = 0;
      let budgetExhausted = false;
      let hydrationAbortedOnReadError = false;

      type HydrationEntry = {
        candKey: string;
        doc: GlobalEventDoc;
        isTruncated: boolean;
        lookupKey: unknown;
        knownBytes: number;
        hasStoredBytes: boolean;
        isFallbackCandidate: boolean;
      };

      type MaterializedDoc = { fd: GlobalEventDoc; ev: GlobalEvent; evBytes: number };

      const chargeLiveMaterialized = (fd: GlobalEventDoc): MaterializedDoc | null => {
        const rawFd = fd as unknown as Record<string, unknown>;
        const plainFd =
          fd && typeof fd === 'object' && '_doc' in rawFd
            ? ((fd as unknown as { _doc?: Record<string, unknown> })._doc ?? rawFd)
            : rawFd;
        const rawDocBytes = this.measureBsonBytes(plainFd);
        const safeEventId =
          fd && typeof fd === 'object' && typeof (fd as { eventId?: unknown }).eventId === 'string'
            ? (fd as { eventId: string }).eventId
            : '';
        if (!isWellFormedLiveEventDoc(fd)) {
          fetchedBytes += rawDocBytes;
          if (fetchedBytes >= maxHydratedBytes) budgetExhausted = true;
          this.logger.warn(`getRecentEvents skipped malformed hydrated document ${safeEventId}`);
          return null;
        }
        let ev: GlobalEvent;
        try {
          ev = this.toGlobalEvent(fd, nowMs);
        } catch (err) {
          fetchedBytes += rawDocBytes;
          if (fetchedBytes >= maxHydratedBytes) budgetExhausted = true;
          this.logger.warn(
            `getRecentEvents skipped hydrated document ${safeEventId} failing normalization: ${err instanceof Error ? err.message : 'invalid field'}`,
          );
          return null;
        }
        let evBytes = 0;
        try {
          evBytes = Buffer.byteLength(JSON.stringify(ev), 'utf8');
        } catch {
          evBytes = 1024;
        }
        fetchedBytes += evBytes > maxHydratedBytes ? rawDocBytes : Math.max(evBytes, rawDocBytes);
        if (fetchedBytes >= maxHydratedBytes) {
          budgetExhausted = true;
        }
        return { fd, ev, evBytes };
      };

      const executeSizeFencedQuery = async (
        entries: HydrationEntry[],
        perDocCap: number | null,
      ): Promise<{ docs: GlobalEventDoc[]; readFailed: boolean }> => {
        if (hydrationTimedOut || Date.now() >= hydrationDeadlineMs) {
          hydrationTimedOut = true;
          return { docs: [], readFailed: false };
        }
        const isTruncated = entries[0]!.isTruncated;
        const lookupKeys = entries.map((e) => e.lookupKey);
        const idFilter = isTruncated
          ? { _id: { $in: lookupKeys } }
          : { eventId: { $in: lookupKeys } };
        if (useAggregateProjection && this.repo.aggregate) {
          const pipeline: Record<string, unknown>[] = [{ $match: idFilter }];
          if (perDocCap !== null) {
            pipeline.push({
              $match: {
                $expr: {
                  $lte: [VERSIONED_LIVE_PAYLOAD_BYTES_EXPR, perDocCap],
                },
              },
            });
          }
          pipeline.push({ $limit: entries.length }, { $project: { lastCommittedSnapshot: 0 } });
          try {
            const docs = await this.repo.aggregate<GlobalEventDoc>(pipeline, {
              maxTimeMS: remainingHydrationMs(),
            });
            return { docs: Array.isArray(docs) ? docs : [], readFailed: false };
          } catch (err) {
            if (isHydrationTimeoutError(err)) {
              hydrationTimedOut = true;
              return { docs: [], readFailed: false };
            }
            transientReadError = true;
            this.logger.warn(
              `getRecentEvents hydration aggregate failed: ${err instanceof Error ? err.message : String(err)}`,
            );
            return { docs: [], readFailed: true };
          }
        }
        const extraSizeFilter: Record<string, unknown> = {};
        if (perDocCap !== null && entries.every((e) => e.hasStoredBytes)) {
          extraSizeFilter['$or'] = [
            { livePayloadBytes: { $lte: perDocCap } },
            { livePayloadBytes: { $exists: false }, payloadBytes: { $lte: perDocCap } },
          ];
        }
        if (isTruncated) {
          return this.fetchDocsByRawIds(
            lookupKeys,
            { lastCommittedSnapshot: 0 },
            {
              extraFindFilter: extraSizeFilter,
              getRemainingMs: () =>
                Date.now() >= hydrationDeadlineMs ? null : remainingHydrationMs(),
              isTimeoutErr: isHydrationTimeoutError,
              onTimeout: () => {
                hydrationTimedOut = true;
              },
              onReadError: () => {
                transientReadError = true;
              },
              logLabel: 'getRecentEvents truncated hydration',
            },
          );
        }
        const findFilter: Record<string, unknown> = { ...idFilter, ...extraSizeFilter };
        try {
          const docs = await this.repo.find(
            findFilter as unknown as Partial<GlobalEventDoc> & Record<string, unknown>,
            {
              limit: entries.length,
              lean: true,
              projection: { lastCommittedSnapshot: 0 },
              maxTimeMS: remainingHydrationMs(),
            },
          );
          return { docs: Array.isArray(docs) ? docs : [], readFailed: false };
        } catch (err) {
          if (isHydrationTimeoutError(err)) {
            hydrationTimedOut = true;
            return { docs: [], readFailed: false };
          }
          transientReadError = true;
          this.logger.warn(
            `getRecentEvents hydration query failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          return { docs: [], readFailed: true };
        }
      };

      const recoverClearedFallbackLiveDoc = async (
        targetDoc: GlobalEventDoc,
        remainingBudget: number,
        deadlineMs: number | undefined,
        wasExpectedSnapshot: boolean,
        isTruncated = targetDoc.eventIdTruncated === true,
        rawLookupKey: unknown = targetDoc._id,
      ): Promise<MaterializedDoc | null> => {
        if (remainingBudget <= 0) {
          budgetExhausted = true;
          return null;
        }
        if (hydrationTimedOut || (deadlineMs !== undefined && Date.now() >= deadlineMs)) {
          hydrationTimedOut = true;
          return null;
        }
        const remTimeMs = (): number =>
          deadlineMs !== undefined ? Math.max(1, deadlineMs - Date.now()) : remainingHydrationMs();
        const useById = isTruncated && rawLookupKey !== undefined && rawLookupKey !== null;
        const idFilter = useById ? { _id: rawLookupKey } : { eventId: targetDoc.eventId };
        let metaDoc: GlobalEventDoc | null = null;
        try {
          if (useAggregateProjection && this.repo.aggregate) {
            metaDoc =
              (
                await this.repo.aggregate<GlobalEventDoc>(
                  [
                    { $match: idFilter },
                    { $limit: 1 },
                    {
                      $project: {
                        _id: 1,
                        eventId: 1,
                        revisionSeq: 1,
                        livePayloadBytes: VERSIONED_LIVE_PAYLOAD_BYTES_EXPR,
                        fallbackPayloadBytes: VERSIONED_FALLBACK_PAYLOAD_BYTES_EXPR,
                        payloadBytesVersion: 1,
                        hasLastCommittedSnapshot: HAS_PLAIN_LAST_COMMITTED_SNAPSHOT_EXPR,
                      },
                    },
                  ],
                  { maxTimeMS: remTimeMs() },
                )
              )[0] ?? null;
          } else if (typeof this.repo.findOne === 'function') {
            metaDoc = await this.repo.findOne(
              idFilter as Partial<GlobalEventDoc> & Record<string, unknown>,
              {
                projection: {
                  _id: 1,
                  eventId: 1,
                  revisionSeq: 1,
                  livePayloadBytes: 1,
                  payloadBytes: 1,
                  fallbackPayloadBytes: 1,
                  payloadBytesVersion: 1,
                },
                lean: true,
                maxTimeMS: remTimeMs(),
              },
            );
          }
        } catch (err) {
          if (isHydrationTimeoutError(err)) {
            hydrationTimedOut = true;
          } else if (!(useById && this.isMongooseCastError(err))) {
            transientReadError = true;
          }
          return null;
        }
        if (!metaDoc) {
          return null;
        }
        const liveSize =
          typeof metaDoc.livePayloadBytes === 'number' &&
          Number.isFinite(metaDoc.livePayloadBytes) &&
          metaDoc.livePayloadBytes > 0
            ? Math.ceil(metaDoc.livePayloadBytes)
            : typeof metaDoc.payloadBytes === 'number' &&
                Number.isFinite(metaDoc.payloadBytes) &&
                metaDoc.payloadBytes > 0
              ? Math.ceil(metaDoc.payloadBytes)
              : null;
        if (liveSize !== null && liveSize > remainingBudget) {
          return null;
        }
        const dummyEntry: HydrationEntry = {
          candKey: targetDoc.eventId,
          doc: metaDoc,
          isTruncated: useById,
          lookupKey: useById ? rawLookupKey : targetDoc.eventId,
          knownBytes: liveSize ?? 0,
          hasStoredBytes:
            typeof metaDoc.payloadBytesVersion === 'number' &&
            metaDoc.payloadBytesVersion >= PAYLOAD_BYTES_VERSION,
          isFallbackCandidate: false,
        };
        const { docs: liveDocs, readFailed } = await executeSizeFencedQuery(
          [dummyEntry],
          remainingBudget,
        );
        if (hydrationTimedOut || readFailed) {
          return null;
        }
        const freshLive = liveDocs[0];
        if (!freshLive) {
          return null;
        }
        const charged = chargeLiveMaterialized(freshLive);
        const hiddenLive = await this.findNonVisibleRevisionKeys([freshLive], {
          ...visibilityCheckOpts,
          hasFullDocs: true,
        });
        if (hydrationTimedOut) {
          return null;
        }
        if (!hiddenLive.has(this.revisionVisibilityKey(freshLive))) {
          return charged && matchesRecentQueryFilter(freshLive) ? charged : null;
        }
        let freshLedger: GlobalEventClosureDoc | null = null;
        if (
          this.closureRepo &&
          this.closureRepo !== (this.repo as unknown) &&
          typeof this.closureRepo.findOne === 'function'
        ) {
          try {
            const loaded = await this.closureRepo.findOne(
              { eventId: freshLive.eventId } as Partial<GlobalEventClosureDoc> &
                Record<string, unknown>,
              { lean: true, maxTimeMS: remTimeMs() },
            );
            if (loaded && typeof loaded === 'object' && loaded.eventId === freshLive.eventId) {
              freshLedger = loaded;
            }
          } catch (err) {
            if (isHydrationTimeoutError(err)) {
              hydrationTimedOut = true;
              return null;
            }
            transientReadError = true;
            return null;
          }
        }
        const remAfterLive = maxHydratedBytes - fetchedBytes;
        if (remAfterLive > 0 && !budgetExhausted) {
          let snapDoc: GlobalEventDoc | null = null;
          let prechargedSnapBytes = 0;
          if (useAggregateProjection && this.repo.aggregate) {
            try {
              const snapRows = await this.repo.aggregate<GlobalEventDoc>(
                [
                  { $match: idFilter },
                  { $limit: 1 },
                  {
                    $project: {
                      _id: 1,
                      eventId: 1,
                      revisionSeq: 1,
                      fallbackPayloadBytes: VERSIONED_FALLBACK_PAYLOAD_BYTES_EXPR,
                      hasLastCommittedSnapshot: HAS_PLAIN_LAST_COMMITTED_SNAPSHOT_EXPR,
                      lastCommittedSnapshot: {
                        $cond: [
                          {
                            $and: [
                              HAS_PLAIN_LAST_COMMITTED_SNAPSHOT_EXPR,
                              { $lte: [VERSIONED_FALLBACK_PAYLOAD_BYTES_EXPR, remAfterLive] },
                            ],
                          },
                          '$lastCommittedSnapshot',
                          '$$REMOVE',
                        ],
                      },
                    },
                  },
                ],
                { maxTimeMS: remTimeMs() },
              );
              const sr = snapRows[0];
              const srSnapBytes =
                sr?.lastCommittedSnapshot && typeof sr.lastCommittedSnapshot === 'object'
                  ? this.measureBsonBytes(sr.lastCommittedSnapshot as Record<string, unknown>)
                  : 0;
              if (srSnapBytes > 0) {
                prechargedSnapBytes = srSnapBytes;
                fetchedBytes += srSnapBytes;
                if (fetchedBytes >= maxHydratedBytes) {
                  budgetExhausted = true;
                }
              }
              const freshLiveSeq = this.readValidLiveRevisionSeq(freshLive);
              const srSeq = sr ? this.readValidLiveRevisionSeq(sr) : 0;
              if (
                sr &&
                sr.lastCommittedSnapshot !== undefined &&
                (srSeq < 1 || freshLiveSeq < 1 || srSeq === freshLiveSeq)
              ) {
                snapDoc = {
                  ...freshLive,
                  lastCommittedSnapshot: sr.lastCommittedSnapshot,
                  fallbackPayloadBytes: sr.fallbackPayloadBytes,
                };
              } else if (
                sr &&
                sr.hasLastCommittedSnapshot === true &&
                sr.lastCommittedSnapshot === undefined
              ) {
                return null;
              }
            } catch (err) {
              if (isHydrationTimeoutError(err)) {
                hydrationTimedOut = true;
                return null;
              }
              transientReadError = true;
              return null;
            }
          } else if (typeof this.repo.findOne === 'function') {
            try {
              const metaFbBytes =
                typeof metaDoc.fallbackPayloadBytes === 'number' &&
                Number.isFinite(metaDoc.fallbackPayloadBytes) &&
                metaDoc.fallbackPayloadBytes > 0
                  ? Math.ceil(metaDoc.fallbackPayloadBytes)
                  : null;
              if (metaFbBytes !== null && metaFbBytes > remAfterLive) {
                return null;
              }
              const findSnapFilter: Record<string, unknown> = {
                ...idFilter,
                $or: [
                  { fallbackPayloadBytes: { $lte: remAfterLive } },
                  { fallbackPayloadBytes: null },
                ],
              };
              const sr = await this.repo.findOne(
                findSnapFilter as Partial<GlobalEventDoc> & Record<string, unknown>,
                {
                  projection: {
                    _id: 1,
                    eventId: 1,
                    revisionSeq: 1,
                    fallbackPayloadBytes: 1,
                    lastCommittedSnapshot: 1,
                  },
                  lean: true,
                  maxTimeMS: remTimeMs(),
                },
              );
              if (!sr) {
                const scalarCheck = await this.repo.findOne(
                  idFilter as Partial<GlobalEventDoc> & Record<string, unknown>,
                  {
                    projection: { _id: 1, fallbackPayloadBytes: 1 },
                    lean: true,
                    maxTimeMS: remTimeMs(),
                  },
                );
                const scalarFbBytes =
                  scalarCheck &&
                  typeof scalarCheck.fallbackPayloadBytes === 'number' &&
                  Number.isFinite(scalarCheck.fallbackPayloadBytes) &&
                  scalarCheck.fallbackPayloadBytes > 0
                    ? Math.ceil(scalarCheck.fallbackPayloadBytes)
                    : null;
                if (scalarFbBytes !== null && scalarFbBytes > remAfterLive) {
                  return null;
                }
              }
              const srSnapBytes =
                sr?.lastCommittedSnapshot && typeof sr.lastCommittedSnapshot === 'object'
                  ? this.measureBsonBytes(sr.lastCommittedSnapshot as Record<string, unknown>)
                  : 0;
              if (srSnapBytes > 0) {
                prechargedSnapBytes = srSnapBytes;
                fetchedBytes += srSnapBytes;
                if (fetchedBytes >= maxHydratedBytes) {
                  budgetExhausted = true;
                }
              }
              const freshLiveSeq = this.readValidLiveRevisionSeq(freshLive);
              const srSeq = sr ? this.readValidLiveRevisionSeq(sr) : 0;
              if (
                sr &&
                sr.lastCommittedSnapshot &&
                (srSeq < 1 || freshLiveSeq < 1 || srSeq === freshLiveSeq)
              ) {
                snapDoc = { ...freshLive, lastCommittedSnapshot: sr.lastCommittedSnapshot };
              }
            } catch (err) {
              if (isHydrationTimeoutError(err)) {
                hydrationTimedOut = true;
                return null;
              }
              transientReadError = true;
              return null;
            }
          }
          if (snapDoc) {
            const fbDoc = await this.resolveVisibleFallbackDoc(
              snapDoc,
              freshLedger,
              deadlineMs,
            ).catch((err) => {
              if (isHydrationTimeoutError(err)) {
                hydrationTimedOut = true;
              } else {
                transientReadError = true;
              }
              return null;
            });
            if (fbDoc) {
              if (!matchesRecentQueryFilter(fbDoc)) {
                return null;
              }
              const fbEv = this.toGlobalEvent(fbDoc, nowMs);
              let fbBytes = prechargedSnapBytes;
              try {
                fbBytes = Buffer.byteLength(JSON.stringify(fbEv), 'utf8');
              } catch {
                fbBytes = prechargedSnapBytes;
              }
              const snapCost = Math.max(prechargedSnapBytes, fbBytes);
              const extraSnapBytes = Math.max(0, snapCost - prechargedSnapBytes);
              if (extraSnapBytes > 0) {
                fetchedBytes += extraSnapBytes;
              }
              if (fetchedBytes >= maxHydratedBytes) {
                budgetExhausted = true;
              }
              if (snapCost <= remAfterLive && fbBytes <= maxHydratedBytes) {
                return { fd: fbDoc, ev: fbEv, evBytes: fbBytes };
              }
              return null;
            }
          }
        }
        const hadPriorCommitted =
          wasExpectedSnapshot ||
          Boolean(
            freshLedger &&
              ((this.readNonNegativeIntCounter(freshLedger.liveCommittedSeq) ?? 0) >= 1 ||
                (this.readNonNegativeIntCounter(freshLedger.foldPublishedSeq) ?? 0) >= 1),
          );
        if (hadPriorCommitted) {
          transientReadError = true;
        }
        return null;
      };

      const loadFallbackForAbandoned = async (
        doc: GlobalEventDoc,
        remainingForFb: number,
        preloadedLedger?: GlobalEventClosureDoc | null,
        deadlineMs?: number,
        isTruncated = doc.eventIdTruncated === true,
        rawLookupKey: unknown = doc._id,
      ): Promise<MaterializedDoc | null> => {
        if (remainingForFb <= 0) {
          budgetExhausted = true;
          return null;
        }
        if (hydrationTimedOut || (deadlineMs !== undefined && Date.now() >= deadlineMs)) {
          hydrationTimedOut = true;
          return null;
        }
        const remTimeMs = (): number | undefined =>
          deadlineMs !== undefined ? Math.max(1, deadlineMs - Date.now()) : undefined;
        const knownFbBytes =
          typeof doc.fallbackPayloadBytes === 'number' &&
          Number.isFinite(doc.fallbackPayloadBytes) &&
          doc.fallbackPayloadBytes > 0
            ? Math.ceil(doc.fallbackPayloadBytes)
            : null;
        if (knownFbBytes !== null && knownFbBytes > remainingForFb) {
          return null;
        }
        let ledger: GlobalEventClosureDoc | null = preloadedLedger ?? null;
        if (
          preloadedLedger === undefined &&
          this.closureRepo &&
          this.closureRepo !== (this.repo as unknown) &&
          typeof this.closureRepo.findOne === 'function'
        ) {
          if (hydrationTimedOut || (deadlineMs !== undefined && Date.now() >= deadlineMs)) {
            hydrationTimedOut = true;
            return null;
          }
          try {
            const rem = remTimeMs();
            ledger = await this.closureRepo.findOne(
              { eventId: doc.eventId } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
              { lean: true, ...(rem !== undefined ? { maxTimeMS: rem } : {}) },
            );
            if (
              ledger !== null &&
              (!ledger || typeof ledger !== 'object' || ledger.eventId !== doc.eventId)
            ) {
              return null;
            }
          } catch (err) {
            if (isHydrationTimeoutError(err)) {
              hydrationTimedOut = true;
            } else {
              transientReadError = true;
            }
            return null;
          }
        }
        let docWithSnap = doc;
        if (doc.lastCommittedSnapshot === null) {
          return recoverClearedFallbackLiveDoc(
            doc,
            remainingForFb,
            deadlineMs,
            false,
            isTruncated,
            rawLookupKey,
          );
        }
        if (doc.lastCommittedSnapshot === undefined) {
          if (hydrationTimedOut || (deadlineMs !== undefined && Date.now() >= deadlineMs)) {
            hydrationTimedOut = true;
            return null;
          }
          if (useAggregateProjection && this.repo.aggregate) {
            try {
              const rem = remTimeMs();
              const snapRows = await this.repo.aggregate<GlobalEventDoc>(
                [
                  { $match: { eventId: doc.eventId } },
                  { $limit: 1 },
                  {
                    $project: {
                      _id: 1,
                      eventId: 1,
                      revisionSeq: 1,
                      fallbackPayloadBytes: VERSIONED_FALLBACK_PAYLOAD_BYTES_EXPR,
                      hasLastCommittedSnapshot: HAS_PLAIN_LAST_COMMITTED_SNAPSHOT_EXPR,
                      lastCommittedSnapshot: {
                        $cond: [
                          {
                            $and: [
                              HAS_PLAIN_LAST_COMMITTED_SNAPSHOT_EXPR,
                              { $lte: [VERSIONED_FALLBACK_PAYLOAD_BYTES_EXPR, remainingForFb] },
                            ],
                          },
                          '$lastCommittedSnapshot',
                          '$$REMOVE',
                        ],
                      },
                    },
                  },
                ],
                rem !== undefined ? { maxTimeMS: rem } : undefined,
              );
              const snapRow = snapRows[0];
              const origSeq = this.readValidLiveRevisionSeq(doc);
              const snapRowSeq = snapRow ? this.readValidLiveRevisionSeq(snapRow) : 0;
              const parsedAggSnap = snapRow
                ? this.parseLastCommittedLiveSnapshot(snapRow.lastCommittedSnapshot, doc.eventId)
                : null;
              const parsedAggSnapSeq = parsedAggSnap
                ? this.readValidLiveRevisionSeq(parsedAggSnap)
                : 0;
              const aggRevisionChanged = Boolean(
                snapRow &&
                  ((snapRowSeq >= 1 && origSeq >= 1 && snapRowSeq !== origSeq) ||
                    (parsedAggSnapSeq >= 1 && origSeq >= 1 && parsedAggSnapSeq >= origSeq)),
              );
              if (aggRevisionChanged) {
                const snapBsonBytes =
                  snapRow?.lastCommittedSnapshot &&
                  typeof snapRow.lastCommittedSnapshot === 'object'
                    ? this.measureBsonBytes(
                        snapRow.lastCommittedSnapshot as Record<string, unknown>,
                      )
                    : 0;
                if (snapBsonBytes > 0) {
                  fetchedBytes += snapBsonBytes;
                  if (fetchedBytes >= maxHydratedBytes) {
                    budgetExhausted = true;
                  }
                }
                const remRetry = Math.min(
                  Math.max(0, remainingForFb - snapBsonBytes),
                  Math.max(0, maxHydratedBytes - fetchedBytes),
                );
                if (!budgetExhausted && !hydrationTimedOut && remRetry > 0) {
                  return recoverClearedFallbackLiveDoc(
                    doc,
                    remRetry,
                    deadlineMs,
                    true,
                    isTruncated,
                    rawLookupKey,
                  );
                }
                if (!hydrationTimedOut) {
                  transientReadError = true;
                }
                return null;
              }
              if (!snapRow || snapRow.lastCommittedSnapshot === undefined) {
                if (snapRow && snapRow.hasLastCommittedSnapshot === true) {
                  return null;
                }
                return recoverClearedFallbackLiveDoc(
                  doc,
                  remainingForFb,
                  deadlineMs,
                  Boolean(snapRow),
                  isTruncated,
                  rawLookupKey,
                );
              }
              docWithSnap = {
                ...doc,
                lastCommittedSnapshot: snapRow.lastCommittedSnapshot,
                fallbackPayloadBytes: snapRow.fallbackPayloadBytes,
              };
            } catch (err) {
              if (isHydrationTimeoutError(err)) {
                hydrationTimedOut = true;
              } else {
                transientReadError = true;
              }
              return null;
            }
          } else if (typeof this.repo.findOne === 'function') {
            try {
              if (knownFbBytes === null) {
                const rem = remTimeMs();
                const scalarMeta = await this.repo.findOne(
                  { eventId: doc.eventId } as Partial<GlobalEventDoc> & Record<string, unknown>,
                  {
                    projection: {
                      _id: 1,
                      eventId: 1,
                      revisionSeq: 1,
                      fallbackPayloadBytes: 1,
                      payloadBytesVersion: 1,
                    },
                    lean: true,
                    ...(rem !== undefined ? { maxTimeMS: rem } : {}),
                  },
                );
                const scalarFbBytes =
                  scalarMeta &&
                  typeof scalarMeta.fallbackPayloadBytes === 'number' &&
                  Number.isFinite(scalarMeta.fallbackPayloadBytes) &&
                  scalarMeta.fallbackPayloadBytes > 0
                    ? Math.ceil(scalarMeta.fallbackPayloadBytes)
                    : null;
                if (scalarFbBytes !== null && scalarFbBytes > remainingForFb) {
                  return null;
                }
              }
              const rem = remTimeMs();
              const snapRow = await this.repo.findOne(
                { eventId: doc.eventId } as Partial<GlobalEventDoc> & Record<string, unknown>,
                {
                  projection: { _id: 1, eventId: 1, revisionSeq: 1, lastCommittedSnapshot: 1 },
                  lean: true,
                  ...(rem !== undefined ? { maxTimeMS: rem } : {}),
                },
              );
              const origSeq = this.readValidLiveRevisionSeq(doc);
              const snapRowSeq = snapRow ? this.readValidLiveRevisionSeq(snapRow) : 0;
              const parsedFindSnap = snapRow
                ? this.parseLastCommittedLiveSnapshot(snapRow.lastCommittedSnapshot, doc.eventId)
                : null;
              const parsedFindSnapSeq = parsedFindSnap
                ? this.readValidLiveRevisionSeq(parsedFindSnap)
                : 0;
              const findRevisionChanged = Boolean(
                snapRow &&
                  ((snapRowSeq >= 1 && origSeq >= 1 && snapRowSeq !== origSeq) ||
                    (parsedFindSnapSeq >= 1 && origSeq >= 1 && parsedFindSnapSeq >= origSeq)),
              );
              if (findRevisionChanged) {
                const snapBsonBytes =
                  snapRow?.lastCommittedSnapshot &&
                  typeof snapRow.lastCommittedSnapshot === 'object'
                    ? this.measureBsonBytes(
                        snapRow.lastCommittedSnapshot as Record<string, unknown>,
                      )
                    : 0;
                if (snapBsonBytes > 0) {
                  fetchedBytes += snapBsonBytes;
                  if (fetchedBytes >= maxHydratedBytes) {
                    budgetExhausted = true;
                  }
                }
                const remRetry = Math.min(
                  Math.max(0, remainingForFb - snapBsonBytes),
                  Math.max(0, maxHydratedBytes - fetchedBytes),
                );
                if (!budgetExhausted && !hydrationTimedOut && remRetry > 0) {
                  return recoverClearedFallbackLiveDoc(
                    doc,
                    remRetry,
                    deadlineMs,
                    true,
                    isTruncated,
                    rawLookupKey,
                  );
                }
                if (!hydrationTimedOut) {
                  transientReadError = true;
                }
                return null;
              }
              if (!snapRow || !parsedFindSnap) {
                return recoverClearedFallbackLiveDoc(
                  doc,
                  remainingForFb,
                  deadlineMs,
                  Boolean(snapRow),
                  isTruncated,
                  rawLookupKey,
                );
              }
              docWithSnap = { ...doc, lastCommittedSnapshot: snapRow.lastCommittedSnapshot };
            } catch (err) {
              if (isHydrationTimeoutError(err)) {
                hydrationTimedOut = true;
              } else {
                transientReadError = true;
              }
              return null;
            }
          }
        }
        const rawSnap = docWithSnap.lastCommittedSnapshot;
        const snapBsonBytes =
          rawSnap && typeof rawSnap === 'object'
            ? this.measureBsonBytes(rawSnap as Record<string, unknown>)
            : 0;
        if (hydrationTimedOut || (deadlineMs !== undefined && Date.now() >= deadlineMs)) {
          hydrationTimedOut = true;
          if (snapBsonBytes > 0) {
            fetchedBytes += snapBsonBytes;
            if (fetchedBytes >= maxHydratedBytes) budgetExhausted = true;
          }
          return null;
        }
        let fallbackDoc: GlobalEventDoc | null = null;
        try {
          fallbackDoc = await this.resolveVisibleFallbackDoc(docWithSnap, ledger, deadlineMs);
        } catch (err) {
          if (isHydrationTimeoutError(err)) {
            hydrationTimedOut = true;
          } else {
            transientReadError = true;
          }
          fallbackDoc = null;
        }
        if (!fallbackDoc || !matchesRecentQueryFilter(fallbackDoc)) {
          if (snapBsonBytes > 0) {
            fetchedBytes += snapBsonBytes;
            if (fetchedBytes >= maxHydratedBytes) {
              budgetExhausted = true;
            }
          }
          return null;
        }
        const fbEv = this.toGlobalEvent(fallbackDoc, nowMs);
        let fbBytes = snapBsonBytes;
        try {
          fbBytes = Buffer.byteLength(JSON.stringify(fbEv), 'utf8');
        } catch {
          fbBytes = snapBsonBytes;
        }
        const snapCost = Math.max(snapBsonBytes, fbBytes);
        fetchedBytes += snapCost;
        if (fetchedBytes >= maxHydratedBytes) {
          budgetExhausted = true;
        }
        if (snapCost > remainingForFb || fbBytes > maxHydratedBytes) {
          return null;
        }
        return { fd: fallbackDoc, ev: fbEv, evBytes: fbBytes };
      };

      const hydrateFallbackEntry = async (
        entry: HydrationEntry,
        remainingBudget: number,
      ): Promise<MaterializedDoc | null> => {
        if (remainingBudget <= 0) {
          budgetExhausted = true;
          return null;
        }
        if (hydrationTimedOut || Date.now() >= hydrationDeadlineMs) {
          hydrationTimedOut = true;
          return null;
        }
        if (entry.knownBytes > remainingBudget) {
          return null;
        }
        const idFilter = entry.isTruncated
          ? { _id: entry.lookupKey }
          : { eventId: entry.lookupKey };
        let metaDoc: GlobalEventDoc | null = null;
        try {
          metaDoc =
            useAggregateProjection && this.repo.aggregate
              ? ((
                  await this.repo.aggregate<GlobalEventDoc>(
                    [
                      { $match: idFilter },
                      { $limit: 1 },
                      {
                        $project: {
                          _id: 1,
                          eventId: 1,
                          revisionSeq: 1,
                          livePayloadBytes: VERSIONED_LIVE_PAYLOAD_BYTES_EXPR,
                          fallbackPayloadBytes: VERSIONED_FALLBACK_PAYLOAD_BYTES_EXPR,
                          payloadBytesVersion: 1,
                        },
                      },
                    ],
                    { maxTimeMS: remainingHydrationMs() },
                  )
                )[0] ?? null)
              : typeof this.repo.findOne === 'function'
                ? await this.repo.findOne(
                    idFilter as Partial<GlobalEventDoc> & Record<string, unknown>,
                    {
                      projection: {
                        _id: 1,
                        eventId: 1,
                        revisionSeq: 1,
                        livePayloadBytes: 1,
                        payloadBytes: 1,
                        fallbackPayloadBytes: 1,
                        payloadBytesVersion: 1,
                      },
                      lean: true,
                      maxTimeMS: remainingHydrationMs(),
                    },
                  )
                : null;
        } catch (err) {
          if (isHydrationTimeoutError(err)) {
            hydrationTimedOut = true;
          } else if (!(entry.isTruncated && this.isMongooseCastError(err))) {
            transientReadError = true;
          }
          return null;
        }
        if (!metaDoc) return null;
        const hiddenKeys = await this.findNonVisibleRevisionKeys([metaDoc], visibilityCheckOpts);
        if (hydrationTimedOut) {
          return null;
        }
        if (!hiddenKeys.has(this.revisionVisibilityKey(metaDoc))) {
          const liveSize =
            typeof metaDoc.livePayloadBytes === 'number' &&
            Number.isFinite(metaDoc.livePayloadBytes) &&
            metaDoc.livePayloadBytes > 0
              ? Math.ceil(metaDoc.livePayloadBytes)
              : typeof metaDoc.payloadBytes === 'number' &&
                  Number.isFinite(metaDoc.payloadBytes) &&
                  metaDoc.payloadBytes > 0
                ? Math.ceil(metaDoc.payloadBytes)
                : null;
          if (liveSize !== null && liveSize > remainingBudget) {
            return null;
          }
          const { docs: liveDocs, readFailed } = await executeSizeFencedQuery(
            [entry],
            remainingBudget,
          );
          if (hydrationTimedOut || readFailed) return null;
          const liveDoc = liveDocs[0];
          if (!liveDoc) return null;
          const charged = chargeLiveMaterialized(liveDoc);
          const hiddenLive = await this.findNonVisibleRevisionKeys([liveDoc], {
            ...visibilityCheckOpts,
            hasFullDocs: true,
          });
          if (hydrationTimedOut) return null;
          if (hiddenLive.has(this.revisionVisibilityKey(liveDoc))) {
            const remAfterLive = maxHydratedBytes - fetchedBytes;
            if (budgetExhausted || remAfterLive <= 0) {
              budgetExhausted = true;
              return null;
            }
            return loadFallbackForAbandoned(
              liveDoc,
              remAfterLive,
              undefined,
              hydrationDeadlineMs,
              entry.isTruncated,
              entry.lookupKey,
            );
          }
          return charged && matchesRecentQueryFilter(liveDoc) ? charged : null;
        }
        return loadFallbackForAbandoned(
          metaDoc,
          remainingBudget,
          undefined,
          hydrationDeadlineMs,
          entry.isTruncated,
          entry.lookupKey,
        );
      };

      const hydrateFallbackBatch = async (
        entries: HydrationEntry[],
        applyMaterialized: (entry: HydrationEntry, materialized: MaterializedDoc | null) => void,
      ): Promise<void> => {
        let fbCursor = 0;
        while (fbCursor < entries.length && !budgetExhausted && !hydrationTimedOut) {
          if (Date.now() >= hydrationDeadlineMs) {
            hydrationTimedOut = true;
            break;
          }
          const remainingBudget = maxHydratedBytes - fetchedBytes;
          if (remainingBudget <= 0) {
            budgetExhausted = true;
            break;
          }
          const chunkCap = Math.min(remainingBudget, maxChunkPlannedBytes);
          const chunk: HydrationEntry[] = [];
          let chunkMaxBytes = 0;
          let chunkIsTruncated = false;
          let chunkCanBatch = false;
          while (fbCursor < entries.length) {
            const entry = entries[fbCursor]!;
            const canBatch =
              entry.knownBytes > 0 && (useAggregateProjection || entry.hasStoredBytes);
            if (!canBatch) {
              if (chunk.length > 0) break;
              if (entry.knownBytes > remainingBudget) {
                applyMaterialized(entry, null);
                fbCursor += 1;
                continue;
              }
              chunk.push(entry);
              chunkIsTruncated = entry.isTruncated;
              chunkCanBatch = false;
              fbCursor += 1;
              break;
            }
            if (chunk.length === 0) {
              if (entry.knownBytes > remainingBudget) {
                applyMaterialized(entry, null);
                fbCursor += 1;
                continue;
              }
              chunk.push(entry);
              chunkMaxBytes = entry.knownBytes;
              chunkIsTruncated = entry.isTruncated;
              chunkCanBatch = true;
              fbCursor += 1;
              if (entry.knownBytes > chunkCap) break;
              continue;
            }
            if (!chunkCanBatch || entry.isTruncated !== chunkIsTruncated) break;
            if (chunk.length >= 64) break;
            const nextCount = chunk.length + 1;
            const nextMax = Math.max(chunkMaxBytes, entry.knownBytes);
            if (nextCount * nextMax > chunkCap) break;
            chunk.push(entry);
            chunkMaxBytes = nextMax;
            fbCursor += 1;
          }
          if (chunk.length === 0) break;
          if (chunk.length === 1) {
            const only = chunk[0]!;
            applyMaterialized(only, await hydrateFallbackEntry(only, remainingBudget));
            continue;
          }
          const lookupKeys = chunk.map((e) => e.lookupKey);
          const idFilter = chunkIsTruncated
            ? { _id: { $in: lookupKeys } }
            : { eventId: { $in: lookupKeys } };
          let metaDocs: GlobalEventDoc[] = [];
          if (!useAggregateProjection && chunkIsTruncated) {
            const fetchedMeta = await this.fetchDocsByRawIds(
              lookupKeys,
              {
                _id: 1,
                eventId: 1,
                revisionSeq: 1,
                livePayloadBytes: 1,
                payloadBytes: 1,
                fallbackPayloadBytes: 1,
                payloadBytesVersion: 1,
              },
              {
                getRemainingMs: () =>
                  Date.now() >= hydrationDeadlineMs ? null : remainingHydrationMs(),
                isTimeoutErr: isHydrationTimeoutError,
                onTimeout: () => {
                  hydrationTimedOut = true;
                },
                onReadError: () => {
                  transientReadError = true;
                },
                logLabel: 'getRecentEvents fallback metadata for truncated eventIds',
              },
            );
            if (hydrationTimedOut || fetchedMeta.readFailed) {
              for (const entry of chunk) {
                applyMaterialized(entry, null);
              }
              if (fetchedMeta.readFailed) {
                hydrationAbortedOnReadError = true;
              }
              break;
            }
            metaDocs = fetchedMeta.docs;
          } else {
            try {
              metaDocs =
                useAggregateProjection && this.repo.aggregate
                  ? await this.repo.aggregate<GlobalEventDoc>(
                      [
                        { $match: idFilter },
                        { $limit: chunk.length },
                        {
                          $project: {
                            _id: 1,
                            eventId: 1,
                            revisionSeq: 1,
                            livePayloadBytes: VERSIONED_LIVE_PAYLOAD_BYTES_EXPR,
                            fallbackPayloadBytes: VERSIONED_FALLBACK_PAYLOAD_BYTES_EXPR,
                            payloadBytesVersion: 1,
                          },
                        },
                      ],
                      { maxTimeMS: remainingHydrationMs() },
                    )
                  : await this.repo.find(
                      idFilter as unknown as Partial<GlobalEventDoc> & Record<string, unknown>,
                      {
                        projection: {
                          _id: 1,
                          eventId: 1,
                          revisionSeq: 1,
                          livePayloadBytes: 1,
                          payloadBytes: 1,
                          fallbackPayloadBytes: 1,
                          payloadBytesVersion: 1,
                        },
                        limit: chunk.length,
                        lean: true,
                        maxTimeMS: remainingHydrationMs(),
                      },
                    );
            } catch (err) {
              if (isHydrationTimeoutError(err)) {
                hydrationTimedOut = true;
                break;
              }
              transientReadError = true;
              hydrationAbortedOnReadError = true;
              for (const entry of chunk) {
                applyMaterialized(entry, null);
              }
              break;
            }
          }
          const metaByLookup = new Map<string, GlobalEventDoc>();
          for (const md of metaDocs) {
            if (!md) continue;
            const k = chunkIsTruncated ? this.safeDocIdKey(md._id) : md.eventId;
            if (k) metaByLookup.set(k, md);
          }
          const hiddenMetaKeys = await this.findNonVisibleRevisionKeys(
            metaDocs,
            visibilityCheckOpts,
          );
          if (hydrationTimedOut) {
            for (const entry of chunk) applyMaterialized(entry, null);
            break;
          }
          const stillNonVisible: Array<{ entry: HydrationEntry; meta: GlobalEventDoc }> = [];
          const nowVisible: Array<{ entry: HydrationEntry; meta: GlobalEventDoc }> = [];
          for (const entry of chunk) {
            const k = chunkIsTruncated
              ? this.safeDocIdKey(entry.lookupKey)
              : String(entry.lookupKey ?? '');
            const meta = k !== null ? metaByLookup.get(k) : undefined;
            if (!meta) {
              applyMaterialized(entry, null);
              continue;
            }
            if (hiddenMetaKeys.has(this.revisionVisibilityKey(meta))) {
              stillNonVisible.push({ entry, meta });
            } else {
              nowVisible.push({ entry, meta });
            }
          }
          if (stillNonVisible.length > 0 && !budgetExhausted && !hydrationTimedOut) {
            const fbIds = Array.from(new Set(stillNonVisible.map((x) => x.meta.eventId)));
            const ledgerById = new Map<string, GlobalEventClosureDoc | null>();
            const ledgerReadFailedIds = new Set<string>();
            const fetchSingleFallbackLedgers = async (targetIds: string[]): Promise<void> => {
              if (!this.closureRepo || typeof this.closureRepo.findOne !== 'function') {
                for (const eid of targetIds) ledgerReadFailedIds.add(eid);
                return;
              }
              for (const eid of targetIds) {
                if (hydrationTimedOut || Date.now() >= hydrationDeadlineMs) {
                  hydrationTimedOut = true;
                  ledgerReadFailedIds.add(eid);
                  continue;
                }
                try {
                  const l = await this.closureRepo.findOne(
                    { eventId: eid } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
                    { lean: true, maxTimeMS: remainingHydrationMs() },
                  );
                  if (l === null) {
                    ledgerById.set(eid, null);
                  } else if (l && typeof l === 'object' && l.eventId === eid) {
                    ledgerById.set(eid, l);
                  } else {
                    ledgerReadFailedIds.add(eid);
                  }
                } catch (err) {
                  if (isHydrationTimeoutError(err)) {
                    hydrationTimedOut = true;
                  } else {
                    transientReadError = true;
                  }
                  ledgerReadFailedIds.add(eid);
                }
              }
            };
            if (
              this.closureRepo &&
              this.closureRepo !== (this.repo as unknown) &&
              fbIds.length > 0
            ) {
              if (typeof this.closureRepo.find === 'function') {
                try {
                  const ledgers = await this.closureRepo.find(
                    { eventId: { $in: fbIds } } as unknown as Partial<GlobalEventClosureDoc> &
                      Record<string, unknown>,
                    { limit: fbIds.length, lean: true, maxTimeMS: remainingHydrationMs() },
                  );
                  const fbIdSet = new Set(fbIds);
                  if (this.isValidBatchLedgerResponse(ledgers, fbIdSet)) {
                    for (const l of ledgers) {
                      ledgerById.set(l.eventId, l);
                    }
                  } else {
                    await fetchSingleFallbackLedgers(fbIds);
                  }
                } catch (err) {
                  if (isHydrationTimeoutError(err)) {
                    hydrationTimedOut = true;
                    for (const eid of fbIds) ledgerReadFailedIds.add(eid);
                  } else if (typeof this.closureRepo.findOne === 'function') {
                    await fetchSingleFallbackLedgers(fbIds);
                  } else {
                    transientReadError = true;
                    for (const eid of fbIds) ledgerReadFailedIds.add(eid);
                  }
                }
              } else if (typeof this.closureRepo.findOne === 'function') {
                await fetchSingleFallbackLedgers(fbIds);
              } else {
                for (const eid of fbIds) ledgerReadFailedIds.add(eid);
              }
            }
            const verifiableNonVisible: Array<{ entry: HydrationEntry; meta: GlobalEventDoc }> = [];
            for (const item of stillNonVisible) {
              if (ledgerReadFailedIds.has(item.meta.eventId)) {
                applyMaterialized(item.entry, null);
              } else {
                verifiableNonVisible.push(item);
              }
            }
            const remForFbBatch = maxHydratedBytes - fetchedBytes;
            if (verifiableNonVisible.length === 0) {
              // All fallback ledger reads failed closed; skip snapshot reads.
            } else if (remForFbBatch <= 0) {
              budgetExhausted = true;
              for (const x of verifiableNonVisible) applyMaterialized(x.entry, null);
            } else if (!hydrationTimedOut) {
              const verifiableFbIds = Array.from(
                new Set(verifiableNonVisible.map((x) => x.meta.eventId)),
              );
              const fbCap = Math.min(remForFbBatch, maxChunkPlannedBytes);
              const perDocFbCap =
                verifiableNonVisible.length === 1
                  ? remForFbBatch
                  : Math.floor(fbCap / verifiableNonVisible.length);
              const snapFilter = chunkIsTruncated
                ? { _id: { $in: verifiableNonVisible.map((x) => x.entry.lookupKey) } }
                : { eventId: { $in: verifiableFbIds } };
              let snapRows: GlobalEventDoc[] = [];
              if (!useAggregateProjection && chunkIsTruncated) {
                const fetchedSnaps = await this.fetchDocsByRawIds(
                  verifiableNonVisible.map((x) => x.entry.lookupKey),
                  {
                    _id: 1,
                    eventId: 1,
                    revisionSeq: 1,
                    fallbackPayloadBytes: 1,
                    lastCommittedSnapshot: 1,
                  },
                  {
                    extraFindFilter: { fallbackPayloadBytes: { $lte: perDocFbCap } },
                    getRemainingMs: () =>
                      Date.now() >= hydrationDeadlineMs ? null : remainingHydrationMs(),
                    isTimeoutErr: isHydrationTimeoutError,
                    onTimeout: () => {
                      hydrationTimedOut = true;
                    },
                    onReadError: () => {
                      transientReadError = true;
                    },
                    logLabel: 'getRecentEvents fallback snapshots batch for truncated eventIds',
                  },
                );
                if (fetchedSnaps.readFailed) {
                  hydrationAbortedOnReadError = true;
                }
                snapRows = fetchedSnaps.docs;
              } else {
                try {
                  snapRows =
                    useAggregateProjection && this.repo.aggregate
                      ? await this.repo.aggregate<GlobalEventDoc>(
                          [
                            { $match: snapFilter },
                            { $limit: verifiableNonVisible.length },
                            {
                              $project: {
                                _id: 1,
                                eventId: 1,
                                revisionSeq: 1,
                                fallbackPayloadBytes: VERSIONED_FALLBACK_PAYLOAD_BYTES_EXPR,
                                hasLastCommittedSnapshot: HAS_PLAIN_LAST_COMMITTED_SNAPSHOT_EXPR,
                                lastCommittedSnapshot: {
                                  $cond: [
                                    {
                                      $and: [
                                        HAS_PLAIN_LAST_COMMITTED_SNAPSHOT_EXPR,
                                        {
                                          $lte: [
                                            VERSIONED_FALLBACK_PAYLOAD_BYTES_EXPR,
                                            perDocFbCap,
                                          ],
                                        },
                                      ],
                                    },
                                    '$lastCommittedSnapshot',
                                    '$$REMOVE',
                                  ],
                                },
                              },
                            },
                          ],
                          { maxTimeMS: remainingHydrationMs() },
                        )
                      : await this.repo.find(
                          {
                            ...snapFilter,
                            fallbackPayloadBytes: { $lte: perDocFbCap },
                          } as unknown as Partial<GlobalEventDoc> & Record<string, unknown>,
                          {
                            projection: {
                              _id: 1,
                              eventId: 1,
                              revisionSeq: 1,
                              fallbackPayloadBytes: 1,
                              lastCommittedSnapshot: 1,
                            },
                            limit: verifiableNonVisible.length,
                            lean: true,
                            maxTimeMS: remainingHydrationMs(),
                          },
                        );
                } catch (err) {
                  if (isHydrationTimeoutError(err)) {
                    hydrationTimedOut = true;
                  } else {
                    transientReadError = true;
                  }
                  snapRows = [];
                }
              }
              const snapRowByLookup = new Map<string, GlobalEventDoc>();
              const prechargedByLookup = new Map<string, { snapBsonBytes: number }>();
              for (const sr of snapRows) {
                if (!sr) continue;
                const k = chunkIsTruncated ? this.safeDocIdKey(sr._id) : sr.eventId;
                if (!k) continue;
                snapRowByLookup.set(k, sr);
                const snapBsonBytes =
                  sr.lastCommittedSnapshot && typeof sr.lastCommittedSnapshot === 'object'
                    ? this.measureBsonBytes(sr.lastCommittedSnapshot as Record<string, unknown>)
                    : 0;
                if (snapBsonBytes > 0) {
                  fetchedBytes += snapBsonBytes;
                  if (fetchedBytes >= maxHydratedBytes) {
                    budgetExhausted = true;
                  }
                }
                prechargedByLookup.set(k, { snapBsonBytes });
              }
              for (const { entry, meta } of verifiableNonVisible) {
                const k = chunkIsTruncated
                  ? this.safeDocIdKey(entry.lookupKey)
                  : String(entry.lookupKey ?? '');
                const sr = k !== null ? snapRowByLookup.get(k) : undefined;
                const metaSeq = this.readValidLiveRevisionSeq(meta);
                const srSeq = sr ? this.readValidLiveRevisionSeq(sr) : 0;
                const parsedSrSnap = sr
                  ? this.parseLastCommittedLiveSnapshot(sr.lastCommittedSnapshot, meta.eventId)
                  : null;
                const parsedSrSnapSeq = parsedSrSnap
                  ? this.readValidLiveRevisionSeq(parsedSrSnap)
                  : 0;
                const revisionChanged = Boolean(
                  sr &&
                    ((srSeq >= 1 && metaSeq >= 1 && srSeq !== metaSeq) ||
                      (parsedSrSnapSeq >= 1 && metaSeq >= 1 && parsedSrSnapSeq >= metaSeq)),
                );
                if (revisionChanged) {
                  const remRetry = maxHydratedBytes - fetchedBytes;
                  if (!budgetExhausted && !hydrationTimedOut && k !== null && remRetry > 0) {
                    applyMaterialized(
                      entry,
                      await recoverClearedFallbackLiveDoc(
                        meta,
                        remRetry,
                        hydrationDeadlineMs,
                        true,
                        chunkIsTruncated,
                        entry.lookupKey,
                      ),
                    );
                  } else {
                    if (!hydrationTimedOut) {
                      transientReadError = true;
                    }
                    applyMaterialized(entry, null);
                  }
                  continue;
                }
                if (!sr || k === null || !parsedSrSnap) {
                  const remRetry = maxHydratedBytes - fetchedBytes;
                  const isBudgetSkippedAgg = Boolean(
                    sr &&
                      sr.hasLastCommittedSnapshot === true &&
                      sr.lastCommittedSnapshot === undefined,
                  );
                  const isBudgetSkippedFind = Boolean(
                    !useAggregateProjection &&
                      !sr &&
                      typeof meta.fallbackPayloadBytes === 'number' &&
                      Number.isFinite(meta.fallbackPayloadBytes) &&
                      meta.fallbackPayloadBytes > perDocFbCap,
                  );
                  if (isBudgetSkippedAgg || isBudgetSkippedFind) {
                    if (
                      !budgetExhausted &&
                      !hydrationTimedOut &&
                      verifiableNonVisible.length > 1 &&
                      remRetry > perDocFbCap
                    ) {
                      applyMaterialized(
                        entry,
                        await loadFallbackForAbandoned(
                          meta,
                          remRetry,
                          ledgerById.get(meta.eventId) ?? null,
                          hydrationDeadlineMs,
                          chunkIsTruncated,
                          entry.lookupKey,
                        ),
                      );
                    } else {
                      applyMaterialized(entry, null);
                    }
                  } else if (!budgetExhausted && !hydrationTimedOut && k !== null) {
                    applyMaterialized(
                      entry,
                      await recoverClearedFallbackLiveDoc(
                        meta,
                        remRetry,
                        hydrationDeadlineMs,
                        true,
                        chunkIsTruncated,
                        entry.lookupKey,
                      ),
                    );
                  } else {
                    applyMaterialized(entry, null);
                  }
                  continue;
                }
                const precharged = prechargedByLookup.get(k)?.snapBsonBytes ?? 0;
                const docWithSnap: GlobalEventDoc = {
                  ...meta,
                  lastCommittedSnapshot: sr.lastCommittedSnapshot,
                  fallbackPayloadBytes: sr.fallbackPayloadBytes ?? meta.fallbackPayloadBytes,
                };
                let fbDoc: GlobalEventDoc | null = null;
                try {
                  fbDoc = await this.resolveVisibleFallbackDoc(
                    docWithSnap,
                    ledgerById.get(meta.eventId) ?? null,
                    hydrationDeadlineMs,
                  );
                } catch (err) {
                  if (isHydrationTimeoutError(err)) {
                    hydrationTimedOut = true;
                  } else {
                    transientReadError = true;
                  }
                  fbDoc = null;
                }
                if (!fbDoc || !matchesRecentQueryFilter(fbDoc)) {
                  applyMaterialized(entry, null);
                  continue;
                }
                const fbEv = this.toGlobalEvent(fbDoc, nowMs);
                let fbBytes = precharged;
                try {
                  fbBytes = Buffer.byteLength(JSON.stringify(fbEv), 'utf8');
                } catch {
                  fbBytes = precharged;
                }
                if (fbBytes > precharged) {
                  fetchedBytes += fbBytes - precharged;
                  if (fetchedBytes >= maxHydratedBytes) {
                    budgetExhausted = true;
                  }
                }
                if (fbBytes > maxHydratedBytes) {
                  applyMaterialized(entry, null);
                  continue;
                }
                applyMaterialized(entry, { fd: fbDoc, ev: fbEv, evBytes: fbBytes });
              }
            } else {
              for (const x of verifiableNonVisible) applyMaterialized(x.entry, null);
            }
          }
          if (nowVisible.length > 0 && !budgetExhausted && !hydrationTimedOut) {
            for (const { entry, meta } of nowVisible) {
              if (budgetExhausted || hydrationTimedOut) {
                applyMaterialized(entry, null);
                continue;
              }
              const remLive = maxHydratedBytes - fetchedBytes;
              if (remLive <= 0) {
                budgetExhausted = true;
                applyMaterialized(entry, null);
                continue;
              }
              const liveSize =
                typeof meta.livePayloadBytes === 'number' &&
                Number.isFinite(meta.livePayloadBytes) &&
                meta.livePayloadBytes > 0
                  ? Math.ceil(meta.livePayloadBytes)
                  : typeof meta.payloadBytes === 'number' &&
                      Number.isFinite(meta.payloadBytes) &&
                      meta.payloadBytes > 0
                    ? Math.ceil(meta.payloadBytes)
                    : null;
              if (liveSize !== null && liveSize > remLive) {
                applyMaterialized(entry, null);
                continue;
              }
              const { docs: liveDocs, readFailed: liveReadFailed } = await executeSizeFencedQuery(
                [entry],
                remLive,
              );
              if (hydrationTimedOut || liveReadFailed) {
                applyMaterialized(entry, null);
                if (liveReadFailed) {
                  hydrationAbortedOnReadError = true;
                  break;
                }
                continue;
              }
              const liveDoc = liveDocs[0];
              if (!liveDoc) {
                applyMaterialized(entry, null);
                continue;
              }
              const charged = chargeLiveMaterialized(liveDoc);
              const hiddenLive = await this.findNonVisibleRevisionKeys([liveDoc], {
                ...visibilityCheckOpts,
                hasFullDocs: true,
              });
              if (hydrationTimedOut) {
                applyMaterialized(entry, null);
                continue;
              }
              if (hiddenLive.has(this.revisionVisibilityKey(liveDoc))) {
                const remAfterLive = maxHydratedBytes - fetchedBytes;
                if (budgetExhausted || remAfterLive <= 0) {
                  budgetExhausted = true;
                  applyMaterialized(entry, null);
                  continue;
                }
                applyMaterialized(
                  entry,
                  await loadFallbackForAbandoned(
                    liveDoc,
                    remAfterLive,
                    undefined,
                    hydrationDeadlineMs,
                    entry.isTruncated,
                    entry.lookupKey,
                  ),
                );
                continue;
              }
              applyMaterialized(
                entry,
                charged && matchesRecentQueryFilter(liveDoc) ? charged : null,
              );
            }
          }
        }
      };

      const hydrateCandidates = async (toHydrate: GlobalEvent[]): Promise<boolean> => {
        let passDrifted = false;
        const pendingEntries: HydrationEntry[] = [];
        const fallbackEntries: HydrationEntry[] = [];
        for (const item of toHydrate) {
          const candKey =
            candKeyByEventObj.get(item) ?? hydratedEventIdToCandKey.get(item.id) ?? item.id;
          if (hydratedByCandKey.has(candKey) || droppedCandKeys.has(candKey)) {
            continue;
          }
          const candDoc = candidateDocById.get(candKey);
          if (!candDoc) continue;
          const isTruncated = candDoc.eventIdTruncated === true;
          if (isTruncated && this.safeDocIdKey(candDoc._id) === null) {
            droppedCandKeys.add(candKey);
            passDrifted = true;
            continue;
          }
          const rawSize = projectedBytesById.get(candKey);
          const knownBytes =
            typeof rawSize === 'number' && Number.isFinite(rawSize) && rawSize > 0
              ? Math.ceil(rawSize)
              : 0;
          if (knownBytes > maxHydratedBytes) {
            droppedCandKeys.add(candKey);
            passDrifted = true;
            continue;
          }
          const entry: HydrationEntry = {
            candKey,
            doc: candDoc,
            isTruncated,
            lookupKey: isTruncated ? candDoc._id : candDoc.eventId,
            knownBytes,
            hasStoredBytes: hasStoredPayloadBytesById.get(candKey) === true,
            isFallbackCandidate: candDoc.isFallbackCandidate === true,
          };
          if (entry.isFallbackCandidate) {
            fallbackEntries.push(entry);
          } else {
            pendingEntries.push(entry);
          }
        }

        if (fallbackEntries.length > 0) {
          await hydrateFallbackBatch(fallbackEntries, (fbEntry, materialized) => {
            if (!materialized) {
              droppedCandKeys.add(fbEntry.candKey);
              passDrifted = true;
              return;
            }
            const { fd, ev, evBytes } = materialized;
            if (!matchesRecentQueryFilter(fd) || evBytes > maxHydratedBytes) {
              droppedCandKeys.add(fbEntry.candKey);
              passDrifted = true;
              return;
            }
            const snap = projectedById.get(fbEntry.candKey);
            if (snap && hasSelectionFieldDrift(snap, ev, fbEntry.doc, fd)) {
              passDrifted = true;
            }
            hydratedByCandKey.set(fbEntry.candKey, ev);
            hydratedBytesByCandKey.set(fbEntry.candKey, evBytes);
            hydratedEventIdToCandKey.set(ev.id, fbEntry.candKey);
            candKeyByEventObj.set(ev, fbEntry.candKey);
          });
        }

        const storedEntries: HydrationEntry[] = [];
        const boundedUnversionedEntries: HydrationEntry[] = [];
        const riskyLegacyEntries: HydrationEntry[] = [];
        const halfBudget = Math.floor(maxHydratedBytes / 2);
        for (const entry of pendingEntries) {
          if (entry.hasStoredBytes) {
            storedEntries.push(entry);
          } else if (entry.knownBytes > 0 && entry.knownBytes <= halfBudget) {
            boundedUnversionedEntries.push(entry);
          } else {
            riskyLegacyEntries.push(entry);
          }
        }
        pendingEntries.splice(
          0,
          pendingEntries.length,
          ...storedEntries,
          ...boundedUnversionedEntries,
          ...riskyLegacyEntries,
        );

        let cursor = 0;
        while (
          cursor < pendingEntries.length &&
          !budgetExhausted &&
          !hydrationTimedOut &&
          !hydrationAbortedOnReadError
        ) {
          if (Date.now() >= hydrationDeadlineMs) {
            hydrationTimedOut = true;
            break;
          }
          const remainingBudget = maxHydratedBytes - fetchedBytes;
          if (remainingBudget <= 0) {
            budgetExhausted = true;
            break;
          }
          const chunkCap = Math.min(remainingBudget, maxChunkPlannedBytes);
          const chunkEntries: HydrationEntry[] = [];
          let chunkMaxBytes = 0;
          let chunkIsTruncated = false;
          let chunkKnownMode = false;
          let chunkStoredMode = false;

          while (cursor < pendingEntries.length) {
            const entry = pendingEntries[cursor]!;
            const canBatch =
              entry.knownBytes > 0 && (useAggregateProjection || entry.hasStoredBytes);
            if (!canBatch) {
              if (chunkEntries.length > 0) break;
              if (entry.knownBytes > remainingBudget) {
                cursor += 1;
                continue;
              }
              chunkEntries.push(entry);
              chunkIsTruncated = entry.isTruncated;
              chunkKnownMode = false;
              chunkStoredMode = false;
              cursor += 1;
              break;
            }
            if (chunkEntries.length === 0) {
              if (entry.knownBytes > remainingBudget) {
                cursor += 1;
                continue;
              }
              chunkEntries.push(entry);
              chunkMaxBytes = entry.knownBytes;
              chunkIsTruncated = entry.isTruncated;
              chunkKnownMode = true;
              chunkStoredMode = entry.hasStoredBytes;
              cursor += 1;
              if (entry.knownBytes > chunkCap) {
                break;
              }
              continue;
            }
            if (!chunkKnownMode) break;
            if (entry.isTruncated !== chunkIsTruncated) break;
            if (!useAggregateProjection && entry.hasStoredBytes !== chunkStoredMode) break;
            if (chunkEntries.length >= 64) break;
            const nextCount = chunkEntries.length + 1;
            const nextMax = Math.max(chunkMaxBytes, entry.knownBytes);
            if (nextCount * nextMax > chunkCap) break;
            chunkEntries.push(entry);
            chunkMaxBytes = nextMax;
            cursor += 1;
          }
          if (chunkEntries.length === 0) break;

          const perDocCap =
            chunkKnownMode && (useAggregateProjection || chunkStoredMode)
              ? chunkEntries.length === 1
                ? remainingBudget
                : Math.floor(chunkCap / chunkEntries.length)
              : null;
          const { docs: fullDocs, readFailed: chunkReadFailed } = await executeSizeFencedQuery(
            chunkEntries,
            perDocCap,
          );
          if (chunkReadFailed) {
            hydrationAbortedOnReadError = true;
            for (const entry of chunkEntries) {
              droppedCandKeys.add(entry.candKey);
            }
            break;
          }
          const chargedFullDocs: Array<{ fd: GlobalEventDoc; materialized: MaterializedDoc }> = [];
          for (const fd of fullDocs) {
            if (!fd) continue;
            const mat = chargeLiveMaterialized(fd);
            if (mat) chargedFullDocs.push({ fd, materialized: mat });
          }
          const abandonedFullKeys = await this.findNonVisibleRevisionKeys(
            chargedFullDocs.map((x) => x.fd),
            { ...visibilityCheckOpts, hasFullDocs: true },
          );
          const abandonedLookupKeys = new Set<string>();
          const fullByLookup = new Map<string, MaterializedDoc>();
          for (const { fd, materialized } of chargedFullDocs) {
            const key = chunkIsTruncated ? this.safeDocIdKey(fd._id) : fd.eventId;
            if (abandonedFullKeys.has(this.revisionVisibilityKey(fd))) {
              const remainingForFb = maxHydratedBytes - fetchedBytes;
              if (budgetExhausted || hydrationTimedOut || remainingForFb <= 0) {
                if (remainingForFb <= 0) budgetExhausted = true;
                if (typeof key === 'string' && key) {
                  abandonedLookupKeys.add(key);
                }
                continue;
              }
              const fbMaterialized = await loadFallbackForAbandoned(
                fd,
                remainingForFb,
                undefined,
                hydrationDeadlineMs,
              );
              if (fbMaterialized && typeof key === 'string' && key) {
                fullByLookup.set(key, fbMaterialized);
                continue;
              }
              if (typeof key === 'string' && key) {
                abandonedLookupKeys.add(key);
              }
              continue;
            }
            if (!matchesRecentQueryFilter(fd)) {
              if (typeof key === 'string' && key) {
                abandonedLookupKeys.add(key);
              }
              continue;
            }
            if (typeof key === 'string' && key) {
              fullByLookup.set(key, materialized);
            }
          }

          for (const entry of chunkEntries) {
            const key = chunkIsTruncated
              ? this.safeDocIdKey(entry.lookupKey)
              : String(entry.lookupKey);
            if (key === null) {
              droppedCandKeys.add(entry.candKey);
              passDrifted = true;
              continue;
            }
            let materialized = fullByLookup.get(key);
            if (!materialized && !abandonedLookupKeys.has(key)) {
              const remainingNow = maxHydratedBytes - fetchedBytes;
              if (
                !budgetExhausted &&
                !hydrationTimedOut &&
                chunkEntries.length > 1 &&
                perDocCap !== null &&
                remainingNow > perDocCap
              ) {
                const { docs: retryDocs, readFailed: retryReadFailed } =
                  await executeSizeFencedQuery([entry], remainingNow);
                if (retryReadFailed) {
                  hydrationAbortedOnReadError = true;
                  droppedCandKeys.add(entry.candKey);
                  passDrifted = true;
                  continue;
                }
                const chargedRetryDocs: Array<{
                  fd: GlobalEventDoc;
                  materialized: MaterializedDoc;
                }> = [];
                for (const rfd of retryDocs) {
                  if (!rfd) continue;
                  const mat = chargeLiveMaterialized(rfd);
                  if (mat) chargedRetryDocs.push({ fd: rfd, materialized: mat });
                }
                const abandonedRetryKeys = await this.findNonVisibleRevisionKeys(
                  chargedRetryDocs.map((x) => x.fd),
                  { ...visibilityCheckOpts, hasFullDocs: true },
                );
                for (const { fd: rfd, materialized: charged } of chargedRetryDocs) {
                  const rKey = chunkIsTruncated ? this.safeDocIdKey(rfd._id) : rfd.eventId;
                  if (abandonedRetryKeys.has(this.revisionVisibilityKey(rfd))) {
                    const remainingForFb = maxHydratedBytes - fetchedBytes;
                    if (budgetExhausted || hydrationTimedOut || remainingForFb <= 0) {
                      if (remainingForFb <= 0) budgetExhausted = true;
                      continue;
                    }
                    const fbMaterialized = await loadFallbackForAbandoned(
                      rfd,
                      remainingForFb,
                      undefined,
                      hydrationDeadlineMs,
                    );
                    if (fbMaterialized && rKey === key) {
                      materialized = fbMaterialized;
                    }
                    continue;
                  }
                  if (rKey === key && matchesRecentQueryFilter(rfd)) {
                    materialized = charged;
                  }
                }
              }
              if (
                !materialized &&
                hasClosureLedger &&
                !budgetExhausted &&
                !hydrationTimedOut &&
                !hydrationAbortedOnReadError
              ) {
                const remainingAfterMiss = maxHydratedBytes - fetchedBytes;
                if (remainingAfterMiss > 0) {
                  materialized =
                    (await hydrateFallbackEntry(entry, remainingAfterMiss)) ?? undefined;
                }
              }
            }
            if (!materialized) {
              droppedCandKeys.add(entry.candKey);
              passDrifted = true;
              continue;
            }
            const { fd, ev, evBytes } = materialized;
            if (!matchesRecentQueryFilter(fd)) {
              droppedCandKeys.add(entry.candKey);
              passDrifted = true;
              continue;
            }
            if (evBytes > maxHydratedBytes) {
              droppedCandKeys.add(entry.candKey);
              passDrifted = true;
              continue;
            }
            const snap = projectedById.get(entry.candKey);
            try {
              if (snap && hasSelectionFieldDrift(snap, ev, entry.doc, fd)) {
                passDrifted = true;
              }
            } catch (err) {
              this.logger.warn(
                `getRecentEvents skipped document ${typeof ev.id === 'string' ? ev.id : ''} failing drift check: ${err instanceof Error ? err.message : 'invalid field'}`,
              );
              droppedCandKeys.add(entry.candKey);
              passDrifted = true;
              continue;
            }
            hydratedByCandKey.set(entry.candKey, ev);
            hydratedBytesByCandKey.set(entry.candKey, evBytes);
            hydratedEventIdToCandKey.set(ev.id, entry.candKey);
            candKeyByEventObj.set(ev, entry.candKey);
          }
        }
        return passDrifted;
      };

      let anyDrifted = await hydrateCandidates(selected);
      if (
        anyDrifted &&
        options?.selectCandidates &&
        !hydrationTimedOut &&
        !hydrationAbortedOnReadError
      ) {
        for (
          let round = 0;
          round < 2 && anyDrifted && !hydrationTimedOut && !hydrationAbortedOnReadError;
          round += 1
        ) {
          const reconciledPool: GlobalEvent[] = [];
          for (const cand of projectedEvents) {
            const candKey = candKeyByEventObj.get(cand) ?? cand.id;
            if (droppedCandKeys.has(candKey)) continue;
            reconciledPool.push(hydratedByCandKey.get(candKey) ?? cand);
          }
          selected = options.selectCandidates(reconciledPool, nowMs);
          if (budgetExhausted) break;
          anyDrifted = await hydrateCandidates(selected);
        }
      }

      if (hydrationTimedOut || transientReadError) {
        options?.onIncompleteRead?.();
        if (hydrationTimedOut) {
          this.logger.warn(
            `getRecentEvents hit ${HYDRATION_DEADLINE_MS}ms fallback hydration deadline; returning partial hydrated events`,
          );
        } else {
          this.logger.warn(
            'getRecentEvents encountered a transient read error; returning partial hydrated events',
          );
        }
      }

      const result: GlobalEvent[] = [];
      let returnedBytes = 0;
      for (const item of selected) {
        const candKey =
          candKeyByEventObj.get(item) ?? hydratedEventIdToCandKey.get(item.id) ?? item.id;
        const ev = hydratedByCandKey.get(candKey);
        const evBytes = hydratedBytesByCandKey.get(candKey);
        if (!ev || evBytes === undefined) continue;
        if (returnedBytes + evBytes > maxHydratedBytes) continue;
        result.push(ev);
        returnedBytes += evBytes;
      }
      if (hydrationTimedOut && result.length === 0 && options?.throwOnCandidateTimeout) {
        throw new RecentEventsTimeoutError('getRecentEvents timed out before hydrating events');
      }
      if (transientReadError && result.length === 0 && options?.throwOnReadError) {
        throw new RecentEventsReadError(
          'getRecentEvents failed to hydrate verified events due to a transient read error',
        );
      }
      return result;
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Error in getRecentEvents: ${err.message}`, err.stack);
      throw error;
    }
  }

  /**
   * Get a single event by its eventId field.
   */
  async getEventById(
    eventId: string,
    options?: { rawLifecycle?: boolean; includeUncommitted?: boolean },
  ): Promise<GlobalEvent | null> {
    await this.ensureInitialized();
    try {
      const doc = await this.repo.findOne(
        { eventId } as Partial<GlobalEventDoc> & Record<string, unknown>,
        { lean: true },
      );
      if (!doc) return null;
      const liveSeq = this.readValidLiveRevisionSeq(doc);
      const ledger =
        this.closureRepo &&
        this.closureRepo !== (this.repo as unknown) &&
        typeof this.closureRepo.findOne === 'function'
          ? await this.closureRepo.findOne(
              { eventId: doc.eventId } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
              { lean: true },
            )
          : null;
      if (
        ledger !== null &&
        (!ledger || typeof ledger !== 'object' || ledger.eventId !== doc.eventId)
      ) {
        return null;
      }
      if (liveSeq < 1 && options?.includeUncommitted !== true) {
        const fallbackDoc = await this.resolveVisibleFallbackDoc(doc, ledger);
        return fallbackDoc
          ? this.toGlobalEvent(fallbackDoc, Date.now(), options?.rawLifecycle === true)
          : null;
      }
      if (ledger) {
        const shouldHide =
          options?.includeUncommitted === true
            ? this.isSeqDefinitivelyAbandonedInLedger(ledger, liveSeq) ||
              (this.isSeqCoarselyAbandonedInLedger(ledger, liveSeq) &&
                !this.isLiveDocAuthorizedByLegacySnapshot(doc.eventId, ledger, liveSeq, doc))
            : !(await this.isRevisionVisibleAgainstLedger(doc.eventId, ledger, liveSeq, {
                fullDoc: doc,
              }));
        if (shouldHide) {
          const fallbackDoc = await this.resolveVisibleFallbackDoc(doc, ledger);
          return fallbackDoc
            ? this.toGlobalEvent(fallbackDoc, Date.now(), options?.rawLifecycle === true)
            : null;
        }
      }
      return this.toGlobalEvent(doc, Date.now(), options?.rawLifecycle === true);
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Error in getEventById: ${err.message}`, err.stack);
      throw error;
    }
  }

  // ---------------------------------------------------------------------------
  // Mapper
  // ---------------------------------------------------------------------------

  private toGlobalEvent(
    doc: GlobalEventDoc,
    nowMs = Date.now(),
    rawLifecycle = false,
    isProjectedCandidate = false,
  ): GlobalEvent {
    const rawProv = doc.provenance;
    const provenance: TelemetryProvenance | undefined =
      rawProv && typeof rawProv === 'object'
        ? {
            sourceTier: rawProv.sourceTier as TelemetryProvenance['sourceTier'],
            observationType: rawProv.observationType as TelemetryProvenance['observationType'],
            observedAt:
              normalizeIsoTimestamp(rawProv.observedAt) ??
              (typeof rawProv.observedAt === 'string' ? rawProv.observedAt : ''),
            ingestedAt:
              normalizeIsoTimestamp(rawProv.ingestedAt) ??
              (typeof rawProv.ingestedAt === 'string' ? rawProv.ingestedAt : ''),
            degradedMode: rawProv.degradedMode,
            ...(rawProv.rawRef !== undefined && rawProv.rawRef !== null
              ? { rawRef: rawProv.rawRef }
              : {}),
            ...(rawProv.privacyScope !== undefined && rawProv.privacyScope !== null
              ? { privacyScope: rawProv.privacyScope as TelemetryProvenance['privacyScope'] }
              : {}),
          }
        : undefined;

    let metadata =
      isProjectedCandidate && (!doc.metadata || Object.keys(doc.metadata).length === 0)
        ? buildCandidateMetadataView(doc)
        : (doc.metadata ?? {});
    if (
      !rawLifecycle &&
      doc.ongoing === true &&
      doc.ongoingUntil instanceof Date &&
      Number.isFinite(doc.ongoingUntil.getTime())
    ) {
      const untilIso = doc.ongoingUntil.toISOString();
      if (doc.ongoingUntil.getTime() <= nowMs) {
        metadata = {
          ...metadata,
          ongoing: false,
          ongoingStale: true,
          ongoingUntil: untilIso,
        };
      } else {
        metadata = {
          ...metadata,
          ongoingUntil: untilIso,
        };
      }
    }

    const rawLoc = doc.location;
    const location: GlobalEvent['location'] = {
      lat: rawLoc.lat,
      lng: rawLoc.lng,
      label: rawLoc.label,
      ...(rawLoc.countryCode !== undefined && rawLoc.countryCode !== null
        ? { countryCode: rawLoc.countryCode }
        : {}),
      ...(rawLoc.region !== undefined && rawLoc.region !== null ? { region: rawLoc.region } : {}),
    };

    return {
      id: doc.eventId,
      source: doc.source,
      category: doc.category as GlobalEvent['category'],
      severity: doc.severity as GlobalEvent['severity'],
      title: doc.title,
      description: typeof doc.description === 'string' ? doc.description : '',
      timestamp: doc.timestamp.toISOString(),
      location,
      magnitude: doc.magnitude,
      metadata,
      expiresAt: doc.expiresAt.toISOString(),
      ...(typeof doc.revisionSeq === 'number' && Number.isFinite(doc.revisionSeq)
        ? { revisionSeq: doc.revisionSeq }
        : {}),
      ...(provenance ? { provenance } : {}),
    };
  }

  private dedupeDocs(docs: GlobalEventDoc[]): GlobalEventDoc[] {
    const byId = new Map<string, GlobalEventDoc>();
    const signatureToId = new Map<string, string>();
    const toRevisionView = (d: GlobalEventDoc): EventRevisionLike => {
      const rawProv = d.provenance;
      const metadata =
        (!d.metadata || Object.keys(d.metadata).length === 0) &&
        (d.candidateMeta || d.ongoing === true || d.endTimestamp instanceof Date)
          ? buildCandidateMetadataView(d)
          : (d.metadata ?? {});
      return {
        id: d.eventId,
        eventId: d.eventId,
        timestamp: d.timestamp,
        ongoing: d.ongoing,
        endTimestamp: d.endTimestamp,
        revisionSeq: d.revisionSeq,
        metadata,
        provenance:
          rawProv && typeof rawProv === 'object'
            ? { observedAt: rawProv.observedAt, ingestedAt: rawProv.ingestedAt }
            : null,
      };
    };

    const deleteById = (id: string) => {
      const prev = byId.get(id);
      if (!prev) return;
      const prevSig = eventSignature(prev);
      if (signatureToId.get(prevSig) === id) {
        signatureToId.delete(prevSig);
      }
      byId.delete(id);
    };
    const setWithSignature = (doc: GlobalEventDoc, previous?: GlobalEventDoc) => {
      if (previous) {
        const prevSig = eventSignature(previous);
        if (signatureToId.get(prevSig) === previous.eventId) {
          signatureToId.delete(prevSig);
        }
      }
      const sig = eventSignature(doc);
      byId.set(doc.eventId, doc);
      signatureToId.set(sig, doc.eventId);
    };

    for (const doc of docs) {
      const existingById = byId.get(doc.eventId);
      if (
        existingById &&
        !shouldAcceptEventRevision(toRevisionView(existingById), toRevisionView(doc), true)
      ) {
        continue;
      }

      const signature = eventSignature(doc);
      const existingBySignatureId = signatureToId.get(signature);

      if (existingBySignatureId && existingBySignatureId !== doc.eventId) {
        const current = byId.get(existingBySignatureId);
        if (
          !current ||
          shouldPreferCrossIdDuplicateEvent(toRevisionView(current), toRevisionView(doc))
        ) {
          if (current) deleteById(existingBySignatureId);
          setWithSignature(doc, existingById);
        } else if (existingById) {
          deleteById(doc.eventId);
        }
        continue;
      }

      setWithSignature(doc, existingById);
    }

    const exactDeduped = Array.from(byId.values());
    const correlated: GlobalEventDoc[] = [];

    const qualitySorted = [...exactDeduped].sort((a, b) => {
      const qualityDelta = compareDocQuality(b, a);
      if (qualityDelta !== 0) return qualityDelta;
      return b.timestamp.getTime() - a.timestamp.getTime();
    });

    for (const doc of qualitySorted) {
      const existingIdx = correlated.findIndex((current) =>
        areCorrelatedEarthquakeDocs(current, doc),
      );
      if (existingIdx === -1) {
        correlated.push(doc);
        continue;
      }

      const current = correlated[existingIdx];
      if (!current) {
        correlated.push(doc);
        continue;
      }
      if (compareDocQuality(doc, current) > 0) {
        correlated[existingIdx] = doc;
      }
    }

    return correlated.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());
  }
}
