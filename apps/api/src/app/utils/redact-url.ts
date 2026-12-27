const SENSITIVE_QUERY_PARAM = /^(x[-_]?)?(api[-_]?key|token|access[-_]?token|secret|key)$/i;
const MAX_DECODE_LAYERS = 4;

function tolerantDecodeURIComponent(value: string): string {
  return value.replace(/(?:%[0-9a-fA-F]{2})+/g, (seq) => {
    try {
      return decodeURIComponent(seq);
    } catch {
      return seq.replace(/%[0-7][0-9a-fA-F]/g, (asciiHex) =>
        String.fromCharCode(parseInt(asciiHex.slice(1), 16)),
      );
    }
  });
}

function encodePreservingRedacted(value: string): string {
  return encodeURIComponent(value).replace(/%5BREDACTED%5D/gi, '[REDACTED]');
}

function isSensitiveParamName(rawKey: string): boolean {
  let candidate = rawKey.trim();
  if (SENSITIVE_QUERY_PARAM.test(candidate)) {
    return true;
  }
  for (let layer = 0; layer < MAX_DECODE_LAYERS; layer += 1) {
    if (!candidate.includes('%') && !candidate.includes('+')) {
      break;
    }
    const decoded = tolerantDecodeURIComponent(candidate.replace(/\+/g, ' ')).trim();
    if (decoded === candidate) {
      break;
    }
    candidate = decoded;
    if (SENSITIVE_QUERY_PARAM.test(candidate)) {
      return true;
    }
  }
  return false;
}

function tryDecodeAndRedact(
  raw: string,
  remainingLayers: number,
  redactFn: (decoded: string, nextLayers: number) => string,
): string | null {
  if (remainingLayers <= 0 || !raw.includes('%')) {
    return null;
  }
  let candidate = raw;
  let anyChanged = false;
  for (let layer = 1; layer <= remainingLayers; layer += 1) {
    if (!candidate.includes('%')) {
      break;
    }
    const decoded = tolerantDecodeURIComponent(candidate);
    if (decoded === candidate) {
      break;
    }
    candidate = decoded;
    const redacted = redactFn(candidate, 0);
    if (redacted !== candidate) {
      candidate = redacted;
      anyChanged = true;
    }
  }
  return anyChanged ? encodePreservingRedacted(candidate) : null;
}

function redactLiteralQueryString(query: string, remainingLayers: number): string {
  const prefixes: string[] = [];
  let current = query;

  while (true) {
    if (!current.includes('&')) {
      const eqIdx = current.indexOf('=');
      if (eqIdx > 0) {
        const rawKey = current.slice(0, eqIdx);
        const keyQIdx = rawKey.indexOf('?');
        if (keyQIdx !== -1) {
          prefixes.push(current.slice(0, keyQIdx + 1));
          current = current.slice(keyQIdx + 1);
          continue;
        }
        const rawVal = current.slice(eqIdx + 1);
        if (isSensitiveParamName(rawKey)) {
          prefixes.push(`${rawKey}=[REDACTED]`);
          return prefixes.join('');
        }
        if (rawVal.includes('#')) {
          let nextVal = redactLiteralToken(rawVal, remainingLayers);
          if (nextVal.includes('%')) {
            const decoded = tryDecodeAndRedact(nextVal, remainingLayers, redactLiteralToken);
            if (decoded !== null) {
              nextVal = decoded;
            }
          }
          prefixes.push(`${rawKey}=${nextVal}`);
          return prefixes.join('');
        }
        if (rawVal.includes('?')) {
          const qIdx = rawVal.indexOf('?');
          prefixes.push(`${rawKey}=${rawVal.slice(0, qIdx + 1)}`);
          current = rawVal.slice(qIdx + 1);
          continue;
        }
        if (rawVal.includes('%')) {
          const decodedRedacted = tryDecodeAndRedact(rawVal, remainingLayers, redactLiteralToken);
          if (decodedRedacted !== null) {
            prefixes.push(`${rawKey}=${decodedRedacted}`);
            return prefixes.join('');
          }
        }
        if (rawKey.includes('%')) {
          const decodedPair = tryDecodeAndRedact(current, remainingLayers, redactLiteralQueryString);
          if (decodedPair !== null) {
            prefixes.push(decodedPair);
            return prefixes.join('');
          }
        }
        prefixes.push(current);
        return prefixes.join('');
      }
      const qIdx = current.indexOf('?');
      if (qIdx !== -1) {
        prefixes.push(current.slice(0, qIdx + 1));
        current = current.slice(qIdx + 1);
        continue;
      }
      if (current.includes('%')) {
        const decodedPair = tryDecodeAndRedact(current, remainingLayers, redactLiteralQueryString);
        if (decodedPair !== null) {
          prefixes.push(decodedPair);
          return prefixes.join('');
        }
      }
      prefixes.push(current);
      return prefixes.join('');
    }

    const pairs = current.split('&');
    const redactedPairs = pairs.map((pair) => {
      const eqIdx = pair.indexOf('=');
      if (eqIdx > 0) {
        const rawKey = pair.slice(0, eqIdx);
        if (rawKey.includes('?')) {
          return redactLiteralQueryString(pair, remainingLayers);
        }
        const rawVal = pair.slice(eqIdx + 1);
        if (isSensitiveParamName(rawKey)) {
          return `${rawKey}=[REDACTED]`;
        }
        let nextVal = rawVal;
        if (rawVal.includes('?') || rawVal.includes('#')) {
          nextVal = redactLiteralToken(rawVal, remainingLayers);
        }
        if (nextVal.includes('%')) {
          const decodedRedacted = tryDecodeAndRedact(nextVal, remainingLayers, redactLiteralToken);
          if (decodedRedacted !== null) {
            nextVal = decodedRedacted;
          }
        }
        if (nextVal !== rawVal) {
          return `${rawKey}=${nextVal}`;
        }
        if (rawKey.includes('%')) {
          const decodedPair = tryDecodeAndRedact(pair, remainingLayers, redactLiteralQueryString);
          if (decodedPair !== null) {
            return decodedPair;
          }
        }
        return pair;
      }
      if (pair.includes('?')) {
        return redactLiteralQueryString(pair, remainingLayers);
      }
      if (pair.includes('%')) {
        const decodedPair = tryDecodeAndRedact(pair, remainingLayers, redactLiteralQueryString);
        if (decodedPair !== null) {
          return decodedPair;
        }
      }
      return pair;
    });

    prefixes.push(redactedPairs.join('&'));
    return prefixes.join('');
  }
}

