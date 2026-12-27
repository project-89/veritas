const SENSITIVE_QUERY_PARAM = /^(x[-_]?)?(api[-_]?key|token|access[-_]?token|secret|key)$/i;
const MAX_DECODE_LAYERS = 4;
const REDACTED_SUFFIX = '=[REDACTED]';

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
  const decoded = tolerantDecodeURIComponent(raw);
  if (decoded === raw) {
    return null;
  }
  const redacted = redactFn(decoded, remainingLayers - 1);
  if (redacted !== decoded) {
    return encodePreservingRedacted(redacted);
  }
  return null;
}

function endsWithSensitiveParamName(rawKey: string): boolean {
  if (isSensitiveParamName(rawKey)) {
    return true;
  }
  if (!rawKey.includes('%')) {
    return false;
  }
  let candidate = rawKey;
  for (let layer = 0; layer < MAX_DECODE_LAYERS; layer += 1) {
    if (!candidate.includes('%')) {
      break;
    }
    const decoded = tolerantDecodeURIComponent(candidate);
    if (decoded === candidate) {
      break;
    }
    candidate = decoded;
    const lastDelim = Math.max(
      candidate.lastIndexOf('?'),
      candidate.lastIndexOf('&'),
      candidate.lastIndexOf('#'),
    );
    if (lastDelim !== -1) {
      const tail = candidate.slice(lastDelim + 1);
      if (!tail.includes('=') && isSensitiveParamName(tail)) {
        return true;
      }
    }
  }
  return false;
}

function endsWithOpenRedactedSensitiveParam(rawAtom: string, remainingLayers: number): boolean {
  if (remainingLayers <= 0 || !rawAtom.includes('%')) {
    return false;
  }
  let candidate = rawAtom;
  for (let layer = 1; layer <= remainingLayers; layer += 1) {
    if (!candidate.includes('%')) {
      break;
    }
    const decoded = tolerantDecodeURIComponent(candidate);
    if (decoded === candidate) {
      break;
    }
    candidate = decoded;
    if (!candidate.endsWith(REDACTED_SUFFIX)) {
      continue;
    }
    const eqIdx = candidate.length - REDACTED_SUFFIX.length;
    let keyStart = eqIdx;
    while (keyStart > 0) {
      const ch = candidate.charCodeAt(keyStart - 1);
      if (ch === 38 /* & */ || ch === 35 /* # */ || ch === 63 /* ? */ || ch === 61 /* = */) {
        break;
      }
      keyStart -= 1;
    }
    const key = candidate.slice(keyStart, eqIdx);
    if (endsWithSensitiveParamName(key)) {
      return true;
    }
  }
  return false;
}

/**
 * Redacts a single `#`-free, `&`-free query pair by walking `?`/`=`-delimited
 * atoms with monotonically advancing forward cursors in strict O(n) time and
 * O(1) stack. Each atom is inspected independently so earlier encoded path or
 * key segments never corrupt outer delimiters, while encoded secrets that span
 * a following `?` or `=` decode from the exact atom start (at most once).
 */
