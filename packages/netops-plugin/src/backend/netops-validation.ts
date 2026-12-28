import { parse as parseDomain } from 'tldts';
import {
  extractMentionedCountryCodes,
  resolveCountryCentroid,
} from './country-centroids';

const MAX_ASN = 4_294_967_295;
const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const ASN_TOKEN_RE = /\bAS(\d{1,10})\b/gi;
const MAX_EXTRACT_CHARS = 65_536;
const MAX_URL_TOKEN_CHARS = 2_048;
const MAX_ENTITIES = 100;
const MAX_ENTITY_CHARS = 512;
const IPV4_TOKEN_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const FREE_TEXT_TOKEN_RE = /[^\s"'`<>(),;{}|\u2018\u2019\u201C\u201D\u2013\u2014\u2026]+/g;
const TOKEN_RUN_RE = /[a-zA-Z0-9._-]+/g;
const URL_SCHEME_RE = /https?:\/\//gi;
const AUTHORITY_STOP_RE = /[\s/?#,;"'`<>(){}\[\]|*~\u2013\u2014\u2026\u2018\u2019\u201C\u201D!]/;
const UTF8_LOSSY_DECODER = new TextDecoder('utf-8', { fatal: false });

function sliceOnWhitespaceBoundary(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  let end = maxLen;
  if (end > 0 && !/\s/.test(text[end - 1]!) && !/\s/.test(text[end]!)) {
    while (end > 0 && !/\s/.test(text[end - 1]!)) end--;
  }
  return text.slice(0, end);
}

function trimEdgeChars(str: string, chars: string): string {
  let start = 0;
  let end = str.length;
  while (start < end && chars.includes(str[start]!)) start++;
  while (end > start && chars.includes(str[end - 1]!)) end--;
  return start === 0 && end === str.length ? str : str.slice(start, end);
}

function trimTrailingChars(str: string, chars: string): string {
  let end = str.length;
  while (end > 0 && chars.includes(str[end - 1]!)) end--;
  return end === str.length ? str : str.slice(0, end);
}

function trimUrlTrailingPunctuation(rawUrl: string): string {
  // Truncate at unencoded prose breaks so e.g. "https://example.com—which" yields example.com.
  let end = rawUrl.length;
  for (let i = 0; i < end; i++) {
    const ch = rawUrl[i]!;
    if (ch === '\u2013' || ch === '\u2014' || ch === '\u2026' || ch === '|') {
      end = i;
      break;
    }
  }
  let openParens = 0;
  let closeParens = 0;
  let openBrackets = 0;
  let closeBrackets = 0;
  let openBraces = 0;
  let closeBraces = 0;
  for (let i = 0; i < end; i++) {
    const ch = rawUrl[i]!;
    if (ch === '(') openParens++;
    else if (ch === ')') closeParens++;
    else if (ch === '[') openBrackets++;
    else if (ch === ']') closeBrackets++;
    else if (ch === '{') openBraces++;
    else if (ch === '}') closeBraces++;
  }
  const unconditional = '.,;!?*_~\'"`\u2018\u2019\u201C\u201D\u2013\u2014\u2026';
  while (end > 0) {
    const last = rawUrl[end - 1]!;
    if (unconditional.includes(last)) {
      end--;
      continue;
    }
    if (last === ')' && closeParens > openParens) {
      closeParens--;
      end--;
      continue;
    }
    if (last === ']' && closeBrackets > openBrackets) {
      closeBrackets--;
      end--;
      continue;
    }
    if (last === '}' && closeBraces > openBraces) {
      closeBraces--;
      end--;
      continue;
    }
    if (last === ':' && !(end >= 2 && rawUrl[end - 2] === ':')) {
      end--;
      continue;
    }
    break;
  }
  return end === rawUrl.length ? rawUrl : rawUrl.slice(0, end);
}

function safeDecodeUrlComponent(raw: string): string {
  return raw.replace(/\+/g, ' ').replace(/(?:%[0-9a-fA-F]{2})+/g, (seq) => {
    const bytes = new Uint8Array(seq.length / 3);
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = parseInt(seq.slice(i * 3 + 1, i * 3 + 3), 16);
    }
    return UTF8_LOSSY_DECODER.decode(bytes);
  });
}

function containsBoundedSubstring(
  haystackLower: string,
  needleLower: string,
  budget?: { remaining: number },
): boolean {
  if (!needleLower) return false;
  const isAlphaNum = (ch: string | undefined): boolean =>
    ch !== undefined && ((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9'));
  let from = 0;
  while (from <= haystackLower.length - needleLower.length) {
    if (budget) {
      if (budget.remaining <= 0) return false;
      budget.remaining--;
    }
    const idx = haystackLower.indexOf(needleLower, from);
    if (idx === -1) return false;
    const before = idx > 0 ? haystackLower[idx - 1] : undefined;
    const after =
      idx + needleLower.length < haystackLower.length
        ? haystackLower[idx + needleLower.length]
        : undefined;
    if (!isAlphaNum(before) && !isAlphaNum(after)) return true;
    let next = idx + 1;
    while (next < haystackLower.length && isAlphaNum(haystackLower[next - 1])) {
      next++;
    }
    from = next;
  }
  return false;
}

/**
 * File-extension denylist applied ONLY to bare-text tokens (never explicit URLs
 * such as https://crt.sh/ or https://docs.example.md/).
 */
const BARE_TEXT_FILE_EXTENSIONS = new Set([
  'js',
  'ts',
  'tsx',
  'jsx',
  'mjs',
  'cjs',
  'py',
  'pl',
  'rs',
  'go',
  'so',
  'md',
  'txt',
  'json',
  'sol',
  'yaml',
  'yml',
  'png',
  'jpg',
  'jpeg',
  'svg',
  'pdf',
  'csv',
  'zip',
  'html',
  'htm',
  'exe',
  'dll',
  'sh',
  'bat',
  'php',
  'css',
  'xml',
  'sql',
  'log',
  'cfg',
  'ini',
  'conf',
  'bak',
  'tar',
  'gz',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'mp3',
  'mp4',
  'mov',
  'webp',
  'gif',
  'ico',
  'wasm',
  'map',
  'lock',
  'env',
]);

const RESERVED_HOSTNAMES = new Set(['localhost', 'localhost.localdomain', 'metadata.google.internal']);

const BLOCKED_HOST_SUFFIXES = [
  '.local',
  '.internal',
  '.localhost',
  '.arpa',
  '.svc',
  '.cluster.local',
  '.lan',
  '.home',
  '.corp',
  '.nip.io',
  '.sslip.io',
  '.xip.io',
  '.localtest.me',
  '.lvh.me',
];

export function normalizeAsn(raw: unknown): string | null {
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 1 || raw > MAX_ASN) return null;
    return String(raw);
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = /^(?:AS)?(\d{1,10})$/i.exec(trimmed);
  if (!match || !match[1]) return null;
  const num = Number(match[1]);
  if (!Number.isSafeInteger(num) || num < 1 || num > MAX_ASN) return null;
  return String(num);
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const match = IPV4_RE.exec(ip);
  if (!match) return null;
  const octets = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])];
  if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return null;
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function isPrivateOrReservedIpv4Octets(o: [number, number, number, number]): boolean {
  const [a, b, c] = o;
  if (a === 0) return true; // 0.0.0.0/8 "this network"
  if (a === 10) return true; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // deprecated 6to4 relay 192.88.99.0/24
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast & reserved
  return false;
}