function redactLiteralSegment(seg: string, remainingLayers: number): string {
  if (!seg || (!seg.includes('?') && !seg.includes('&') && !seg.includes('%'))) {
    return seg;
  }
  const qIdx = seg.indexOf('?');
  if (qIdx !== -1) {
    const query = seg.slice(qIdx + 1);
    const nextQuery = redactLiteralQueryString(query, remainingLayers);
    const literalRedacted = nextQuery !== query ? `${seg.slice(0, qIdx + 1)}${nextQuery}` : seg;
    if (literalRedacted.includes('%')) {
      const decoded = tryDecodeAndRedact(literalRedacted, remainingLayers, redactLiteralToken);
      if (decoded !== null) {
        return decoded;
      }
    }
    return literalRedacted;
  }
  if (seg.includes('&')) {
    const nextQuery = redactLiteralQueryString(seg, remainingLayers);
    if (nextQuery.includes('%')) {
      const decoded = tryDecodeAndRedact(nextQuery, remainingLayers, redactLiteralToken);
      if (decoded !== null) {
        return decoded;
      }
    }
    return nextQuery;
  }
  return tryDecodeAndRedact(seg, remainingLayers, redactLiteralToken) ?? seg;
}

function redactLiteralToken(tok: string, remainingLayers: number): string {
  if (!tok || (!tok.includes('?') && !tok.includes('&') && !tok.includes('%'))) {
    return tok;
  }
  if (!tok.includes('#')) {
    return redactLiteralSegment(tok, remainingLayers);
  }
  const parts = tok.split('#');
  let changed = false;
  const nextParts = parts.map((part) => {
    const next = redactLiteralSegment(part, remainingLayers);
    if (next !== part) changed = true;
    return next;
  });
  return changed ? nextParts.join('#') : tok;
}

/**
 * Redacts sensitive query parameters (e.g., `?apiKey=...` on SSE streams) so
 * credentials are never written to HTTP logs or echoed back in error payloads.
 */
export function redactSensitiveQueryParams(rawUrl: string): string {
  if (!rawUrl || (!rawUrl.includes('?') && !rawUrl.includes('&') && !rawUrl.includes('%'))) {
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
        const nextValues = values.map((v) => redactLiteralToken(v, MAX_DECODE_LAYERS));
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
 * such as NestJS NotFoundException messages or stack traces. Tokenizes prose
 * on whitespace first, then applies bounded layer-by-layer literal query
 * redaction to each token with iterative `?`-chain and `#`-fragment handling.
 */
export function redactSensitiveText(text: string): string {
  if (!text || (!text.includes('?') && !text.includes('&') && !text.includes('%'))) {
    return text;
  }
  return text.replace(/\S+/g, (token) => redactLiteralToken(token, MAX_DECODE_LAYERS));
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
