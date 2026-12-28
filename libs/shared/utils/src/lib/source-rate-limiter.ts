
/**
 * Process-wide, per-platform rate limiter for ALL outbound requests to
 * external data sources.
 *
 * Guarantees per platform:
 * - at most `maxConcurrent` requests in flight
 * - request starts spaced by at least `minIntervalMs` (+ small jitter)
 * - honors server-signaled cooldowns (429 / Retry-After) via
 *   `notifyRateLimited()`, pausing the whole platform, not just one caller
 *
 * Connectors must route every outbound HTTP/subprocess call through
 * `schedule()`. The limiter is deliberately DI-free so it can be shared by
 * connectors, queue processors, and evidence adapters without module wiring;
 * `SourceRateLimiter.instance` is the process-wide limiter.
 */

export interface PlatformRateConfig {
  /** Minimum ms between request starts. */
  minIntervalMs: number;
  /** Max requests in flight simultaneously. */
  maxConcurrent: number;
}

export interface ScheduleOptions {
  /** Cancels waiting in the concurrency queue or pacing/cooldown sleep without invoking `fn`. */
  signal?: AbortSignal;
  /** Fails fast with `RateLimitCooldownError` if remaining pacing/cooldown wait exceeds this budget. */
  maxWaitMs?: number;
}

export class RateLimitCooldownError extends Error {
  constructor(
    public readonly platform: string,
    public readonly retryAfterMs: number,
  ) {
    super(`Platform "${platform}" rate-limit cooldown (${Math.ceil(retryAfterMs)}ms) exceeds wait budget`);
    this.name = 'RateLimitCooldownError';
  }
}

interface QueueWaiter {
  resolve: () => void;
  cancelled: boolean;
}

interface PlatformState {
  config: PlatformRateConfig;
  inFlight: number;
  nextAllowedAt: number;
  /** Server-signaled cooldown (429 etc.) — no requests until this time. */
  cooldownUntil: number;
  queue: QueueWaiter[];
}

const DEFAULT_CONFIG: PlatformRateConfig = { minIntervalMs: 1000, maxConcurrent: 2 };

/**
 * Conservative defaults per source. Tighter than the sources' hard limits so
 * Veritas stays a polite citizen even with several scans queued.
 */
const PLATFORM_DEFAULTS: Record<string, PlatformRateConfig> = {
  reddit: { minIntervalMs: 2000, maxConcurrent: 1 }, // ~30 req/min public JSON API
  twitter: { minIntervalMs: 1500, maxConcurrent: 1 }, // scraper — be gentle
  bluesky: { minIntervalMs: 350, maxConcurrent: 2 }, // generous public AT proto API
  youtube: { minIntervalMs: 1000, maxConcurrent: 2 }, // yt-dlp subprocesses
  telegram: { minIntervalMs: 1000, maxConcurrent: 2 }, // t.me web preview scraping
  farcaster: { minIntervalMs: 600, maxConcurrent: 2 }, // Neynar free tier
  '4chan': { minIntervalMs: 1100, maxConcurrent: 1 }, // API ToS: max 1 req/s
  rss: { minIntervalMs: 100, maxConcurrent: 10 }, // many distinct hosts
  facebook: { minIntervalMs: 2000, maxConcurrent: 1 }, // Jina reader
  truthsocial: { minIntervalMs: 2000, maxConcurrent: 1 },
  wikipedia: { minIntervalMs: 300, maxConcurrent: 2 },
  web: { minIntervalMs: 1000, maxConcurrent: 2 },
  // GDELT states "one request every 5 seconds", but measured behaviour is
  // stricter: spaced probes ~20s apart still returned 429, and a single call
  // takes 11-16s under load. 15s is the empirical floor, not their stated one.
  gdelt: { minIntervalMs: 15_000, maxConcurrent: 1 },
  // NetOps / CYBINT public telemetry APIs — conservative per-source pacing.
  ioda: { minIntervalMs: 1500, maxConcurrent: 1 },
  'cloudflare-radar': { minIntervalMs: 1000, maxConcurrent: 2 },
  ripestat: { minIntervalMs: 1000, maxConcurrent: 2 },
  crtsh: { minIntervalMs: 3000, maxConcurrent: 1 },
  rdap: { minIntervalMs: 1200, maxConcurrent: 2 },
};

