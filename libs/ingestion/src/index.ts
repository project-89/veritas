/**
 * This is the main entry point for the ingestion library.
 * All exports from this library should be defined here.
 */

export type { ContentClassification } from '@veritas/content-classification';
// Re-export from external packages
export {
  ContentClassificationModule,
  ContentClassificationService,
} from '@veritas/content-classification';
// RSS Feed Catalog
export {
  getAllFeeds,
  getFeedsByCategory,
  getFeedsByTier,
  getFeedsForQuery,
  type RssFeedEntry,
} from './lib/config/rss-feed-catalog';
// Controllers
export * from './lib/controllers/ingestion.controller';
export { FoldJournalController } from './lib/controllers/fold-journal.controller';
export { InvestigationController } from './lib/controllers/investigation.controller';
// Main module
export * from './lib/ingestion.module';
// Interfaces
export * from './lib/interfaces';
export type { AnalysisJobData } from './lib/queue/analysis.processor';
// Analysis processor tokens
export {
  AnalysisProcessor,
  CLAIM_VERIFICATION_SERVICE,
  CROSS_PLATFORM_SERVICE,
  DEEP_INVESTIGATION_SERVICE,
  DOWNSTREAM_EFFECTS_SERVICE,
  GRAPH_BOT_DETECTION_SERVICE,
  PROPAGANDA_SERVICE,
  PSYCHOLOGICAL_PROFILER_SERVICE,
  SOURCE_CREDIBILITY_SERVICE,
} from './lib/queue/analysis.processor';
// Queue
export { ScanProcessor } from './lib/queue/scan.processor';
export { AlertRepository } from './lib/repositories/alert.repository';
export { AnalysisJobRepository } from './lib/repositories/analysis-job.repository';
// Embedding cache
export { EmbeddingCacheRepository, hashText } from './lib/repositories/embedding-cache.repository';
export type { GlobalEventQueryOptions } from './lib/repositories/global-event.repository';
export {
  DEFAULT_MAX_RECENT_HYDRATED_BYTES,
  EventMetadataTooDeepError,
  EventPayloadTooLargeError,
  GlobalEventRepository,
  InvalidEventPayloadError,
  MAX_EVENT_ID_BYTES,
  MAX_EVENT_LOCATION_COUNTRY_BYTES,
  MAX_EVENT_LOCATION_LABEL_BYTES,
  MAX_EVENT_LOCATION_REGION_BYTES,
  MAX_EVENT_SOURCE_BYTES,
  MAX_EVENT_TITLE_BYTES,
  MAX_PERSISTED_EVENT_BSON_BYTES,
  MAX_PERSISTED_METADATA_NODES,
  RecentEventsReadError,
  RecentEventsTimeoutError,
  ZoneAggregationReadError,
  ZoneAggregationTimeoutError,
} from './lib/repositories/global-event.repository';
// Identity records
export { IdentityRecordRepository } from './lib/repositories/identity-record.repository';
export {
  DEFAULT_MAX_PERSISTED_INVESTIGATION_BYTES,
  InvestigationConcurrentModificationError,
  InvestigationNotFoundError,
  InvestigationPayloadTooLargeError,
  InvestigationRepository,
  measurePersistedBsonBytes,
  toPlainInvestigationDoc,
} from './lib/repositories/investigation.repository';
export { InvestigationEvidenceService } from './lib/services/investigation-evidence.service';
export { InvestigationModel } from './lib/schemas/investigation.schema';
// Repositories
export * from './lib/repositories/narrative-insight.repository';
// RSS cache
export { RssCacheRepository } from './lib/repositories/rss-cache.repository';
export { ScanJobRepository } from './lib/repositories/scan-job.repository';
export { SignalCacheRepository } from './lib/repositories/signal-cache.repository';
// Schemas
export * from './lib/schemas/alert.schema';
// Analysis job schema + types
export * from './lib/schemas/analysis-job.schema';
export * from './lib/schemas/embedding-cache.schema';
export * from './lib/schemas/global-event.schema';
export * from './lib/schemas/provenance.schema';
export * from './lib/schemas/identity-record.schema';
export * from './lib/schemas/rss-cache.schema';
export * from './lib/schemas/scan-job.schema';
// Signal cache schema
export * from './lib/schemas/signal-cache.schema';
export { FourChanFreeConnector } from './lib/services/4chan-free.connector';
export { BlueskyFreeConnector } from './lib/services/bluesky-free.connector';
export { FacebookJinaConnector } from './lib/services/facebook-jina.connector';
// Services
export * from './lib/services/ingestion.service';
export * from './lib/services/web-search.service';
// API-free connectors
export { RedditFreeConnector } from './lib/services/reddit-free.connector';
// Scan progress events (SSE bus)
export type {
  AnalysisJobEvent,
  ScanProgressEvent,
  ScanStatusEvent,
} from './lib/services/scan-events.service';
export { ScanEventsService } from './lib/services/scan-events.service';
export { TelegramFreeConnector } from './lib/services/telegram-free.connector';
export * from './lib/services/transform/transform-on-ingest.service';
export { TwitterFreeConnector } from './lib/services/twitter-free.connector';
export { JinaReaderService } from './lib/services/utils/jina-reader.service';
// Utilities
export { SubprocessUtil } from './lib/services/utils/subprocess.util';
export { YouTubeFreeConnector } from './lib/services/youtube-free.connector';
export * from './types/narrative-insight.interface';
export * from './types/narrative-trend.interface';
// Types
export * from './types/social-media.types';

export { FoldJournalRepository } from './lib/repositories/fold-journal.repository';
export type { FoldCursor, FoldReadOptions } from './lib/repositories/fold-journal.repository';
export {
  GlobalEventClosureModel,
  GlobalEventClosureSchema,
  GlobalEventFoldOutboxModel,
  GlobalEventFoldOutboxSchema,
  type GlobalEventClosureDoc,
  type GlobalEventFoldOutboxDoc,
  type GlobalEventFoldOutboxStatus,
} from './lib/schemas/global-event-history.schema';
export {
  FoldJournalCursorModel,
  FoldJournalCursorSchema,
  FoldJournalModel,
  type FoldJournalCursorDoc,
} from './lib/schemas/fold-journal.schema';

export { BaseRateRepository } from './lib/repositories/base-rate.repository';
export {
  MAX_PERSISTED_INVESTIGATION_BYTES,
  MAX_SIDECAR_BATCH_BYTES,
  MAX_SIDECAR_EVENT_BYTES,
  MAX_SIDECAR_HEARTBEAT_METRICS_BYTES,
  MAX_SIDECAR_METADATA_BYTES,
  MAX_SIDECAR_METADATA_NODES,
  MAX_SIDECAR_SEED_ENTITIES,
  SIDECAR_NODES_CONFIG,
  SidecarIngestService,
  sidecarEventItemSchema,
  sidecarEventsBatchSchema,
  sidecarEvidenceSeedItemSchema,
  sidecarEvidenceSeedsBatchSchema,
  sidecarGeoSchema,
  sidecarHeartbeatSchema,
  sidecarProvenanceInputSchema,
} from './lib/services/sidecar-ingest.service';
