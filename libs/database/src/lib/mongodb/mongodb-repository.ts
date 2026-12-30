import { Injectable, Logger } from '@nestjs/common';
import { Document, FilterQuery, Model, UpdateQuery, UpdateWithAggregationPipeline } from 'mongoose';
import { AggregateOptions, FindOptions, Repository } from '../interfaces/repository.interface';

/**
 * Vector similarity search options
 */
export interface VectorSearchOptions {
  /**
   * Number of results to return
   */
  limit?: number;

  /**
   * Minimum similarity threshold between 0 and 1
   */
  minScore?: number;
}

/**
 * Vector search result
 */
export interface VectorSearchResult<T> {
  /**
   * The matched item
   */
  item: T;

  /**
   * Similarity score between 0 and 1
   */
  score: number;
}

const SAFE_FIELDS_AS_RAW: Record<string, boolean> = Object.freeze(
  Object.fromEntries(
    Object.getOwnPropertyNames(Object.prototype)
      .filter((k) => k !== '__proto__')
      .map((k) => [k, false]),
  ),
);

/**
 * MongoDB implementation of the Repository interface
 */
@Injectable()
export class MongoDBRepository<T> implements Repository<T> {
  private readonly logger = new Logger(MongoDBRepository.name);

  private getDbWithCommand(): {
    command: (command: Record<string, unknown>) => Promise<{ results?: Record<string, unknown>[] }>;
    collection: (name: string) => { find?: unknown };
  } {
    return this.model.db as unknown as {
      command: (
        command: Record<string, unknown>,
      ) => Promise<{ results?: Record<string, unknown>[] }>;
      collection: (name: string) => { find?: unknown };
    };
  }

  constructor(private readonly model: Model<T & Document>) {}

