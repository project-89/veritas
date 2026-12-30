/**
 * Options for finding multiple entities
 */
export interface FindOptions {
  /** Number of results to skip */
  skip?: number;
  /** Maximum number of results to return */
  limit?: number;
  /** Sort order for results */
  sort?: Record<string, 1 | -1>;
  /** Optional field projection (1 to include, 0 to exclude). */
  projection?: Record<string, 0 | 1>;
  /** Optional lean read returning plain objects without schema hydration defaults. */
  lean?: boolean;
  /** Maximum server-side execution time in milliseconds. */
  maxTimeMS?: number;
}

/**
 * Options for vector search operations
 */
export interface VectorSearchOptions {
  /** Maximum number of results to return */
  limit?: number;
  /** Minimum similarity threshold (0-1) */
  minScore?: number;
}

/**
 * Result of a vector search operation
 */
export interface VectorSearchResult<T> {
  /** The matched item */
  item: T;
  /** Similarity score (0-1) */
  score: number;
}

export interface AggregateOptions {
  /** Maximum server-side execution time in milliseconds. */
  maxTimeMS?: number;
}

/**
 * Filter query type for repository operations
 */
export type FilterQuery<T> = Partial<T> & Record<string, unknown>;

/**
 * Generic repository interface for CRUD operations
 */
export interface Repository<T> {
  /**
   * Find all entities matching the given filter
   * @param filter Filter criteria
   * @param options Options for pagination and sorting
   * @returns Array of entities
   */
  find(filter?: FilterQuery<T>, options?: FindOptions): Promise<T[]>;

  /**
   * Find a single entity by its ID
   * @param id The entity ID
   * @returns The entity or null if not found
   */
  findById(id: string): Promise<T | null>;

  /**
   * Find a single entity matching the given filter
   * @param filter Filter criteria
   * @returns The first matching entity or null if none found
   */
  findOne(
    filter: FilterQuery<T>,
    options?: Pick<FindOptions, 'lean' | 'projection' | 'maxTimeMS'>,
  ): Promise<T | null>;

  /**
   * Count entities matching the given filter
   * @param filter Filter criteria
   * @returns The count of matching entities
   */
  count(filter?: FilterQuery<T>): Promise<number>;

  /**
   * Run a database-side aggregation pipeline. Optional: only backends with
   * native aggregation (MongoDB) implement it. Callers must feature-check.
   * Exists so high-volume computations (per-zone activity baselines over a
   * week of events) run IN the database instead of fetching thousands of
   * documents to count them in application memory.
   */
  aggregate?<R>(pipeline: Record<string, unknown>[], options?: AggregateOptions): Promise<R[]>;

  /**
   * Ensure schema-declared indexes (including unique constraints) are built on the backend
   * before concurrent writes begin.
   */
  ensureIndexes?(): Promise<void>;

  /**
   * Create a new entity
   * @param data The entity data
   * @returns The created entity
   */
  create(data: Partial<T>): Promise<T>;

  /**
   * Create multiple entities
   * @param data Array of entity data
   * @returns Array of created entities
   */
  createMany(data: Partial<T>[]): Promise<T[]>;

  /**
   * Update an entity by ID
   * @param id The entity ID
   * @param data The update data
   * @returns The updated entity or null if not found
   */
  updateById(id: string, data: Partial<T>): Promise<T | null>;

  /**
   * Update entities matching the given filter
   * @param filter Filter criteria
   * @param data The update data
   * @returns The number of updated entities
   */
  updateMany(filter: FilterQuery<T>, data: Partial<T>): Promise<number>;

  /**
   * Delete an entity by ID
   * @param id The entity ID
   * @returns The deleted entity or null if not found
   */
  deleteById(id: string): Promise<T | null>;

  /**
   * Delete entities matching the given filter
   * @param filter Filter criteria
   * @returns The number of deleted entities
   */
  deleteMany(filter: FilterQuery<T>): Promise<number>;

  /**
   * Perform vector similarity search
   * This is optional and may not be implemented by all repositories
   * @param field The field containing the vector to search against
   * @param vector The query vector
   * @param options Options for the vector search
   * @returns Array of search results with similarity scores
   */
  vectorSearch?<R = T>(
    field: string,
    vector: number[],
    options?: VectorSearchOptions,
  ): Promise<VectorSearchResult<R>[]>;
}
