import {
  BadRequestException,
  Controller,
  Get,
  MessageEvent,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Param,
  Query,
  ServiceUnavailableException,
  Sse,
} from '@nestjs/common';
import {
  clusterGlobalEvents,
  dedupeGlobalEvents,
  GlobalEvent,
  GlobalEventAggregationService,
  type StoryCluster,
} from '@veritas/analysis';
import {
  GlobalEventRepository,
  RecentEventsReadError,
  RecentEventsTimeoutError,
  ZoneAggregationReadError,
  ZoneAggregationTimeoutError,
} from '@veritas/ingestion';
import {
  isOngoingEventActive,
  resolveEventActivityMs,
  selectBoundedEventsWithOngoingReserve,
} from '@veritas/shared/types';
import { filter, interval, map, merge, Observable, type Subscription } from 'rxjs';

/** Feed dedup spans the retention window so repeated reports days apart collapse. */
const FEED_DEDUP_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Micro-cache for hot read endpoints. /events/recent re-deduplicates and
 * /events/divergence re-clusters ~1000 documents per request; with several
 * clients polling, that work repeated per-request for identical answers.
 * TTLs are far below the source poll cadences (5–30min), so staleness is
 * bounded well under one data refresh.
 */
class MicroCache {
  private readonly maxEntries = 100;
  private readonly maxApproxBytes = 16 * 1024 * 1024;
  private totalApproxBytes = 0;
  private readonly entries = new Map<
    string,
    { value: unknown; expires: number; approxBytes: number }
  >();
  private readonly inFlight = new Map<
    string,
    { promise: Promise<unknown>; startGens: Map<string, number>; token: number }
  >();
  private readonly latestCommittedToken = new Map<string, number>();
  private readonly activeRequestCount = new Map<string, number>();
  private nextRequestToken = 0;
  private readonly prefixGenerations = new Map<string, number>();

  private snapshotMatchingGenerations(key: string): Map<string, number> {
    const snap = new Map<string, number>();
    for (const [prefix, gen] of this.prefixGenerations) {
      if (key.startsWith(prefix)) {
        snap.set(prefix, gen);
      }
    }
    return snap;
  }

  private hasMatchingPrefixInvalidated(key: string, startGens: Map<string, number>): boolean {
    for (const [prefix, currentGen] of this.prefixGenerations) {
      if (key.startsWith(prefix) && currentGen !== (startGens.get(prefix) ?? 0)) {
        return true;
      }
    }
    return false;
  }

  private estimateBytes(value: unknown): number {
    try {
      const serialized = JSON.stringify(value);
      return typeof serialized === 'string' ? Buffer.byteLength(serialized, 'utf8') : 64;
    } catch {
      return 1024;
    }
  }

  private deleteEntry(key: string): void {
    const prev = this.entries.get(key);
    if (!prev) return;
    this.entries.delete(key);
    this.totalApproxBytes = Math.max(0, this.totalApproxBytes - prev.approxBytes);
  }

  async get<T>(
    key: string,
    ttlMs: number,
    compute: () => Promise<T>,
    bypass = false,
    shouldCache?: (value: T) => boolean,
  ): Promise<T> {
    if (!bypass) {
      const hit = this.entries.get(key);
      if (hit) {
        if (hit.expires > Date.now()) {
          // Promote to MRU tail.
          this.entries.delete(key);
          this.entries.set(key, hit);
          return hit.value as T;
        }
        this.deleteEntry(key);
      }
      const existing = this.inFlight.get(key);
      if (existing && !this.hasMatchingPrefixInvalidated(key, existing.startGens)) {
        return (await existing.promise) as T;
      }
    }
    const startGens = this.snapshotMatchingGenerations(key);
    const token = ++this.nextRequestToken;
    this.activeRequestCount.set(key, (this.activeRequestCount.get(key) ?? 0) + 1);
    const promise = (async (): Promise<T> => {
      try {
        const value = await compute();
        if (
          !this.hasMatchingPrefixInvalidated(key, startGens) &&
          token >= (this.latestCommittedToken.get(key) ?? 0) &&
          (!shouldCache || shouldCache(value))
        ) {
          this.latestCommittedToken.set(key, token);
          this.set(key, value, ttlMs);
        }
        return value;
      } finally {
        if (this.inFlight.get(key)?.token === token) {
          this.inFlight.delete(key);
        }
        const remaining = (this.activeRequestCount.get(key) ?? 1) - 1;
        if (remaining <= 0) {
          this.activeRequestCount.delete(key);
        } else {
          this.activeRequestCount.set(key, remaining);
        }
      }
    })();
    this.inFlight.set(key, { promise, startGens, token });
    return await promise;
  }

