import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { DatabaseService, Repository } from '@veritas/database';
import { mongo } from 'mongoose';
import {
  EvidenceSeed,
  Investigation,
  InvestigationModel,
  InvestigationSettings,
  Snapshot,
  SnapshotModel,
  SnapshotSummary,
} from '../schemas/investigation.schema';

export const DEFAULT_MAX_PERSISTED_INVESTIGATION_BYTES = 12 * 1024 * 1024;
const HARD_MAX_PERSISTED_INVESTIGATION_BYTES = 15 * 1024 * 1024;
const MAX_CAS_ATTEMPTS = 20;
const MAX_CAS_BACKOFF_MS = 40;
const MAX_SMALL_METADATA_PATCH_BYTES = 2048;
const SMALL_METADATA_PATCH_KEYS = new Set([
  'name',
  'status',
  'linkedProjectDossierId',
  'lastScanId',
  'lastSnapshotId',
  'settings',
]);

function isBoundedSmallMetadataPatch(patch: Partial<Investigation>): boolean {
  const keys = Object.keys(patch);
  if (keys.length === 0) return false;
  for (const key of keys) {
    if (!SMALL_METADATA_PATCH_KEYS.has(key)) return false;
  }
  try {
    const serialized = JSON.stringify(patch);
    return (
      typeof serialized === 'string' &&
      Buffer.byteLength(serialized, 'utf8') <= MAX_SMALL_METADATA_PATCH_BYTES
    );
  } catch {
    return false;
  }
}

export class InvestigationPayloadTooLargeError extends Error {
  readonly isPermanentValidationError = true;

  constructor(
    readonly investigationId: string,
    readonly measuredBytes: number,
    readonly maxBytes: number,
    detail?: string,
  ) {
    super(
      detail
        ? `Investigation ${investigationId}: ${detail}`
        : `Investigation ${investigationId} would exceed maximum persisted BSON size (${measuredBytes} > ${maxBytes} bytes)`,
    );
    this.name = 'InvestigationPayloadTooLargeError';
  }
}

export class InvestigationConcurrentModificationError extends Error {
  readonly isRetryableConflict = true;

  constructor(readonly investigationId: string, action = 'updating') {
    super(
      `Concurrent modification conflict ${action} investigation ${investigationId}; retry required`,
    );
    this.name = 'InvestigationConcurrentModificationError';
  }
}

export class InvestigationNotFoundError extends Error {
  constructor(readonly investigationId: string) {
    super(`Investigation not found: ${investigationId}`);
    this.name = 'InvestigationNotFoundError';
  }
}

