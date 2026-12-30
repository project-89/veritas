import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { CORE_EVENT_CATEGORIES } from '@veritas/shared/types';
import { rejectNullSubdocument, TelemetryProvenanceEmbed } from './provenance.schema';

// ---------------------------------------------------------------------------
// GeoLocation sub-document
// ---------------------------------------------------------------------------

@Schema({ _id: false })
class GeoLocationEmbed {
  @Prop({ type: Number, required: true })
  lat!: number;

  @Prop({ type: Number, required: true })
  lng!: number;

  @Prop({ type: String, required: true })
  label!: string;

  @Prop({ type: String })
  countryCode?: string;

  @Prop({ type: String })
  region?: string;
}

@Schema({ _id: false })
class CandidateMetaEmbed {
  @Prop({ type: Boolean, required: false })
  hasExactCoordinates?: boolean;

  @Prop({ type: Number, required: false })
  mag?: number;

  @Prop({ type: Boolean, required: false })
  earthquakeLike?: boolean;

  @Prop({ type: String, required: false })
  sourceEventId?: string;

  @Prop({ type: String, required: false })
  asn?: string;

  @Prop({ type: String, required: false })
  iodaDatasource?: string;

  @Prop({ type: String, required: false })
  feedOwnership?: string;

  @Prop({ type: String, required: false })
  feedAudience?: string;

  @Prop({ type: String, required: false })
  collectorNodeId?: string;

  @Prop({ type: Date, required: false })
  collectorIngestedAt?: Date;

  @Prop({ type: Date, required: false })
  metaProvenanceIngestedAt?: Date;

  @Prop({ type: Date, required: false })
  metaProvenanceObservedAt?: Date;
}

// ---------------------------------------------------------------------------
// GlobalEvent — real-time events ingested from external signal adapters
// ---------------------------------------------------------------------------

@Schema({
  collection: 'global_events',
  minimize: false,
  timestamps: { createdAt: true, updatedAt: false },
  toJSON: {
    transform: (_: unknown, ret: Record<string, unknown>) => {
      ret['id'] = ret['_id'];
      delete ret['__v'];
      return ret;
    },
  },
})
export class GlobalEventSchema {
  /** Unique event identifier (e.g. usgs-<hash>, acled-<hash>) */
  @Prop({ required: true, unique: true, index: true })
  eventId!: string;

  @Prop({ required: true })
  source!: string;

  @Prop({
    type: String,
    required: true,
    enum: [...CORE_EVENT_CATEGORIES],
  })
  category!: string;

  @Prop({
    type: String,
    required: true,
    enum: ['low', 'medium', 'high', 'critical'],
    default: 'low',
  })
  severity!: string;

  @Prop({ required: true })
  title!: string;

  @Prop({ required: true })
  description!: string;

  @Prop({ type: Date, required: true })
  timestamp!: Date;

  /** Optional interval end timestamp for events with known duration/endDate. */
  @Prop({ type: Date, required: false, default: null })
  endTimestamp?: Date | null;

  /** True when the upstream source explicitly marks the event as ongoing (`endDate: null`). */
  @Prop({ type: Boolean, required: false, default: false })
  ongoing?: boolean;

  /** Staleness cap for ongoing events so vanished upstream outages do not stay active for the full TTL. */
  @Prop({ type: Date, required: false, default: null })
  ongoingUntil?: Date | null;

  /** Monotonically increasing revision counter for accepted substantive updates to this event. */
  @Prop({ type: Number, required: false })
  revisionSeq?: number;

  /** Highest live revisionSeq durably committed in `global_event_closures`; strictly <= `revisionSeq` and stamped only after durable commit. */
  @Prop({ type: Number, required: false })
  committedSeq?: number;

  /** Persisted BSON/JSON size estimate so projected candidate queries can budget hydration. */
  @Prop({ type: Number, required: false })
  payloadBytes?: number;

  /** Live-only BSON/JSON size estimate excluding `lastCommittedSnapshot`. */
  @Prop({ type: Number, required: false })
  livePayloadBytes?: number;

  /** Fallback snapshot BSON/JSON size estimate for `lastCommittedSnapshot` hydration budgeting. */
  @Prop({ type: Number, required: false })
  fallbackPayloadBytes?: number | null;

  /** Version tag for `payloadBytes` semantics (2 = max(BSON bytes, serialized JSON bytes)). */
  @Prop({ type: Number, required: false })
  payloadBytesVersion?: number;

  /** Bounded scalar summary fields used by Phase 1 candidate projection without reading arbitrary metadata. */
  @Prop({ type: CandidateMetaEmbed, required: false })
  candidateMeta?: CandidateMetaEmbed;

  /** Previous durably committed live document snapshot served during an uncommitted tip write. */
  @Prop({ type: Object, required: false })
  lastCommittedSnapshot?: Record<string, unknown> | null;

  @Prop({ type: GeoLocationEmbed, required: true })
  location!: GeoLocationEmbed;

  @Prop({ type: Number, default: 0 })
  magnitude!: number;

  @Prop({ type: Object, default: {} })
  metadata!: Record<string, unknown>;

  /** TTL index — MongoDB automatically deletes documents after this date */
  @Prop({ type: Date, required: true, index: { expires: 0 } })
  expiresAt!: Date;

  /** Optional multi-INT provenance envelope; omitted on historical records. */
  @Prop({
    type: TelemetryProvenanceEmbed,
    required: false,
    validate: {
      validator: rejectNullSubdocument,
      message: 'provenance cannot be null',
    },
  })
  provenance?: TelemetryProvenanceEmbed;
}

export const GlobalEventModel = SchemaFactory.createForClass(GlobalEventSchema);

// Plain timestamp index: the primary unfiltered read path (getRecentEvents
// with no category/severity/region filter) sorts by recency alone — without
// this, that sort walks the collection.
GlobalEventModel.index({ timestamp: -1 });
GlobalEventModel.index({ category: 1, timestamp: -1 });
GlobalEventModel.index({ severity: 1, timestamp: -1 });
GlobalEventModel.index({ 'location.region': 1, timestamp: -1 });
GlobalEventModel.index({ ongoing: 1, ongoingUntil: 1 });
GlobalEventModel.index({ endTimestamp: -1 });
GlobalEventModel.index(
  { 'lastCommittedSnapshot.timestamp': -1 },
  {
    name: 'last_committed_snapshot_ts_idx',
    partialFilterExpression: { 'lastCommittedSnapshot.revisionSeq': { $gte: 1 } },
  },
);
