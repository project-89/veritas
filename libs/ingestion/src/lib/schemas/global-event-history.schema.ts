import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';

// ---------------------------------------------------------------------------
// Append-only history + archive for global events.
//
// The live `global_events` collection is deliberately mutable (upsert on
// re-poll) with a 7-day TTL — right for the map and feed, but it gives the
// platform amnesia: a quietly rewritten headline destroys the evidence of the
// rewrite, and the TTL erases everything the longitudinal analyses need.
//
// These two collections are INSERT-ONLY — no update path exists, by design:
// - global_event_history: one row per observed field change (stealth-edit
//   detection — an outlet revising its framing after publication IS signal).
// - global_event_archive: one slim row per event, written on first ingest,
//   NO TTL — months of framing data for divergence-over-time analysis at
//   trivial storage cost (~MB/month of slim rows).
// ---------------------------------------------------------------------------

@Schema({
  collection: 'global_event_history',
  timestamps: { createdAt: true, updatedAt: false },
})
export class GlobalEventHistorySchema {
  @Prop({ required: true, index: true })
  eventId!: string;

  /** Which field changed: title | severity | location. */
  @Prop({ required: true })
  field!: string;

  @Prop({ required: true })
  previous!: string;

  @Prop({ required: true })
  next!: string;

  @Prop({ required: true })
  source!: string;
}

export const GlobalEventHistoryModel = SchemaFactory.createForClass(GlobalEventHistorySchema);
GlobalEventHistoryModel.index({ eventId: 1, createdAt: -1 });
GlobalEventHistoryModel.index({ createdAt: -1 });

@Schema({
  collection: 'global_event_archive',
  timestamps: { createdAt: true, updatedAt: false },
})
export class GlobalEventArchiveSchema {
  @Prop({ required: true, unique: true, index: true })
  eventId!: string;

  @Prop({ required: true })
  title!: string;

  @Prop({ required: true, index: true })
  source!: string;

  @Prop({ required: true })
  category!: string;

  @Prop({ required: true })
  severity!: string;

  /** Provenance at time of ingest (independent | public-broadcaster | ...). */
  @Prop()
  ownership?: string;

  @Prop()
  audience?: string;

  @Prop({ type: Number })
  lat?: number;

  @Prop({ type: Number })
  lng?: number;

  @Prop()
  label?: string;

  @Prop()
  countryCode?: string;

  /** The event's own timestamp (publication/occurrence time). */
  @Prop({ type: Date, required: true, index: true })
  timestamp!: Date;
}

export const GlobalEventArchiveModel = SchemaFactory.createForClass(GlobalEventArchiveSchema);
GlobalEventArchiveModel.index({ source: 1, timestamp: -1 });
GlobalEventArchiveModel.index({ ownership: 1, timestamp: -1 });

export interface GlobalEventHistoryDoc {
  eventId: string;
  field: string;
  previous: string;
  next: string;
  source: string;
  createdAt?: Date;
}

export interface GlobalEventArchiveDoc {
  eventId: string;
  title: string;
  source: string;
  category: string;
  severity: string;
  ownership?: string;
  audience?: string;
  lat?: number;
  lng?: number;
  label?: string;
  countryCode?: string;
  timestamp: Date;
  createdAt?: Date;
}

export interface GlobalEventRevisionSnapshot {
  seq: number;
  fingerprint: string;
  emitTs: number;
  event: Record<string, unknown>;
}

/**
 * Durable lifecycle ledger WITHOUT a TTL index so closed outages/events cannot
 * silently reopen AND revision sequences/fingerprints survive the 7-day live TTL.
 *
 * Storage and pruning notes:
 * - Each settled ledger document is roughly 700–800 B once outbox and snapshot
 *   fields are drained; no automatic TTL is attached because expiring a closed
 *   event's ledger would let delayed upstream replays resurrect the event after
 *   its 7-day live TTL expires.
 * - If total ledger cardinality grows large over long deployments, operators
 *   should periodically archive or prune closed ledgers whose `closedAt` and
 *   `ingestedAt` timestamps are safely older than the longest upstream replay
 *   horizon.
 */
@Schema({
  collection: 'global_event_closures',
  minimize: false,
  timestamps: { createdAt: true, updatedAt: false },
})
export class GlobalEventClosureSchema {
  @Prop({ required: true, unique: true, index: true })
  eventId!: string;

  @Prop({ type: Boolean, default: false })
  closed!: boolean;

  @Prop({ type: Date, default: null })
  endTimestamp?: Date | null;

  @Prop({ type: Date, default: null })
  ingestedAt?: Date | null;

  /** Ingestion watermark of the latest accepted closed observation (separate from open refreshes). */
  @Prop({ type: Date, default: null })
  closedIngestedAt?: Date | null;