export function toPlainInvestigationDoc(doc: unknown): Record<string, unknown> | null {
  if (!doc || typeof doc !== 'object') return null;
  try {
    const maybeMongoose = doc as {
      toObject?: (opts?: Record<string, unknown>) => unknown;
    };
    const plain =
      typeof maybeMongoose.toObject === 'function'
        ? maybeMongoose.toObject({
            depopulate: true,
            virtuals: false,
            versionKey: true,
            minimize: false,
          })
        : doc;
    if (!plain || typeof plain !== 'object' || Array.isArray(plain)) {
      return null;
    }
    return plain as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function measurePersistedBsonBytes(doc: unknown): number | null {
  const plain = toPlainInvestigationDoc(doc);
  if (!plain) return null;
  try {
    return mongo.BSON.calculateObjectSize(plain);
  } catch {
    return null;
  }
}

/**
 * Repository for managing investigations and their snapshots.
 * Uses MongoDB via DatabaseService following the same pattern as MongoNarrativeRepository.
 * Initializes in onModuleInit to ensure DatabaseService is connected first.
 */
@Injectable()
export class InvestigationRepository implements OnModuleInit {
  private readonly logger = new Logger(InvestigationRepository.name);
  private investigationRepo!: Repository<Investigation>;
  private snapshotRepo!: Repository<Snapshot>;
  private initialized = false;

  constructor(private readonly databaseService: DatabaseService) {}

  async onModuleInit() {
    this.initializeRepositories();
  }

  private initializeRepositories() {
    try {
      try {
        this.databaseService.registerModel('Investigation', InvestigationModel);
        this.databaseService.registerModel('Snapshot', SnapshotModel);
        this.logger.debug('Successfully registered Investigation models with database service');
      } catch (error) {
        this.logger.warn('Models already registered or error registering models', error);
      }

      this.investigationRepo = this.databaseService.getRepository<Investigation>('Investigation');
      this.snapshotRepo = this.databaseService.getRepository<Snapshot>('Snapshot');

      this.initialized = true;
      this.logger.log('Investigation repository initialized');
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Failed to initialize repositories: ${err.message}`, err.stack);
      // Don't throw — let the app start, repository methods will fail gracefully
    }
  }

  private ensureInitialized() {
    if (!this.initialized) {
      try {
        this.initializeRepositories();
      } catch (err) {
        this.logger.warn(`Failed to initialize: ${err}`);
      }
    }
    if (!this.initialized) {
      throw new Error('InvestigationRepository not initialized — is MongoDB connected?');
    }
  }

  /**
   * Find an existing investigation by query, or create a new one.
   * This is the primary entry point when a search is executed.
   */
  async findOrCreateByQuery(
    query: string,
    settings?: Partial<InvestigationSettings>,
  ): Promise<Investigation> {
    this.ensureInitialized();
    try {
      const existing = await this.investigationRepo.findOne({
        query,
      });

      if (existing) {
        this.logger.debug(`Found existing investigation for query: "${query}"`);
        return existing;
      }

      const investigation = await this.investigationRepo.create({
        query,
        name: query,
        status: 'active',
        settings: {
          platforms: settings?.platforms ?? [],
          timeRange: settings?.timeRange ?? '7d',
          limit: settings?.limit ?? 50,
          searchMode: settings?.searchMode ?? 'topic',
        },
        lastSnapshotId: null,
        lastScanId: null,
        linkedProjectDossierId: null,
        evidenceSeeds: [],
      } as Partial<Investigation>);

      this.logger.log(`Created new investigation for query: "${query}"`);
      return investigation;
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Error in findOrCreateByQuery: ${err.message}`, err.stack);
      throw error;
    }
  }

  /**
   * Create a new investigation container with an explicit case title.
   */
  async createInvestigation(params: {
    query: string;
    name?: string;
    settings?: Partial<InvestigationSettings>;
  }): Promise<Investigation> {
    this.ensureInitialized();
    const query = params.query.trim();
    const name = params.name?.trim() || query;

    try {
      const investigation = await this.investigationRepo.create({
        query,
        name,
        status: 'active',
        settings: {
          platforms: params.settings?.platforms ?? [],
          timeRange: params.settings?.timeRange ?? '7d',
          limit: params.settings?.limit ?? 50,
        },
        lastSnapshotId: null,
        lastScanId: null,
        linkedProjectDossierId: null,
        evidenceSeeds: [],
      } as Partial<Investigation>);

      this.logger.log(`Created new investigation "${name}" for query: "${query}"`);
      return investigation;
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Error in createInvestigation: ${err.message}`, err.stack);
      throw error;
    }
  }

  /**
   * List all investigations, sorted by most recently updated.
   */
  async findAll(options?: {
    status?: string;
    limit?: number;
    skip?: number;
  }): Promise<Investigation[]> {
    this.ensureInitialized();
    try {
      const filter: Record<string, unknown> = {};
      if (options?.status) {
        filter['status'] = options.status;
      }

      return await this.investigationRepo.find(filter, {
        limit: options?.limit,
        skip: options?.skip,
        sort: { updatedAt: -1 },
      });
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Error in findAll: ${err.message}`, err.stack);
      throw error;
    }
  }

  /**
   * Find a single investigation by its ID.
   */
  async findById(id: string): Promise<Investigation | null> {
    this.ensureInitialized();
    try {
      return await this.investigationRepo.findById(id);
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Error in findById: ${err.message}`, err.stack);
      throw error;
    }
  }

  /**
   * Batch-load investigations by ID in one query (avoids N+1 lookups).
   */
  async findByIds(ids: string[]): Promise<Investigation[]> {
    this.ensureInitialized();
    if (ids.length === 0) return [];
    try {
      return await this.investigationRepo.find({ _id: { $in: ids } } as Record<string, unknown>);
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Error in findByIds: ${err.message}`, err.stack);
      throw error;
    }
  }

  private async updateVersionedChecked(
    id: string,
    patch: Partial<Investigation>,
    maxPersistedBsonBytes?: number,
    options?: { allowSmallMetadataOverSoftCap?: boolean },
  ): Promise<Investigation | null> {
    const sanitizedPatch = { ...(patch as Record<string, unknown>) };
    delete sanitizedPatch['__v'];
    delete sanitizedPatch['_id'];
    delete sanitizedPatch['id'];
    delete sanitizedPatch['updatedAt'];
    delete sanitizedPatch['createdAt'];
    const cleanPatch = sanitizedPatch as Partial<Investigation>;
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
      const existing = await this.findById(id);
      if (!existing) {
        return null;
      }
      const plain = toPlainInvestigationDoc(existing);
      if (maxPersistedBsonBytes !== undefined && !plain) {
        throw new InvestigationPayloadTooLargeError(
          id,
          -1,
          maxPersistedBsonBytes,
          'Unable to normalize persisted investigation document for BSON sizing',
        );
      }
      const baseDoc = plain ?? (existing as unknown as Record<string, unknown>);
      if (maxPersistedBsonBytes !== undefined) {
        const currentBytes = measurePersistedBsonBytes(baseDoc);
        const candidateBytes = measurePersistedBsonBytes({ ...baseDoc, ...cleanPatch });
        if (currentBytes === null || candidateBytes === null) {
          throw new InvestigationPayloadTooLargeError(
            id,
            -1,
            maxPersistedBsonBytes,
            'Unable to measure persisted BSON size',
          );
        }
        if (candidateBytes > maxPersistedBsonBytes) {
          const isNonGrowing = candidateBytes <= currentBytes;
          const isAllowedSmallMetadata =
            options?.allowSmallMetadataOverSoftCap === true &&
            isBoundedSmallMetadataPatch(cleanPatch) &&
            candidateBytes <= HARD_MAX_PERSISTED_INVESTIGATION_BYTES;
          if (!isNonGrowing && !isAllowedSmallMetadata) {
            throw new InvestigationPayloadTooLargeError(
              id,
              candidateBytes,
              maxPersistedBsonBytes,
            );
          }
        }
      }
      if (typeof this.investigationRepo.updateMany === 'function') {
        const rawVersion = baseDoc['__v'];
        const prevUpdatedAt = baseDoc['updatedAt'] instanceof Date ? baseDoc['updatedAt'] : null;
        const nextUpdatedAt = new Date(
          Math.max(Date.now(), (prevUpdatedAt ? prevUpdatedAt.getTime() : 0) + 1),
        );
        const condFilter: Record<string, unknown> = {
          _id: baseDoc['_id'] ?? id,
          __v: typeof rawVersion === 'number' ? rawVersion : null,
        };
        const modified = await this.investigationRepo.updateMany(
          condFilter as Record<string, unknown>,
          {
            $set: { ...cleanPatch, updatedAt: nextUpdatedAt },
            $inc: { __v: 1 },
          } as unknown as Partial<Investigation>,
        );
        if (typeof modified !== 'number') {
          return this.investigationRepo.updateById(id, cleanPatch);
        }
        if (modified === 1) {
          try {
            const fresh = await this.findById(id);
            if (fresh) return fresh;
          } catch (readErr) {
            this.logger.warn(
              `Readback after update failed for investigation ${id}: ${String(readErr)}`,
            );
          }
          return {
            ...baseDoc,
            ...cleanPatch,
            __v: typeof rawVersion === 'number' ? rawVersion + 1 : 1,
            updatedAt: nextUpdatedAt,
          } as unknown as Investigation;
        }
        if (attempt + 1 < MAX_CAS_ATTEMPTS) {
          await this.sleepCasBackoff(attempt);
        }
        continue;
      }
      return this.investigationRepo.updateById(id, cleanPatch);
    }
    throw new InvestigationConcurrentModificationError(id, 'updating');
  }

  /**
   * Update an investigation (name, status, settings, etc.).
   */
  async update(
    id: string,
    data: Partial<Investigation>,
    options?: { maxPersistedBsonBytes?: number },
  ): Promise<Investigation> {
    this.ensureInitialized();
    try {
      const updated = await this.updateVersionedChecked(
        id,
        data,
        options?.maxPersistedBsonBytes ?? DEFAULT_MAX_PERSISTED_INVESTIGATION_BYTES,
        { allowSmallMetadataOverSoftCap: options?.maxPersistedBsonBytes === undefined },
      );
      if (!updated) {
        throw new InvestigationNotFoundError(id);
      }
      this.logger.debug(`Updated investigation: ${id}`);
      return updated;
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Error in update: ${err.message}`, err.stack);
      throw error;
    }
  }

  /**
   * Save UI session state for an investigation (centerMode, selections, panel widths).
   */
  async saveSessionState(
    id: string,
    sessionState: Record<string, unknown>,
    options?: { maxPersistedBsonBytes?: number },
  ): Promise<void> {
    this.ensureInitialized();
    try {
      const updated = await this.updateVersionedChecked(
        id,
        { sessionState } as Partial<Investigation>,
        options?.maxPersistedBsonBytes ?? DEFAULT_MAX_PERSISTED_INVESTIGATION_BYTES,
        { allowSmallMetadataOverSoftCap: options?.maxPersistedBsonBytes === undefined },
      );
      if (!updated) {
        throw new InvestigationNotFoundError(id);
      }
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Error saving session state: ${err.message}`);
      throw error;
    }
  }

  /**
   * Persist the most recent scan for an investigation so the UI can reopen it exactly.
   */
  async setLastScanId(id: string, scanId: string): Promise<void> {
    this.ensureInitialized();
    try {
      const updated = await this.updateVersionedChecked(
        id,
        { lastScanId: scanId } as Partial<Investigation>,
        undefined,
      );
      if (!updated) {
        throw new InvestigationNotFoundError(id);
      }
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Error setting lastScanId: ${err.message}`, err.stack);
      throw error;
    }
  }

  /**
   * Append a new evidence seed to an investigation using optimistic version CAS
   * and optional persisted BSON size enforcement.
   */
  async addEvidenceSeed(
    id: string,
    seed: EvidenceSeed,
    options?: { maxPersistedBsonBytes?: number; onAlreadyPresent?: () => void },
  ): Promise<Investigation> {
    this.ensureInitialized();
    const hasExplicitMaxBytes = options?.maxPersistedBsonBytes !== undefined;
    const maxBytes = options?.maxPersistedBsonBytes ?? DEFAULT_MAX_PERSISTED_INVESTIGATION_BYTES;
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
      const investigation = await this.findById(id);
      if (!investigation) {
        throw new InvestigationNotFoundError(id);
      }
      const plain = toPlainInvestigationDoc(investigation);
      if (!plain) {
        throw new InvestigationPayloadTooLargeError(
          id,
          -1,
          maxBytes,
          'Unable to normalize persisted investigation document for BSON sizing',
        );
      }
      const baseDoc = plain;
      const prevSeeds = Array.isArray(baseDoc['evidenceSeeds'])
        ? (baseDoc['evidenceSeeds'] as unknown[])
        : [];
      if (
        prevSeeds.some(
          (s) => s && typeof s === 'object' && (s as { id?: unknown }).id === seed.id,
        )
      ) {
        options?.onAlreadyPresent?.();
        return investigation;
      }
      const nextSeeds = [...prevSeeds, seed];

      const candidateBytes = measurePersistedBsonBytes({
        ...baseDoc,
        evidenceSeeds: nextSeeds,
      });
      if (candidateBytes === null) {
        throw new InvestigationPayloadTooLargeError(
          id,
          -1,
          maxBytes,
          'Unable to measure persisted BSON size',
        );
      }
      if (candidateBytes > maxBytes) {
        throw new InvestigationPayloadTooLargeError(id, candidateBytes, maxBytes);
      }

      if (typeof this.investigationRepo.updateMany === 'function') {
        const rawVersion = baseDoc['__v'];
        const prevUpdatedAt = baseDoc['updatedAt'] instanceof Date ? baseDoc['updatedAt'] : null;
        const nextUpdatedAt = new Date(
          Math.max(Date.now(), (prevUpdatedAt ? prevUpdatedAt.getTime() : 0) + 1),
        );
        const condFilter: Record<string, unknown> =
          prevSeeds.length === 0
            ? {
                _id: baseDoc['_id'] ?? id,
                __v: typeof rawVersion === 'number' ? rawVersion : null,
                $or: [
                  { evidenceSeeds: { $size: 0 } },
                  { evidenceSeeds: { $exists: false } },
                  { evidenceSeeds: null },
                ],
                'evidenceSeeds.id': { $ne: seed.id },
              }
            : {
                _id: baseDoc['_id'] ?? id,
                __v: typeof rawVersion === 'number' ? rawVersion : null,
                evidenceSeeds: { $size: prevSeeds.length },
                'evidenceSeeds.id': { $ne: seed.id },
              };
        const updateDoc =
          prevSeeds.length === 0
            ? {
                $set: { evidenceSeeds: [seed], updatedAt: nextUpdatedAt },
                $inc: { __v: 1 },
              }
            : {
                $push: { evidenceSeeds: seed },
                $inc: { __v: 1 },
                $set: { updatedAt: nextUpdatedAt },
              };
        const modified = await this.investigationRepo.updateMany(
          condFilter as Record<string, unknown>,
          updateDoc as unknown as Partial<Investigation>,
        );
        if (typeof modified !== 'number') {
          if (hasExplicitMaxBytes) {
            throw new Error(
              `Atomic updateMany is required for bounded seed append on investigation ${id}`,
            );
          }
          return this.update(id, { evidenceSeeds: nextSeeds } as Partial<Investigation>);
        }
        if (modified === 1) {
          const fallback = {
            ...baseDoc,
            __v: typeof rawVersion === 'number' ? rawVersion + 1 : 1,
            updatedAt: nextUpdatedAt,
            evidenceSeeds: nextSeeds,
          } as unknown as Investigation;
          try {
            return (await this.findById(id)) ?? fallback;
          } catch (readErr) {
            this.logger.warn(
              `Readback after seed append failed for investigation ${id}: ${String(readErr)}`,
            );
            return fallback;
          }
        }
        if (attempt + 1 < MAX_CAS_ATTEMPTS) {
          await this.sleepCasBackoff(attempt);
        }
        continue;
      }

      if (hasExplicitMaxBytes) {
        throw new Error(
          `Atomic updateMany is required for bounded seed append on investigation ${id}`,
        );
      }
      return this.update(id, { evidenceSeeds: nextSeeds } as Partial<Investigation>);
    }

    throw new InvestigationConcurrentModificationError(id, 'appending evidence seed to');
  }

  private async sleepCasBackoff(attempt: number): Promise<void> {
    const capMs = Math.min(MAX_CAS_BACKOFF_MS, 2 * Math.pow(2, Math.min(attempt, 4)));
    const delayMs = Math.floor(Math.random() * capMs) + 1;
    await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
  }

  /**
   * Soft-delete an investigation by setting status to 'archived'.
   */
  async archive(id: string): Promise<void> {
    this.ensureInitialized();
    try {
      const updated = await this.updateVersionedChecked(
        id,
        { status: 'archived' } as Partial<Investigation>,
        undefined,
      );
      if (!updated) {
        throw new InvestigationNotFoundError(id);
      }
      this.logger.log(`Archived investigation: ${id}`);
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Error in archive: ${err.message}`, err.stack);
      throw error;
    }
  }

  /**
   * Permanently delete an investigation and its snapshots.
   */
  async deletePermanent(id: string): Promise<void> {
    this.ensureInitialized();
    try {
      await this.snapshotRepo.deleteMany({ investigationId: id } as Record<string, unknown>);
      await this.investigationRepo.deleteById(id);
      this.logger.log(`Deleted investigation permanently: ${id}`);
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Error in deletePermanent: ${err.message}`, err.stack);
      throw error;
    }
  }

  /**
   * Add a snapshot to an investigation and update the investigation's lastSnapshotId.
   */
  async addSnapshot(
    investigationId: string,
    data: {
      scanId?: string | null;
      posts: unknown[];
      narratives: unknown[];
      summary: SnapshotSummary;
    },
  ): Promise<Snapshot> {
    this.ensureInitialized();
    try {
      const snapshot = await this.snapshotRepo.create({
        investigationId,
        scanId: data.scanId ?? null,
        timestamp: new Date(),
        postCount: data.posts.length,
        narrativeCount: data.narratives.length,
        summary: data.summary,
        posts: data.posts,
        narratives: data.narratives,
      } as Partial<Snapshot>);

      // Update the investigation's lastSnapshotId
      const snapshotId = snapshot._id?.toString() ?? snapshot.id;
      await this.investigationRepo.updateById(investigationId, {
        lastSnapshotId: snapshotId,
      } as Partial<Investigation>);

      this.logger.debug(`Added snapshot ${snapshotId} to investigation ${investigationId}`);
      return snapshot;
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Error in addSnapshot: ${err.message}`, err.stack);
      throw error;
    }
  }

  /**
   * Create or refresh the snapshot associated with a specific scan.
   */
  async upsertSnapshotForScan(
    investigationId: string,
    scanId: string,
    data: {
      posts: unknown[];
      narratives: unknown[];
      summary: SnapshotSummary;
    },
  ): Promise<Snapshot> {
    this.ensureInitialized();
    try {
      const existing = await this.snapshotRepo.find(
        { investigationId, scanId } as Record<string, unknown>,
        {
          limit: 1,
          sort: { timestamp: -1 },
        },
      );

      const current = existing[0];
      if (!current) {
        return this.addSnapshot(investigationId, {
          scanId,
          posts: data.posts,
          narratives: data.narratives,
          summary: data.summary,
        });
      }

      const currentId =
        (current._id as unknown as { toString?: () => string })?.toString?.() ?? current.id;
      const updated = await this.snapshotRepo.updateById(currentId, {
        timestamp: new Date(),
        postCount: data.posts.length,
        narrativeCount: data.narratives.length,
        summary: data.summary,
        posts: data.posts,
        narratives: data.narratives,
      } as Partial<Snapshot>);

      if (!updated) {
        throw new Error(`Snapshot not found during upsert: ${currentId}`);
      }

      await this.investigationRepo.updateById(investigationId, {
        lastSnapshotId: currentId,
      } as Partial<Investigation>);

      return updated;
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Error in upsertSnapshotForScan: ${err.message}`, err.stack);
      throw error;
    }
  }

  /**
   * Get snapshots for an investigation, sorted by most recent first.
   */
  async getSnapshots(investigationId: string, options?: { limit?: number }): Promise<Snapshot[]> {
    this.ensureInitialized();
    try {
      return await this.snapshotRepo.find({ investigationId } as Record<string, unknown>, {
        limit: options?.limit,
        sort: { timestamp: -1 },
      });
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Error in getSnapshots: ${err.message}`, err.stack);
      throw error;
    }
  }

  /**
   * Get the most recent snapshot for an investigation.
   */
  async getLatestSnapshot(investigationId: string): Promise<Snapshot | null> {
    this.ensureInitialized();
    try {
      // Get recent snapshots and return the first one that has posts
      const snapshots = await this.snapshotRepo.find(
        { investigationId } as Record<string, unknown>,
        {
          limit: 5,
          sort: { timestamp: -1 },
        },
      );
      // Prefer snapshot with actual post data
      const withPosts = snapshots.find((s) => {
        const rec = s as unknown as Record<string, unknown>;
        return Array.isArray(rec['posts']) && (rec['posts'] as unknown[]).length > 0;
      });
      return withPosts ?? snapshots[0] ?? null;
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Error in getLatestSnapshot: ${err.message}`, err.stack);
      throw error;
    }
  }

  /**
   * Get a specific snapshot by its ID.
   */
  async getSnapshotById(snapshotId: string): Promise<Snapshot | null> {
    this.ensureInitialized();
    try {
      return await this.snapshotRepo.findById(snapshotId);
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Error in getSnapshotById: ${err.message}`, err.stack);
      throw error;
    }
  }
}
