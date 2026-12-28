const URL_SCHEME_RE = /https?:\/\//gi;
const USERINFO_STOP_RE =
  /[\s/?#\[\]<>()"'{}\|,;\u2013\u2014\u2026\u2018\u2019\u201C\u201D\u3001\u3002\uFF0C\uFF09\u300D\uFF1A\uFF1B\uFF01\uFF1F\u3011\u300B\u300F\u00BB\u2192\u2022]/;
const HOST_RUN_RE = /[\p{L}\p{N}\p{M}._-]+/uy;
const HOST_SYMBOL_PEEK_RE = /[\p{L}\p{N}\p{M}\p{So}._-]+/uy;
const SYMBOL_OTHER_RE = /\p{So}/u;
const HOST_VALID_TLD_RE = /\.(?:xn--[a-z0-9-]{2,59}|[a-z]{2,24})$/i;
const PATH_BREAK_CHARS =
  '"`<>\u2018\u2019\u201C\u201D\u2013\u2014\u2026|\u3001\u3002\uFF0C\uFF09\u300D\uFF1A\uFF1B\uFF01\uFF1F\u3011\u300B\u300F\u00BB\u2192\u2022';
const UTF8_LOSSY_DECODER = new TextDecoder('utf-8', { fatal: false });

export interface UrlSpan {
  start: number;
  end: number;
}

/** O(n) index-loop trailing character trimmer (avoids quadratic regex backtracking). */
export function trimTrailingChars(str: string, chars: string): string {
  let end = str.length;
  while (end > 0 && chars.includes(str[end - 1]!)) end--;
  return end === str.length ? str : str.slice(0, end);
}

/** Decode `+` as space and `%XX` byte runs with lossy UTF-8 replacement so invalid bytes keep adjacent ASCII escapes. */
export function safeDecodePercent(raw: string): string {
  return raw.replace(/\+/g, ' ').replace(/(?:%[0-9a-fA-F]{2})+/g, (seq) => {
    const bytes = new Uint8Array(seq.length / 3);
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = parseInt(seq.slice(i * 3 + 1, i * 3 + 3), 16);
    }
    return UTF8_LOSSY_DECODER.decode(bytes);
  });
}

function isAllowedEncodedHostByte(byte: number): boolean {
  return (
    byte >= 0x80 ||
    (byte >= 0x30 && byte <= 0x39) ||
    (byte >= 0x41 && byte <= 0x5a) ||
    (byte >= 0x61 && byte <= 0x7a) ||
    byte === 0x2d ||
    byte === 0x2e ||
    byte === 0x5f
  );
}

/**
 * Scan HTTP/HTTPS URL spans in O(n) time with:
 * - optional `userinfo@` support before `[ipv6]` or domain hosts,
 * - Unicode/IDNA-aware host scanning and safe percent-encoded host bytes (stopping at `%2F`),
 * - explicit prose, Markdown, CJK, and symbol delimiter boundaries,
 * - balanced `()`, `[]`, and `{}` handling in path, query, and fragment components.
 */