export function isPublicIpv4(raw: string): boolean {
  const octets = parseIpv4Octets(raw.trim());
  if (!octets) return false;
  return !isPrivateOrReservedIpv4Octets(octets);
}

function expandIpv6(raw: string): number[] | null {
  const cleaned = raw.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!cleaned || !cleaned.includes(':') || cleaned.includes('%')) return null;

  let working = cleaned;
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const octets = parseIpv4Octets(working.slice(lastColon + 1));
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const parts = working.split('::');
  if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(':') : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(':') : [];

  if (parts.length === 1 && left.length !== 8) return null;
  if (parts.length === 2 && left.length + right.length >= 8) return null;

  const parseGroup = (g: string): number | null => {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    return parseInt(g, 16);
  };

  const out: number[] = [];
  for (const g of left) {
    const val = parseGroup(g);
    if (val === null) return null;
    out.push(val);
  }
  const missing = 8 - left.length - right.length;
  for (let i = 0; i < missing; i++) out.push(0);
  for (const g of right) {
    const val = parseGroup(g);
    if (val === null) return null;
    out.push(val);
  }
  return out.length === 8 ? out : null;
}

function isPublicIpv6Groups(g: number[]): boolean {
  const [g0, g1] = g as [number, number];

  if ((g0 & 0xe000) !== 0x2000) return false;
  if (g0 === 0x2002) return false; // 6to4
  if (g0 === 0x2001 && g1 === 0x0db8) return false; // documentation 2001:db8::/32
  if (g0 === 0x3fff && (g1 & 0xf000) === 0x0000) return false; // documentation 3fff::/20 (RFC 9637)
  if (g0 === 0x2001 && g1 === 0x0000) return false; // Teredo 2001:0000::/32
  if (g0 === 0x2001 && g1 === 0x0002) return false; // benchmarking 2001:2::/48
  if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0010) return false; // ORCHID 2001:10::/28
  if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0020) return false; // ORCHIDv2 2001:20::/28
  return true;
}

