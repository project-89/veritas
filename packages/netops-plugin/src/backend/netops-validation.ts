import { scanUrlSpans, safeDecodePercent, trimTrailingChars } from '@veritas/shared/utils';
import { parse as parseDomain } from 'tldts';
import { extractMentionedCountryCodes, resolveCountryCentroid } from './country-centroids';

const MAX_ASN = 4_294_967_295;
const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const ASN_EXPLICIT_RE =
  /(?<![A-Za-z0-9])(?:[Aa][Ss][Nn][\s:#=-]*|[Aa][Ss](?=\d)|AS-)(\d{1,10})\b(?!\.\d)/g;
const ASN_SPACED_RE = /(?<![A-Za-z0-9])AS\s+(\d{1,10})\b(?!\.\d)/g;
const ASN_FALSE_AFTER_QUANTITY_RE =
  /^\s*(?:%|percent\b|million\b|billion\b|thousand\b|hundred\b|k\b|m\b|people\b|users\b|customers\b|citizens\b|subscribers\b|residents\b|victims\b|dead\b|died\b|killed\b|injured\b|hurt\b|arrested\b|homes\b|flights\b|sites\b|countries\b|states\b|cities\b|companies\b|firms\b|banks\b|stocks\b|workers\b|troops\b|soldiers\b|ships\b|planes\b|vessels\b|protesters\b|voters\b|members\b|delegates\b|nations\b|officials\b|hours\b|days\b|weeks\b|months\b|years\b|minutes\b|seconds\b|points\b|shares\b|tons\b|miles\b|km\b|gb\b|tb\b|mb\b)/i;
const ASN_FALSE_AFTER_YEAR_CLAUSE_RE =
  /^\s*(?:ends?|begins?|starts?|approaches?|nears?|closes?|draws?|comes?|wraps?|opens?|looms?|rolls?|hits?|marks?|saw|sees?|brought|brings?|data\b|elections?\b|budget\b|season\b|report\b)/i;
const ASN_TRUE_BEFORE_CUE_RE =
  /(?:\b(?:ON|BY|OF|FROM|FOR|IN|TO|VIA|AT|WITH|AND|OR|PEER(?:S|ING)?|ROUTES?|PREFIX(?:ES)?|HIJACK(?:ED|ING|S)?|OUTAGE(?:S)?|NETWORK|ISP|ASN|AUTONOMOUS\s+SYSTEM|RIPESTAT|RDAP|BGP|RPKI|TRANSIT)|[:([,])\s*$/;
const ASN_TRUE_AFTER_CUE_RE =
  /^\s*(?:\([A-Z0-9\s-]{2,24}\)|[)\],;:](?!\d)|(?:(?:IS|WAS|REMAINS?|WENT|GOES|BECAME)\s+(?:DOWN|UP|OFFLINE|ONLINE|HIJACKED|UNANNOUNCED|ANNOUNCED|DISRUPTED|BLOCKED|FILTERED|DEGRADED|UNREACHABLE)|OUTAGE(?:S)?|DOWN|UP|OFFLINE|ONLINE|HIJACK(?:ED|ING|S)?|LEAK(?:ED|ING|S)?|ANNOUNCE(?:D|S|ING)?|UNANNOUNCED|WITHDRAW(?:N|S|ING)?|WITHDREW|ORIGINAT(?:ES?|ED|ING)|ADVERTIS(?:ES?|ED|ING)|ROUTING|ROUTES?|PREFIX(?:ES)?|BGP|RPKI|PEERS?|PEERING|TRANSIT|LOST|DROP(?:S|PED|PING)?|DISRUPTED|BLOCKED|FILTERED|IN\s+[A-Z]{2,}|AND\s+AS\b)\b)/;

function extractAsnsFromText(text: string, asns: Set<string>): void {
  for (const match of text.matchAll(ASN_EXPLICIT_RE)) {
    const matchEnd = (match.index ?? 0) + match[0].length;
    const tail = text.slice(matchEnd, matchEnd + 32);
    if (/^(?:\.\d|[%kmb]\b)/i.test(tail)) continue;
    if (match[1]!.length <= 3 && /^(?:,\d{3})+(?!,?\d)/.test(tail)) continue;
    const asn = normalizeAsn(match[1]);
    if (asn) asns.add(asn);
  }
  ASN_SPACED_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ASN_SPACED_RE.exec(text)) !== null) {
    const digits = m[1];
    const asn = normalizeAsn(digits);
    if (!asn) continue;
    const matchStart = m.index;
    const matchEnd = matchStart + m[0].length;
    const afterText = text.slice(matchEnd, matchEnd + 40);
    if (/^(?:\.\d|[%kmb]\b)/i.test(afterText)) continue;
    if (digits && digits.length <= 3 && /^(?:,\d{3})+(?!,?\d)/.test(afterText)) continue;
    if (ASN_FALSE_AFTER_QUANTITY_RE.test(afterText)) continue;
    const num = Number(digits);
    if (num >= 1900 && num <= 2100 && ASN_FALSE_AFTER_YEAR_CLAUSE_RE.test(afterText)) {
      continue;
    }

    // Isolate the match's local clause so unrelated lowercase text (e.g. " - Reuters" or URL handles)
    // cannot disable the all-caps headline guard.
    let clauseStart = matchStart;
    while (
      clauseStart > 0 &&
      matchStart - clauseStart < 32 &&
      !/[\n.!?;|\-\u2013\u2014]/.test(text[clauseStart - 1]!)
    ) {
      clauseStart--;
    }
    let clauseEnd = matchEnd;
    while (
      clauseEnd < text.length &&
      clauseEnd - matchEnd < 32 &&
      !/[\n.!?;|\-\u2013\u2014]/.test(text[clauseEnd]!)
    ) {
      clauseEnd++;
    }
    const clauseBefore = text.slice(clauseStart, matchStart);
    const clauseAfter = text.slice(matchEnd, clauseEnd);
    const clauseWithoutMatch = `${clauseBefore} ${clauseAfter}`;
    const isAllCapsClause =
      !/[a-z]/.test(clauseWithoutMatch) && /[A-Z]{2,}/.test(clauseWithoutMatch);
    if (!isAllCapsClause) {
      asns.add(asn);
      continue;
    }
    if (ASN_TRUE_BEFORE_CUE_RE.test(clauseBefore) || ASN_TRUE_AFTER_CUE_RE.test(clauseAfter)) {
      asns.add(asn);
    }
  }
}
const MAX_EXTRACT_CHARS = 65_536;
const MAX_URL_TOKEN_CHARS = 2_048;
const MAX_ENTITIES = 100;
const MAX_ENTITY_CHARS = 512;
const IPV4_TOKEN_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const FREE_TEXT_TOKEN_RE = /[^\s"'`<>(),;{}|\u2018\u2019\u201C\u201D\u2013\u2014\u2026]+/g;
const UNICODE_RUN_RE = /%[0-9a-fA-F]{2}[\p{L}\p{N}\p{M}%._-]*|[\p{L}\p{N}\p{M}._-]+/gu;
const SCRIPT_SPLIT_RUN_RE =
  /[\p{Script=Latin}\p{N}\p{M}._-]+|[^\p{Script=Latin}\p{N}\p{M}\p{P}\p{S}\s]+/gu;

function hasMixedLatinNonLatinLabel(domainCandidate: string): boolean {
  for (const label of domainCandidate.split('.')) {
    if (!label) continue;
    if (
      /\p{Script=Latin}/u.test(label) &&
      /\p{L}/u.test(label.replace(/\p{Script=Latin}+/gu, ''))
    ) {
      return true;
    }
  }
  return false;
}

function tryNormalizeFreeTextDomain(rawRun: string): string | null {
  const trimmedRun = trimEdgeChars(rawRun, '.');
  if (
    !trimmedRun ||
    trimmedRun.length > 253 ||
    !trimmedRun.includes('.') ||
    trimmedRun.includes('_')
  ) {
    return null;
  }
  const lastDot = trimmedRun.lastIndexOf('.');
  const rawTld = lastDot >= 0 ? trimmedRun.slice(lastDot + 1) : '';
  const isPunycodeTld = /^xn--[a-z0-9-]{2,59}$/i.test(rawTld);
  const isAsciiAlphaTld = /^[a-z]+$/i.test(rawTld);
  if (
    !rawTld ||
    (isAsciiAlphaTld &&
      !isPunycodeTld &&
      rawTld !== rawTld.toLowerCase() &&
      rawTld !== rawTld.toUpperCase())
  ) {
    return null;
  }
  return normalizeDomain(trimmedRun, { fromUrl: false });
}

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

function containsBoundedSubstring(
  haystackLower: string,
  needleLower: string,
  budget?: { remaining: number },
): 'found' | 'not-found' | 'exhausted' {
  if (!needleLower) return 'not-found';
  const isAlphaNum = (ch: string | undefined): boolean =>
    ch !== undefined && ((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9'));
  let from = 0;
  while (from <= haystackLower.length - needleLower.length) {
    if (budget) {
      if (budget.remaining <= 0) return 'exhausted';
      budget.remaining--;
    }
    const idx = haystackLower.indexOf(needleLower, from);
    if (idx === -1) return 'not-found';
    const before = idx > 0 ? haystackLower[idx - 1] : undefined;
    const after =
      idx + needleLower.length < haystackLower.length
        ? haystackLower[idx + needleLower.length]
        : undefined;
    if (!isAlphaNum(before) && !isAlphaNum(after)) return 'found';
    let next = idx + 1;
    while (next < haystackLower.length && isAlphaNum(haystackLower[next - 1])) {
      next++;
    }
    from = next;
  }
  return 'not-found';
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

const RESERVED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
]);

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

function isBlockedHostSuffix(host: string): boolean {
  return BLOCKED_HOST_SUFFIXES.some((suffix) => {
    const bare = suffix.startsWith('.') ? suffix.slice(1) : suffix;
    return host === bare || host.endsWith(suffix);
  });
}

const STRICT_ISO_DATE_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:(Z)|([+-])(\d{2}):?(\d{2}))?)?$/i;