  /** Server ingestion timestamp paired with `collectorOrderAt` for same-collector tie breaks. */
  @Prop({ type: Date, required: false })
  collectorOrderIngestedAt?: Date | null;

  /** Server ingestion timestamp paired with `closedCollectorOrderAt` for same-collector closed tie breaks. */
  @Prop({ type: Date, required: false })
  closedCollectorOrderIngestedAt?: Date | null;

  /** Sidecar collector node identity for same-collector revision ordering. */
  @Prop({ type: String, default: null })
  collectorNodeId?: string | null;

  /** Clamped collector-side ordering watermark of the latest accepted observation. */
  @Prop({ type: Date, default: null })
  collectorOrderAt?: Date | null;

  /** Clamped collector-side ordering watermark of the latest accepted closed observation. */
  @Prop({ type: Date, default: null })
  closedCollectorOrderAt?: Date | null;

  @Prop({ type: Date, default: null })
  closedAt?: Date | null;

  @Prop({ type: Number, default: 1 })
  revisionSeq!: number;

  /** Highest revisionSeq durably published to the Fold journal for this event. */
  @Prop({ type: Number, default: 0 })
  foldPublishedSeq?: number;

  /** Highest revisionSeq abandoned without publishing to the Fold journal. */
  @Prop({ type: Number, default: 0 })
  lastAbandonedSeq?: number;

  /** Bounded list of recently abandoned revisionSeq values (distinct from committed/published revisions). */
  @Prop({ type: [Number], default: undefined })
  abandonedSeqs?: number[];

  /** Highest revisionSeq evicted from `abandonedSeqs` when abandonment history exceeds the bounded window. */
  @Prop({ type: Number, required: false })
  abandonedSeqsOverflowThroughSeq?: number;

  /** Monotonic counter incremented whenever an abandoned revision is recorded, used for atomic ledger CAS. */
  @Prop({ type: Number, default: 0 })
  abandonedCount?: number;

  /** Highest revisionSeq durably committed to the live `global_events` collection. */
  @Prop({ type: Number })
  liveCommittedSeq?: number;

  /** Whether the highest durably committed live revision (`liveCommittedSeq`) is closed. */
  @Prop({ type: Boolean, required: false })
  committedClosed?: boolean;

  /** Indexed marker for durable unpublished Fold outbox snapshots awaiting drain. */
  @Prop({ type: Boolean, default: false, index: true })
  hasPendingFoldSnapshots?: boolean;

  /** Indexed marker for ledgers whose allocated revisionSeq has not yet committed to live or been abandoned. */
  @Prop({ type: Boolean, default: false })
  hasUncommittedTip?: boolean;

  /** Highest revisionSeq evicted from the bounded outbox snapshot queue under sustained outage. */
  @Prop({ type: Number, default: 0 })
  outboxCompactedThroughSeq?: number;

  /** Per-event distributed drain fence owner token. */
  @Prop({ type: String, default: null })
  drainLeaseOwner?: string | null;

  /** Per-event distributed drain fence expiry epoch ms. */
  @Prop({ type: Number, default: 0 })
  drainLeaseExpiresAt?: number;

  /** Monotonic fencing epoch incremented on drain lease takeover and compaction. */
  @Prop({ type: Number, default: 0 })
  drainLeaseEpoch?: number;

  /** Wall-clock timestamp when substantive content was created or changed (not bumped on watermark-only refresh). */
  @Prop({ type: Date, default: null })
  contentPersistedAt?: Date | null;

  @Prop({ type: String, default: null })
  contentFingerprint?: string | null;

  /** Legacy inline snapshots kept read-only for backward compatibility; new revisions write to GlobalEventFoldOutbox. */
  @Prop({ type: [Object], default: undefined })
  revisionSnapshots?: GlobalEventRevisionSnapshot[];

  @Prop({ required: true })
  source!: string;
}

export const GlobalEventClosureModel = SchemaFactory.createForClass(GlobalEventClosureSchema);
GlobalEventClosureModel.index(
  { eventId: 1, _id: 1 },
  {
    name: 'legacy_revision_snapshots_eventId_idx',
    partialFilterExpression: { 'revisionSnapshots.seq': { $gt: 0 } },
  },
);
GlobalEventClosureModel.index(
  { eventId: 1, _id: 1 },
  {
    name: 'legacy_committed_snapshots_eventId_idx',
    partialFilterExpression: {
      revisionSnapshots: { $exists: true },
      liveCommittedSeq: { $gt: 0 },
    },
  },
);
GlobalEventClosureModel.index(
  { lastAbandonedSeq: 1, eventId: 1 },
  {
    name: 'abandoned_ledgers_last_seq_idx',
    partialFilterExpression: { lastAbandonedSeq: { $gt: 0 } },
  },
);
GlobalEventClosureModel.index(
  { abandonedSeqsOverflowThroughSeq: 1, eventId: 1 },
  {
    name: 'abandoned_ledgers_overflow_idx',
    partialFilterExpression: { abandonedSeqsOverflowThroughSeq: { $gt: 0 } },
  },
);
GlobalEventClosureModel.index(
  { abandonedSeqs: 1, eventId: 1 },
  {
    name: 'abandoned_ledgers_seqs_idx',
    partialFilterExpression: { abandonedSeqs: { $gt: 0 } },
  },
);
GlobalEventClosureModel.index(
  { eventId: 1, _id: 1 },
  {
    name: 'uncommitted_tip_eventId_idx',
    partialFilterExpression: { hasUncommittedTip: true },
  },
);

