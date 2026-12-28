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
const IPV6_CANDIDATE_RE = /[0-9a-fA-F:.\[\]%]+/g;
const TOKEN_RUN_RE = /[a-zA-Z0-9._-]+/g;
const URL_TOKEN_RE = /https?:\/\/(?:\[[0-9a-fA-F:.]+\][^\s"'<>)\]]*|[^\s"'<>)\]\[][^\s"'<>)\]]*)/gi;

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

/**
 * Strict Global Unicast allowlist (2000::/3) minus special-purpose ranges
 * (docs 2001:db8::/32 & 3fff::/20, 6to4, Teredo, benchmarking, ORCHID/ORCHIDv2).
 */
export function isPublicIpv6(raw: string): boolean {
  const g = expandIpv6(raw);
  if (!g) return false;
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

function parseIpv6Token(rawToken: string): { ip: string; isPublic: boolean } | null {
  if (!rawToken.includes(':') || rawToken.length > 64) return null;
  let tok = trimTrailingChars(rawToken, '.');
  if (!tok.includes(':')) return null;

  let candidate: string;
  if (tok.startsWith('[')) {
    const closeIdx = tok.indexOf(']');
    if (closeIdx === -1) return null;
    const rest = tok.slice(closeIdx + 1);
    if (rest !== '' && rest !== ':' && !/^:\d{1,5}$/.test(rest)) return null;
    candidate = tok.slice(1, closeIdx);
  } else {
    if (tok.includes('[') || tok.includes(']')) return null;
    if (tok.startsWith(':') && !tok.startsWith('::')) tok = tok.slice(1);
    if (tok.endsWith(':') && !tok.endsWith('::')) tok = tok.slice(0, -1);
    candidate = tok;
  }

  if (!candidate || candidate.length > 45 || !candidate.includes(':')) return null;
  if (!expandIpv6(candidate)) return null;
  return { ip: candidate.toLowerCase(), isPublic: isPublicIpv6(candidate) };
}

function extractUrlTarget(rawUrl: string, domains: Set<string>, ips: Set<string>): void {
  if (rawUrl.length > MAX_URL_TOKEN_CHARS) return;
  const cleaned = trimTrailingChars(rawUrl, '.,)');
  try {
    const parsed = new URL(cleaned);
    const hostname = parsed.hostname.toLowerCase();
    if ((hostname.startsWith('[') && hostname.endsWith(']')) || hostname.includes(':')) {
      const host = hostname.replace(/^\[|\]$/g, '');
      if (isPublicIpv6(host)) ips.add(host);
      return;
    }
    if (isPublicIpv4(hostname)) {
      ips.add(hostname);
      return;
    }
  } catch {
    return;
  }
  const normalized = normalizeDomain(cleaned, { fromUrl: true });
  if (normalized) domains.add(normalized);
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
  const boundedEntities = entities
    .slice(0, MAX_ENTITIES)
    .filter((s): s is string => typeof s === 'string' && s.length > 0);

  const entityPhrases: string[] = [];
  for (const entity of boundedEntities) {
    if (entity.length > MAX_URL_TOKEN_CHARS) continue;
    const trimmed = entity.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    const isUrl = lower.startsWith('http://') || lower.startsWith('https://');
    if (isUrl) {
      extractUrlTarget(trimmed, domains, ips);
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
        const resolved = resolveCountryCentroid(trimmed);
        if (resolved) countryCodes.add(resolved.code);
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
    entityPhrases.push(trimmed);
  }

  let haystack = boundedClaim;
  for (const phrase of entityPhrases) {
    const sep = haystack.length > 0 ? ' ' : '';
    if (haystack.length + sep.length + phrase.length > MAX_EXTRACT_CHARS) break;
    haystack += `${sep}${phrase}`;
  }

  // Mask explicit URLs in one linear pass so URL hostnames keep fromUrl: true and URL IP literals are handled directly.
  const withoutUrls = haystack.replace(URL_TOKEN_RE, (rawUrl) => {
    extractUrlTarget(rawUrl, domains, ips);
    return ' ';
  });

  for (const match of withoutUrls.matchAll(ASN_TOKEN_RE)) {
    const asn = normalizeAsn(match[1]);
    if (asn) asns.add(asn);
  }

  // Extract public IPv6 literals from free text and mask all IPv6 literals (including ::ffff:1.1.1.1) before IPv4 scanning.
  const withoutIpv6 = withoutUrls.replace(IPV6_CANDIDATE_RE, (tok) => {
    const parsed = parseIpv6Token(tok);
    if (!parsed) return tok;
    if (parsed.isPublic) ips.add(parsed.ip);
    return ' ';
  });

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

  for (const code of extractMentionedCountryCodes(withoutDomains)) {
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
