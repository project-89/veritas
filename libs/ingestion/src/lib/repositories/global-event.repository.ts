import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import type { GlobalEvent } from '@veritas/analysis';
import { DatabaseService, Repository } from '@veritas/database';
import {
  buildNetworkEventSignatureSuffix,
  isRevisionAwareEvent,
  normalizeEventLifecycleMetadata,
  normalizeIsoTimestamp,
  ONGOING_EVENT_STALE_WINDOW_MS,
  readEventLifecycleState,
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
  type GlobalEventRevisionSnapshot,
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

const MAX_UNPUBLISHED_SNAPSHOTS = 1000;

@Injectable()
export class GlobalEventRepository implements OnModuleInit {
  private readonly logger = new Logger(GlobalEventRepository.name);
  private repo!: Repository<GlobalEventDoc>;
  private historyRepo?: Repository<GlobalEventHistoryDoc>;
  private archiveRepo?: Repository<GlobalEventArchiveDoc>;
  private closureRepo?: Repository<GlobalEventClosureDoc>;
  private readonly writeLocks = new Map<string, Promise<void>>();
  private readonly localContentPersistedHrNs = new Map<string, bigint>();
  private initialized = false;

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
      doc.closed === true ||
        doc.closedAt instanceof Date ||
        doc.endTimestamp instanceof Date,
    );
  }

  private readClosedWatermarkMs(doc: GlobalEventClosureDoc): number | null {
    if (doc.closedIngestedAt !== undefined && doc.closedIngestedAt !== null) {
      return this.toComparableMs(doc.closedIngestedAt);
    }
    return this.isLedgerClosed(doc) ? this.toComparableMs(doc.ingestedAt) : null;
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
      this.closureRepo =
        this.databaseService.getRepository<GlobalEventClosureDoc>('GlobalEventClosure');
      this.initialized = true;
      this.logger.log('GlobalEvent repository initialized');
    } catch (error: unknown) {
      this.closureRepo = undefined;
      this.initialized = false;
      const err = error as Error;
      this.logger.error(`Failed to initialize GlobalEvent repository: ${err.message}`, err.stack);
      throw error;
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
        const canonicalEvent: GlobalEvent = {
          ...event,
          title: doc.title ?? event.title,
          description: doc.description ?? event.description,
          metadata: doc.metadata ?? event.metadata,
        };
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
        const candIngestedMs = this.toComparableMs(doc.provenance?.ingestedAt);
        let allocatedByThisCallSeq: number | null = null;
        for (let attempt = 0; attempt < 6; attempt++) {
          const existing = await this.repo.findOne({ eventId: canonicalEvent.id } as Partial<GlobalEventDoc> &
            Record<string, unknown>);

          if (existing) {
            if (isLifecycleRelevantEvent && (!this.closureRepo || typeof this.closureRepo.create !== 'function')) {
              throw new Error('GlobalEventClosure lifecycle ledger repository is not initialized');
            }
            const existingLifecycle =
              this.closureRepo && typeof this.closureRepo.findOne === 'function'
                ? await this.closureRepo.findOne({ eventId: canonicalEvent.id } as Partial<GlobalEventClosureDoc> &
                    Record<string, unknown>)
                : null;
            if (
              allocatedByThisCallSeq !== null &&
              ((existing.revisionSeq ?? 1) > allocatedByThisCallSeq ||
                (existingLifecycle?.revisionSeq ?? 0) > allocatedByThisCallSeq)
            ) {
              return {
                accepted: false,
                current: this.toGlobalEvent(existing, Date.now(), true),
                revisionSeq: Math.max(existing.revisionSeq ?? 1, existingLifecycle?.revisionSeq ?? 1),
                contentChanged: false,
              };
            }
            if (existingLifecycle) {
              const ledgerClosed = this.isLedgerClosed(existingLifecycle);
              const ledgerSeq = Math.max(existing.revisionSeq ?? 1, existingLifecycle.revisionSeq ?? 1);
              if (ledgerClosed && !candClosed) {
                return {
                  accepted: false,
                  current: this.toGlobalEvent(existing, Date.now(), true),
                  revisionSeq: ledgerSeq,
                  contentChanged: false,
                };
              }
              if (ledgerClosed && candClosed) {
                const closedWm = this.readClosedWatermarkMs(existingLifecycle);
                if (closedWm !== null && candIngestedMs !== null && candIngestedMs < closedWm) {
                  return {
                    accepted: false,
                    current: this.toGlobalEvent(existing, Date.now(), true),
                    revisionSeq: ledgerSeq,
                    contentChanged: false,
                  };
                }
              } else if (!ledgerClosed && !candClosed) {
                const openWm = this.toComparableMs(existingLifecycle.ingestedAt);
                if (openWm !== null && candIngestedMs !== null && candIngestedMs < openWm) {
                  return {
                    accepted: false,
                    current: this.toGlobalEvent(existing, Date.now(), true),
                    revisionSeq: ledgerSeq,
                    contentChanged: false,
                  };
                }
              }
            }
            if (!shouldAcceptEventRevision(existing, canonicalEvent, true)) {
              return {
                accepted: false,
                current: this.toGlobalEvent(existing, Date.now(), true),
                revisionSeq: existing.revisionSeq ?? 1,
                contentChanged: false,
              };
            }
            const existingSeq = existing.revisionSeq ?? 1;
            const contentChanged = !this.hasSameSubstantiveContent(existing, doc);
            const docFp = this.computeSubstantiveFingerprint(doc);
            const isLifecycleRelevant =
              isLifecycleRelevantEvent ||
              contentChanged ||
              existingSeq > 1 ||
              Boolean(existingLifecycle);
            let authoritativeSeq = contentChanged ? existingSeq + 1 : existingSeq;
            let effectiveContentChanged = contentChanged;
            const id =
              existing._id?.toString() ??
              ((existing as unknown as Record<string, unknown>)['id'] as string);

            // Persist durable lifecycle ledger BEFORE updating the live document so failures stay retryable
            // and concurrent stale writes cannot overwrite committed closures or collide on revisionSeq.
            if (isLifecycleRelevant) {
              const bootstrapExisting = !existingLifecycle
                ? {
                    seq: existingSeq,
                    event: this.toGlobalEvent(existing, Date.now(), true),
                    doc: existing,
                    fingerprint: this.computeSubstantiveFingerprint(existing),
                    ingestedMs:
                      this.toComparableMs(existing.provenance?.ingestedAt) ??
                      this.toComparableMs(existing.createdAt) ??
                      this.toComparableMs(existing.timestamp),
                  }
                : undefined;
              const ledgerRes = await this.upsertLifecycleLedger(canonicalEvent, doc, {
                closed: candClosed || Boolean(existingLifecycle && this.isLedgerClosed(existingLifecycle)),
                contentFingerprint: docFp,
                contentChanged,
                bootstrapExisting,
              });
              if (!ledgerRes.accepted) {
                const latest = await this.repo.findOne({
                  eventId: canonicalEvent.id,
                } as Partial<GlobalEventDoc> & Record<string, unknown>);
                return {
                  accepted: false,
                  current: latest ? this.toGlobalEvent(latest, Date.now(), true) : undefined,
                  revisionSeq: ledgerRes.ledger.revisionSeq ?? 1,
                  contentChanged: false,
                };
              }
              authoritativeSeq = ledgerRes.allocatedSeq;
              effectiveContentChanged = contentChanged || ledgerRes.contentChanged;
              if (
                allocatedByThisCallSeq === null &&
                (ledgerRes.contentChanged || authoritativeSeq > existingSeq)
              ) {
                allocatedByThisCallSeq = authoritativeSeq;
              }
            }
            const docToWrite: Partial<GlobalEventDoc> = {
              ...doc,
              revisionSeq: authoritativeSeq,
            };

            if (typeof this.repo.updateMany === 'function') {
              const existingIngested = existing.provenance?.ingestedAt;
              const expectedSeq = existing.revisionSeq ?? 1;
              const condFilter: Record<string, unknown> = {
                ...(existing._id !== undefined ? { _id: existing._id } : { eventId: canonicalEvent.id }),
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
                  eventId: canonicalEvent.id,
                } as Partial<GlobalEventDoc> & Record<string, unknown>);
                if (!latest) {
                  continue;
                }
                if (
                  allocatedByThisCallSeq !== null &&
                  (latest.revisionSeq ?? 1) > allocatedByThisCallSeq
                ) {
                  return {
                    accepted: false,
                    current: this.toGlobalEvent(latest, Date.now(), true),
                    revisionSeq: latest.revisionSeq ?? 1,
                    contentChanged: false,
                  };
                }
                if (!shouldAcceptEventRevision(latest, canonicalEvent, true)) {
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
                  if (isLifecycleRelevant) {
                    try {
                      await this.markLiveCommitted(canonicalEvent.id, latest.revisionSeq ?? 1);
                    } catch (err) {
                      this.logger.warn(
                        `Failed to mark live commit for ${canonicalEvent.id}: ${err}`,
                      );
                    }
                  }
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

            if (isLifecycleRelevant) {
              try {
                await this.markLiveCommitted(canonicalEvent.id, authoritativeSeq);
              } catch (err) {
                this.logger.warn(`Failed to mark live commit for ${canonicalEvent.id}: ${err}`);
              }
            }

            if (effectiveContentChanged) {
              this.recordLocalContentPersistedHrNs(canonicalEvent.id);
            }

            // Append-only edit history: record substantive editorial changes.
            if (effectiveContentChanged && this.historyRepo) {
              let changes =
                canonicalEvent.source === 'CoinGecko'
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
                    changes.map((c) => ({ ...c, eventId: canonicalEvent.id, source: canonicalEvent.source })),
                  );
                } catch (err) {
                  this.logger.warn(`Event history append failed for ${canonicalEvent.id}: ${err}`);
                }
              }
            }
            return {
              accepted: true,
              current: canonicalEvent,
              revisionSeq: authoritativeSeq,
              contentChanged: effectiveContentChanged,
            };
          }

          // Check durable no-TTL lifecycle ledger before inserting (post-TTL closure, watermark & revisionSeq continuity).
          if (isLifecycleRelevantEvent && (!this.closureRepo || typeof this.closureRepo.create !== 'function')) {
            throw new Error('GlobalEventClosure lifecycle ledger repository is not initialized');
          }
          let lifecycle: GlobalEventClosureDoc | null = null;
          if (this.closureRepo && typeof this.closureRepo.findOne === 'function') {
            lifecycle = await this.closureRepo.findOne({ eventId: canonicalEvent.id } as Partial<GlobalEventClosureDoc> &
              Record<string, unknown>);
          }
          const docFp = this.computeSubstantiveFingerprint(doc);
          let createSeq = 1;
          let createContentChanged = true;
          let ledgerClosed = candClosed;
          if (lifecycle) {
            const isDurablyClosed = this.isLedgerClosed(lifecycle);
            if (isDurablyClosed && !candClosed) {
              return { accepted: false, contentChanged: false };
            }
            if (isDurablyClosed && candClosed) {
              const closedWm = this.readClosedWatermarkMs(lifecycle);
              if (closedWm !== null && candIngestedMs !== null && candIngestedMs < closedWm) {
                return { accepted: false, contentChanged: false };
              }
            } else if (!isDurablyClosed && !candClosed) {
              const openWm = this.toComparableMs(lifecycle.ingestedAt);
              if (openWm !== null && candIngestedMs !== null && candIngestedMs < openWm) {
                return { accepted: false, contentChanged: false };
              }
            }
            ledgerClosed = isDurablyClosed || candClosed;
            createContentChanged = lifecycle.contentFingerprint
              ? lifecycle.contentFingerprint !== docFp
              : true;
            const prevSeq = lifecycle.revisionSeq ?? 1;
            createSeq = createContentChanged ? prevSeq + 1 : prevSeq;
          }

          if (isLifecycleRelevantEvent || Boolean(lifecycle)) {
            const ledgerRes = await this.upsertLifecycleLedger(canonicalEvent, doc, {
              closed: ledgerClosed,
              contentFingerprint: docFp,
              contentChanged: createContentChanged,
            });
            if (!ledgerRes.accepted) {
              return { accepted: false, contentChanged: false };
            }
            createSeq = ledgerRes.allocatedSeq;
            createContentChanged = ledgerRes.contentChanged;
            if (allocatedByThisCallSeq === null) {
              allocatedByThisCallSeq = createSeq;
            }
          }
          const docToCreate: Partial<GlobalEventDoc> = {
            ...doc,
            revisionSeq: createSeq,
          };
          try {
            await this.repo.create(docToCreate);
          } catch (createErr) {
            const errCode = (createErr as { code?: unknown } | null)?.code;
            const isDuplicate =
              errCode === 11000 || /E11000|duplicate key/i.test(String(createErr));
            if (isDuplicate && attempt < 5) {
              continue;
            }
            throw createErr;
          }

          if (isLifecycleRelevantEvent || Boolean(lifecycle)) {
            try {
              await this.markLiveCommitted(canonicalEvent.id, createSeq);
            } catch (err) {
              this.logger.warn(`Failed to mark live commit for ${canonicalEvent.id}: ${err}`);
            }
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
          };
        }

        const latest = await this.repo.findOne({ eventId: canonicalEvent.id } as Partial<GlobalEventDoc> &
          Record<string, unknown>);
        const latestLifecycle =
          this.closureRepo && typeof this.closureRepo.findOne === 'function'
            ? await this.closureRepo.findOne({ eventId: canonicalEvent.id } as Partial<GlobalEventClosureDoc> &
                Record<string, unknown>)
            : null;
        if (latest) {
          const latestSeq = Math.max(latest.revisionSeq ?? 1, latestLifecycle?.revisionSeq ?? 1);
          const latestClosedWm =
            latestLifecycle && this.isLedgerClosed(latestLifecycle) && candClosed
              ? this.readClosedWatermarkMs(latestLifecycle)
              : null;
          const supersededByClosedWm =
            latestClosedWm !== null && candIngestedMs !== null && candIngestedMs < latestClosedWm;
          if (
            (allocatedByThisCallSeq !== null && latestSeq > allocatedByThisCallSeq) ||
            (latestLifecycle && this.isLedgerClosed(latestLifecycle) && !candClosed) ||
            supersededByClosedWm ||
            !shouldAcceptEventRevision(latest, canonicalEvent, true)
          ) {
            return {
              accepted: false,
              current: this.toGlobalEvent(latest, Date.now(), true),
              revisionSeq: latestSeq,
              contentChanged: false,
            };
          }
          const docToCheck: Partial<GlobalEventDoc> = {
            ...doc,
            revisionSeq: allocatedByThisCallSeq ?? latest.revisionSeq ?? 1,
          };
          if (
            this.isDocEquivalent(latest, docToCheck) &&
            (allocatedByThisCallSeq === null || (latest.revisionSeq ?? 1) >= allocatedByThisCallSeq)
          ) {
            return {
              accepted: true,
              current: this.toGlobalEvent(latest, Date.now(), true),
              revisionSeq: latest.revisionSeq ?? 1,
              contentChanged: false,
            };
          }
        } else if (latestLifecycle && this.isLedgerClosed(latestLifecycle) && !candClosed) {
          return {
            accepted: false,
            revisionSeq: latestLifecycle.revisionSeq ?? 1,
            contentChanged: false,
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
      source: doc.source ?? '',
      category: doc.category ?? '',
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
      existing.source !== next.source ||
      existing.category !== next.category ||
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
    state: {
      closed: boolean;
      contentFingerprint: string;
      contentChanged: boolean;
      bootstrapExisting?: {
        seq: number;
        event: GlobalEvent;
        doc: GlobalEventDoc;
        fingerprint: string;
        ingestedMs: number | null;
      };
    },
  ): Promise<{
    accepted: boolean;
    ledger: GlobalEventClosureDoc;
    allocatedSeq: number;
    contentChanged: boolean;
  }> {
    if (!this.closureRepo || typeof this.closureRepo.create !== 'function') {
      throw new Error('GlobalEventClosure lifecycle ledger repository is not initialized');
    }
    const ingestedMs = this.toComparableMs(doc.provenance?.ingestedAt);
    const ingestedDate = ingestedMs !== null ? new Date(ingestedMs) : null;

    for (let attempt = 0; attempt < 8; attempt++) {
      const existing =
        typeof this.closureRepo.findOne === 'function'
          ? await this.closureRepo.findOne({ eventId: event.id } as Partial<GlobalEventClosureDoc> &
              Record<string, unknown>)
          : null;

      if (!existing) {
        const now = new Date();
        let allocSeq = 1;
        let initialFoldPublishedSeq = 0;
        let initialSnapshots: GlobalEventRevisionSnapshot[];
        let createdContentChanged = true;
        if (state.bootstrapExisting) {
          const prevSeq = Math.max(1, state.bootstrapExisting.seq);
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
          initialFoldPublishedSeq = Math.max(0, prevSeq - 1);
          initialSnapshots = sameAsExisting
            ? [
                this.buildRevisionSnapshot(
                  event,
                  doc,
                  allocSeq,
                  state.contentFingerprint,
                  ingestedMs,
                ),
              ]
            : [
                this.buildRevisionSnapshot(
                  state.bootstrapExisting.event,
                  state.bootstrapExisting.doc,
                  prevSeq,
                  state.bootstrapExisting.fingerprint,
                  state.bootstrapExisting.ingestedMs,
                ),
                this.buildRevisionSnapshot(
                  event,
                  doc,
                  allocSeq,
                  state.contentFingerprint,
                  ingestedMs,
                ),
              ];
        } else {
          initialSnapshots = [
            this.buildRevisionSnapshot(event, doc, 1, state.contentFingerprint, ingestedMs),
          ];
        }
        const initialLiveCommittedSeq = state.bootstrapExisting
          ? Math.max(1, state.bootstrapExisting.seq)
          : 0;
        const createPayload: Partial<GlobalEventClosureDoc> = {
          eventId: event.id,
          closed: state.closed,
          endTimestamp: state.closed ? (doc.endTimestamp ?? null) : null,
          ingestedAt: ingestedDate,
          closedIngestedAt: state.closed ? ingestedDate : null,
          closedAt: state.closed ? now : null,
          revisionSeq: allocSeq,
          foldPublishedSeq: initialFoldPublishedSeq,
          liveCommittedSeq: initialLiveCommittedSeq,
          hasPendingFoldSnapshots: this.hasDrainableFoldSnapshots(
            initialSnapshots,
            initialFoldPublishedSeq,
            initialLiveCommittedSeq,
          ),
          outboxCompactedThroughSeq: 0,
          contentPersistedAt: now,
          contentFingerprint: state.contentFingerprint,
          revisionSnapshots: initialSnapshots,
          source: event.source,
        };
        try {
          await this.closureRepo.create(createPayload);
          return {
            accepted: true,
            ledger: createPayload as GlobalEventClosureDoc,
            allocatedSeq: allocSeq,
            contentChanged: createdContentChanged,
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
      const prevSeq = existing.revisionSeq ?? 1;
      if (existingClosed && !state.closed) {
        return { accepted: false, ledger: existing, allocatedSeq: prevSeq, contentChanged: false };
      }
      if (existingClosed && state.closed) {
        const closedPrevMs = this.readClosedWatermarkMs(existing);
        if (ingestedMs !== null && closedPrevMs !== null && ingestedMs < closedPrevMs) {
          return { accepted: false, ledger: existing, allocatedSeq: prevSeq, contentChanged: false };
        }
      } else if (!existingClosed && !state.closed) {
        const openPrevMs = this.toComparableMs(existing.ingestedAt);
        if (ingestedMs !== null && openPrevMs !== null && ingestedMs < openPrevMs) {
          return { accepted: false, ledger: existing, allocatedSeq: prevSeq, contentChanged: false };
        }
      }

      const prevFoldPublished = existing.foldPublishedSeq ?? 0;
      const isClosed = existingClosed || state.closed;
      let nextIngested: Date | null;
      let nextClosedIngested: Date | null;
      let nextEnd: Date | null;
      let nextClosedAt: Date | null;
      const nextFp = state.contentFingerprint;

      if (!existingClosed && state.closed) {
        // Delayed or normal closure stores its own watermark separately from older open refreshes.
        nextClosedIngested = ingestedDate;
        nextIngested = existing.ingestedAt ?? ingestedDate;
        nextEnd = doc.endTimestamp ?? existing.endTimestamp ?? null;
        nextClosedAt = existing.closedAt ?? new Date();
      } else if (existingClosed && state.closed) {
        nextClosedIngested = ingestedDate ?? existing.closedIngestedAt ?? null;
        nextIngested = ingestedDate ?? existing.ingestedAt ?? null;
        nextEnd = doc.endTimestamp ?? existing.endTimestamp ?? null;
        nextClosedAt = existing.closedAt ?? new Date();
      } else {
        nextClosedIngested = null;
        nextIngested = ingestedDate ?? existing.ingestedAt ?? null;
        nextEnd = null;
        nextClosedAt = null;
      }

      const existingSnapshots = Array.isArray(existing.revisionSnapshots)
        ? existing.revisionSnapshots
        : [];
      const unpublishedSnapshots = existingSnapshots.filter(
        (s) => s && typeof s.seq === 'number' && s.seq > prevFoldPublished,
      );
      const fpMatchesTip = existing.contentFingerprint
        ? existing.contentFingerprint === nextFp
        : existingSnapshots.some((s) => s.seq === prevSeq && s.fingerprint === nextFp);
      const lifecycleClosedTransition = !existingClosed && isClosed;
      const substantiveChange = !fpMatchesTip || lifecycleClosedTransition;
      // Allocate sequence numbers immutably from the latest ledger tip so concurrent distinct
      // updates never overwrite an already-allocated snapshot sequence.
      const nextSeq = substantiveChange ? prevSeq + 1 : prevSeq;
      const nextContentPersistedAt =
        substantiveChange || !existing.contentPersistedAt
          ? new Date()
          : existing.contentPersistedAt;

      const prevCompacted = existing.outboxCompactedThroughSeq ?? 0;
      let nextCompactedThrough = prevCompacted;
      let nextSnapshots: GlobalEventRevisionSnapshot[];
      if (substantiveChange) {
        const snapshot = this.buildRevisionSnapshot(event, doc, nextSeq, nextFp, ingestedMs);
        const combined = [...unpublishedSnapshots, snapshot].sort((a, b) => a.seq - b.seq);
        const maxKeep = lifecycleClosedTransition
          ? MAX_UNPUBLISHED_SNAPSHOTS + 1
          : MAX_UNPUBLISHED_SNAPSHOTS;
        if (combined.length > maxKeep) {
          const dropCount = combined.length - maxKeep;
          const dropped = combined.slice(0, dropCount);
          const maxDroppedSeq = dropped.reduce((max, s) => Math.max(max, s.seq), prevCompacted);
          nextCompactedThrough = Math.max(prevCompacted, maxDroppedSeq);
          nextSnapshots = combined.slice(dropCount);
          this.logger.error(
            `Unpublished Fold revision outbox compacted ${dropCount} oldest snapshot(s) through seq ${nextCompactedThrough} for ${event.id} (queue cap ${maxKeep})`,
          );
        } else {
          nextSnapshots = combined;
        }
      } else if (
        nextSeq <= prevFoldPublished ||
        unpublishedSnapshots.some((s) => s.seq === nextSeq)
      ) {
        nextSnapshots = unpublishedSnapshots;
      } else {
        const snapshot = this.buildRevisionSnapshot(event, doc, nextSeq, nextFp, ingestedMs);
        nextSnapshots = [...unpublishedSnapshots, snapshot].sort((a, b) => a.seq - b.seq);
      }

      const prevLiveCommitted = existing.liveCommittedSeq ?? 0;
      const nextHasPending = this.hasDrainableFoldSnapshots(
        nextSnapshots,
        prevFoldPublished,
        prevLiveCommitted,
      );
      const unchanged =
        existingClosed === isClosed &&
        existing.closed === isClosed &&
        prevSeq === nextSeq &&
        this.toComparableMs(existing.endTimestamp) === this.toComparableMs(nextEnd) &&
        this.toComparableMs(existing.ingestedAt) === this.toComparableMs(nextIngested) &&
        this.toComparableMs(existing.closedIngestedAt) === this.toComparableMs(nextClosedIngested) &&
        existing.contentFingerprint === nextFp &&
        existingSnapshots.length === nextSnapshots.length &&
        (existing.hasPendingFoldSnapshots === true) === nextHasPending &&
        prevCompacted === nextCompactedThrough &&
        Boolean(existing.contentPersistedAt);
      if (unchanged) {
        return { accepted: true, ledger: existing, allocatedSeq: prevSeq, contentChanged: false };
      }

      // Note: `foldPublishedSeq` and `liveCommittedSeq` are intentionally OMITTED from ledger
      // updates so only `markFoldPublished` / `markLiveCommitted` own those fields, while
      // condFilter guards against racing snapshot pruning.
      const payload: Partial<GlobalEventClosureDoc> = {
        eventId: event.id,
        closed: isClosed,
        endTimestamp: nextEnd,
        ingestedAt: nextIngested,
        closedIngestedAt: nextClosedIngested,
        closedAt: nextClosedAt,
        revisionSeq: nextSeq,
        hasPendingFoldSnapshots: nextHasPending,
        outboxCompactedThroughSeq: nextCompactedThrough,
        contentPersistedAt: nextContentPersistedAt,
        contentFingerprint: nextFp,
        revisionSnapshots: nextSnapshots,
        source: event.source,
      };

      if (typeof this.closureRepo.updateMany === 'function') {
        const condFilter: Record<string, unknown> = {
          ...(existing._id !== undefined ? { _id: existing._id } : { eventId: event.id }),
          closed: existing.closed === true ? true : { $ne: true },
          revisionSeq: prevSeq === 1 ? { $in: [1, null] } : prevSeq,
          foldPublishedSeq: prevFoldPublished === 0 ? { $in: [0, null] } : prevFoldPublished,
          liveCommittedSeq: prevLiveCommitted === 0 ? { $in: [0, null] } : prevLiveCommitted,
          ingestedAt:
            existing.ingestedAt !== undefined && existing.ingestedAt !== null
              ? existing.ingestedAt
              : null,
          closedIngestedAt:
            existing.closedIngestedAt !== undefined && existing.closedIngestedAt !== null
              ? existing.closedIngestedAt
              : null,
          contentFingerprint: existing.contentFingerprint ?? null,
        };
        const modified = await this.closureRepo.updateMany(
          condFilter as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
          payload,
        );
        if (modified > 0) {
          return {
            accepted: true,
            ledger: { ...existing, ...payload },
            allocatedSeq: nextSeq,
            contentChanged: substantiveChange,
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
      return {
        accepted: true,
        ledger: { ...existing, ...payload },
        allocatedSeq: nextSeq,
        contentChanged: substantiveChange,
      };
    }
    throw new Error(`Failed to CAS-update lifecycle ledger for ${event.id}`);
  }

  private hasDrainableFoldSnapshots(
    snapshots: GlobalEventRevisionSnapshot[],
    foldPublishedSeq: number,
    liveCommittedSeq: number,
  ): boolean {
    return snapshots.some(
      (s) =>
        s &&
        typeof s.seq === 'number' &&
        s.seq > foldPublishedSeq &&
        s.seq <= liveCommittedSeq,
    );
  }

  private async markLiveCommitted(eventId: string, revisionSeq: number): Promise<void> {
    if (
      !this.closureRepo ||
      typeof this.closureRepo.findOne !== 'function' ||
      revisionSeq <= 0
    ) {
      return;
    }
    for (let attempt = 0; attempt < 6; attempt++) {
      const existing = await this.closureRepo.findOne({
        eventId,
      } as Partial<GlobalEventClosureDoc> & Record<string, unknown>);
      if (!existing) return;
      const prevCommitted = existing.liveCommittedSeq ?? 0;
      const prevPublished = existing.foldPublishedSeq ?? 0;
      const prevRevSeq = existing.revisionSeq ?? 1;
      const existingSnapshots = Array.isArray(existing.revisionSnapshots)
        ? existing.revisionSnapshots
        : [];
      const nextCommitted = Math.max(prevCommitted, revisionSeq);
      const nextHasPending = this.hasDrainableFoldSnapshots(
        existingSnapshots,
        prevPublished,
        nextCommitted,
      );
      if (
        prevCommitted >= revisionSeq &&
        (existing.hasPendingFoldSnapshots === true) === nextHasPending
      ) {
        return;
      }
      if (typeof this.closureRepo.updateMany === 'function') {
        const condFilter: Record<string, unknown> = {
          ...(existing._id !== undefined ? { _id: existing._id } : { eventId }),
          liveCommittedSeq: prevCommitted === 0 ? { $in: [0, null] } : prevCommitted,
          foldPublishedSeq: prevPublished === 0 ? { $in: [0, null] } : prevPublished,
          revisionSeq: prevRevSeq === 1 ? { $in: [1, null] } : prevRevSeq,
          contentFingerprint: existing.contentFingerprint ?? null,
        };
        const modified = await this.closureRepo.updateMany(
          condFilter as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
          { liveCommittedSeq: nextCommitted, hasPendingFoldSnapshots: nextHasPending },
        );
        if (modified > 0) return;
        continue;
      }
      const tombId =
        existing._id?.toString() ??
        ((existing as unknown as Record<string, unknown>)['id'] as string | undefined);
      if (tombId && typeof this.closureRepo.updateById === 'function') {
        await this.closureRepo.updateById(tombId, {
          liveCommittedSeq: nextCommitted,
          hasPendingFoldSnapshots: nextHasPending,
        });
      }
      return;
    }
  }

  async markFoldPublished(eventId: string, revisionSeq: number): Promise<void> {
    this.ensureInitialized();
    if (
      !this.closureRepo ||
      typeof this.closureRepo.findOne !== 'function' ||
      revisionSeq <= 0
    ) {
      return;
    }
    for (let attempt = 0; attempt < 8; attempt++) {
      const existing = await this.closureRepo.findOne({
        eventId,
      } as Partial<GlobalEventClosureDoc> & Record<string, unknown>);
      if (!existing) return;
      const prevPublished = existing.foldPublishedSeq ?? 0;
      const prevLiveCommitted = existing.liveCommittedSeq ?? 0;
      const compactedThrough = existing.outboxCompactedThroughSeq ?? 0;
      const expectedNext = Math.max(prevPublished, compactedThrough) + 1;
      if (revisionSeq > expectedNext) {
        this.logger.warn(
          `Ignoring non-contiguous markFoldPublished(${eventId}, seq=${revisionSeq}); expected <= ${expectedNext} (foldPublishedSeq=${prevPublished}, outboxCompactedThroughSeq=${compactedThrough})`,
        );
        return;
      }
      const nextPublished = Math.max(prevPublished, revisionSeq);
      const existingSnapshots = Array.isArray(existing.revisionSnapshots)
        ? existing.revisionSnapshots
        : [];
      const remainingSnapshots = existingSnapshots.filter(
        (s) => s && typeof s.seq === 'number' && s.seq > nextPublished,
      );
      const nextHasPending = this.hasDrainableFoldSnapshots(
        remainingSnapshots,
        nextPublished,
        prevLiveCommitted,
      );
      if (
        prevPublished >= revisionSeq &&
        remainingSnapshots.length === existingSnapshots.length &&
        (existing.hasPendingFoldSnapshots === true) === nextHasPending
      ) {
        return;
      }
      if (typeof this.closureRepo.updateMany === 'function') {
        const prevRevSeq = existing.revisionSeq ?? 1;
        const condFilter: Record<string, unknown> = {
          ...(existing._id !== undefined ? { _id: existing._id } : { eventId }),
          foldPublishedSeq: prevPublished === 0 ? { $in: [0, null] } : prevPublished,
          liveCommittedSeq: prevLiveCommitted === 0 ? { $in: [0, null] } : prevLiveCommitted,
          revisionSeq: prevRevSeq === 1 ? { $in: [1, null] } : prevRevSeq,
          contentFingerprint: existing.contentFingerprint ?? null,
        };
        const modified = await this.closureRepo.updateMany(
          condFilter as Partial<GlobalEventClosureDoc> & Record<string, unknown>,
          {
            foldPublishedSeq: nextPublished,
            revisionSnapshots: remainingSnapshots,
            hasPendingFoldSnapshots: nextHasPending,
          },
        );
        if (modified > 0) return;
        continue;
      }
      const tombId =
        existing._id?.toString() ??
        ((existing as unknown as Record<string, unknown>)['id'] as string | undefined);
      if (tombId && typeof this.closureRepo.updateById === 'function') {
        await this.closureRepo.updateById(tombId, {
          foldPublishedSeq: nextPublished,
          revisionSnapshots: remainingSnapshots,
          hasPendingFoldSnapshots: nextHasPending,
        });
      }
      return;
    }
  }

  async listPendingFoldOutboxEventIds(limit = 50): Promise<string[]> {
    this.ensureInitialized();
    if (!this.closureRepo || typeof this.closureRepo.find !== 'function') {
      return [];
    }
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = await this.closureRepo.find(
      { hasPendingFoldSnapshots: true } as Partial<GlobalEventClosureDoc> &
        Record<string, unknown>,
      { limit: safeLimit, sort: { contentPersistedAt: 1 } },
    );
    const ids: string[] = [];
    for (const r of rows) {
      if (
        r &&
        typeof r.eventId === 'string' &&
        (r.foldPublishedSeq ?? 0) < (r.revisionSeq ?? 1) &&
        (r.liveCommittedSeq === undefined || (r.foldPublishedSeq ?? 0) < r.liveCommittedSeq)
      ) {
        ids.push(r.eventId);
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

  async getLifecycleState(eventId: string): Promise<{
    revisionSeq: number;
    foldPublishedSeq: number;
    liveCommittedSeq: number;
    outboxCompactedThroughSeq: number;
    closed: boolean;
    contentFingerprint?: string;
    contentPersistedAtMs?: number;
    contentPersistedHrNs?: bigint;
    liveMatchesLedger: boolean;
    liveEvent: GlobalEvent | null;
    revisionSnapshots: GlobalEventRevisionSnapshot[];
  } | null> {
    this.ensureInitialized();
    if (!this.closureRepo || typeof this.closureRepo.findOne !== 'function') {
      return null;
    }
    const ledger = await this.closureRepo.findOne({
      eventId,
    } as Partial<GlobalEventClosureDoc> & Record<string, unknown>);
    if (!ledger) return null;
    const live = await this.repo.findOne({ eventId } as Partial<GlobalEventDoc> &
      Record<string, unknown>);
    const liveMatchesLedger = Boolean(
      live &&
        (live.revisionSeq ?? 1) === (ledger.revisionSeq ?? 1) &&
        (!ledger.contentFingerprint ||
          this.computeSubstantiveFingerprint(live) === ledger.contentFingerprint),
    );
    const liveCommittedSeq = Math.max(
      ledger.liveCommittedSeq ?? 0,
      liveMatchesLedger ? (ledger.revisionSeq ?? 1) : live ? (live.revisionSeq ?? 1) : 0,
    );
    return {
      revisionSeq: ledger.revisionSeq ?? 1,
      foldPublishedSeq: ledger.foldPublishedSeq ?? 0,
      liveCommittedSeq,
      outboxCompactedThroughSeq: ledger.outboxCompactedThroughSeq ?? 0,
      closed: this.isLedgerClosed(ledger),
      contentFingerprint: ledger.contentFingerprint ?? undefined,
      contentPersistedAtMs:
        this.toComparableMs(ledger.contentPersistedAt ?? ledger.createdAt) ?? undefined,
      contentPersistedHrNs: this.localContentPersistedHrNs.get(eventId),
      liveMatchesLedger,
      liveEvent: live ? this.toGlobalEvent(live, Date.now(), true) : null,
      revisionSnapshots: Array.isArray(ledger.revisionSnapshots) ? ledger.revisionSnapshots : [],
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
    const startMs = new Date(event.timestamp).getTime();
    const expiresAtDate = new Date(event.expiresAt);
    const expiresAtMs = expiresAtDate.getTime();
    const metadata = normalizeEventLifecycleMetadata(event.timestamp, event.metadata);
    const rawOngoing = metadata['ongoing'];
    const rawEnd = metadata['endDate'];
    const rawProv =
      event.provenance ??
      (metadata['provenance'] && typeof metadata['provenance'] === 'object'
        ? (metadata['provenance'] as { ingestedAt?: unknown })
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
      metadata,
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
      const ongoingReserve = Math.min(50, Math.floor(requestedLimit / 4));
      const ongoingDocs =
        ongoingReserve > 0
          ? await this.repo.find(
              ongoingFilter as Partial<GlobalEventDoc> & Record<string, unknown>,
              {
                limit: ongoingReserve,
                sort: { timestamp: -1 },
              },
            )
          : [];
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
