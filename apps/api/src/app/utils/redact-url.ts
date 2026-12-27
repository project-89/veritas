const SENSITIVE_QUERY_PARAM = /^(x[-_]?)?(api[-_]?key|token|access[-_]?token|secret|key)$/i;
const MAX_ENCODED_LAYERS = 3;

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

function matchQueryDelimLen(text: string, i: number): number {
  const ch = text[i];
  if (ch === '?' || ch === '&') return 1;
  if (ch === '%' && i + 2 < text.length) {
    const c1 = text[i + 1];
    const c2 = text[i + 2];
    if (c1 === '3' && (c2 === 'f' || c2 === 'F')) return 3;
    if (c1 === '2' && c2 === '6') return 3;
  }
  return 0;
}

function matchEqualsLen(text: string, i: number): number {
  const ch = text[i];
  if (ch === '=') return 1;
  if (ch === '%' && i + 2 < text.length) {
    const c1 = text[i + 1];
    const c2 = text[i + 2];
    if (c1 === '3' && (c2 === 'd' || c2 === 'D')) return 3;
  }
  return 0;
}

function isEncodedFragOrAmp(text: string, i: number): boolean {
  if (text[i] !== '%' || i + 2 >= text.length) return false;
  const c1 = text[i + 1];
  const c2 = text[i + 2];
  return c1 === '2' && (c2 === '6' || c2 === '3');
}

