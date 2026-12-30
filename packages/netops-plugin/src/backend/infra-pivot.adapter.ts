import { Logger } from '@nestjs/common';
import type { EvidenceAdapter, EvidenceSource } from '@veritas/analysis';
import type { TelemetryProvenance } from '@veritas/shared/types';
import type { NetOpsAdapterHealth } from './ioda.adapter';
import { isAbortError, NetOpsHttpClient, NetOpsHttpError } from './netops-http';
import {
  assertSafeHttpsUrl,
  canonicalizeIp,
  extractNetOpsTargets,
  extractRegistrableDomain,
  ipInCidr,
  ipInRange,
  normalizeAsn,
  parseStrictIsoDate,
} from './netops-validation';
import {
  assertRipeStatAsnResourceMatch,
  assertRipeStatIpResourceMatch,
  isRipeStatOk,
  type RipeStatAsOverviewData,
  type RipeStatEnvelope,
  type RipeStatNetworkInfoData,
} from './ripestat.adapter';

const RIPESTAT_BASE = 'https://stat.ripe.net/data';
const CRTSH_URL = 'https://crt.sh/';
const RDAP_BASE = 'https://rdap.org';
const SOURCE_APP = 'veritas-osint';
const PIVOT_CACHE_TTL_MS = 60 * 60 * 1000;
const CRTSH_MAX_BYTES = 2 * 1024 * 1024;
const MAX_SUBDOMAINS = 25;
const MAX_ISSUERS = 10;
const MAX_RDAP_SELF_URL_LENGTH = 2048;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export interface CrtShRecord {
  id?: number;
  issuer_name?: string;
  common_name?: string;
  name_value?: string;
  not_before?: string;
  not_after?: string;
  serial_number?: string;
}

export interface CrtShSummary {
  domain: string;
  certificateCount: number;
  uniqueHostnameCount: number;
  subdomains: string[];
  issuers: string[];
  earliestNotBefore: string | null;
  latestNotAfter: string | null;
}

export interface RdapEntity {
  handle?: string;
  roles?: string[];
  vcardArray?: unknown;
  entities?: Array<RdapEntity | null>;
}

export interface RdapRecord {
  objectClassName?: string;
  handle?: string;
  ldhName?: string;
  name?: string;
  country?: string;
  startAddress?: string;
  endAddress?: string;
  cidr0_cidrs?: Array<{ v4prefix?: string; v6prefix?: string; length?: number } | null>;
  startAutnum?: number;
  endAutnum?: number;
  status?: unknown[];
  events?: Array<{ eventAction?: string; eventDate?: string } | null>;
  nameservers?: Array<{ ldhName?: string } | null>;
  entities?: Array<RdapEntity | null>;
  links?: Array<{ rel?: string; href?: string } | null>;
}

export interface RdapSummary {
  objectClassName: string | null;
  handle: string | null;
  name: string | null;
  country: string | null;
  range: string | null;
  registrarOrOrg: string | null;
  status: string[];
  nameservers: string[];
  registeredAt: string | null;
  lastChangedAt: string | null;
  expiresAt: string | null;
  selfUrl: string | null;
}

function normalizeDateIso(raw: unknown): string | null {
  return parseStrictIsoDate(raw);
}

function extractRawSelfLinkHref(record: RdapRecord): string | null {
  return Array.isArray(record.links)
    ? (record.links.find(
        (l) => l && typeof l === 'object' && l.rel === 'self' && typeof l.href === 'string',
      )?.href ?? null)
    : null;
}

function extractValidatedSelfLinkUrl(record: RdapRecord, label: string): URL | null {
  const rawSelf = extractRawSelfLinkHref(record);
  if (rawSelf !== null && rawSelf.trim().length > MAX_RDAP_SELF_URL_LENGTH) {
    throw new NetOpsHttpError(`RDAP self URL exceeds maximum length for ${label}`, 200, 'rdap');
  }
  const safe = safeHttpsSelfUrl(rawSelf);
  if (!safe) return null;
  try {
    return new URL(safe);
  } catch {
    return null;
  }
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end--;
  return end === value.length ? value : value.slice(0, end);
}

function isValidMatchingHostname(raw: string, baseDomain: string): boolean {
  if (!raw || raw.length > 253) return false;
  if (raw.includes('@') || /\s/.test(raw)) return false;
  const labels = raw.split('.');
  if (labels.length < 2) return false;
  if (!labels.every((label) => DNS_LABEL_RE.test(label))) return false;
  return raw === baseDomain || raw.endsWith(`.${baseDomain}`);
}

function safeHttpsSelfUrl(href: unknown): string | null {
  if (typeof href !== 'string') return null;
  const trimmed = href.trim();
  if (!trimmed || trimmed.length > MAX_RDAP_SELF_URL_LENGTH) return null;
  try {
    return assertSafeHttpsUrl(trimmed).toString();
  } catch {
    return null;
  }
}

function resolveObservedAt(candidateIso: string | null | undefined, retrievedAt: string): string {
  if (!candidateIso) return retrievedAt;
  const candidateMs = Date.parse(candidateIso);
  const retrievedMs = Date.parse(retrievedAt);
  if (!Number.isFinite(candidateMs) || !Number.isFinite(retrievedMs)) return retrievedAt;
  return candidateMs <= retrievedMs ? new Date(candidateMs).toISOString() : retrievedAt;
}

function isRdapNotFound(reason: unknown): boolean {
  return reason instanceof NetOpsHttpError && reason.status === 404;
}

function assertRipeStatOk(payload: RipeStatEnvelope<unknown>, label: string): void {
  if (!isRipeStatOk(payload)) {
    throw new NetOpsHttpError(`RIPEstat returned error envelope for ${label}`, 200, 'ripestat');
  }
}

function trimTrailingDots(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '.') end--;
  return end === value.length ? value : value.slice(0, end);
}

