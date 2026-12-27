const SENSITIVE_QUERY_PARAM = /^(x[-_]?)?(api[-_]?key|token|access[-_]?token|secret|key)$/i;
const QUERY_PAIR_RE = /([?&])([^?&#=\s]+)=([^&#\s]*)/g;

function safeDecodeParamName(rawKey: string): string {
  try {
    return decodeURIComponent(rawKey.replace(/\+/g, ' '));
  } catch {
    return rawKey;
  }
}

function isSensitiveParamName(rawKey: string): boolean {
  const trimmedRaw = rawKey.trim();
  const decoded = safeDecodeParamName(trimmedRaw).trim();
  return SENSITIVE_QUERY_PARAM.test(trimmedRaw) || SENSITIVE_QUERY_PARAM.test(decoded);
}

/**
 * Redacts sensitive query parameters (e.g., `?apiKey=...` on SSE streams) so
 * credentials are never written to HTTP logs or echoed back in error payloads.
 */
export function redactSensitiveQueryParams(rawUrl: string): string {
  if (!rawUrl || !rawUrl.includes('?')) {
    return rawUrl;
  }

  try {
    const parsed = new URL(rawUrl, 'http://localhost');
    let changed = false;
    for (const key of Array.from(new Set(parsed.searchParams.keys()))) {
      if (isSensitiveParamName(key)) {
        const count = parsed.searchParams.getAll(key).length;
        parsed.searchParams.delete(key);
        for (let i = 0; i < count; i += 1) {
          parsed.searchParams.append(key, '[REDACTED]');
        }
        changed = true;
      }
    }
    if (!changed) {
      return rawUrl;
    }
    const query = parsed.search.replace(/%5BREDACTED%5D/gi, '[REDACTED]');
    return `${parsed.pathname}${query}${parsed.hash}`;
  } catch {
    return redactSensitiveText(rawUrl);
  }
}

/**
 * Redacts sensitive query parameter values embedded inside arbitrary strings
 * such as NestJS NotFoundException messages or stack traces. Matches decoded
 * parameter names (e.g. `api%4Bey`) and redacts the entire query value.
 */
export function redactSensitiveText(text: string): string {
  if (!text || (!text.includes('?') && !text.includes('&'))) {
    return text;
  }
  return text.replace(QUERY_PAIR_RE, (_match, sep: string, rawKey: string, rawVal: string) => {
    if (isSensitiveParamName(rawKey)) {
      return `${sep}${rawKey}=[REDACTED]`;
    }
    if (rawVal.includes('?') || rawVal.includes('&')) {
      return `${sep}${rawKey}=${redactSensitiveText(rawVal)}`;
    }
    return `${sep}${rawKey}=${rawVal}`;
  });
}

/**
 * Recursively redacts sensitive query parameter values inside strings, arrays,
 * and plain objects while guarding against circular references.
 */
export function redactSensitiveValue<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value === 'string') {
    return redactSensitiveText(value) as T;
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return '[Circular]' as T;
  }
  if (Array.isArray(value)) {
    seen.add(value);
    return value.map((item) => redactSensitiveValue(item, seen)) as T;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return value;
  }
  seen.add(value);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = redactSensitiveValue(v, seen);
  }
  return out as T;
}