export function parseStrictIsoDate(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = STRICT_ISO_DATE_RE.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const calCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    calCheck.getUTCFullYear() !== year ||
    calCheck.getUTCMonth() + 1 !== month ||
    calCheck.getUTCDate() !== day
  ) {
    return null;
  }
  if (match[4] !== undefined) {
    const hour = Number(match[4]);
    const min = Number(match[5]);
    const sec = match[6] !== undefined ? Number(match[6]) : 0;
    if (hour > 23 || min > 59 || sec > 59) return null;
  }
  if (match[10] !== undefined) {
    const offHour = Number(match[10]);
    const offMin = Number(match[11]);
    if (offHour > 23 || offMin > 59) return null;
  }
  const hasZone = Boolean(match[8] || match[9]);
  const isoBody = match[4] !== undefined ? trimmed.replace(' ', 'T') : `${trimmed}T00:00:00`;
  const normalized = hasZone ? isoBody : `${isoBody}Z`;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function normalizeAsn(raw: unknown): string | null {
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 1 || raw > MAX_ASN) return null;
    return String(raw);
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = /^(?:ASN[\s:#-]*|AS[\s-]*)?(\d{1,10})$/i.exec(trimmed);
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
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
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
  const left = g
    .slice(0, bestStart)
    .map((v) => v.toString(16))
    .join(':');
  const right = g
    .slice(bestStart + bestLen)
    .map((v) => v.toString(16))
    .join(':');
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

export function canonicalizeIp(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^\[|\]$/g, '');
  if (!trimmed) return null;
  if (trimmed.includes(':')) {
    const groups = expandIpv6(trimmed);
    return groups ? canonicalizeIpv6(groups) : null;
  }
  const octets = parseIpv4Octets(trimmed);
  return octets ? octets.join('.') : null;
}

function ipToVersionAndBigInt(raw: string): { version: 4 | 6; value: bigint } | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^\[|\]$/g, '');
  if (!trimmed) return null;
  if (trimmed.includes(':')) {
    const groups = expandIpv6(trimmed);
    if (!groups) return null;
    let value = 0n;
    for (const g of groups) {
      value = (value << 16n) | BigInt(g);
    }
    return { version: 6, value };
  }
  const octets = parseIpv4Octets(trimmed);
  if (!octets) return null;
  let value = 0n;
  for (const o of octets) {
    value = (value << 8n) | BigInt(o);
  }
  return { version: 4, value };
}

