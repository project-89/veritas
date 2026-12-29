import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import type { GlobalEvent } from '@veritas/analysis';
import { DatabaseService, Repository } from '@veritas/database';
import {
  buildNetworkEventSignatureSuffix,
  normalizeIsoTimestamp,
  ONGOING_EVENT_STALE_WINDOW_MS,
  selectBoundedEventsWithOngoingReserve,
  shouldAcceptEventRevision,
  type TelemetryProvenance,
} from '@veritas/shared/types';
import {
  type GlobalEventArchiveDoc,
  GlobalEventArchiveModel,
  type GlobalEventClosureDoc,
  GlobalEventClosureModel,
  type GlobalEventHistoryDoc,
  GlobalEventHistoryModel,
} from '../schemas/global-event-history.schema';
import { GlobalEventModel } from '../schemas/global-event.schema';

// ---------------------------------------------------------------------------
// Stored document shape (what Mongo actually holds)
// ---------------------------------------------------------------------------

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

function normalizeTitle(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, ' ');
}

function normalizeText(value: string | undefined): string {
  return (value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9,\s-]/g, ' ')
    .replace(/\s+/g, ' ');
}

function roundCoord(value: number): string {
  return Number.isFinite(value) ? value.toFixed(1) : '0.0';
}

function bucketTimestamp(timestamp: Date): string {
  const time = timestamp.getTime();
  if (!Number.isFinite(time)) return 'invalid';
  const bucketMs = 15 * 60 * 1000;
  return String(Math.floor(time / bucketMs));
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
    return `${base}${buildNetworkEventSignatureSuffix(doc.eventId, doc.metadata)}`;
  }
  return base;
}

function hasExactCoordinates(doc: GlobalEventDoc): boolean {
  const coords = doc.metadata['coordinates'] as
    | { latitude?: number; longitude?: number }
    | undefined;
  return Number.isFinite(coords?.latitude) && Number.isFinite(coords?.longitude);
}

