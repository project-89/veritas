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

  /** Allocate a strictly monotonic publication timestamp coordinated through shared storage. */
  private async allocateMonotonicT(requestedT: number): Promise<number> {
    const cursorRepo = this.cursorRepo;
    if (
      cursorRepo &&
      typeof cursorRepo.findOne === 'function' &&
      typeof cursorRepo.create === 'function' &&
      typeof cursorRepo.updateMany === 'function'
    ) {
      for (let attempt = 0; attempt < 16; attempt++) {
        const cursorDoc = await cursorRepo.findOne({ key: 'tail' } as Partial<FoldJournalCursorDoc> &
          Record<string, unknown>);
        const observedTail = await this.readDurableTailT();
        const baseT = cursorDoc
          ? Math.max(cursorDoc.lastT, observedTail ?? cursorDoc.lastT)
          : observedTail;
        const nextT = baseT !== null && requestedT <= baseT ? baseT + 1 : requestedT;
        if (!cursorDoc) {
          try {
            await cursorRepo.create({ key: 'tail', lastT: nextT });
            return nextT;
          } catch (err) {
            const errCode = (err as { code?: unknown } | null)?.code;
            const isDuplicate = errCode === 11000 || /E11000|duplicate key/i.test(String(err));
            if (isDuplicate) continue;
            throw err;
          }
        }
        const modified = await cursorRepo.updateMany(
          { key: 'tail', lastT: cursorDoc.lastT } as Partial<FoldJournalCursorDoc> &
            Record<string, unknown>,
          { lastT: nextT },
        );
        if (modified === 1) {
          return nextT;
        }
      }
      throw new Error('Failed to allocate monotonic Fold journal cursor after retries');
    }
    const observedTail = await this.readDurableTailT();
    return observedTail !== null && requestedT <= observedTail ? observedTail + 1 : requestedT;
  }

  /**
   * Append events. Returns how many were newly written.
   *
   * Never throws: emission is a side channel, and a journal problem must not
   * fail the ingest that produced the event.
   */
  async append(events: FoldEvent[]): Promise<number> {
    if (!this.initialized || events.length === 0) return 0;
    return this.withAppendLock(async () => {
      let written = 0;
      for (const event of events) {
        try {
          const existing = await this.repo.find({ eventId: event.id } as Record<string, unknown>, {
            limit: 1,
          });
          if (existing.length > 0) continue;

          // Shared monotonic publication key: keeps delayed closures visible to forward cursors
          // across multiple writers while preserving original observation time inside `event.at`.
          const journalT = await this.allocateMonotonicT(event.at.t);
          await this.repo.create({
            eventId: event.id,
            t: journalT,
            workspace: event.capture.scope.workspace,
            space: event.capture.scope.space ?? null,
            kind: event.kind,
            event: event as unknown as Record<string, unknown>,
          });
          written++;
        } catch (error: unknown) {
          const err = error as Error;
          // A unique-index collision means a concurrent writer got there first,
          // which is the idempotent outcome we wanted anyway.
          this.logger.debug(`Fold journal append skipped for ${event.id}: ${err.message}`);
        }
      }
      if (written > 0) this.logger.debug(`Fold journal: appended ${written} record(s)`);
      return written;
    });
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
