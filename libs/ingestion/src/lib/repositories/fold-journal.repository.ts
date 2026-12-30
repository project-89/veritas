import { randomUUID } from 'node:crypto';
import { Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { DatabaseService, Repository } from '@veritas/database';
import type { FoldEvent } from '@veritas/shared/utils';
import {
  type FoldJournalCursorDoc,
  FoldJournalCursorModel,
  type FoldJournalEntry,
  FoldJournalModel,
} from '../schemas/fold-journal.schema';

/** Inclusive cursor, matching fold-sdk's `(t, eventId)` semantics. */
export interface FoldCursor {
  t: number;
  eventId: string;
}

export interface FoldReadOptions {
  /** Return records strictly AFTER this position. Omit to read from the start. */
  after?: FoldCursor;
  limit?: number;
  workspace?: string;
  space?: string;
  kind?: string;
}

/**
 * Append-only journal of Fold change records, readable by cursor.
 *
 * This is the integration surface: Veritas appends, and any number of
 * independent readers page through with their own `(t, eventId)` cursor. Fold
 * itself performs no I/O — consumption is pull-based journal reads, not
 * pub/sub — so a durable ordered log is exactly the right shape.
 *
 * Appends are idempotent on `eventId`: re-emitting the same event is a no-op
 * rather than a duplicate, so a replay or an overlapping poll cannot corrupt
 * a reader's view.
 */
const MAX_FUTURE_SKEW_MS = 60_000;

@Injectable()
export class FoldJournalRepository implements OnModuleInit {
  private readonly logger = new Logger(FoldJournalRepository.name);
  private repo!: Repository<FoldJournalEntry>;
  private cursorRepo?: Repository<FoldJournalCursorDoc>;
  private initialized = false;
  private indexesReady = false;
  private initPromise: Promise<boolean> | null = null;
  private appendChain: Promise<void> = Promise.resolve();
  private readonly instanceId = randomUUID();

  constructor(@Optional() private readonly databaseService?: DatabaseService) {}

  private async withAppendLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.appendChain;
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.appendChain = prev.catch(() => undefined).then(() => next);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async onModuleInit() {
    if (!this.databaseService) {
      this.logger.warn('No DatabaseService — Fold journal disabled, events will not be emitted');
      return;
    }
    await this.initializeAsync();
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

  private bindRepositories(): boolean {
    if (!this.databaseService) {
      return false;
    }
    try {
      this.databaseService.registerModel('FoldJournal', FoldJournalModel);
    } catch {
      this.logger.debug('FoldJournal model already registered');
    }
    this.repo = this.databaseService.getRepository<FoldJournalEntry>('FoldJournal');
    try {
      this.databaseService.registerModel('FoldJournalCursor', FoldJournalCursorModel);
    } catch {
      this.logger.debug('FoldJournalCursor model already registered');
    }
    this.cursorRepo = this.databaseService.getRepository<FoldJournalCursorDoc>('FoldJournalCursor');
    if (
      !this.supportsCursorLease() ||
      typeof this.repo.updateMany !== 'function' ||
      typeof this.repo.deleteMany !== 'function'
    ) {
      this.cursorRepo = undefined;
      this.initialized = false;
      this.indexesReady = false;
      this.logger.error(
        'Fold journal disabled: cursor lease or atomic updateMany/deleteMany storage is unavailable',
      );
      return false;
    }
    return true;
  }

  async initializeAsync(): Promise<boolean> {
    if (this.initialized && this.indexesReady) {
      return true;
    }
    if (!this.databaseService) {
      return false;
    }
    if (this.initPromise) {
      return this.initPromise;
    }
    let settled = false;
    const pending = (async () => {
      try {
        if (!this.bindRepositories()) {
          return false;
        }
        await Promise.all([
          this.ensureRepoIndexes(this.repo),
          this.ensureRepoIndexes(this.cursorRepo),
        ]);
        this.indexesReady = true;
        this.initialized = true;
        this.logger.log('Fold journal initialized');
        return true;
      } catch (error: unknown) {
        this.cursorRepo = undefined;
        this.indexesReady = false;
        this.initialized = false;
        const err = error as Error;
        this.logger.error(`Failed to initialize Fold journal: ${err.message}`, err.stack);
        return false;
      } finally {
        settled = true;
        if (!this.initialized || !this.indexesReady) {
          this.initPromise = null;
        }
      }
    })();
    if (!settled) {
      this.initPromise = pending;
    }
    return pending;
  }

  tryInitialize(): Promise<boolean> {
    return this.initializeAsync();
  }

  get enabled(): boolean {
    return this.initialized && this.indexesReady;
  }

  /** Throws on storage failure so callers never confuse a read error with an empty journal. */
  private async readDurableTailT(): Promise<number | null> {
    const rows = await this.repo.find({ published: { $ne: false } } as Record<string, unknown>, {
      limit: 1,
      sort: { t: -1, eventId: -1 },
    });
    const last = rows[0];
    return last ? last.t : null;
  }

  private isDuplicateKeyError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const errCode = (err as { code?: unknown }).code;
    if (errCode === 11000 || errCode === 11001) return true;
    const name = (err as { name?: unknown }).name;
    const msg =
      typeof (err as { message?: unknown }).message === 'string'
        ? (err as { message: string }).message
        : String(err);
    return (
      ((name === 'MongoServerError' || name === 'MongoBulkWriteError' || name === 'MongoError') &&
        /\bE11000\b|duplicate key error/i.test(msg)) ||
      /\bE11000\s+duplicate\s+key\b/i.test(msg)
    );
  }

  private supportsCursorLease(): boolean {
    const c = this.cursorRepo;
    return Boolean(
      c &&
        typeof c.findOne === 'function' &&
        typeof c.create === 'function' &&
        typeof c.updateMany === 'function',
    );
  }

  /** Acquire a fenced distributed publication lease so staging and publish stay mutually exclusive. */
  private async acquirePublicationLease(
    leaseMs = 5_000,
    maxWaitMs = 8_000,
  ): Promise<{
    token: string;
    epoch: number;
    lastT: number | null;
    expiresAt: number;
    prevStagedEventId: string | null;
    prevStagedEpoch: number | null;
  }> {
    const cursorRepo = this.cursorRepo!;
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      const now = Date.now();
      const token = `${this.instanceId}:${now}:${Math.random().toString(36).slice(2, 8)}`;
      const expiresAt = now + leaseMs;
      const cursorDoc = await cursorRepo.findOne({ key: 'tail' } as Partial<FoldJournalCursorDoc> &
        Record<string, unknown>);
      if (!cursorDoc) {
        try {
          await cursorRepo.create({
            key: 'tail',
            lastT: null,
            lockOwner: token,
            lockExpiresAt: expiresAt,
            lockEpoch: 1,
            stagedEventId: null,
            stagedEpoch: null,
            stagedT: null,
          });
          return {
            token,
            epoch: 1,
            lastT: null,
            expiresAt,
            prevStagedEventId: null,
            prevStagedEpoch: null,
          };
        } catch (err) {
          if (this.isDuplicateKeyError(err)) continue;
          throw err;
        }
      }
      const expired = cursorDoc.lockOwner == null || (cursorDoc.lockExpiresAt ?? 0) <= now;
      if (expired) {
        const prevEpoch = cursorDoc.lockEpoch ?? 0;
        const prevLockExpiresAt =
          typeof cursorDoc.lockExpiresAt === 'number' ? cursorDoc.lockExpiresAt : 0;
        const nextEpoch = prevEpoch + 1;
        const condFilter: Record<string, unknown> = {
          key: 'tail',
          lastT: cursorDoc.lastT ?? null,
          lockOwner: cursorDoc.lockOwner ?? null,
          lockExpiresAt: prevLockExpiresAt === 0 ? { $in: [0, null] } : prevLockExpiresAt,
          lockEpoch: prevEpoch === 0 ? { $in: [0, null] } : prevEpoch,
          stagedEventId: cursorDoc.stagedEventId ?? null,
          stagedEpoch: cursorDoc.stagedEpoch ?? null,
        };
        // Keep any abandoned stagedEventId/stagedEpoch intact until cleanup durably deletes it.
        const modified = await cursorRepo.updateMany(
          condFilter as Partial<FoldJournalCursorDoc> & Record<string, unknown>,
          {
            lockOwner: token,
            lockExpiresAt: expiresAt,
            lockEpoch: nextEpoch,
          },
        );
        if (modified === 1) {
          const prevStagedEventId = cursorDoc.stagedEventId ?? null;
          return {
            token,
            epoch: nextEpoch,
            lastT: cursorDoc.lastT ?? null,
            expiresAt,
            prevStagedEventId,
            prevStagedEpoch: cursorDoc.stagedEpoch ?? (prevStagedEventId ? prevEpoch : null),
          };
        }
        continue;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('Timed out waiting for Fold journal publication lease');
  }

  private async releasePublicationLease(
    token: string,
    epoch: number,
    opts?: { nextLastT?: number; clearStaged?: boolean },
  ): Promise<void> {
    if (!this.cursorRepo || typeof this.cursorRepo.updateMany !== 'function') return;
    const update: Partial<FoldJournalCursorDoc> = {
      ...(opts?.nextLastT !== undefined ? { lastT: opts.nextLastT } : {}),
      lockOwner: null,
      lockExpiresAt: 0,
      ...(opts?.clearStaged === true
        ? { stagedEventId: null, stagedEpoch: null, stagedT: null }
        : {}),
    };
    await this.cursorRepo.updateMany(
      { key: 'tail', lockOwner: token, lockEpoch: epoch } as Partial<FoldJournalCursorDoc> &
        Record<string, unknown>,
      update,
    );
  }

  /**
   * Append events using two-phase fenced publication (`published: false` ->
   * cursor fence validation -> `published: true`) so expired leases can never
   * insert behind an advancing reader cursor.
   */
  async appendChecked(
    events: FoldEvent[],
    options?: {
      assertFence?: () => Promise<boolean>;
      drainEventId?: string;
      drainSeq?: number;
    },
  ): Promise<{ written: number; duplicate: number; failed: number }> {
    const res = await this.appendItemsFenced(
      events.map((event) => ({
        event,
        assertFence: options?.assertFence,
        drainEventId: options?.drainEventId,
        drainSeq: options?.drainSeq,
      })),
    );
    return { written: res.written, duplicate: res.duplicate, failed: res.failed };
  }

  /**
   * Append heterogeneous per-event items under a shared cursor lease per chunk,
   * preserving per-item staging pointers, fencing checks, and atomic publish.
   */
  async appendBatchChecked(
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
  }> {
    return this.appendItemsFenced(items);
  }

  private async appendItemsFenced(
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
  }> {
    if ((!this.initialized || !this.indexesReady) && this.initPromise) {
      await this.initPromise;
    }
    if (items.length === 0) {
      return { written: 0, duplicate: 0, failed: 0, results: [] };
    }
    if (!this.initialized || !this.indexesReady || !this.supportsCursorLease()) {
      return {
        written: 0,
        duplicate: 0,
        failed: items.length,
        results: items.map(() => ({ ok: false, duplicate: false })),
      };
    }
    const cursorRepo = this.cursorRepo!;
    const assertDuplicateMatchesDrainIdentity = (
      existingRow: unknown,
      item: { event: FoldEvent; drainEventId?: string; drainSeq?: number },
    ): void => {
      if (!existingRow || typeof existingRow !== 'object') return;
      const row = existingRow as { drainEventId?: unknown; drainSeq?: unknown };
      if (
        item.drainEventId !== undefined &&
        row.drainEventId != null &&
        row.drainEventId !== item.drainEventId
      ) {
        throw new Error(
          `Fold journal duplicate ID collision for ${item.event.id}: existing drainEventId ${String(row.drainEventId)} != ${item.drainEventId}`,
        );
      }
      if (
        typeof item.drainSeq === 'number' &&
        typeof row.drainSeq === 'number' &&
        row.drainSeq !== item.drainSeq
      ) {
        throw new Error(
          `Fold journal duplicate ID collision for ${item.event.id}: existing drainSeq ${row.drainSeq} != ${item.drainSeq}`,
        );
      }
    };

    const MAX_LEASE_BATCH = 50;
    return this.withAppendLock(async () => {
      let written = 0;
      let duplicate = 0;
      let failed = 0;
      const results: Array<{ ok: boolean; duplicate: boolean }> = items.map(() => ({
        ok: false,
        duplicate: false,
      }));

      let cursor = 0;
      while (cursor < items.length) {
        const chunkEnd = Math.min(items.length, cursor + MAX_LEASE_BATCH);
        let lease: {
          token: string;
          epoch: number;
          lastT: number | null;
          expiresAt: number;
          prevStagedEventId: string | null;
          prevStagedEpoch: number | null;
        } | null = null;
        let committedT: number | undefined;
        let clearStagedOnRelease = false;
        let chunkNextIdx = chunkEnd;
        try {
          lease = await this.acquirePublicationLease();
          let currentLeaseExpiresAt = lease.expiresAt;
          // Clean up any abandoned unpublished staging row from an interrupted prior lease holder
          // BEFORE clearing the cursor's staging ownership fields.
          if (lease.prevStagedEventId) {
            await this.repo.deleteMany({
              eventId: lease.prevStagedEventId,
              published: false,
              ...(lease.prevStagedEpoch != null
                ? { leaseEpoch: lease.prevStagedEpoch }
                : { $or: [{ leaseEpoch: { $lt: lease.epoch } }, { leaseEpoch: null }] }),
            } as Record<string, unknown>);
            const nextExp = Math.max(Date.now() + 5_000, currentLeaseExpiresAt + 1);
            const cleared = await cursorRepo.updateMany(
              {
                key: 'tail',
                lockOwner: lease.token,
                lockEpoch: lease.epoch,
              } as Partial<FoldJournalCursorDoc> & Record<string, unknown>,
              {
                lockExpiresAt: nextExp,
                stagedEventId: null,
                stagedEpoch: null,
                stagedT: null,
              },
            );
            if (cleared !== 1) {
              throw new Error('Fold journal publication lease lost during staging cleanup');
            }
            currentLeaseExpiresAt = nextExp;
          }
          clearStagedOnRelease = true;

          // Batch duplicate check across the chunk (1 query instead of N).
          const remainingIds = Array.from(
            new Set(items.slice(cursor, chunkEnd).map((it) => it.event.id)),
          );
          const existingRows =
            remainingIds.length > 0
              ? await this.repo.find(
                  { eventId: { $in: remainingIds }, published: { $ne: false } } as Record<
                    string,
                    unknown
                  >,
                  { limit: remainingIds.length },
                )
              : [];
          const existingById = new Map<string, unknown>();
          if (Array.isArray(existingRows)) {
            for (const row of existingRows) {
              if (row && typeof row.eventId === 'string') {
                existingById.set(row.eventId, row);
              }
            }
          }

          const observedTail = await this.readDurableTailT();
          let baseT =
            lease.lastT != null ? Math.max(lease.lastT, observedTail ?? lease.lastT) : observedTail;

          for (let idx = cursor; idx < chunkEnd; idx++) {
            const item = items[idx]!;
            const event = item.event;
            let leaseLost = false;
            let registeredStagingForItem = false;
            try {
              const existingHit = existingById.get(event.id);
              if (existingHit) {
                assertDuplicateMatchesDrainIdentity(existingHit, item);
                duplicate++;
                results[idx] = { ok: true, duplicate: true };
                continue;
              }
              if (!item.skipPreStageFence && item.assertFence && !(await item.assertFence())) {
                this.logger.warn(`Fold journal fence rejected before staging ${event.id}`);
                failed++;
                continue;
              }
              const nowMs = Date.now();
              const rawEventT = Number.isFinite(event.at.t) ? event.at.t : nowMs;
              const candidateT = rawEventT > nowMs + MAX_FUTURE_SKEW_MS ? nowMs : rawEventT;
              const journalT = baseT !== null && candidateT <= baseT ? baseT + 1 : candidateT;

              // Register staging ownership in the cursor BEFORE inserting the unpublished journal row
              // so a crash immediately after `create` still leaves a durable cleanup pointer.
              registeredStagingForItem = true;
              clearStagedOnRelease = false;
              const regExp = Math.max(Date.now() + 5_000, currentLeaseExpiresAt + 1);
              const registered = await cursorRepo.updateMany(
                {
                  key: 'tail',
                  lockOwner: lease.token,
                  lockEpoch: lease.epoch,
                } as Partial<FoldJournalCursorDoc> & Record<string, unknown>,
                {
                  lockExpiresAt: regExp,
                  stagedEventId: event.id,
                  stagedEpoch: lease.epoch,
                  stagedT: journalT,
                },
              );
              if (registered !== 1) {
                leaseLost = true;
                throw new Error('Fold journal publication lease lost before staging');
              }
              currentLeaseExpiresAt = regExp;
              try {
                await this.repo.create({
                  eventId: event.id,
                  t: journalT,
                  workspace: event.capture.scope.workspace,
                  space: event.capture.scope.space ?? null,
                  kind: event.kind,
                  event: event as unknown as Record<string, unknown>,
                  published: false,
                  leaseEpoch: lease.epoch,
                  drainEventId: item.drainEventId ?? null,
                  drainSeq: typeof item.drainSeq === 'number' ? item.drainSeq : null,
                });
              } catch (createErr) {
                if (this.isDuplicateKeyError(createErr)) {
                  const committed = await this.repo.find(
                    { eventId: event.id, published: { $ne: false } } as Record<string, unknown>,
                    { limit: 1 },
                  );
                  if (committed.length > 0) {
                    assertDuplicateMatchesDrainIdentity(committed[0], item);
                    registeredStagingForItem = false;
                    clearStagedOnRelease = true;
                    duplicate++;
                    results[idx] = { ok: true, duplicate: true };
                    existingById.set(event.id, committed[0]);
                    continue;
                  }
                  const dupFenceExp = Math.max(Date.now() + 5_000, currentLeaseExpiresAt + 1);
                  const stillOwnerOnDup = await cursorRepo.updateMany(
                    {
                      key: 'tail',
                      lockOwner: lease.token,
                      lockEpoch: lease.epoch,
                    } as Partial<FoldJournalCursorDoc> & Record<string, unknown>,
                    { lockExpiresAt: dupFenceExp },
                  );
                  if (stillOwnerOnDup !== 1) {
                    leaseLost = true;
                    throw new Error(
                      'Fold journal publication lease lost on duplicate staging conflict',
                    );
                  }
                  currentLeaseExpiresAt = dupFenceExp;
                  await this.repo.deleteMany({
                    eventId: event.id,
                    published: false,
                    $or: [{ leaseEpoch: { $lt: lease.epoch } }, { leaseEpoch: null }],
                  } as Record<string, unknown>);
                  throw new Error(
                    `Cleared stale unpublished staging row for ${event.id}; retry required`,
                  );
                }
                throw createErr;
              }

              // Fencing check: prove this writer still owns the current epoch and extend expiry before publishing.
              const fenceExp = Math.max(Date.now() + 5_000, currentLeaseExpiresAt + 1);
              const stillOwner = await cursorRepo.updateMany(
                {
                  key: 'tail',
                  lockOwner: lease.token,
                  lockEpoch: lease.epoch,
                } as Partial<FoldJournalCursorDoc> & Record<string, unknown>,
                {
                  lockExpiresAt: fenceExp,
                },
              );
              if (stillOwner !== 1) {
                await this.repo
                  .deleteMany({
                    eventId: event.id,
                    published: false,
                    leaseEpoch: lease.epoch,
                  } as Record<string, unknown>)
                  .catch(() => 0);
                leaseLost = true;
                throw new Error('Fold journal publication lease lost before publish');
              }
              currentLeaseExpiresAt = fenceExp;

              // Re-verify caller's per-event drain fence right before making the staged row visible.
              if (item.assertFence && !(await item.assertFence())) {
                await this.repo.deleteMany({
                  eventId: event.id,
                  published: false,
                  leaseEpoch: lease.epoch,
                } as Record<string, unknown>);
                registeredStagingForItem = false;
                clearStagedOnRelease = true;
                this.logger.warn(`Fold journal fence rejected before publish ${event.id}`);
                failed++;
                continue;
              }

              // Publish staged row atomically only if this epoch still owns it.
              const published = await this.repo.updateMany(
                {
                  eventId: event.id,
                  published: false,
                  leaseEpoch: lease.epoch,
                } as Record<string, unknown>,
                { published: true },
              );
              if (published !== 1) {
                leaseLost = true;
                throw new Error('Fold journal staged entry was fenced before publish');
              }
              baseT = journalT;
              committedT = journalT;
              registeredStagingForItem = false;
              clearStagedOnRelease = true;
              written++;
              results[idx] = { ok: true, duplicate: false };
              existingById.set(event.id, {
                eventId: event.id,
                drainEventId: item.drainEventId ?? null,
                drainSeq: typeof item.drainSeq === 'number' ? item.drainSeq : null,
              });
            } catch (itemErr: unknown) {
              const err = itemErr as Error;
              this.logger.warn(`Fold journal append failed for ${event.id}: ${err.message}`);
              failed++;
              if (leaseLost || registeredStagingForItem) {
                chunkNextIdx = idx + 1;
                break;
              }
            }
          }
        } catch (error: unknown) {
          const err = error as Error;
          for (let idx = cursor; idx < chunkEnd; idx++) {
            this.logger.warn(
              `Fold journal append failed for ${items[idx]!.event.id}: ${err.message}`,
            );
            failed++;
          }
        } finally {
          if (lease) {
            try {
              await this.releasePublicationLease(lease.token, lease.epoch, {
                nextLastT: committedT,
                clearStaged: clearStagedOnRelease,
              });
            } catch (releaseErr: unknown) {
              const err = releaseErr as Error;
              this.logger.warn(`Fold journal lease release failed: ${err.message}`);
            }
          }
        }
        cursor = chunkNextIdx;
      }

      if (written > 0) this.logger.debug(`Fold journal: appended ${written} record(s)`);
      return { written, duplicate, failed, results };
    });
  }

  /**
   * Append events. Returns how many were newly written.
   *
   * Never throws: emission is a side channel, and a journal problem must not
   * fail the ingest that produced the event.
   */
  async append(events: FoldEvent[]): Promise<number> {
    const res = await this.appendChecked(events);
    return res.written;
  }

  /**
   * Read forward from a cursor, ascending by `(t, eventId)`.
   *
   * The tie-break on eventId is what makes the cursor total: without it,
   * events sharing a timestamp could be skipped or repeated across pages.
   */
  async read(options: FoldReadOptions = {}): Promise<FoldJournalEntry[]> {
    if ((!this.initialized || !this.indexesReady) && this.initPromise) {
      await this.initPromise;
    }
    if (!this.initialized || !this.indexesReady) return [];
    const rawLimit = options.limit;
    const limit =
      typeof rawLimit === 'number' && Number.isFinite(rawLimit)
        ? Math.min(Math.max(Math.floor(rawLimit), 1), 1000)
        : 100;

    const filter: Record<string, unknown> = { published: { $ne: false } };
    if (options.workspace) filter['workspace'] = options.workspace;
    if (options.space) filter['space'] = options.space;
    if (options.kind) filter['kind'] = options.kind;
    if (options.after) {
      filter['$or'] = [
        { t: { $gt: options.after.t } },
        { t: options.after.t, eventId: { $gt: options.after.eventId } },
      ];
    }

    try {
      return await this.repo.find(filter, { limit, sort: { t: 1, eventId: 1 }, lean: true });
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Fold journal read failed: ${err.message}`);
      return [];
    }
  }

  /** Cursor for the last entry, so a reader can start at the tail. */
  async latestCursor(): Promise<FoldCursor | null> {
    if ((!this.initialized || !this.indexesReady) && this.initPromise) {
      await this.initPromise;
    }
    if (!this.initialized || !this.indexesReady) return null;
    try {
      const rows = await this.repo.find({ published: { $ne: false } } as Record<string, unknown>, {
        limit: 1,
        sort: { t: -1, eventId: -1 },
        lean: true,
      });
      const last = rows[0];
      return last ? { t: last.t, eventId: last.eventId } : null;
    } catch {
      return null;
    }
  }
}
