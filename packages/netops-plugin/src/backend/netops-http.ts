import { SourceRateLimiter } from '@veritas/shared/utils';
import { assertSafeHttpsUrl } from './netops-validation';

export type NetOpsPlatform = 'ioda' | 'cloudflare-radar' | 'ripestat' | 'crtsh' | 'rdap';

const DEFAULT_MAX_BYTES = 1_048_576; // 1 MiB
const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_CACHE_MAX_ENTRIES = 256;
const USER_AGENT = 'Veritas/2.0 NetOpsPlugin (+https://github.com/project-89/veritas)';

export class NetOpsTtlCache {
  private readonly store = new Map<string, { value: unknown; expiresAt: number }>();

  constructor(
    private readonly maxEntries = DEFAULT_CACHE_MAX_ENTRIES,
    private readonly nowFn: () => number = Date.now,
  ) {}

  get<T>(key: string): T | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.nowFn()) {
      this.store.delete(key);
      return undefined;
    }
    // Refresh recency order for LRU eviction.
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value as T;
  }

  set<T>(key: string, value: T, ttlMs: number): void {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) return;
    if (this.store.has(key)) {
      this.store.delete(key);
    }
    while (this.store.size >= this.maxEntries) {
      const oldest = this.store.keys().next().value;
      if (oldest === undefined) break;
      this.store.delete(oldest);
    }
    this.store.set(key, { value, expiresAt: this.nowFn() + ttlMs });
  }

  clear(): void {
    this.store.clear();
  }

  get size(): number {
    return this.store.size;
  }
}

export interface NetOpsHttpRequestOptions {
  platform: NetOpsPlatform;
  url: string;
  cacheKey?: string;
  cacheTtlMs?: number;
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  signal?: AbortSignal;
}

export interface NetOpsHttpClientDeps {
  fetchFn?: typeof fetch;
  rateLimiter?: SourceRateLimiter;
  cache?: NetOpsTtlCache;
  nowFn?: () => number;
}

export class NetOpsHttpError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly platform?: NetOpsPlatform,
  ) {
    super(message);
    this.name = 'NetOpsHttpError';
  }
}

function redactAuthMessage(msg: string, headers?: Record<string, string>): string {
  const auth = headers?.['Authorization'] ?? headers?.['authorization'];
  if (!auth) return msg;
  const token = auth.replace(/^Bearer\s+/i, '').trim();
  if (!token || token.length < 6) return msg;
  return msg.split(token).join('[REDACTED]');
}

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new DOMException('The operation was aborted.', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new DOMException('The operation was aborted.', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

async function readBodyBounded(response: Response, maxBytes: number): Promise<string> {
  const contentLength = response.headers?.get?.('content-length');
  if (contentLength) {
    const parsedLen = Number(contentLength);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      throw new NetOpsHttpError(`Response exceeds byte limit (${maxBytes})`, response.status);
    }
  }

  const body = response.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const decoder = new TextDecoder('utf-8');
    let totalBytes = 0;
    const chunks: string[] = [];
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new NetOpsHttpError(`Response exceeds byte limit (${maxBytes})`, response.status);
        }
        chunks.push(decoder.decode(value, { stream: true }));
      }
      chunks.push(decoder.decode());
      return chunks.join('');
    } finally {
      reader.releaseLock();
    }
  }

  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new NetOpsHttpError(`Response exceeds byte limit (${maxBytes})`, response.status);
  }
  return text;
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

export class NetOpsHttpClient {
  private readonly fetchFn: typeof fetch;
  private readonly rateLimiter: SourceRateLimiter;
  private readonly cache: NetOpsTtlCache;
  private readonly inFlight = new Map<string, Promise<unknown>>();

  constructor(deps: NetOpsHttpClientDeps = {}) {
    this.fetchFn = deps.fetchFn ?? fetch;
    this.rateLimiter = deps.rateLimiter ?? SourceRateLimiter.instance;
    this.cache = deps.cache ?? new NetOpsTtlCache(DEFAULT_CACHE_MAX_ENTRIES, deps.nowFn);
  }

