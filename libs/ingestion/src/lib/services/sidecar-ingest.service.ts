import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { GlobalEvent } from '@veritas/analysis';
import {
  CORE_EVENT_CATEGORIES,
  canonicalizeSubstantiveMetadata,
  EVIDENCE_SEED_KINDS,
  MAX_INGESTED_AT_FUTURE_SKEW_MS,
  normalizeEventLifecycleMetadata,
  normalizeIsoTimestamp,
  OBSERVATION_TYPES,
  PRIVACY_SCOPES,
  type PrivacyScope,
  SIDECAR_INGEST_SCOPES,
  type SidecarCollectorGeo,
  type SidecarCollectorProvenance,
  type SidecarIngestScope,
  type SidecarNodeConfig,
  type SidecarNodeStatus,
  SOURCE_TIERS,
  type TelemetryProvenance,
} from '@veritas/shared/types';
import { createHash, timingSafeEqual } from 'crypto';
import { z } from 'zod';
import {
  MAX_EVENT_ID_BYTES,
  MAX_EVENT_LOCATION_COUNTRY_BYTES,
  MAX_EVENT_LOCATION_LABEL_BYTES,
  MAX_EVENT_LOCATION_REGION_BYTES,
  MAX_EVENT_SOURCE_BYTES,
  MAX_EVENT_TITLE_BYTES,
} from '../repositories/global-event.repository';
import {
  InvestigationPayloadTooLargeError,
  InvestigationRepository,
  measurePersistedBsonBytes,
  toPlainInvestigationDoc,
} from '../repositories/investigation.repository';
import type { EvidenceSeed } from '../schemas/investigation.schema';
import { InvestigationEvidenceService } from './investigation-evidence.service';

export const SIDECAR_NODES_CONFIG = Symbol.for('veritas.sidecar.nodesConfig');

const DEFAULT_EVENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_RATE_LIMIT_PER_MIN = 120;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const ONLINE_THRESHOLD_MS = 5 * 60 * 1000;
const REPLAY_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_REPLAY_KEYS = 50_000;
export const MAX_SIDECAR_METADATA_BYTES = 256 * 1024;
export const MAX_SIDECAR_METADATA_NODES = 20_000;
export const MAX_SIDECAR_BATCH_BYTES = 2 * 1024 * 1024;
export const MAX_SIDECAR_EVENT_BYTES = 260 * 1024;
export const MAX_SIDECAR_SEED_ENTITIES = 200;
export const MAX_PERSISTED_INVESTIGATION_BYTES = 12 * 1024 * 1024;
export const MAX_SIDECAR_HEARTBEAT_METRICS_BYTES = 64 * 1024;
const MAX_SIDECAR_METADATA_DEPTH = 12;
const MAX_SIDECAR_EVENT_ENVELOPE_NODES = 256;
const MAX_SIDECAR_SEED_ENVELOPE_NODES = MAX_SIDECAR_SEED_ENTITIES * 3 + 256;
const RESERVED_SIDECAR_KEYS = new Set([
  '_bsontype',
  'prototype',
  '__proto__',
  'constructor',
  ...Object.getOwnPropertyNames(Object.prototype),
]);

function measureSerializedUtf8Bytes(
  value: unknown,
  maxDepth: number,
  maxNodes = MAX_SIDECAR_METADATA_NODES,
): number | null {
  let nodes = 0;
  const seen = new WeakSet<object>();
  const checkDepth = (node: unknown, depth: number): boolean => {
    nodes += 1;
    if (nodes > maxNodes) return false;
    if (node === null || typeof node !== 'object') return true;
    if (depth > maxDepth) return false;
    if (seen.has(node)) return false;
    seen.add(node);
    try {
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i += 1) {
          if (!checkDepth(node[i], depth + 1)) return false;
        }
        return true;
      }
      const rec = node as Record<string, unknown>;
      for (const k in rec) {
        if (!Object.prototype.hasOwnProperty.call(rec, k)) continue;
        if (!checkDepth(rec[k], depth + 1)) return false;
      }
      return true;
    } finally {
      seen.delete(node);
    }
  };
  if (!checkDepth(value, 0)) return null;
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) return null;
    return Buffer.byteLength(serialized, 'utf8');
  } catch {
    return null;
  }
}

function containsInvalidBsonKey(value: unknown, maxDepth: number, depth = 0): boolean {
  if (!value || typeof value !== 'object' || value instanceof Date || depth > maxDepth) {
    return false;
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsInvalidBsonKey(item, maxDepth, depth + 1));
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (
      k.includes('\0') ||
      k.startsWith('$') ||
      RESERVED_SIDECAR_KEYS.has(k) ||
      containsInvalidBsonKey(v, maxDepth, depth + 1)
    ) {
      return true;
    }
  }
  return false;
}

function boundedSidecarMetadataSchema(maxBytes: number, maxDepth = MAX_SIDECAR_METADATA_DEPTH) {
  return z
    .unknown()
    .refine(
      (val): val is Record<string, unknown> => {
        if (!val || typeof val !== 'object' || Array.isArray(val) || val instanceof Date) {
          return false;
        }
        const proto = Object.getPrototypeOf(val);
        return proto === Object.prototype || proto === null;
      },
      { message: 'Expected plain metadata object' },
    )
    .refine(
      (val) => {
        const size = measureSerializedUtf8Bytes(val, maxDepth, MAX_SIDECAR_METADATA_NODES);
        return size !== null && size <= maxBytes;
      },
      {
        message: `Object must be JSON-serializable, nesting <= ${maxDepth}, structural nodes <= ${MAX_SIDECAR_METADATA_NODES}, and serialized UTF-8 size <= ${maxBytes} bytes`,
      },
    )
    .refine((val) => !containsInvalidBsonKey(val, maxDepth), {
      message:
        'Metadata contains unsupported or BSON-incompatible key (null byte, leading "$", or reserved property)',
    })
    .pipe(z.record(z.string(), z.unknown()));
}