const ENV_OVERRIDE_VAR = 'SOURCE_RATE_LIMITS';

export class SourceRateLimiter {
  private static _instance: SourceRateLimiter | null = null;

  static get instance(): SourceRateLimiter {
    if (!SourceRateLimiter._instance) {
      SourceRateLimiter._instance = new SourceRateLimiter();
    }
    return SourceRateLimiter._instance;
  }

  /** Test hook — replaces the singleton (pass null to reset to defaults). */
  static setInstance(limiter: SourceRateLimiter | null): void {
    SourceRateLimiter._instance = limiter;
  }

  private readonly platforms = new Map<string, PlatformState>();
  private readonly overrides: Record<string, Partial<PlatformRateConfig>>;

  constructor(overrides?: Record<string, Partial<PlatformRateConfig>>) {
    this.overrides = overrides ?? SourceRateLimiter.parseEnvOverrides();
  }

  /**
   * Run `fn` when the platform has a free slot and its interval has elapsed.
   * All outbound source requests go through here.
   */
  async schedule<T>(
    platform: string,
    fn: () => Promise<T>,
    options?: ScheduleOptions,
  ): Promise<T> {
    if (options?.signal?.aborted) {
      throw makeAbortError(options.signal);
    }
    const state = this.getState(platform);
    await this.acquire(platform, state, options);
    try {
      if (options?.signal?.aborted) {
        throw makeAbortError(options.signal);
      }
      return await fn();
    } finally {
      this.release(state);
    }
  }

  /**
   * Signal that the source told us to back off (HTTP 429 / Retry-After).
   * Pauses ALL requests to the platform, not just the caller's.
   */
  notifyRateLimited(platform: string, retryAfterMs?: number): void {
    const state = this.getState(platform);
    const cooldown = Math.min(
      Math.max(retryAfterMs ?? state.config.minIntervalMs * 10, 1000),
      10 * 60 * 1000,
    );
    const until = Date.now() + cooldown;
    if (until > state.cooldownUntil) {
      state.cooldownUntil = until;
    }
  }

  /** Extract Retry-After (seconds or HTTP date) from a response, in ms. */
  static retryAfterMsFrom(headers: { get(name: string): string | null }): number | undefined {
    const raw = headers.get('retry-after');
    if (!raw) return undefined;
    const seconds = Number(raw);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const date = Date.parse(raw);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
    return undefined;
  }

