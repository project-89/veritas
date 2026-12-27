const SENSITIVE_QUERY_PARAM = /^(x[-_]?)?(api[-_]?key|token|access[-_]?token|secret|key)$/i;
const MAX_ENCODED_LAYERS = 3;

function safeDecodeComponent(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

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
  if (!rawUrl || (!rawUrl.includes('?') && !rawUrl.includes('&'))) {
    return rawUrl;
  }

  // Redact raw text first so nested delimiters (e.g. `?next=/stream?apiKey=INNER&token=OUTER`)
  // are caught before URLSearchParams serialization percent-encodes them.
  const preRedacted = redactSensitiveText(rawUrl);

  try {
    const parsed = new URL(preRedacted, 'http://localhost');
    let changed = false;
    for (const key of Array.from(new Set(parsed.searchParams.keys()))) {
      const values = parsed.searchParams.getAll(key);
      if (isSensitiveParamName(key)) {
        if (values.some((v) => v !== '[REDACTED]')) {
          parsed.searchParams.delete(key);
          for (let i = 0; i < values.length; i += 1) {
            parsed.searchParams.append(key, '[REDACTED]');
          }
          changed = true;
        }
      } else {
        const nextValues = values.map((v) => redactSensitiveText(v));
        if (nextValues.some((v, idx) => v !== values[idx])) {
          parsed.searchParams.delete(key);
          for (const nextVal of nextValues) {
            parsed.searchParams.append(key, nextVal);
          }
          changed = true;
        }
      }
    }
    if (!changed) {
      return preRedacted;
    }
    const query = parsed.search.replace(/%5BREDACTED%5D/gi, '[REDACTED]');
    return `${parsed.pathname}${query}${parsed.hash}`;
  } catch {
    return preRedacted;
  }
}

/**
 * Redacts sensitive query parameter values embedded inside arbitrary strings
 * such as NestJS NotFoundException messages or stack traces. Matches decoded
 * parameter names (e.g. `api%4Bey`) and redacts the entire query value using
 * a single-pass iterative scanner (O(n) time, O(1) stack).
 */
export function redactSensitiveText(text: string, decodeDepth = 0): string {
  if (!text || (!text.includes('?') && !text.includes('&'))) {
    return text;
  }

  const len = text.length;
  const parts: string[] = [];
  let lastFlush = 0;
  let i = 0;

  while (i < len) {
    const ch = text[i];
    if (ch !== '?' && ch !== '&') {
      i += 1;
      continue;
    }

    let keyEnd = i + 1;
    while (keyEnd < len) {
      const code = text.charCodeAt(keyEnd);
      if (
        code === 61 || // '='
        code === 63 || // '?'
        code === 38 || // '&'
        code === 35 || // '#'
        code <= 32 ||
        (code >= 128 && /\s/.test(text[keyEnd]!))
      ) {
        break;
      }
      keyEnd += 1;
    }

    if (keyEnd > i + 1 && keyEnd < len && text.charCodeAt(keyEnd) === 61) {
      const rawKey = text.slice(i + 1, keyEnd);
      if (isSensitiveParamName(rawKey)) {
        let valEnd = keyEnd + 1;
        while (valEnd < len) {
          const code = text.charCodeAt(valEnd);
          if (
            code === 38 || // '&'
            code === 35 || // '#'
            code <= 32 ||
            (code >= 128 && /\s/.test(text[valEnd]!))
          ) {
            break;
          }
          valEnd += 1;
        }
        parts.push(text.slice(lastFlush, keyEnd + 1), '[REDACTED]');
        lastFlush = valEnd;
        i = valEnd;
        continue;
      }

      // Non-sensitive param: scan disjoint segment up to the next ?, &, #, or whitespace.
      let valEnd = keyEnd + 1;
      while (valEnd < len) {
        const code = text.charCodeAt(valEnd);
        if (
          code === 63 || // '?'
          code === 38 || // '&'
          code === 35 || // '#'
          code <= 32 ||
          (code >= 128 && /\s/.test(text[valEnd]!))
        ) {
          break;
        }
        valEnd += 1;
      }

      if (decodeDepth < MAX_ENCODED_LAYERS) {
        const rawVal = text.slice(keyEnd + 1, valEnd);
        if (rawVal.includes('%')) {
          let candidate = rawVal;
          for (let layer = 0; layer < MAX_ENCODED_LAYERS - decodeDepth; layer += 1) {
            const decoded = safeDecodeComponent(candidate);
            if (decoded === null || decoded === candidate) {
              break;
            }
            candidate = decoded;
            if (candidate.includes('?') || candidate.includes('&')) {
              const redactedCandidate = redactSensitiveText(candidate, decodeDepth + 1);
              if (redactedCandidate !== candidate) {
                const encodedRedacted = encodeURIComponent(redactedCandidate).replace(
                  /%5BREDACTED%5D/gi,
                  '[REDACTED]',
                );
                parts.push(text.slice(lastFlush, keyEnd + 1), encodedRedacted);
                lastFlush = valEnd;
              }
              break;
            }
          }
        }
      }

      i = valEnd;
      continue;
    }

    i += 1;
  }

  if (lastFlush === 0) {
    return text;
  }
  parts.push(text.slice(lastFlush));
  return parts.join('');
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
