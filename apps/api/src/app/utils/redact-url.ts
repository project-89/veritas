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
  for (let layer = 1; layer <= remainingLayers; layer += 1) {
    const decoded = tolerantDecodeURIComponent(candidate);
    if (decoded === candidate) {
      break;
    }
    candidate = decoded;
    const redacted = redactFn(candidate, remainingLayers - layer);
    if (redacted !== candidate) {
      return encodePreservingRedacted(redacted);
    }
  }
  return null;
}

/**
 * Redacts a single `#`-free, `&`-free query pair using monotonically advancing
 * forward cursors so `?`-chains run in strict O(n) time and O(1) stack.
 */
function redactAmpFreePair(pair: string, remainingLayers: number): string {
  const len = pair.length;
  const parts: string[] = [];
  let lastFlush = 0;
  let pos = 0;
  let nextQ = pair.indexOf('?', 0);
  let nextEq = pair.indexOf('=', 0);
  let nextPct = pair.indexOf('%', 0);
  let encodedPrefixStart = -1;

  while (pos < len) {
    if (nextQ !== -1 && nextQ < pos) nextQ = pair.indexOf('?', pos);
    if (nextEq !== -1 && nextEq < pos) nextEq = pair.indexOf('=', pos);
    if (nextPct !== -1 && nextPct < pos) nextPct = pair.indexOf('%', pos);

    // Case 1: No '=' left in remainder.
    if (nextEq === -1) {
      if (nextQ !== -1) {
        const lastQ = pair.lastIndexOf('?');
        if (encodedPrefixStart === -1 && nextPct !== -1 && nextPct < lastQ) {
          encodedPrefixStart = pos;
        }
        pos = lastQ + 1;
        if (nextPct !== -1 && nextPct < pos) nextPct = pair.indexOf('%', pos);
      }
      if (nextPct !== -1) {
        const tail = pair.slice(pos);
        const decodedTail = tryDecodeAndRedact(tail, remainingLayers, redactLiteralToken);
        if (decodedTail !== null) {
          parts.push(pair.slice(lastFlush, pos), decodedTail);
          lastFlush = len;
        }
      }
      break;
    }

    // Case 2: '?' precedes '=' -> valueless prefix (e.g. `/events?apiKey=1` or `flag?flag?apiKey=1`).
    if (nextQ !== -1 && nextQ < nextEq) {
      if (encodedPrefixStart === -1 && nextPct !== -1 && nextPct < nextQ) {
        encodedPrefixStart = pos;
      }
      pos = nextQ + 1;
      continue;
    }

    // Case 3: '=' precedes any '?' -> `rawKey = pair.slice(pos, nextEq)`.
    const rawKey = pair.slice(pos, nextEq);
    const valStart = nextEq + 1;

    if (isSensitiveParamName(rawKey)) {
      if (pair.slice(valStart) !== '[REDACTED]') {
        parts.push(pair.slice(lastFlush, valStart), '[REDACTED]');
        lastFlush = len;
      }
      break;
    }

    // Non-sensitive key with a later '?' in its value (e.g. `a=?a=?...` or `next=/stream?apiKey=1`).
    if (nextQ !== -1) {
      if (encodedPrefixStart === -1 && nextPct !== -1 && nextPct < nextQ) {
        const valPct = pair.indexOf('%', valStart);
        encodedPrefixStart = valPct !== -1 && valPct < nextQ ? valStart : pos;
      }
      pos = nextQ + 1;
      continue;
    }

    // Leaf non-sensitive `rawKey=rawVal` (no '?' left).
    if (nextPct !== -1 && pair.indexOf('%', valStart) !== -1) {
      const rawVal = pair.slice(valStart);
      const decodedVal = tryDecodeAndRedact(rawVal, remainingLayers, redactLiteralToken);
      if (decodedVal !== null) {
        parts.push(pair.slice(lastFlush, valStart), decodedVal);
        lastFlush = len;
        break;
      }
    }
    if (nextPct !== -1 && nextPct < nextEq) {
      const fullPair = pair.slice(pos);
      const decodedPair = tryDecodeAndRedact(fullPair, remainingLayers, redactLiteralToken);
      if (decodedPair !== null) {
        parts.push(pair.slice(lastFlush, pos), decodedPair);
        lastFlush = len;
      }
    }
    break;
  }

  const literalResult = lastFlush === 0 ? pair : `${parts.join('')}${pair.slice(lastFlush)}`;

  // If an earlier prefix before '?' contained '%' (e.g. `%2Fstream%3FapiKey%3Dfoo?token=[REDACTED]`
  // or `%2Fstream%3FapiKey%3Dfoo?INNER`), decode and redact the whole pair so mixed-depth
  // encoded prefixes before '?' are never left behind.
  if (encodedPrefixStart !== -1 && remainingLayers > 0) {
    const encodedSlice = literalResult.slice(encodedPrefixStart);
    if (encodedSlice.includes('%')) {
      const decoded = tryDecodeAndRedact(encodedSlice, remainingLayers, redactLiteralToken);
      if (decoded !== null) {
        return `${literalResult.slice(0, encodedPrefixStart)}${decoded}`;
      }
    }
  }

  return literalResult;
}

function redactLiteralSegment(seg: string, remainingLayers: number): string {
  if (
    !seg ||
    (!seg.includes('?') && !seg.includes('&') && !seg.includes('=') && !seg.includes('%'))
  ) {
    return seg;
  }
  if (!seg.includes('&')) {
    return redactAmpFreePair(seg, remainingLayers);
  }
  const pairs = seg.split('&');
  let changed = false;
  const nextPairs = pairs.map((pair) => {
    const next = redactAmpFreePair(pair, remainingLayers);
    if (next !== pair) changed = true;
    return next;
  });
  return changed ? nextPairs.join('&') : seg;
}

function redactLiteralToken(tok: string, remainingLayers: number): string {
  if (
    !tok ||
    (!tok.includes('?') && !tok.includes('&') && !tok.includes('=') && !tok.includes('%'))
  ) {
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
 * on whitespace first, then applies `&`-first, O(n) forward-cursor query
 * redaction with bounded per-pair decoding and iterative `#`-fragment handling.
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
