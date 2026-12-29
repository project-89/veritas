import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Agent as UndiciAgent } from 'undici';
import { SourceRateLimiter } from '@veritas/shared/utils';
import { assertPublicIpAddress, assertSafeHttpsUrl } from './netops-validation';

export type NetOpsPlatform = 'ioda' | 'cloudflare-radar' | 'ripestat' | 'crtsh' | 'rdap';

const DEFAULT_MAX_BYTES = 1_048_576; // 1 MiB
const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_MAX_WAIT_MS = 15_000;
const DEFAULT_CACHE_MAX_ENTRIES = 256;
const DEFAULT_CACHE_MAX_TOTAL_BYTES = 16 * 1024 * 1024; // 16 MiB
const USER_AGENT = 'Veritas/2.0 NetOpsPlugin (+https://github.com/project-89/veritas)';

function estimateCachedValueBytes(value: unknown): number {
  if (typeof value === 'string') return value.length * 2;
  if (value === null || value === undefined) return 64;
  if (typeof value === 'number' || typeof value === 'boolean') return 64;
  try {
    const serialized = JSON.stringify(value);
    return serialized ? serialized.length * 2 : 64;
  } catch {
    return 1024;
  }
}

export interface PinnedAddress {
  address: string;
  family: 4 | 6;
}

export function createPinnedDispatcher(pinned: ReadonlyArray<PinnedAddress>): UndiciAgent {
  const normalized: PinnedAddress[] = pinned.map((entry) => ({
    address: entry.address,
    family: entry.family,
  }));
  return new UndiciAgent({
    connect: {
      lookup: (
        _hostname: string,
        options: { all?: boolean; family?: number | 'IPv4' | 'IPv6' },
        callback: (
          err: NodeJS.ErrnoException | null,
          address: string | PinnedAddress[],
          family?: number,
        ) => void,
      ) => {
        const wantFamily =
          options?.family === 4 || options?.family === 'IPv4'
            ? 4
            : options?.family === 6 || options?.family === 'IPv6'
              ? 6
              : null;
        const filtered =
          wantFamily !== null ? normalized.filter((e) => e.family === wantFamily) : normalized;
        const candidates = filtered.length > 0 ? filtered : normalized;
        if (options?.all) {
          callback(null, candidates);
          return;
        }
        const first = candidates[0]!;
        callback(null, first.address, first.family);
      },
    },
  });
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(makeAbortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => undefined);
      reject(makeAbortError(signal));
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

export class NetOpsTtlCache {
  private readonly store = new Map<
    string,
    { value: unknown; createdAt: number; expiresAt: number; approxBytes: number }
  >();
  private totalBytes = 0;

  constructor(
    private readonly maxEntries = DEFAULT_CACHE_MAX_ENTRIES,
    private readonly nowFn: () => number = Date.now,
    private readonly maxTotalBytes = DEFAULT_CACHE_MAX_TOTAL_BYTES,
  ) {}

  private sweepExpired(now: number): void {
    for (const [k, entry] of this.store) {
      if (entry.expiresAt <= now) {
        this.store.delete(k);
        this.totalBytes -= entry.approxBytes;
      }
    }
    if (this.totalBytes < 0) this.totalBytes = 0;
  }

  get<T>(key: string, maxAgeMs?: number): T | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    const now = this.nowFn();
    if (entry.expiresAt <= now) {
      this.store.delete(key);
      this.totalBytes = Math.max(0, this.totalBytes - entry.approxBytes);
      return undefined;
    }
    // Enforce caller-specific max age without evicting entries valid for longer-TTL callers.
    if (
      maxAgeMs !== undefined &&
      Number.isFinite(maxAgeMs) &&
      maxAgeMs >= 0 &&
      now - entry.createdAt > maxAgeMs
    ) {
      return undefined;
    }
    // Refresh recency order for LRU eviction.
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value as T;
  }

  set<T>(key: string, value: T, ttlMs: number): void {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) return;
    const now = this.nowFn();
    const approxBytes = estimateCachedValueBytes(value);
    const existing = this.store.get(key);
    if (existing) {
      this.store.delete(key);
      this.totalBytes = Math.max(0, this.totalBytes - existing.approxBytes);
    }
    if (approxBytes > this.maxTotalBytes) {
      return;
    }
    this.sweepExpired(now);
    while (
      this.store.size >= this.maxEntries ||
      this.totalBytes + approxBytes > this.maxTotalBytes
    ) {
      const oldest = this.store.keys().next().value;
      if (oldest === undefined) break;
      const oldestEntry = this.store.get(oldest);
      this.store.delete(oldest);
      if (oldestEntry) {
        this.totalBytes = Math.max(0, this.totalBytes - oldestEntry.approxBytes);
      }
    }
    this.store.set(key, { value, createdAt: now, expiresAt: now + ttlMs, approxBytes });
    this.totalBytes += approxBytes;
  }

  clear(): void {
    this.store.clear();
    this.totalBytes = 0;
  }

  get size(): number {
    return this.store.size;
  }

  get byteSize(): number {
    return this.totalBytes;
  }
}