  set(key: string, value: unknown, ttlMs: number): void {
    const approxBytes = this.estimateBytes(value);
    if (approxBytes > this.maxApproxBytes) {
      this.deleteEntry(key);
      return;
    }
    this.deleteEntry(key);
    const now = Date.now();
    if (
      this.entries.size >= this.maxEntries ||
      this.totalApproxBytes + approxBytes > this.maxApproxBytes ||
      this.latestCommittedToken.size > this.maxEntries
    ) {
      for (const [k, v] of this.entries) {
        if (v.expires <= now) this.deleteEntry(k);
      }
    }
    this.entries.set(key, { value, expires: now + ttlMs, approxBytes });
    this.totalApproxBytes += approxBytes;
    // Hard LRU eviction bound on both entry count and approximate payload bytes.
    while (
      this.entries.size > 1 &&
      (this.entries.size > this.maxEntries || this.totalApproxBytes > this.maxApproxBytes)
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined || oldestKey === key) break;
      this.deleteEntry(oldestKey);
    }
    if (this.latestCommittedToken.size > this.maxEntries) {
      for (const k of this.latestCommittedToken.keys()) {
        if (
          !this.entries.has(k) &&
          !this.inFlight.has(k) &&
          (this.activeRequestCount.get(k) ?? 0) === 0
        ) {
          this.latestCommittedToken.delete(k);
        }
      }
    }
  }

  invalidatePrefix(prefix: string): void {
    this.prefixGenerations.set(prefix, (this.prefixGenerations.get(prefix) ?? 0) + 1);
    for (const k of Array.from(this.entries.keys())) {
      if (k.startsWith(prefix)) {
        this.deleteEntry(k);
      }
    }
    for (const k of this.inFlight.keys()) {
      if (k.startsWith(prefix)) {
        this.inFlight.delete(k);
      }
    }
  }
}

@Controller('events')
export class EventsController implements OnModuleInit, OnModuleDestroy {
  private readonly cache = new MicroCache();
  private eventsSub?: Subscription;

  constructor(
    private readonly aggregation: GlobalEventAggregationService,
    private readonly eventRepo: GlobalEventRepository,
  ) {}

  onModuleInit(): void {
    if (this.aggregation?.events$ && typeof this.aggregation.events$.subscribe === 'function') {
      this.eventsSub = this.aggregation.events$.subscribe(() => {
        this.cache.invalidatePrefix('recent:');
      });
    }
  }

  onModuleDestroy(): void {
    this.eventsSub?.unsubscribe();
    this.eventsSub = undefined;
  }

