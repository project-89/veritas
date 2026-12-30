import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';

// ---------------------------------------------------------------------------
// FoldJournal — append-only stream of Fold change records emitted by Veritas
// ---------------------------------------------------------------------------

/**
 * The durable log consumers read.
 *
 * Deliberately append-only and WITHOUT a TTL. The point of emitting is
 * reconstruction — "what did this look like at time T" — and that only works
 * if the log is complete. Expiring entries would silently make old
 * reconstructions wrong rather than unavailable, which is the worse failure.
 *
 * Reads are cursor-based on `(t, eventId)`, matching fold-sdk's inclusive
 * cursor semantics, so any number of independent readers can each hold their
 * own position and process at their own pace.
 */
@Schema({
  collection: 'fold_journal',
  timestamps: { createdAt: true, updatedAt: false },
  toJSON: {
    transform: (_: unknown, ret: Record<string, unknown>) => {
      ret['id'] = ret['_id'];
      delete ret['__v'];
      return ret;
    },
  },
})
export class FoldJournalSchema {
  /** Fold event id (a urn). Unique — appending the same event twice is a no-op. */
  @Prop({ required: true, unique: true, index: true })
  eventId!: string;

  /** Fold's numeric ordering key (`event.at.t`), epoch ms for observations. */
  @Prop({ type: Number, required: true, index: true })
  t!: number;

  /** Workspace scope, so a reader can subscribe to one slice. */
  @Prop({ required: true, index: true })
  workspace!: string;

  /** Optional finer scope within the workspace (e.g. 'global-events'). */
  @Prop({ type: String, default: null })
  space!: string | null;

  /** `event.kind`, for readers that only care about some record types. */
  @Prop({ required: true, index: true })
  kind!: string;

  /** The full Fold event, exactly as emitted. */
  @Prop({ type: Object, required: true })
  event!: Record<string, unknown>;

  /** Two-phase publication marker: rows staged under a distributed lease stay invisible until fenced publish succeeds. */
  @Prop({ type: Boolean, default: true, index: true })
  published?: boolean;

  /** Monotonic lease fencing epoch that staged this row. */
  @Prop({ type: Number, default: null })
  leaseEpoch?: number | null;

  /** Source event id associated with a drained revision snapshot so compaction can purge unpublished staged rows. */
  @Prop({ type: String, default: null })
  drainEventId?: string | null;

  /** Source revision sequence associated with a drained revision snapshot. */
  @Prop({ type: Number, default: null })
  drainSeq?: number | null;
}

export const FoldJournalModel = SchemaFactory.createForClass(FoldJournalSchema);

// Cursor index: readers page by (t, eventId) ascending.
FoldJournalModel.index({ t: 1, eventId: 1 });
// Compaction fence index: purge unpublished staged rows for a compacted source event range.
FoldJournalModel.index({ drainEventId: 1, published: 1, drainSeq: 1 });

export interface FoldJournalEntry {
  _id: string;
  id: string;
  eventId: string;
  t: number;
  workspace: string;
  space: string | null;
  kind: string;
  event: Record<string, unknown>;
  published?: boolean;
  leaseEpoch?: number | null;
  drainEventId?: string | null;
  drainSeq?: number | null;
  createdAt: Date;
}

/** Shared durable publication cursor coordinating monotonic ordering across Fold writers. */
@Schema({ collection: 'fold_journal_cursor' })
export class FoldJournalCursorSchema {
  @Prop({ required: true, unique: true, index: true })
  key!: string;

  @Prop({ type: Number, default: null })
  lastT?: number | null;

  @Prop({ type: String, default: null })
  lockOwner?: string | null;

  @Prop({ type: Number, default: 0 })
  lockExpiresAt?: number;

  @Prop({ type: Number, default: 0 })
  lockEpoch?: number;

  @Prop({ type: String, default: null })
  stagedEventId?: string | null;

  @Prop({ type: Number, default: null })
  stagedEpoch?: number | null;

  @Prop({ type: Number, default: null })
  stagedT?: number | null;
}

export const FoldJournalCursorModel = SchemaFactory.createForClass(FoldJournalCursorSchema);

export interface FoldJournalCursorDoc {
  _id?: string;
  key: string;
  lastT?: number | null;
  lockOwner?: string | null;
  lockExpiresAt?: number;
  lockEpoch?: number;
  stagedEventId?: string | null;
  stagedEpoch?: number | null;
  stagedT?: number | null;
}