export function scanUrlSpans(text: string): UrlSpan[] {
  const spans: UrlSpan[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    URL_SCHEME_RE.lastIndex = cursor;
    const match = URL_SCHEME_RE.exec(text);
    if (!match) break;

    const matchStart = match.index;
    const afterScheme = matchStart + match[0].length;
    let hostStart = afterScheme;

    // Detect optional userinfo@ prefix before any delimiter so e.g. https://user@[2606:4700::1]/$IT parses cleanly.
    const userinfoLimit = Math.min(text.length, afterScheme + 128);
    for (let u = afterScheme; u < userinfoLimit; u++) {
      const ch = text[u]!;
      if (ch === '@') {
        hostStart = u + 1;
        break;
      }
      if (USERINFO_STOP_RE.test(ch)) break;
    }

    let i = hostStart;
    if (text[i] === '[') {
      const limit = Math.min(text.length, i + 50);
      let j = i + 1;
      while (j < limit && /[0-9a-fA-F:.]/.test(text[j]!)) j++;
      if (j < limit && text[j] === ']') {
        i = j + 1;
        if (text[i] === ':' && i + 1 < text.length && text[i + 1]! >= '0' && text[i + 1]! <= '9') {
          i++;
          while (i < text.length && text[i]! >= '0' && text[i]! <= '9') i++;
        }
      }
    } else {
      while (i < text.length) {
        HOST_RUN_RE.lastIndex = i;
        const run = HOST_RUN_RE.exec(text);
        if (run) {
          i = HOST_RUN_RE.lastIndex;
          continue;
        }
        const cp = text.codePointAt(i);
        const ch = cp !== undefined ? String.fromCodePoint(cp) : '';
        if (ch && SYMBOL_OTHER_RE.test(ch)) {
          const alreadyHasValidTld =
            i > hostStart && HOST_VALID_TLD_RE.test(text.slice(hostStart, i));
          if (!alreadyHasValidTld) {
            HOST_SYMBOL_PEEK_RE.lastIndex = i;
            const symRun = HOST_SYMBOL_PEEK_RE.exec(text);
            if (symRun) {
              const rawSym = symRun[0];
              let end = rawSym.length;
              while (end > 0) {
                let prev = end - 1;
                const low = rawSym.charCodeAt(prev);
                if (low >= 0xdc00 && low <= 0xdfff && prev > 0) {
                  const high = rawSym.charCodeAt(prev - 1);
                  if (high >= 0xd800 && high <= 0xdbff) {
                    prev -= 1;
                  }
                }
                const cp = rawSym.codePointAt(prev);
                if (cp !== undefined && SYMBOL_OTHER_RE.test(String.fromCodePoint(cp))) {
                  end = prev;
                } else {
                  break;
                }
              }
              const candidate = end === rawSym.length ? rawSym : rawSym.slice(0, end);
              if (candidate.length > 0 && HOST_VALID_TLD_RE.test(candidate)) {
                i += candidate.length;
                continue;
              }
            }
          }
        }
        if (
          text[i] === '%' &&
          i + 2 < text.length &&
          /^[0-9a-fA-F]{2}$/.test(text.slice(i + 1, i + 3))
        ) {
          const byte = parseInt(text.slice(i + 1, i + 3), 16);
          if (isAllowedEncodedHostByte(byte)) {
            i += 3;
            continue;
          }
        }
        break;
      }
      if (
        i > hostStart &&
        text[i] === ':' &&
        i + 1 < text.length &&
        text[i + 1]! >= '0' &&
        text[i + 1]! <= '9'
      ) {
        i++;
        while (i < text.length && text[i]! >= '0' && text[i]! <= '9') i++;
      }
    }

    if (i === hostStart) {
      cursor = afterScheme;
      continue;
    }

    if (text[i] === '/' || text[i] === '?' || text[i] === '#') {
      let openParens = 0;
      let openBrackets = 0;
      let openBraces = 0;
      while (i < text.length) {
        const ch = text[i]!;
        if (/\s/.test(ch) || PATH_BREAK_CHARS.includes(ch)) break;
        if (ch === "'" && !(i + 1 < text.length && /[a-zA-Z0-9_\-./~%]/.test(text[i + 1]!))) {
          break;
        }
        if ((ch === ',' || ch === ';') && /^https?:\/\//i.test(text.slice(i + 1, i + 9))) {
          break;
        }
        if (ch === '(') openParens++;
        else if (ch === ')') {
          if (openParens === 0) break;
          openParens--;
        } else if (ch === '[') openBrackets++;
        else if (ch === ']') {
          if (openBrackets === 0) break;
          openBrackets--;
        } else if (ch === '{') openBraces++;
        else if (ch === '}') {
          if (openBraces === 0) break;
          openBraces--;
        }
        i++;
      }
    }

    spans.push({ start: matchStart, end: i });
    cursor = i;
  }
  return spans;
}

/** Replace every scanned URL span in `text` with a single space while preserving adjacent delimiters/tokens. */
export function stripUrlSpans(text: string): string {
  const spans = scanUrlSpans(text);
  if (spans.length === 0) return text;
  const chunks: string[] = [];
  let cursor = 0;
  for (const span of spans) {
    chunks.push(text.slice(cursor, span.start));
    chunks.push(' ');
    cursor = span.end;
  }
  chunks.push(text.slice(cursor));
  return chunks.join('');
}