const isoTimestampSchema = z
  .string()
  .min(1)
  .refine((value) => normalizeIsoTimestamp(value) !== null, {
    message: 'Must be a valid ISO-8601 timestamp',
  });

export const sidecarGeoSchema = z
  .object({
    lat: z.number().finite().min(-90).max(90),
    lng: z.number().finite().min(-180).max(180),
    label: z.string().trim().min(1).max(200).optional(),
    altitudeM: z.number().finite().optional(),
  })
  .strict();

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function containsLoneSurrogate(value: unknown, maxDepth: number, depth = 0): boolean {
  if (typeof value === 'string') return LONE_SURROGATE_RE.test(value);
  if (!value || typeof value !== 'object' || value instanceof Date || depth > maxDepth) {
    return false;
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsLoneSurrogate(item, maxDepth, depth + 1));
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (LONE_SURROGATE_RE.test(k) || containsLoneSurrogate(v, maxDepth, depth + 1)) {
      return true;
    }
  }
  return false;
}

export const sidecarProvenanceInputSchema = z
  .object({
    sourceTier: z.enum(SOURCE_TIERS).optional(),
    observationType: z.enum(OBSERVATION_TYPES).optional(),
    observedAt: isoTimestampSchema.optional(),
    ingestedAt: isoTimestampSchema.optional(),
    rawRef: z.string().trim().min(1).max(500).optional(),
    degradedMode: z.boolean().optional(),
    privacyScope: z.enum(PRIVACY_SCOPES).optional(),
  })
  .strict();

export const sidecarEventItemSchema = z
  .object({
    id: z.string().trim().min(1).max(200),
    source: z.string().trim().min(1).max(200).optional(),
    category: z.enum(CORE_EVENT_CATEGORIES),
    severity: z.enum(['low', 'medium', 'high', 'critical']),
    title: z.string().trim().min(1).max(500),
    description: z.string().max(4000).optional(),
    timestamp: isoTimestampSchema,
    location: z
      .object({
        lat: z.number().finite().min(-90).max(90),
        lng: z.number().finite().min(-180).max(180),
        label: z.string().trim().min(1).max(300),
        countryCode: z.string().trim().min(1).max(8).optional(),
        region: z.string().trim().min(1).max(100).optional(),
      })
      .strict(),
    magnitude: z.number().finite().min(0).max(1).optional(),
    metadata: boundedSidecarMetadataSchema(MAX_SIDECAR_METADATA_BYTES).optional(),
    expiresAt: isoTimestampSchema.optional(),
    privacyScope: z.enum(PRIVACY_SCOPES).optional(),
    collectorGeo: sidecarGeoSchema.optional(),
    provenance: sidecarProvenanceInputSchema.optional(),
    idempotencyKey: z.string().trim().min(1).max(200).optional(),
  })
  .strict()
  .superRefine((item, ctx) => {
    const byteChecks: Array<[string, string | undefined, number]> = [
      ['id', item.id, MAX_EVENT_ID_BYTES],
      ['source', item.source, MAX_EVENT_SOURCE_BYTES],
      ['title', item.title, MAX_EVENT_TITLE_BYTES],
      ['location.label', item.location.label, MAX_EVENT_LOCATION_LABEL_BYTES],
      ['location.region', item.location.region, MAX_EVENT_LOCATION_REGION_BYTES],
      ['location.countryCode', item.location.countryCode, MAX_EVENT_LOCATION_COUNTRY_BYTES],
    ];
    for (const [field, value, maxBytes] of byteChecks) {
      if (typeof value === 'string' && Buffer.byteLength(value, 'utf8') > maxBytes) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: field.split('.'),
          message: `Field ${field} exceeds maximum UTF-8 size of ${maxBytes} bytes`,
        });
      }
    }
    const totalBytes = measureSerializedUtf8Bytes(
      item,
      MAX_SIDECAR_METADATA_DEPTH + 4,
      MAX_SIDECAR_METADATA_NODES + MAX_SIDECAR_EVENT_ENVELOPE_NODES,
    );
    if (totalBytes === null || totalBytes > MAX_SIDECAR_EVENT_BYTES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Sidecar event item exceeds maximum serialized UTF-8 size of ${MAX_SIDECAR_EVENT_BYTES} bytes, structural node cap, or nesting depth`,
      });
    }
    if (containsLoneSurrogate(item, MAX_SIDECAR_METADATA_DEPTH + 4)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Payload contains ill-formed UTF-16 lone surrogate',
      });
    }
  });

export const sidecarEventsBatchSchema = z
  .object({
    batchId: z.string().trim().min(1).max(200).optional(),
    collectorGeo: sidecarGeoSchema.optional(),
    events: z.array(sidecarEventItemSchema).min(1).max(100),
  })
  .strict()
  .superRefine((batch, ctx) => {
    if (containsLoneSurrogate(batch.batchId, 1) || containsLoneSurrogate(batch.collectorGeo, 4)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Payload contains ill-formed UTF-16 lone surrogate',
      });
    }
    const wrapperBytes = measureSerializedUtf8Bytes(
      { ...batch, events: [] },
      4,
      MAX_SIDECAR_EVENT_ENVELOPE_NODES,
    );
    if (wrapperBytes === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Sidecar events batch exceeds maximum serialized UTF-8 size of ${MAX_SIDECAR_BATCH_BYTES} bytes`,
      });
      return;
    }
    let totalBatchBytes = wrapperBytes + Math.max(0, batch.events.length - 1);
    if (totalBatchBytes > MAX_SIDECAR_BATCH_BYTES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Sidecar events batch exceeds maximum serialized UTF-8 size of ${MAX_SIDECAR_BATCH_BYTES} bytes`,
      });
      return;
    }
    for (const item of batch.events) {
      const itemBytes = measureSerializedUtf8Bytes(
        item,
        MAX_SIDECAR_METADATA_DEPTH + 4,
        MAX_SIDECAR_METADATA_NODES + MAX_SIDECAR_EVENT_ENVELOPE_NODES,
      );
      if (itemBytes === null) {
        return;
      }
      totalBatchBytes += itemBytes;
      if (totalBatchBytes > MAX_SIDECAR_BATCH_BYTES) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Sidecar events batch exceeds maximum serialized UTF-8 size of ${MAX_SIDECAR_BATCH_BYTES} bytes`,
        });
        return;
      }
    }
  });