export interface NetOpsHttpRequestOptions<T = unknown> {
  platform: NetOpsPlatform;
  url: string;
  cacheKey?: string;
  cacheTtlMs?: number;
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  maxWaitMs?: number;
  signal?: AbortSignal;
  /** Runs after JSON.parse and before caching; throw NetOpsHttpError to reject app-level error envelopes. */
  validate?: (parsed: T) => void;
}

export interface NetOpsHttpClientDeps {
  fetchFn?: typeof fetch;
  rateLimiter?: SourceRateLimiter;
  cache?: NetOpsTtlCache;
  nowFn?: () => number;
  lookupFn?: (hostname: string) => Promise<ReadonlyArray<{ address: string }>>;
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

interface InFlightEntry {
  cacheKey: string;
  promise: Promise<unknown>;
  controller: AbortController;
  waiters: number;
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  return (err as { name?: unknown }).name === 'AbortError';
}

function makeAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  return new DOMException('The operation was aborted.', 'AbortError');
}

export function redactSecretToken(msg: string, token: string): string {
  const out = msg
    .replace(/\bAuthorization\s*:\s*[^\r\n,;]+/gi, 'Authorization: [REDACTED]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]');
  const trimmed = token.trim();
  if (!trimmed) return out;
  if (trimmed.length >= 6) {
    return out.split(trimmed).join('[REDACTED]');
  }
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const lead = /^[A-Za-z0-9_-]/.test(trimmed) ? '(?<![A-Za-z0-9_-])' : '';
  const trail = /[A-Za-z0-9_-]$/.test(trimmed) ? '(?![A-Za-z0-9_-])' : '';
  return out.replace(new RegExp(`${lead}${escaped}${trail}`, 'g'), '[REDACTED]');
}

function redactAuthMessage(msg: string, headers?: Record<string, string>): string {
  const auth = headers?.['Authorization'] ?? headers?.['authorization'] ?? '';
  const token = auth.replace(/^Bearer\s+/i, '').trim();
  return redactSecretToken(msg, token);
}

function cancelResponseBody(response: Response | undefined): void {
  try {
    const body = response?.body;
    const cancel = body?.cancel;
    if (body && typeof cancel === 'function') {
      void cancel.call(body).catch(() => undefined);
    }
  } catch {
    // ignore body cancellation errors
  }
}

function createCombinedSignal(
  parentSignal: AbortSignal,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const onParentAbort = () => {
    controller.abort(makeAbortError(parentSignal));
  };
  if (parentSignal.aborted) {
    onParentAbort();
  } else {
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
  }, timeoutMs);
  timer.unref?.();

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal.removeEventListener('abort', onParentAbort);
    },
  };
}