function hasUsableRdapContent(summary: RdapSummary): boolean {
  return Boolean(
    summary.handle ||
      summary.name ||
      summary.country ||
      summary.range ||
      summary.registrarOrOrg ||
      summary.status.length > 0 ||
      summary.nameservers.length > 0 ||
      summary.registeredAt ||
      summary.lastChangedAt ||
      summary.expiresAt ||
      summary.selfUrl,
  );
}

function validateRdapRecord(payload: unknown): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new NetOpsHttpError('RDAP returned non-object JSON payload', 200, 'rdap');
  }
  const r = payload as Record<string, unknown>;
  if (typeof r['errorCode'] === 'number') {
    throw new NetOpsHttpError(`RDAP returned errorCode ${r['errorCode']}`, r['errorCode'], 'rdap');
  }
  const summary = summarizeRdapRecord(r as RdapRecord);
  if (!hasUsableRdapContent(summary)) {
    throw new NetOpsHttpError('RDAP returned empty or unrecognized JSON payload', 200, 'rdap');
  }
}

function validateRdapDomainRecord(payload: unknown, expectedDomain: string): void {
  validateRdapRecord(payload);
  const r = payload as RdapRecord;
  const expectedLower = expectedDomain.toLowerCase();
  if (
    typeof r.objectClassName === 'string' &&
    r.objectClassName.trim().toLowerCase() !== 'domain'
  ) {
    throw new NetOpsHttpError(
      `RDAP objectClassName mismatch for domain ${expectedDomain}: got ${r.objectClassName}`,
      200,
      'rdap',
    );
  }
  if (r.ldhName !== undefined && r.ldhName !== null) {
    const got =
      typeof r.ldhName === 'string' ? trimTrailingDots(r.ldhName.trim().toLowerCase()) : '';
    if (!got || got !== expectedLower) {
      throw new NetOpsHttpError(
        `RDAP ldhName mismatch for ${expectedDomain}: got ${String(r.ldhName)}`,
        200,
        'rdap',
      );
    }
  }
  const selfUrl = extractValidatedSelfLinkUrl(r, expectedDomain);
  if (selfUrl) {
    const domMatch = /(?:^|\/)domain\/([^/?#]+)/i.exec(selfUrl.pathname);
    if (domMatch && domMatch[1]) {
      let seg = domMatch[1];
      try {
        seg = decodeURIComponent(seg);
      } catch {
        // leave raw segment
      }
      const normalizedSeg = trimTrailingDots(seg.trim().toLowerCase());
      if (normalizedSeg && normalizedSeg !== expectedLower) {
        throw new NetOpsHttpError(
          `RDAP self URL domain mismatch for ${expectedDomain}: got ${normalizedSeg}`,
          200,
          'rdap',
        );
      }
    }
  }
}

function validateRdapIpRecord(payload: unknown, expectedIp: string): void {
  validateRdapRecord(payload);
  const r = payload as RdapRecord;
  if (
    typeof r.objectClassName === 'string' &&
    r.objectClassName.trim().toLowerCase() !== 'ip network'
  ) {
    throw new NetOpsHttpError(
      `RDAP objectClassName mismatch for IP ${expectedIp}: got ${r.objectClassName}`,
      200,
      'rdap',
    );
  }
  let validatedStartCanon: string | null = null;
  if (r.startAddress !== undefined || r.endAddress !== undefined) {
    if (
      typeof r.startAddress !== 'string' ||
      r.startAddress.trim().length === 0 ||
      typeof r.endAddress !== 'string' ||
      r.endAddress.trim().length === 0 ||
      !ipInRange(expectedIp, r.startAddress, r.endAddress)
    ) {
      throw new NetOpsHttpError(
        `RDAP IP range mismatch for ${expectedIp}: ${String(r.startAddress)} - ${String(r.endAddress)}`,
        200,
        'rdap',
      );
    }
    validatedStartCanon = canonicalizeIp(r.startAddress);
  }
  const validatedCidrs: string[] = [];
  if (Array.isArray(r.cidr0_cidrs) && r.cidr0_cidrs.length > 0) {
    for (const c of r.cidr0_cidrs) {
      if (!c || typeof c !== 'object' || typeof c.length !== 'number') continue;
      const prefix =
        typeof c.v4prefix === 'string'
          ? c.v4prefix
          : typeof c.v6prefix === 'string'
            ? c.v6prefix
            : '';
      if (prefix) validatedCidrs.push(`${prefix}/${c.length}`);
    }
    if (validatedCidrs.length > 0 && !validatedCidrs.some((cidr) => ipInCidr(expectedIp, cidr))) {
      throw new NetOpsHttpError(
        `RDAP cidr0_cidrs mismatch for ${expectedIp}: ${validatedCidrs.join(', ')}`,
        200,
        'rdap',
      );
    }
  }
  if (
    typeof r.handle === 'string' &&
    r.handle.includes('/') &&
    !ipInCidr(expectedIp, r.handle.trim())
  ) {
    throw new NetOpsHttpError(
      `RDAP handle CIDR mismatch for ${expectedIp}: ${r.handle}`,
      200,
      'rdap',
    );
  }
  const selfUrl = extractValidatedSelfLinkUrl(r, expectedIp);
  if (selfUrl) {
    const lowerPath = selfUrl.pathname.toLowerCase();
    const ipPrefixOffset = lowerPath.startsWith('ip/')
      ? 3
      : (() => {
          const idx = lowerPath.indexOf('/ip/');
          return idx >= 0 ? idx + 4 : -1;
        })();
    const rawTarget = ipPrefixOffset >= 0 ? selfUrl.pathname.slice(ipPrefixOffset) : '';
    if (rawTarget) {
      let target = rawTarget;
      try {
        target = decodeURIComponent(target);
      } catch {
        // leave raw target
      }
      target = trimTrailingSlashes(target).trim();
      if (target) {
        const expectedCanon = canonicalizeIp(expectedIp);
        const dashIdx = target.indexOf('-');
        const rangeStart = dashIdx > 0 ? target.slice(0, dashIdx).trim() : '';
        const rangeEnd =
          dashIdx > 0 && dashIdx < target.length - 1 ? target.slice(dashIdx + 1).trim() : '';
        let selfMatches = false;
        if (rangeStart && rangeEnd) {
          selfMatches = ipInRange(expectedIp, rangeStart, rangeEnd);
        } else if (target.includes('/')) {
          selfMatches = ipInCidr(expectedIp, target);
        } else {
          const targetCanon = canonicalizeIp(target);
          const matchingCidrs = validatedCidrs.filter((c) => ipInCidr(expectedIp, c));
          selfMatches = Boolean(
            targetCanon &&
              ((expectedCanon && targetCanon === expectedCanon) ||
                (validatedStartCanon && targetCanon === validatedStartCanon) ||
                matchingCidrs.some((c) => {
                  const slash = c.indexOf('/');
                  return slash > 0 && canonicalizeIp(c.slice(0, slash)) === targetCanon;
                })),
          );
        }
        if (!selfMatches) {
          throw new NetOpsHttpError(
            `RDAP self URL IP mismatch for ${expectedIp}: got ${target}`,
            200,
            'rdap',
          );
        }
      }
    }
  }
}

function validateRdapAutnumRecord(payload: unknown, expectedAsn: string): void {
  validateRdapRecord(payload);
  const r = payload as RdapRecord;
  if (
    typeof r.objectClassName === 'string' &&
    r.objectClassName.trim().toLowerCase() !== 'autnum'
  ) {
    throw new NetOpsHttpError(
      `RDAP objectClassName mismatch for AS${expectedAsn}: got ${r.objectClassName}`,
      200,
      'rdap',
    );
  }
  const asnNum = Number(expectedAsn);
  let validatedRange: { start: number; end: number } | null = null;
  if (r.startAutnum !== undefined || r.endAutnum !== undefined) {
    if (
      typeof r.startAutnum !== 'number' ||
      typeof r.endAutnum !== 'number' ||
      !Number.isInteger(r.startAutnum) ||
      !Number.isInteger(r.endAutnum) ||
      r.startAutnum > asnNum ||
      asnNum > r.endAutnum
    ) {
      throw new NetOpsHttpError(
        `RDAP autnum range mismatch for AS${expectedAsn}: ${String(r.startAutnum)} - ${String(r.endAutnum)}`,
        200,
        'rdap',
      );
    }
    validatedRange = { start: r.startAutnum, end: r.endAutnum };
  }
  const isRangeStartAsn = (asn: string | null): boolean =>
    Boolean(
      asn &&
        validatedRange !== null &&
        validatedRange.start < validatedRange.end &&
        asn === String(validatedRange.start),
    );
  if (typeof r.handle === 'string' && /^AS\d+$/i.test(r.handle.trim())) {
    const handleAsn = normalizeAsn(r.handle);
    if (handleAsn !== expectedAsn && !isRangeStartAsn(handleAsn)) {
      throw new NetOpsHttpError(
        `RDAP autnum handle mismatch for AS${expectedAsn}: got ${r.handle}`,
        200,
        'rdap',
      );
    }
  }
  const selfUrl = extractValidatedSelfLinkUrl(r, `AS${expectedAsn}`);
  if (selfUrl) {
    const asMatch = /(?:^|\/)autnum\/([^/?#]+)/i.exec(selfUrl.pathname);
    if (asMatch && asMatch[1]) {
      let seg = asMatch[1];
      try {
        seg = decodeURIComponent(seg);
      } catch {
        // leave raw segment
      }
      seg = seg.trim();
      if (/^(?:AS)?\d+$/i.test(seg)) {
        const selfAsn = normalizeAsn(seg);
        if (selfAsn !== expectedAsn && !isRangeStartAsn(selfAsn)) {
          throw new NetOpsHttpError(
            `RDAP self URL autnum mismatch for AS${expectedAsn}: got ${seg}`,
            200,
            'rdap',
          );
        }
      }
    }
  }
}

export function summarizeCrtShRecords(
  domain: string,
  records: ReadonlyArray<CrtShRecord>,
  nowMs = Date.now(),
): CrtShSummary {
  const baseDomain = trimTrailingDots(domain.trim().toLowerCase());
  const hostnames = new Set<string>();
  const issuers = new Set<string>();
  let certificateCount = 0;
  let earliestMs = Number.POSITIVE_INFINITY;
  let latestMs = Number.NEGATIVE_INFINITY;
  let earliestNotBefore: string | null = null;
  let latestNotAfter: string | null = null;

  for (const rec of records) {
    if (!rec || typeof rec !== 'object') continue;
    const candidates: string[] = [];
    if (typeof rec.common_name === 'string') candidates.push(rec.common_name);
    if (typeof rec.name_value === 'string') candidates.push(...rec.name_value.split(/\r?\n/));
    const matchedNames: string[] = [];
    for (const rawName of candidates) {
      const lowered = rawName.trim().toLowerCase();
      const withoutWildcard = lowered.startsWith('*.') ? lowered.slice(2) : lowered;
      const cleaned = trimTrailingDots(withoutWildcard);
      if (isValidMatchingHostname(cleaned, baseDomain)) {
        matchedNames.push(cleaned);
      }
    }
    if (matchedNames.length === 0) continue;

    const nbIso = normalizeDateIso(rec.not_before);
    const naIso = normalizeDateIso(rec.not_after);
    const nbMs = nbIso ? Date.parse(nbIso) : Number.NaN;
    const naMs = naIso ? Date.parse(naIso) : Number.NaN;
    // Active certificates require a valid, non-expired not_after bound and valid not_before when supplied.
    if (!naIso || !Number.isFinite(naMs) || naMs < nowMs) continue;
    if (rec.not_before !== undefined && rec.not_before !== null && rec.not_before !== '') {
      if (!nbIso || !Number.isFinite(nbMs) || nbMs > nowMs) continue;
    }

    certificateCount += 1;
    for (const name of matchedNames) hostnames.add(name);
    if (typeof rec.issuer_name === 'string' && rec.issuer_name.trim()) {
      issuers.add(rec.issuer_name.trim());
    }
    if (nbIso && Number.isFinite(nbMs) && nbMs < earliestMs) {
      earliestMs = nbMs;
      earliestNotBefore = nbIso;
    }
    if (naIso && Number.isFinite(naMs) && naMs > latestMs) {
      latestMs = naMs;
      latestNotAfter = naIso;
    }
  }

  const sortedHostnames = [...hostnames].sort();
  return {
    domain: baseDomain,
    certificateCount,
    uniqueHostnameCount: sortedHostnames.length,
    subdomains: sortedHostnames.slice(0, MAX_SUBDOMAINS),
    issuers: [...issuers].sort().slice(0, MAX_ISSUERS),
    earliestNotBefore,
    latestNotAfter,
  };
}

function extractVcardFn(entity: RdapEntity | null | undefined): string | null {
  if (!entity || typeof entity !== 'object' || !Array.isArray(entity.vcardArray)) return null;
  const props = entity.vcardArray[1];
  if (!Array.isArray(props)) return null;
  for (const prop of props) {
    if (!Array.isArray(prop) || prop[0] !== 'fn') continue;
    const val = prop[3];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return null;
}

function findEntityNameByRole(
  entities: ReadonlyArray<RdapEntity | null> | undefined,
  preferredRoles: ReadonlyArray<string>,
): string | null {
  if (!Array.isArray(entities)) return null;
  for (const role of preferredRoles) {
    const want = role.toLowerCase();
    for (const entity of entities) {
      if (!entity || typeof entity !== 'object') continue;
      if (
        Array.isArray(entity.roles) &&
        entity.roles.some((r: unknown) => typeof r === 'string' && r.toLowerCase() === want)
      ) {
        const fn = extractVcardFn(entity);
        if (fn) return fn;
      }
    }
  }
  for (const entity of entities) {
    if (!entity || typeof entity !== 'object') continue;
    if (Array.isArray(entity.roles) && entity.roles.length > 0) continue;
    const fn = extractVcardFn(entity);
    if (fn) return fn;
  }
  return null;
}

export function summarizeRdapRecord(record: RdapRecord): RdapSummary {
  const events = Array.isArray(record.events) ? record.events : [];
  const getEventDate = (action: string): string | null => {
    const match = events.find(
      (e) =>
        e &&
        typeof e === 'object' &&
        typeof e.eventAction === 'string' &&
        e.eventAction.toLowerCase() === action.toLowerCase(),
    );
    return match ? normalizeDateIso(match.eventDate) : null;
  };

  let range: string | null = null;
  if (
    typeof record.startAddress === 'string' &&
    record.startAddress.trim().length > 0 &&
    typeof record.endAddress === 'string' &&
    record.endAddress.trim().length > 0
  ) {
    range = `${record.startAddress.trim()} - ${record.endAddress.trim()}`;
  } else if (
    typeof record.startAutnum === 'number' &&
    Number.isFinite(record.startAutnum) &&
    typeof record.endAutnum === 'number' &&
    Number.isFinite(record.endAutnum)
  ) {
    range = `AS${record.startAutnum} - AS${record.endAutnum}`;
  }

  const rawSelf = Array.isArray(record.links)
    ? (record.links.find(
        (l) => l && typeof l === 'object' && l.rel === 'self' && typeof l.href === 'string',
      )?.href ?? null)
    : null;

  return {
    objectClassName:
      typeof record.objectClassName === 'string' && record.objectClassName.trim()
        ? record.objectClassName.trim()
        : null,
    handle: typeof record.handle === 'string' && record.handle.trim() ? record.handle.trim() : null,
    name:
      (typeof record.ldhName === 'string' && record.ldhName.trim()) ||
      (typeof record.name === 'string' && record.name.trim()) ||
      null,
    country:
      typeof record.country === 'string' && record.country.trim()
        ? record.country.trim().toUpperCase()
        : null,
    range,
    registrarOrOrg: findEntityNameByRole(record.entities, [
      'registrar',
      'registrant',
      'administrative',
    ]),
    status: Array.isArray(record.status)
      ? record.status
          .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
          .map((s) => s.trim())
          .slice(0, 10)
      : [],
    nameservers: Array.isArray(record.nameservers)
      ? record.nameservers
          .filter((n): n is { ldhName?: string } => Boolean(n && typeof n === 'object'))
          .map((n) => n.ldhName)
          .filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
          .map((n) => n.trim())
          .slice(0, 10)
      : [],
    registeredAt: getEventDate('registration'),
    lastChangedAt: getEventDate('last changed'),
    expiresAt: getEventDate('expiration'),
    selfUrl: safeHttpsSelfUrl(rawSelf),
  };
}

export interface InfraPivotAdapterOptions {
  http?: NetOpsHttpClient;
  nowFn?: () => number;
}

interface PivotOutcome {
  evidence: EvidenceSource[];
  degraded: boolean;
  error: string | null;
  isCooldown?: boolean;
}

function selectPrimaryError(entries: ReadonlyArray<{ failed: boolean; reason: unknown }>): {
  error: string | null;
  isCooldown: boolean;
} {
  let error: string | null = null;
  let isCooldown = false;
  for (const entry of entries) {
    if (!entry.failed) continue;
    const msg = entry.reason instanceof Error ? entry.reason.message : String(entry.reason);
    const cooldown =
      entry.reason instanceof Error && entry.reason.name === 'RateLimitCooldownError';
    if (!error || (isCooldown && !cooldown)) {
      error = msg;
      isCooldown = cooldown;
    }
  }
  return { error, isCooldown };
}

export class InfraPivotEvidenceAdapter implements EvidenceAdapter {
  readonly name = 'NetOps Infrastructure Pivot';
  readonly sourceType = 'network' as const;
  readonly claimDomains = [
    'domain',
    'ip',
    'asn',
    'infrastructure',
    'hosting',
    'certificate',
    'rdap',
  ];

  private readonly logger = new Logger(InfraPivotEvidenceAdapter.name);
  private readonly http: NetOpsHttpClient;
  private readonly nowFn: () => number;
  private health: NetOpsAdapterHealth = { degraded: false, lastError: null, lastSuccessAt: null };

  constructor(options: InfraPivotAdapterOptions = {}) {
    this.http = options.http ?? new NetOpsHttpClient({ nowFn: options.nowFn });
    this.nowFn = options.nowFn ?? Date.now;
  }

  getHealth(): NetOpsAdapterHealth {
    return { ...this.health };
  }

  canVerify(claim: string, entities: string[]): boolean {
    const targets = extractNetOpsTargets(claim, entities);
    return targets.domains.length > 0 || targets.ips.length > 0 || targets.asns.length > 0;
  }

  async fetchEvidence(params: {
    claim: string;
    entities: string[];
    timeRange?: { start: string; end: string };
    signal?: AbortSignal;
  }): Promise<EvidenceSource[]> {
    const targets = extractNetOpsTargets(params.claim, params.entities);
    const retrievedAt = new Date(this.nowFn()).toISOString();
    const out: EvidenceSource[] = [];
    let attempted = 0;
    let anyDegraded = false;
    let lastError: string | null = null;
    let lastErrorIsCooldown = false;

    const tasks: Array<{ label: string; fn: () => Promise<PivotOutcome> }> = [
      ...targets.domains.slice(0, 2).map((domain) => ({
        label: `domain:${domain}`,
        fn: () => this.pivotDomain(domain, retrievedAt, params.signal),
      })),
      ...targets.ips.slice(0, 2).map((ip) => ({
        label: `ip:${ip}`,
        fn: () => this.pivotIp(ip, retrievedAt, params.signal),
      })),
      ...targets.asns.slice(0, 2).map((asn) => ({
        label: `asn:${asn}`,
        fn: () => this.pivotAsn(asn, retrievedAt, params.signal),
      })),
    ];

    const runTask = async (task: {
      label: string;
      fn: () => Promise<PivotOutcome>;
    }): Promise<{
      attempted: boolean;
      evidence: EvidenceSource[];
      degraded: boolean;
      error: string | null;
      isCooldown: boolean;
    }> => {
      if (params.signal?.aborted) {
        return { attempted: false, evidence: [], degraded: false, error: null, isCooldown: false };
      }
      try {
        const res = await task.fn();
        return {
          attempted: true,
          evidence: res.evidence,
          degraded: res.degraded,
          error: res.degraded ? (res.error ?? null) : null,
          isCooldown: Boolean(res.isCooldown),
        };
      } catch (err) {
        if (!isAbortError(err)) {
          const msg = err instanceof Error ? err.message : String(err);
          const cooldown = err instanceof Error && err.name === 'RateLimitCooldownError';
          this.logger.warn(`InfraPivot failed for ${task.label}: ${msg}`);
          return {
            attempted: true,
            evidence: [],
            degraded: true,
            error: msg,
            isCooldown: cooldown,
          };
        }
        return { attempted: true, evidence: [], degraded: false, error: null, isCooldown: false };
      }
    };

    const settled = await Promise.all(tasks.map((task) => runTask(task)));
    for (const res of settled) {
      if (!res.attempted) continue;
      attempted += 1;
      if (res.degraded) {
        anyDegraded = true;
        if (res.error && (!lastError || (lastErrorIsCooldown && !res.isCooldown))) {
          lastError = res.error;
          lastErrorIsCooldown = res.isCooldown;
        }
      }
      if (res.evidence.length > 0) {
        out.push(...res.evidence);
      }
    }

    if (params.signal?.aborted) {
      anyDegraded = true;
      lastError = lastError ?? 'InfraPivot lookup timed out or aborted';
    }
    if (attempted > 0 || params.signal?.aborted) {
      this.health = {
        degraded: anyDegraded,
        lastError: anyDegraded ? (lastError ?? 'InfraPivot lookup degraded') : null,
        lastSuccessAt: !anyDegraded || out.length > 0 ? retrievedAt : this.health.lastSuccessAt,
      };
    }

    return out;
  }

  private async pivotDomain(
    domain: string,
    retrievedAt: string,
    signal?: AbortSignal,
  ): Promise<PivotOutcome> {
    const registrableDomain = extractRegistrableDomain(domain);
    const crtUrl = new URL(CRTSH_URL);
    crtUrl.searchParams.set('q', domain);
    crtUrl.searchParams.set('exclude', 'expired');
    crtUrl.searchParams.set('deduplicate', 'Y');
    crtUrl.searchParams.set('output', 'json');

    const rdapUrl = `${RDAP_BASE}/domain/${encodeURIComponent(registrableDomain)}`;

    const [crtRes, rdapRes] = await Promise.allSettled([
      this.http.getJson<CrtShRecord[]>({
        platform: 'crtsh',
        url: crtUrl.toString(),
        cacheKey: `crtsh:domain:${domain}`,
        cacheTtlMs: PIVOT_CACHE_TTL_MS,
        maxBytes: CRTSH_MAX_BYTES,
        timeoutMs: 12_000,
        signal,
        validate: (p) => {
          if (!Array.isArray(p)) {
            throw new NetOpsHttpError('crt.sh returned non-array JSON payload', 200, 'crtsh');
          }
        },
      }),
      this.http.getJson<RdapRecord>({
        platform: 'rdap',
        url: rdapUrl,
        cacheKey: `rdap:domain:${registrableDomain}`,
        cacheTtlMs: PIVOT_CACHE_TTL_MS,
        headers: { Accept: 'application/rdap+json, application/json' },
        maxRedirects: 3,
        signal,
        validate: (p) => validateRdapDomainRecord(p, registrableDomain),
      }),
    ]);

    const crtSummary =
      crtRes.status === 'fulfilled' && Array.isArray(crtRes.value)
        ? summarizeCrtShRecords(domain, crtRes.value, Date.parse(retrievedAt))
        : null;
    const rdapSummary =
      rdapRes.status === 'fulfilled' && rdapRes.value && typeof rdapRes.value === 'object'
        ? summarizeRdapRecord(rdapRes.value)
        : null;

    const crtFailed = crtRes.status === 'rejected';
    const rdapNotFound = rdapRes.status === 'rejected' && isRdapNotFound(rdapRes.reason);
    const rdapFailed = rdapRes.status === 'rejected' && !rdapNotFound;
    const degradedMode = crtFailed || rdapFailed;
    const { error, isCooldown } = selectPrimaryError([
      { failed: crtFailed, reason: crtRes.status === 'rejected' ? crtRes.reason : null },
      { failed: rdapFailed, reason: rdapRes.status === 'rejected' ? rdapRes.reason : null },
    ]);

    if (crtFailed && !isAbortError(crtRes.reason)) {
      this.logger.warn(
        `crt.sh pivot failed for ${domain}: ${crtRes.reason instanceof Error ? crtRes.reason.message : String(crtRes.reason)}`,
      );
    }
    if (rdapFailed && !isAbortError(rdapRes.reason)) {
      this.logger.warn(
        `RDAP domain pivot failed for ${registrableDomain}: ${rdapRes.reason instanceof Error ? rdapRes.reason.message : String(rdapRes.reason)}`,
      );
    }

    if (!crtSummary && !rdapSummary) {
      return { evidence: [], degraded: degradedMode, error, isCooldown };
    }

    const evidence: EvidenceSource[] = [];
    if (rdapSummary) {
      const rdapRefUrl = rdapSummary.selfUrl ?? rdapUrl;
      const rdapProvenance: TelemetryProvenance = {
        sourceTier: 'tier-1',
        observationType: 'registry',
        observedAt: resolveObservedAt(rdapSummary.lastChangedAt, retrievedAt),
        ingestedAt: retrievedAt,
        rawRef: rdapRefUrl,
        degradedMode: false,
        privacyScope: 'shareable',
      };
      evidence.push({
        source: `Infra Pivot (RDAP Domain): ${registrableDomain}`,
        sourceType: 'network',
        credibilityScore: 0.88,
        url: rdapRefUrl,
        data: {
          domain,
          registrableDomain,
          provider: 'rdap',
          rdap: rdapSummary,
          rdapNotFound: false,
          provenance: rdapProvenance,
        },
        excerpt:
          `RDAP ${registrableDomain}: registrar/org=${rdapSummary.registrarOrOrg ?? 'unknown'}` +
          (rdapSummary.registeredAt
            ? `, registered=${rdapSummary.registeredAt.slice(0, 10)}`
            : '') +
          (rdapSummary.expiresAt ? `, expires=${rdapSummary.expiresAt.slice(0, 10)}` : ''),
        relevance: 0.85,
        freshness: 0.9,
        stance: 'neutral',
        retrievedAt,
      });
    }
    if (crtSummary) {
      const crtRefUrl = `https://crt.sh/?q=${encodeURIComponent(domain)}`;
      const crtProvenance: TelemetryProvenance = {
        sourceTier: 'tier-1',
        observationType: 'registry',
        observedAt: retrievedAt,
        ingestedAt: retrievedAt,
        rawRef: crtRefUrl,
        degradedMode: false,
        privacyScope: 'shareable',
      };
      evidence.push({
        source: `Infra Pivot (crt.sh): ${domain}`,
        sourceType: 'network',
        credibilityScore: 0.88,
        url: crtRefUrl,
        data: {
          domain,
          registrableDomain,
          provider: 'crtsh',
          crtsh: crtSummary,
          rdapNotFound,
          provenance: crtProvenance,
        },
        excerpt: `crt.sh CT logs: ${crtSummary.certificateCount} active certs, ${crtSummary.uniqueHostnameCount} unique hostnames`,
        relevance: 0.85,
        freshness: 0.9,
        stance: 'neutral',
        retrievedAt,
      });
    }

    return {
      evidence,
      degraded: degradedMode,
      error,
      isCooldown,
    };
  }

  private async pivotIp(
    ip: string,
    retrievedAt: string,
    signal?: AbortSignal,
  ): Promise<PivotOutcome> {
    const ripeUrl = `${RIPESTAT_BASE}/network-info/data.json?resource=${encodeURIComponent(ip)}&sourceapp=${SOURCE_APP}`;
    // Preserve literal colons in IPv6 RDAP paths per RFC 9082 §3.1.1 (rdap.org rejects %3A with HTTP 400).
    const rdapUrl = `${RDAP_BASE}/ip/${encodeURIComponent(ip).replace(/%3A/gi, ':')}`;

    const [ripeRes, rdapRes] = await Promise.allSettled([
      this.http.getJson<RipeStatEnvelope<RipeStatNetworkInfoData>>({
        platform: 'ripestat',
        url: ripeUrl,
        cacheKey: `ripestat:network-info:${ip}`,
        cacheTtlMs: PIVOT_CACHE_TTL_MS,
        signal,
        validate: (p) => {
          assertRipeStatOk(p, `network-info:${ip}`);
          assertRipeStatIpResourceMatch(p.data, ip, `network-info:${ip}`);
        },
      }),
      this.http.getJson<RdapRecord>({
        platform: 'rdap',
        url: rdapUrl,
        cacheKey: `rdap:ip:${ip}`,
        cacheTtlMs: PIVOT_CACHE_TTL_MS,
        headers: { Accept: 'application/rdap+json, application/json' },
        maxRedirects: 3,
        signal,
        validate: (p) => validateRdapIpRecord(p, ip),
      }),
    ]);

    const rawRipeData =
      ripeRes.status === 'fulfilled' && isRipeStatOk(ripeRes.value)
        ? ripeRes.value.data
        : undefined;
    const ripePrefix =
      typeof rawRipeData?.prefix === 'string' && rawRipeData.prefix.trim().length > 0
        ? rawRipeData.prefix.trim()
        : null;
    const ripeAsns: string[] = [];
    if (Array.isArray(rawRipeData?.asns)) {
      const seenAsns = new Set<string>();
      for (const a of rawRipeData.asns) {
        const normalized = normalizeAsn(a);
        if (!normalized || seenAsns.has(normalized)) continue;
        seenAsns.add(normalized);
        ripeAsns.push(normalized);
        if (ripeAsns.length >= 10) break;
      }
    }
    const ripeData =
      ripePrefix || ripeAsns.length > 0
        ? { ...rawRipeData, prefix: ripePrefix ?? undefined, asns: ripeAsns }
        : undefined;
    const rdapSummary =
      rdapRes.status === 'fulfilled' && rdapRes.value && typeof rdapRes.value === 'object'
        ? summarizeRdapRecord(rdapRes.value)
        : null;

    const ripeFailed = ripeRes.status === 'rejected';
    const rdapNotFound = rdapRes.status === 'rejected' && isRdapNotFound(rdapRes.reason);
    const rdapFailed = rdapRes.status === 'rejected' && !rdapNotFound;
    const degradedMode = ripeFailed || rdapFailed;
    const { error, isCooldown } = selectPrimaryError([
      { failed: ripeFailed, reason: ripeRes.status === 'rejected' ? ripeRes.reason : null },
      { failed: rdapFailed, reason: rdapRes.status === 'rejected' ? rdapRes.reason : null },
    ]);

    if (ripeFailed && !isAbortError(ripeRes.reason)) {
      this.logger.warn(
        `RIPEstat IP pivot failed for ${ip}: ${ripeRes.reason instanceof Error ? ripeRes.reason.message : String(ripeRes.reason)}`,
      );
    }
    if (rdapFailed && !isAbortError(rdapRes.reason)) {
      this.logger.warn(
        `RDAP IP pivot failed for ${ip}: ${rdapRes.reason instanceof Error ? rdapRes.reason.message : String(rdapRes.reason)}`,
      );
    }

    if (!ripeData && !rdapSummary) {
      return { evidence: [], degraded: degradedMode, error, isCooldown };
    }

    const evidence: EvidenceSource[] = [];
    if (ripeData) {
      const ripeRefUrl = `https://stat.ripe.net/${encodeURIComponent(ip)}`;
      const ripeProvenance: TelemetryProvenance = {
        sourceTier: 'tier-1',
        observationType: 'registry',
        observedAt: retrievedAt,
        ingestedAt: retrievedAt,
        rawRef: ripeRefUrl,
        degradedMode: false,
        privacyScope: 'shareable',
      };
      evidence.push({
        source: `Infra Pivot (RIPEstat IP): ${ip}`,
        sourceType: 'network',
        credibilityScore: 0.9,
        url: ripeRefUrl,
        data: {
          ip,
          provider: 'ripestat',
          ripestat: ripeData,
          rdapNotFound,
          provenance: ripeProvenance,
        },
        excerpt: `RIPEstat: prefix ${ripePrefix ?? 'unknown'}, ASNs ${ripeAsns.length > 0 ? ripeAsns.map((a) => `AS${a}`).join(', ') : 'none'}`,
        relevance: 0.87,
        freshness: 0.92,
        stance: 'neutral',
        retrievedAt,
      });
    }
    if (rdapSummary) {
      const rdapRefUrl = rdapSummary.selfUrl ?? rdapUrl;
      const rdapProvenance: TelemetryProvenance = {
        sourceTier: 'tier-1',
        observationType: 'registry',
        observedAt: resolveObservedAt(rdapSummary.lastChangedAt, retrievedAt),
        ingestedAt: retrievedAt,
        rawRef: rdapRefUrl,
        degradedMode: false,
        privacyScope: 'shareable',
      };
      evidence.push({
        source: `Infra Pivot (RDAP IP): ${ip}`,
        sourceType: 'network',
        credibilityScore: 0.9,
        url: rdapRefUrl,
        data: {
          ip,
          provider: 'rdap',
          rdap: rdapSummary,
          rdapNotFound: false,
          provenance: rdapProvenance,
        },
        excerpt:
          `RDAP: ${rdapSummary.name ?? rdapSummary.handle ?? ip}` +
          (rdapSummary.country ? ` (${rdapSummary.country})` : '') +
          (rdapSummary.range ? ` [${rdapSummary.range}]` : ''),
        relevance: 0.87,
        freshness: 0.92,
        stance: 'neutral',
        retrievedAt,
      });
    }

    return {
      evidence,
      degraded: degradedMode,
      error,
      isCooldown,
    };
  }

  private async pivotAsn(
    asn: string,
    retrievedAt: string,
    signal?: AbortSignal,
  ): Promise<PivotOutcome> {
    const ripeUrl = `${RIPESTAT_BASE}/as-overview/data.json?resource=AS${encodeURIComponent(asn)}&sourceapp=${SOURCE_APP}`;
    const rdapUrl = `${RDAP_BASE}/autnum/${encodeURIComponent(asn)}`;

    const [ripeRes, rdapRes] = await Promise.allSettled([
      this.http.getJson<RipeStatEnvelope<RipeStatAsOverviewData>>({
        platform: 'ripestat',
        url: ripeUrl,
        cacheKey: `ripestat:as-overview:${asn}`,
        cacheTtlMs: PIVOT_CACHE_TTL_MS,
        signal,
        validate: (p) => {
          assertRipeStatOk(p, `as-overview:AS${asn}`);
          assertRipeStatAsnResourceMatch(p.data?.resource, asn, `as-overview:AS${asn}`);
        },
      }),
      this.http.getJson<RdapRecord>({
        platform: 'rdap',
        url: rdapUrl,
        cacheKey: `rdap:autnum:${asn}`,
        cacheTtlMs: PIVOT_CACHE_TTL_MS,
        headers: { Accept: 'application/rdap+json, application/json' },
        maxRedirects: 3,
        signal,
        validate: (p) => validateRdapAutnumRecord(p, asn),
      }),
    ]);

    const rawRipeData =
      ripeRes.status === 'fulfilled' && isRipeStatOk(ripeRes.value)
        ? ripeRes.value.data
        : undefined;
    const ripeHolder =
      typeof rawRipeData?.holder === 'string' && rawRipeData.holder.trim().length > 0
        ? rawRipeData.holder.trim()
        : null;
    const ripeAnnounced =
      typeof rawRipeData?.announced === 'boolean' ? rawRipeData.announced : undefined;
    const ripeData =
      ripeHolder !== null || ripeAnnounced !== undefined
        ? { ...rawRipeData, holder: ripeHolder ?? '', announced: ripeAnnounced }
        : undefined;
    const rdapSummary =
      rdapRes.status === 'fulfilled' && rdapRes.value && typeof rdapRes.value === 'object'
        ? summarizeRdapRecord(rdapRes.value)
        : null;

    const ripeFailed = ripeRes.status === 'rejected';
    const rdapNotFound = rdapRes.status === 'rejected' && isRdapNotFound(rdapRes.reason);
    const rdapFailed = rdapRes.status === 'rejected' && !rdapNotFound;
    const degradedMode = ripeFailed || rdapFailed;
    const { error, isCooldown } = selectPrimaryError([
      { failed: ripeFailed, reason: ripeRes.status === 'rejected' ? ripeRes.reason : null },
      { failed: rdapFailed, reason: rdapRes.status === 'rejected' ? rdapRes.reason : null },
    ]);

    if (ripeFailed && !isAbortError(ripeRes.reason)) {
      this.logger.warn(
        `RIPEstat ASN pivot failed for AS${asn}: ${ripeRes.reason instanceof Error ? ripeRes.reason.message : String(ripeRes.reason)}`,
      );
    }
    if (rdapFailed && !isAbortError(rdapRes.reason)) {
      this.logger.warn(
        `RDAP ASN pivot failed for AS${asn}: ${rdapRes.reason instanceof Error ? rdapRes.reason.message : String(rdapRes.reason)}`,
      );
    }

    if (!ripeData && !rdapSummary) {
      return { evidence: [], degraded: degradedMode, error, isCooldown };
    }

    const evidence: EvidenceSource[] = [];
    if (ripeData) {
      const ripeRefUrl = `https://stat.ripe.net/AS${asn}`;
      const ripeProvenance: TelemetryProvenance = {
        sourceTier: 'tier-1',
        observationType: 'registry',
        observedAt: retrievedAt,
        ingestedAt: retrievedAt,
        rawRef: ripeRefUrl,
        degradedMode: false,
        privacyScope: 'shareable',
      };
      evidence.push({
        source: `Infra Pivot (RIPEstat ASN): AS${asn}`,
        sourceType: 'network',
        credibilityScore: 0.9,
        url: ripeRefUrl,
        data: {
          asn: `AS${asn}`,
          provider: 'ripestat',
          ripestat: ripeData,
          rdapNotFound,
          provenance: ripeProvenance,
        },
        excerpt: `RIPEstat: AS${asn} ${ripeHolder ?? 'unassigned/unknown holder'} (announced=${ripeAnnounced ?? 'unknown'})`,
        relevance: 0.88,
        freshness: 0.92,
        stance: 'neutral',
        retrievedAt,
      });
    }
    if (rdapSummary) {
      const rdapRefUrl = rdapSummary.selfUrl ?? rdapUrl;
      const rdapProvenance: TelemetryProvenance = {
        sourceTier: 'tier-1',
        observationType: 'registry',
        observedAt: resolveObservedAt(rdapSummary.lastChangedAt, retrievedAt),
        ingestedAt: retrievedAt,
        rawRef: rdapRefUrl,
        degradedMode: false,
        privacyScope: 'shareable',
      };
      evidence.push({
        source: `Infra Pivot (RDAP ASN): AS${asn}`,
        sourceType: 'network',
        credibilityScore: 0.9,
        url: rdapRefUrl,
        data: {
          asn: `AS${asn}`,
          provider: 'rdap',
          rdap: rdapSummary,
          rdapNotFound: false,
          provenance: rdapProvenance,
        },
        excerpt:
          `RDAP: ${rdapSummary.name ?? rdapSummary.handle ?? `AS${asn}`}` +
          (rdapSummary.registrarOrOrg ? ` — ${rdapSummary.registrarOrOrg}` : ''),
        relevance: 0.88,
        freshness: 0.92,
        stance: 'neutral',
        retrievedAt,
      });
    }

    return {
      evidence,
      degraded: degradedMode,
      error,
      isCooldown,
    };
  }
}
