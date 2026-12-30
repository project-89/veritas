import { createHash } from 'node:crypto';
import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { TranslationService } from '@veritas/content-classification/llm';
import {
  canonicalizeSubstantiveMetadata,
  clampIngestedAtMs,
  isOngoingEventActive,
  isRevisionAwareEvent,
  MAX_CANONICAL_METADATA_DEPTH,
  MAX_INGESTED_AT_FUTURE_SKEW_MS,
  normalizeEventLifecycleMetadata,
  normalizeIsoTimestamp,
  PLUGIN_SIGNAL_ADAPTERS,
  readEventLifecycleState,
  readRevisionIngestedAtMs,
  readSidecarCollectorNodeId,
  readSidecarCollectorOrderMs,
  shouldAcceptEventRevision,
  validateTelemetryProvenance,
  type TelemetryProvenance,
} from '@veritas/shared/types';
import { conditionalFeedFetch, type FeedValidators, type FoldEvent } from '@veritas/shared/utils';
import { globalEventToFold } from './fold-emit/global-event-to-fold';
import { Observable, Subject } from 'rxjs';
import {
  CORE_EVENT_CATEGORIES,
  type EventCategory,
  type EventSeverity,
  type GeoLocation,
  type GlobalEvent,
} from '../types/global-event';
import {
  geocodeFromText,
  REGION_CENTROIDS,
  resolveCountryCode,
  resolveCountryIso2,
} from '../utils/geocoding';
import { AcledAdapter } from './signal-adapters/acled.adapter';
import { CoinGeckoAdapter } from './signal-adapters/coingecko.adapter';
import { EonetAdapter } from './signal-adapters/eonet.adapter';
import { GdacsAdapter } from './signal-adapters/gdacs.adapter';
import { GdeltAdapter } from './signal-adapters/gdelt.adapter';
import { GfwMaritimeAdapter } from './signal-adapters/gfw-maritime.adapter';
import { NwsAdapter } from './signal-adapters/nws.adapter';
import type { ExternalSignal, SignalAdapter } from './signal-adapters/signal-adapter.interface';
import { UsgsAdapter } from './signal-adapters/usgs.adapter';
import { WeatherAdapter } from './signal-adapters/weather.adapter';
import { contentTokens, overlapCoefficient, sameLocation } from './utils/dedupe-global-events';
/** Injection token for the global event repository (avoids cross-module dependency). */
export const GLOBAL_EVENT_REPOSITORY = Symbol('GLOBAL_EVENT_REPOSITORY');

/** Injection token for the optional Fold journal sink. */
export const FOLD_JOURNAL_SINK = Symbol('FOLD_JOURNAL_SINK');

/**
 * Minimal port for emitting Fold change records — decoupled from the ingestion
 * repository so this lib takes no dependency on it (and no build cycle).
 */
export interface FoldJournalSink {
  readonly enabled: boolean;
  tryInitialize?(): boolean | Promise<boolean>;
  append(events: FoldEvent[]): Promise<number>;
  appendChecked?(
    events: FoldEvent[],
    options?: {
      assertFence?: () => Promise<boolean>;
      drainEventId?: string;
      drainSeq?: number;
    },
  ): Promise<{ written: number; duplicate: number; failed: number }>;
  appendBatchChecked?(
    items: Array<{
      event: FoldEvent;
      assertFence?: () => Promise<boolean>;
      skipPreStageFence?: boolean;
      drainEventId?: string;
      drainSeq?: number;
    }>,
  ): Promise<{
    written: number;
    duplicate: number;
    failed: number;
    results: Array<{ ok: boolean; duplicate: boolean }>;
  }>;
}
export const GLOBAL_EVENT_RSS_FEEDS = Symbol('GLOBAL_EVENT_RSS_FEEDS');
export { PLUGIN_SIGNAL_ADAPTERS };

export interface PluginSignalAdapterRegistration {
  pluginId: string;
  name: string;
  kind: string;
  intervalMinutes: number;
  initialDelayMs?: number;
  available?: () => boolean;
  fetchTimeoutMs?: number;
  adapter: SignalAdapter;
  normalize?: (signal: ExternalSignal) => GlobalEvent | null;
  windowHours?: number;
  keywords?: string[];
}

export interface RegisteredSignalSource {
  name: string;
  kind: string;
  intervalMinutes: number;
  pluginId?: string;
  available?: boolean;
}

interface ParsedPluginRegistration {
  pluginId: string;
  name: string;
  kind: string;
  namespaceBase: string;
  intervalMs: number;
  initialDelayMs: number;
  fetchTimeoutMs: number;
  windowHours: number;
  keywords: string[];
  availableFn?: () => boolean;
  normalizeFn?: (signal: ExternalSignal) => GlobalEvent | null;
  fetchSignalsFn: SignalAdapter['fetchSignals'];
}

const CORE_EVENT_CATEGORY_SET = new Set<EventCategory>(CORE_EVENT_CATEGORIES);

export interface RssFeedEntry {
  name: string;
  url: string;
  category: string;
  tier: 1 | 2 | 3;
  language: string;
  region?: string;
  /** Editorial control (structural, bloc-agnostic — see rss-feed-catalog). */
  ownership?: 'independent' | 'public-broadcaster' | 'state-media' | 'state-official';
  /** Who the outlet talks to: its own population or the outside world. */
  audience?: 'domestic' | 'international';
}

/** The subset of an rss-parser item this poller reads. */
interface PolledFeedItem {
  title?: string;
  link?: string;
  pubDate?: string;
  content?: string;
  contentSnippet?: string;
}

interface EventRepository {
  upsertEvent(event: GlobalEvent): Promise<unknown>;
  getEventById?(
    eventId: string,
    options?: { rawLifecycle?: boolean; includeUncommitted?: boolean },
  ): Promise<GlobalEvent | null>;
  getLifecycleState?(
    eventId: string,
    options?: { includeSnapshots?: boolean },
  ): Promise<{
    revisionSeq: number;
    foldPublishedSeq: number;
    liveCommittedSeq?: number;
    liveCommittedSeqPersisted?: boolean;
    outboxCompactedThroughSeq?: number;
    legacySnapshotSeqs?: number[];
    legacySnapshotFingerprints?: Record<number, string>;
    abandonedSeqs?: number[];
    closed: boolean;
    committedClosed?: boolean;
    contentFingerprint?: string;
    contentPersistedAtMs?: number;
    contentPersistedHrNs?: bigint;
    liveMatchesLedger: boolean;
    liveEvent?: GlobalEvent | null;
    revisionSnapshots: Array<{
      seq: number;
      fingerprint: string;
      emitTs: number;
      event: Record<string, unknown>;
    }>;
  } | null>;
  matchesContentFingerprint?(event: GlobalEvent, expectedFingerprint: string): boolean;
  markFoldPublished?(
    eventId: string,
    revisionSeq: number,
    options?: {
      abandoned?: boolean;
      expectedPrevPublished?: number;
      releaseLease?: { owner: string; epoch: number };
      skipOutboxCleanup?: boolean;
    },
  ): Promise<boolean | void>;
  validateOutboxRowForPublish?(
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
  ): Promise<'ok' | 'abandoned' | 'reject'>;
  validateOutboxRowsForPublishBatch?(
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
  ): Promise<Map<string, 'ok' | 'abandoned' | 'reject'>>;
  getFoldOutboxIndexByKeys?(outboxKeys: string[]): Promise<
    Array<{
      outboxKey: string;
      eventId: string;
      seq: number;
      status: 'staging' | 'committed' | 'abandoned';
      payloadBytes?: number;
    }>
  >;
  deleteFoldOutboxRowsByKeys?(outboxKeys: string[]): Promise<void>;
  listPendingFoldOutboxEventIds?(limit?: number, nowMs?: number): Promise<string[]>;
  acquireFoldDrainLease?(
    eventId: string,
    leaseMs?: number,
    options?: { fastUncontestedForSeq?: number },
  ): Promise<{ owner: string; epoch: number; expiresAt?: number } | 'missing' | null>;
  verifyFoldDrainLease?(
    eventId: string,
    lease: { owner: string; epoch: number },
    seq: number,
    extendMs?: number,
  ): Promise<boolean>;
  releaseFoldDrainLease?(eventId: string, lease: { owner: string; epoch: number }): Promise<void>;
  getPendingFoldOutboxRows?(
    eventId: string,
    afterSeq: number,
    options?: { upToSeq?: number; limit?: number },
  ): Promise<
    Array<{
      outboxKey: string;
      eventId: string;
      seq: number;
      fingerprint: string;
      emitTs: number;
      event: Record<string, unknown>;
      payloadBytes?: number;
      status: 'staging' | 'committed' | 'abandoned';
      attemptCount?: number;
      nextAttemptAt?: Date;
      createdAt?: Date;
    }>
  >;
  getPendingFoldOutboxIndex?(
    eventId: string,
    afterSeq: number,
    options?: { upToSeq?: number; limit?: number },
  ): Promise<
    Array<{
      outboxKey: string;
      eventId: string;
      seq: number;
      status: 'staging' | 'committed' | 'abandoned';
      payloadBytes?: number;
      nextAttemptAt?: Date;
      createdAt?: Date;
    }>
  >;
  getFoldOutboxRowsByKeys?(outboxKeys: string[]): Promise<
    Array<{
      outboxKey: string;
      eventId: string;
      seq: number;
      fingerprint: string;
      emitTs: number;
      event: Record<string, unknown>;
      payloadBytes?: number;
      status: 'staging' | 'committed' | 'abandoned';
      attemptCount?: number;
      nextAttemptAt?: Date;
      createdAt?: Date;
    }>
  >;
  repairOrDeferMissingLedgerOutbox?(
    eventId: string,
    nowMs?: number,
  ): Promise<'bootstrapped' | 'cleaned' | 'deferred' | 'noop'>;
  reconcileOutboxGap?(
    eventId: string,
    missingSeq: number,
    nextRowCreatedAt?: Date,
    nowMs?: number,
  ): Promise<'repaired_committed' | 'repaired_abandoned' | 'in_flight'>;
  cleanupCoveredFoldOutboxRows?(eventId: string, coveredThroughSeq: number): Promise<number>;
  reconcileStagingOutboxRow?(
    eventId: string,
    row: {
      outboxKey: string;
      eventId: string;
      seq: number;
      fingerprint: string;
      emitTs: number;
      event: Record<string, unknown>;
      status: 'staging' | 'committed' | 'abandoned';
      attemptCount?: number;
      nextAttemptAt?: Date;
      createdAt?: Date;
    },
    nowMs?: number,
  ): Promise<'committed' | 'abandoned' | 'in_flight'>;
  deferFoldOutboxRetry?(eventId: string, seq?: number, delayMs?: number): Promise<void>;
}

const ONGOING_REFRESH_EMIT_INTERVAL_MS = 6 * 60 * 60 * 1000;
const FOLD_OUTBOX_SWEEP_INTERVAL_MS = 30_000;
const OUTBOX_DRAIN_PAGE_SIZE = 25;
const MAX_FOLD_OFF_RECOVERY_PAGES = 4;
const MAX_FOLD_OFF_CURSOR_ENTRIES = 5_000;
const OUTBOX_DRAIN_BYTE_BUDGET = 4 * 1024 * 1024;
const MAX_SEEN_ENTRIES = 5_000;
const MAX_SEEN_BYTES = 16 * 1024 * 1024;
const COMPACT_SEEN_METADATA_BYTES = 4 * 1024;

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const USGS_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const GDELT_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes (GDELT rate-limits aggressively)
const ACLED_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
const COINGECKO_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes
const GDACS_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes
const EONET_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes (open events change slowly)
const NWS_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes
const GFW_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes (maritime intelligence, token-gated)
const WEATHER_INTERVAL_MS = 60 * 60 * 1000; // 60 minutes (severe-weather conditions)
/**
 * Ambient tier-1 feed poll cadence.
 *
 * Was a hardcoded 10 minutes, which meant refetching every tier-1 feed IN FULL
 * 144 times a day whether or not anything changed. Tier-1 news feeds do not
 * update meaningfully faster than half-hourly, and the ingest window here is
 * 24h wide, so nothing is lost by slowing down — while the request volume
 * drops threefold before conditional requests are even considered.
 *
 * Override with RSS_POLL_INTERVAL_MINUTES.
 */
const RSS_INTERVAL_MS = (() => {
  const raw = Number(process.env['RSS_POLL_INTERVAL_MINUTES']);
  const minutes = Number.isFinite(raw) && raw >= 5 ? raw : 30;
  return minutes * 60 * 1000;
})();
const RSS_MAX_AGE_MS = 24 * 60 * 60 * 1000; // keep feed items from the last 24h
const DEDUP_WINDOW_MS = 60 * 60 * 1000; // 1 hour
const DEFAULT_EVENT_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const CONTENT_DEDUP_WINDOW_MS = 12 * 60 * 60 * 1000; // 12h: same happening reported across sources
const CONTENT_DEDUP_OVERLAP = 0.5; // content-token overlap to treat as the same event
const MAX_CONTENT_SIGNATURES = 5000; // memory bound on the signature store
const MAX_TIMEOUT_MS = 2_147_483_647; // Node.js 32-bit signed timer ceiling
const MIN_PLUGIN_INTERVAL_MS = 60_000;
const MAX_PLUGIN_INTERVAL_MINUTES = Math.floor(MAX_TIMEOUT_MS / 60_000);
const MAX_PLUGIN_INTERVAL_MS = MAX_PLUGIN_INTERVAL_MINUTES * 60_000;
const DEFAULT_PLUGIN_INTERVAL_MINUTES = 30;
const DEFAULT_PLUGIN_FETCH_TIMEOUT_MS = 30_000;
const DEFAULT_PLUGIN_WINDOW_HOURS = 6;
const MAX_PLUGIN_WINDOW_HOURS = 24 * 365 * 10;
const VALID_EVENT_SEVERITIES = new Set<EventSeverity>(['low', 'medium', 'high', 'critical']);

class PluginFetchTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Plugin signal fetch timed out after ${timeoutMs}ms`);
    this.name = 'PluginFetchTimeoutError';
  }
}

function formatUnknownError(err: unknown): string {
  let isError = false;
  try {
    isError = err instanceof Error;
  } catch {
    return 'Unknown error';
  }
  if (isError) {
    try {
      const msg: unknown = (err as Error).message;
      return typeof msg === 'string' && msg ? msg : 'Error';
    } catch {
      return 'Error';
    }
  }
  try {
    return String(err);
  } catch {
    try {
      const json = JSON.stringify(err);
      return typeof json === 'string' ? json : 'Unknown error';
    } catch {
      return 'Unknown error';
    }
  }
}

export function resolvePluginFetchTimeoutMs(timeoutMs?: number): number {
  const rawMs =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.floor(timeoutMs)
      : DEFAULT_PLUGIN_FETCH_TIMEOUT_MS;
  return Math.max(1, Math.min(MAX_TIMEOUT_MS, rawMs));
}

export function resolvePluginWindowHours(windowHours?: number): number {
  if (typeof windowHours !== 'number' || !Number.isFinite(windowHours) || windowHours <= 0) {
    return DEFAULT_PLUGIN_WINDOW_HOURS;
  }
  return Math.min(MAX_PLUGIN_WINDOW_HOURS, windowHours);
}

export function resolvePluginIntervalMs(intervalMinutes: number): number {
  const rawMinutes =
    typeof intervalMinutes === 'number' && Number.isFinite(intervalMinutes)
      ? intervalMinutes
      : DEFAULT_PLUGIN_INTERVAL_MINUTES;
  const rawMs = Math.floor(rawMinutes * 60_000);
  return Math.max(MIN_PLUGIN_INTERVAL_MS, Math.min(MAX_PLUGIN_INTERVAL_MS, rawMs));
}

export function resolvePluginInitialDelayMs(
  initialDelayMs: number | undefined,
  fallbackMs: number,
): number {
  const rawMs =
    typeof initialDelayMs === 'number' && Number.isFinite(initialDelayMs)
      ? Math.floor(initialDelayMs)
      : fallbackMs;
  return Math.max(0, Math.min(MAX_TIMEOUT_MS, rawMs));
}

/** The global-event signal sources this service polls, with their cadences.
 *  Served by /capabilities — defined HERE, next to the interval constants,
 *  so the reported list cannot drift from what actually runs. */
export const GLOBAL_EVENT_SIGNAL_SOURCES: ReadonlyArray<{
  name: string;
  kind: 'geophysical' | 'disaster' | 'weather' | 'conflict' | 'news' | 'market' | 'feeds';
  intervalMinutes: number;
}> = [
  { name: 'USGS Earthquakes', kind: 'geophysical', intervalMinutes: USGS_INTERVAL_MS / 60_000 },
  { name: 'GDACS Disasters', kind: 'disaster', intervalMinutes: GDACS_INTERVAL_MS / 60_000 },
  { name: 'NASA EONET', kind: 'disaster', intervalMinutes: EONET_INTERVAL_MS / 60_000 },
  { name: 'NOAA/NWS Alerts', kind: 'weather', intervalMinutes: NWS_INTERVAL_MS / 60_000 },
  {
    name: 'Open-Meteo Severe Weather',
    kind: 'weather',
    intervalMinutes: WEATHER_INTERVAL_MS / 60_000,
  },
  { name: 'ACLED Conflict', kind: 'conflict', intervalMinutes: ACLED_INTERVAL_MS / 60_000 },
  { name: 'GDELT News', kind: 'news', intervalMinutes: GDELT_INTERVAL_MS / 60_000 },
  { name: 'CoinGecko Markets', kind: 'market', intervalMinutes: COINGECKO_INTERVAL_MS / 60_000 },
  { name: 'RSS Tier-1 Feeds', kind: 'feeds', intervalMinutes: RSS_INTERVAL_MS / 60_000 },
];

/** Minimal HTML entity decode for feed titles ("BTS&apos; halftime show"). */
function decodeEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&apos;|&#0?39;/g, "'")
    .replace(/&quot;|&#0?34;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ');
}

/**
 * The body snippet for a feed item: the plain-text summary when present,
 * otherwise the HTML content with tags stripped. Bounded to 300 chars.
 * Returns undefined when the item carries no body at all.
 */
function rssSnippet(item: { contentSnippet?: string; content?: string }): string | undefined {
  return item.contentSnippet?.slice(0, 300) ?? item.content?.replace(/<[^>]+>/g, ' ').slice(0, 300);
}

/** "south_korea" → "South Korea" — region slugs are not user-facing labels. */
function humanizeRegion(region: string): string {
  return region
    .split(/[_\s]+/)
    .map((w) => (w.length <= 2 ? w.toUpperCase() : w[0]?.toUpperCase() + w.slice(1)))
    .join(' ');
}

/** Publication date recovered from an article URL (many CMSs embed
 *  /YYYY/MM/DD/). The only date source for feeds whose items carry none
 *  (e.g. Press TV) — without it those items would re-read as "fresh" and be
 *  re-timestamped on every poll. */
function dateFromUrl(link: string | undefined): Date | null {
  if (!link) return null;
  const m = link.match(/\/(20\d{2})\/(\d{2})\/(\d{2})(?:\/|$)/);
  if (!m) return null;
  const d = new Date(`${m[1]}-${m[2]}-${m[3]}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Place name for an EONET event: "Wildfire Bear, Denali, Alaska" → "Denali,
 *  Alaska"; nameless titles fall back to a headline geocode, then coordinates. */