function redactAmpFreePair(pair: string, remainingLayers: number): string {
  const len = pair.length;
  const parts: string[] = [];
  let lastFlush = 0;
  let pos = 0;
  let nextQ = pair.indexOf('?', 0);
  let nextEq = pair.indexOf('=', 0);
  let nextPct = pair.indexOf('%', 0);
  let triedTailDecode = false;

  while (pos < len) {
    if (nextQ !== -1 && nextQ < pos) nextQ = pair.indexOf('?', pos);
    if (nextEq !== -1 && nextEq < pos) nextEq = pair.indexOf('=', pos);
    if (nextPct !== -1 && nextPct < pos) nextPct = pair.indexOf('%', pos);

    const hasQ = nextQ !== -1;
    const hasEq = nextEq !== -1;
    const sepPos = hasQ && hasEq ? Math.min(nextQ, nextEq) : hasQ ? nextQ : hasEq ? nextEq : len;
    const sep = sepPos < len ? pair[sepPos] : '';
    const atomHasPct = nextPct !== -1 && nextPct < sepPos;
    const atom = pair.slice(pos, sepPos);

    // 1. Literal or encoded-tail sensitive key before '=': redact any earlier
    //    encoded secret inside the key atom itself, then redact the entire
    //    remainder of the pair after '='.
    if (sep === '=' && endsWithSensitiveParamName(atom)) {
      const valStart = sepPos + 1;
      if (
        atomHasPct &&
        remainingLayers > 0 &&
        !isSensitiveParamName(atom) &&
        pair.indexOf('%', valStart) !== -1
      ) {
        const tail = pair.slice(pos);
        const decoded = tolerantDecodeURIComponent(tail);
        if (decoded !== tail) {
          const redacted = redactLiteralToken(decoded, remainingLayers - 1);
          if (redacted !== decoded) {
            parts.push(pair.slice(lastFlush, pos), encodePreservingRedacted(redacted));
            lastFlush = len;
          }
          break;
        }
      }
      const redactedAtom =
        atomHasPct && remainingLayers > 0
          ? tryDecodeAndRedact(atom, remainingLayers, redactLiteralToken)
          : null;
      const valNeedsRedact = pair.slice(valStart) !== '[REDACTED]';
      if (redactedAtom !== null || valNeedsRedact) {
        parts.push(
          pair.slice(lastFlush, pos),
          redactedAtom ?? atom,
          '=[REDACTED]',
        );
        lastFlush = len;
      }
      break;
    }

    // 2. Percent-encoded content inside this atom: check the atom alone first
    //    so benign encoded paths/keys (e.g. `/ev%65nts`, `%6Eext`) leave outer
    //    delimiters intact. If the atom contains a secret (or ends in an open
    //    redacted sensitive assignment before '?'/'='), redact from `pos` across
    //    the remaining tail (at most once per pair to guarantee O(n)).
    if (atomHasPct && remainingLayers > 0) {
      const decodedAtom = tryDecodeAndRedact(atom, remainingLayers, redactLiteralToken);
      const openRedacted =
        decodedAtom === null && sep !== '' && endsWithOpenRedactedSensitiveParam(atom, remainingLayers);
      if (decodedAtom !== null || openRedacted) {
        if (sep === '') {
          if (decodedAtom !== null) {
            parts.push(pair.slice(lastFlush, pos), decodedAtom);
            lastFlush = len;
          }
          break;
        }
        if (!triedTailDecode) {
          triedTailDecode = true;
          const decodedTail = tryDecodeAndRedact(
            pair.slice(pos),
            remainingLayers,
            redactLiteralToken,
          );
          if (decodedTail !== null) {
            parts.push(pair.slice(lastFlush, pos), decodedTail);
            lastFlush = len;
            break;
          }
        }
        if (decodedAtom !== null) {
          parts.push(pair.slice(lastFlush, pos), decodedAtom);
          lastFlush = sepPos;
        }
      }
    }

    if (sepPos === len) {
      break;
    }
    pos = sepPos + 1;
  }

  return lastFlush === 0 ? pair : `${parts.join('')}${pair.slice(lastFlush)}`;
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
    const nextEntries: Array<[string, string]> = [];
    for (const [key, value] of parsed.searchParams.entries()) {
      if (isSensitiveParamName(key)) {
        if (value !== '[REDACTED]') {
          nextEntries.push([key, '[REDACTED]']);
          changed = true;
        } else {
          nextEntries.push([key, value]);
        }
      } else {
        const nextVal = redactLiteralToken(value, MAX_DECODE_LAYERS);
        if (nextVal !== value) {
          nextEntries.push([key, nextVal]);
          changed = true;
        } else {
          nextEntries.push([key, value]);
        }
      }
    }
    if (!changed) {
      return preRedacted;
    }
    const nextSearch = new URLSearchParams(nextEntries)
      .toString()
      .replace(/%5BREDACTED%5D/gi, '[REDACTED]');
    return `${parsed.pathname}${nextSearch ? `?${nextSearch}` : ''}${parsed.hash}`;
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