function canonicalizeIpv6(g: number[]): string {
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < g.length; i++) {
    if (g[i] === 0) {
      if (curStart === -1) {
        curStart = i;
        curLen = 1;
      } else {
        curLen += 1;
      }
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  if (bestLen < 2) {
    return g.map((v) => v.toString(16)).join(':');
  }
  const left = g.slice(0, bestStart).map((v) => v.toString(16)).join(':');
  const right = g.slice(bestStart + bestLen).map((v) => v.toString(16)).join(':');
  return `${left}::${right}`;
}

/**
 * Strict Global Unicast allowlist (2000::/3) minus special-purpose ranges
 * (docs 2001:db8::/32 & 3fff::/20, 6to4, Teredo, benchmarking, ORCHID/ORCHIDv2).
 */
export function isPublicIpv6(raw: string): boolean {
  const g = expandIpv6(raw);
  if (!g) return false;
  return isPublicIpv6Groups(g);
}

export function isPublicIp(raw: string): boolean {
  const trimmed = raw.trim().replace(/^\[|\]$/g, '');
  if (!trimmed) return false;
  return trimmed.includes(':') ? isPublicIpv6(trimmed) : isPublicIpv4(trimmed);
}

export function normalizeDomain(
  raw: string,
  options: { fromUrl?: boolean } = {},
): string | null {
  if (typeof raw !== 'string' || raw.length > MAX_URL_TOKEN_CHARS) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let fromUrl = Boolean(options.fromUrl);
  let candidate = trimmed.toLowerCase();

  if (candidate.startsWith('http://') || candidate.startsWith('https://')) {
    fromUrl = true;
    try {
      candidate = new URL(trimmed).hostname.toLowerCase();
    } catch {
      return null;
    }
  }
  candidate = trimTrailingChars(candidate, '.');
  if (!candidate || candidate.length > 253) return null;
  if (candidate.startsWith('[') || IPV4_RE.test(candidate)) return null;
  if (RESERVED_HOSTNAMES.has(candidate)) return null;
  if (BLOCKED_HOST_SUFFIXES.some((suffix) => candidate.endsWith(suffix))) return null;

  const labels = candidate.split('.');
  if (labels.length < 2) return null;
  for (const label of labels) {
    if (!DOMAIN_LABEL_RE.test(label)) return null;
  }

  const tld = labels[labels.length - 1] ?? '';
  if (!/^(?:xn--[a-z0-9-]{2,59}|[a-z]{2,24})$/.test(tld)) return null;

  // Validate against ICANN public suffix list via tldts (rejects .the, .go, .local, .svc, etc.).
  const parsed = parseDomain(candidate, { allowIcannDomains: true, allowPrivateDomains: false });
  if (!parsed.isIcann || !parsed.domain) return null;

  // Apply file-extension denylist only to bare-text tokens, never explicit URLs.
  if (!fromUrl && BARE_TEXT_FILE_EXTENSIONS.has(tld)) return null;
  return candidate;
}

export function extractRegistrableDomain(domain: string): string {
  const normalized = trimTrailingChars(domain.trim().toLowerCase(), '.');
  const parsed = parseDomain(normalized, { allowIcannDomains: true, allowPrivateDomains: false });
  if (parsed.isIcann && parsed.domain) {
    return parsed.domain;
  }
  const labels = normalized.split('.').filter(Boolean);
  return labels.length <= 2 ? normalized : labels.slice(-2).join('.');
}

export interface NetOpsTargets {
  asns: string[];
  ips: string[];
  domains: string[];
  countryCodes: string[];
}

function parseIpv6Token(
  rawToken: string,
): { ip: string; isPublic: boolean; labelPrefix: string } | null {
  if (!rawToken.includes(':') || rawToken.length > 96) return null;
  let tok = trimEdgeChars(rawToken, '*_~');
  tok = tok.replace(/^[^0-9a-zA-Z:\[]+/, '');
  tok = trimTrailingChars(tok, '.!?*_~');
  if (!tok.includes(':')) return null;

  let labelPrefix = '';
  const openBracketIdx = tok.indexOf('[');
  if (openBracketIdx > 0) {
    const prev = tok[openBracketIdx - 1];
    if (prev !== ':' && prev !== '=') return null;
    labelPrefix = tok.slice(0, openBracketIdx);
    tok = tok.slice(openBracketIdx);
  } else if (openBracketIdx === -1) {
    const eqIdx = tok.lastIndexOf('=');
    if (eqIdx > 0) {
      labelPrefix = tok.slice(0, eqIdx + 1);
      tok = tok.slice(eqIdx + 1);
    } else {
      const firstColon = tok.indexOf(':');
      if (firstColon > 0) {
        const firstSeg = tok.slice(0, firstColon);
        if (!/^[0-9a-fA-F]{1,4}$/.test(firstSeg)) {
          if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(firstSeg)) return null;
          labelPrefix = tok.slice(0, firstColon + 1);
          tok = tok.slice(firstColon + 1);
        }
      }
    }
  }

  let candidate: string;
  let invalidBracketSuffix = false;
  if (tok.startsWith('[')) {
    const closeIdx = tok.indexOf(']');
    if (closeIdx !== -1) {
      const rest = tok.slice(closeIdx + 1);
      if (rest === '' || rest === ':') {
        // valid bare bracketed address or trailing prose colon
      } else if (/^:(\d+)$/.test(rest)) {
        const digits = rest.slice(1);
        if (digits.length > 5 || Number(digits) > 65535) {
          invalidBracketSuffix = true;
        }
      } else if (/^\/(\d+)$/.test(rest)) {
        const digits = rest.slice(1);
        if (digits.length > 3 || Number(digits) > 128) {
          invalidBracketSuffix = true;
        }
      } else {
        invalidBracketSuffix = true;
      }
      candidate = tok.slice(1, closeIdx);
    } else {
      candidate = tok.slice(1);
    }
  } else if (tok.endsWith(']')) {
    if (tok.includes('[') || tok.indexOf(']') !== tok.length - 1) return null;
    candidate = tok.slice(0, -1);
  } else {
    if (tok.includes('[') || tok.includes(']')) return null;
    candidate = tok;
  }

  if (candidate.startsWith(':') && !candidate.startsWith('::')) candidate = candidate.slice(1);
  if (candidate.endsWith(':') && !candidate.endsWith('::')) candidate = candidate.slice(0, -1);

  let invalidCidr = false;
  const slashIdx = candidate.indexOf('/');
  if (slashIdx !== -1) {
    const prefix = candidate.slice(slashIdx + 1);
    if (!/^\d+$/.test(prefix)) return null;
    if (prefix.length > 3 || Number(prefix) > 128) {
      invalidCidr = true;
    }
    candidate = candidate.slice(0, slashIdx);
  }

  let hasZone = false;
  const percentIdx = candidate.indexOf('%');
  if (percentIdx !== -1) {
    const zone = candidate.slice(percentIdx + 1);
    if (!/^[a-zA-Z0-9._-]+$/.test(zone)) return null;
    hasZone = true;
    candidate = candidate.slice(0, percentIdx);
  }

  if (!candidate || candidate.length > 45 || !candidate.includes(':')) return null;
  const groups = expandIpv6(candidate);
  if (groups) {
    return {
      ip: canonicalizeIpv6(groups),
      isPublic: !invalidBracketSuffix && !invalidCidr && !hasZone && isPublicIpv6Groups(groups),
      labelPrefix,
    };
  }
  // Mask unbracketed IPv4-embedded IPv6 with trailing :port or :suffix (e.g. ::ffff:8.8.8.8:443, :123456, :https).
  const lastColon = candidate.lastIndexOf(':');
  if (lastColon > 0) {
    const port = candidate.slice(lastColon + 1);
    const base = candidate.slice(0, lastColon);
    if (/^[a-z0-9_-]+$/i.test(port) && base.includes('.')) {
      const baseGroups = expandIpv6(base);
      if (baseGroups) {
        return {
          ip: canonicalizeIpv6(baseGroups),
          isPublic: false,
          labelPrefix,
        };
      }
    }
  }
  return null;
}

function maskAndExtractIpv6(text: string, ips: Set<string>): string {
  return text.replace(FREE_TEXT_TOKEN_RE, (tok) => {
    if (!tok.includes(':')) return tok;
    const parsed = parseIpv6Token(tok);
    if (parsed) {
      if (parsed.isPublic) ips.add(parsed.ip);
      return `${parsed.labelPrefix} `;
    }
    const parts = tok.split(/([^0-9a-zA-Z:.\[\]%_]+|[/-])/);
    if (parts.length > 1) {
      let anyMatched = false;
      const out: string[] = [];
      for (let i = 0; i < parts.length; i++) {
        let seg = parts[i]!;
        if (!seg) continue;
        if (!seg.includes(':')) {
          out.push(seg);
          continue;
        }
        const isCidrFollowedByAnotherSlash =
          i + 3 < parts.length && parts[i + 3] === '/';
        if (
          i + 2 < parts.length &&
          parts[i + 1] === '/' &&
          /^\d+[.,;!?*_~]*$/.test(parts[i + 2]!) &&
          !isCidrFollowedByAnotherSlash
        ) {
          seg = `${seg}/${parts[i + 2]!}`;
          i += 2;
        }
        const segParsed = parseIpv6Token(seg);
        if (!segParsed) {
          out.push(seg);
          continue;
        }
        anyMatched = true;
        if (segParsed.isPublic) ips.add(segParsed.ip);
        out.push(`${segParsed.labelPrefix} `);
      }
      if (anyMatched) return out.join('');
    }
    return tok;
  });
}

function extractUrlTarget(
  rawUrl: string,
  domains: Set<string>,
  ips: Set<string>,
  asns: Set<string>,
): void {
  if (rawUrl.length > MAX_URL_TOKEN_CHARS) return;
  const cleaned = trimUrlTrailingPunctuation(rawUrl);
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return;
  }

  const hostname = parsed.hostname.toLowerCase();
  if ((hostname.startsWith('[') && hostname.endsWith(']')) || hostname.includes(':')) {
    const host = hostname.replace(/^\[|\]$/g, '');
    const groups = expandIpv6(host);
    if (groups && isPublicIpv6Groups(groups)) {
      ips.add(canonicalizeIpv6(groups));
    }
  } else if (isPublicIpv4(hostname)) {
    ips.add(hostname);
  } else {
    const normalized = normalizeDomain(cleaned, { fromUrl: true });
    if (normalized) domains.add(normalized);
  }

  // Extract ASNs and public IPs from URL path, query, and fragment.
  // Keep "/" intact until after IPv6/CIDR masking so literal and %2F-encoded CIDRs validate atomically.
  const decodedSuffix = safeDecodeUrlComponent(
    `${parsed.pathname} ${parsed.search} ${parsed.hash}`,
  ).replace(/[?&#=]/g, ' ');
  const suffixWithoutIpv6 = maskAndExtractIpv6(decodedSuffix, ips).replace(/\//g, ' ');
  for (const match of suffixWithoutIpv6.matchAll(ASN_TOKEN_RE)) {
    const asn = normalizeAsn(match[1]);
    if (asn) asns.add(asn);
  }
  for (const match of suffixWithoutIpv6.matchAll(IPV4_TOKEN_RE)) {
    const ip = match[0];
    if (isPublicIpv4(ip)) ips.add(ip);
  }
}

function extractAndMaskUrls(
  haystack: string,
  domains: Set<string>,
  ips: Set<string>,
  asns: Set<string>,
): string {
  const chunks: string[] = [];
  let cursor = 0;
  URL_SCHEME_RE.lastIndex = 0;
  while (cursor < haystack.length) {
    URL_SCHEME_RE.lastIndex = cursor;
    const match = URL_SCHEME_RE.exec(haystack);
    if (!match) {
      chunks.push(haystack.slice(cursor));
      break;
    }
    const matchStart = match.index;
    const schemeLen = match[0].length;
    chunks.push(haystack.slice(cursor, matchStart));

    let i = matchStart + schemeLen;
    if (haystack[i] === '[') {
      const limit = Math.min(haystack.length, i + 50);
      let j = i + 1;
      while (j < limit && /[0-9a-fA-F:.]/.test(haystack[j]!)) j++;
      if (j < limit && haystack[j] === ']') {
        i = j + 1;
        if (haystack[i] === ':') {
          let k = i + 1;
          while (k < haystack.length && haystack[k]! >= '0' && haystack[k]! <= '9') k++;
          i = k;
        }
      }
    } else {
      while (i < haystack.length && !AUTHORITY_STOP_RE.test(haystack[i]!)) i++;
    }

    if (haystack[i] === '/' || haystack[i] === '?' || haystack[i] === '#') {
      let openParens = 0;
      let openBrackets = 0;
      let openBraces = 0;
      while (i < haystack.length) {
        const ch = haystack[i]!;
        if (
          /\s/.test(ch) ||
          ch === '"' ||
          ch === "'" ||
          ch === '`' ||
          ch === '<' ||
          ch === '>' ||
          ch === '\u2018' ||
          ch === '\u2019' ||
          ch === '\u201C' ||
          ch === '\u201D' ||
          ch === '\u2013' ||
          ch === '\u2014' ||
          ch === '\u2026' ||
          ch === '|'
        ) {
          break;
        }
        if ((ch === ',' || ch === ';') && /^https?:\/\//i.test(haystack.slice(i + 1, i + 9))) {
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

    const rawEnd = i;
    if (rawEnd === matchStart + schemeLen) {
      chunks.push(haystack.slice(matchStart, rawEnd));
      cursor = rawEnd;
      continue;
    }
    if (rawEnd - matchStart <= MAX_URL_TOKEN_CHARS) {
      extractUrlTarget(haystack.slice(matchStart, rawEnd), domains, ips, asns);
    }
    chunks.push(' ');
    cursor = rawEnd;
  }
  return chunks.join('');
}

export function extractNetOpsTargets(
  claim: string,
  entities: ReadonlyArray<string>,
): NetOpsTargets {
  const asns = new Set<string>();
  const ips = new Set<string>();
  const domains = new Set<string>();
  const countryCodes = new Set<string>();

  const boundedClaim =
    typeof claim === 'string' ? sliceOnWhitespaceBoundary(claim, MAX_EXTRACT_CHARS) : '';
  const boundedClaimLower = boundedClaim.toLowerCase();
  const boundedEntities = entities
    .slice(0, MAX_ENTITIES)
    .filter((s): s is string => typeof s === 'string' && s.length > 0);

  const substringBudget = { remaining: 2_048 };
  const seenEntities = new Set<string>();
  const entityPhrases: string[] = [];
  for (const entity of boundedEntities) {
    if (entity.length > MAX_URL_TOKEN_CHARS) continue;
    const trimmed = entity.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (seenEntities.has(lower)) continue;
    seenEntities.add(lower);
    const isUrl = lower.startsWith('http://') || lower.startsWith('https://');
    if (isUrl) {
      extractUrlTarget(trimmed, domains, ips, asns);
      continue;
    }
    if (trimmed.length > MAX_ENTITY_CHARS) continue;
    if (trimmed.length <= 253) {
      const ipv6 = parseIpv6Token(trimmed);
      if (ipv6) {
        if (ipv6.isPublic) ips.add(ipv6.ip);
        continue;
      }
      if (isPublicIpv4(trimmed)) {
        ips.add(trimmed);
        continue;
      }
      if (/^[A-Za-z]{2}$/.test(trimmed)) {
        if (!containsBoundedSubstring(boundedClaimLower, `$${lower}`, substringBudget)) {
          const resolved = resolveCountryCentroid(trimmed);
          if (resolved) countryCodes.add(resolved.code);
        }
        continue;
      }
      const bareAsn = /^AS\d{1,10}$/i.test(trimmed) ? normalizeAsn(trimmed) : null;
      if (bareAsn) {
        asns.add(bareAsn);
        continue;
      }
      const entityDomain = normalizeDomain(trimmed);
      if (entityDomain) {
        domains.add(entityDomain);
        continue;
      }
    }
    // Skip entity phrases already contained in the claim (token-bounded) so org/repo fragments from
    // masked URLs, CIDRs, or country phrases are never re-scanned out of context.
    if (!containsBoundedSubstring(boundedClaimLower, lower, substringBudget)) {
      entityPhrases.push(trimmed);
    }
  }

  let haystack = boundedClaim;
  for (const phrase of entityPhrases) {
    const sep = haystack.length > 0 ? ' ' : '';
    if (haystack.length + sep.length + phrase.length > MAX_EXTRACT_CHARS) break;
    haystack += `${sep}${phrase}`;
  }

  // Extract and mask explicit URLs in one linear pass without discarding trailing delimiters or adjacent targets.
  const withoutUrls = extractAndMaskUrls(haystack, domains, ips, asns);

  for (const match of withoutUrls.matchAll(ASN_TOKEN_RE)) {
    const asn = normalizeAsn(match[1]);
    if (asn) asns.add(asn);
  }

  // Extract canonical public IPv6 literals from free text and mask all IPv6 literals (including labels,
  // unmatched brackets, and zone IDs) before IPv4 scanning.
  const withoutIpv6 = maskAndExtractIpv6(withoutUrls, ips);

  for (const match of withoutIpv6.matchAll(IPV4_TOKEN_RE)) {
    const ip = match[0];
    if (isPublicIpv4(ip)) ips.add(ip);
  }

  // Consume each candidate token run once (O(n) with index-loop edge trimming) and strip valid domains
  // before free-text country scanning (so e.g. bbc.co.uk does not inject GB).
  const withoutDomains = withoutIpv6.replace(TOKEN_RUN_RE, (rawRun) => {
    const trimmedRun = trimEdgeChars(rawRun, '.');
    if (!trimmedRun || trimmedRun.length > 253 || !trimmedRun.includes('.') || trimmedRun.includes('_')) {
      return rawRun;
    }
    const lastDot = trimmedRun.lastIndexOf('.');
    const rawTld = lastDot >= 0 ? trimmedRun.slice(lastDot + 1) : '';
    const isPunycodeTld = /^xn--[a-z0-9-]{2,59}$/i.test(rawTld);
    if (!rawTld || (!isPunycodeTld && rawTld !== rawTld.toLowerCase() && rawTld !== rawTld.toUpperCase())) {
      return rawRun;
    }
    const normalized = normalizeDomain(trimmedRun, { fromUrl: false });
    if (normalized) {
      domains.add(normalized);
      return ' ';
    }
    return rawRun;
  });

  // Mask $TICKER spans before country scanning so tickers like $UK, $USA, $UAE, $PERU, or $CUBA never map to countries.
  const withoutTickers = withoutDomains.replace(/(?<![A-Za-z0-9$])\$[A-Z]{2,10}\b/g, ' ');
  for (const code of extractMentionedCountryCodes(withoutTickers)) {
    countryCodes.add(code);
  }

  return {
    asns: [...asns].slice(0, 4),
    ips: [...ips].slice(0, 4),
    domains: [...domains].slice(0, 4),
    countryCodes: [...countryCodes].slice(0, 4),
  };
}

export function assertSafeHttpsUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Blocked non-HTTPS URL scheme: ${parsed.protocol}`);
  }
  if (parsed.port && parsed.port !== '443') {
    throw new Error(`Blocked non-standard HTTPS port: ${parsed.port}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Blocked URL containing embedded credentials');
  }
  const host = trimTrailingChars(parsed.hostname.toLowerCase(), '.');
  if (!host || RESERVED_HOSTNAMES.has(host)) {
    throw new Error(`Blocked reserved host: ${host || '(empty)'}`);
  }
  const bareHost = host.replace(/^\[|\]$/g, '');
  const isIpv6Literal = bareHost.includes(':');
  if (!isIpv6Literal && !bareHost.includes('.')) {
    throw new Error(`Blocked single-label host: ${bareHost}`);
  }
  if (BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    throw new Error(`Blocked local/internal hostname: ${host}`);
  }
  if (IPV4_RE.test(bareHost) && !isPublicIpv4(bareHost)) {
    throw new Error(`Blocked non-public IPv4 target: ${bareHost}`);
  }
  if (isIpv6Literal && !isPublicIpv6(bareHost)) {
    throw new Error(`Blocked non-public IPv6 target: ${bareHost}`);
  }
  return parsed;
}