  getConfig(platform: string): PlatformRateConfig {
    return this.getState(platform).config;
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private getState(platform: string): PlatformState {
    const key = platform.toLowerCase();
    let state = this.platforms.get(key);
    if (!state) {
      const base = PLATFORM_DEFAULTS[key] ?? DEFAULT_CONFIG;
      const override = this.overrides[key] ?? {};
      state = {
        config: { ...base, ...override },
        inFlight: 0,
        nextAllowedAt: 0,
        cooldownUntil: 0,
        queue: [],
      };
      this.platforms.set(key, state);
    }
    return state;
  }

  private async acquire(
    platform: string,
    state: PlatformState,
    options?: ScheduleOptions,
  ): Promise<void> {
    const signal = options?.signal;
    const maxWaitMs = options?.maxWaitMs;
    const acquireStartedAt = Date.now();
    const deadlineAt = maxWaitMs !== undefined ? acquireStartedAt + maxWaitMs : undefined;
    let waitedInQueue = false;

    // Wait until a concurrency slot is free, bounding queue wait by maxWaitMs too.
    while (state.inFlight >= state.config.maxConcurrent) {
      if (signal?.aborted) {
        throw makeAbortError(signal);
      }
      const elapsed = Date.now() - acquireStartedAt;
      const remainingBudget = maxWaitMs !== undefined ? maxWaitMs - elapsed : undefined;
      if (remainingBudget !== undefined) {
        if (remainingBudget <= 0) {
          throw new RateLimitCooldownError(platform, elapsed);
        }
        const remainingCooldown = Math.max(state.nextAllowedAt, state.cooldownUntil) - Date.now();
        if (remainingCooldown > remainingBudget) {
          throw new RateLimitCooldownError(platform, remainingCooldown);
        }
      }
      waitedInQueue = true;
      await new Promise<void>((resolve, reject) => {
        let budgetTimer: ReturnType<typeof setTimeout> | undefined;
        const cleanup = () => {
          signal?.removeEventListener('abort', onAbort);
          if (budgetTimer) clearTimeout(budgetTimer);
        };
        const waiter: QueueWaiter = {
          resolve: () => {
            cleanup();
            resolve();
          },
          cancelled: false,
        };
        const onAbort = () => {
          waiter.cancelled = true;
          const idx = state.queue.indexOf(waiter);
          if (idx !== -1) state.queue.splice(idx, 1);
          cleanup();
          reject(makeAbortError(signal));
        };
        if (remainingBudget !== undefined) {
          budgetTimer = setTimeout(() => {
            waiter.cancelled = true;
            const idx = state.queue.indexOf(waiter);
            if (idx !== -1) state.queue.splice(idx, 1);
            cleanup();
            reject(new RateLimitCooldownError(platform, Date.now() - acquireStartedAt));
          }, remainingBudget);
          budgetTimer.unref?.();
        }
        state.queue.push(waiter);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
    state.inFlight++;

    // Wait out the pacing interval and any server-signaled cooldown.
    // Jitter (0–25% of the interval) prevents thundering-herd alignment.
    try {
      for (;;) {
        if (signal?.aborted) {
          throw makeAbortError(signal);
        }
        const now = Date.now();
        if (deadlineAt !== undefined && (waitedInQueue ? now >= deadlineAt : now > deadlineAt)) {
          throw new RateLimitCooldownError(platform, now - acquireStartedAt);
        }
        const waitUntil = Math.max(state.nextAllowedAt, state.cooldownUntil);
        if (waitUntil <= now) break;
        const waitMs = waitUntil - now;
        if (maxWaitMs !== undefined) {
          const remainingBudget = maxWaitMs - (now - acquireStartedAt);
          if (remainingBudget <= 0 || waitMs > remainingBudget) {
            throw new RateLimitCooldownError(platform, waitMs);
          }
        }
        await sleep(waitMs, signal);
      }
      const jitter = Math.random() * state.config.minIntervalMs * 0.25;
      state.nextAllowedAt = Date.now() + state.config.minIntervalMs + jitter;
    } catch (err) {
      this.release(state);
      throw err;
    }
  }

  private release(state: PlatformState): void {
    state.inFlight--;
    while (state.queue.length > 0) {
      const next = state.queue.shift();
      if (next && !next.cancelled) {
        next.resolve();
        break;
      }
    }
  }

  private static parseEnvOverrides(): Record<string, Partial<PlatformRateConfig>> {
    const raw = process.env[ENV_OVERRIDE_VAR];
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw) as Record<string, Partial<PlatformRateConfig>>;
      return typeof parsed === 'object' && parsed !== null ? parsed : {};
    } catch {
      // Framework-free by design (this lives in shared/utils), so no Nest
      // Logger here — but a malformed override must not vanish silently, or
      // the limiter would run on defaults while the operator believed
      // otherwise.
      console.warn(`Ignoring malformed ${ENV_OVERRIDE_VAR} env var (expected JSON object)`);
      return {};
    }
  }
}

function makeAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  return new DOMException('The operation was aborted.', 'AbortError');
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(makeAbortError(signal));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