  /**
   * SSE endpoint — streams real-time GlobalEvents to connected clients.
   * Optional query params to filter:
   *   ?categories=environmental,political
   *   ?regions=us,europe
   */
  @Sse('stream')
  stream(
    @Query('categories') categories?: string | string[],
    @Query('regions') regions?: string | string[],
  ): Observable<MessageEvent> {
    const normalizeCsv = (raw: string | string[] | undefined): string | undefined => {
      if (raw === undefined) return undefined;
      if (typeof raw === 'string') return raw;
      if (Array.isArray(raw)) {
        return raw.filter((item): item is string => typeof item === 'string').join(',');
      }
      return undefined;
    };
    const categoriesStr = normalizeCsv(categories);
    const regionsStr = normalizeCsv(regions);
    const categorySet = categoriesStr
      ? new Set(categoriesStr.split(',').map((c) => c.trim().toLowerCase()))
      : null;

    const regionSet = regionsStr
      ? new Set(regionsStr.split(',').map((r) => r.trim().toLowerCase()))
      : null;

    const events$ = this.aggregation.events$.pipe(
      filter((event: GlobalEvent) => {
        if (categorySet && !categorySet.has(event.category)) return false;
        if (
          regionSet &&
          event.location.region &&
          !regionSet.has(event.location.region.toLowerCase())
        ) {
          return false;
        }
        return true;
      }),
      map(
        (event: GlobalEvent): MessageEvent => ({
          data: event,
          type: 'event',
          id: event.id,
        }),
      ),
    );

    // 30-second heartbeat to keep the connection alive
    const heartbeat$ = interval(30_000).pipe(
      map(
        (): MessageEvent => ({
          data: { type: 'heartbeat', timestamp: new Date().toISOString() },
          type: 'heartbeat',
        }),
      ),
    );

    return merge(events$, heartbeat$);
  }

  /**
   * Get recent events with optional filters.
   */
  @Get('recent')
  async getRecent(
    @Query('limit') limit?: string | string[],
    @Query('category') category?: string | string[],
    @Query('region') region?: string | string[],
    @Query('severity') severity?: string | string[],
    @Query('since') since?: string | string[],
    @Query('fresh') fresh?: string | string[],
  ): Promise<GlobalEvent[]> {
    if (limit !== undefined && typeof limit !== 'string') {
      throw new BadRequestException("Invalid 'limit' query parameter: expected a string");
    }
    if (category !== undefined && typeof category !== 'string') {
      throw new BadRequestException("Invalid 'category' query parameter: expected a string");
    }
    if (region !== undefined && typeof region !== 'string') {
      throw new BadRequestException("Invalid 'region' query parameter: expected a string");
    }
    if (severity !== undefined && typeof severity !== 'string') {
      throw new BadRequestException("Invalid 'severity' query parameter: expected a string");
    }
    if (fresh !== undefined && typeof fresh !== 'string') {
      throw new BadRequestException("Invalid 'fresh' query parameter: expected a string");
    }
    if (since !== undefined && typeof since !== 'string') {
      throw new BadRequestException("Invalid 'since' timestamp: expected a single ISO-8601 string");
    }
    const parsedLimit = Number(limit);
    const requested =
      Number.isFinite(parsedLimit) && parsedLimit > 0
        ? Math.max(1, Math.min(Math.floor(parsedLimit), 500))
        : 200;
    let normalizedSince: string | undefined;
    if (since !== undefined && since.trim() !== '') {
      const parsedSince = Date.parse(since);
      if (!Number.isFinite(parsedSince)) {
        throw new BadRequestException(`Invalid 'since' timestamp: ${since}`);
      }
      normalizedSince = new Date(parsedSince).toISOString();
    }
    const bypass = fresh === '1' || fresh === 'true';
    const includeIntervalEnd = Boolean(normalizedSince);
    const cacheKey = `recent:${requested}:${category ?? ''}:${region ?? ''}:${severity ?? ''}:${normalizedSince ?? ''}`;
    let incomplete = false;
    try {
      return await this.cache.get(
        cacheKey,
        30_000,
        async () => {
          incomplete = false;
          let selectorRan = false;
          const selectFeed = (items: GlobalEvent[], nowMs: number): GlobalEvent[] => {
            const deduped = dedupeGlobalEvents(items, { windowMs: FEED_DEDUP_WINDOW_MS });
            return selectBoundedEventsWithOngoingReserve(
              deduped,
              requested,
              (ev) => isOngoingEventActive(ev, nowMs),
              (ev) => resolveEventActivityMs(ev, includeIntervalEnd),
            );
          };
          // Over-fetch projected candidates, collapse cross-source duplicates and rank
          // before Phase 2 hydrates full metadata under the repository byte budget.
          const events = await this.eventRepo.getRecentEvents({
            limit: Math.min(requested * 4, 2000),
            category: category || undefined,
            region: region || undefined,
            severity: severity || undefined,
            since: normalizedSince,
            throwOnCandidateTimeout: true,
            throwOnReadError: true,
            onIncompleteRead: () => {
              incomplete = true;
            },
            selectCandidates: (candidates, nowMs) => {
              selectorRan = true;
              return selectFeed(candidates, nowMs);
            },
          });
          if (selectorRan) {
            return events;
          }
          return selectFeed(events, Date.now());
        },
        bypass,
        () => !incomplete,
      );
    } catch (err) {
      if (
        err instanceof RecentEventsTimeoutError ||
        (err as { code?: unknown } | null)?.code === 'RECENT_EVENTS_TIMEOUT'
      ) {
        throw new ServiceUnavailableException('Recent events query timed out');
      }
      if (
        err instanceof RecentEventsReadError ||
        (err as { code?: unknown } | null)?.code === 'RECENT_EVENTS_READ_ERROR'
      ) {
        throw new ServiceUnavailableException(
          'Recent events query failed due to a transient read error',
        );
      }
      throw err;
    }
  }