function isSensitiveParamName(rawKey: string): boolean {
  let candidate = rawKey.trim();
  if (SENSITIVE_QUERY_PARAM.test(candidate)) {
    return true;
  }
  for (let layer = 0; layer < MAX_ENCODED_LAYERS; layer += 1) {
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

function hasMultiEncodedSensitivePrefix(segment: string): string | null {
  if (!segment.includes('%25')) {
    return null;
  }
  let candidate = segment;
  for (let layer = 0; layer < MAX_ENCODED_LAYERS; layer += 1) {
    const decoded = tolerantDecodeURIComponent(candidate);
    if (decoded === candidate) {
      break;
    }
    candidate = decoded;
    let kEnd = 0;
    while (kEnd < candidate.length) {
      if (
        matchEqualsLen(candidate, kEnd) > 0 ||
        matchQueryDelimLen(candidate, kEnd) > 0 ||
        candidate.charCodeAt(kEnd) === 35 ||
        isEncodedFragOrAmp(candidate, kEnd)
      ) {
        break;
      }
      kEnd += 1;
    }
    if (kEnd > 0 && kEnd < candidate.length && matchEqualsLen(candidate, kEnd) > 0) {
      const candidateKey = candidate.slice(0, kEnd);
      return isSensitiveParamName(candidateKey) ? candidateKey : null;
    }
  }
  return null;
}

function tryRedactMultiEncodedSegment(
  raw: string,
  decodeDepth: number,
  keepLeadingDelim: string,
): string | null {
  if (decodeDepth >= MAX_ENCODED_LAYERS || !raw.includes('%25')) {
    return null;
  }
  let candidate = raw;
  for (let layer = 0; layer < MAX_ENCODED_LAYERS - decodeDepth; layer += 1) {
    const decoded = tolerantDecodeURIComponent(candidate);
    if (decoded === candidate) {
      break;
    }
    candidate = decoded;
    if (
      candidate.includes('?') ||
      candidate.includes('&') ||
      candidate.includes('%3f') ||
      candidate.includes('%3F') ||
      candidate.includes('%26')
    ) {
      const redactedCandidate = redactToken(candidate, decodeDepth + 1);
      if (redactedCandidate !== candidate) {
        if (keepLeadingDelim && redactedCandidate.startsWith(keepLeadingDelim)) {
          return `${keepLeadingDelim}${encodeURIComponent(redactedCandidate.slice(1)).replace(/%5BREDACTED%5D/gi, '[REDACTED]')}`;
        }
        return encodeURIComponent(redactedCandidate).replace(/%5BREDACTED%5D/gi, '[REDACTED]');
      }
      break;
    }
  }
  return null;
}

function redactToken(tok: string, decodeDepth: number): string {
  if (!tok || (!tok.includes('?') && !tok.includes('&') && !tok.includes('%'))) {
    return tok;
  }

  const len = tok.length;
  const parts: string[] = [];
  let lastFlush = 0;
  let i = 0;

  while (i < len) {
    const delimLen = matchQueryDelimLen(tok, i);
    if (delimLen === 0) {
      i += 1;
      continue;
    }

    let keyEnd = i + delimLen;
    while (keyEnd < len) {
      if (
        tok.charCodeAt(keyEnd) === 35 || // '#'
        matchEqualsLen(tok, keyEnd) > 0 ||
        matchQueryDelimLen(tok, keyEnd) > 0 ||
        isEncodedFragOrAmp(tok, keyEnd)
      ) {
        break;
      }
      keyEnd += 1;
    }

    const eqLen = keyEnd < len ? matchEqualsLen(tok, keyEnd) : 0;
    if (keyEnd > i + delimLen) {
      const multiSensitiveKey = hasMultiEncodedSensitivePrefix(tok.slice(i + delimLen, keyEnd));
      if (multiSensitiveKey !== null) {
        let valEnd = keyEnd;
        while (valEnd < len) {
          const code = tok.charCodeAt(valEnd);
          if (
            code === 38 || // '&'
            code === 35 || // '#'
            isEncodedFragOrAmp(tok, valEnd)
          ) {
            break;
          }
          valEnd += 1;
        }
        const encodedRedacted = tryRedactMultiEncodedSegment(
          tok.slice(i, valEnd),
          decodeDepth,
          delimLen === 1 ? tok[i]! : '',
        );
        parts.push(
          tok.slice(lastFlush, i),
          encodedRedacted ?? `${tok.slice(i, i + delimLen)}${multiSensitiveKey}=[REDACTED]`,
        );
        lastFlush = valEnd;
        i = valEnd;
        continue;
      }
    }

    if (keyEnd > i + delimLen && eqLen > 0) {
      const rawKey = tok.slice(i + delimLen, keyEnd);
      const valStart = keyEnd + eqLen;
      if (isSensitiveParamName(rawKey)) {
        const isEncodedPair = delimLen === 3 || eqLen === 3;
        let valEnd = valStart;
        while (valEnd < len) {
          const code = tok.charCodeAt(valEnd);
          if (
            code === 38 || // '&'
            code === 35 || // '#'
            (isEncodedPair && isEncodedFragOrAmp(tok, valEnd))
          ) {
            break;
          }
          valEnd += 1;
        }
        parts.push(tok.slice(lastFlush, valStart), '[REDACTED]');
        lastFlush = valEnd;
        i = valEnd;
        continue;
      }

      // Non-sensitive param: scan disjoint entry up to the next literal or encoded ?, &, or #.
      let entryEnd = valStart;
      while (entryEnd < len) {
        if (
          tok.charCodeAt(entryEnd) === 35 || // '#'
          matchQueryDelimLen(tok, entryEnd) > 0 ||
          isEncodedFragOrAmp(tok, entryEnd)
        ) {
          break;
        }
        entryEnd += 1;
      }

      if (rawKey.includes('%25')) {
        const encodedRedacted = tryRedactMultiEncodedSegment(
          tok.slice(i, entryEnd),
          decodeDepth,
          delimLen === 1 ? tok[i]! : '',
        );
        if (encodedRedacted !== null) {
          parts.push(tok.slice(lastFlush, i), encodedRedacted);
          lastFlush = entryEnd;
          i = entryEnd;
          continue;
        }
      } else {
        const encodedRedacted = tryRedactMultiEncodedSegment(
          tok.slice(valStart, entryEnd),
          decodeDepth,
          '',
        );
        if (encodedRedacted !== null) {
          parts.push(tok.slice(lastFlush, valStart), encodedRedacted);
          lastFlush = entryEnd;
          i = entryEnd;
          continue;
        }
      }

      i = entryEnd;
      continue;
    }

    if (keyEnd > i + delimLen) {
      const encodedRedacted = tryRedactMultiEncodedSegment(
        tok.slice(i, keyEnd),
        decodeDepth,
        delimLen === 1 ? tok[i]! : '',
      );
      if (encodedRedacted !== null) {
        parts.push(tok.slice(lastFlush, i), encodedRedacted);
        lastFlush = keyEnd;
        i = keyEnd;
        continue;
      }
    }

    i += delimLen;
  }

  if (lastFlush === 0) {
    return tok;
  }
  parts.push(tok.slice(lastFlush));
  return parts.join('');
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
        const nextValues = values.map((v) => redactToken(v, 0));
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
export function redactSensitiveText(text: string): string {
  if (!text || (!text.includes('?') && !text.includes('&') && !text.includes('%'))) {
    return text;
  }
  return text.replace(/\S+/g, (token) => redactToken(token, 0));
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