  /**
   * Find all entities matching the given filter
   */
  async find(filter: FilterQuery<T> = {}, options?: FindOptions): Promise<T[]> {
    try {
      const coerceFiniteNumber = (raw: unknown): number => {
        if (typeof raw === 'number') return raw;
        if (typeof raw === 'string' && raw.trim().length > 0) return Number(raw.trim());
        return Number.NaN;
      };

      let safeSkip: number | undefined;
      if (options?.skip !== undefined) {
        const parsedSkip = coerceFiniteNumber(options.skip);
        if (Number.isFinite(parsedSkip) && parsedSkip > 0) {
          safeSkip = Math.floor(parsedSkip);
        }
      }

      let safeLimit: number | undefined;
      if (options?.limit !== undefined) {
        const parsedLimit = coerceFiniteNumber(options.limit);
        if (!Number.isFinite(parsedLimit)) {
          return [];
        }
        safeLimit = Math.floor(parsedLimit);
        if (safeLimit <= 0) {
          return [];
        }
      }

      const safeMaxTimeMS =
        typeof options?.maxTimeMS === 'number' &&
        Number.isFinite(options.maxTimeMS) &&
        options.maxTimeMS > 0
          ? Math.floor(options.maxTimeMS)
          : undefined;

      if (
        options?.lean === true &&
        this.model.collection &&
        typeof this.model.collection.find === 'function'
      ) {
        const q = this.model.find(filter);
        if (typeof q.cast === 'function') {
          q.cast(this.model);
        }
        const castFilter = typeof q.getFilter === 'function' ? q.getFilter() : filter;
        const findOpts: Record<string, unknown> = { fieldsAsRaw: Object.create(null) };
        if (options.projection) {
          findOpts['projection'] = options.projection;
        }
        if (safeMaxTimeMS !== undefined) {
          findOpts['maxTimeMS'] = safeMaxTimeMS;
        }
        let cursor = this.model.collection.find(castFilter, findOpts);
        if (safeSkip !== undefined) {
          cursor = cursor.skip(safeSkip);
        }
        if (safeLimit !== undefined) {
          cursor = cursor.limit(safeLimit);
        }
        if (options.sort) {
          cursor = cursor.sort(options.sort);
        }
        return (await cursor.toArray()) as T[];
      }

      let query = this.model.find(filter);
      if (typeof query.setOptions === 'function') {
        query = query.setOptions({ fieldsAsRaw: SAFE_FIELDS_AS_RAW });
      }
      if (safeSkip !== undefined) {
        query = query.skip(safeSkip);
      }
      if (safeLimit !== undefined) {
        query = query.limit(safeLimit);
      }
      if (options?.sort) {
        query = query.sort(options.sort);
      }
      if (options?.projection) {
        query = query.select(options.projection);
      }
      if (safeMaxTimeMS !== undefined) {
        query = query.maxTimeMS(safeMaxTimeMS);
      }
      if (options?.lean) {
        return (await query.lean().exec()) as T[];
      }

      return await query.exec();
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Error finding documents: ${err.message}`, err.stack);
      throw error;
    }
  }

  /**
   * Find a single entity by its ID
   */
  async findById(id: string): Promise<T | null> {
    try {
      let query = this.model.findById(id);
      if (typeof query.setOptions === 'function') {
        query = query.setOptions({ fieldsAsRaw: SAFE_FIELDS_AS_RAW });
      }
      return await query.exec();
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Error finding document by ID: ${err.message}`, err.stack);
      throw error;
    }
  }

  /**
   * Find a single entity matching the given filter
   */
  async findOne(
    filter: FilterQuery<T>,
    options?: Pick<FindOptions, 'lean' | 'projection' | 'maxTimeMS'>,
  ): Promise<T | null> {
    try {
      const safeMaxTimeMS =
        typeof options?.maxTimeMS === 'number' &&
        Number.isFinite(options.maxTimeMS) &&
        options.maxTimeMS > 0
          ? Math.floor(options.maxTimeMS)
          : undefined;

      if (
        options?.lean === true &&
        this.model.collection &&
        typeof this.model.collection.findOne === 'function'
      ) {
        const q = this.model.findOne(filter);
        if (typeof q.cast === 'function') {
          q.cast(this.model);
        }
        const castFilter = typeof q.getFilter === 'function' ? q.getFilter() : filter;
        const findOpts: Record<string, unknown> = { fieldsAsRaw: Object.create(null) };
        if (options.projection) {
          findOpts['projection'] = options.projection;
        }
        if (safeMaxTimeMS !== undefined) {
          findOpts['maxTimeMS'] = safeMaxTimeMS;
        }
        return (await this.model.collection.findOne(castFilter, findOpts)) as T | null;
      }

      let query = this.model.findOne(filter);
      if (typeof query.setOptions === 'function') {
        query = query.setOptions({ fieldsAsRaw: SAFE_FIELDS_AS_RAW });
      }
      if (options?.projection) {
        query = query.select(options.projection);
      }
      if (safeMaxTimeMS !== undefined) {
        query = query.maxTimeMS(safeMaxTimeMS);
      }
      if (options?.lean) {
        return (await query.lean().exec()) as T | null;
      }
      return await query.exec();
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Error finding document: ${err.message}`, err.stack);
      throw error;
    }
  }

  /**
   * Count entities matching the given filter
   */
  async count(filter: FilterQuery<T> = {}): Promise<number> {
    try {
      return await this.model.countDocuments(filter).exec();
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Error counting documents: ${err.message}`, err.stack);
      throw error;
    }
  }

  /**
   * Run an aggregation pipeline database-side (see Repository.aggregate).
   */
  async aggregate<R>(
    pipeline: Record<string, unknown>[],
    options?: AggregateOptions,
  ): Promise<R[]> {
    try {
      const safeMaxTimeMS =
        typeof options?.maxTimeMS === 'number' &&
        Number.isFinite(options.maxTimeMS) &&
        options.maxTimeMS > 0
          ? Math.floor(options.maxTimeMS)
          : undefined;

      if (this.model.collection && typeof this.model.collection.aggregate === 'function') {
        const aggOpts: Record<string, unknown> = { fieldsAsRaw: Object.create(null) };
        if (safeMaxTimeMS !== undefined) {
          aggOpts['maxTimeMS'] = safeMaxTimeMS;
        }
        return (await this.model.collection.aggregate(pipeline, aggOpts).toArray()) as R[];
      }

      const agg = this.model.aggregate<R>(
        pipeline as unknown as Parameters<typeof this.model.aggregate>[0],
      );
      if (typeof agg.option === 'function') {
        agg.option({ fieldsAsRaw: SAFE_FIELDS_AS_RAW });
      }
      if (safeMaxTimeMS !== undefined) {
        agg.option({ maxTimeMS: safeMaxTimeMS });
      }
      return await agg.exec();
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Error running aggregation: ${err.message}`, err.stack);
      throw error;
    }
  }

  /**
   * Ensure schema-declared indexes (including unique constraints) are built on MongoDB.
   */
  async ensureIndexes(): Promise<void> {
    await this.model.createIndexes();
  }

  /**
   * Create a new entity
   */
  async create(data: Partial<T>): Promise<T> {
    try {
      const newEntity = new this.model(data);
      return (await newEntity.save()) as T;
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Error creating document: ${err.message}`, err.stack);
      throw error;
    }
  }

  /**
   * Create multiple entities
   */
  async createMany(data: Partial<T>[]): Promise<T[]> {
    try {
      return (await this.model.insertMany(data)) as T[];
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Error creating multiple documents: ${err.message}`, err.stack);
      throw error;
    }
  }

  /**
   * Update an entity by ID
   */
  async updateById(id: string, data: UpdateQuery<T>): Promise<T | null> {
    try {
      return await this.model
        .findByIdAndUpdate(id, data as UpdateQuery<T & Document>, { new: true })
        .exec();
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Error updating document by ID: ${err.message}`, err.stack);
      throw error;
    }
  }

  /**
   * Update entities matching the given filter
   */
  async updateMany(filter: FilterQuery<T>, data: UpdateQuery<T>): Promise<number> {
    try {
      const result = await this.model
        .updateMany(filter, data as UpdateWithAggregationPipeline)
        .exec();
      return result.modifiedCount;
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Error updating documents: ${err.message}`, err.stack);
      throw error;
    }
  }

  /**
   * Delete an entity by ID
   */
  async deleteById(id: string): Promise<T | null> {
    try {
      return await this.model.findByIdAndDelete(id).exec();
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Error deleting document by ID: ${err.message}`, err.stack);
      throw error;
    }
  }

  /**
   * Delete entities matching the given filter
   */
  async deleteMany(filter: FilterQuery<T>): Promise<number> {
    try {
      const result = await this.model.deleteMany(filter).exec();
      return result.deletedCount;
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(`Error deleting documents: ${err.message}`, err.stack);
      throw error;
    }
  }

  /**
   * Perform vector similarity search using MongoDB Atlas Vector Search
   * Falls back to in-memory search if vector search is not available
   *
   * @param field Field containing the vector data
   * @param vector Query vector to search against
   * @param options Search options
   * @returns Promise resolving to search results
   */
  async vectorSearch<R = T>(
    field: string,
    vector: number[],
    options: VectorSearchOptions = {},
  ): Promise<VectorSearchResult<R>[]> {
    const limit = options.limit || 10;
    const minScore = options.minScore || 0.7;

    try {
      // Check if vector search is available (MongoDB Atlas Vector Search)
      if (this.hasVectorSearchCapability()) {
        return this.performAtlasVectorSearch<R>(field, vector, limit, minScore);
      }

      // Fall back to in-memory vector search if no vector search capability
      return this.performInMemoryVectorSearch<R>(field, vector, limit, minScore);
    } catch (error) {
      this.logger.error(
        `Vector search error: ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }
  }

  /**
   * Check if the MongoDB instance supports vector search
   */
  private hasVectorSearchCapability(): boolean {
    try {
      // Attempt to access the vector search command to check if it's available
      // This is a basic check, may need to be refined based on exact MongoDB version
      const db = this.getDbWithCommand();
      return (
        typeof db.command === 'function' &&
        typeof db.collection('system.indexes').find === 'function'
      );
    } catch {
      this.logger.warn('Vector search capability check failed, assuming not available');
      return false;
    }
  }

  /**
   * Perform vector search using MongoDB Atlas Vector Search
   */
  private async performAtlasVectorSearch<R>(
    field: string,
    vector: number[],
    limit: number,
    minScore: number,
  ): Promise<VectorSearchResult<R>[]> {
    try {
      const db = this.getDbWithCommand();
      const result = await db.command({
        $search: {
          index: 'vector',
          knnVector: {
            vector,
            path: field,
            k: limit,
            filter: {
              range: {
                path: '_score',
                gte: minScore,
              },
            },
          },
        },
      });

      // Map results to our standard interface
      return (result.results || []).map((item: Record<string, unknown>) => ({
        item: item as R,
        score: (item['_score'] as number) || 0,
      }));
    } catch (error) {
      this.logger.error(
        `Atlas vector search error: ${error instanceof Error ? error.message : String(error)}`,
      );
      // Fall back to in-memory search
      return this.performInMemoryVectorSearch<R>(field, vector, limit, minScore);
    }
  }

  /**
   * Perform vector search in memory when MongoDB Vector Search is not available
   * This is less efficient but works as a fallback
   */
  private async performInMemoryVectorSearch<R>(
    field: string,
    vector: number[],
    limit: number,
    minScore: number,
  ): Promise<VectorSearchResult<R>[]> {
    // Get documents that have the vector field. Hard-capped: this fallback
    // loads vectors into memory, so an unbounded collection would OOM the
    // process. Beyond the cap results degrade (most-recent docs only) —
    // use Atlas Vector Search for real corpora.
    const MAX_SCAN = 10_000;
    const filter: Record<string, unknown> = {};
    filter[field] = { $exists: true };

    const documents = await this.model.find(filter).sort({ _id: -1 }).limit(MAX_SCAN).lean().exec();
    if (documents.length === MAX_SCAN) {
      this.logger.warn(
        `In-memory vector search hit its ${MAX_SCAN}-document scan cap — results are partial. Use Atlas Vector Search for this collection.`,
      );
    }

    // Calculate cosine similarity for each document
    const results = documents
      .map((doc) => {
        const docVector = this.getNestedProperty(doc, field);
        if (!Array.isArray(docVector) || docVector.length !== vector.length) {
          return null;
        }

        const similarity = this.calculateCosineSimilarity(vector, docVector);
        return {
          item: doc as unknown as R,
          score: similarity,
        };
      })
      .filter(
        (result): result is VectorSearchResult<R> => result !== null && result.score >= minScore,
      )
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    return results;
  }

  /**
   * Calculate cosine similarity between two vectors
   */
  private calculateCosineSimilarity(vecA: number[], vecB: number[]): number {
    if (vecA.length !== vecB.length) {
      throw new Error('Vectors must have the same dimensions');
    }

    let dotProduct = 0;
    let normA = 0;
    let normB = 0;

    for (let i = 0; i < vecA.length; i++) {
      const a = vecA[i] ?? 0;
      const b = vecB[i] ?? 0;
      dotProduct += a * b;
      normA += a * a;
      normB += b * b;
    }

    if (normA === 0 || normB === 0) {
      return 0;
    }

    return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
  }

  /**
   * Access nested property in an object using dot notation
   */
  private getNestedProperty(obj: Record<string, unknown>, path: string): unknown {
    const parts = path.split('.');
    let current: unknown = obj;

    for (const part of parts) {
      if (current === null || current === undefined) {
        return undefined;
      }
      current = (current as Record<string, unknown>)[part];
    }

    return current;
  }
}