  /**
   * Divergence view: cluster recent news-feed events into stories covered by
   * multiple outlets, keeping only stories seen from 2+ perspective classes
   * (state-domestic / state-international / public-broadcaster / independent).
   * The framing gap between classes on the same story is the product.
   */
  @Get('divergence')
  async getDivergence(
    @Query('limit') limit?: string | string[],
    @Query('windowHours') windowHours?: string | string[],
  ): Promise<StoryCluster[]> {
    if (limit !== undefined && typeof limit !== 'string') {
      throw new BadRequestException("Invalid 'limit' query parameter: expected a string");
    }
    if (windowHours !== undefined && typeof windowHours !== 'string') {
      throw new BadRequestException("Invalid 'windowHours' query parameter: expected a string");
    }
    const parsedLimit = Number(limit);
    const requested =
      Number.isFinite(parsedLimit) && parsedLimit > 0
        ? Math.max(1, Math.min(Math.floor(parsedLimit), 50))
        : 20;
    const parsedWindowHours = Number(windowHours);
    const windowMs =
      (Number.isFinite(parsedWindowHours) && parsedWindowHours > 0
        ? Math.min(parsedWindowHours, 24 * 30)
        : 48) *
      60 *
      60 *
      1000;
    let incomplete = false;
    try {
      return await this.cache.get(
        `divergence:${requested}:${windowMs}`,
        120_000,
        async () => {
          incomplete = false;
          const since = new Date(Date.now() - windowMs).toISOString();
          let selectorRan = false;
          const events = await this.eventRepo.getRecentEvents({
            limit: 2000,
            since,
            throwOnCandidateTimeout: true,
            throwOnReadError: true,
            onIncompleteRead: () => {
              incomplete = true;
            },
            selectCandidates: (candidates) => {
              selectorRan = true;
              return candidates.filter((e) => e.source.startsWith('RSS:'));
            },
          });
          // News feeds only — signal sources (USGS, CoinGecko...) have no framing.
          const newsEvents = selectorRan
            ? events
            : events.filter((e) => e.source.startsWith('RSS:'));

          return clusterGlobalEvents(newsEvents, { windowMs })
            .filter((story) => story.perspectives.length >= 2 && story.events.length >= 2)
            .sort(
              (a, b) =>
                b.perspectives.length - a.perspectives.length || b.events.length - a.events.length,
            )
            .slice(0, requested);
        },
        false,
        () => !incomplete,
      );
    } catch (err) {
      if (
        err instanceof RecentEventsTimeoutError ||
        (err as { code?: unknown } | null)?.code === 'RECENT_EVENTS_TIMEOUT'
      ) {
        throw new ServiceUnavailableException('Divergence events query timed out');
      }
      if (
        err instanceof RecentEventsReadError ||
        (err as { code?: unknown } | null)?.code === 'RECENT_EVENTS_READ_ERROR'
      ) {
        throw new ServiceUnavailableException(
          'Divergence events query failed due to a transient read error',
        );
      }
      throw err;
    }
  }