export function ipInCidr(ip: string, cidr: string): boolean {
  if (typeof ip !== 'string' || typeof cidr !== 'string') return false;
  const slashIdx = cidr.indexOf('/');
  if (slashIdx <= 0 || slashIdx !== cidr.lastIndexOf('/')) return false;
  const prefixStr = cidr.slice(slashIdx + 1).trim();
  if (!/^\d+$/.test(prefixStr)) return false;
  const target = ipToVersionAndBigInt(ip);
  const net = ipToVersionAndBigInt(cidr.slice(0, slashIdx));
  if (!target || !net || target.version !== net.version) return false;
  const maxBits = target.version === 4 ? 32 : 128;
  const prefixLen = Number(prefixStr);
  if (!Number.isInteger(prefixLen) || prefixLen < 0 || prefixLen > maxBits) return false;
  if (prefixLen === 0) return true;
  const shift = BigInt(maxBits - prefixLen);
  return target.value >> shift === net.value >> shift;
}

export function ipInRange(ip: string, startAddress: string, endAddress: string): boolean {
  const target = ipToVersionAndBigInt(ip);
  const start = ipToVersionAndBigInt(startAddress);
  const end = ipToVersionAndBigInt(endAddress);
  if (!target || !start || !end) return false;
  if (target.version !== start.version || target.version !== end.version) return false;
  if (start.value > end.value) return false;
  return start.value <= target.value && target.value <= end.value;
}