  getCacheSize(): number {
    return this.cache.size;
  }

  clearCache(): void {
    this.cache.clear();
  }

  async getJson<T>(options: NetOpsHttpRequestOptions): Promise<T> {
    const cacheKey = options.cacheKey ?? `${options.platform}:${options.url}`;
    const ttlMs = options.cacheTtlMs ?? 0;

    if (ttlMs > 0) {
      const cached = this.cache.get<T>(cacheKey);
      if (cached !== undefined) return cached;
    }

    const existing = this.inFlight.get(cacheKey) as Promise<T> | undefined;
    if (existing) {
      // Caller aborts unsubscribe only this waiter; the shared upstream fetch continues.
      return raceWithSignal(existing, options.signal);
    }

    const run = this.executeWithRedirects<T>(options)
      .then((parsed) => {
        if (ttlMs > 0) {
          this.cache.set(cacheKey, parsed, ttlMs);
        }
        return parsed;
      })
      .finally(() => {
        this.inFlight.delete(cacheKey);
      });

    this.inFlight.set(cacheKey, run);
    return raceWithSignal(run, options.signal);
  }

  private async executeWithRedirects<T>(options: NetOpsHttpRequestOptions): Promise<T> {
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxRedirects = options.maxRedirects ?? 0;

    let currentUrl = assertSafeHttpsUrl(options.url);
    const initialOrigin = currentUrl.origin;
    let currentHeaders: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
      ...(options.headers ?? {}),
    };

    for (let hop = 0; hop <= maxRedirects; hop++) {
      const response = await this.rateLimiter.schedule(options.platform, () =>
        this.fetchFn(currentUrl.toString(), {
          method: 'GET',
          headers: currentHeaders,
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
        }),
      );

      if (isRedirectStatus(response.status)) {
        if (hop >= maxRedirects) {
          throw new NetOpsHttpError(
            `${options.platform} exceeded max redirects (${maxRedirects})`,
            response.status,
            options.platform,
          );
        }
        const location = response.headers?.get?.('location');
        if (!location) {
          throw new NetOpsHttpError(
            `${options.platform} returned HTTP ${response.status} without Location header`,
            response.status,
            options.platform,
          );
        }
        const nextUrl = assertSafeHttpsUrl(new URL(location, currentUrl).toString());
        if (nextUrl.origin !== initialOrigin) {
          const stripped: Record<string, string> = {};
          for (const [k, v] of Object.entries(currentHeaders)) {
            const lk = k.toLowerCase();
            if (lk === 'authorization' || lk === 'cookie') continue;
            stripped[k] = v;
          }
          currentHeaders = stripped;
        }
        currentUrl = nextUrl;
        continue;
      }

      if (response.status === 429 || response.status === 502 || response.status === 503) {
        const retryAfterMs = response.headers
          ? SourceRateLimiter.retryAfterMsFrom(response.headers)
          : undefined;
        const fallbackCooldown = response.status === 429 ? undefined : 15_000;
        this.rateLimiter.notifyRateLimited(options.platform, retryAfterMs ?? fallbackCooldown);
        throw new NetOpsHttpError(
          `${options.platform} returned HTTP ${response.status}`,
          response.status,
          options.platform,
        );
      }

      if (!response.ok) {
        throw new NetOpsHttpError(
          `${options.platform} returned HTTP ${response.status}`,
          response.status,
          options.platform,
        );
      }

      let bodyText: string;
      try {
        bodyText = await readBodyBounded(response, maxBytes);
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        throw new NetOpsHttpError(
          redactAuthMessage(rawMsg, options.headers),
          response.status,
          options.platform,
        );
      }

      try {
        return JSON.parse(bodyText) as T;
      } catch {
        throw new NetOpsHttpError(
          `${options.platform} returned non-JSON response`,
          response.status,
          options.platform,
        );
      }
    }

    throw new NetOpsHttpError(
      `${options.platform} request failed after redirect limit`,
      undefined,
      options.platform,
    );
  }
}