export const sidecarEvidenceSeedItemSchema = z
  .object({
    kind: z.enum(EVIDENCE_SEED_KINDS),
    value: z.string().trim().min(1).max(4000),
    label: z.string().max(300).optional(),
    notes: z.string().max(4000).nullable().optional(),
    metadata: boundedSidecarMetadataSchema(MAX_SIDECAR_METADATA_BYTES).optional(),
    extractedEntities: z
      .array(
        z
          .object({
            type: z.string().trim().min(1).max(100),
            value: z.string().trim().min(1).max(500),
          })
          .strict(),
      )
      .max(MAX_SIDECAR_SEED_ENTITIES)
      .optional(),
    privacyScope: z.enum(PRIVACY_SCOPES).optional(),
    collectorGeo: sidecarGeoSchema.optional(),
    provenance: sidecarProvenanceInputSchema.optional(),
    idempotencyKey: z.string().trim().min(1).max(200).optional(),
  })
  .strict()
  .superRefine((item, ctx) => {
    const totalBytes = measureSerializedUtf8Bytes(
      item,
      MAX_SIDECAR_METADATA_DEPTH + 4,
      MAX_SIDECAR_METADATA_NODES + MAX_SIDECAR_SEED_ENVELOPE_NODES,
    );
    if (totalBytes === null || totalBytes > MAX_SIDECAR_EVENT_BYTES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Sidecar evidence seed item exceeds maximum serialized UTF-8 size of ${MAX_SIDECAR_EVENT_BYTES} bytes, structural node cap, or nesting depth`,
      });
    }
    if (containsLoneSurrogate(item, MAX_SIDECAR_METADATA_DEPTH + 4)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Payload contains ill-formed UTF-16 lone surrogate',
      });
    }
  });

export const sidecarEvidenceSeedsBatchSchema = z
  .object({
    investigationId: z.string().trim().min(1).max(200),
    batchId: z.string().trim().min(1).max(200).optional(),
    collectorGeo: sidecarGeoSchema.optional(),
    seeds: z.array(sidecarEvidenceSeedItemSchema).min(1).max(50),
  })
  .strict()
  .superRefine((batch, ctx) => {
    if (
      containsLoneSurrogate(batch.investigationId, 1) ||
      containsLoneSurrogate(batch.batchId, 1) ||
      containsLoneSurrogate(batch.collectorGeo, 4)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Payload contains ill-formed UTF-16 lone surrogate',
      });
    }
    const wrapperBytes = measureSerializedUtf8Bytes(
      { ...batch, seeds: [] },
      4,
      MAX_SIDECAR_EVENT_ENVELOPE_NODES,
    );
    if (wrapperBytes === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Sidecar evidence seeds batch exceeds maximum serialized UTF-8 size of ${MAX_SIDECAR_BATCH_BYTES} bytes`,
      });
      return;
    }
    let totalBatchBytes = wrapperBytes + Math.max(0, batch.seeds.length - 1);
    if (totalBatchBytes > MAX_SIDECAR_BATCH_BYTES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Sidecar evidence seeds batch exceeds maximum serialized UTF-8 size of ${MAX_SIDECAR_BATCH_BYTES} bytes`,
      });
      return;
    }
    for (const item of batch.seeds) {
      const itemBytes = measureSerializedUtf8Bytes(
        item,
        MAX_SIDECAR_METADATA_DEPTH + 4,
        MAX_SIDECAR_METADATA_NODES + MAX_SIDECAR_SEED_ENVELOPE_NODES,
      );
      if (itemBytes === null) {
        return;
      }
      totalBatchBytes += itemBytes;
      if (totalBatchBytes > MAX_SIDECAR_BATCH_BYTES) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Sidecar evidence seeds batch exceeds maximum serialized UTF-8 size of ${MAX_SIDECAR_BATCH_BYTES} bytes`,
        });
        return;
      }
    }
  });

export const sidecarHeartbeatSchema = z
  .object({
    status: z.enum(['ok', 'degraded']).optional(),
    collectorGeo: sidecarGeoSchema.optional(),
    detail: z.string().trim().max(500).optional(),
    metrics: boundedSidecarMetadataSchema(MAX_SIDECAR_HEARTBEAT_METRICS_BYTES, 8).optional(),
  })
  .strict();