function locationSpecificityScore(doc: GlobalEventDoc): number {
  const label = doc.location.label?.trim() ?? '';
  let score = 0;
  if (hasExactCoordinates(doc)) score += 100;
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

function earthquakeMagnitude(doc: GlobalEventDoc): number | null {
  const raw = doc.metadata['mag'];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
}

function isEarthquakeLike(doc: GlobalEventDoc): boolean {
  if (doc.category !== 'environmental') return false;

  const metadataType = normalizeText(
    typeof doc.metadata['type'] === 'string' ? doc.metadata['type'] : '',
  );
  const text = `${normalizeText(doc.title)} ${normalizeText(doc.description)} ${normalizeText(doc.location.label)}`;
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
}

export interface GlobalEventUpsertResult {
  accepted: boolean;
  current?: GlobalEvent;
  revisionSeq?: number;
  contentChanged?: boolean;
}

// ---------------------------------------------------------------------------
// Repository
// ---------------------------------------------------------------------------

@Injectable()
export class GlobalEventRepository implements OnModuleInit {
  private readonly logger = new Logger(GlobalEventRepository.name);
  private repo!: Repository<GlobalEventDoc>;
  private historyRepo?: Repository<GlobalEventHistoryDoc>;
  private archiveRepo?: Repository<GlobalEventArchiveDoc>;
  private closureRepo?: Repository<GlobalEventClosureDoc>;
  private readonly writeLocks = new Map<string, Promise<void>>();
  private initialized = false;

  constructor(private readonly databaseService: DatabaseService) {}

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
    this.initializeRepository();
  }

  private initializeRepository() {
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
      } catch {
        this.logger.warn('GlobalEvent history/archive/closure models already registered');
      }
      this.historyRepo =
        this.databaseService.getRepository<GlobalEventHistoryDoc>('GlobalEventHistory');
      this.archiveRepo =
        this.databaseService.getRepository<GlobalEventArchiveDoc>('GlobalEventArchive');
      try {
        this.closureRepo =
          this.databaseService.getRepository<GlobalEventClosureDoc>('GlobalEventClosure');
      } catch {
        this.closureRepo = undefined;
      }
      this.initialized = true;
      this.logger.log('GlobalEvent repository initialized');
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Failed to initialize GlobalEvent repository: ${err.message}`, err.stack);
    }
  }

  private ensureInitialized() {
    if (!this.initialized) {
      this.initializeRepository();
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
    this.ensureInitialized();
    if (!this.repo.aggregate) return [];
    const now = Date.now();
    const since = new Date(now - options.sinceMs);
    const recentCutoff = new Date(now - options.recentMs);

    interface ZoneRow {
      _id: { row: number; col: number };
      recent: number;
      prior: number;
      recentSources: string[];
      oldest: Date;
    }
    const rows = await this.repo.aggregate<ZoneRow>([
      {
        $match: {
          timestamp: { $gte: since },
          'location.region': { $ne: 'global' },
          'location.label': { $ne: 'Global' },
          $or: [{ source: { $not: /^RSS:/ } }, { 'location.region': 'geocoded' }],
        },
      },
      {
        $addFields: {
          row: {
            $floor: { $divide: [{ $subtract: [90, '$location.lat'] }, options.cellDeg] },
          },
          col: {
            $floor: { $divide: [{ $add: ['$location.lng', 180] }, options.cellDeg] },
          },
          isRecent: { $gte: ['$timestamp', recentCutoff] },
        },
      },
      {
        $group: {
          _id: { row: '$row', col: '$col' },
          recent: { $sum: { $cond: ['$isRecent', 1, 0] } },
          prior: { $sum: { $cond: ['$isRecent', 0, 1] } },
          recentSources: { $addToSet: { $cond: ['$isRecent', '$source', '$$REMOVE'] } },
          oldest: { $min: '$timestamp' },
        },
      },
    ]);
    return rows.map((r) => ({
      row: r._id.row,
      col: r._id.col,
      recent: r.recent,
      prior: r.prior,
      recentSources: r.recentSources ?? [],
      oldest: r.oldest,
    }));
  }

  /**
   * Upsert a GlobalEvent by its unique event id using a per-event mutex and
   * atomic conditional update (CAS) when `updateMany` is available.
   */
  async upsertEvent(event: GlobalEvent): Promise<GlobalEventUpsertResult> {
    this.ensureInitialized();
    return this.withEventWriteLock(event.id, async () => {
      try {
        const doc = this.toDocument(event);
        const candClosed =
          doc.ongoing !== true &&
          (doc.endTimestamp instanceof Date || event.metadata?.['ongoing'] === false);
        const candIngestedMs = this.toComparableMs(doc.provenance?.ingestedAt);
        for (let attempt = 0; attempt < 3; attempt++) {
          const existing = await this.repo.findOne({ eventId: event.id } as Partial<GlobalEventDoc> &
            Record<string, unknown>);

          if (existing) {
            if (!shouldAcceptEventRevision(existing, event, true)) {
              return {
                accepted: false,
                current: this.toGlobalEvent(existing),
                revisionSeq: existing.revisionSeq ?? 1,
                contentChanged: false,
              };
            }
            const existingLifecycle =
              this.closureRepo && typeof this.closureRepo.findOne === 'function'
                ? await this.closureRepo.findOne({ eventId: event.id } as Partial<GlobalEventClosureDoc> &
                    Record<string, unknown>)
                : null;
            const baseSeq = Math.max(existing.revisionSeq ?? 1, existingLifecycle?.revisionSeq ?? 1);
            const contentChanged = !this.hasSameSubstantiveContent(existing, doc);
            const docFp = this.computeSubstantiveFingerprint(doc);
            const ledgerAheadOfLive =
              (existingLifecycle?.revisionSeq ?? 0) > (existing.revisionSeq ?? 1) &&
              Boolean(existingLifecycle?.contentFingerprint) &&
              existingLifecycle!.contentFingerprint === docFp;
            const nextSeq = contentChanged && !ledgerAheadOfLive ? baseSeq + 1 : baseSeq;
            const isLifecycleRelevant =
              candClosed ||
              doc.ongoing === true ||
              event.category === 'network' ||
              nextSeq > 1 ||
              Boolean(existingLifecycle);
            const docToWrite: Partial<GlobalEventDoc> = {
              ...doc,
              revisionSeq: nextSeq,
            };
            const id =
              existing._id?.toString() ??
              ((existing as unknown as Record<string, unknown>)['id'] as string);

            // Persist durable closure tombstone BEFORE closing the live document so failures stay retryable.
            if (candClosed) {
              await this.upsertLifecycleLedger(event, docToWrite, {
                closed: true,
                revisionSeq: nextSeq,
                contentFingerprint: docFp,
              });
            }

            if (typeof this.repo.updateMany === 'function') {
              const existingIngested = existing.provenance?.ingestedAt;
              const expectedSeq = existing.revisionSeq ?? 1;
              const condFilter: Record<string, unknown> = {
                ...(existing._id !== undefined ? { _id: existing._id } : { eventId: event.id }),
                ongoing: existing.ongoing === true ? true : { $ne: true },
                endTimestamp: existing.endTimestamp instanceof Date ? existing.endTimestamp : null,
                'provenance.ingestedAt': existingIngested !== undefined ? existingIngested : null,
                revisionSeq: expectedSeq === 1 ? { $in: [1, null] } : expectedSeq,
              };
              const modified = await this.repo.updateMany(
                condFilter as Partial<GlobalEventDoc> & Record<string, unknown>,
                docToWrite,
              );
              if (modified === 0) {
                const latest = await this.repo.findOne({
                  eventId: event.id,
                } as Partial<GlobalEventDoc> & Record<string, unknown>);
                if (!latest) {
                  continue;
                }
                if (!shouldAcceptEventRevision(latest, event, true)) {
                  return {
                    accepted: false,
                    current: this.toGlobalEvent(latest, Date.now(), true),
                    revisionSeq: latest.revisionSeq ?? 1,
                    contentChanged: false,
                  };
                }
                if (
                  this.hasSameConcurrencyToken(latest, existing) &&
                  this.isDocEquivalent(latest, docToWrite)
                ) {
                  return {
                    accepted: true,
                    current: this.toGlobalEvent(latest, Date.now(), true),
                    revisionSeq: latest.revisionSeq ?? 1,
                    contentChanged: false,
                  };
                }
                continue;
              }
            } else {
              await this.repo.updateById(id, docToWrite);
            }

            if (!candClosed && isLifecycleRelevant) {
              await this.upsertLifecycleLedger(event, docToWrite, {
                closed: Boolean(existingLifecycle?.closed),
                revisionSeq: nextSeq,
                contentFingerprint: docFp,
              });
            }

            // Append-only edit history: record substantive editorial changes.
            if (contentChanged && this.historyRepo) {
              let changes =
                event.source === 'CoinGecko'
                  ? []
                  : diffEventChanges(existing, docToWrite as GlobalEventDoc);
              const originalTitle = docToWrite.metadata?.['originalTitle'];
              if (
                typeof originalTitle === 'string' &&
                normalizeTitle(originalTitle) === normalizeTitle(existing.title)
              ) {
                changes = changes.filter((c) => c.field !== 'title');
              }
              if (changes.length > 0) {
                try {
                  await this.historyRepo.createMany(
                    changes.map((c) => ({ ...c, eventId: event.id, source: event.source })),
                  );
                } catch (err) {
                  this.logger.warn(`Event history append failed for ${event.id}: ${err}`);
                }
              }
            }
            return {
              accepted: true,
              current: event,
              revisionSeq: nextSeq,
              contentChanged,
            };
          }

          // Check durable no-TTL lifecycle ledger before inserting (post-TTL closure & revisionSeq continuity).
          let lifecycle: GlobalEventClosureDoc | null = null;
          if (this.closureRepo && typeof this.closureRepo.findOne === 'function') {
            lifecycle = await this.closureRepo.findOne({ eventId: event.id } as Partial<GlobalEventClosureDoc> &
              Record<string, unknown>);
          }
          const docFp = this.computeSubstantiveFingerprint(doc);
          let createSeq = 1;
          let createContentChanged = true;
          let ledgerClosed = candClosed;
          if (lifecycle) {
            const isDurablyClosed =
              lifecycle.closed === true ||
              lifecycle.closedAt instanceof Date ||
              lifecycle.endTimestamp instanceof Date;
            if (isDurablyClosed && !candClosed) {
              return { accepted: false, contentChanged: false };
            }
            const tombIngestedMs = this.toComparableMs(lifecycle.ingestedAt);
            if (
              isDurablyClosed &&
              candClosed &&
              tombIngestedMs !== null &&
              candIngestedMs !== null &&
              candIngestedMs < tombIngestedMs
            ) {
              return { accepted: false, contentChanged: false };
            }
            ledgerClosed = isDurablyClosed || candClosed;
            createContentChanged = lifecycle.contentFingerprint
              ? lifecycle.contentFingerprint !== docFp
              : true;
            const prevSeq = lifecycle.revisionSeq ?? 1;
            createSeq = createContentChanged ? prevSeq + 1 : prevSeq;
          }

          const docToCreate: Partial<GlobalEventDoc> = {
            ...doc,
            revisionSeq: createSeq,
          };
          if (candClosed || lifecycle) {
            await this.upsertLifecycleLedger(event, docToCreate, {
              closed: ledgerClosed,
              revisionSeq: createSeq,
              contentFingerprint: docFp,
            });
          }
          try {
            await this.repo.create(docToCreate);
          } catch (createErr) {
            const errCode = (createErr as { code?: unknown } | null)?.code;
            const isDuplicate =
              errCode === 11000 || /E11000|duplicate key/i.test(String(createErr));
            if (isDuplicate && attempt < 2) {
              continue;
            }
            throw createErr;
          }

          if (!candClosed && !lifecycle && (doc.ongoing === true || event.category === 'network')) {
            await this.upsertLifecycleLedger(event, docToCreate, {
              closed: false,
              revisionSeq: createSeq,
              contentFingerprint: docFp,
            });
          }

          // Slim no-TTL archive row on first sight — the long-term memory the
          // live collection's 7-day TTL deliberately lacks.
          if (this.archiveRepo) {
            try {
              await this.archiveRepo.create({
                eventId: event.id,
                title: event.title,
                source: event.source,
                category: event.category,
                severity: event.severity,
                ownership:
                  typeof event.metadata?.['feedOwnership'] === 'string'
                    ? (event.metadata['feedOwnership'] as string)
                    : undefined,
                audience:
                  typeof event.metadata?.['feedAudience'] === 'string'
                    ? (event.metadata['feedAudience'] as string)
                    : undefined,
                lat: event.location?.lat,
                lng: event.location?.lng,
                label: event.location?.label,
                countryCode: event.location?.countryCode,
                timestamp: new Date(event.timestamp),
              });
            } catch (err) {
              this.logger.warn(`Event archive append failed for ${event.id}: ${err}`);
            }
          }
          return {
            accepted: true,
            current: event,
            revisionSeq: createSeq,
            contentChanged: createContentChanged,
          };
        }

        const latest = await this.repo.findOne({ eventId: event.id } as Partial<GlobalEventDoc> &
          Record<string, unknown>);
        return { accepted: false, current: latest ? this.toGlobalEvent(latest) : undefined };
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
    return (
      Boolean(a.ongoing) === Boolean(b.ongoing) &&
      (a.revisionSeq ?? 1) === (b.revisionSeq ?? 1) &&
      this.toComparableMs(a.endTimestamp) === this.toComparableMs(b.endTimestamp) &&
      this.toComparableMs(a.provenance?.ingestedAt) ===
        this.toComparableMs(b.provenance?.ingestedAt) &&
      this.toComparableMs(a.timestamp) === this.toComparableMs(b.timestamp)
    );
  }

  private canonicalizeMetadata(value: unknown, depth = 0): unknown {
    if (value === null || value === undefined) return undefined;
    if (depth > 6) return String(value);
    if (value instanceof Date) return value.toISOString();
    if (Array.isArray(value)) {
      return value.map((item) => this.canonicalizeMetadata(item, depth + 1));
    }
    if (typeof value === 'object') {
      const out: Record<string, unknown> = {};
      const rec = value as Record<string, unknown>;
      for (const key of Object.keys(rec).sort()) {
        if (
          key === 'provenance' ||
          key === 'ingestedAt' ||
          key === 'ongoingUntil' ||
          key === 'ongoingStale'
        ) {
          continue;
        }
        const rawVal = rec[key];
        if (rawVal === undefined || rawVal === null) continue;
        const canonVal = this.canonicalizeMetadata(rawVal, depth + 1);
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

  private computeSubstantiveFingerprint(doc: Partial<GlobalEventDoc>): string {
    const loc = doc.location;
    const lat = Number.isFinite(loc?.lat) ? loc!.lat.toFixed(4) : '0';
    const lng = Number.isFinite(loc?.lng) ? loc!.lng.toFixed(4) : '0';
    const mag = Number.isFinite(doc.magnitude) ? doc.magnitude!.toFixed(4) : '0';
    return JSON.stringify({
      severity: doc.severity ?? '',
      timestamp: this.toComparableMs(doc.timestamp),
      endTimestamp: this.toComparableMs(doc.endTimestamp),
      ongoing: Boolean(doc.ongoing),
      title: doc.title ?? '',
      description: doc.description ?? '',
      lat,
      lng,
      label: loc?.label ?? '',
      countryCode: loc?.countryCode ?? '',
      region: loc?.region ?? '',
      mag,
      metadata: this.canonicalizeMetadata(doc.metadata ?? {}) ?? {},
    });
  }

  private hasSameSubstantiveContent(
    existing: GlobalEventDoc,
    next: Partial<GlobalEventDoc>,
  ): boolean {
    const locA = existing.location;
    const locB = next.location;
    const nextTitle = next.title ?? '';
    const nextDesc = next.description ?? '';
    if (
      existing.title !== nextTitle ||
      existing.description !== nextDesc ||
      existing.severity !== next.severity ||
      existing.magnitude !== next.magnitude ||
      Boolean(existing.ongoing) !== Boolean(next.ongoing) ||
      this.toComparableMs(existing.timestamp) !== this.toComparableMs(next.timestamp) ||
      this.toComparableMs(existing.endTimestamp) !== this.toComparableMs(next.endTimestamp) ||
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
        JSON.stringify(this.canonicalizeMetadata(existing.metadata ?? {})) ===
        JSON.stringify(this.canonicalizeMetadata(next.metadata ?? {}))
      );
    } catch {
      return false;
    }
  }

  private async upsertLifecycleLedger(
    event: GlobalEvent,
    doc: Partial<GlobalEventDoc>,
    state: { closed: boolean; revisionSeq: number; contentFingerprint: string },
  ): Promise<void> {
    if (!this.closureRepo || typeof this.closureRepo.create !== 'function') return;
    const ingestedMs = this.toComparableMs(doc.provenance?.ingestedAt);
    const ingestedDate = ingestedMs !== null ? new Date(ingestedMs) : null;
    const writeExisting = async (existing: GlobalEventClosureDoc) => {
      const prevMs = this.toComparableMs(existing.ingestedAt);
      const existingClosed = Boolean(
        existing.closed ||
          existing.closedAt instanceof Date ||
          existing.endTimestamp instanceof Date,
      );
      if (existingClosed && !state.closed) {
        return;
      }
      const incomingIsOlder = ingestedMs !== null && prevMs !== null && ingestedMs < prevMs;
      if (existingClosed && incomingIsOlder) {
        return;
      }
      const prevSeq = existing.revisionSeq ?? 1;
      const nextSeq = Math.max(prevSeq, state.revisionSeq);
      const canAdvancePayload =
        (!existingClosed && state.closed) ||
        (!incomingIsOlder &&
          (state.revisionSeq > prevSeq ||
            (state.revisionSeq === prevSeq &&
              (prevMs === null || ingestedMs === null || ingestedMs >= prevMs))));
      const isClosed = existingClosed || state.closed;
      const nextIngested =
        ingestedMs !== null && (prevMs === null || ingestedMs >= prevMs)
          ? ingestedDate
          : (existing.ingestedAt ?? null);
      const nextEnd =
        canAdvancePayload && state.closed && doc.endTimestamp != null
          ? doc.endTimestamp
          : (existing.endTimestamp ?? null);
      const nextClosedAt = isClosed ? (existing.closedAt ?? new Date()) : null;
      const nextFingerprint =
        canAdvancePayload || !existing.contentFingerprint
          ? state.contentFingerprint
          : existing.contentFingerprint;
      const payload: Partial<GlobalEventClosureDoc> = {
        eventId: event.id,
        closed: isClosed,
        endTimestamp: nextEnd,
        ingestedAt: nextIngested,
        closedAt: nextClosedAt,
        revisionSeq: nextSeq,
        contentFingerprint: nextFingerprint,
        source: event.source,
      };
      const tombId =
        existing._id?.toString() ??
        ((existing as unknown as Record<string, unknown>)['id'] as string | undefined);
      if (tombId && typeof this.closureRepo!.updateById === 'function') {
        await this.closureRepo!.updateById(tombId, payload);
      } else if (typeof this.closureRepo!.updateMany === 'function') {
        await this.closureRepo!.updateMany(
          { eventId: event.id } as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
          payload,
        );
      }
    };

    const existing =
      typeof this.closureRepo.findOne === 'function'
        ? await this.closureRepo.findOne({ eventId: event.id } as Partial<GlobalEventClosureDoc> &
            Record<string, unknown>)
        : null;
    if (existing) {
      await writeExisting(existing);
      return;
    }

    const createPayload: Partial<GlobalEventClosureDoc> = {
      eventId: event.id,
      closed: state.closed,
      endTimestamp: state.closed ? (doc.endTimestamp ?? null) : null,
      ingestedAt: ingestedDate,
      closedAt: state.closed ? new Date() : null,
      revisionSeq: state.revisionSeq,
      contentFingerprint: state.contentFingerprint,
      source: event.source,
    };
    try {
      await this.closureRepo.create(createPayload);
    } catch (err) {
      const errCode = (err as { code?: unknown } | null)?.code;
      const isDuplicate = errCode === 11000 || /E11000|duplicate key/i.test(String(err));
      if (!isDuplicate) {
        throw err;
      }
      if (typeof this.closureRepo.findOne === 'function') {
        const raced = await this.closureRepo.findOne({
          eventId: event.id,
        } as Partial<GlobalEventClosureDoc> & Record<string, unknown>);
        if (raced) {
          await writeExisting(raced);
        }
      }
    }
  }

  private isDocEquivalent(existing: GlobalEventDoc, next: Partial<GlobalEventDoc>): boolean {
    const locA = existing.location;
    const locB = next.location;
    if (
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
    const startMs = new Date(event.timestamp).getTime();
    const expiresAtDate = new Date(event.expiresAt);
    const expiresAtMs = expiresAtDate.getTime();
    const rawOngoing = event.metadata?.['ongoing'];
    const rawEnd = event.metadata?.['endDate'];
    const rawProv =
      event.provenance ??
      (event.metadata?.['provenance'] && typeof event.metadata['provenance'] === 'object'
        ? (event.metadata['provenance'] as { ingestedAt?: unknown })
        : undefined);
    const ingestedMs =
      typeof rawProv?.ingestedAt === 'string'
        ? Date.parse(rawProv.ingestedAt)
        : rawProv?.ingestedAt instanceof Date
          ? rawProv.ingestedAt.getTime()
          : Number.NaN;

    let ongoing = false;
    let endTimestamp: Date | null = null;
    let ongoingUntil: Date | null = null;

    if (rawOngoing === true && (rawEnd === null || rawEnd === undefined)) {
      ongoing = true;
      const staleCapMs = Number.isFinite(ingestedMs)
        ? Math.min(expiresAtMs, ingestedMs + ONGOING_EVENT_STALE_WINDOW_MS)
        : expiresAtMs;
      ongoingUntil = Number.isFinite(staleCapMs) ? new Date(staleCapMs) : expiresAtDate;
    } else if (typeof rawEnd === 'string') {
      const endMs = Date.parse(rawEnd);
      if (Number.isFinite(endMs) && Number.isFinite(startMs) && endMs >= startMs) {
        ongoing = false;
        endTimestamp = new Date(endMs);
        ongoingUntil = null;
      }
    }
    return {
      eventId: event.id,
      source: event.source,
      category: event.category,
      severity: event.severity,
      title: event.title?.trim() || `${event.source} event`,
      description:
        event.description?.trim() || `${event.source}: ${event.title?.trim() || 'Untitled event'}`,
      timestamp: new Date(event.timestamp),
      ongoing,
      endTimestamp,
      ongoingUntil,
      location: {
        ...event.location,
        lat: Number.isFinite(event.location.lat) ? event.location.lat : 0,
        lng: Number.isFinite(event.location.lng) ? event.location.lng : 0,
        label: event.location.label?.trim() || event.location.region?.trim() || 'Unknown',
      },
      magnitude: event.magnitude,
      metadata: event.metadata,
      expiresAt: expiresAtDate,
      ...(event.provenance !== undefined ? { provenance: event.provenance } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // Read
  // ---------------------------------------------------------------------------

  /**
   * Query recent events with optional filters.
   */
  async getRecentEvents(options?: GlobalEventQueryOptions): Promise<GlobalEvent[]> {
    this.ensureInitialized();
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
      const requestedLimit = options?.limit ?? 200;
      const parsedNow = options?.now ? Date.parse(options.now) : Number.NaN;
      const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
      const nowDate = new Date(nowMs);
      const filter: Record<string, unknown> = { ...baseFilter };
      let sinceDate: Date | undefined;
      if (options?.since) {
        sinceDate = new Date(options.since);
      }
      const activeOngoingCutoff =
        sinceDate && sinceDate.getTime() > nowMs ? sinceDate : nowDate;
      if (sinceDate) {
        filter['$or'] = [
          { timestamp: { $gte: sinceDate } },
          { ongoing: true, ongoingUntil: { $gt: activeOngoingCutoff } },
          { endTimestamp: { $gte: sinceDate } },
        ];
      }

      const docs = await this.repo.find(
        filter as Partial<GlobalEventDoc> & Record<string, unknown>,
        {
          limit: requestedLimit,
          sort: { timestamp: -1 },
        },
      );

      // Always fetch bounded active ongoing outages (including on the base feed without `since`)
      // so long-running confirmed outages are not pushed off the page by newer point-in-time events.
      const ongoingFilter: Record<string, unknown> = {
        ...baseFilter,
        ongoing: true,
        ongoingUntil: { $gt: activeOngoingCutoff },
      };
      const ongoingDocs = await this.repo.find(
        ongoingFilter as Partial<GlobalEventDoc> & Record<string, unknown>,
        {
          limit: Math.min(requestedLimit, 50),
          sort: { timestamp: -1 },
        },
      );
      const mergedDocs = ongoingDocs.length > 0 ? [...docs, ...ongoingDocs] : docs;

      const dedupedDocs = this.dedupeDocs(mergedDocs);
      const boundedDocs = selectBoundedEventsWithOngoingReserve(
        dedupedDocs,
        requestedLimit,
        (d) =>
          d.ongoing === true &&
          d.ongoingUntil instanceof Date &&
          d.ongoingUntil.getTime() > nowMs,
        (d) => d.timestamp.getTime(),
      );
      return boundedDocs.map((d) => this.toGlobalEvent(d, nowMs));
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
    options?: { rawLifecycle?: boolean },
  ): Promise<GlobalEvent | null> {
    this.ensureInitialized();
    try {
      const doc = await this.repo.findOne({ eventId } as Partial<GlobalEventDoc> &
        Record<string, unknown>);
      return doc ? this.toGlobalEvent(doc, Date.now(), options?.rawLifecycle === true) : null;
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
  ): GlobalEvent {
    const rawProv = doc.provenance;
    const provenance: TelemetryProvenance | undefined =
      rawProv && typeof rawProv === 'object'
        ? {
            sourceTier: rawProv.sourceTier as TelemetryProvenance['sourceTier'],
            observationType: rawProv.observationType as TelemetryProvenance['observationType'],
            observedAt: normalizeIsoTimestamp(rawProv.observedAt) ?? String(rawProv.observedAt),
            ingestedAt: normalizeIsoTimestamp(rawProv.ingestedAt) ?? String(rawProv.ingestedAt),
            degradedMode: rawProv.degradedMode,
            ...(rawProv.rawRef !== undefined && rawProv.rawRef !== null
              ? { rawRef: rawProv.rawRef }
              : {}),
            ...(rawProv.privacyScope !== undefined && rawProv.privacyScope !== null
              ? { privacyScope: rawProv.privacyScope as TelemetryProvenance['privacyScope'] }
              : {}),
          }
        : undefined;

    let metadata = doc.metadata;
    if (
      !rawLifecycle &&
      doc.ongoing === true &&
      doc.ongoingUntil instanceof Date &&
      Number.isFinite(doc.ongoingUntil.getTime())
    ) {
      const untilIso = doc.ongoingUntil.toISOString();
      if (doc.ongoingUntil.getTime() <= nowMs) {
        metadata = {
          ...doc.metadata,
          ongoing: false,
          ongoingStale: true,
          ongoingUntil: untilIso,
        };
      } else {
        metadata = {
          ...doc.metadata,
          ongoingUntil: untilIso,
        };
      }
    }

    return {
      id: doc.eventId,
      source: doc.source,
      category: doc.category as GlobalEvent['category'],
      severity: doc.severity as GlobalEvent['severity'],
      title: doc.title,
      description: doc.description,
      timestamp: doc.timestamp.toISOString(),
      location: doc.location,
      magnitude: doc.magnitude,
      metadata,
      expiresAt: doc.expiresAt.toISOString(),
      ...(provenance ? { provenance } : {}),
    };
  }

  private dedupeDocs(docs: GlobalEventDoc[]): GlobalEventDoc[] {
    const byId = new Map<string, GlobalEventDoc>();
    const signatureToId = new Map<string, string>();

    for (const doc of docs) {
      const signature = eventSignature(doc);
      const existingBySignatureId = signatureToId.get(signature);

      if (existingBySignatureId && existingBySignatureId !== doc.eventId) {
        const current = byId.get(existingBySignatureId);
        if (!current || doc.timestamp >= current.timestamp) {
          if (current) byId.delete(existingBySignatureId);
          byId.set(doc.eventId, doc);
          signatureToId.set(signature, doc.eventId);
        }
        continue;
      }

      const existingById = byId.get(doc.eventId);
      if (!existingById || shouldAcceptEventRevision(existingById, doc, true)) {
        byId.set(doc.eventId, doc);
        signatureToId.set(signature, doc.eventId);
      }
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