export interface GlobalEventClosureDoc {
  _id?: string;
  eventId: string;
  closed?: boolean;
  endTimestamp?: Date | null;
  ingestedAt?: Date | null;
  closedIngestedAt?: Date | null;
  collectorNodeId?: string | null;
  collectorOrderAt?: Date | null;
  closedCollectorOrderAt?: Date | null;
  collectorOrderIngestedAt?: Date | null;
  closedCollectorOrderIngestedAt?: Date | null;
  closedAt?: Date | null;
  revisionSeq?: number;
  foldPublishedSeq?: number;
  lastAbandonedSeq?: number;
  abandonedSeqs?: number[];
  abandonedSeqsOverflowThroughSeq?: number;
  abandonedCount?: number;
  liveCommittedSeq?: number;
  committedClosed?: boolean;
  hasPendingFoldSnapshots?: boolean;
  hasUncommittedTip?: boolean;
  outboxCompactedThroughSeq?: number;
  drainLeaseOwner?: string | null;
  drainLeaseExpiresAt?: number;
  drainLeaseEpoch?: number;
  contentPersistedAt?: Date | null;
  contentFingerprint?: string | null;
  revisionSnapshots?: GlobalEventRevisionSnapshot[];
  source: string;
  createdAt?: Date;
}

export type GlobalEventFoldOutboxStatus = 'staging' | 'committed' | 'abandoned';

/**
 * Dedicated per-revision durable Fold outbox so large metadata payloads never
 * inflate the slim GlobalEventClosure ledger past MongoDB's 16 MiB limit and
 * each revision tracks commitment and retry backoff independently.
 *
 * Operational notes:
 * - No automatic TTL index is attached so unpublished revisions are never lost
 *   while the Fold journal is unavailable or disabled.
 * - Per-event compaction trims settled/excess history once a single event
 *   exceeds 1,000 rows; operators should monitor pending outbox backlog size
 *   when Fold emission is disabled or experiencing extended downtime.
 */
@Schema({
  collection: 'global_event_fold_outbox',
  minimize: false,
  timestamps: { createdAt: true, updatedAt: false },
})
export class GlobalEventFoldOutboxSchema {
  @Prop({ required: true, unique: true, index: true })
  outboxKey!: string;

  @Prop({ required: true, index: true })
  eventId!: string;

  @Prop({ type: Number, required: true })
  seq!: number;

  /** Fixed-size 64-char SHA-256 hex digest of canonical substantive content. */
  @Prop({ type: String, required: true })
  fingerprint!: string;

  @Prop({ type: Number, required: true })
  emitTs!: number;

  @Prop({ type: Object, required: true })
  event!: Record<string, unknown>;

  /** Serialized UTF-8 byte length of `event` for budget-bounded projected paging. */
  @Prop({ type: Number, default: 0 })
  payloadBytes?: number;

  @Prop({
    type: String,
    required: true,
    enum: ['staging', 'committed', 'abandoned'],
    default: 'staging',
    index: true,
  })
  status!: GlobalEventFoldOutboxStatus;

  @Prop({ type: Number, default: 0 })
  attemptCount?: number;

  @Prop({ type: Date, index: true })
  nextAttemptAt?: Date;
}

export const GlobalEventFoldOutboxModel = SchemaFactory.createForClass(GlobalEventFoldOutboxSchema);
GlobalEventFoldOutboxModel.index({ eventId: 1, seq: 1 }, { unique: true });
GlobalEventFoldOutboxModel.index({ status: 1, nextAttemptAt: 1, seq: 1, eventId: 1 });
GlobalEventFoldOutboxModel.index({ eventId: 1, status: 1, seq: 1 });

export interface GlobalEventFoldOutboxDoc {
  _id?: string;
  outboxKey: string;
  eventId: string;
  seq: number;
  fingerprint: string;
  emitTs: number;
  event: Record<string, unknown>;
  payloadBytes?: number;
  status: GlobalEventFoldOutboxStatus;
  attemptCount?: number;
  nextAttemptAt?: Date;
  createdAt?: Date;
}