interface InternalSidecarNodeState {
  nodeId: string;
  tokenDigest: Buffer;
  name: string;
  collectorType: string;
  enabled: boolean;
  allowedScopes: SidecarIngestScope[];
  defaultPrivacyScope: PrivacyScope;
  collectorGeo?: SidecarCollectorGeo;
  rateLimitPerMinute: number;
  requestTimestamps: number[];
  lastSeenAt: number | null;
  lastHeartbeatAt: number | null;
  eventsIngested: number;
  seedsIngested: number;
  duplicatesSkipped: number;
  rateLimitedCount: number;
  detail?: string;
}

const VALID_SCOPE_SET = new Set<string>(SIDECAR_INGEST_SCOPES);
const VALID_PRIVACY_SET = new Set<string>(PRIVACY_SCOPES);

function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`)
    .join('; ');
}

function clonePlainObject(raw: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(JSON.stringify(raw));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    throw new BadRequestException('Metadata must be JSON-serializable');
  }
  return {};
}

@Injectable()
export class SidecarIngestService {
  private readonly logger = new Logger(SidecarIngestService.name);
  private readonly nodes = new Map<string, InternalSidecarNodeState>();
  private readonly replayKeys = new Map<string, number>();

  constructor(
    @Optional()
    private readonly investigationRepository?: InvestigationRepository,
    @Optional()
    private readonly investigationEvidenceService?: InvestigationEvidenceService,
    @Optional()
    @Inject(SIDECAR_NODES_CONFIG)
    injectedNodes?: SidecarNodeConfig[],
  ) {
    const rawConfigs = injectedNodes ?? this.parseNodesFromEnv();
    for (const cfg of rawConfigs) {
      this.registerNodeConfig(cfg);
    }
  }

  private parseNodesFromEnv(): SidecarNodeConfig[] {
    const raw = process.env['VERITAS_SIDECAR_NODES'];
    if (!raw || !raw.trim()) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        this.logger.warn('VERITAS_SIDECAR_NODES must be a JSON array');
        return [];
      }
      return parsed.filter((item): item is SidecarNodeConfig =>
        Boolean(item && typeof item === 'object'),
      );
    } catch (err) {
      this.logger.warn(
        `Failed to parse VERITAS_SIDECAR_NODES: ${err instanceof Error ? err.message : 'invalid JSON'}`,
      );
      return [];
    }
  }

  private registerNodeConfig(cfg: SidecarNodeConfig): void {
    const nodeId = typeof cfg.nodeId === 'string' ? cfg.nodeId.trim() : '';
    const token = typeof cfg.token === 'string' ? cfg.token.trim() : '';
    const collectorType = typeof cfg.collectorType === 'string' ? cfg.collectorType.trim() : '';
    if (!nodeId || !token || !collectorType) {
      this.logger.warn(
        'Skipping invalid sidecar node config (missing nodeId, token, or collectorType)',
      );
      return;
    }

    const allowedScopes = Array.isArray(cfg.allowedScopes)
      ? cfg.allowedScopes.filter((s): s is SidecarIngestScope => VALID_SCOPE_SET.has(s))
      : [...SIDECAR_INGEST_SCOPES];

    const defaultPrivacyScope: PrivacyScope =
      typeof cfg.defaultPrivacyScope === 'string' && VALID_PRIVACY_SET.has(cfg.defaultPrivacyScope)
        ? cfg.defaultPrivacyScope
        : 'local-only';

    const rateLimitPerMinute =
      typeof cfg.rateLimitPerMinute === 'number' &&
      Number.isFinite(cfg.rateLimitPerMinute) &&
      cfg.rateLimitPerMinute > 0
        ? Math.floor(cfg.rateLimitPerMinute)
        : DEFAULT_RATE_LIMIT_PER_MIN;

    let collectorGeo: SidecarCollectorGeo | undefined;
    if (cfg.collectorGeo) {
      const geoCheck = sidecarGeoSchema.safeParse(cfg.collectorGeo);
      if (geoCheck.success) collectorGeo = geoCheck.data;
    }

    this.nodes.set(nodeId, {
      nodeId,
      tokenDigest: sha256Digest(token),
      name: typeof cfg.name === 'string' && cfg.name.trim() ? cfg.name.trim() : nodeId,
      collectorType,
      enabled: cfg.enabled !== false,
      allowedScopes,
      defaultPrivacyScope,
      collectorGeo,
      rateLimitPerMinute,
      requestTimestamps: [],
      lastSeenAt: null,
      lastHeartbeatAt: null,
      eventsIngested: 0,
      seedsIngested: 0,
      duplicatesSkipped: 0,
      rateLimitedCount: 0,
    });
  }

  authenticateAndCheckRateLimit(
    authHeader: string | string[] | undefined,
    nodeIdHeader: string | string[] | undefined,
    requiredScope: SidecarIngestScope,
    nowMs = Date.now(),
  ): { nodeId: string; collectorType: string } {
    const rawAuth = typeof authHeader === 'string' ? authHeader.trim() : '';
    const bearerMatch = /^Bearer\s+(\S+)$/i.exec(rawAuth);
    const token = bearerMatch?.[1];
    if (!token) {
      throw new UnauthorizedException('Missing or invalid bearer token');
    }

    const presentedDigest = sha256Digest(token);
    const globalApiKey = process.env['VERITAS_API_KEY'];
    if (globalApiKey && timingSafeEqual(presentedDigest, sha256Digest(globalApiKey))) {
      throw new ForbiddenException('Global API key cannot be used for sidecar node ingest');
    }

    if (this.nodes.size === 0) {
      throw new ForbiddenException('No sidecar ingest nodes configured');
    }

    // Compare against all configured nodes without early short-circuit.
    let matched: InternalSidecarNodeState | null = null;
    for (const node of this.nodes.values()) {
      if (timingSafeEqual(presentedDigest, node.tokenDigest)) {
        matched = node;
      }
    }
    if (!matched) {
      throw new UnauthorizedException('Invalid sidecar node token');
    }

    const rawNodeHeader = typeof nodeIdHeader === 'string' ? nodeIdHeader.trim() : '';
    if (rawNodeHeader && rawNodeHeader !== matched.nodeId) {
      throw new ForbiddenException('Sidecar node ID mismatch');
    }

    if (!matched.enabled) {
      throw new ForbiddenException('Sidecar node is disabled');
    }

    if (!matched.allowedScopes.includes(requiredScope)) {
      throw new ForbiddenException(`Sidecar node not authorized for scope: ${requiredScope}`);
    }

    const windowStart = nowMs - RATE_LIMIT_WINDOW_MS;
    matched.requestTimestamps = matched.requestTimestamps.filter((ts) => ts > windowStart);
    if (matched.requestTimestamps.length >= matched.rateLimitPerMinute) {
      matched.rateLimitedCount += 1;
      throw new HttpException('Sidecar node rate limit exceeded', HttpStatus.TOO_MANY_REQUESTS);
    }

    matched.requestTimestamps.push(nowMs);
    matched.lastSeenAt = nowMs;
    return { nodeId: matched.nodeId, collectorType: matched.collectorType };
  }

  private getNodeOrThrow(nodeId: string): InternalSidecarNodeState {
    const node = this.nodes.get(nodeId);
    if (!node) {
      throw new UnauthorizedException('Unknown sidecar node');
    }
    return node;
  }

  private pruneReplayKeys(nowMs: number): void {
    const cutoff = nowMs - REPLAY_TTL_MS;
    for (const [key, ts] of this.replayKeys) {
      if (ts < cutoff) {
        this.replayKeys.delete(key);
      }
    }
    if (this.replayKeys.size > MAX_REPLAY_KEYS) {
      const overflow = this.replayKeys.size - MAX_REPLAY_KEYS;
      let removed = 0;
      for (const key of this.replayKeys.keys()) {
        this.replayKeys.delete(key);
        removed += 1;
        if (removed >= overflow) break;
      }
    }
  }

  private stampSidecarMetadata(
    incoming: Record<string, unknown> | undefined,
    stamp: SidecarCollectorProvenance,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> {
    const cloned = clonePlainObject(incoming);
    return {
      ...cloned,
      ...extra,
      collectorNodeId: stamp.collectorNodeId,
      collectorType: stamp.collectorType,
      ...(stamp.collectorGeo ? { collectorGeo: stamp.collectorGeo } : {}),
      privacyScope: stamp.privacyScope,
      sidecar: {
        collectorNodeId: stamp.collectorNodeId,
        collectorType: stamp.collectorType,
        ...(stamp.collectorGeo ? { collectorGeo: stamp.collectorGeo } : {}),
        privacyScope: stamp.privacyScope,
      },
    };
  }

  async ingestEvents(
    nodeId: string,
    rawBody: unknown,
    emitFn: (events: GlobalEvent[]) => Promise<{
      accepted: number;
      deduplicated: number;
      acceptedEventIds?: string[];
      failedEventIds?: string[];
      permanentFailedEventIds?: string[];
    }>,
  ): Promise<{ accepted: number; deduplicated: number; eventIds: string[] }> {
    const node = this.getNodeOrThrow(nodeId);
    const parsedResult = sidecarEventsBatchSchema.safeParse(rawBody);
    if (!parsedResult.success) {
      throw new BadRequestException(
        `Invalid events payload: ${formatZodIssues(parsedResult.error)}`,
      );
    }

    const batch = parsedResult.data;
    for (const item of batch.events) {
      const namespacedId = `sidecar:${node.nodeId}:${item.id}`;
      const effectiveSource = item.source ?? node.name;
      if (Buffer.byteLength(namespacedId, 'utf8') > MAX_EVENT_ID_BYTES) {
        throw new BadRequestException(
          `Namespaced sidecar event id exceeds maximum UTF-8 size of ${MAX_EVENT_ID_BYTES} bytes`,
        );
      }
      if (Buffer.byteLength(effectiveSource, 'utf8') > MAX_EVENT_SOURCE_BYTES) {
        throw new BadRequestException(
          `Sidecar event source exceeds maximum UTF-8 size of ${MAX_EVENT_SOURCE_BYTES} bytes`,
        );
      }
    }
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    this.pruneReplayKeys(nowMs);

    const batchKey = batch.batchId ? `${node.nodeId}:batch:events:${batch.batchId}` : null;
    if (batchKey && this.replayKeys.has(batchKey)) {
      node.duplicatesSkipped += batch.events.length;
      node.lastSeenAt = nowMs;
      return { accepted: 0, deduplicated: batch.events.length, eventIds: [] };
    }

    const eventsToEmit: GlobalEvent[] = [];
    const pendingExplicitKeys: Array<{ eventId: string; itemKey: string }> = [];
    const pendingExplicitKeySet = new Set<string>();
    const batchLatestImplicitHash = new Map<string, string>();
    let replayDeduped = 0;

    for (const item of batch.events) {
      const collectorGeo = item.collectorGeo ?? batch.collectorGeo ?? node.collectorGeo;
      const privacyScope: PrivacyScope =
        item.privacyScope ??
        item.provenance?.privacyScope ??
        node.defaultPrivacyScope ??
        'local-only';
      const source = item.source ?? node.name;
      const canonicalTimestamp = normalizeIsoTimestamp(item.timestamp) ?? nowIso;
      const canonicalExpiresAt =
        (item.expiresAt ? normalizeIsoTimestamp(item.expiresAt) : null) ??
        new Date(nowMs + DEFAULT_EVENT_TTL_MS).toISOString();
      const observedAt =
        (item.provenance?.observedAt ? normalizeIsoTimestamp(item.provenance.observedAt) : null) ??
        canonicalTimestamp;
      const collectorIngestedAt = item.provenance?.ingestedAt
        ? normalizeIsoTimestamp(item.provenance.ingestedAt)
        : null;
      const namespacedId = `sidecar:${node.nodeId}:${item.id}`;

      const contentHash = sha256Hex(
        JSON.stringify({
          id: item.id,
          source,
          category: item.category,
          severity: item.severity,
          title: item.title,
          description: item.description ?? null,
          timestamp: canonicalTimestamp,
          expiresAt: canonicalExpiresAt,
          magnitude: item.magnitude ?? null,
          location: item.location,
          privacyScope,
          collectorGeo: collectorGeo ?? null,
          observedAt,
          collectorIngestedAt: collectorIngestedAt ?? null,
          provenance: item.provenance ?? null,
          metadata: canonicalizeSubstantiveMetadata(item.metadata ?? {}),
        }),
      ).slice(0, 24);
      const implicitKey = `${node.nodeId}:event:${item.id}`;
      let explicitItemKey: string | null = null;
      if (item.idempotencyKey) {
        explicitItemKey = `${node.nodeId}:event:${item.idempotencyKey}`;
        if (this.replayKeys.has(explicitItemKey) || pendingExplicitKeySet.has(explicitItemKey)) {
          replayDeduped += 1;
          continue;
        }
      } else if (batchLatestImplicitHash.get(implicitKey) === contentHash) {
        replayDeduped += 1;
        continue;
      }

      const ingestedAt = nowIso;

      const provenance: TelemetryProvenance = {
        sourceTier: item.provenance?.sourceTier ?? 'tier-2',
        observationType: item.provenance?.observationType ?? 'sensor',
        observedAt,
        ingestedAt,
        degradedMode: item.provenance?.degradedMode ?? false,
        privacyScope,
        ...(item.provenance?.rawRef ? { rawRef: item.provenance.rawRef } : {}),
      };

      const stamp: SidecarCollectorProvenance = {
        collectorNodeId: node.nodeId,
        collectorType: node.collectorType,
        collectorGeo,
        privacyScope,
      };

      eventsToEmit.push({
        id: namespacedId,
        source,
        category: item.category,
        severity: item.severity,
        title: item.title,
        description: item.description?.trim() || `${source}: ${item.title}`,
        timestamp: canonicalTimestamp,
        location: item.location,
        magnitude: item.magnitude ?? 0.5,
        metadata: normalizeEventLifecycleMetadata(
          canonicalTimestamp,
          this.stampSidecarMetadata(item.metadata, stamp, {
            sourceEventId: item.id,
            ...(collectorIngestedAt ? { collectorIngestedAt } : {}),
          }),
          nowMs + MAX_INGESTED_AT_FUTURE_SKEW_MS,
        ),
        expiresAt: canonicalExpiresAt,
        provenance,
      });
      if (explicitItemKey) {
        pendingExplicitKeys.push({ eventId: namespacedId, itemKey: explicitItemKey });
        pendingExplicitKeySet.add(explicitItemKey);
      }
      batchLatestImplicitHash.set(implicitKey, contentHash);
    }

    const emitResult =
      eventsToEmit.length > 0 ? await emitFn(eventsToEmit) : { accepted: 0, deduplicated: 0 };

    const permanentFailedIdSet = new Set(emitResult.permanentFailedEventIds ?? []);
    const rawFailedIdSet = new Set(emitResult.failedEventIds ?? []);
    const transientFailedIdSet = new Set<string>();
    for (const id of rawFailedIdSet) {
      if (!permanentFailedIdSet.has(id)) {
        transientFailedIdSet.add(id);
      }
    }
    const allFailedIdSet = new Set<string>([...transientFailedIdSet, ...permanentFailedIdSet]);
    const emittedIdSet = new Set(eventsToEmit.map((ev) => ev.id));
    const matchedFailedCount = Array.from(allFailedIdSet).filter((id) =>
      emittedIdSet.has(id),
    ).length;
    const accountedCount = emitResult.accepted + emitResult.deduplicated + matchedFailedCount;
    const unaccountedFailure = accountedCount < eventsToEmit.length;
    if (allFailedIdSet.size > 0 || unaccountedFailure) {
      if (!unaccountedFailure) {
        for (const pending of pendingExplicitKeys) {
          if (!allFailedIdSet.has(pending.eventId)) {
            this.replayKeys.set(pending.itemKey, nowMs);
          }
        }
        node.eventsIngested += emitResult.accepted;
        node.duplicatesSkipped += replayDeduped + emitResult.deduplicated;
        node.lastSeenAt = nowMs;
      }
      if (transientFailedIdSet.size > 0 || unaccountedFailure) {
        const unaccountedCount = Math.max(0, eventsToEmit.length - accountedCount);
        throw new ServiceUnavailableException({
          message: `Failed to persist ${transientFailedIdSet.size + unaccountedCount || eventsToEmit.length} sidecar event(s); retry required`,
          failedEventIds: Array.from(transientFailedIdSet),
          ...(permanentFailedIdSet.size > 0
            ? { permanentFailedEventIds: Array.from(permanentFailedIdSet) }
            : {}),
        });
      }
      throw new BadRequestException({
        message: `Rejected ${permanentFailedIdSet.size} invalid sidecar event(s)`,
        permanentFailedEventIds: Array.from(permanentFailedIdSet),
      });
    }

    for (const pending of pendingExplicitKeys) {
      this.replayKeys.set(pending.itemKey, nowMs);
    }
    if (batchKey) {
      this.replayKeys.set(batchKey, nowMs);
    }

    const totalDeduped = replayDeduped + emitResult.deduplicated;
    node.eventsIngested += emitResult.accepted;
    node.duplicatesSkipped += totalDeduped;
    node.lastSeenAt = nowMs;

    return {
      accepted: emitResult.accepted,
      deduplicated: totalDeduped,
      eventIds: Array.isArray(emitResult.acceptedEventIds)
        ? emitResult.acceptedEventIds
        : emitResult.accepted > 0
          ? eventsToEmit.map((ev) => ev.id)
          : [],
    };
  }

  async ingestEvidenceSeeds(
    nodeId: string,
    rawBody: unknown,
  ): Promise<{
    investigationId: string;
    accepted: number;
    deduplicated: number;
    seedIds: string[];
  }> {
    const node = this.getNodeOrThrow(nodeId);
    const parsedResult = sidecarEvidenceSeedsBatchSchema.safeParse(rawBody);
    if (!parsedResult.success) {
      throw new BadRequestException(
        `Invalid evidence-seeds payload: ${formatZodIssues(parsedResult.error)}`,
      );
    }

    if (!this.investigationRepository || !this.investigationEvidenceService) {
      throw new ServiceUnavailableException('Investigation evidence ingestion is unavailable');
    }

    const batch = parsedResult.data;
    const investigation = await this.investigationRepository.findById(batch.investigationId);
    if (!investigation) {
      throw new NotFoundException(`Investigation not found: ${batch.investigationId}`);
    }

    const nowMs = Date.now();
    const now = new Date(nowMs);
    const nowIso = now.toISOString();
    this.pruneReplayKeys(nowMs);

    const batchKey = batch.batchId
      ? `${node.nodeId}:batch:evidence-seeds:${batch.investigationId}:${batch.batchId}`
      : null;
    if (batchKey && this.replayKeys.has(batchKey)) {
      node.duplicatesSkipped += batch.seeds.length;
      node.lastSeenAt = nowMs;
      return {
        investigationId: batch.investigationId,
        accepted: 0,
        deduplicated: batch.seeds.length,
        seedIds: [],
      };
    }

    let accepted = 0;
    let deduplicated = 0;
    const seedIds: string[] = [];
    const seenInBatch = new Set<string>();
    const plainInv = toPlainInvestigationDoc(investigation);
    if (!plainInv || measurePersistedBsonBytes(plainInv) === null) {
      throw new BadRequestException(
        `Unable to measure persisted BSON size for investigation ${batch.investigationId}`,
      );
    }
    const previewSeeds: unknown[] = Array.isArray(plainInv['evidenceSeeds'])
      ? [...(plainInv['evidenceSeeds'] as unknown[])]
      : [];
    const persistedSeedIds = new Set<string>();
    for (const existingSeed of previewSeeds) {
      if (
        existingSeed &&
        typeof existingSeed === 'object' &&
        typeof (existingSeed as { id?: unknown }).id === 'string'
      ) {
        persistedSeedIds.add((existingSeed as { id: string }).id);
      }
    }

    for (const item of batch.seeds) {
      const dedupSuffix = item.idempotencyKey ?? sha256Hex(`${item.kind}|${item.value.trim()}`);
      const itemKey = `${node.nodeId}:seed:${batch.investigationId}:${dedupSuffix}`;
      if (this.replayKeys.has(itemKey) || seenInBatch.has(itemKey)) {
        deduplicated += 1;
        continue;
      }
      seenInBatch.add(itemKey);

      const collectorGeo = item.collectorGeo ?? batch.collectorGeo ?? node.collectorGeo;
      const privacyScope: PrivacyScope =
        item.privacyScope ??
        item.provenance?.privacyScope ??
        node.defaultPrivacyScope ??
        'local-only';
      const observedAt =
        (item.provenance?.observedAt ? normalizeIsoTimestamp(item.provenance.observedAt) : null) ??
        nowIso;
      const collectorIngestedAt = item.provenance?.ingestedAt
        ? normalizeIsoTimestamp(item.provenance.ingestedAt)
        : null;
      const ingestedAt = nowIso;

      const provenance: TelemetryProvenance = {
        sourceTier: item.provenance?.sourceTier ?? 'tier-2',
        observationType: item.provenance?.observationType ?? 'sensor',
        observedAt,
        ingestedAt,
        degradedMode: item.provenance?.degradedMode ?? false,
        privacyScope,
        ...(item.provenance?.rawRef ? { rawRef: item.provenance.rawRef } : {}),
      };

      const stamp: SidecarCollectorProvenance = {
        collectorNodeId: node.nodeId,
        collectorType: node.collectorType,
        collectorGeo,
        privacyScope,
      };

      const seedHash = sha256Hex(itemKey);
      const seedId = `${seedHash.slice(0, 8)}-${seedHash.slice(8, 12)}-5${seedHash.slice(13, 16)}-8${seedHash.slice(17, 20)}-${seedHash.slice(20, 32)}`;
      if (persistedSeedIds.has(seedId)) {
        this.replayKeys.set(itemKey, nowMs);
        deduplicated += 1;
        continue;
      }
      const prepared = await this.investigationEvidenceService.prepareSeed({
        id: seedId,
        kind: item.kind,
        value: item.value,
        label: item.label?.trim() ?? '',
        status: 'pending',
        notes: item.notes ?? null,
        metadata: this.stampSidecarMetadata(
          item.metadata,
          stamp,
          collectorIngestedAt && collectorIngestedAt !== nowIso ? { collectorIngestedAt } : {},
        ),
        extractedEntities: item.extractedEntities ?? [],
        provenance,
        createdAt: now,
        updatedAt: now,
      } satisfies EvidenceSeed);

      const nextCandidateBytes = measurePersistedBsonBytes({
        ...plainInv,
        evidenceSeeds: [...previewSeeds, prepared],
      });
      if (nextCandidateBytes === null) {
        throw new BadRequestException(
          `Unable to measure persisted BSON size for investigation ${batch.investigationId}`,
        );
      }
      if (nextCandidateBytes > MAX_PERSISTED_INVESTIGATION_BYTES) {
        throw new BadRequestException(
          `Investigation ${batch.investigationId} would exceed maximum persisted size of ${MAX_PERSISTED_INVESTIGATION_BYTES} bytes`,
        );
      }
      let alreadyPersisted = false;
      try {
        await this.investigationRepository.addEvidenceSeed(batch.investigationId, prepared, {
          maxPersistedBsonBytes: MAX_PERSISTED_INVESTIGATION_BYTES,
          onAlreadyPresent: () => {
            alreadyPersisted = true;
          },
        });
      } catch (err) {
        if (err instanceof InvestigationPayloadTooLargeError) {
          throw new BadRequestException(err.message);
        }
        throw err;
      }
      this.replayKeys.set(itemKey, nowMs);
      persistedSeedIds.add(prepared.id);
      if (alreadyPersisted) {
        deduplicated += 1;
      } else {
        previewSeeds.push(prepared);
        accepted += 1;
        seedIds.push(prepared.id);
      }
    }

    if (batchKey) {
      this.replayKeys.set(batchKey, nowMs);
    }

    node.seedsIngested += accepted;
    node.duplicatesSkipped += deduplicated;
    node.lastSeenAt = nowMs;

    return { investigationId: batch.investigationId, accepted, deduplicated, seedIds };
  }

  recordHeartbeat(nodeId: string, rawBody: unknown): SidecarNodeStatus {
    const node = this.getNodeOrThrow(nodeId);
    const parsedResult = sidecarHeartbeatSchema.safeParse(rawBody ?? {});
    if (!parsedResult.success) {
      throw new BadRequestException(
        `Invalid heartbeat payload: ${formatZodIssues(parsedResult.error)}`,
      );
    }

    const nowMs = Date.now();
    const hb = parsedResult.data;
    node.lastSeenAt = nowMs;
    node.lastHeartbeatAt = nowMs;
    if (hb.collectorGeo) {
      node.collectorGeo = hb.collectorGeo;
    }
    if (hb.detail !== undefined) {
      node.detail = hb.detail;
    } else if (hb.status === 'degraded') {
      node.detail = 'degraded';
    } else if (hb.status === 'ok') {
      node.detail = undefined;
    }

    return this.toNodeStatus(node, nowMs);
  }

  getNodeStatuses(nowMs = Date.now()): SidecarNodeStatus[] {
    return Array.from(this.nodes.values())
      .sort((a, b) => a.nodeId.localeCompare(b.nodeId))
      .map((node) => this.toNodeStatus(node, nowMs));
  }

  private toNodeStatus(node: InternalSidecarNodeState, nowMs: number): SidecarNodeStatus {
    let status: SidecarNodeStatus['status'];
    if (!node.enabled) {
      status = 'disabled';
    } else if (node.lastSeenAt === null) {
      status = 'offline';
    } else if (nowMs - node.lastSeenAt <= ONLINE_THRESHOLD_MS) {
      status = 'online';
    } else {
      status = 'stale';
    }

    return {
      nodeId: node.nodeId,
      name: node.name,
      collectorType: node.collectorType,
      enabled: node.enabled,
      status,
      allowedScopes: [...node.allowedScopes],
      defaultPrivacyScope: node.defaultPrivacyScope,
      ...(node.collectorGeo ? { collectorGeo: node.collectorGeo } : {}),
      lastSeenAt: node.lastSeenAt !== null ? new Date(node.lastSeenAt).toISOString() : null,
      lastHeartbeatAt:
        node.lastHeartbeatAt !== null ? new Date(node.lastHeartbeatAt).toISOString() : null,
      eventsIngested: node.eventsIngested,
      seedsIngested: node.seedsIngested,
      duplicatesSkipped: node.duplicatesSkipped,
      rateLimitedCount: node.rateLimitedCount,
      ...(node.detail ? { detail: node.detail } : {}),
    };
  }
}
