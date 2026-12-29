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
@Injectable()
export class FoldJournalRepository implements OnModuleInit {
  private readonly logger = new Logger(FoldJournalRepository.name);
  private repo!: Repository<FoldJournalEntry>;
  private cursorRepo?: Repository<FoldJournalCursorDoc>;
  private initialized = false;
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
    try {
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
      try {
        this.cursorRepo =
          this.databaseService.getRepository<FoldJournalCursorDoc>('FoldJournalCursor');
      } catch {
        this.cursorRepo = undefined;
      }
      this.initialized = true;
      this.logger.log('Fold journal initialized');
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Failed to initialize Fold journal: ${err.message}`, err.stack);
    }
  }

  get enabled(): boolean {
    return this.initialized;
  }

  /** Throws on storage failure so callers never confuse a read error with an empty journal. */
  private async readDurableTailT(): Promise<number | null> {
    const rows = await this.repo.find({}, { limit: 1, sort: { t: -1, eventId: -1 } });
    const last = rows[0];
    return last ? last.t : null;
  }

  private isDuplicateKeyError(err: unknown): boolean {
    const errCode = (err as { code?: unknown } | null)?.code;
    return errCode === 11000 || /E11000|duplicate key/i.test(String(err));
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

  /** Acquire a distributed publication lease so cursor reservation and insert commit under mutual exclusion. */
  private async acquirePublicationLease(
    leaseMs = 15_000,
    maxWaitMs = 5_000,
  ): Promise<{ token: string; lastT: number | null; expiresAt: number }> {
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
          });
          return { token, lastT: null, expiresAt };
        } catch (err) {
          if (this.isDuplicateKeyError(err)) continue;
          throw err;
        }
      }
      const expired = cursorDoc.lockOwner == null || (cursorDoc.lockExpiresAt ?? 0) <= now;
      if (expired) {
        const condFilter: Record<string, unknown> = {
          key: 'tail',
          lastT: cursorDoc.lastT ?? null,
          lockOwner: cursorDoc.lockOwner ?? null,
          lockExpiresAt:
            typeof cursorDoc.lockExpiresAt === 'number'
              ? cursorDoc.lockExpiresAt
              : { $in: [0, null] },
        };
        const modified = await cursorRepo.updateMany(
          condFilter as Partial<FoldJournalCursorDoc> & Record<string, unknown>,
          { lockOwner: token, lockExpiresAt: expiresAt },
        );
        if (modified === 1) {
          return { token, lastT: cursorDoc.lastT ?? null, expiresAt };
        }
        continue;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('Timed out waiting for Fold journal publication lease');
  }

  private async releasePublicationLease(token: string, nextLastT?: number): Promise<void> {
    if (!this.cursorRepo || typeof this.cursorRepo.updateMany !== 'function') return;
    const update: Partial<FoldJournalCursorDoc> =
      nextLastT !== undefined
        ? { lastT: nextLastT, lockOwner: null, lockExpiresAt: 0 }
        : { lockOwner: null, lockExpiresAt: 0 };
    await this.cursorRepo.updateMany(
      { key: 'tail', lockOwner: token } as Partial<FoldJournalCursorDoc> &
        Record<string, unknown>,
      update,
    );
  }

  /**
   * Append events and report durable outcomes so callers can distinguish
   * idempotent duplicates from transient storage failures.
   */
  async appendChecked(
    events: FoldEvent[],
  ): Promise<{ written: number; duplicate: number; failed: number }> {
    if (!this.initialized || events.length === 0) {
      return { written: 0, duplicate: 0, failed: 0 };
    }
    return this.withAppendLock(async () => {
      let written = 0;
      let duplicate = 0;
      let failed = 0;
      const useLease = this.supportsCursorLease();
      for (const event of events) {
        let lease: { token: string; lastT: number | null; expiresAt: number } | null = null;
        let committedT: number | undefined;
        try {
          if (useLease) {
            lease = await this.acquirePublicationLease();
          }
          const existing = await this.repo.find({ eventId: event.id } as Record<string, unknown>, {
            limit: 1,
          });
          if (existing.length > 0) {
            duplicate++;
            continue;
          }

          // Distributed publication lease keeps cursor advancement and journal insert strictly ordered
          // across multiple writers while preserving original observation time inside `event.at`.
          const observedTail = await this.readDurableTailT();
          const baseT =
            lease?.lastT != null
              ? Math.max(lease.lastT, observedTail ?? lease.lastT)
              : observedTail;
          const journalT = baseT !== null && event.at.t <= baseT ? baseT + 1 : event.at.t;
          if (lease && Date.now() >= lease.expiresAt) {
            throw new Error('Fold journal publication lease expired before commit');
          }
          await this.repo.create({
            eventId: event.id,
            t: journalT,
            workspace: event.capture.scope.workspace,
            space: event.capture.scope.space ?? null,
            kind: event.kind,
            event: event as unknown as Record<string, unknown>,
          });
          committedT = journalT;
          written++;
        } catch (error: unknown) {
          if (this.isDuplicateKeyError(error)) {
            duplicate++;
          } else {
            const err = error as Error;
            this.logger.warn(`Fold journal append failed for ${event.id}: ${err.message}`);
            failed++;
          }
        } finally {
          if (lease) {
            try {
              await this.releasePublicationLease(lease.token, committedT);
            } catch (releaseErr: unknown) {
              const err = releaseErr as Error;
              this.logger.warn(
                `Fold journal lease release failed for ${event.id}: ${err.message}`,
              );
            }
          }
        }
      }
      if (written > 0) this.logger.debug(`Fold journal: appended ${written} record(s)`);
      return { written, duplicate, failed };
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
    if (!this.initialized) return [];
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 1000);

    const filter: Record<string, unknown> = {};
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
      return await this.repo.find(filter, { limit, sort: { t: 1, eventId: 1 } });
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Fold journal read failed: ${err.message}`);
      return [];
    }
  }

  /** Cursor for the last entry, so a reader can start at the tail. */
  async latestCursor(): Promise<FoldCursor | null> {
    if (!this.initialized) return null;
    try {
      const rows = await this.repo.find({}, { limit: 1, sort: { t: -1, eventId: -1 } });
      const last = rows[0];
      return last ? { t: last.t, eventId: last.eventId } : null;
    } catch {
      return null;
    }
  }
}