  /**
   * Surge detection: zones where the last 24h of activity is anomalously high
   * versus that zone's OWN prior-week baseline. Absolute density mostly
   * measures where our sources live (US-heavy feeds, Alaskan wildfire
   * clusters); a zone beating its own normal is actual signal.
   *
   * Honest abstention: with under ~48h of history every zone would look like
   * a surge (baseline 0), so the endpoint returns nothing until the retention
   * window has real depth, and a surge needs volume + 2 distinct sources.
   */
  @Get('surge')
  async getSurgeZones(): Promise<
    Array<{ lat: number; lng: number; recent24h: number; baselinePerDay: number; factor: number }>
  > {
    try {
      return await this.cache.get('surge', 120_000, async () => {
        // Same 6° binning as the tactical hex grid, so markers align with cells.
        // Counting happens IN Mongo — fetching a week of raw events stopped
        // working once daily volume exceeded any reasonable fetch cap.
        const CELL_DEG = 6;
        const DAY_MS = 24 * 60 * 60 * 1000;
        const zones = await this.eventRepo.aggregateZoneActivity({
          cellDeg: CELL_DEG,
          sinceMs: 7 * DAY_MS,
          recentMs: DAY_MS,
          throwOnTimeout: true,
          throwOnReadError: true,
        });
        if (zones.length === 0) return [];

        // Require real history before claiming anything is anomalous.
        const now = Date.now();
        const oldest = Math.min(...zones.map((z) => new Date(z.oldest).getTime() || now));
        if (now - oldest < 48 * 60 * 60 * 1000) return [];

        const priorDays = Math.max(1, Math.min(6, (now - DAY_MS - oldest) / DAY_MS));
        const MIN_RECENT = 4;
        const MIN_SOURCES = 2;
        const MIN_FACTOR = 2.5;

        return zones
          .map((z) => {
            const baselinePerDay = z.prior / priorDays;
            return {
              lat: 90 - (z.row + 0.5) * CELL_DEG,
              lng: -180 + (z.col + 0.5) * CELL_DEG,
              recent24h: z.recent,
              baselinePerDay: Math.round(baselinePerDay * 10) / 10,
              // Floor the baseline so an always-quiet zone needs real volume,
              // not 2 posts over 0, to register.
              factor: Math.round((z.recent / Math.max(baselinePerDay, 1)) * 10) / 10,
              sources: z.recentSources.length,
            };
          })
          .filter(
            (c) => c.recent24h >= MIN_RECENT && c.sources >= MIN_SOURCES && c.factor >= MIN_FACTOR,
          )
          .sort((a, b) => b.factor - a.factor)
          .slice(0, 12)
          .map(({ sources: _sources, ...zone }) => zone);
      });
    } catch (err) {
      if (
        err instanceof ZoneAggregationTimeoutError ||
        (err as { code?: unknown } | null)?.code === 'ZONE_AGGREGATION_TIMEOUT'
      ) {
        throw new ServiceUnavailableException('Surge zone aggregation timed out');
      }
      if (
        err instanceof ZoneAggregationReadError ||
        (err as { code?: unknown } | null)?.code === 'ZONE_AGGREGATION_READ_ERROR'
      ) {
        throw new ServiceUnavailableException('Surge zone aggregation read failed');
      }
      throw err;
    }
  }

  /**
   * Get a single event by ID.
   */
  @Get(':id')
  async getEvent(@Param('id') id: string): Promise<GlobalEvent> {
    const event = await this.eventRepo.getEventById(id);
    if (!event) {
      throw new NotFoundException(`Event ${id} not found`);
    }
    return event;
  }
}