async function readBodyBounded(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  if (signal.aborted) {
    cancelResponseBody(response);
    throw makeAbortError(signal);
  }

  const contentLength = response.headers?.get?.('content-length');
  if (contentLength) {
    const parsedLen = Number(contentLength);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      cancelResponseBody(response);
      throw new NetOpsHttpError(`Response exceeds byte limit (${maxBytes})`, response.status);
    }
  }

  const body = response.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const decoder = new TextDecoder('utf-8');
    let totalBytes = 0;
    const chunks: string[] = [];
    const onAbort = () => {
      void reader.cancel().catch(() => undefined);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      for (;;) {
        if (signal.aborted) {
          await reader.cancel().catch(() => undefined);
          throw makeAbortError(signal);
        }
        const { done, value } = await reader.read();
        if (signal.aborted) {
          await reader.cancel().catch(() => undefined);
          throw makeAbortError(signal);
        }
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
      if (signal.aborted) {
        throw makeAbortError(signal);
      }
      return chunks.join('');
    } finally {
      signal.removeEventListener('abort', onAbort);
      try {
        reader.releaseLock();
      } catch {
        // ignore if already released/canceled
      }
    }
  }

  const text = await response.text();
  if (signal.aborted) {
    throw makeAbortError(signal);
  }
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
  private readonly usesDefaultFetch: boolean;
  private readonly rateLimiter: SourceRateLimiter;
  private readonly cache: NetOpsTtlCache;
  private readonly lookupFn?: (hostname: string) => Promise<ReadonlyArray<{ address: string }>>;
  private readonly inFlight = new Map<string, InFlightEntry>();

  constructor(deps: NetOpsHttpClientDeps = {}) {
    this.usesDefaultFetch = !deps.fetchFn;
    this.fetchFn = deps.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
    this.rateLimiter = deps.rateLimiter ?? SourceRateLimiter.instance;
    this.cache = deps.cache ?? new NetOpsTtlCache(DEFAULT_CACHE_MAX_ENTRIES, deps.nowFn);
    this.lookupFn =
      deps.lookupFn ?? (deps.fetchFn ? undefined : (host) => dnsLookup(host, { all: true }));
  }

  private async assertSafeResolvedHost(
    url: URL,
    platform: NetOpsPlatform,
    signal: AbortSignal,
  ): Promise<PinnedAddress[]> {
    if (!this.lookupFn) return [];
    const bareHost = url.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    const ipFamily = isIP(bareHost);
    if (ipFamily !== 0) {
      try {
        assertPublicIpAddress(bareHost);
      } catch (err) {
        throw new NetOpsHttpError(
          err instanceof Error ? err.message : String(err),
          undefined,
          platform,
        );
      }
      return [{ address: bareHost, family: ipFamily === 6 ? 6 : 4 }];
    }
    let addrs: ReadonlyArray<{ address: string }>;
    try {
      addrs = await raceWithSignal(this.lookupFn(bareHost), signal);
    } catch (err) {
      if (isAbortError(err) || (err instanceof Error && err.name === 'TimeoutError')) {
        throw err;
      }
      throw new NetOpsHttpError(
        `${platform} DNS lookup failed for ${bareHost}: ${err instanceof Error ? err.message : String(err)}`,
        undefined,
        platform,
      );
    }
    if (!Array.isArray(addrs) || addrs.length === 0) {
      throw new NetOpsHttpError(
        `${platform} DNS lookup returned no addresses for ${bareHost}`,
        undefined,
        platform,
      );
    }
    const pinned: PinnedAddress[] = [];
    for (const entry of addrs) {
      const addr = entry?.address ?? '';
      try {
        assertPublicIpAddress(addr);
      } catch (err) {
        throw new NetOpsHttpError(
          err instanceof Error ? err.message : String(err),
          undefined,
          platform,
        );
      }
      const cleaned = addr.trim().replace(/^\[|\]$/g, '');
      const fam = isIP(cleaned);
      if (fam === 4 || fam === 6) {
        pinned.push({ address: cleaned, family: fam });
      }
    }
    return pinned;
  }

  getCacheSize(): number {
    return this.cache.size;
  }

  clearCache(): void {
    this.cache.clear();
  }

  async getJson<T>(options: NetOpsHttpRequestOptions<T>): Promise<T> {
    if (options.signal?.aborted) {
      throw makeAbortError(options.signal);
    }

    const cacheKey = options.cacheKey ?? `${options.platform}:${options.url}`;
    const ttlMs = options.cacheTtlMs ?? 0;

    if (ttlMs > 0) {
      const cached = this.cache.get<T>(cacheKey, ttlMs);
      if (cached !== undefined) {
        if (options.validate) {
          options.validate(cached);
        }
        return cached;
      }
    }

    let entry = this.inFlight.get(cacheKey);
    if (entry && entry.controller.signal.aborted) {
      this.inFlight.delete(cacheKey);
      entry = undefined;
    }
    const joinedExisting = Boolean(entry);
    if (!entry) {
      const controller = new AbortController();
      const created: InFlightEntry = {
        cacheKey,
        promise: Promise.resolve(undefined),
        controller,
        waiters: 0,
      };
      created.promise = this.executeWithRedirects<T>(options, controller.signal)
        .then((parsed) => {
          if (controller.signal.aborted) {
            throw makeAbortError(controller.signal);
          }
          if (ttlMs > 0) {
            this.cache.set(cacheKey, parsed, ttlMs);
          }
          return parsed;
        })
        .finally(() => {
          if (this.inFlight.get(cacheKey) === created) {
            this.inFlight.delete(cacheKey);
          }
        });
      // Always retain a rejection handler so aborting all callers never leaks unhandledRejection.
      created.promise.catch(() => undefined);
      this.inFlight.set(cacheKey, created);
      entry = created;
    }

    const value = await this.awaitInFlight<T>(entry, options.signal);
    if (joinedExisting && options.validate) {
      options.validate(value);
    }
    return value;
  }

  private awaitInFlight<T>(entry: InFlightEntry, signal?: AbortSignal): Promise<T> {
    entry.waiters += 1;
    let released = false;
    const releaseWaiter = (aborted: boolean) => {
      if (released) return;
      released = true;
      entry.waiters -= 1;
      if (aborted && entry.waiters <= 0) {
        if (this.inFlight.get(entry.cacheKey) === entry) {
          this.inFlight.delete(entry.cacheKey);
        }
        entry.controller.abort(makeAbortError(signal));
      }
    };

    if (!signal) {
      return (entry.promise as Promise<T>).finally(() => releaseWaiter(false));
    }

    if (signal.aborted) {
      releaseWaiter(true);
      return Promise.reject(makeAbortError(signal));
    }

    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        releaseWaiter(true);
        reject(makeAbortError(signal));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      (entry.promise as Promise<T>).then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          releaseWaiter(false);
          resolve(value);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          releaseWaiter(false);
          reject(err);
        },
      );
    });
  }

  private async executeWithRedirects<T>(
    options: NetOpsHttpRequestOptions<T>,
    sharedSignal: AbortSignal,
  ): Promise<T> {
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxWaitMs = options.maxWaitMs ?? Math.min(timeoutMs, DEFAULT_MAX_WAIT_MS);
    const maxRedirects = options.maxRedirects ?? 0;

    let currentUrl = assertSafeHttpsUrl(options.url);
    const initialOrigin = currentUrl.origin;
    let currentHeaders: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
      ...(options.headers ?? {}),
    };

    for (let hop = 0; hop <= maxRedirects; hop++) {
      if (sharedSignal.aborted) {
        throw makeAbortError(sharedSignal);
      }

      const step = await this.rateLimiter.schedule<
        { kind: 'json'; value: T } | { kind: 'redirect'; nextUrl: URL }
      >(
        options.platform,
        async () => {
          const combined = createCombinedSignal(sharedSignal, timeoutMs);
          let response: Response | undefined;
          let dispatcher: UndiciAgent | undefined;
          try {
            const pinned = await this.assertSafeResolvedHost(
              currentUrl,
              options.platform,
              combined.signal,
            );
            const init: RequestInit & { dispatcher?: UndiciAgent } = {
              method: 'GET',
              headers: currentHeaders,
              redirect: 'manual',
              signal: combined.signal,
            };
            if (this.usesDefaultFetch && pinned.length > 0) {
              dispatcher = createPinnedDispatcher(pinned);
              init.dispatcher = dispatcher;
            }
            response = await this.fetchFn(currentUrl.toString(), init);

            if (isRedirectStatus(response.status)) {
              const location = response.headers?.get?.('location');
              cancelResponseBody(response);
              if (hop >= maxRedirects) {
                throw new NetOpsHttpError(
                  `${options.platform} exceeded max redirects (${maxRedirects})`,
                  response.status,
                  options.platform,
                );
              }
              if (!location) {
                throw new NetOpsHttpError(
                  `${options.platform} returned HTTP ${response.status} without Location header`,
                  response.status,
                  options.platform,
                );
              }
              const nextUrl = assertSafeHttpsUrl(new URL(location, currentUrl).toString());
              return { kind: 'redirect', nextUrl };
            }

            if (response.status === 429 || response.status === 502 || response.status === 503) {
              const retryAfterMs = response.headers
                ? SourceRateLimiter.retryAfterMsFrom(response.headers)
                : undefined;
              const fallbackCooldown = response.status === 429 ? undefined : 15_000;
              this.rateLimiter.notifyRateLimited(
                options.platform,
                retryAfterMs ?? fallbackCooldown,
              );
              cancelResponseBody(response);
              throw new NetOpsHttpError(
                `${options.platform} returned HTTP ${response.status}`,
                response.status,
                options.platform,
              );
            }

            if (!response.ok) {
              cancelResponseBody(response);
              throw new NetOpsHttpError(
                `${options.platform} returned HTTP ${response.status}`,
                response.status,
                options.platform,
              );
            }

            const bodyText = await readBodyBounded(response, maxBytes, combined.signal);
            if (combined.signal.aborted || sharedSignal.aborted) {
              throw makeAbortError(combined.signal.aborted ? combined.signal : sharedSignal);
            }
            let parsed: T;
            try {
              parsed = JSON.parse(bodyText) as T;
            } catch {
              throw new NetOpsHttpError(
                `${options.platform} returned non-JSON response`,
                response.status,
                options.platform,
              );
            }
            if (options.validate) {
              options.validate(parsed);
            }
            return { kind: 'json', value: parsed };
          } catch (err) {
            const rawMsg =
              err instanceof Error
                ? err.message
                : err &&
                    typeof err === 'object' &&
                    typeof (err as { message?: unknown }).message === 'string'
                  ? (err as { message: string }).message
                  : String(err);
            const redacted = redactAuthMessage(rawMsg, options.headers);
            const rawCause =
              err instanceof Error && 'cause' in err && err.cause !== undefined
                ? String(err.cause)
                : '';
            const causeHadSecret =
              rawCause.length > 0 && redactAuthMessage(rawCause, options.headers) !== rawCause;
            if (isAbortError(err)) {
              if (redacted !== rawMsg || causeHadSecret) {
                throw new DOMException(redacted, 'AbortError');
              }
              throw err;
            }
            if (err instanceof NetOpsHttpError) {
              if (redacted !== rawMsg || causeHadSecret) {
                throw new NetOpsHttpError(redacted, err.status, err.platform);
              }
              throw err;
            }
            if (err instanceof Error && err.name === 'TimeoutError') {
              const timeoutErr = new DOMException(redacted, 'TimeoutError');
              throw timeoutErr;
            }
            throw new NetOpsHttpError(redacted, response?.status, options.platform);
          } finally {
            if (dispatcher) {
              void dispatcher.close().catch(() => undefined);
            }
            combined.cleanup();
          }
        },
        { signal: sharedSignal, maxWaitMs },
      );

      if (step.kind === 'json') {
        return step.value;
      }

      if (step.nextUrl.origin !== initialOrigin) {
        const stripped: Record<string, string> = {};
        for (const [k, v] of Object.entries(currentHeaders)) {
          const lk = k.toLowerCase();
          if (lk === 'authorization' || lk === 'cookie') continue;
          stripped[k] = v;
        }
        currentHeaders = stripped;
      }
      currentUrl = step.nextUrl;
    }

    throw new NetOpsHttpError(
      `${options.platform} request failed after redirect limit`,
      undefined,
      options.platform,
    );
  }
}