function hasNonAscii(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 0x7f) return true;
  }
  return false;
}

export function normalizeDomain(raw: string, options: { fromUrl?: boolean } = {}): string | null {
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
  } else if (hasNonAscii(trimmed) && !/[\s%:/]/.test(trimmed)) {
    try {
      candidate = new URL(`https://${trimmed}`).hostname.toLowerCase();
    } catch {
      return null;
    }
  }
  candidate = trimTrailingChars(candidate, '.');
  if (!candidate || candidate.length > 253) return null;
  if (candidate.startsWith('[') || IPV4_RE.test(candidate)) return null;
  if (RESERVED_HOSTNAMES.has(candidate)) return null;
  if (isBlockedHostSuffix(candidate)) return null;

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
  tok = tok.replace(/^[^0-9a-zA-Z:[]+/, '');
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
      } else if (rest.includes('/')) {
        // Defer bracketed IPv6 followed by URL path segments (e.g. [2606:4700::1]/AS133, [2606:4700::1111]:443/x).
        return null;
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
  // Mask unbracketed IPv4-embedded IPv6 with one or more trailing :port/:suffix segments (e.g. ::ffff:8.8.8.8:443:foo).
  let working = candidate;
  for (let peel = 0; peel < 4; peel++) {
    const lastColon = working.lastIndexOf(':');
    if (lastColon <= 0) break;
    const suffix = working.slice(lastColon + 1);
    const base = working.slice(0, lastColon);
    if (!/^[a-z0-9_-]+$/i.test(suffix) || !base.includes('.')) break;
    const baseGroups = expandIpv6(base);
    if (baseGroups) {
      return {
        ip: canonicalizeIpv6(baseGroups),
        isPublic: false,
        labelPrefix,
      };
    }
    working = base;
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
    const parts = tok.split(/([^0-9a-zA-Z:.[\]%_]+|[/-])/);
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
        const isCidrFollowedByAnotherSlash = i + 3 < parts.length && parts[i + 3] === '/';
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
  const decodedSuffix = safeDecodePercent(
    `${parsed.pathname} ${parsed.search} ${parsed.hash}`,
  ).replace(/[?&#=]/g, ' ');
  const suffixWithoutIpv6 = maskAndExtractIpv6(decodedSuffix, ips).replace(/\//g, ' ');
  extractAsnsFromText(suffixWithoutIpv6, asns);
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
  const spans = scanUrlSpans(haystack);
  if (spans.length === 0) return haystack;
  const chunks: string[] = [];
  let cursor = 0;
  for (const span of spans) {
    chunks.push(haystack.slice(cursor, span.start));
    if (span.end - span.start <= MAX_URL_TOKEN_CHARS) {
      extractUrlTarget(haystack.slice(span.start, span.end), domains, ips, asns);
    }
    chunks.push(' ');
    cursor = span.end;
  }
  chunks.push(haystack.slice(cursor));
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

  const claimTickerTokens = new Set<string>();
  for (const match of boundedClaimLower.matchAll(/(?<![a-z0-9$])\$([a-z]{2,10})\b/g)) {
    if (match[1]) claimTickerTokens.add(match[1]);
  }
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
        if (!claimTickerTokens.has(lower)) {
          const resolved = resolveCountryCentroid(trimmed);
          if (resolved) countryCodes.add(resolved.code);
        }
        continue;
      }
      const bareAsn = /^(?:ASN[\s:#-]*|AS[\s-]?)\d{1,10}$/i.test(trimmed)
        ? normalizeAsn(trimmed)
        : null;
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
    // Skip entity phrases already contained in the claim (token-bounded) or when comparison budget exhausts (fail closed).
    if (containsBoundedSubstring(boundedClaimLower, lower, substringBudget) === 'not-found') {
      entityPhrases.push(trimmed);
    }
  }

  // Extract and mask explicit URLs independently on claim vs entity phrases so unrelated entity
  // text never influences local clause ASN classification for the original claim.
  const maskedClaim = extractAndMaskUrls(boundedClaim, domains, ips, asns);
  extractAsnsFromText(maskedClaim, asns);
  const maskedEntityParts: string[] = [];
  let combinedLen = boundedClaim.length;
  for (const phrase of entityPhrases) {
    const sepLen = combinedLen > 0 ? 1 : 0;
    if (combinedLen + sepLen + phrase.length > MAX_EXTRACT_CHARS) break;
    combinedLen += sepLen + phrase.length;
    const maskedPhrase = extractAndMaskUrls(phrase, domains, ips, asns);
    extractAsnsFromText(maskedPhrase, asns);
    maskedEntityParts.push(maskedPhrase);
  }
  const withoutUrls =
    maskedEntityParts.length > 0 ? `${maskedClaim} ${maskedEntityParts.join(' ')}` : maskedClaim;

  // Extract canonical public IPv6 literals from free text and mask all IPv6 literals (including labels,
  // unmatched brackets, and zone IDs) before IPv4 scanning.
  const withoutIpv6 = maskAndExtractIpv6(withoutUrls, ips);

  for (const match of withoutIpv6.matchAll(IPV4_TOKEN_RE)) {
    const ip = match[0];
    if (isPublicIpv4(ip)) ips.add(ip);
  }

  // Consume each Unicode run first (preserving non-Latin IDNs like яндекс.рф or 例え.jp);
  // split by script only when a label mixes Latin and non-Latin letters (e.g. 访问example.com失败).
  const withoutDomains = withoutIpv6.replace(UNICODE_RUN_RE, (rawRun) => {
    if (rawRun.startsWith('%')) return rawRun;
    if (!hasMixedLatinNonLatinLabel(rawRun)) {
      const normalized = tryNormalizeFreeTextDomain(rawRun);
      if (normalized) {
        domains.add(normalized);
        return ' ';
      }
      return rawRun;
    }
    return rawRun.replace(SCRIPT_SPLIT_RUN_RE, (subRun) => {
      const normalized = tryNormalizeFreeTextDomain(subRun);
      if (normalized) {
        domains.add(normalized);
        return ' ';
      }
      return subRun;
    });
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
  if (isBlockedHostSuffix(host)) {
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

export function assertPublicIpAddress(ip: string): void {
  const cleaned = ip.trim().replace(/^\[|\]$/g, '');
  if (!cleaned || !isPublicIp(cleaned)) {
    throw new Error(`Blocked non-public resolved IP target: ${ip}`);
  }
}