function eonetPlaceLabel(title: string, lat: number, lng: number): string {
  const commaIdx = title.indexOf(', ');
  if (commaIdx !== -1) {
    const place = title.slice(commaIdx + 2).trim();
    if (place.length >= 3) return place;
  }
  const geo = geocodeFromText(title);
  if (geo) return geo.label;
  return `${Math.abs(lat).toFixed(1)}°${lat >= 0 ? 'N' : 'S'} ${Math.abs(lng).toFixed(1)}°${lng >= 0 ? 'E' : 'W'}`;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/**
 * Aggregates real-time events from USGS, GDELT, and ACLED signal adapters
 * into a unified GlobalEvent stream.
 *
 * - Polls each adapter at its own interval
 * - Normalizes adapter-specific ExternalSignal to GlobalEvent
 * - Deduplicates events using an in-memory sliding window
 * - Emits via RxJS Subject (events$ observable)
 * - Optionally persists to MongoDB via GlobalEventRepository
 */
@Injectable()
export class GlobalEventAggregationService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(GlobalEventAggregationService.name);

  /**
   * Per-feed HTTP cache validators plus the items last parsed from that feed.
   * In-memory is adequate here: this poller runs continuously, so a restart
   * costs exactly one full fetch per feed and nothing else.
   */
  private readonly feedValidators = new Map<
    string,
    { validators: FeedValidators; items: PolledFeedItem[] }
  >();
  private readonly rssUndatedFirstSeen = new Map<string, number>();

  // Adapters (stateless — instantiated directly)
  private readonly usgs = new UsgsAdapter();
  private readonly gdelt = new GdeltAdapter();
  private readonly acled = new AcledAdapter();
  private readonly coingecko = new CoinGeckoAdapter();
  private readonly gdacs = new GdacsAdapter();
  private readonly eonet = new EonetAdapter();
  private readonly nws = new NwsAdapter();
  private readonly gfw = new GfwMaritimeAdapter();
  private readonly weather = new WeatherAdapter();

  // Polling handles
  private usgsInterval: ReturnType<typeof setInterval> | null = null;
  private gdeltInterval: ReturnType<typeof setInterval> | null = null;
  private acledInterval: ReturnType<typeof setInterval> | null = null;
  private coingeckoInterval: ReturnType<typeof setInterval> | null = null;
  private gdacsInterval: ReturnType<typeof setInterval> | null = null;
  private eonetInterval: ReturnType<typeof setInterval> | null = null;
  private nwsInterval: ReturnType<typeof setInterval> | null = null;
  private gfwInterval: ReturnType<typeof setInterval> | null = null;
  private weatherInterval: ReturnType<typeof setInterval> | null = null;
  private rssInterval: ReturnType<typeof setInterval> | null = null;
  private foldOutboxInterval: ReturnType<typeof setInterval> | null = null;
  private foldOutboxSweepInFlight = false;
  private destroyed = false;
  private readonly pluginPollTimeouts = new Map<number, ReturnType<typeof setTimeout>>();
  private readonly pluginFetchTimeouts = new Set<ReturnType<typeof setTimeout>>();
  private readonly pluginAbortControllers = new Set<AbortController>();
  private readonly pluginNamespaceKeys = new Map<number, string>();
  private readonly pluginInFlight = new Set<number>();
  private readonly pluginAvailabilityState = new Map<number, boolean>();
  private pluginInitialized = false;
  private parsedPluginRegistrations: ParsedPluginRegistration[] = [];

  private readonly processStartedAtMs = Date.now();
  private readonly processStartedHrNs = process.hrtime.bigint();
  private readonly locallyBroadcastSeq = new Map<string, number>();
  private readonly foldOffRecoveryCursor = new Map<string, number>();

  // Deduplication: eventId → last seen timestamp (ms), emitted/persisted/fold fingerprints, and latest accepted event
  private readonly seen = new Map<
    string,
    {
      ts: number;
      fingerprint: string;
      persistedFingerprint: string | null;
      lastEmittedAtMs: number;
      revisionSeq: number;
      foldPublishedSeq: number;
      event: GlobalEvent;
      approxBytes: number;
    }
  >();
  private seenTotalBytes = 0;

  private compactSeenEvent(event: GlobalEvent): GlobalEvent {
    const rawLoc = event.location;
    const plainLocation: GlobalEvent['location'] = {
      lat: rawLoc.lat,
      lng: rawLoc.lng,
      label: rawLoc.label,
      ...(rawLoc.countryCode !== undefined && rawLoc.countryCode !== null
        ? { countryCode: rawLoc.countryCode }
        : {}),
      ...(rawLoc.region !== undefined && rawLoc.region !== null ? { region: rawLoc.region } : {}),
    };
    const rawProv = event.provenance;
    const plainProvenance =
      rawProv && typeof rawProv === 'object'
        ? {
            sourceTier: rawProv.sourceTier,
            observationType: rawProv.observationType,
            observedAt: rawProv.observedAt,
            ingestedAt: rawProv.ingestedAt,
            degradedMode: rawProv.degradedMode,
            ...(rawProv.rawRef !== undefined && rawProv.rawRef !== null
              ? { rawRef: rawProv.rawRef }
              : {}),
            ...(rawProv.privacyScope !== undefined && rawProv.privacyScope !== null
              ? { privacyScope: rawProv.privacyScope }
              : {}),
          }
        : undefined;
    const baseEvent: GlobalEvent = {
      ...event,
      location: plainLocation,
      ...(plainProvenance ? { provenance: plainProvenance } : {}),
    };
    if (!this.eventRepo || !event.metadata) return baseEvent;
    let metaBytes = 0;
    try {
      metaBytes = Buffer.byteLength(JSON.stringify(event.metadata), 'utf8');
    } catch {
      return baseEvent;
    }
    if (metaBytes <= COMPACT_SEEN_METADATA_BYTES) return baseEvent;
    const slimMeta: Record<string, unknown> = {};
    for (const k of [
      'ongoing',
      'endDate',
      'sourceEventId',
      'asn',
      'iodaDatasource',
      'feedOwnership',
      'feedAudience',
      'provenance',
      'collectorNodeId',
      'collectorIngestedAt',
    ]) {
      if (k in event.metadata) slimMeta[k] = event.metadata[k];
    }
    return {
      ...baseEvent,
      description:
        event.description && event.description.length > 512
          ? event.description.slice(0, 512)
          : event.description,
      metadata: slimMeta,
    };
  }

  private estimateSeenEntryBytes(event: GlobalEvent): number {
    try {
      return Buffer.byteLength(JSON.stringify(event), 'utf8') + 256;
    } catch {
      return 1024;
    }
  }

  private setSeenEntry(
    eventId: string,
    entry: {
      ts: number;
      fingerprint: string;
      persistedFingerprint: string | null;
      lastEmittedAtMs: number;
      revisionSeq: number;
      foldPublishedSeq: number;
      event: GlobalEvent;
    },
  ): {
    ts: number;
    fingerprint: string;
    persistedFingerprint: string | null;
    lastEmittedAtMs: number;
    revisionSeq: number;
    foldPublishedSeq: number;
    event: GlobalEvent;
    approxBytes: number;
  } {
    const compacted = this.compactSeenEvent(entry.event);
    const approxBytes = this.estimateSeenEntryBytes(compacted);
    const fullEntry = { ...entry, event: compacted, approxBytes };
    const existing = this.seen.get(eventId);
    if (existing) {
      this.seenTotalBytes = Math.max(0, this.seenTotalBytes - existing.approxBytes);
      this.seen.delete(eventId);
    }
    this.seen.set(eventId, fullEntry);
    this.seenTotalBytes += approxBytes;
    this.enforceSeenBounds();
    return fullEntry;
  }

  private updateSeenEntryEvent(
    entry: { event: GlobalEvent; approxBytes: number },
    nextEvent: GlobalEvent,
  ): void {
    const compacted = this.compactSeenEvent(nextEvent);
    const nextBytes = this.estimateSeenEntryBytes(compacted);
    this.seenTotalBytes = Math.max(0, this.seenTotalBytes - entry.approxBytes + nextBytes);
    entry.event = compacted;
    entry.approxBytes = nextBytes;
    this.enforceSeenBounds();
  }

  private deleteSeenEntry(eventId: string): void {
    const existing = this.seen.get(eventId);
    if (!existing) return;
    this.seenTotalBytes = Math.max(0, this.seenTotalBytes - existing.approxBytes);
    this.seen.delete(eventId);
  }

  private enforceSeenBounds(): void {
    while (
      this.seen.size > MAX_SEEN_ENTRIES ||
      (this.seen.size > 1 && this.seenTotalBytes > MAX_SEEN_BYTES)
    ) {
      const oldestKey = this.seen.keys().next().value;
      if (oldestKey === undefined) break;
      this.deleteSeenEntry(oldestKey);
    }
  }
  private readonly ingestLocks = new Map<string, Promise<void>>();

  // Content-level dedup: signatures of recently accepted events, so the SAME
  // real-world happening arriving from a different source (a distinct id) is
  // suppressed instead of stacking up in the feed.
  private readonly recentSignatures: Array<{
    tokens: Set<string>;
    location: GeoLocation;
    category: EventCategory;
    time: number;
    source: string;
  }> = [];

  // RxJS event stream
  private readonly subject = new Subject<GlobalEvent>();
  readonly events$: Observable<GlobalEvent> = this.subject.asObservable();
  private initialPollTimeouts: Array<ReturnType<typeof setTimeout>> = [];

  constructor(
    private readonly moduleRef: ModuleRef,
    @Optional() @Inject(GLOBAL_EVENT_REPOSITORY) private eventRepo?: EventRepository,
    @Optional() @Inject(FOLD_JOURNAL_SINK) private foldJournal?: FoldJournalSink,
    @Optional() @Inject(GLOBAL_EVENT_RSS_FEEDS) private readonly rssFeeds: RssFeedEntry[] = [],
    @Optional() private readonly translator?: TranslationService,
    @Optional()
    @Inject(PLUGIN_SIGNAL_ADAPTERS)
    private pluginSignalAdapters: PluginSignalAdapterRegistration[] = [],
  ) {}

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  onModuleInit(): void {
    this.destroyed = false;
    if (!this.eventRepo) {
      try {
        this.eventRepo = this.moduleRef.get<EventRepository>(GLOBAL_EVENT_REPOSITORY, {
          strict: false,
        });
      } catch {
        // Best effort fallback; service can still stream live events without persistence.
      }
    }

    // Same cross-module lookup as the repository above. The sink is bound in
    // AppModule but this service is constructed in AnalysisModule, so plain
    // @Inject resolves to undefined — silently, which is how the first cut
    // emitted nothing while reporting healthy.
    if (!this.foldJournal) {
      try {
        this.foldJournal = this.moduleRef.get<FoldJournalSink>(FOLD_JOURNAL_SINK, {
          strict: false,
        });
      } catch {
        // Emission is a side channel; the pipeline runs fine without it.
      }
    }

    this.logger.log(
      `Starting global event aggregation (persistence: ${this.eventRepo ? 'enabled' : 'DISABLED — GLOBAL_EVENT_REPOSITORY not injected'}` +
        `, fold emit: ${this.foldJournal?.enabled ? 'enabled' : 'DISABLED'})`,
    );

    // Stagger initial polls to avoid thundering herd / rate limits
    void this.pollUsgs();
    this.scheduleInitialPoll(() => void this.pollCoingecko(), 10_000);
    this.scheduleInitialPoll(() => void this.pollRss(), 20_000);
    this.scheduleInitialPoll(() => void this.pollGdelt(), 60_000);
    this.scheduleInitialPoll(() => void this.pollGdacs(), 75_000);
    this.scheduleInitialPoll(() => void this.pollEonet(), 30_000);
    this.scheduleInitialPoll(() => void this.pollNws(), 45_000);
    this.scheduleInitialPoll(() => void this.pollWeather(), 55_000);

    // ACLED polling — disabled by default (requires API key setup)
    // Auto-enable when credentials are present (consistent with GFW/AISStream);
    // ACLED_ENABLED=false can still force it off.
    const acledEnabled =
      Boolean(process.env['ACLED_USERNAME'] && process.env['ACLED_PASSWORD']) &&
      process.env['ACLED_ENABLED'] !== 'false';
    if (acledEnabled) {
      this.scheduleInitialPoll(() => void this.pollAcled(), 90_000);
      this.acledInterval = setInterval(() => void this.pollAcled(), ACLED_INTERVAL_MS);
      this.acledInterval.unref?.();
    } else {
      this.logger.log('ACLED polling disabled (set ACLED_USERNAME + ACLED_PASSWORD to enable)');
    }

    // GFW maritime intelligence — only when a token is configured.
    if (this.gfw.available) {
      this.scheduleInitialPoll(() => void this.pollGfw(), 50_000);
      this.gfwInterval = setInterval(() => void this.pollGfw(), GFW_INTERVAL_MS);
      this.gfwInterval.unref?.();
    } else {
      this.logger.log('GFW maritime disabled (set GFW_API_TOKEN to enable)');
    }

    // Set up recurring intervals
    this.usgsInterval = setInterval(() => void this.pollUsgs(), USGS_INTERVAL_MS);
    this.usgsInterval.unref?.();
    this.gdeltInterval = setInterval(() => void this.pollGdelt(), GDELT_INTERVAL_MS);
    this.gdeltInterval.unref?.();
    this.coingeckoInterval = setInterval(() => void this.pollCoingecko(), COINGECKO_INTERVAL_MS);
    this.coingeckoInterval.unref?.();
    this.gdacsInterval = setInterval(() => void this.pollGdacs(), GDACS_INTERVAL_MS);
    this.gdacsInterval.unref?.();
    this.weatherInterval = setInterval(() => void this.pollWeather(), WEATHER_INTERVAL_MS);
    this.weatherInterval.unref?.();
    this.eonetInterval = setInterval(() => void this.pollEonet(), EONET_INTERVAL_MS);
    this.eonetInterval.unref?.();
    this.nwsInterval = setInterval(() => void this.pollNws(), NWS_INTERVAL_MS);
    this.nwsInterval.unref?.();
    this.rssInterval = setInterval(() => void this.pollRss(), RSS_INTERVAL_MS);
    this.rssInterval.unref?.();
    this.scheduleInitialPoll(() => void this.drainPendingFoldOutbox(), 5_000);
    this.foldOutboxInterval = setInterval(
      () => void this.drainPendingFoldOutbox(),
      FOLD_OUTBOX_SWEEP_INTERVAL_MS,
    );
    this.foldOutboxInterval.unref?.();

    // Plugin-contributed signal adapters registered via PLUGIN_SIGNAL_ADAPTERS DI token.
    if (this.pluginSignalAdapters.length === 0) {
      try {
        const resolved = this.moduleRef.get<PluginSignalAdapterRegistration[]>(
          PLUGIN_SIGNAL_ADAPTERS,
          { strict: false },
        );
        if (Array.isArray(resolved)) {
          this.pluginSignalAdapters = resolved;
        }
      } catch {
        // No plugin signal adapters bound in this module graph.
      }
    }
    this.pluginNamespaceKeys.clear();
    this.parsedPluginRegistrations = [];
    const seenBaseCounts = new Map<string, number>();
    const adapters = Array.isArray(this.pluginSignalAdapters) ? this.pluginSignalAdapters : [];
    for (let index = 0; index < adapters.length; index++) {
      let reg: PluginSignalAdapterRegistration;
      try {
        reg = adapters[index] as PluginSignalAdapterRegistration;
      } catch (err) {
        this.logger.warn(
          `Skipping malformed plugin signal registration at index ${index}: ${formatUnknownError(err)}`,
        );
        continue;
      }
      const parsed = this.parsePluginRegistration(reg, index);
      if (!parsed) continue;
      this.parsedPluginRegistrations.push(parsed);
      const baseKey = parsed.namespaceBase;
      const count = (seenBaseCounts.get(baseKey) ?? 0) + 1;
      seenBaseCounts.set(baseKey, count);
      if (count > 1) {
        this.logger.warn(
          `Duplicate plugin signal registration "${parsed.pluginId}/${parsed.name}"; disambiguating event IDs with #${count}`,
        );
      }
      this.pluginNamespaceKeys.set(index, count === 1 ? baseKey : `${baseKey}#${count}`);

      const initialAvailable = this.isPluginAdapterAvailable(parsed);
      this.pluginAvailabilityState.set(index, initialAvailable);
      if (!initialAvailable) {
        this.logger.log(
          `Plugin signal adapter ${parsed.pluginId}/${parsed.name} disabled (will retry on schedule)`,
        );
      }
      const scheduleNext = (delayMs: number) => {
        if (this.destroyed) return;
        const handle = setTimeout(() => {
          this.pluginPollTimeouts.delete(index);
          void this.pollPluginAdapter(parsed, index).finally(() => {
            scheduleNext(parsed.intervalMs);
          });
        }, delayMs);
        handle.unref?.();
        this.pluginPollTimeouts.set(index, handle);
      };
      scheduleNext(parsed.initialDelayMs);
    }
    this.pluginInitialized = true;
  }

  /**
   * Returns both core and plugin-registered signal sources so /capabilities
   * reflects the actual running adapter set with zero hardcoded plugin lists.
   */
  getRegisteredSignalSources(): RegisteredSignalSource[] {
    let entries: ParsedPluginRegistration[];
    if (this.pluginInitialized) {
      entries = this.parsedPluginRegistrations;
    } else {
      entries = [];
      const adapters = Array.isArray(this.pluginSignalAdapters) ? this.pluginSignalAdapters : [];
      for (let index = 0; index < adapters.length; index++) {
        let reg: PluginSignalAdapterRegistration;
        try {
          reg = adapters[index] as PluginSignalAdapterRegistration;
        } catch {
          continue;
        }
        const parsed = this.parsePluginRegistration(reg, index, true);
        if (!parsed) continue;
        entries.push(parsed);
      }
    }
    const pluginSources: RegisteredSignalSource[] = entries.map((parsed) => ({
      name: parsed.name,
      kind: parsed.kind,
      intervalMinutes: parsed.intervalMs / 60_000,
      pluginId: parsed.pluginId,
      available: this.isPluginAdapterAvailable(parsed),
    }));
    return [...GLOBAL_EVENT_SIGNAL_SOURCES, ...pluginSources];
  }

  private isPluginAdapterAvailable(parsed: ParsedPluginRegistration): boolean {
    if (!parsed.availableFn) return true;
    try {
      return Boolean(parsed.availableFn());
    } catch {
      return false;
    }
  }

  private parsePluginRegistration(
    reg: PluginSignalAdapterRegistration,
    index: number,
    silent = false,
  ): ParsedPluginRegistration | null {
    try {
      if (!reg || typeof reg !== 'object') {
        if (!silent) {
          this.logger.warn(
            `Skipping malformed plugin signal registration at index ${index} (expected object)`,
          );
        }
        return null;
      }
      if (typeof reg.pluginId !== 'string' || !reg.pluginId.trim()) {
        if (!silent) {
          this.logger.warn(
            `Skipping malformed plugin signal registration at index ${index} (missing or invalid pluginId)`,
          );
        }
        return null;
      }
      const pluginId = reg.pluginId.trim();
      if (reg.name !== undefined && typeof reg.name !== 'string') {
        if (!silent) {
          this.logger.warn(
            `Skipping malformed plugin signal registration "${pluginId}" at index ${index} (name must be a string)`,
          );
        }
        return null;
      }
      const adapter = reg.adapter;
      if (!adapter || typeof adapter !== 'object' || typeof adapter.fetchSignals !== 'function') {
        if (!silent) {
          this.logger.warn(
            `Skipping malformed plugin signal registration "${pluginId}" at index ${index} (missing adapter.fetchSignals())`,
          );
        }
        return null;
      }
      const rawAvailable = reg.available;
      if (rawAvailable !== undefined && typeof rawAvailable !== 'function') {
        if (!silent) {
          this.logger.warn(
            `Skipping malformed plugin signal registration "${pluginId}" at index ${index} (available must be a function)`,
          );
        }
        return null;
      }
      const rawNormalize = reg.normalize;
      if (rawNormalize !== undefined && typeof rawNormalize !== 'function') {
        if (!silent) {
          this.logger.warn(
            `Skipping malformed plugin signal registration "${pluginId}" at index ${index} (normalize must be a function)`,
          );
        }
        return null;
      }
      const regName = typeof reg.name === 'string' && reg.name.trim() ? reg.name.trim() : '';
      const adapterName =
        typeof adapter.name === 'string' && adapter.name.trim() ? adapter.name.trim() : '';
      const name = regName || adapterName || 'adapter';
      const kind = typeof reg.kind === 'string' && reg.kind.trim() ? reg.kind.trim() : 'plugin';
      const namespaceBase = `${encodeURIComponent(pluginId)}:${encodeURIComponent(name)}`;
      const intervalMs = resolvePluginIntervalMs(reg.intervalMinutes);
      const initialDelayMs = resolvePluginInitialDelayMs(
        reg.initialDelayMs,
        60_000 + index * 5_000,
      );
      const fetchTimeoutMs = resolvePluginFetchTimeoutMs(reg.fetchTimeoutMs);
      const windowHours = resolvePluginWindowHours(reg.windowHours);
      const rawKeywords = reg.keywords;
      const keywords = Array.isArray(rawKeywords)
        ? rawKeywords.filter((k): k is string => typeof k === 'string')
        : [];
      return {
        pluginId,
        name,
        kind,
        namespaceBase,
        intervalMs,
        initialDelayMs,
        fetchTimeoutMs,
        windowHours,
        keywords,
        availableFn: rawAvailable ? rawAvailable.bind(reg) : undefined,
        normalizeFn: rawNormalize ? rawNormalize.bind(reg) : undefined,
        fetchSignalsFn: adapter.fetchSignals.bind(adapter),
      };
    } catch (err) {
      if (!silent) {
        this.logger.warn(
          `Skipping malformed plugin signal registration at index ${index}: ${formatUnknownError(err)}`,
        );
      }
      return null;
    }
  }

  private async pollPluginAdapter(parsed: ParsedPluginRegistration, index: number): Promise<void> {
    if (this.destroyed || this.pluginInFlight.has(index)) return;
    const available = this.isPluginAdapterAvailable(parsed);
    const prevAvailable = this.pluginAvailabilityState.get(index);
    if (prevAvailable !== available) {
      this.pluginAvailabilityState.set(index, available);
      this.logger.log(
        available
          ? `Plugin signal adapter ${parsed.pluginId}/${parsed.name} is now available`
          : `Plugin signal adapter ${parsed.pluginId}/${parsed.name} became unavailable`,
      );
    }
    if (!available) return;

    const timeoutMs = parsed.fetchTimeoutMs;
    const timeoutSentinel = new PluginFetchTimeoutError(timeoutMs);
    const abortController = new AbortController();
    this.pluginAbortControllers.add(abortController);
    this.pluginInFlight.add(index);
    try {
      const now = new Date();
      const fetchPromise = Promise.resolve().then(() =>
        parsed.fetchSignalsFn({
          keywords: [...parsed.keywords],
          startDate: new Date(now.getTime() - parsed.windowHours * 60 * 60 * 1000).toISOString(),
          endDate: now.toISOString(),
          signal: abortController.signal,
        }),
      );
      fetchPromise.catch(() => undefined);
      let fetchTimer: ReturnType<typeof setTimeout> | undefined;
      let signals: ExternalSignal[];
      try {
        const timeoutPromise = new Promise<never>((_, reject) => {
          fetchTimer = setTimeout(() => {
            abortController.abort(timeoutSentinel);
            reject(timeoutSentinel);
          }, timeoutMs);
          fetchTimer.unref?.();
          this.pluginFetchTimeouts.add(fetchTimer);
        });
        signals = await Promise.race([fetchPromise, timeoutPromise]);
      } finally {
        if (fetchTimer) {
          clearTimeout(fetchTimer);
          this.pluginFetchTimeouts.delete(fetchTimer);
        }
        this.pluginAbortControllers.delete(abortController);
      }
      if (this.destroyed) return;
      if (!Array.isArray(signals)) {
        this.logger.warn(
          `Plugin poll ${parsed.pluginId}/${parsed.name}: expected array of signals, got ${typeof signals}`,
        );
        return;
      }

      const validEvents: GlobalEvent[] = [];
      let droppedCount = 0;

      for (let i = 0; i < signals.length; i++) {
        if (this.destroyed) return;
        try {
          const signal = signals[i];
          if (!signal || typeof signal !== 'object') {
            droppedCount += 1;
            continue;
          }
          const candidate = parsed.normalizeFn
            ? parsed.normalizeFn(signal)
            : this.normalizePluginSignal(parsed, signal);
          if (candidate == null) {
            droppedCount += 1;
            continue;
          }
          const validated = this.validateAndNamespacePluginEvent(parsed, candidate, index);
          if (!validated) {
            droppedCount += 1;
            continue;
          }
          validEvents.push(validated);
        } catch (err) {
          droppedCount += 1;
          this.logger.warn(
            `Plugin signal normalization failed (${parsed.pluginId}/${parsed.name}): ${formatUnknownError(err)}`,
          );
        }
      }

      if (droppedCount > 0) {
        this.logger.warn(
          `Plugin poll ${parsed.pluginId}/${parsed.name}: dropped ${droppedCount}/${signals.length} malformed or unlocated signal(s)`,
        );
      }

      const { reconciled: reconciledEvents } = this.reconcileEventBatch(validEvents);
      for (const event of reconciledEvents) {
        if (this.destroyed) return;
        try {
          await this.processEvents([event]);
        } catch (eventErr) {
          this.logger.warn(
            `Plugin event processing failed (${parsed.pluginId}/${parsed.name}, id=${event.id}): ${formatUnknownError(eventErr)}`,
          );
        }
      }

      this.logger.debug(
        `Plugin poll ${parsed.pluginId}/${parsed.name}: ${validEvents.length} events`,
      );
    } catch (err) {
      if (this.destroyed) return;
      if (err === timeoutSentinel) {
        this.logger.warn(
          `Plugin poll timed out after ${timeoutMs}ms (${parsed.pluginId}/${parsed.name})`,
        );
        return;
      }
      this.logger.error(
        `Plugin poll error (${parsed.pluginId}/${parsed.name}): ${formatUnknownError(err)}`,
      );
    } finally {
      this.pluginAbortControllers.delete(abortController);
      this.pluginInFlight.delete(index);
    }
  }

  private normalizePluginSignal(
    parsed: ParsedPluginRegistration,
    signal: ExternalSignal,
  ): GlobalEvent | null {
    if (!signal || typeof signal !== 'object') return null;
    const coords = signal.metadata?.['coordinates'] as
      | { latitude?: number; longitude?: number }
      | undefined;
    const lat = coords?.latitude;
    const lng = coords?.longitude;
    if (
      typeof lat !== 'number' ||
      !Number.isFinite(lat) ||
      lat < -90 ||
      lat > 90 ||
      typeof lng !== 'number' ||
      !Number.isFinite(lng) ||
      lng < -180 ||
      lng > 180
    ) {
      return null;
    }

    const rawCat = signal.metadata?.['category'];
    let category: EventCategory;
    if (typeof rawCat === 'string' && CORE_EVENT_CATEGORY_SET.has(rawCat as EventCategory)) {
      category = rawCat as EventCategory;
    } else if (
      typeof signal.domain === 'string' &&
      CORE_EVENT_CATEGORY_SET.has(signal.domain as EventCategory)
    ) {
      category = signal.domain as EventCategory;
    } else if (signal.domain === 'market') {
      category = 'economic';
    } else {
      category = 'political';
    }

    const rawProvenance = signal.metadata?.['provenance'];

    const magnitude =
      typeof signal.magnitude === 'number' && Number.isFinite(signal.magnitude)
        ? Math.min(1, Math.max(0, signal.magnitude))
        : 0;
    const title = typeof signal.title === 'string' ? signal.title : '';
    const description = typeof signal.description === 'string' ? signal.description : undefined;
    const label =
      (typeof signal.metadata?.['place'] === 'string' && signal.metadata['place'].trim()) ||
      `${Math.abs(lat).toFixed(1)}°${lat >= 0 ? 'N' : 'S'} ${Math.abs(lng).toFixed(1)}°${lng >= 0 ? 'E' : 'W'}`;
    const rawCountryCode = signal.metadata?.['countryCode'];
    const countryCode =
      typeof rawCountryCode === 'string' && /^[A-Za-z]{2}$/.test(rawCountryCode.trim())
        ? rawCountryCode.trim().toUpperCase()
        : undefined;
    const rawRegion = signal.metadata?.['region'];
    const region = typeof rawRegion === 'string' && rawRegion.trim() ? rawRegion.trim() : undefined;
    return {
      id: typeof signal.id === 'string' ? signal.id : '',
      source:
        typeof signal.source === 'string' && signal.source.trim() ? signal.source : parsed.name,
      category,
      severity: this.magnitudeSeverity(magnitude),
      title,
      description: this.getEventDescription(description, title, parsed.name),
      timestamp: typeof signal.timestamp === 'string' ? signal.timestamp : '',
      location: {
        lat,
        lng,
        label,
        ...(countryCode ? { countryCode } : {}),
        ...(region ? { region } : {}),
      },
      magnitude,
      metadata:
        signal.metadata && typeof signal.metadata === 'object' && !Array.isArray(signal.metadata)
          ? { ...signal.metadata }
          : {},
      expiresAt: new Date(Date.now() + DEFAULT_EVENT_TTL_MS).toISOString(),
      ...(rawProvenance !== undefined ? { provenance: rawProvenance as TelemetryProvenance } : {}),
    };
  }

  private validateAndNamespacePluginEvent(
    parsed: ParsedPluginRegistration,
    event: GlobalEvent,
    index: number,
  ): GlobalEvent | null {
    if (!event || typeof event !== 'object') return null;
    const rawId = event.id;
    const rawTitle = event.title;
    const rawTimestamp = event.timestamp;
    const rawCategory = event.category;
    const rawLoc = event.location;
    const rawSource = event.source;
    const rawDescription = event.description;
    const rawMagnitude = event.magnitude;
    const rawSeverity = event.severity;
    const rawExpiresAt = event.expiresAt;
    const rawMeta = event.metadata;
    const rawProvenance = event.provenance;

    if (typeof rawId !== 'string' || !rawId.trim()) return null;
    if (typeof rawTitle !== 'string' || !rawTitle.trim()) return null;
    if (typeof rawTimestamp !== 'string' || !Number.isFinite(Date.parse(rawTimestamp))) {
      return null;
    }
    if (
      typeof rawCategory !== 'string' ||
      !CORE_EVENT_CATEGORY_SET.has(rawCategory as EventCategory)
    ) {
      return null;
    }
    const category = rawCategory as EventCategory;

    if (!rawLoc || typeof rawLoc !== 'object') {
      return null;
    }
    const lat = rawLoc.lat;
    const lng = rawLoc.lng;
    const rawLocLabel = rawLoc.label;
    const rawCountryCode = rawLoc.countryCode;
    const rawRegion = rawLoc.region;
    if (
      typeof lat !== 'number' ||
      !Number.isFinite(lat) ||
      lat < -90 ||
      lat > 90 ||
      typeof lng !== 'number' ||
      !Number.isFinite(lng) ||
      lng < -180 ||
      lng > 180
    ) {
      return null;
    }

    const source =
      typeof rawSource === 'string' && rawSource.trim() ? rawSource.trim() : parsed.name;
    const title = rawTitle.trim();
    const description = this.getEventDescription(
      typeof rawDescription === 'string' ? rawDescription : undefined,
      title,
      source,
    );
    const magnitude =
      typeof rawMagnitude === 'number' && Number.isFinite(rawMagnitude)
        ? Math.min(1, Math.max(0, rawMagnitude))
        : 0;
    const severity = VALID_EVENT_SEVERITIES.has(rawSeverity)
      ? rawSeverity
      : this.magnitudeSeverity(magnitude);
    const expiresAt =
      typeof rawExpiresAt === 'string' && Number.isFinite(Date.parse(rawExpiresAt))
        ? rawExpiresAt
        : new Date(Date.now() + DEFAULT_EVENT_TTL_MS).toISOString();

    const label =
      (typeof rawLocLabel === 'string' && rawLocLabel.trim()) ||
      `${Math.abs(lat).toFixed(1)}°${lat >= 0 ? 'N' : 'S'} ${Math.abs(lng).toFixed(1)}°${lng >= 0 ? 'E' : 'W'}`;
    const location: GeoLocation = {
      lat,
      lng,
      label,
      ...(typeof rawCountryCode === 'string' ? { countryCode: rawCountryCode } : {}),
      ...(typeof rawRegion === 'string' ? { region: rawRegion } : {}),
    };

    const namespaceKey = this.pluginNamespaceKeys.get(index) ?? parsed.namespaceBase;
    const namespacedId = `${namespaceKey}:${rawId}`;
    const existingMeta =
      rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta) ? rawMeta : {};
    let parsedMeta: unknown;
    try {
      parsedMeta = JSON.parse(JSON.stringify(existingMeta));
    } catch (err) {
      this.logger.warn(
        `Plugin signal metadata is not JSON-serializable (${parsed.pluginId}/${parsed.name}, id=${rawId}): ${formatUnknownError(err)}`,
      );
      return null;
    }
    if (!parsedMeta || typeof parsedMeta !== 'object' || Array.isArray(parsedMeta)) {
      this.logger.warn(
        `Plugin signal metadata must serialize to a JSON object (${parsed.pluginId}/${parsed.name}, id=${rawId})`,
      );
      return null;
    }
    const serializedMeta = parsedMeta as Record<string, unknown>;
    const incomingSourceEventId = serializedMeta['sourceEventId'];
    const metadata: Record<string, unknown> = {
      ...serializedMeta,
      ...(incomingSourceEventId !== undefined && incomingSourceEventId !== rawId
        ? { pluginSourceEventId: incomingSourceEventId }
        : {}),
      sourceEventId: rawId,
      pluginId: parsed.pluginId,
    };

    let validatedProvenance: TelemetryProvenance | undefined;
    if (rawProvenance !== undefined) {
      const provResult = validateTelemetryProvenance(rawProvenance);
      if (!provResult.ok) {
        this.logger.warn(
          `Plugin signal provenance is invalid (${parsed.pluginId}/${parsed.name}, id=${rawId}): ${provResult.error}`,
        );
        return null;
      }
      validatedProvenance = provResult.value;
    }

    const result: GlobalEvent = {
      id: namespacedId,
      source,
      category,
      severity,
      title,
      description,
      timestamp: new Date(rawTimestamp).toISOString(),
      location,
      magnitude,
      metadata,
      expiresAt,
      ...(validatedProvenance ? { provenance: validatedProvenance } : {}),
    };
    try {
      JSON.stringify(result);
    } catch (err) {
      this.logger.warn(
        `Plugin signal event is not JSON-serializable (${parsed.pluginId}/${parsed.name}, id=${rawId}): ${formatUnknownError(err)}`,
      );
      return null;
    }
    return result;
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    this.initialPollTimeouts.forEach((timeout) => {
      clearTimeout(timeout);
    });
    this.initialPollTimeouts = [];
    if (this.rssInterval) clearInterval(this.rssInterval);
    if (this.coingeckoInterval) clearInterval(this.coingeckoInterval);
    if (this.usgsInterval) clearInterval(this.usgsInterval);
    if (this.gdeltInterval) clearInterval(this.gdeltInterval);
    if (this.acledInterval) clearInterval(this.acledInterval);
    if (this.gdacsInterval) clearInterval(this.gdacsInterval);
    if (this.eonetInterval) clearInterval(this.eonetInterval);
    if (this.gfwInterval) clearInterval(this.gfwInterval);
    if (this.weatherInterval) clearInterval(this.weatherInterval);
    if (this.nwsInterval) clearInterval(this.nwsInterval);
    if (this.foldOutboxInterval) {
      clearInterval(this.foldOutboxInterval);
      this.foldOutboxInterval = null;
    }
    this.pluginPollTimeouts.forEach((handle) => {
      clearTimeout(handle);
    });
    this.pluginPollTimeouts.clear();
    this.pluginFetchTimeouts.forEach((handle) => {
      clearTimeout(handle);
    });
    this.pluginFetchTimeouts.clear();
    this.pluginAbortControllers.forEach((controller) => {
      controller.abort();
    });
    this.pluginAbortControllers.clear();
    const disposedAdapters = new Set<object>();
    if (Array.isArray(this.pluginSignalAdapters)) {
      for (let i = 0; i < this.pluginSignalAdapters.length; i++) {
        try {
          const reg = this.pluginSignalAdapters[i];
          if (!reg || typeof reg !== 'object') continue;
          const adapter = reg.adapter;
          if (!adapter || typeof adapter !== 'object' || disposedAdapters.has(adapter)) continue;
          disposedAdapters.add(adapter);
          adapter.dispose?.();
        } catch (err) {
          this.logger.warn(
            `Adapter dispose failed at index ${i}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
    this.pluginNamespaceKeys.clear();
    this.pluginInFlight.clear();
    this.pluginAvailabilityState.clear();
    this.foldOffRecoveryCursor.clear();
    this.pluginInitialized = false;
    this.parsedPluginRegistrations = [];
    this.subject.complete();
    this.logger.log('Global event aggregation stopped');
  }

  private scheduleInitialPoll(task: () => void, delayMs: number): void {
    const timeout = setTimeout(task, delayMs);
    timeout.unref?.();
    this.initialPollTimeouts.push(timeout);
  }

  // ---------------------------------------------------------------------------
  // Polling
  // ---------------------------------------------------------------------------

  private async pollUsgs(): Promise<void> {
    try {
      const now = new Date();
      const signals = await this.usgs.fetchSignals({
        keywords: [],
        startDate: new Date(now.getTime() - 6 * 60 * 60 * 1000).toISOString(),
        endDate: now.toISOString(),
      });

      const events = signals
        .map((s) => this.normalizeUsgs(s))
        .filter((e): e is GlobalEvent => e !== null);

      await this.processEvents(events);
      this.logger.debug(`USGS poll: ${events.length} events`);
    } catch (err) {
      this.logger.error(`USGS poll error: ${err}`);
    }
  }

  private async pollGdelt(): Promise<void> {
    try {
      const now = new Date();
      const signals = await this.gdelt.fetchSignals({
        keywords: ['conflict', 'crisis', 'disaster', 'protest', 'election'],
        startDate: new Date(now.getTime() - 6 * 60 * 60 * 1000).toISOString(),
        endDate: now.toISOString(),
      });

      const events = signals
        .map((s) => this.normalizeGdelt(s))
        .filter((e): e is GlobalEvent => e !== null);

      await this.processEvents(events);
      this.logger.debug(`GDELT poll: ${events.length} events`);
    } catch (err) {
      this.logger.error(`GDELT poll error: ${err}`);
    }
  }

  private async pollAcled(): Promise<void> {
    try {
      const now = new Date();
      const signals = await this.acled.fetchSignals({
        keywords: [],
        startDate: new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString(),
        endDate: now.toISOString(),
      });

      const events = signals
        .map((s) => this.normalizeAcled(s))
        .filter((e): e is GlobalEvent => e !== null);

      await this.processEvents(events);
      this.logger.debug(`ACLED poll: ${events.length} events`);
    } catch (err) {
      this.logger.error(`ACLED poll error: ${err}`);
    }
  }

  private async pollRss(): Promise<void> {
    try {
      // Only poll tier-1 feeds for the world map (most important ~15 feeds)
      const tier1Feeds = this.rssFeeds.filter((feed) => feed.tier === 1);
      const events: GlobalEvent[] = [];
      const now = new Date();

      // Fetch in batches of 5 to avoid overwhelming
      for (let i = 0; i < tier1Feeds.length; i += 5) {
        const batch = tier1Feeds.slice(i, i + 5);
        const results = await Promise.allSettled(
          batch.map(async (feed) => {
            try {
              // Conditional fetch: send the validators from last time so an
              // unchanged feed costs a ~200-byte 304 instead of a full
              // re-download. `parseURL` sent no user-agent at all and always
              // refetched in full, which is the behaviour publishers block.
              const cached = this.feedValidators.get(feed.url);
              const result = await conditionalFeedFetch(feed.url, cached?.validators ?? {});

              if (result.status === 'not-modified') {
                // Reuse what we parsed last time — same items, no work, no bytes.
                return { feed, items: cached?.items ?? [] };
              }
              if (result.status === 'rate-limited') {
                this.logger.warn(
                  `RSS poll: ${feed.name} asked us to back off` +
                    (result.retryAfterMs ? ` for ${Math.round(result.retryAfterMs / 1000)}s` : ''),
                );
                return { feed, items: [] };
              }
              if (result.status === 'error') {
                // Previously swallowed entirely, so a permanently dead feed
                // looked identical to one with no recent items.
                this.logger.debug(`RSS poll: ${feed.name} failed — ${result.detail}`);
                return { feed, items: [] };
              }

              const Parser = (await import('rss-parser')).default;
              const parser = new Parser({ timeout: 10000 });
              const parsed = await parser.parseString(result.body);
              const items = (parsed.items ?? []) as PolledFeedItem[];
              this.feedValidators.set(feed.url, { validators: result.validators, items });
              return { feed, items };
            } catch (err) {
              this.logger.debug(`RSS poll: ${feed.name} parse failed — ${err}`);
              return { feed, items: [] };
            }
          }),
        );

        for (const result of results) {
          if (result.status !== 'fulfilled') continue;
          const { feed, items } = result.value;

          // Keep items from the last 24h. A 2h window dropped almost everything
          // — many feeds (e.g. NPR politics) had zero items that fresh at poll
          // time, which starved the political and media categories even though
          // the feeds themselves were fine.
          const cutoff = now.getTime() - RSS_MAX_AGE_MS;

          // Resolve each item's publication time: pubDate, else a date embedded
          // in the article URL, else "now" (undated items are assumed recent,
          // not dropped). Sort by that BEFORE taking the top 5 — some feeds
          // (CGTN) are not newest-first, and slicing the raw order was
          // silently discarding their fresh items in favor of stale ones.
          const dated = items
            .map((item) => {
              const parsed = item.pubDate ? new Date(item.pubDate).getTime() : Number.NaN;
              if (Number.isFinite(parsed)) {
                return { item, time: parsed };
              }
              const urlDate = dateFromUrl(item.link)?.getTime();
              if (urlDate !== undefined && Number.isFinite(urlDate)) {
                return { item, time: urlDate };
              }
              const undatedKey = `${feed.name}:${item.link ?? decodeEntities(item.title ?? 'Untitled')}`;
              let firstSeen = this.rssUndatedFirstSeen.get(undatedKey);
              if (firstSeen === undefined) {
                firstSeen = now.getTime();
                if (this.rssUndatedFirstSeen.size >= 2_000) {
                  const oldestKey = this.rssUndatedFirstSeen.keys().next().value;
                  if (oldestKey !== undefined) this.rssUndatedFirstSeen.delete(oldestKey);
                }
                this.rssUndatedFirstSeen.set(undatedKey, firstSeen);
              }
              return { item, time: firstSeen };
            })
            .sort((a, b) => b.time - a.time);

          // Max 5 per feed, newest first, within the 24h window.
          const fresh = dated.filter(({ time }) => time >= cutoff).slice(0, 5);

          // Domestic-language feeds (RIA Novosti, IRNA, ...): translate the
          // headlines so they geocode and cluster with the rest of the feed.
          // Originals are kept in metadata; a failed translation keeps the
          // original text visibly untranslated rather than dropping the item.
          //
          // Bodies are translated too: the description feeds framing and
          // propaganda analysis and the /perspectives divergence view, all of
          // which were previously reading a Russian or Persian snippet while
          // the title beside it was English.
          let translations: Array<string | null> = fresh.map(() => null);
          let bodyTranslations: Array<string | null> = fresh.map(() => null);
          if (feed.language !== 'en' && this.translator?.available) {
            const rawBodies = fresh.map(({ item }) => rssSnippet(item) ?? '');
            const [titleResults, bodyResults] = await Promise.all([
              this.translator.translateTexts(
                fresh.map(({ item }) => item.title ?? 'Untitled'),
                feed.language,
                'headline',
              ),
              // Only spend on items that actually carry a body.
              rawBodies.some((body) => body.length > 0)
                ? this.translator.translateTexts(rawBodies, feed.language, 'body')
                : Promise.resolve(rawBodies.map(() => null)),
            ]);
            translations = titleResults;
            bodyTranslations = bodyResults;
          }

          for (let itemIdx = 0; itemIdx < fresh.length; itemIdx++) {
            const entry = fresh[itemIdx];
            if (!entry) continue;
            const { item, time: itemTime } = entry;

            const originalTitle = decodeEntities(item.title ?? 'Untitled');
            const translatedTitle = translations[itemIdx] ?? null;
            const title = translatedTitle ?? originalTitle;
            // Keyed on the ORIGINAL title so the id is stable whether or not
            // translation succeeded on a given poll.
            const id = `rss-${feed.name}-${originalTitle.slice(0, 50).replace(/\W/g, '-').toLowerCase()}`;

            // Prefer a country named in the headline, so world-news lands on the
            // map instead of the "global" placeholder; else the feed's region.
            const geo = geocodeFromText(title);
            const region = geo ? 'geocoded' : (feed.region ?? 'global');
            const centroid = geo
              ? { lat: geo.lat, lng: geo.lng }
              : (REGION_CENTROIDS[feed.region ?? 'global'] ??
                REGION_CENTROIDS['global'] ?? { lat: 20, lng: 0 });

            // Classify category from feed category
            let category: EventCategory = 'media';
            if (
              [
                'us_politics',
                'europe',
                'middle_east',
                'africa',
                'latin_america',
                'asia_pacific',
              ].includes(feed.category)
            ) {
              category = 'political';
            } else if (['finance', 'crypto', 'energy'].includes(feed.category)) {
              category = 'economic';
            } else if (['science_health'].includes(feed.category)) {
              category = 'environmental';
            }

            // Deterministic de-overlap jitter derived from the event id, so a
            // given event renders at a STABLE position (region-anchored) rather
            // than jumping around the map on every reload. The hash MUST be
            // abs()ed: `(h*31+c)|0` goes negative, and a negative modulo made
            // the jitter range asymmetric (down to -12°/-18°), dropping e.g. a
            // Jordan-geocoded story into the Sudanese desert.
            let h = 0;
            for (let ci = 0; ci < id.length; ci++) h = (h * 31 + id.charCodeAt(ci)) | 0;
            const jitterLat = ((Math.abs(h) % 1000) / 1000 - 0.5) * 8;
            const jitterLng = ((Math.abs(h >> 10) % 1000) / 1000 - 0.5) * 12;

            events.push({
              id,
              source: `RSS:${feed.name}`,
              category,
              severity: feed.tier === 1 ? 'medium' : 'low',
              title,
              description: this.getEventDescription(
                bodyTranslations[itemIdx] ?? rssSnippet(item),
                title,
                `RSS:${feed.name}`,
              ),
              timestamp: new Date(itemTime).toISOString(),
              location: {
                lat: centroid.lat + jitterLat,
                lng: centroid.lng + jitterLng,
                label: geo ? geo.label : humanizeRegion(feed.region ?? 'Global'),
                region,
                ...(geo ? { countryCode: geo.code } : {}),
              },
              magnitude: feed.tier === 1 ? 0.5 : 0.3,
              metadata: {
                feedName: feed.name,
                feedCategory: feed.category,
                feedTier: feed.tier,
                // Provenance: state-media vs public-broadcaster vs independent.
                // Never dropped — comparing what state outlets say against
                // everyone else IS the narrative signal.
                feedOwnership: feed.ownership ?? 'independent',
                ...(feed.audience ? { feedAudience: feed.audience } : {}),
                // Translation provenance: a translated headline is marked as
                // such with the original alongside — never silently swapped.
                ...(feed.language !== 'en'
                  ? {
                      originalLanguage: feed.language,
                      originalTitle,
                      translated: translatedTitle !== null,
                      bodyTranslated: bodyTranslations[itemIdx] !== null,
                    }
                  : {}),
                link: item.link,
              },
              expiresAt: new Date(Date.now() + DEFAULT_EVENT_TTL_MS).toISOString(),
            });
          }
        }
      }

      await this.processEvents(events);
      this.logger.debug(`RSS poll: ${events.length} events from ${tier1Feeds.length} tier-1 feeds`);
    } catch (err) {
      this.logger.error(`RSS poll error: ${err}`);
    }
  }

  private async pollCoingecko(): Promise<void> {
    try {
      const now = new Date();
      const signals = await this.coingecko.fetchSignals({
        keywords: [],
        startDate: new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString(),
        endDate: now.toISOString(),
      });

      // CoinGecko signals are global market data — create events for significant movers
      const events: GlobalEvent[] = signals
        .filter((s) => s.magnitude >= 0.3) // Only significant moves
        .map((s) => {
          const priceChange =
            (s.metadata?.['price_change_percentage_24h'] as number) ??
            (s.metadata?.['price_change_24h'] as number) ??
            0;
          const direction = priceChange >= 0 ? 'up' : 'down';
          const symbol = (s.metadata?.['symbol'] as string)?.toUpperCase() ?? '???';
          const isTrending = Number((s.metadata?.['trending_score'] as number) ?? 0) > 0;
          const title =
            isTrending && priceChange === 0
              ? `[Trending] ${symbol}`
              : `${symbol} ${direction} ${Math.abs(priceChange).toFixed(1)}% in 24h`;

          return {
            id: `coingecko-${s.id}`,
            source: 'CoinGecko',
            category: 'economic' as EventCategory,
            severity: (s.magnitude >= 0.7
              ? 'high'
              : s.magnitude >= 0.5
                ? 'medium'
                : 'low') as EventSeverity,
            title,
            description: this.getEventDescription(s.description, title, 'CoinGecko'),
            timestamp: s.timestamp,
            location: { lat: 20, lng: 0, label: 'Global', region: 'global' }, // Crypto is global
            magnitude: s.magnitude,
            metadata: s.metadata,
            expiresAt: new Date(Date.now() + DEFAULT_EVENT_TTL_MS).toISOString(),
          };
        });

      await this.processEvents(events);
      this.logger.debug(`CoinGecko poll: ${events.length} events`);
    } catch (err) {
      this.logger.error(`CoinGecko poll error: ${err}`);
    }
  }

  private async pollGdacs(): Promise<void> {
    try {
      const now = new Date();
      const signals = await this.gdacs.fetchSignals({
        keywords: [],
        startDate: new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString(),
        endDate: now.toISOString(),
      });

      const events = signals
        .map((s) => this.normalizeGdacs(s))
        .filter((e): e is GlobalEvent => e !== null);

      await this.processEvents(events);
      this.logger.debug(`GDACS poll: ${events.length} events`);
    } catch (err) {
      this.logger.error(`GDACS poll error: ${err}`);
    }
  }

  private async pollEonet(): Promise<void> {
    try {
      const signals = await this.eonet.fetchSignals();
      const events = signals
        .map((s) => this.normalizeEonet(s))
        .filter((e): e is GlobalEvent => e !== null);
      await this.processEvents(events);
      this.logger.debug(`EONET poll: ${events.length} events`);
    } catch (err) {
      this.logger.error(`EONET poll error: ${err}`);
    }
  }

  /** Whether the maritime (GFW) layer is active — surfaced by /capabilities. */
  get maritimeAvailable(): boolean {
    return this.gfw.available;
  }

  private async pollGfw(): Promise<void> {
    try {
      const signals = await this.gfw.fetchSignals();
      const events = signals
        .map((s) => this.normalizeMaritime(s))
        .filter((e): e is GlobalEvent => e !== null);
      await this.processEvents(events);
      this.logger.debug(`GFW maritime poll: ${events.length} events`);
    } catch (err) {
      this.logger.error(`GFW maritime poll error: ${err}`);
    }
  }

  private async pollWeather(): Promise<void> {
    try {
      const signals = await this.weather.fetchSignals();
      const events = signals
        .map((s) => this.normalizeWeather(s))
        .filter((e): e is GlobalEvent => e !== null);
      await this.processEvents(events);
      this.logger.debug(`Open-Meteo weather poll: ${events.length} severe conditions`);
    } catch (err) {
      this.logger.error(`Open-Meteo weather poll error: ${err}`);
    }
  }

  private async pollNws(): Promise<void> {
    try {
      const signals = await this.nws.fetchSignals();
      const events = signals
        .map((s) => this.normalizeNws(s))
        .filter((e): e is GlobalEvent => e !== null);
      await this.processEvents(events);
      this.logger.debug(`NWS poll: ${events.length} events`);
    } catch (err) {
      this.logger.error(`NWS poll error: ${err}`);
    }
  }

  // ---------------------------------------------------------------------------
  // Processing
  // ---------------------------------------------------------------------------

  private supportsRevisionUpdates(event: GlobalEvent): boolean {
    return isRevisionAwareEvent(event);
  }

  private reconcileEventBatch(events: GlobalEvent[]): {
    reconciled: GlobalEvent[];
    droppedDuplicates: number;
  } {
    const batchById = new Map<string, GlobalEvent>();
    let droppedDuplicates = 0;
    for (const event of events) {
      const normalizedEvent = this.sanitizeEvent(event);
      const prevInBatch = batchById.get(normalizedEvent.id);
      if (!prevInBatch) {
        batchById.set(normalizedEvent.id, normalizedEvent);
        continue;
      }
      droppedDuplicates += 1;
      if (shouldAcceptEventRevision(prevInBatch, normalizedEvent, true)) {
        batchById.set(normalizedEvent.id, normalizedEvent);
      }
    }
    return { reconciled: Array.from(batchById.values()), droppedDuplicates };
  }

  private markLocallyBroadcast(eventId: string, revisionSeq: number): void {
    const prev = this.locallyBroadcastSeq.get(eventId) ?? 0;
    if (revisionSeq > prev) {
      if (this.locallyBroadcastSeq.has(eventId)) {
        this.locallyBroadcastSeq.delete(eventId);
      }
      this.locallyBroadcastSeq.set(eventId, revisionSeq);
      if (this.locallyBroadcastSeq.size > MAX_CONTENT_SIGNATURES) {
        const oldest = this.locallyBroadcastSeq.keys().next().value;
        if (oldest !== undefined) {
          this.locallyBroadcastSeq.delete(oldest);
        }
      }
    }
  }

  private shouldBroadcastForReplica(
    eventId: string,
    durableSeq: number,
    lifecycle: {
      contentPersistedAtMs?: number;
      contentPersistedHrNs?: bigint;
    } | null,
  ): boolean {
    if ((this.locallyBroadcastSeq.get(eventId) ?? 0) >= durableSeq) return false;
    if (lifecycle?.contentPersistedAtMs === undefined) return false;
    if (lifecycle.contentPersistedAtMs > this.processStartedAtMs) return true;
    return (
      lifecycle.contentPersistedAtMs === this.processStartedAtMs &&
      lifecycle.contentPersistedHrNs !== undefined &&
      lifecycle.contentPersistedHrNs > this.processStartedHrNs
    );
  }

  private async ensureFoldJournalInitialized(): Promise<boolean> {
    if (!this.foldJournal) return false;
    if (this.foldJournal.enabled) return true;
    if (typeof this.foldJournal.tryInitialize === 'function') {
      try {
        await Promise.resolve(this.foldJournal.tryInitialize());
      } catch (err) {
        this.logger.warn(`Fold journal retry initialization failed: ${err}`);
      }
    }
    return Boolean(this.foldJournal.enabled);
  }

  private withRevisionSeq(event: GlobalEvent, revisionSeq: number): GlobalEvent {
    return typeof revisionSeq === 'number' && Number.isInteger(revisionSeq) && revisionSeq >= 1
      ? { ...event, revisionSeq }
      : event;
  }

  private hasOutboxReadCapability(): boolean {
    return (
      typeof this.eventRepo?.getPendingFoldOutboxRows === 'function' ||
      typeof this.eventRepo?.getPendingFoldOutboxIndex === 'function' ||
      typeof this.eventRepo?.getFoldOutboxRowsByKeys === 'function' ||
      typeof this.eventRepo?.getFoldOutboxIndexByKeys === 'function'
    );
  }

  private isOutboxRetryDeferred(nextAttemptAt?: Date | string | null): boolean {
    if (!nextAttemptAt) return false;
    const ms =
      nextAttemptAt instanceof Date ? nextAttemptAt.getTime() : Date.parse(String(nextAttemptAt));
    return Number.isFinite(ms) && ms > Date.now();
  }

  /**
   * Sweep durable outbox rows whose Fold publication is pending or whose live
   * commit marker needs reconciliation, with per-event error isolation and backoff.
   */
  async drainPendingFoldOutbox(
    limit = 50,
  ): Promise<{ drainedEvents: number; publishedRevisions: number }> {
    if (this.destroyed || this.foldOutboxSweepInFlight) {
      return { drainedEvents: 0, publishedRevisions: 0 };
    }
    this.foldOutboxSweepInFlight = true;
    let drainedEvents = 0;
    let publishedRevisions = 0;
    try {
      if (!(await this.ensureFoldJournalInitialized())) {
        await this.reconcilePendingLiveCommitsWithoutFold(limit);
        return { drainedEvents: 0, publishedRevisions: 0 };
      }
      if (this.destroyed || typeof this.eventRepo?.listPendingFoldOutboxEventIds !== 'function') {
        return { drainedEvents: 0, publishedRevisions: 0 };
      }
      const eventIds = await this.eventRepo.listPendingFoldOutboxEventIds(limit);
      for (const eventId of eventIds) {
        if (this.destroyed || !this.foldJournal?.enabled) break;
        try {
          await this.withIngestLock(eventId, async () => {
            if (this.destroyed || !this.foldJournal?.enabled) return;
            const res = await this.drainPendingFoldRevisionsDetailed(
              eventId,
              Number.MAX_SAFE_INTEGER,
              undefined,
              { respectBackoff: true },
            );
            if (res.publishedCount > 0) {
              drainedEvents += 1;
              publishedRevisions += res.publishedCount;
            }
            const seenEntry = this.seen.get(eventId);
            if (seenEntry && res.highestSeq > seenEntry.foldPublishedSeq) {
              seenEntry.foldPublishedSeq = res.highestSeq;
            }
          });
        } catch (err) {
          this.logger.warn(`Fold outbox drain failed for ${eventId}: ${err}`);
          await this.eventRepo.deferFoldOutboxRetry?.(eventId).catch(() => undefined);
        }
      }
    } catch (err) {
      this.logger.warn(`Fold outbox recovery sweep failed: ${err}`);
    } finally {
      this.foldOutboxSweepInFlight = false;
    }
    return { drainedEvents, publishedRevisions };
  }

  private async reconcilePendingLiveCommitsWithoutFold(limit: number): Promise<void> {
    if (this.destroyed || typeof this.eventRepo?.listPendingFoldOutboxEventIds !== 'function') {
      return;
    }
    try {
      const eventIds = await this.eventRepo.listPendingFoldOutboxEventIds(limit);
      for (const eventId of eventIds) {
        if (this.destroyed) break;
        try {
          await this.withIngestLock(eventId, async () => {
            if (this.destroyed) return;
            const useLease = typeof this.eventRepo?.acquireFoldDrainLease === 'function';
            let lease: { owner: string; epoch: number; expiresAt?: number } | null = null;
            if (useLease) {
              const acquired = await this.eventRepo!.acquireFoldDrainLease!(eventId);
              if (acquired === 'missing') {
                await this.eventRepo
                  ?.repairOrDeferMissingLedgerOutbox?.(eventId)
                  .catch(() => undefined);
                return;
              }
              if (!acquired) return;
              lease = acquired;
            }
            try {
              const lifecycle = await this.eventRepo?.getLifecycleState?.(eventId, {
                includeSnapshots: false,
              });
              if (!lifecycle) return;
              const targetSeq = lifecycle.revisionSeq;
              const publishedFloor = Math.max(
                lifecycle.foldPublishedSeq,
                lifecycle.outboxCompactedThroughSeq ?? 0,
              );
              if (publishedFloor >= targetSeq) {
                this.foldOffRecoveryCursor.delete(eventId);
                return;
              }
              const liveCommittedSeq = lifecycle.liveCommittedSeq ?? 0;
              const baseFloor = Math.max(publishedFloor, Math.max(0, liveCommittedSeq - 1));
              const prevCursor = this.foldOffRecoveryCursor.get(eventId) ?? 0;
              if (prevCursor >= targetSeq) {
                return;
              }
              const setRecoveryCursor = (seq: number): void => {
                if (this.foldOffRecoveryCursor.has(eventId)) {
                  this.foldOffRecoveryCursor.delete(eventId);
                } else if (this.foldOffRecoveryCursor.size >= MAX_FOLD_OFF_CURSOR_ENTRIES) {
                  const oldestKey = this.foldOffRecoveryCursor.keys().next().value;
                  if (oldestKey !== undefined) {
                    this.foldOffRecoveryCursor.delete(oldestKey);
                  }
                }
                this.foldOffRecoveryCursor.set(eventId, seq);
              };
              type RepairRow = {
                outboxKey: string;
                eventId: string;
                seq: number;
                fingerprint: string;
                emitTs: number;
                event: Record<string, unknown>;
                payloadBytes?: number;
                status: 'staging' | 'committed' | 'abandoned';
                attemptCount?: number;
                nextAttemptAt?: Date;
                createdAt?: Date;
              };
              const fetchRepairRows = async (
                afterSeq: number,
                upTo: number,
                rowLimit: number,
              ): Promise<RepairRow[]> => {
                if (typeof this.eventRepo?.getPendingFoldOutboxRows === 'function') {
                  const res = await this.eventRepo.getPendingFoldOutboxRows(eventId, afterSeq, {
                    upToSeq: upTo,
                    limit: rowLimit,
                  });
                  return Array.isArray(res) ? res : [];
                }
                if (
                  typeof this.eventRepo?.getPendingFoldOutboxIndex === 'function' &&
                  typeof this.eventRepo?.getFoldOutboxRowsByKeys === 'function'
                ) {
                  const idx = await this.eventRepo.getPendingFoldOutboxIndex(eventId, afterSeq, {
                    upToSeq: upTo,
                    limit: rowLimit,
                  });
                  const keys = idx
                    .map((r) => r.outboxKey)
                    .filter((k) => typeof k === 'string' && k);
                  if (keys.length > 0) {
                    const res = (await this.eventRepo.getFoldOutboxRowsByKeys(keys)) as RepairRow[];
                    return Array.isArray(res) ? res : [];
                  }
                }
                return [];
              };
              let nextStartSeq =
                prevCursor >= baseFloor && prevCursor < targetSeq ? prevCursor + 1 : baseFloor + 1;
              let lastResolvedSeq = nextStartSeq - 1;
              let lastCheckedSeq = nextStartSeq - 1;
              let stoppedInFlight = false;
              for (
                let page = 0;
                page < MAX_FOLD_OFF_RECOVERY_PAGES && nextStartSeq <= targetSeq && !stoppedInFlight;
                page += 1
              ) {
                const rows = await fetchRepairRows(
                  nextStartSeq - 1,
                  targetSeq,
                  OUTBOX_DRAIN_PAGE_SIZE,
                );
                const rowBySeq = new Map<number, RepairRow>();
                for (const row of rows) {
                  const rowSeq = this.readSafePositiveInt(row?.seq);
                  if (rowSeq !== null && row.eventId === eventId) {
                    rowBySeq.set(rowSeq, row);
                  }
                }
                let pageAdvanced = false;
                for (
                  let expectedNext = nextStartSeq, steps = 0;
                  expectedNext <= targetSeq && steps < OUTBOX_DRAIN_PAGE_SIZE;
                  expectedNext += 1, steps += 1
                ) {
                  lastCheckedSeq = expectedNext;
                  const row = rowBySeq.get(expectedNext);
                  if (!row) {
                    if (typeof this.eventRepo?.reconcileOutboxGap !== 'function') {
                      stoppedInFlight = true;
                      break;
                    }
                    let nextCreatedAt: Date | undefined;
                    for (const [candSeq, candRow] of rowBySeq.entries()) {
                      if (candSeq > expectedNext && candRow.createdAt instanceof Date) {
                        nextCreatedAt = candRow.createdAt;
                        break;
                      }
                    }
                    const gapRes = await this.eventRepo.reconcileOutboxGap(
                      eventId,
                      expectedNext,
                      nextCreatedAt,
                    );
                    if (gapRes === 'in_flight') {
                      stoppedInFlight = true;
                      break;
                    }
                    lastResolvedSeq = expectedNext;
                    pageAdvanced = true;
                    continue;
                  }
                  if (row.status === 'staging') {
                    if (typeof this.eventRepo?.reconcileStagingOutboxRow !== 'function') {
                      stoppedInFlight = true;
                      break;
                    }
                    const recStatus = await this.eventRepo.reconcileStagingOutboxRow(eventId, row);
                    if (recStatus === 'in_flight') {
                      stoppedInFlight = true;
                      break;
                    }
                  }
                  lastResolvedSeq = expectedNext;
                  pageAdvanced = true;
                }
                if (lastResolvedSeq >= baseFloor) {
                  setRecoveryCursor(lastResolvedSeq);
                }
                if (!pageAdvanced || stoppedInFlight) break;
                nextStartSeq = lastResolvedSeq + 1;
              }
              if (targetSeq > lastCheckedSeq) {
                const tipKey = `${eventId}#${targetSeq}`;
                let tipRow: RepairRow | undefined;
                if (typeof this.eventRepo?.getFoldOutboxRowsByKeys === 'function') {
                  const fetchedTip = (await this.eventRepo.getFoldOutboxRowsByKeys([
                    tipKey,
                  ])) as RepairRow[];
                  if (Array.isArray(fetchedTip)) {
                    tipRow = fetchedTip.find(
                      (r) =>
                        r && r.eventId === eventId && this.readSafePositiveInt(r.seq) === targetSeq,
                    );
                  }
                } else if (typeof this.eventRepo?.getPendingFoldOutboxRows === 'function') {
                  const fetchedTip = await fetchRepairRows(targetSeq - 1, targetSeq, 1);
                  tipRow = fetchedTip.find(
                    (r) =>
                      r && r.eventId === eventId && this.readSafePositiveInt(r.seq) === targetSeq,
                  );
                }
                if (tipRow) {
                  if (
                    tipRow.status === 'staging' &&
                    typeof this.eventRepo?.reconcileStagingOutboxRow === 'function'
                  ) {
                    await this.eventRepo.reconcileStagingOutboxRow(eventId, tipRow);
                  }
                } else if (typeof this.eventRepo?.reconcileOutboxGap === 'function') {
                  await this.eventRepo.reconcileOutboxGap(eventId, targetSeq);
                }
              }
            } finally {
              if (lease && typeof this.eventRepo?.releaseFoldDrainLease === 'function') {
                await this.eventRepo.releaseFoldDrainLease(eventId, lease).catch(() => undefined);
              }
            }
          });
        } catch (err) {
          this.logger.warn(`Live-commit repair failed for ${eventId}: ${err}`);
          await this.eventRepo.deferFoldOutboxRetry?.(eventId).catch(() => undefined);
        }
      }
    } catch (err) {
      this.logger.warn(`Live-commit repair sweep failed: ${err}`);
    }
  }

  private async drainPendingFoldRevisions(
    eventId: string,
    upToSeq: number,
    fallback?: {
      event: GlobalEvent;
      seq: number;
      fingerprint: string;
      emitTs: number;
      isRevision: boolean;
    },
  ): Promise<number> {
    const res = await this.drainPendingFoldRevisionsDetailed(eventId, upToSeq, fallback);
    return res.highestSeq;
  }

  private readSafePositiveInt(value: unknown): number | null {
    if (typeof value === 'number') {
      return Number.isSafeInteger(value) && value >= 1 ? value : null;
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
        return Number.isSafeInteger(n) && n >= 1 ? n : null;
      }
      if (
        bsonVal._bsontype === 'Long' &&
        typeof bsonVal.toNumber === 'function' &&
        typeof bsonVal.toString === 'function'
      ) {
        const n = bsonVal.toNumber();
        return Number.isSafeInteger(n) && n >= 1 && String(n) === bsonVal.toString() ? n : null;
      }
    }
    return null;
  }

  private async drainPendingFoldRevisionsDetailed(
    eventId: string,
    upToSeq: number,
    fallback?: {
      event: GlobalEvent;
      seq: number;
      fingerprint: string;
      emitTs: number;
      isRevision: boolean;
    },
    options?: { respectBackoff?: boolean },
  ): Promise<{ highestSeq: number; publishedCount: number }> {
    if (this.destroyed || !(await this.ensureFoldJournalInitialized())) {
      return { highestSeq: 0, publishedCount: 0 };
    }
    const respectBackoff = options?.respectBackoff === true;
    let lease: { owner: string; epoch: number } | null = null;
    let leaseMissingLedger = false;
    const useLease = typeof this.eventRepo?.acquireFoldDrainLease === 'function';
    if (useLease) {
      try {
        const acquired = await this.eventRepo!.acquireFoldDrainLease!(eventId);
        if (acquired === 'missing') {
          leaseMissingLedger = true;
          lease = null;
        } else {
          lease = acquired;
        }
      } catch (err) {
        this.logger.warn(`Failed to acquire Fold drain lease for ${eventId}: ${err}`);
        await this.eventRepo?.deferFoldOutboxRetry?.(eventId).catch(() => undefined);
        return { highestSeq: -1, publishedCount: 0 };
      }
      if (!lease && !leaseMissingLedger) {
        return { highestSeq: -1, publishedCount: 0 };
      }
    }
    let highestPublishedSeq = -1;
    let totalPublishedCount = 0;
    try {
      if (typeof this.eventRepo?.getLifecycleState === 'function') {
        const usePagedOutbox = typeof this.eventRepo.getPendingFoldOutboxRows === 'function';
        let lifecycle: Awaited<ReturnType<NonNullable<EventRepository['getLifecycleState']>>> =
          null;
        try {
          lifecycle = await this.eventRepo.getLifecycleState(
            eventId,
            usePagedOutbox ? { includeSnapshots: false } : undefined,
          );
        } catch (err) {
          this.logger.warn(`Failed to read lifecycle state for Fold drain (${eventId}): ${err}`);
          await this.eventRepo?.deferFoldOutboxRetry?.(eventId).catch(() => undefined);
          return { highestSeq: -1, publishedCount: 0 };
        }
        if (
          !lifecycle &&
          leaseMissingLedger &&
          typeof this.eventRepo.repairOrDeferMissingLedgerOutbox === 'function'
        ) {
          const repairRes = await this.eventRepo.repairOrDeferMissingLedgerOutbox(eventId);
          if (repairRes === 'bootstrapped') {
            const reacquired = await this.eventRepo.acquireFoldDrainLease?.(eventId);
            if (!reacquired || reacquired === 'missing') {
              return { highestSeq: -1, publishedCount: 0 };
            }
            lease = reacquired;
            leaseMissingLedger = false;
            lifecycle = await this.eventRepo.getLifecycleState(
              eventId,
              usePagedOutbox ? { includeSnapshots: false } : undefined,
            );
            if (!lifecycle) {
              return { highestSeq: -1, publishedCount: 0 };
            }
          } else if (repairRes === 'deferred') {
            return { highestSeq: -1, publishedCount: 0 };
          } else if (repairRes === 'cleaned') {
            return { highestSeq: 0, publishedCount: 0 };
          }
        }
        if (lifecycle && leaseMissingLedger) {
          return { highestSeq: -1, publishedCount: 0 };
        }
        if (lifecycle) {
          let publishedSeq = lifecycle.foldPublishedSeq;
          const targetSeq = Math.min(upToSeq, lifecycle.revisionSeq);
          const compactedThrough = lifecycle.outboxCompactedThroughSeq ?? 0;
          const coveredThrough = Math.max(publishedSeq, compactedThrough);
          if (
            coveredThrough > 0 &&
            typeof this.eventRepo.cleanupCoveredFoldOutboxRows === 'function'
          ) {
            try {
              await this.eventRepo.cleanupCoveredFoldOutboxRows(eventId, coveredThrough);
            } catch (err) {
              this.logger.warn(`Failed to clean covered Fold outbox rows for ${eventId}: ${err}`);
              await this.eventRepo.deferFoldOutboxRetry?.(eventId).catch(() => undefined);
              return { highestSeq: -1, publishedCount: 0 };
            }
          }
          const startSeq =
            compactedThrough > publishedSeq ? compactedThrough + 1 : publishedSeq + 1;
          if (targetSeq < startSeq) {
            return { highestSeq: publishedSeq, publishedCount: 0 };
          }
          if (compactedThrough > publishedSeq) {
            this.logger.warn(
              `Fold outbox for ${eventId} compacted through seq ${compactedThrough}; resuming drain at seq ${startSeq}`,
            );
          }

          type OutboxLike = {
            outboxKey?: string;
            eventId?: string;
            seq: number;
            fingerprint: string;
            emitTs: number;
            event: Record<string, unknown>;
            payloadBytes?: number;
            status?: 'staging' | 'committed' | 'abandoned';
            nextAttemptAt?: Date;
            createdAt?: Date;
          };
          const useProjectedIndex =
            usePagedOutbox &&
            typeof this.eventRepo.getPendingFoldOutboxIndex === 'function' &&
            typeof this.eventRepo.getFoldOutboxRowsByKeys === 'function';
          let publishedCount = 0;
          let expectedNext = startSeq;
          let bytesRead = 0;
          let usedFallbackOnce = false;
          let lastEmptyPageRepairedSeq = 0;
          let stopDrain = false;
          while (!stopDrain && expectedNext <= targetSeq && bytesRead < OUTBOX_DRAIN_BYTE_BUDGET) {
            let rows: OutboxLike[];
            let rowsArePersistedOutbox = false;
            let hasMorePages = false;
            if (useProjectedIndex) {
              const indexRows = await this.eventRepo.getPendingFoldOutboxIndex!(
                eventId,
                expectedNext - 1,
                {
                  upToSeq: targetSeq,
                  limit: OUTBOX_DRAIN_PAGE_SIZE,
                },
              );
              const selectedKeys: string[] = [];
              let plannedBytes = bytesRead;
              let expectedSeq = expectedNext;
              let budgetCappedPage = false;
              let stopAfterPage = false;
              let handledProjectedStep = false;
              let gapNeedsReindex = false;
              for (const idxRow of indexRows) {
                const idxSeq = this.readSafePositiveInt(idxRow.seq);
                if (
                  idxSeq === null ||
                  idxRow.eventId !== eventId ||
                  idxRow.outboxKey !== `${eventId}#${idxSeq}` ||
                  (idxRow.status !== 'committed' &&
                    idxRow.status !== 'staging' &&
                    idxRow.status !== 'abandoned')
                ) {
                  this.logger.warn(
                    `Refusing malformed or mismatched outbox index row for ${eventId}#${String(idxRow.seq)}`,
                  );
                  await this.eventRepo
                    .deferFoldOutboxRetry?.(eventId, idxSeq ?? undefined, 5_000)
                    .catch(() => undefined);
                  stopDrain = true;
                  break;
                }
                if (idxSeq < expectedSeq) continue;
                if (idxSeq > targetSeq) {
                  stopAfterPage = true;
                  break;
                }
                if (respectBackoff && this.isOutboxRetryDeferred(idxRow.nextAttemptAt)) {
                  stopAfterPage = true;
                  if (selectedKeys.length === 0) {
                    stopDrain = true;
                  }
                  break;
                }
                if (idxSeq > expectedSeq) {
                  if (selectedKeys.length > 0) {
                    // Drain contiguous in-budget prefix first before reconciling the gap.
                    budgetCappedPage = true;
                    break;
                  }
                  // Reconcile gaps using projected metadata without hydrating post-gap payloads.
                  while (idxSeq > expectedNext) {
                    if (typeof this.eventRepo.reconcileOutboxGap === 'function') {
                      const gapRes = await this.eventRepo.reconcileOutboxGap(
                        eventId,
                        expectedNext,
                        idxRow.createdAt,
                      );
                      if (gapRes === 'repaired_abandoned') {
                        const assertGapFence =
                          lease && typeof this.eventRepo.verifyFoldDrainLease === 'function'
                            ? () =>
                                this.eventRepo!.verifyFoldDrainLease!(eventId, lease!, expectedNext)
                            : undefined;
                        if (assertGapFence && !(await assertGapFence().catch(() => false))) {
                          stopDrain = true;
                          break;
                        }
                        if (
                          !(await this.markFoldRevisionPublished(eventId, expectedNext, {
                            abandoned: true,
                          }))
                        ) {
                          const stillFenced = assertGapFence
                            ? await assertGapFence().catch(() => false)
                            : true;
                          if (stillFenced) {
                            await this.eventRepo
                              .deferFoldOutboxRetry?.(eventId, expectedNext, 5_000)
                              .catch(() => undefined);
                          }
                          stopDrain = true;
                          break;
                        }
                        publishedSeq = expectedNext;
                        highestPublishedSeq = publishedSeq;
                        expectedNext += 1;
                        expectedSeq = expectedNext;
                        handledProjectedStep = true;
                        continue;
                      }
                      if (gapRes === 'repaired_committed') {
                        handledProjectedStep = true;
                        budgetCappedPage = true;
                        gapNeedsReindex = true;
                        break;
                      }
                    }
                    await this.eventRepo
                      .deferFoldOutboxRetry?.(eventId, idxSeq, 5_000)
                      .catch(() => undefined);
                    stopDrain = true;
                    break;
                  }
                  if (stopDrain || gapNeedsReindex) {
                    break;
                  }
                }
                if (idxRow.status === 'abandoned') {
                  if (selectedKeys.length > 0) {
                    // Drain preceding committed rows first so contiguity holds.
                    budgetCappedPage = true;
                    break;
                  }
                  const assertAbandonFence =
                    lease && typeof this.eventRepo.verifyFoldDrainLease === 'function'
                      ? () => this.eventRepo!.verifyFoldDrainLease!(eventId, lease!, idxSeq)
                      : undefined;
                  if (assertAbandonFence && !(await assertAbandonFence().catch(() => false))) {
                    stopDrain = true;
                    break;
                  }
                  if (
                    !(await this.markFoldRevisionPublished(eventId, idxSeq, {
                      abandoned: true,
                    }))
                  ) {
                    const stillFenced = assertAbandonFence
                      ? await assertAbandonFence().catch(() => false)
                      : true;
                    if (stillFenced) {
                      await this.eventRepo
                        .deferFoldOutboxRetry?.(eventId, idxSeq, 5_000)
                        .catch(() => undefined);
                    }
                    stopDrain = true;
                    break;
                  }
                  publishedSeq = idxSeq;
                  highestPublishedSeq = publishedSeq;
                  expectedNext = idxSeq + 1;
                  expectedSeq = idxSeq + 1;
                  handledProjectedStep = true;
                  continue;
                }
                const knownBytes =
                  typeof idxRow.payloadBytes === 'number' && idxRow.payloadBytes > 0
                    ? idxRow.payloadBytes
                    : 0;
                if (knownBytes === 0 && (bytesRead > 0 || selectedKeys.length > 0)) {
                  // Unknown legacy size: stop once anything has already been consumed this drain.
                  stopAfterPage = true;
                  budgetCappedPage = true;
                  break;
                }
                const estBytes = knownBytes;
                if (
                  (bytesRead > 0 || selectedKeys.length > 0) &&
                  plannedBytes + estBytes > OUTBOX_DRAIN_BYTE_BUDGET
                ) {
                  // Permit an oversized singleton only when total drain consumption is zero.
                  stopAfterPage = true;
                  budgetCappedPage = true;
                  break;
                }
                selectedKeys.push(idxRow.outboxKey);
                plannedBytes += estBytes;
                expectedSeq = idxSeq + 1;
                if (knownBytes === 0) {
                  budgetCappedPage = true;
                  break;
                }
                if (plannedBytes >= OUTBOX_DRAIN_BYTE_BUDGET) {
                  budgetCappedPage = true;
                  break;
                }
              }
              if (
                handledProjectedStep &&
                selectedKeys.length === 0 &&
                !stopDrain &&
                !stopAfterPage
              ) {
                if (expectedNext <= targetSeq) {
                  continue;
                }
                break;
              }
              if (selectedKeys.length === 0 && (stopDrain || stopAfterPage)) {
                break;
              }
              rows =
                selectedKeys.length > 0
                  ? await this.eventRepo.getFoldOutboxRowsByKeys!(selectedKeys)
                  : [];
              rowsArePersistedOutbox = true;
              hasMorePages =
                !stopDrain &&
                !stopAfterPage &&
                (budgetCappedPage ||
                  selectedKeys.length < indexRows.length ||
                  indexRows.length >= OUTBOX_DRAIN_PAGE_SIZE);
            } else if (usePagedOutbox) {
              rows = await this.eventRepo.getPendingFoldOutboxRows!(eventId, expectedNext - 1, {
                upToSeq: targetSeq,
                limit: OUTBOX_DRAIN_PAGE_SIZE,
              });
              rowsArePersistedOutbox = true;
              hasMorePages = Array.isArray(rows) && rows.length >= OUTBOX_DRAIN_PAGE_SIZE;
            } else {
              rows = [...lifecycle.revisionSnapshots]
                .map((s) => ({
                  ...s,
                  eventId,
                  status: 'committed' as const,
                }))
                .sort((a, b) => a.seq - b.seq);
              rowsArePersistedOutbox = false;
            }
            if (!Array.isArray(rows)) {
              this.logger.warn(`Refusing non-array outbox lookup result for ${eventId}`);
              await this.eventRepo
                .deferFoldOutboxRetry?.(eventId, expectedNext, 5_000)
                .catch(() => undefined);
              stopDrain = true;
              break;
            }
            const isAbandonedFallback =
              Array.isArray(lifecycle.abandonedSeqs) &&
              Boolean(fallback) &&
              lifecycle.abandonedSeqs.includes(fallback!.seq);
            const isCompactedFallback =
              lifecycle.outboxCompactedThroughSeq !== undefined &&
              Boolean(fallback) &&
              fallback!.seq <= lifecycle.outboxCompactedThroughSeq;
            const fallbackCommittedOk =
              lifecycle.liveCommittedSeq === undefined ||
              lifecycle.liveCommittedSeqPersisted === false ||
              (Boolean(fallback) && lifecycle.liveCommittedSeq >= fallback!.seq);
            const fallbackContentFpOk =
              !lifecycle.contentFingerprint ||
              (Boolean(fallback) &&
                (typeof this.eventRepo.matchesContentFingerprint === 'function'
                  ? this.eventRepo.matchesContentFingerprint(
                      fallback!.event,
                      lifecycle.contentFingerprint,
                    )
                  : fallback!.fingerprint === lifecycle.contentFingerprint));
            const fallbackAllowed = Boolean(
              fallback &&
                lifecycle.liveMatchesLedger === true &&
                fallback.seq === lifecycle.revisionSeq &&
                !isAbandonedFallback &&
                !isCompactedFallback &&
                fallbackCommittedOk &&
                fallbackContentFpOk &&
                (!lifecycle.liveEvent ||
                  this.eventUpdateFingerprint(lifecycle.liveEvent) ===
                    this.eventUpdateFingerprint(fallback.event)),
            );
            if (
              rows.length === 0 &&
              !usedFallbackOnce &&
              fallback &&
              fallbackAllowed &&
              fallback.seq >= expectedNext &&
              fallback.seq <= targetSeq
            ) {
              usedFallbackOnce = true;
              rows = [
                {
                  eventId,
                  seq: fallback.seq,
                  fingerprint: fallback.fingerprint,
                  emitTs: fallback.emitTs,
                  event: fallback.event as unknown as Record<string, unknown>,
                  status: 'committed',
                },
              ];
              rowsArePersistedOutbox = false;
            }
            if (rows.length === 0) {
              if (
                usePagedOutbox &&
                expectedNext <= targetSeq &&
                typeof this.eventRepo.reconcileOutboxGap === 'function'
              ) {
                const gapRes = await this.eventRepo.reconcileOutboxGap(eventId, expectedNext);
                if (gapRes === 'repaired_abandoned') {
                  const assertGapFence =
                    lease && typeof this.eventRepo.verifyFoldDrainLease === 'function'
                      ? () => this.eventRepo!.verifyFoldDrainLease!(eventId, lease!, expectedNext)
                      : undefined;
                  if (assertGapFence && !(await assertGapFence().catch(() => false))) {
                    stopDrain = true;
                    break;
                  }
                  if (
                    !(await this.markFoldRevisionPublished(eventId, expectedNext, {
                      abandoned: true,
                    }))
                  ) {
                    const stillFenced = assertGapFence
                      ? await assertGapFence().catch(() => false)
                      : true;
                    if (stillFenced) {
                      await this.eventRepo
                        .deferFoldOutboxRetry?.(eventId, expectedNext, 5_000)
                        .catch(() => undefined);
                    }
                    stopDrain = true;
                    break;
                  }
                  publishedSeq = expectedNext;
                  highestPublishedSeq = publishedSeq;
                  expectedNext += 1;
                  if (expectedNext <= targetSeq) {
                    continue;
                  }
                  break;
                }
                if (gapRes === 'repaired_committed' && lastEmptyPageRepairedSeq !== expectedNext) {
                  lastEmptyPageRepairedSeq = expectedNext;
                  continue;
                }
              }
              if (publishedCount === 0 && !usedFallbackOnce) {
                await this.eventRepo
                  .deferFoldOutboxRetry?.(eventId, undefined, 5_000)
                  .catch(() => undefined);
              }
              break;
            }

            let retryPage = false;
            for (const row of rows) {
              const rowSeq = this.readSafePositiveInt(row.seq);
              const isPersistedOutbox = rowsArePersistedOutbox;
              if (
                rowSeq === null ||
                (isPersistedOutbox &&
                  (row.eventId !== eventId || row.outboxKey !== `${eventId}#${rowSeq}`))
              ) {
                this.logger.warn(
                  `Refusing malformed or mismatched outbox row for ${eventId}#${String(row.seq)}`,
                );
                await this.eventRepo
                  .deferFoldOutboxRetry?.(eventId, rowSeq ?? undefined, 5_000)
                  .catch(() => undefined);
                stopDrain = true;
                break;
              }
              if (rowSeq < expectedNext) continue;
              if (rowSeq > targetSeq) {
                stopDrain = true;
                break;
              }
              if (respectBackoff && this.isOutboxRetryDeferred(row.nextAttemptAt)) {
                stopDrain = true;
                break;
              }
              try {
                bytesRead +=
                  typeof row.payloadBytes === 'number' && row.payloadBytes > 0
                    ? row.payloadBytes
                    : Buffer.byteLength(JSON.stringify(row.event), 'utf8');
              } catch {
                bytesRead += 1024;
              }
              while (rowSeq > expectedNext) {
                if (typeof this.eventRepo.reconcileOutboxGap === 'function') {
                  const gapRes = await this.eventRepo.reconcileOutboxGap(
                    eventId,
                    expectedNext,
                    row.createdAt,
                  );
                  if (gapRes === 'repaired_abandoned') {
                    const assertGapFence =
                      lease && typeof this.eventRepo.verifyFoldDrainLease === 'function'
                        ? () => this.eventRepo!.verifyFoldDrainLease!(eventId, lease!, expectedNext)
                        : undefined;
                    if (assertGapFence && !(await assertGapFence().catch(() => false))) {
                      stopDrain = true;
                      break;
                    }
                    if (
                      !(await this.markFoldRevisionPublished(eventId, expectedNext, {
                        abandoned: true,
                      }))
                    ) {
                      const stillFenced = assertGapFence
                        ? await assertGapFence().catch(() => false)
                        : true;
                      if (stillFenced) {
                        await this.eventRepo
                          .deferFoldOutboxRetry?.(eventId, expectedNext, 5_000)
                          .catch(() => undefined);
                      }
                      stopDrain = true;
                      break;
                    }
                    publishedSeq = expectedNext;
                    highestPublishedSeq = publishedSeq;
                    expectedNext += 1;
                    continue;
                  }
                  if (gapRes === 'repaired_committed') {
                    retryPage = true;
                    break;
                  }
                }
                await this.eventRepo
                  .deferFoldOutboxRetry?.(eventId, rowSeq, 5_000)
                  .catch(() => undefined);
                stopDrain = true;
                break;
              }
              if (stopDrain || retryPage) break;

              const workingRow: OutboxLike = { ...row, seq: rowSeq };
              let effectiveStatus: unknown = workingRow.status;
              if (effectiveStatus === 'staging') {
                if (typeof this.eventRepo.reconcileStagingOutboxRow === 'function') {
                  effectiveStatus = await this.eventRepo.reconcileStagingOutboxRow(
                    eventId,
                    workingRow as Parameters<
                      NonNullable<EventRepository['reconcileStagingOutboxRow']>
                    >[1],
                  );
                } else {
                  effectiveStatus = lifecycle.liveMatchesLedger ? 'committed' : 'in_flight';
                }
                if (effectiveStatus === 'in_flight') {
                  await this.eventRepo
                    .deferFoldOutboxRetry?.(eventId, rowSeq, 5_000)
                    .catch(() => undefined);
                  stopDrain = true;
                  break;
                }
              }
              if (isPersistedOutbox && effectiveStatus === 'committed') {
                workingRow.status = 'committed';
                if (typeof this.eventRepo.validateOutboxRowForPublish === 'function') {
                  const pubCheck = await this.eventRepo.validateOutboxRowForPublish(
                    eventId,
                    workingRow,
                  );
                  if (pubCheck === 'abandoned') {
                    effectiveStatus = 'abandoned';
                  } else if (pubCheck !== 'ok') {
                    this.logger.warn(
                      `Refusing to emit unowned or tampered committed outbox row ${eventId}#${rowSeq}`,
                    );
                    await this.eventRepo
                      .deferFoldOutboxRetry?.(eventId, rowSeq, 5_000)
                      .catch(() => undefined);
                    stopDrain = true;
                    break;
                  }
                } else {
                  const checkCommittedOwnership = (lc: NonNullable<typeof lifecycle>) => {
                    if (Array.isArray(lc.abandonedSeqs) && lc.abandonedSeqs.includes(rowSeq)) {
                      return 'abandoned' as const;
                    }
                    if (
                      typeof lc.revisionSeq === 'number' &&
                      lc.revisionSeq >= 1 &&
                      rowSeq > lc.revisionSeq
                    ) {
                      return 'reject' as const;
                    }
                    if (
                      typeof workingRow.fingerprint !== 'string' ||
                      workingRow.fingerprint.length === 0
                    ) {
                      return 'reject' as const;
                    }
                    const payloadFp = this.computeSubstantiveSnapshotFingerprint(workingRow.event);
                    if (payloadFp === null || payloadFp !== workingRow.fingerprint) {
                      return 'reject' as const;
                    }
                    const enforceLiveCommitted = lc.liveCommittedSeqPersisted !== false;
                    const legacyFp = lc.legacySnapshotFingerprints?.[rowSeq];
                    if (
                      enforceLiveCommitted &&
                      typeof lc.liveCommittedSeq === 'number' &&
                      rowSeq > lc.liveCommittedSeq
                    ) {
                      if (
                        typeof legacyFp !== 'string' ||
                        legacyFp.length === 0 ||
                        workingRow.fingerprint !== legacyFp
                      ) {
                        return 'reject' as const;
                      }
                    } else if (
                      typeof legacyFp === 'string' &&
                      legacyFp.length > 0 &&
                      workingRow.fingerprint !== legacyFp
                    ) {
                      return 'reject' as const;
                    }
                    const tipMismatch =
                      rowSeq === lc.revisionSeq &&
                      typeof lc.contentFingerprint === 'string' &&
                      lc.contentFingerprint.length > 0 &&
                      workingRow.fingerprint !== lc.contentFingerprint;
                    return tipMismatch ? ('reject' as const) : ('ok' as const);
                  };
                  let ownVerdict = checkCommittedOwnership(lifecycle);
                  if (ownVerdict === 'reject') {
                    const freshLc = await this.eventRepo
                      .getLifecycleState?.(eventId, { includeSnapshots: false })
                      .catch(() => null);
                    if (freshLc) {
                      lifecycle = freshLc;
                    }
                    ownVerdict = checkCommittedOwnership(lifecycle);
                  }
                  if (ownVerdict === 'abandoned') {
                    effectiveStatus = 'abandoned';
                  } else if (ownVerdict !== 'ok') {
                    this.logger.warn(
                      `Refusing to emit unowned committed outbox row ${eventId}#${rowSeq}`,
                    );
                    await this.eventRepo
                      .deferFoldOutboxRetry?.(eventId, rowSeq, 5_000)
                      .catch(() => undefined);
                    stopDrain = true;
                    break;
                  }
                }
              }
              const assertFence =
                lease && typeof this.eventRepo.verifyFoldDrainLease === 'function'
                  ? () => this.eventRepo!.verifyFoldDrainLease!(eventId, lease!, rowSeq)
                  : undefined;
              if (effectiveStatus === 'abandoned') {
                if (
                  Array.isArray(lifecycle.legacySnapshotSeqs) &&
                  lifecycle.legacySnapshotSeqs.includes(rowSeq)
                ) {
                  const freshLc = await this.eventRepo
                    .getLifecycleState?.(eventId, { includeSnapshots: false })
                    .catch(() => null);
                  if (
                    !freshLc ||
                    (Array.isArray(freshLc.legacySnapshotSeqs) &&
                      freshLc.legacySnapshotSeqs.includes(rowSeq))
                  ) {
                    this.logger.warn(
                      `Refusing to publish abandoned status for ${eventId}#${rowSeq} while authoritative legacy snapshot remains`,
                    );
                    await this.eventRepo
                      .deferFoldOutboxRetry?.(eventId, rowSeq, 5_000)
                      .catch(() => undefined);
                    stopDrain = true;
                    break;
                  }
                  lifecycle = freshLc;
                }
                if (assertFence && !(await assertFence().catch(() => false))) {
                  stopDrain = true;
                  break;
                }
                if (
                  !(await this.markFoldRevisionPublished(eventId, rowSeq, {
                    abandoned: true,
                  }))
                ) {
                  const stillFenced = assertFence ? await assertFence().catch(() => false) : true;
                  if (stillFenced) {
                    await this.eventRepo
                      .deferFoldOutboxRetry?.(eventId, rowSeq, 5_000)
                      .catch(() => undefined);
                  }
                  stopDrain = true;
                  break;
                }
                publishedSeq = rowSeq;
                highestPublishedSeq = publishedSeq;
                expectedNext = rowSeq + 1;
                continue;
              }
              if (effectiveStatus !== 'committed') {
                this.logger.warn(
                  `Refusing to emit outbox row with non-committed status (${String(effectiveStatus)}) for ${eventId}#${rowSeq}`,
                );
                await this.eventRepo
                  .deferFoldOutboxRetry?.(eventId, rowSeq, 5_000)
                  .catch(() => undefined);
                stopDrain = true;
                break;
              }
              const snapEvent = workingRow.event;
              if (!this.isPlainEventObject(snapEvent) || snapEvent.id !== eventId) {
                this.logger.warn(
                  `Refusing to emit mismatched or malformed outbox payload for ${eventId}#${rowSeq}`,
                );
                await this.eventRepo
                  .deferFoldOutboxRetry?.(eventId, rowSeq, 5_000)
                  .catch(() => undefined);
                stopDrain = true;
                break;
              }
              const ok = await this.emitToFoldAndMark(
                eventId,
                snapEvent,
                rowSeq,
                this.eventUpdateFingerprint(snapEvent),
                workingRow.emitTs,
                rowSeq > 1,
                assertFence,
              );
              if (!ok) {
                const stillFenced = assertFence ? await assertFence().catch(() => false) : true;
                if (stillFenced) {
                  await this.eventRepo
                    .deferFoldOutboxRetry?.(eventId, rowSeq)
                    .catch(() => undefined);
                }
                stopDrain = true;
                break;
              }
              publishedSeq = rowSeq;
              publishedCount += 1;
              highestPublishedSeq = publishedSeq;
              totalPublishedCount = publishedCount;
              expectedNext = rowSeq + 1;
              if (bytesRead >= OUTBOX_DRAIN_BYTE_BUDGET) {
                stopDrain = true;
                break;
              }
            }
            if (!usePagedOutbox && !retryPage) break;
            if (!retryPage && !hasMorePages) break;
          }
          return { highestSeq: publishedSeq, publishedCount };
        }
      }
      const hasOutboxReadMethods = this.hasOutboxReadCapability();
      if (
        (useLease && (!lease || leaseMissingLedger)) ||
        typeof this.eventRepo?.getLifecycleState === 'function' ||
        hasOutboxReadMethods
      ) {
        return { highestSeq: -1, publishedCount: 0 };
      }
      if (!fallback) return { highestSeq: 0, publishedCount: 0 };
      const fallbackAssertFence =
        lease && typeof this.eventRepo?.verifyFoldDrainLease === 'function'
          ? () => this.eventRepo!.verifyFoldDrainLease!(eventId, lease!, fallback.seq)
          : undefined;
      const ok = await this.emitToFoldAndMark(
        eventId,
        fallback.event,
        fallback.seq,
        fallback.fingerprint,
        fallback.emitTs,
        fallback.isRevision,
        fallbackAssertFence,
      );
      if (ok) {
        highestPublishedSeq = fallback.seq;
        totalPublishedCount = 1;
      }
      return { highestSeq: ok ? fallback.seq : 0, publishedCount: ok ? 1 : 0 };
    } catch (err) {
      this.logger.warn(`Fold outbox drain failed for ${eventId}: ${err}`);
      await this.eventRepo?.deferFoldOutboxRetry?.(eventId).catch(() => undefined);
      return {
        highestSeq: totalPublishedCount > 0 ? highestPublishedSeq : -1,
        publishedCount: totalPublishedCount,
      };
    } finally {
      if (lease && typeof this.eventRepo?.releaseFoldDrainLease === 'function') {
        await this.eventRepo.releaseFoldDrainLease(eventId, lease).catch(() => undefined);
      }
    }
  }

  private async reconcileRejectedBranchB(
    eventId: string,
    current: GlobalEvent,
    resRevisionSeq: number | undefined,
    prevReadFp: string | null,
    fallbackEmitTs: number,
  ): Promise<void> {
    let rejLifecycle: Awaited<ReturnType<NonNullable<EventRepository['getLifecycleState']>>> = null;
    let rejLookupFailed = false;
    if (typeof this.eventRepo?.getLifecycleState === 'function') {
      try {
        rejLifecycle = await this.eventRepo.getLifecycleState(eventId, {
          includeSnapshots: false,
        });
      } catch (err) {
        rejLookupFailed = true;
        this.logger.warn(`Failed to read lifecycle state on rejected write (${eventId}): ${err}`);
      }
    }
    const authoritativeCurrent =
      rejLifecycle?.liveMatchesLedger && rejLifecycle.liveEvent ? rejLifecycle.liveEvent : current;
    const cf = this.eventUpdateFingerprint(authoritativeCurrent);
    const currIngested = this.readEventIngestedAtMs(authoritativeCurrent);
    const liveCurrentSeq =
      typeof authoritativeCurrent.revisionSeq === 'number' && authoritativeCurrent.revisionSeq >= 1
        ? authoritativeCurrent.revisionSeq
        : (resRevisionSeq ?? 1);
    const rejSeq = rejLifecycle?.liveMatchesLedger
      ? Math.max(liveCurrentSeq, rejLifecycle.revisionSeq)
      : liveCurrentSeq;
    const stampedAuthoritative = this.withRevisionSeq(authoritativeCurrent, rejSeq);
    const rejLiveCommitted =
      !rejLifecycle ||
      (rejLifecycle.liveMatchesLedger &&
        (rejLifecycle.liveCommittedSeq === undefined ||
          rejLifecycle.liveCommittedSeq >= rejLifecycle.revisionSeq));
    let foldPublished = rejLifecycle?.foldPublishedSeq ?? 0;
    if (
      !rejLookupFailed &&
      rejLifecycle &&
      rejLiveCommitted &&
      this.foldJournal?.enabled &&
      !this.destroyed &&
      rejLifecycle.foldPublishedSeq < rejSeq
    ) {
      const drained = await this.drainPendingFoldRevisions(eventId, rejSeq, {
        event: stampedAuthoritative,
        seq: rejSeq,
        fingerprint: cf,
        emitTs: Number.isFinite(currIngested) ? currIngested : fallbackEmitTs,
        isRevision: rejSeq > 1,
      });
      if (drained >= 0) {
        foldPublished = drained;
      }
    }
    const liveIsAuthoritative = !rejLookupFailed && rejLiveCommitted;
    const shouldBroadcast =
      !this.destroyed &&
      liveIsAuthoritative &&
      (this.shouldBroadcastForReplica(eventId, rejSeq, rejLifecycle) ||
        (prevReadFp !== null &&
          cf !== prevReadFp &&
          (this.locallyBroadcastSeq.get(eventId) ?? 0) < rejSeq));
    if (shouldBroadcast) {
      this.subject.next(stampedAuthoritative);
      this.markLocallyBroadcast(eventId, rejSeq);
    }
    if (!rejLookupFailed && liveIsAuthoritative) {
      this.setSeenEntry(eventId, {
        ts: Date.now(),
        fingerprint: cf,
        persistedFingerprint: cf,
        lastEmittedAtMs: Number.isFinite(currIngested) ? currIngested : fallbackEmitTs,
        revisionSeq: rejSeq,
        foldPublishedSeq: foldPublished,
        event: stampedAuthoritative,
      });
    }
  }

  private async reconcileRejectedBranchA(
    eventId: string,
    prevSeen: {
      ts: number;
      fingerprint: string;
      persistedFingerprint: string | null;
      lastEmittedAtMs: number;
      revisionSeq: number;
      foldPublishedSeq: number;
      event: GlobalEvent;
      approxBytes: number;
    },
    current: GlobalEvent,
    resRevisionSeq: number | undefined,
    replaceEntry: boolean,
  ): Promise<void> {
    let rejLifecycle: Awaited<ReturnType<NonNullable<EventRepository['getLifecycleState']>>> = null;
    let rejLookupFailed = false;
    if (typeof this.eventRepo?.getLifecycleState === 'function') {
      try {
        rejLifecycle = await this.eventRepo.getLifecycleState(eventId, {
          includeSnapshots: false,
        });
      } catch (err) {
        rejLookupFailed = true;
        this.logger.warn(`Failed to read lifecycle state on rejected write (${eventId}): ${err}`);
      }
    }
    const rejLiveCommitted =
      !rejLifecycle ||
      (rejLifecycle.liveMatchesLedger &&
        (rejLifecycle.liveCommittedSeq === undefined ||
          rejLifecycle.liveCommittedSeq >= rejLifecycle.revisionSeq));
    const liveIsAuthoritative = !rejLookupFailed && rejLiveCommitted;
    if (!liveIsAuthoritative) {
      return;
    }
    const authoritativeCurrent =
      rejLifecycle?.liveMatchesLedger && rejLifecycle.liveEvent ? rejLifecycle.liveEvent : current;
    const cf = this.eventUpdateFingerprint(authoritativeCurrent);
    const liveSeq =
      typeof authoritativeCurrent.revisionSeq === 'number' && authoritativeCurrent.revisionSeq >= 1
        ? authoritativeCurrent.revisionSeq
        : (resRevisionSeq ?? prevSeen.revisionSeq);
    const authoritativeSeq = rejLifecycle?.liveMatchesLedger
      ? Math.max(liveSeq, rejLifecycle.revisionSeq)
      : liveSeq;
    const stampedCurrent = this.withRevisionSeq(authoritativeCurrent, authoritativeSeq);
    const shouldReconcile = prevSeen.fingerprint !== cf || authoritativeSeq > prevSeen.revisionSeq;
    const foldPublishedSeq = Math.max(
      prevSeen.foldPublishedSeq,
      rejLifecycle?.foldPublishedSeq ?? 0,
    );
    if (replaceEntry) {
      this.setSeenEntry(eventId, {
        ts: Date.now(),
        fingerprint: cf,
        persistedFingerprint: cf,
        lastEmittedAtMs: prevSeen.lastEmittedAtMs,
        revisionSeq: authoritativeSeq,
        foldPublishedSeq,
        event: stampedCurrent,
      });
    } else {
      this.updateSeenEntryEvent(prevSeen, stampedCurrent);
      prevSeen.fingerprint = cf;
      prevSeen.persistedFingerprint = cf;
      prevSeen.revisionSeq = authoritativeSeq;
      prevSeen.foldPublishedSeq = foldPublishedSeq;
    }
    if (shouldReconcile && !this.destroyed) {
      this.subject.next(stampedCurrent);
      this.markLocallyBroadcast(eventId, authoritativeSeq);
    }
  }

  private async markFoldRevisionPublished(
    eventId: string,
    revisionSeq: number,
    options?: { abandoned?: boolean },
  ): Promise<boolean> {
    if (typeof this.eventRepo?.markFoldPublished !== 'function') {
      return true;
    }
    try {
      const marked = await this.eventRepo.markFoldPublished(eventId, revisionSeq, options);
      return marked !== false;
    } catch (err) {
      this.logger.warn(`Failed to mark Fold publication for ${eventId}: ${err}`);
      return false;
    }
  }

  private isPlainEventObject(value: unknown): value is GlobalEvent {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    if ('_bsontype' in (value as Record<string, unknown>)) return false;
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return false;
    const id = (value as Record<string, unknown>)['id'];
    return typeof id === 'string' && id.length > 0;
  }

  private async emitToFoldAndMark(
    fencedEventId: string,
    event: GlobalEvent,
    revisionSeq: number,
    fingerprint: string,
    emitTs: number,
    isRevision: boolean,
    assertFence?: () => Promise<boolean>,
  ): Promise<boolean> {
    if (!this.foldJournal?.enabled || this.destroyed) return false;
    if (!this.isPlainEventObject(event) || event.id !== fencedEventId) {
      this.logger.warn(
        `Refusing to emit Fold event whose payload id does not match fenced event ${fencedEventId}`,
      );
      return false;
    }
    try {
      const foldEv = isRevision
        ? globalEventToFold(event, {
            revisionSeq,
            revisionHash: createHash('sha256').update(fingerprint).digest('hex').slice(0, 12),
            revisedAtMs: emitTs,
          })
        : globalEventToFold(event);
      let ok = true;
      if (typeof this.foldJournal.appendChecked === 'function') {
        const res = await this.foldJournal.appendChecked([foldEv], {
          ...(assertFence ? { assertFence } : {}),
          drainEventId: fencedEventId,
          drainSeq: revisionSeq,
        });
        ok = res.failed === 0;
      } else {
        if (assertFence && !(await assertFence())) {
          return false;
        }
        await this.foldJournal.append([foldEv]);
      }
      if (!ok) return false;
      return await this.markFoldRevisionPublished(fencedEventId, revisionSeq);
    } catch (err) {
      this.logger.warn(`Fold emit failed for ${fencedEventId}: ${err}`);
      return false;
    }
  }

  private async drainBatchFoldRevisions(
    items: Array<{
      eventId: string;
      upToSeq: number;
      createdFresh: boolean;
      fallback: {
        event: GlobalEvent;
        seq: number;
        fingerprint: string;
        emitTs: number;
        isRevision: boolean;
      };
      entry: { foldPublishedSeq: number };
    }>,
  ): Promise<void> {
    if (
      items.length === 0 ||
      this.destroyed ||
      !this.foldJournal?.enabled ||
      typeof this.foldJournal.appendBatchChecked !== 'function'
    ) {
      return;
    }
    const canFastBatch =
      typeof this.eventRepo?.acquireFoldDrainLease === 'function' &&
      typeof this.eventRepo?.getFoldOutboxRowsByKeys === 'function' &&
      typeof this.eventRepo?.verifyFoldDrainLease === 'function' &&
      typeof this.eventRepo?.markFoldPublished === 'function';
    const canFallbackToSingleDrain = typeof this.eventRepo?.getLifecycleState === 'function';
    const deferOrFallback = async (item: (typeof items)[number]): Promise<void> => {
      if (canFallbackToSingleDrain) {
        fallbackSingle.push(item);
      } else {
        await this.eventRepo?.deferFoldOutboxRetry?.(item.eventId, 1, 5_000).catch(() => undefined);
      }
    };
    const fastCandidates: typeof items = [];
    const fallbackSingle: typeof items = [];
    for (const item of items) {
      if (canFastBatch && item.createdFresh && item.upToSeq === 1) {
        fastCandidates.push(item);
      } else {
        fallbackSingle.push(item);
      }
    }

    const CHUNK_SIZE = 50;
    for (let i = 0; i < fastCandidates.length; i += CHUNK_SIZE) {
      if (this.destroyed || !this.foldJournal?.enabled) break;
      const chunk = fastCandidates.slice(i, i + CHUNK_SIZE);
      const subBatches: Array<typeof chunk> = [];
      const sizedItems: Array<{ item: (typeof items)[number]; estBytes: number }> = [];
      if (typeof this.eventRepo?.getFoldOutboxIndexByKeys === 'function') {
        let indexRows: Awaited<
          ReturnType<NonNullable<EventRepository['getFoldOutboxIndexByKeys']>>
        >;
        try {
          indexRows = await this.eventRepo.getFoldOutboxIndexByKeys(
            chunk.map((item) => `${item.eventId}#1`),
          );
        } catch {
          for (const item of chunk) {
            await deferOrFallback(item);
          }
          continue;
        }
        const indexByKey = new Map<string, (typeof indexRows)[number]>();
        for (const r of indexRows) {
          if (r && typeof r.outboxKey === 'string') {
            indexByKey.set(r.outboxKey, r);
          }
        }
        for (const item of chunk) {
          const expectedKey = `${item.eventId}#1`;
          const idxRow = indexByKey.get(expectedKey);
          if (
            !idxRow ||
            idxRow.outboxKey !== expectedKey ||
            idxRow.eventId !== item.eventId ||
            this.readSafePositiveInt(idxRow.seq) !== 1 ||
            idxRow.status !== 'committed'
          ) {
            await deferOrFallback(item);
            continue;
          }
          const estBytes =
            typeof idxRow.payloadBytes === 'number' && idxRow.payloadBytes > 0
              ? idxRow.payloadBytes
              : 0;
          sizedItems.push({ item, estBytes });
        }
      } else {
        for (const item of chunk) {
          let estBytes = 0;
          try {
            estBytes = Buffer.byteLength(JSON.stringify(item.fallback.event), 'utf8');
          } catch {
            estBytes = 0;
          }
          sizedItems.push({ item, estBytes });
        }
      }
      let curBatch: typeof chunk = [];
      let curBytes = 0;
      for (const { item, estBytes } of sizedItems) {
        if (estBytes === 0) {
          if (curBatch.length > 0) {
            subBatches.push(curBatch);
            curBatch = [];
            curBytes = 0;
          }
          subBatches.push([item]);
          continue;
        }
        if (curBatch.length > 0 && curBytes + estBytes > OUTBOX_DRAIN_BYTE_BUDGET) {
          subBatches.push(curBatch);
          curBatch = [];
          curBytes = 0;
        }
        curBatch.push(item);
        curBytes += estBytes;
        if (curBytes >= OUTBOX_DRAIN_BYTE_BUDGET) {
          subBatches.push(curBatch);
          curBatch = [];
          curBytes = 0;
        }
      }
      if (curBatch.length > 0) {
        subBatches.push(curBatch);
      }

      for (const subBatch of subBatches) {
        if (this.destroyed || !this.foldJournal?.enabled) break;
        const leased: Array<{
          item: (typeof items)[number];
          lease: { owner: string; epoch: number; expiresAt?: number };
          released: boolean;
        }> = [];
        try {
          for (const item of subBatch) {
            if (this.destroyed) {
              if (canFallbackToSingleDrain) {
                fallbackSingle.push(item);
              }
              continue;
            }
            try {
              const acq = await this.eventRepo!.acquireFoldDrainLease!(item.eventId, undefined, {
                fastUncontestedForSeq: 1,
              });
              if (acq && acq !== 'missing') {
                leased.push({ item, lease: acq, released: false });
              } else {
                await deferOrFallback(item);
              }
            } catch {
              await deferOrFallback(item);
            }
          }
          if (leased.length === 0) continue;
          const keys = leased.map((l) => `${l.item.eventId}#1`);
          let outboxRows: Awaited<
            ReturnType<NonNullable<EventRepository['getFoldOutboxRowsByKeys']>>
          > = [];
          try {
            outboxRows = await this.eventRepo!.getFoldOutboxRowsByKeys!(keys);
          } catch {
            outboxRows = [];
          }
          const rowByKey = new Map<string, (typeof outboxRows)[number]>();
          for (const r of outboxRows) {
            if (r && typeof r.outboxKey === 'string') {
              rowByKey.set(r.outboxKey, r);
            }
          }
          const isFastBatchRowStructurallyValid = (
            eventId: string,
            expectedKey: string,
            row: (typeof outboxRows)[number] | undefined,
          ): boolean => {
            if (
              !row ||
              row.outboxKey !== expectedKey ||
              row.eventId !== eventId ||
              this.readSafePositiveInt(row.seq) !== 1 ||
              row.status !== 'committed' ||
              !this.isPlainEventObject(row.event) ||
              row.event.id !== eventId ||
              typeof row.fingerprint !== 'string' ||
              row.fingerprint.length === 0
            ) {
              return false;
            }
            const computedFp = this.computeSubstantiveSnapshotFingerprint(row.event);
            return computedFp !== null && computedFp === row.fingerprint;
          };
          const candidateEntries = leased.filter((entry) => {
            const expectedKey = `${entry.item.eventId}#1`;
            return isFastBatchRowStructurallyValid(
              entry.item.eventId,
              expectedKey,
              rowByKey.get(expectedKey),
            );
          });
          let batchVerdicts: Map<string, 'ok' | 'abandoned' | 'reject'> | null = null;
          if (
            candidateEntries.length > 0 &&
            typeof this.eventRepo?.validateOutboxRowsForPublishBatch === 'function'
          ) {
            batchVerdicts = await this.eventRepo
              .validateOutboxRowsForPublishBatch(
                candidateEntries.map((entry) => ({
                  eventId: entry.item.eventId,
                  row: rowByKey.get(`${entry.item.eventId}#1`)!,
                })),
              )
              .catch(() => null);
          }
          const readyToAppend: typeof leased = [];
          for (const entry of leased) {
            const expectedKey = `${entry.item.eventId}#1`;
            const row = rowByKey.get(expectedKey);
            const structurallyValid = isFastBatchRowStructurallyValid(
              entry.item.eventId,
              expectedKey,
              row,
            );
            let ownershipOk = false;
            if (structurallyValid && row) {
              if (batchVerdicts) {
                ownershipOk = batchVerdicts.get(expectedKey) === 'ok';
              } else if (typeof this.eventRepo?.validateOutboxRowForPublish === 'function') {
                ownershipOk =
                  (await this.eventRepo
                    .validateOutboxRowForPublish(entry.item.eventId, row)
                    .catch(() => 'reject')) === 'ok';
              } else {
                // Fail closed when neither batch nor single-row publish validator is available.
                ownershipOk = false;
              }
            }
            if (ownershipOk) {
              readyToAppend.push(entry);
            } else {
              if (typeof this.eventRepo?.releaseFoldDrainLease === 'function') {
                await this.eventRepo
                  .releaseFoldDrainLease(entry.item.eventId, entry.lease)
                  .catch(() => undefined);
              }
              entry.released = true;
              await deferOrFallback(entry.item);
            }
          }
          if (readyToAppend.length === 0) continue;

          let batchRes: Awaited<ReturnType<NonNullable<FoldJournalSink['appendBatchChecked']>>>;
          try {
            batchRes = await this.foldJournal.appendBatchChecked(
              readyToAppend.map((entry) => {
                const row = rowByKey.get(`${entry.item.eventId}#1`)!;
                const snapEv = row.event as unknown as GlobalEvent;
                const foldEv = globalEventToFold(snapEv);
                return {
                  event: foldEv,
                  assertFence: () =>
                    this.eventRepo!.verifyFoldDrainLease!(entry.item.eventId, entry.lease, 1),
                  skipPreStageFence: true,
                  drainEventId: entry.item.eventId,
                  drainSeq: 1,
                };
              }),
            );
          } catch (err) {
            this.logger.warn(`Fold journal batch append failed: ${err}`);
            for (const entry of readyToAppend) {
              await this.eventRepo
                ?.deferFoldOutboxRetry?.(entry.item.eventId, 1)
                .catch(() => undefined);
            }
            continue;
          }
          const publishedKeys: string[] = [];
          const canBatchDelete = typeof this.eventRepo?.deleteFoldOutboxRowsByKeys === 'function';
          for (let k = 0; k < readyToAppend.length; k += 1) {
            const entry = readyToAppend[k]!;
            const outcome = batchRes.results[k];
            if (outcome?.ok) {
              try {
                const marked = await this.eventRepo!.markFoldPublished!(entry.item.eventId, 1, {
                  expectedPrevPublished: 0,
                  releaseLease: entry.lease,
                  skipOutboxCleanup: canBatchDelete,
                });
                entry.released = true;
                if (marked !== false) {
                  if (1 > entry.item.entry.foldPublishedSeq) {
                    entry.item.entry.foldPublishedSeq = 1;
                  }
                  publishedKeys.push(`${entry.item.eventId}#1`);
                }
              } catch (err) {
                this.logger.warn(
                  `Failed to mark Fold publication for ${entry.item.eventId}: ${err}`,
                );
              }
            } else {
              await this.eventRepo
                ?.deferFoldOutboxRetry?.(entry.item.eventId, 1)
                .catch(() => undefined);
            }
          }
          if (canBatchDelete && publishedKeys.length > 0) {
            await this.eventRepo!.deleteFoldOutboxRowsByKeys!(publishedKeys).catch(() => undefined);
          }
        } finally {
          if (typeof this.eventRepo?.releaseFoldDrainLease === 'function') {
            for (const entry of leased) {
              if (!entry.released) {
                await this.eventRepo
                  .releaseFoldDrainLease(entry.item.eventId, entry.lease)
                  .catch(() => undefined);
                entry.released = true;
              }
            }
          }
        }
      }
    }

    for (const item of fallbackSingle) {
      if (this.destroyed || !this.foldJournal?.enabled) break;
      await this.withIngestLock(item.eventId, async () => {
        if (this.destroyed || !this.foldJournal?.enabled) return;
        const drained = await this.drainPendingFoldRevisions(
          item.eventId,
          item.upToSeq,
          item.fallback,
        );
        if (drained > item.entry.foldPublishedSeq) {
          item.entry.foldPublishedSeq = drained;
        }
      });
    }
  }

  private parseUpsertResult(res: unknown): {
    accepted: boolean;
    current?: GlobalEvent;
    revisionSeq?: number;
    contentChanged?: boolean;
    createdFresh?: boolean;
    supersededByUncommitted?: boolean;
  } {
    if (res && typeof res === 'object' && 'accepted' in res) {
      const typed = res as {
        accepted: unknown;
        current?: GlobalEvent;
        revisionSeq?: unknown;
        contentChanged?: unknown;
        createdFresh?: unknown;
        supersededByUncommitted?: unknown;
      };
      return {
        accepted: typed.accepted !== false,
        current: typed.current,
        revisionSeq: typeof typed.revisionSeq === 'number' ? typed.revisionSeq : undefined,
        contentChanged:
          typeof typed.contentChanged === 'boolean' ? typed.contentChanged : undefined,
        ...(typed.createdFresh === true ? { createdFresh: true } : {}),
        ...(typed.supersededByUncommitted === true ? { supersededByUncommitted: true } : {}),
      };
    }
    return { accepted: true };
  }

  private async upsertEventWithUncommittedWait(event: GlobalEvent) {
    let res = this.parseUpsertResult(await this.eventRepo!.upsertEvent(event));
    if (!res.accepted && res.supersededByUncommitted) {
      for (const delayMs of [25, 50, 75]) {
        if (this.destroyed) break;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        if (this.destroyed) break;
        res = this.parseUpsertResult(await this.eventRepo!.upsertEvent(event));
        if (res.accepted || !res.supersededByUncommitted) {
          break;
        }
      }
    }
    return res;
  }

  private async withIngestLock<T>(eventId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.ingestLocks.get(eventId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.catch(() => undefined).then(() => next);
    this.ingestLocks.set(eventId, chained);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.ingestLocks.get(eventId) === chained) {
        this.ingestLocks.delete(eventId);
      }
    }
  }

  /**
   * Public ingest entry point for authenticated external push sources (e.g.
   * sidecar webhooks) so they share identical sanitization, dedup, live SSE
   * emission, persistence, and Fold journal behavior with internal pollers.
   */
  async ingestExternalEvents(
    events: GlobalEvent[],
  ): Promise<{ accepted: number; deduplicated: number }> {
    const { accepted, deduplicated } = await this.ingestExternalEventsDetailed(events);
    return { accepted, deduplicated };
  }

  /**
   * Detailed ingest entry point exposing per-event transient and permanent
   * persistence failure IDs for sidecar push reconciliation.
   */
  async ingestExternalEventsDetailed(events: GlobalEvent[]): Promise<{
    accepted: number;
    deduplicated: number;
    acceptedEventIds?: string[];
    failedEventIds?: string[];
    permanentFailedEventIds?: string[];
  }> {
    if (this.destroyed) {
      const allIds: string[] = [];
      for (const ev of events) {
        if (ev && typeof ev.id === 'string' && ev.id && !allIds.includes(ev.id)) {
          allIds.push(ev.id);
        }
      }
      return {
        accepted: 0,
        deduplicated: 0,
        ...(allIds.length > 0 ? { failedEventIds: allIds } : {}),
      };
    }
    this.pruneDedup();

    let accepted = 0;
    const acceptedEventIds: string[] = [];
    const { reconciled, droppedDuplicates } = this.reconcileEventBatch(events);
    let deduplicated = droppedDuplicates;
    const failedEventIds: string[] = [];
    const permanentFailedEventIds: string[] = [];
    const markFailed = (id: string, permanent = false) => {
      if (!failedEventIds.includes(id)) {
        failedEventIds.push(id);
      }
      if (permanent && !permanentFailedEventIds.includes(id)) {
        permanentFailedEventIds.push(id);
      }
    };

    const batchFoldDrains: Array<{
      eventId: string;
      upToSeq: number;
      createdFresh: boolean;
      fallback: {
        event: GlobalEvent;
        seq: number;
        fingerprint: string;
        emitTs: number;
        isRevision: boolean;
      };
      entry: { foldPublishedSeq: number };
    }> = [];
    const useBatchFoldDrain =
      Boolean(this.foldJournal?.enabled) &&
      typeof this.foldJournal?.appendBatchChecked === 'function' &&
      reconciled.length > 0;

    for (let i = 0; i < reconciled.length; i += 1) {
      const normalizedEvent = reconciled[i];
      if (!normalizedEvent) continue;
      if (this.destroyed) {
        for (let j = i; j < reconciled.length; j += 1) {
          const remaining = reconciled[j];
          if (remaining?.id) {
            markFailed(remaining.id);
          }
        }
        break;
      }

      await this.withIngestLock(normalizedEvent.id, async () => {
        if (this.destroyed) {
          markFailed(normalizedEvent.id);
          return;
        }

        const fingerprint = this.eventUpdateFingerprint(normalizedEvent);
        const candIngestedMs = this.readEventIngestedAtMs(normalizedEvent);
        const nowWall = Date.now();
        const prevSeen = this.seen.get(normalizedEvent.id);

        if (prevSeen) {
          if (!this.supportsRevisionUpdates(normalizedEvent)) {
            if (this.eventRepo && prevSeen.persistedFingerprint === null) {
              if (this.destroyed) {
                markFailed(normalizedEvent.id);
                return;
              }
              try {
                const res = await this.upsertEventWithUncommittedWait(normalizedEvent);
                if (!res.accepted) {
                  if (res.supersededByUncommitted) {
                    markFailed(normalizedEvent.id);
                    return;
                  }
                  if (res.current) {
                    const cf = this.eventUpdateFingerprint(res.current);
                    const liveSeq =
                      typeof res.current.revisionSeq === 'number' && res.current.revisionSeq >= 1
                        ? res.current.revisionSeq
                        : (res.revisionSeq ?? prevSeen.revisionSeq);
                    const stampedCurrent = this.withRevisionSeq(res.current, liveSeq);
                    this.setSeenEntry(normalizedEvent.id, {
                      ts: Date.now(),
                      fingerprint: cf,
                      persistedFingerprint: cf,
                      lastEmittedAtMs: prevSeen.lastEmittedAtMs,
                      revisionSeq: liveSeq,
                      foldPublishedSeq: prevSeen.foldPublishedSeq,
                      event: stampedCurrent,
                    });
                  }
                  deduplicated += 1;
                  return;
                }
                const acceptedEvent = res.current ?? normalizedEvent;
                const effectiveFp = res.current
                  ? this.eventUpdateFingerprint(acceptedEvent)
                  : fingerprint;
                const effectiveIngestedMs = res.current
                  ? this.readEventIngestedAtMs(acceptedEvent)
                  : candIngestedMs;
                const nextSeq = res.revisionSeq ?? prevSeen.revisionSeq;
                const stamped = this.withRevisionSeq(acceptedEvent, nextSeq);
                const contentChanged = prevSeen.fingerprint !== effectiveFp;
                const emitTs = Number.isFinite(effectiveIngestedMs)
                  ? effectiveIngestedMs
                  : Date.now();
                const updatedEntry = this.setSeenEntry(normalizedEvent.id, {
                  ts: Date.now(),
                  fingerprint: effectiveFp,
                  persistedFingerprint: effectiveFp,
                  lastEmittedAtMs: contentChanged ? emitTs : prevSeen.lastEmittedAtMs,
                  revisionSeq: nextSeq,
                  foldPublishedSeq: prevSeen.foldPublishedSeq,
                  event: stamped,
                });
                if (contentChanged && !this.destroyed) {
                  this.subject.next(stamped);
                  this.markLocallyBroadcast(normalizedEvent.id, nextSeq);
                }
                accepted += 1;
                acceptedEventIds.push(normalizedEvent.id);
                if (
                  (this.foldJournal?.enabled ||
                    typeof this.foldJournal?.tryInitialize === 'function') &&
                  !this.destroyed &&
                  updatedEntry.foldPublishedSeq < nextSeq
                ) {
                  const drained = await this.drainPendingFoldRevisions(
                    normalizedEvent.id,
                    nextSeq,
                    {
                      event: stamped,
                      seq: nextSeq,
                      fingerprint: effectiveFp,
                      emitTs,
                      isRevision: nextSeq > 1,
                    },
                  );
                  if (drained > updatedEntry.foldPublishedSeq) {
                    updatedEntry.foldPublishedSeq = drained;
                  }
                }
              } catch (err) {
                const isPermanent = Boolean(
                  (err as { isPermanentValidationError?: boolean } | null)
                    ?.isPermanentValidationError,
                );
                this.logger.warn(`Failed to persist event ${normalizedEvent.id}: ${err}`);
                if (isPermanent) {
                  markFailed(normalizedEvent.id, true);
                } else {
                  deduplicated += 1;
                }
              }
              return;
            }
            if (
              (!this.eventRepo || prevSeen.persistedFingerprint !== null) &&
              (this.foldJournal?.enabled ||
                typeof this.foldJournal?.tryInitialize === 'function') &&
              !this.destroyed &&
              prevSeen.foldPublishedSeq < prevSeen.revisionSeq
            ) {
              const drained = await this.drainPendingFoldRevisions(
                normalizedEvent.id,
                prevSeen.revisionSeq,
                {
                  event: prevSeen.event,
                  seq: prevSeen.revisionSeq,
                  fingerprint: prevSeen.fingerprint,
                  emitTs: prevSeen.lastEmittedAtMs,
                  isRevision: prevSeen.revisionSeq > 1,
                },
              );
              if (drained > prevSeen.foldPublishedSeq) {
                prevSeen.foldPublishedSeq = drained;
              }
            }
            deduplicated += 1;
            return;
          }

          if (!shouldAcceptEventRevision(prevSeen.event, normalizedEvent, true)) {
            deduplicated += 1;
            return;
          }

          const alreadyEmitted = prevSeen.fingerprint === fingerprint;
          const alreadyPersisted = !this.eventRepo || prevSeen.persistedFingerprint === fingerprint;
          if (alreadyEmitted && alreadyPersisted) {
            if (
              (this.foldJournal?.enabled ||
                typeof this.foldJournal?.tryInitialize === 'function') &&
              !this.destroyed &&
              prevSeen.foldPublishedSeq < prevSeen.revisionSeq
            ) {
              const drained = await this.drainPendingFoldRevisions(
                normalizedEvent.id,
                prevSeen.revisionSeq,
                {
                  event: prevSeen.event,
                  seq: prevSeen.revisionSeq,
                  fingerprint: prevSeen.fingerprint,
                  emitTs: prevSeen.lastEmittedAtMs,
                  isRevision: prevSeen.revisionSeq > 1,
                },
              );
              if (drained > prevSeen.foldPublishedSeq) {
                prevSeen.foldPublishedSeq = drained;
              }
            }
            const prevIngestedMs = this.readEventIngestedAtMs(prevSeen.event);
            const collectorWatermarkAdvanced = this.hasNewerCollectorOrder(
              prevSeen.event,
              normalizedEvent,
            );
            const isSidecarDurableCheck =
              this.eventRepo !== undefined &&
              typeof this.eventRepo.getLifecycleState === 'function' &&
              readSidecarCollectorNodeId(normalizedEvent) !== null;
            const isDurableRepo =
              this.eventRepo !== undefined &&
              (typeof this.eventRepo.getLifecycleState === 'function' ||
                typeof this.eventRepo.getEventById === 'function');
            const shouldRefreshRepo =
              collectorWatermarkAdvanced ||
              (isSidecarDurableCheck
                ? Number.isFinite(candIngestedMs) &&
                  (!Number.isFinite(prevIngestedMs) || candIngestedMs >= prevIngestedMs)
                : Number.isFinite(candIngestedMs) &&
                  (!Number.isFinite(prevIngestedMs) || candIngestedMs > prevIngestedMs) &&
                  (isDurableRepo ||
                    readEventLifecycleState(normalizedEvent).isOngoing ||
                    typeof normalizedEvent.metadata?.['collectorIngestedAt'] === 'string'));
            if (shouldRefreshRepo) {
              // Persist newer ingestion watermarks for ALL revision-aware events BEFORE advancing
              // in-memory state or emitting 6h heartbeats so failures remain retryable.
              let nextSeq = prevSeen.revisionSeq;
              let remoteContentChanged = false;
              let acceptedEvent = normalizedEvent;
              if (this.eventRepo && this.destroyed) {
                markFailed(normalizedEvent.id);
                return;
              }
              if (this.eventRepo) {
                try {
                  const res = await this.upsertEventWithUncommittedWait(normalizedEvent);
                  if (!res.accepted) {
                    if (res.supersededByUncommitted) {
                      markFailed(normalizedEvent.id);
                      return;
                    }
                    if (res.current) {
                      await this.reconcileRejectedBranchA(
                        normalizedEvent.id,
                        prevSeen,
                        res.current,
                        res.revisionSeq,
                        false,
                      );
                    }
                    deduplicated += 1;
                    return;
                  }
                  if (res.current) {
                    acceptedEvent = res.current;
                  }
                  if (typeof res.revisionSeq === 'number') {
                    nextSeq = res.revisionSeq;
                  }
                  remoteContentChanged =
                    res.contentChanged === true || nextSeq > prevSeen.revisionSeq;
                } catch (err) {
                  const isPermanent = Boolean(
                    (err as { isPermanentValidationError?: boolean } | null)
                      ?.isPermanentValidationError,
                  );
                  this.logger.warn(
                    `Failed to refresh event watermark ${normalizedEvent.id}: ${err}`,
                  );
                  markFailed(normalizedEvent.id, isPermanent);
                  return;
                }
              }
              const effectiveFp =
                acceptedEvent === normalizedEvent
                  ? fingerprint
                  : this.eventUpdateFingerprint(acceptedEvent);
              const effectiveIngestedMs =
                acceptedEvent === normalizedEvent
                  ? candIngestedMs
                  : this.readEventIngestedAtMs(acceptedEvent);
              const stampedEvent = this.withRevisionSeq(acceptedEvent, nextSeq);
              this.updateSeenEntryEvent(prevSeen, stampedEvent);
              prevSeen.ts = nowWall;
              prevSeen.revisionSeq = nextSeq;
              if (remoteContentChanged) {
                const emitTs = Number.isFinite(effectiveIngestedMs) ? effectiveIngestedMs : nowWall;
                prevSeen.fingerprint = effectiveFp;
                prevSeen.persistedFingerprint = effectiveFp;
                prevSeen.lastEmittedAtMs = emitTs;
                if (!this.destroyed) {
                  this.subject.next(stampedEvent);
                  this.markLocallyBroadcast(normalizedEvent.id, nextSeq);
                }
                accepted += 1;
                acceptedEventIds.push(normalizedEvent.id);
                if (
                  (this.foldJournal?.enabled ||
                    typeof this.foldJournal?.tryInitialize === 'function') &&
                  !this.destroyed
                ) {
                  const drained = await this.drainPendingFoldRevisions(
                    normalizedEvent.id,
                    nextSeq,
                    {
                      event: stampedEvent,
                      seq: nextSeq,
                      fingerprint: effectiveFp,
                      emitTs,
                      isRevision: nextSeq > 1,
                    },
                  );
                  if (drained > prevSeen.foldPublishedSeq) {
                    prevSeen.foldPublishedSeq = drained;
                  }
                }
                return;
              }
              if (
                !this.destroyed &&
                Number.isFinite(effectiveIngestedMs) &&
                isOngoingEventActive(stampedEvent, effectiveIngestedMs) &&
                effectiveIngestedMs - prevSeen.lastEmittedAtMs >= ONGOING_REFRESH_EMIT_INTERVAL_MS
              ) {
                prevSeen.lastEmittedAtMs = effectiveIngestedMs;
                this.subject.next(stampedEvent);
                this.markLocallyBroadcast(normalizedEvent.id, nextSeq);
              }
            }
            deduplicated += 1;
            return;
          }

          // Persist BEFORE emitting; defer lifecycle-sensitive publication if persistence fails.
          let persistedNow = alreadyPersisted;
          let acceptedEvent = normalizedEvent;
          let nextRevisionSeq = alreadyEmitted ? prevSeen.revisionSeq : prevSeen.revisionSeq + 1;
          if (this.eventRepo && !alreadyPersisted && !this.destroyed) {
            try {
              const res = await this.upsertEventWithUncommittedWait(normalizedEvent);
              if (!res.accepted) {
                if (res.supersededByUncommitted) {
                  markFailed(normalizedEvent.id);
                  return;
                }
                if (res.current) {
                  await this.reconcileRejectedBranchA(
                    normalizedEvent.id,
                    prevSeen,
                    res.current,
                    res.revisionSeq,
                    true,
                  );
                }
                deduplicated += 1;
                return;
              }
              persistedNow = true;
              if (res.current) {
                acceptedEvent = res.current;
              }
              if (typeof res.revisionSeq === 'number') {
                nextRevisionSeq = res.revisionSeq;
              }
            } catch (err) {
              const isPermanent = Boolean(
                (err as { isPermanentValidationError?: boolean } | null)
                  ?.isPermanentValidationError,
              );
              this.logger.warn(`Failed to persist event ${normalizedEvent.id}: ${err}`);
              markFailed(normalizedEvent.id, isPermanent);
              return;
            }
          }
          if (this.destroyed) {
            markFailed(normalizedEvent.id);
            return;
          }

          const effectiveFp =
            acceptedEvent === normalizedEvent
              ? fingerprint
              : this.eventUpdateFingerprint(acceptedEvent);
          const effectiveIngestedMs =
            acceptedEvent === normalizedEvent
              ? candIngestedMs
              : this.readEventIngestedAtMs(acceptedEvent);
          const emitTs = Number.isFinite(effectiveIngestedMs) ? effectiveIngestedMs : Date.now();
          const stampedEvent = this.withRevisionSeq(acceptedEvent, nextRevisionSeq);
          const entry = this.setSeenEntry(normalizedEvent.id, {
            ts: Date.now(),
            fingerprint: effectiveFp,
            persistedFingerprint: persistedNow ? effectiveFp : prevSeen.persistedFingerprint,
            lastEmittedAtMs: alreadyEmitted ? prevSeen.lastEmittedAtMs : emitTs,
            revisionSeq: nextRevisionSeq,
            foldPublishedSeq: alreadyEmitted ? prevSeen.foldPublishedSeq : 0,
            event: stampedEvent,
          });
          if (!alreadyEmitted) {
            this.subject.next(stampedEvent);
            this.markLocallyBroadcast(normalizedEvent.id, nextRevisionSeq);
          }
          accepted += 1;
          acceptedEventIds.push(normalizedEvent.id);

          if (
            (this.foldJournal?.enabled || typeof this.foldJournal?.tryInitialize === 'function') &&
            !this.destroyed &&
            (!alreadyEmitted || entry.foldPublishedSeq < nextRevisionSeq)
          ) {
            const drained = await this.drainPendingFoldRevisions(
              normalizedEvent.id,
              nextRevisionSeq,
              {
                event: stampedEvent,
                seq: nextRevisionSeq,
                fingerprint: effectiveFp,
                emitTs,
                isRevision: true,
              },
            );
            if (drained > entry.foldPublishedSeq) {
              entry.foldPublishedSeq = drained;
            }
          }
          return;
        }

        // Branch B: not in `seen` (first sight or post-restart / post-1h expiry).
        // Check DB before cross-source content dedup for lifecycle-aware events so
        // a closure for an already-persisted event is never dropped as a duplicate.
        let isRevisionOfExisting = false;
        let lookupFailed = false;
        let branchBRevisionSeq = 1;
        let existingInDb: GlobalEvent | null = null;
        let existingDbFp: string | null = null;
        if (
          this.supportsRevisionUpdates(normalizedEvent) &&
          typeof this.eventRepo?.getEventById === 'function'
        ) {
          try {
            existingInDb = await this.eventRepo.getEventById(normalizedEvent.id, {
              rawLifecycle: true,
              includeUncommitted: true,
            });
          } catch (err) {
            lookupFailed = true;
            this.logger.warn(`getEventById failed for ${normalizedEvent.id}: ${err}`);
          }
          if (existingInDb) {
            let existingIngested = this.readEventIngestedAtMs(existingInDb);
            let existingFp = this.eventUpdateFingerprint(existingInDb);
            existingDbFp = existingFp;
            let lifecycle: Awaited<ReturnType<NonNullable<EventRepository['getLifecycleState']>>> =
              null;
            let lifecycleLookupFailed = false;
            if (typeof this.eventRepo?.getLifecycleState === 'function') {
              try {
                lifecycle = await this.eventRepo.getLifecycleState(normalizedEvent.id, {
                  includeSnapshots: false,
                });
              } catch (err) {
                lifecycleLookupFailed = true;
                this.logger.warn(`getLifecycleState failed for ${normalizedEvent.id}: ${err}`);
              }
            }
            if (lifecycle?.liveEvent) {
              existingInDb = lifecycle.liveEvent;
              existingIngested = this.readEventIngestedAtMs(existingInDb);
              existingFp = this.eventUpdateFingerprint(existingInDb);
              existingDbFp = existingFp;
            }
            const durableSeq = lifecycle?.revisionSeq ?? 1;
            const durableFoldSeq = lifecycle?.foldPublishedSeq ?? 0;

            if (lifecycle && !lifecycle.liveMatchesLedger) {
              const durablyClosed =
                lifecycle.committedClosed ??
                (lifecycle.closed &&
                  (lifecycle.liveCommittedSeq === undefined ||
                    lifecycle.liveCommittedSeq >= lifecycle.revisionSeq));
              if (
                durablyClosed &&
                !shouldAcceptEventRevision(
                  { ongoing: false, endTimestamp: new Date() },
                  normalizedEvent,
                  true,
                )
              ) {
                deduplicated += 1;
                return;
              }
              // Fall through to upsertEvent so an interrupted write or source revert aligns live with ledger.
              isRevisionOfExisting = true;
              branchBRevisionSeq = durableSeq;
            } else if (!shouldAcceptEventRevision(existingInDb, normalizedEvent, true)) {
              if (lifecycleLookupFailed) {
                markFailed(normalizedEvent.id);
                return;
              }
              const existingEmitTs = Number.isFinite(existingIngested) ? existingIngested : nowWall;
              let foldPublished = durableFoldSeq;
              if (
                lifecycle &&
                this.foldJournal?.enabled &&
                !this.destroyed &&
                durableFoldSeq < durableSeq
              ) {
                const drained = await this.drainPendingFoldRevisions(
                  normalizedEvent.id,
                  durableSeq,
                  {
                    event: existingInDb,
                    seq: durableSeq,
                    fingerprint: existingFp,
                    emitTs: existingEmitTs,
                    isRevision: durableSeq > 1,
                  },
                );
                if (drained > foldPublished) foldPublished = drained;
              }
              this.setSeenEntry(normalizedEvent.id, {
                ts: Date.now(),
                fingerprint: existingFp,
                persistedFingerprint: existingFp,
                lastEmittedAtMs: existingEmitTs,
                revisionSeq: durableSeq,
                foldPublishedSeq: foldPublished,
                event: existingInDb,
              });
              if (
                !this.destroyed &&
                this.shouldBroadcastForReplica(normalizedEvent.id, durableSeq, lifecycle)
              ) {
                this.subject.next(existingInDb);
                this.markLocallyBroadcast(normalizedEvent.id, durableSeq);
              }
              deduplicated += 1;
              return;
            } else if (existingFp === fingerprint) {
              if (lifecycleLookupFailed) {
                markFailed(normalizedEvent.id);
                return;
              }
              let refreshedSeq = durableSeq;
              let remoteContentChanged = false;
              let acceptedEvent = normalizedEvent;
              const coldCollectorAdvanced = this.hasNewerCollectorOrder(
                existingInDb,
                normalizedEvent,
              );
              const coldServerAdvanced =
                Number.isFinite(candIngestedMs) &&
                (!Number.isFinite(existingIngested) || candIngestedMs > existingIngested);
              // Persist newer collector or ingestion watermarks for ALL revision-aware events (including closed ones).
              if (this.eventRepo && (coldCollectorAdvanced || coldServerAdvanced)) {
                if (this.destroyed) {
                  markFailed(normalizedEvent.id);
                  return;
                }
                try {
                  const res = await this.upsertEventWithUncommittedWait(normalizedEvent);
                  if (!res.accepted) {
                    if (res.supersededByUncommitted) {
                      markFailed(normalizedEvent.id);
                      return;
                    }
                    if (res.current) {
                      await this.reconcileRejectedBranchB(
                        normalizedEvent.id,
                        res.current,
                        res.revisionSeq,
                        existingFp,
                        nowWall,
                      );
                    }
                    deduplicated += 1;
                    return;
                  }
                  if (res.current) {
                    acceptedEvent = res.current;
                  }
                  if (typeof res.revisionSeq === 'number') {
                    refreshedSeq = Math.max(durableSeq, res.revisionSeq);
                  }
                  remoteContentChanged = res.contentChanged === true || refreshedSeq > durableSeq;
                } catch (err) {
                  const isPermanent = Boolean(
                    (err as { isPermanentValidationError?: boolean } | null)
                      ?.isPermanentValidationError,
                  );
                  this.logger.warn(
                    `Failed to refresh event watermark ${normalizedEvent.id}: ${err}`,
                  );
                  markFailed(normalizedEvent.id, isPermanent);
                  return;
                }
              }
              const effectiveFp =
                acceptedEvent === normalizedEvent
                  ? fingerprint
                  : this.eventUpdateFingerprint(acceptedEvent);
              const effectiveIngestedMs =
                acceptedEvent === normalizedEvent
                  ? candIngestedMs
                  : this.readEventIngestedAtMs(acceptedEvent);
              const prevEmitMs = Number.isFinite(existingIngested) ? existingIngested : nowWall;
              let foldPublished = durableFoldSeq;
              if (
                (lifecycle || remoteContentChanged) &&
                (this.foldJournal?.enabled ||
                  typeof this.foldJournal?.tryInitialize === 'function') &&
                !this.destroyed &&
                durableFoldSeq < refreshedSeq
              ) {
                const drained = await this.drainPendingFoldRevisions(
                  normalizedEvent.id,
                  refreshedSeq,
                  {
                    event: acceptedEvent,
                    seq: refreshedSeq,
                    fingerprint: effectiveFp,
                    emitTs: prevEmitMs,
                    isRevision: refreshedSeq > 1,
                  },
                );
                if (drained > foldPublished) foldPublished = drained;
              }
              const shouldEmitHeartbeat =
                !this.destroyed &&
                isOngoingEventActive(acceptedEvent, effectiveIngestedMs) &&
                Number.isFinite(effectiveIngestedMs) &&
                effectiveIngestedMs - prevEmitMs >= ONGOING_REFRESH_EMIT_INTERVAL_MS;
              const shouldBroadcastReplica =
                !this.destroyed &&
                (remoteContentChanged ||
                  this.shouldBroadcastForReplica(normalizedEvent.id, refreshedSeq, lifecycle));
              const stampedRefresh = this.withRevisionSeq(acceptedEvent, refreshedSeq);
              this.setSeenEntry(normalizedEvent.id, {
                ts: Date.now(),
                fingerprint: effectiveFp,
                persistedFingerprint: effectiveFp,
                lastEmittedAtMs:
                  remoteContentChanged && Number.isFinite(effectiveIngestedMs)
                    ? effectiveIngestedMs
                    : shouldEmitHeartbeat
                      ? effectiveIngestedMs
                      : prevEmitMs,
                revisionSeq: refreshedSeq,
                foldPublishedSeq: foldPublished,
                event: stampedRefresh,
              });
              if (shouldEmitHeartbeat || shouldBroadcastReplica) {
                this.subject.next(stampedRefresh);
                this.markLocallyBroadcast(normalizedEvent.id, refreshedSeq);
              }
              if (remoteContentChanged) {
                accepted += 1;
                acceptedEventIds.push(normalizedEvent.id);
              } else {
                deduplicated += 1;
              }
              return;
            } else {
              isRevisionOfExisting = true;
              branchBRevisionSeq = durableSeq + 1;
            }
          } else if (!lookupFailed && typeof this.eventRepo?.getLifecycleState === 'function') {
            // Live doc may have expired via TTL while the no-TTL ledger persists; never drop a
            // post-TTL closure or revision as a cross-source content duplicate.
            try {
              const postTtlLifecycle = await this.eventRepo.getLifecycleState(normalizedEvent.id, {
                includeSnapshots: false,
              });
              if (postTtlLifecycle) {
                isRevisionOfExisting = true;
                branchBRevisionSeq = postTtlLifecycle.revisionSeq + 1;
              }
            } catch (err) {
              lookupFailed = true;
              this.logger.warn(`getLifecycleState failed for ${normalizedEvent.id}: ${err}`);
            }
          }
        }

        if (!isRevisionOfExisting && !lookupFailed && this.isContentDuplicate(normalizedEvent)) {
          deduplicated += 1;
          return;
        }

        // Persist BEFORE emitting; defer lifecycle-sensitive publication if persistence fails.
        let persistedNow = !this.eventRepo;
        let createdFreshB = false;
        let acceptedEventB = normalizedEvent;
        if (this.eventRepo && !this.destroyed) {
          try {
            const res = await this.upsertEventWithUncommittedWait(normalizedEvent);
            if (!res.accepted) {
              if (res.supersededByUncommitted) {
                markFailed(normalizedEvent.id);
                return;
              }
              if (res.current) {
                await this.reconcileRejectedBranchB(
                  normalizedEvent.id,
                  res.current,
                  res.revisionSeq,
                  existingDbFp,
                  Date.now(),
                );
              }
              deduplicated += 1;
              return;
            }
            persistedNow = true;
            createdFreshB = res.createdFresh === true;
            if (res.current) {
              acceptedEventB = res.current;
            }
            if (typeof res.revisionSeq === 'number') {
              branchBRevisionSeq = res.revisionSeq;
            }
          } catch (err) {
            const isPermanent = Boolean(
              (err as { isPermanentValidationError?: boolean } | null)?.isPermanentValidationError,
            );
            this.logger.warn(`Failed to persist event ${normalizedEvent.id}: ${err}`);
            if (isPermanent) {
              markFailed(normalizedEvent.id, true);
              return;
            }
            if (this.supportsRevisionUpdates(normalizedEvent)) {
              markFailed(normalizedEvent.id);
              return;
            }
          }
        }
        if (this.destroyed) {
          markFailed(normalizedEvent.id);
          return;
        }

        if (!isRevisionOfExisting && persistedNow) {
          this.recordContentSignature(acceptedEventB);
        }

        const effectiveFpB =
          acceptedEventB === normalizedEvent
            ? fingerprint
            : this.eventUpdateFingerprint(acceptedEventB);
        const effectiveIngestedMsB =
          acceptedEventB === normalizedEvent
            ? candIngestedMs
            : this.readEventIngestedAtMs(acceptedEventB);
        const emitTs = Number.isFinite(effectiveIngestedMsB) ? effectiveIngestedMsB : Date.now();
        const stampedEventB = this.withRevisionSeq(acceptedEventB, branchBRevisionSeq);
        const entryB = this.setSeenEntry(normalizedEvent.id, {
          ts: Date.now(),
          fingerprint: effectiveFpB,
          persistedFingerprint: persistedNow ? effectiveFpB : null,
          lastEmittedAtMs: emitTs,
          revisionSeq: branchBRevisionSeq,
          foldPublishedSeq: 0,
          event: stampedEventB,
        });
        this.subject.next(stampedEventB);
        this.markLocallyBroadcast(normalizedEvent.id, branchBRevisionSeq);
        accepted += 1;
        acceptedEventIds.push(normalizedEvent.id);

        // Emit to the Fold journal ONLY after durable persistence succeeds so a failed
        // initial write never permanently occupies Fold rev 1 with stale content.
        if (persistedNow && this.foldJournal?.enabled && !this.destroyed) {
          const fallbackSpec = {
            event: stampedEventB,
            seq: branchBRevisionSeq,
            fingerprint: effectiveFpB,
            emitTs,
            isRevision: isRevisionOfExisting || branchBRevisionSeq > 1,
          };
          if (useBatchFoldDrain) {
            batchFoldDrains.push({
              eventId: normalizedEvent.id,
              upToSeq: branchBRevisionSeq,
              createdFresh: createdFreshB && !isRevisionOfExisting,
              fallback: fallbackSpec,
              entry: entryB,
            });
          } else {
            const drained = await this.drainPendingFoldRevisions(
              normalizedEvent.id,
              branchBRevisionSeq,
              fallbackSpec,
            );
            if (drained > entryB.foldPublishedSeq) {
              entryB.foldPublishedSeq = drained;
            }
          }
        }
      });
    }

    if (batchFoldDrains.length > 0 && !this.destroyed && this.foldJournal?.enabled) {
      await this.drainBatchFoldRevisions(batchFoldDrains);
    }

    return failedEventIds.length > 0 ||
      permanentFailedEventIds.length > 0 ||
      acceptedEventIds.length > 0
      ? {
          accepted,
          deduplicated,
          ...(acceptedEventIds.length > 0 ? { acceptedEventIds } : {}),
          ...(failedEventIds.length > 0 ? { failedEventIds } : {}),
          ...(permanentFailedEventIds.length > 0 ? { permanentFailedEventIds } : {}),
        }
      : { accepted, deduplicated };
  }

  private async processEvents(events: GlobalEvent[]): Promise<void> {
    await this.ingestExternalEvents(events);
  }

  // ---------------------------------------------------------------------------
  // Deduplication
  // ---------------------------------------------------------------------------

  private readEventIngestedAtMs(event: GlobalEvent): number {
    return readRevisionIngestedAtMs(event);
  }

  private canonicalizeForFingerprint(value: unknown, depth = 0): unknown {
    return canonicalizeSubstantiveMetadata(value, MAX_CANONICAL_METADATA_DEPTH, depth);
  }

  private computeSubstantiveSnapshotFingerprint(rowEvent: unknown): string | null {
    if (!rowEvent || typeof rowEvent !== 'object' || Array.isArray(rowEvent)) {
      return null;
    }
    try {
      const rec = rowEvent as Record<string, unknown>;
      const rawMeta =
        rec['metadata'] && typeof rec['metadata'] === 'object' && !Array.isArray(rec['metadata'])
          ? (rec['metadata'] as Record<string, unknown>)
          : {};
      const toMs = (val: unknown): number | null => {
        if (val instanceof Date) {
          return Number.isFinite(val.getTime()) ? val.getTime() : null;
        }
        if (typeof val === 'string') {
          const ms = Date.parse(val);
          return Number.isFinite(ms) ? ms : null;
        }
        if (typeof val === 'number' && Number.isFinite(val)) {
          return Object.is(val, -0) ? 0 : val;
        }
        return null;
      };
      const canonNum = (v: unknown): number =>
        typeof v === 'number' && Number.isFinite(v) ? (Object.is(v, -0) ? 0 : v) : 0;
      const lifecycleState = readEventLifecycleState({
        timestamp: rec['timestamp'],
        ongoing: typeof rec['ongoing'] === 'boolean' ? rec['ongoing'] : undefined,
        endTimestamp: rec['endTimestamp'],
        metadata: rawMeta,
      });
      const endTimestampMs = lifecycleState.isClosed
        ? toMs(rec['endTimestamp'] ?? rawMeta['endDate'])
        : null;
      const rawLoc =
        rec['location'] && typeof rec['location'] === 'object' && !Array.isArray(rec['location'])
          ? (rec['location'] as Record<string, unknown>)
          : undefined;
      const canonical = JSON.stringify({
        source: typeof rec['source'] === 'string' ? rec['source'] : '',
        category: typeof rec['category'] === 'string' ? rec['category'] : '',
        severity: typeof rec['severity'] === 'string' ? rec['severity'] : '',
        timestamp: toMs(rec['timestamp']),
        endTimestamp: endTimestampMs,
        ongoing: lifecycleState.isOngoing,
        title: typeof rec['title'] === 'string' ? rec['title'] : '',
        description: typeof rec['description'] === 'string' ? rec['description'] : '',
        lat: canonNum(rawLoc?.['lat']),
        lng: canonNum(rawLoc?.['lng']),
        label: typeof rawLoc?.['label'] === 'string' ? rawLoc['label'] : '',
        countryCode: typeof rawLoc?.['countryCode'] === 'string' ? rawLoc['countryCode'] : '',
        region: typeof rawLoc?.['region'] === 'string' ? rawLoc['region'] : '',
        mag: canonNum(rec['magnitude']),
        metadata: canonicalizeSubstantiveMetadata(rawMeta) ?? {},
      });
      return createHash('sha256').update(canonical).digest('hex');
    } catch {
      return null;
    }
  }

  private eventUpdateFingerprint(event: GlobalEvent): string {
    const loc = event.location;
    const canonNum = (v: unknown): number =>
      typeof v === 'number' && Number.isFinite(v) ? (Object.is(v, -0) ? 0 : v) : 0;
    const lat = canonNum(loc?.lat);
    const lng = canonNum(loc?.lng);
    const mag = canonNum(event.magnitude);
    const tsMs = Date.parse(event.timestamp);
    const payload = JSON.stringify({
      source: event.source,
      category: event.category,
      severity: event.severity,
      timestamp: Number.isFinite(tsMs) ? new Date(tsMs).toISOString() : event.timestamp,
      title: event.title,
      description: event.description,
      lat,
      lng,
      label: loc?.label ?? '',
      countryCode: loc?.countryCode ?? '',
      region: loc?.region ?? '',
      mag,
      metadata: this.canonicalizeForFingerprint(event.metadata ?? {}),
    });
    return createHash('sha256').update(payload).digest('hex');
  }

  /**
   * True when this event describes the same happening (same category, location
   * anchor, similar title, close in time) as one already accepted in the window
   * — even though it carries a different source id. Pure read-only check so
   * failed saves never suppress another source's report.
   */
  private isContentDuplicate(event: GlobalEvent): boolean {
    const tokens = contentTokens(event.title, event.location?.label);
    if (tokens.size === 0) return false; // can't judge — keep it
    const time = new Date(event.timestamp).getTime();

    for (const sig of this.recentSignatures) {
      // Only cross-source reports of the same event are duplicates; distinct
      // events from one structured source (e.g. many EONET wildfires) are not.
      if (sig.source === event.source) continue;
      if (sig.category !== event.category) continue;
      if (!sameLocation(sig.location, event.location)) continue;
      if (Number.isFinite(time) && Math.abs(sig.time - time) > CONTENT_DEDUP_WINDOW_MS) continue;
      if (overlapCoefficient(tokens, sig.tokens) >= CONTENT_DEDUP_OVERLAP) return true;
    }

    return false;
  }

  private recordContentSignature(event: GlobalEvent): void {
    const tokens = contentTokens(event.title, event.location?.label);
    if (tokens.size === 0) return;
    this.recentSignatures.push({
      tokens,
      location: event.location,
      category: event.category,
      time: new Date(event.timestamp).getTime(),
      source: event.source,
    });
  }

  /** Remove entries older than the dedup window. */
  private pruneDedup(): void {
    const cutoff = Date.now() - DEDUP_WINDOW_MS;
    for (const [id, entry] of this.seen) {
      if (entry.ts < cutoff) {
        this.deleteSeenEntry(id);
      }
    }
    this.enforceSeenBounds();
    // Bound the signature store. Correctness is enforced by the per-event time
    // check in isContentDuplicate (events far apart in time never match), so
    // this only caps memory — drop the oldest-inserted signatures past the cap.
    if (this.recentSignatures.length > MAX_CONTENT_SIGNATURES) {
      this.recentSignatures.splice(0, this.recentSignatures.length - MAX_CONTENT_SIGNATURES);
    }
  }

  private sanitizeEvent(event: GlobalEvent): GlobalEvent {
    const nowMs = Date.now();
    const maxFutureMs = nowMs + MAX_INGESTED_AT_FUTURE_SKEW_MS;
    let metadata = normalizeEventLifecycleMetadata(event.timestamp, event.metadata, maxFutureMs);
    const metaProvObj =
      metadata['provenance'] &&
      typeof metadata['provenance'] === 'object' &&
      !Array.isArray(metadata['provenance'])
        ? (metadata['provenance'] as Record<string, unknown>)
        : undefined;
    const rawIngestedVal = event.provenance?.ingestedAt ?? metaProvObj?.['ingestedAt'];
    const rawIngestedIso =
      typeof rawIngestedVal === 'string'
        ? normalizeIsoTimestamp(rawIngestedVal)
        : rawIngestedVal instanceof Date
          ? normalizeIsoTimestamp(rawIngestedVal)
          : null;
    const rawIngestedMs = rawIngestedIso
      ? Date.parse(rawIngestedIso)
      : typeof rawIngestedVal === 'string'
        ? Date.parse(rawIngestedVal)
        : Number.NaN;
    const clampedIngestedMs = clampIngestedAtMs(rawIngestedMs, nowMs);
    let provenance = event.provenance;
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
        provenance = { ...event.provenance, ingestedAt: clampedIso };
      }
    }
    return {
      ...event,
      title: event.title?.trim() || `${event.source} event`,
      description: this.getEventDescription(event.description, event.title, event.source),
      location: this.sanitizeLocation(event.location),
      metadata,
      ...(provenance !== undefined ? { provenance } : {}),
    };
  }

  private getEventDescription(
    description: string | null | undefined,
    title: string,
    source: string,
  ): string {
    const trimmed = description?.trim();
    if (trimmed) return trimmed;

    const cleanTitle = title?.trim() || 'Untitled event';
    return `${source}: ${cleanTitle}`;
  }

  private sanitizeLocation(location: GeoLocation): GeoLocation {
    const lat = Number.isFinite(location.lat) ? Math.max(-90, Math.min(90, location.lat)) : 0;
    const lng = Number.isFinite(location.lng)
      ? ((((location.lng + 180) % 360) + 360) % 360) - 180
      : 0;

    return {
      ...location,
      lat,
      lng,
      label: location.label?.trim() || location.region?.trim() || 'Unknown',
    };
  }

  // ---------------------------------------------------------------------------
  // Normalization — USGS
  // ---------------------------------------------------------------------------

  private normalizeUsgs(signal: ExternalSignal): GlobalEvent | null {
    const coords = signal.metadata['coordinates'] as
      | { latitude?: number; longitude?: number }
      | undefined;

    const lat = coords?.latitude ?? 0;
    const lng = coords?.longitude ?? 0;
    const mag = (signal.metadata['mag'] as number) ?? 0;

    const location: GeoLocation = {
      lat,
      lng,
      label: (signal.metadata['place'] as string) || 'Unknown',
    };

    return {
      id: signal.id,
      source: 'USGS',
      category: 'environmental' as EventCategory,
      severity: this.usgsSevseverity(mag),
      title: signal.title,
      description: this.getEventDescription(signal.description, signal.title, 'USGS'),
      timestamp: signal.timestamp,
      location,
      magnitude: signal.magnitude,
      metadata: signal.metadata,
      expiresAt: new Date(Date.now() + DEFAULT_EVENT_TTL_MS).toISOString(),
    };
  }

  private usgsSevseverity(mag: number): EventSeverity {
    if (mag >= 7.5) return 'critical';
    if (mag >= 6.0) return 'high';
    if (mag >= 5.0) return 'medium';
    return 'low';
  }

  // ---------------------------------------------------------------------------
  // Normalization — ACLED
  // ---------------------------------------------------------------------------

  private normalizeAcled(signal: ExternalSignal): GlobalEvent | null {
    const country = (signal.metadata['country'] as string) || '';
    const place = (signal.metadata['location'] as string) || '';
    const coords = signal.metadata['coordinates'] as
      | { latitude?: number; longitude?: number }
      | undefined;
    const resolved = resolveCountryCode(country);
    const countryCode = resolved?.code ?? resolveCountryIso2(country);

    // Prefer ACLED's exact incident coordinates — a conflict event is a
    // specific place, not a country centroid. Fall back to the country
    // centroid only when the event carries no coordinates.
    const location: GeoLocation =
      coords && Number.isFinite(coords.latitude) && Number.isFinite(coords.longitude)
        ? {
            lat: coords.latitude ?? 0,
            lng: coords.longitude ?? 0,
            label: place || country || 'Unknown',
            ...(countryCode ? { countryCode } : {}),
            region: 'geocoded',
          }
        : resolved
          ? {
              lat: resolved.lat,
              lng: resolved.lng,
              label: place || resolved.label,
              ...(countryCode ? { countryCode } : {}),
              region: (signal.metadata['region'] as string) || undefined,
            }
          : {
              lat: 0,
              lng: 0,
              label: country || 'Unknown',
              region: (signal.metadata['region'] as string) || undefined,
            };

    const fatalities = (signal.metadata['fatalities'] as number) ?? 0;

    return {
      id: signal.id,
      source: 'ACLED',
      category: 'political' as EventCategory,
      severity: this.acledSeverity(fatalities),
      title: signal.title,
      description: this.getEventDescription(signal.description, signal.title, 'ACLED'),
      timestamp: signal.timestamp,
      location,
      magnitude: signal.magnitude,
      metadata: signal.metadata,
      expiresAt: new Date(Date.now() + DEFAULT_EVENT_TTL_MS).toISOString(),
    };
  }

  private acledSeverity(fatalities: number): EventSeverity {
    if (fatalities >= 50) return 'critical';
    if (fatalities >= 10) return 'high';
    if (fatalities >= 1) return 'medium';
    return 'low';
  }

  // ---------------------------------------------------------------------------
  // Normalization — GDELT
  // ---------------------------------------------------------------------------

  private normalizeGdelt(signal: ExternalSignal): GlobalEvent | null {
    const country = (signal.metadata['country'] as string) || '';
    const resolved = resolveCountryCode(country);
    const countryCode = resolved?.code ?? resolveCountryIso2(country);

    const location: GeoLocation = resolved
      ? {
          lat: resolved.lat,
          lng: resolved.lng,
          label: resolved.label,
          ...(countryCode ? { countryCode } : {}),
        }
      : {
          lat: 0,
          lng: 0,
          label: country || 'Unknown',
        };

    const tone = Math.abs((signal.metadata['tone'] as number) ?? 0);

    return {
      id: signal.id,
      source: 'GDELT',
      category: 'media' as EventCategory,
      severity: this.gdeltSeverity(tone),
      title: signal.title,
      description: this.getEventDescription(signal.description, signal.title, 'GDELT'),
      timestamp: signal.timestamp,
      location,
      magnitude: signal.magnitude,
      metadata: signal.metadata,
      expiresAt: new Date(Date.now() + DEFAULT_EVENT_TTL_MS).toISOString(),
    };
  }

  private hasNewerCollectorOrder(prev: GlobalEvent, candidate: GlobalEvent): boolean {
    const candNode = readSidecarCollectorNodeId(candidate);
    if (!candNode) return false;
    const prevNode = readSidecarCollectorNodeId(prev);
    if (prevNode !== candNode) return false;
    const candColMs = readSidecarCollectorOrderMs(candidate);
    if (!Number.isFinite(candColMs)) return false;
    const prevColMs = readSidecarCollectorOrderMs(prev);
    return !Number.isFinite(prevColMs) || candColMs > prevColMs;
  }

  private gdeltSeverity(absTone: number): EventSeverity {
    if (absTone >= 15) return 'critical';
    if (absTone >= 10) return 'high';
    if (absTone >= 5) return 'medium';
    return 'low';
  }

  // ---------------------------------------------------------------------------
  // Normalization — GDACS
  // ---------------------------------------------------------------------------

  private normalizeGdacs(signal: ExternalSignal): GlobalEvent | null {
    const coords = signal.metadata['coordinates'] as
      | { latitude?: number; longitude?: number }
      | undefined;

    const lat = coords?.latitude ?? 0;
    const lng = coords?.longitude ?? 0;

    const location: GeoLocation = {
      lat,
      lng,
      label: (signal.metadata['country'] as string) || signal.title || 'Unknown',
    };

    return {
      id: signal.id,
      source: 'GDACS',
      category: 'environmental' as EventCategory,
      severity: this.gdacsSeverity(signal.magnitude),
      title: signal.title,
      description: this.getEventDescription(signal.description, signal.title, 'GDACS'),
      timestamp: signal.timestamp,
      location,
      magnitude: signal.magnitude,
      metadata: signal.metadata,
      expiresAt: new Date(Date.now() + DEFAULT_EVENT_TTL_MS).toISOString(),
    };
  }

  private gdacsSeverity(magnitude: number): EventSeverity {
    if (magnitude >= 0.9) return 'critical';
    if (magnitude >= 0.7) return 'high';
    if (magnitude >= 0.4) return 'medium';
    return 'low';
  }

  // ---------------------------------------------------------------------------
  // Normalization — NASA EONET
  // ---------------------------------------------------------------------------

  private normalizeWeather(signal: ExternalSignal): GlobalEvent | null {
    const coords = signal.metadata['coordinates'] as
      | { latitude?: number; longitude?: number }
      | undefined;
    if (!Number.isFinite(coords?.latitude) || !Number.isFinite(coords?.longitude)) return null;
    return {
      id: signal.id,
      source: 'Open-Meteo',
      category: 'environmental' as EventCategory,
      severity: this.magnitudeSeverity(signal.magnitude),
      title: signal.title,
      description: this.getEventDescription(signal.description, signal.title, 'Open-Meteo'),
      timestamp: signal.timestamp,
      location: {
        lat: coords?.latitude ?? 0,
        lng: coords?.longitude ?? 0,
        label: (signal.metadata['place'] as string) ?? 'Severe weather',
      },
      magnitude: signal.magnitude,
      metadata: signal.metadata,
      expiresAt: new Date(Date.now() + DEFAULT_EVENT_TTL_MS).toISOString(),
    };
  }

  private normalizeMaritime(signal: ExternalSignal): GlobalEvent | null {
    const coords = signal.metadata['coordinates'] as
      | { latitude?: number; longitude?: number }
      | undefined;
    if (!Number.isFinite(coords?.latitude) || !Number.isFinite(coords?.longitude)) return null;
    const lat = coords?.latitude ?? 0;
    const lng = coords?.longitude ?? 0;
    const eez = (signal.metadata['eez'] as string[] | undefined)?.[0];
    return {
      id: signal.id,
      source: 'Global Fishing Watch',
      category: 'maritime' as EventCategory,
      severity: this.magnitudeSeverity(signal.magnitude),
      title: signal.title,
      description: this.getEventDescription(
        signal.description,
        signal.title,
        'Global Fishing Watch',
      ),
      timestamp: signal.timestamp,
      location: {
        lat,
        lng,
        // At-sea events rarely have a place name; label with the EEZ if known,
        // else coordinates (never a category name — the tactical-map lesson).
        label:
          eez ??
          `${Math.abs(lat).toFixed(1)}°${lat >= 0 ? 'N' : 'S'} ${Math.abs(lng).toFixed(1)}°${lng >= 0 ? 'E' : 'W'}`,
      },
      magnitude: signal.magnitude,
      metadata: signal.metadata,
      expiresAt: new Date(Date.now() + DEFAULT_EVENT_TTL_MS).toISOString(),
    };
  }

  private normalizeEonet(signal: ExternalSignal): GlobalEvent | null {
    const coords = signal.metadata['coordinates'] as
      | { latitude?: number; longitude?: number }
      | undefined;
    if (!Number.isFinite(coords?.latitude) || !Number.isFinite(coords?.longitude)) return null;

    const lat = coords?.latitude ?? 0;
    const lng = coords?.longitude ?? 0;
    const location: GeoLocation = {
      lat,
      lng,
      // A location label must name a PLACE — the category ("Wildfires") ends up
      // printed as a zone name on the tactical map otherwise. EONET titles are
      // usually "Wildfire Bear, Denali, Alaska": the place is what follows the
      // first comma. Fall back to a headline geocode, then raw coordinates.
      label: eonetPlaceLabel(signal.title, lat, lng),
    };

    return {
      id: signal.id,
      source: 'NASA EONET',
      category: 'environmental' as EventCategory,
      severity: this.magnitudeSeverity(signal.magnitude),
      title: signal.title,
      description: this.getEventDescription(signal.description, signal.title, 'NASA EONET'),
      timestamp: signal.timestamp,
      location,
      magnitude: signal.magnitude,
      metadata: signal.metadata,
      expiresAt: new Date(Date.now() + DEFAULT_EVENT_TTL_MS).toISOString(),
    };
  }

  // ---------------------------------------------------------------------------
  // Normalization — NOAA/NWS
  // ---------------------------------------------------------------------------

  private normalizeNws(signal: ExternalSignal): GlobalEvent | null {
    const coords = signal.metadata['coordinates'] as
      | { latitude?: number; longitude?: number }
      | undefined;
    if (!Number.isFinite(coords?.latitude) || !Number.isFinite(coords?.longitude)) return null;

    const sev = (signal.metadata['nwsSeverity'] as string) ?? 'Unknown';
    const location: GeoLocation = {
      lat: coords?.latitude ?? 0,
      lng: coords?.longitude ?? 0,
      label: (signal.metadata['areaDesc'] as string)?.split(';')[0]?.trim() || 'United States',
      countryCode: 'US',
    };

    return {
      id: signal.id,
      source: 'NOAA/NWS',
      category: 'environmental' as EventCategory,
      severity: sev === 'Extreme' ? 'critical' : sev === 'Severe' ? 'high' : 'medium',
      title: signal.title,
      description: this.getEventDescription(signal.description, signal.title, 'NOAA/NWS'),
      timestamp: signal.timestamp,
      location,
      magnitude: signal.magnitude,
      metadata: signal.metadata,
      expiresAt: new Date(Date.now() + DEFAULT_EVENT_TTL_MS).toISOString(),
    };
  }

  private magnitudeSeverity(magnitude: number): EventSeverity {
    if (magnitude >= 0.85) return 'critical';
    if (magnitude >= 0.7) return 'high';
    if (magnitude >= 0.45) return 'medium';
    return 'low';
  }
}
