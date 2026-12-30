import { Logger } from '@nestjs/common';
import type { ExternalSignal, SignalAdapter } from '@veritas/analysis';
import type { TelemetryProvenance } from '@veritas/shared/types';
import { createHash } from 'crypto';
import { resolveCountryCentroid, WELL_KNOWN_ASN_COUNTRIES } from './country-centroids';
import type { NetOpsAdapterHealth } from './ioda.adapter';
import { isAbortError, NetOpsHttpClient, NetOpsHttpError, redactSecretToken } from './netops-http';
import { normalizeAsn, parseStrictIsoDate } from './netops-validation';

const CF_OUTAGES_URL = 'https://api.cloudflare.com/client/v4/radar/annotations/outages';
const CF_ANOMALIES_URL = 'https://api.cloudflare.com/client/v4/radar/traffic_anomalies';
const CF_RAW_REF = 'https://radar.cloudflare.com/outage-center';
const CF_CACHE_TTL_MS = 5 * 60 * 1000;
const CF_PAGE_LIMIT = 50;
const CF_MAX_PAGES = 3;
const MAX_OUTAGE_COUNTRIES = 10;

function normalizeIdSlug(raw: string): string {
  const canon = raw.normalize('NFKC').trim().toLowerCase();
  const ascii = canon.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (ascii && !/\P{ASCII}/u.test(canon)) return ascii;
  const digest = createHash('sha256').update(canon).digest('hex').slice(0, 12);
  return ascii ? `${ascii}-${digest}` : digest;
}

export interface CloudflareLocationRef {
  code?: string;
  name?: string;
  alpha2?: string;
}

export interface CloudflareAsnDetail {
  asn?: string | number;
  name?: string;
  /** Documented Cloudflare Radar field (singular `location`). */
  location?: CloudflareLocationRef;
  /** Optional fallback if an upstream payload carries plural `locations`. */
  locations?: CloudflareLocationRef;
}

export interface CloudflareOutageAnnotation {
  id?: string;
  description?: string;
  scope?: string;
  startDate?: string;
  endDate?: string | null;
  eventType?: string;
  locations?: string[];
  locationsDetails?: Array<{ code?: string; name?: string }>;
  asns?: number[];
  asnsDetails?: CloudflareAsnDetail[];
  outage?: { outageCause?: string; outageType?: string };
}

export interface CloudflareTrafficAnomaly {
  uuid?: string;
  startDate?: string;
  endDate?: string | null;
  status?: string;
  /** Cloudflare Radar documents `'AS'` and `'LOCATION'` (accept `'ASN'` defensively). */
  type?: string;
  asnDetails?: CloudflareAsnDetail;
  locationDetails?: {
    code?: string;
    name?: string;
  };
}

interface CloudflareEnvelope<T> {
  success?: boolean;
  result?: T;
}

function redactToken(text: string, token: string): string {
  return redactSecretToken(text, token);
}

function sanitizeCloudflareError(err: unknown, token: string): Error {
  const rawMsg =
    err instanceof Error
      ? err.message
      : err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string'
        ? (err as { message: string }).message
        : String(err);
  const safeMsg = redactToken(rawMsg, token);
  if (isAbortError(err)) {
    return new DOMException(safeMsg, 'AbortError');
  }
  if (err instanceof Error && err.name === 'TimeoutError') {
    return new DOMException(safeMsg, 'TimeoutError');
  }
  const clean = new Error(safeMsg);
  if (err instanceof Error && err.name) {
    clean.name = err.name;
  }
  return clean;
}

function resolveObservedBoundsMs(
  ingestedAt: string,
  options?: { minObservedMs?: number; maxObservedMs?: number },
): { minObservedMs?: number; maxObservedMs?: number; futureBoundMs?: number } {
  const ingestedMs = Date.parse(ingestedAt);
  // Allow up to 5 minutes of clock skew past ingestion time for observed/ended timestamps.
  const futureBoundMs = Number.isFinite(ingestedMs) ? ingestedMs + 5 * 60 * 1000 : undefined;
  const minObservedMs =
    typeof options?.minObservedMs === 'number' && Number.isFinite(options.minObservedMs)
      ? options.minObservedMs
      : undefined;
  let maxObservedMs = futureBoundMs;
  if (typeof options?.maxObservedMs === 'number' && Number.isFinite(options.maxObservedMs)) {
    maxObservedMs =
      futureBoundMs !== undefined
        ? Math.min(options.maxObservedMs, futureBoundMs)
        : options.maxObservedMs;
  }
  return { minObservedMs, maxObservedMs, futureBoundMs };
}

function resolveEventInterval(
  observedMs: number,
  rawEndDate: string | null | undefined,
  minObservedMs: number | undefined,
  maxObservedMs: number | undefined,
  futureBoundMs: number | undefined,
): { ok: true; ongoing: boolean; endDate: string | null | undefined } | { ok: false } {
  if (maxObservedMs !== undefined && observedMs > maxObservedMs) {
    return { ok: false };
  }
  let ongoing = false;
  let normalizedEndDate: string | null | undefined;
  let endMs: number | undefined;
  if (rawEndDate === null) {
    ongoing = true;
    normalizedEndDate = null;
  } else if (
    rawEndDate === undefined ||
    (typeof rawEndDate === 'string' && rawEndDate.trim() === '')
  ) {
    normalizedEndDate = undefined;
  } else {
    const parsedEndIso = parseStrictIsoDate(rawEndDate);
    if (!parsedEndIso) return { ok: false };
    endMs = Date.parse(parsedEndIso);
    if (
      !Number.isFinite(endMs) ||
      endMs < observedMs ||
      (futureBoundMs !== undefined && endMs > futureBoundMs)
    ) {
      return { ok: false };
    }
    normalizedEndDate = parsedEndIso;
  }
  if (minObservedMs !== undefined && observedMs < minObservedMs) {
    if (ongoing) return { ok: true, ongoing: true, endDate: null };
    if (endMs === undefined || endMs < minObservedMs) return { ok: false };
  }
  return { ok: true, ongoing, endDate: normalizedEndDate };
}

function resolveAsnLocation(detail: CloudflareAsnDetail | undefined): {
  code?: string;
  name?: string;
} {
  const resolveOne = (
    loc: CloudflareAsnDetail['location'],
  ): { code?: string; name?: string; resolved: boolean } => {
    if (!loc || typeof loc !== 'object') return { resolved: false };
    let validCode: string | undefined;
    let fallbackCode: string | undefined;
    for (const raw of [loc.code, loc.alpha2]) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (!fallbackCode) fallbackCode = trimmed;
      if (!validCode && resolveCountryCentroid(trimmed)) {
        validCode = trimmed;
      }
    }
    const trimmedName =
      typeof loc.name === 'string' && loc.name.trim() ? loc.name.trim() : undefined;
    if (validCode) {
      return { code: validCode, name: trimmedName, resolved: true };
    }
    if (trimmedName && resolveCountryCentroid(trimmedName)) {
      return { code: undefined, name: trimmedName, resolved: true };
    }
    return { code: fallbackCode, name: trimmedName, resolved: false };
  };

  const primary = resolveOne(detail?.location);
  if (primary.resolved) return { code: primary.code, name: primary.name };
  const fallback = resolveOne(detail?.locations);
  if (fallback.resolved) return { code: fallback.code, name: fallback.name };
  return {
    code: primary.code ?? fallback.code,
    name: primary.name ?? fallback.name,
  };
}

export function mapCloudflareOutages(
  annotations: ReadonlyArray<CloudflareOutageAnnotation>,
  ingestedAt = new Date().toISOString(),
  options?: { minObservedMs?: number; maxObservedMs?: number },
): ExternalSignal[] {
  const out: ExternalSignal[] = [];
  const { minObservedMs, maxObservedMs, futureBoundMs } = resolveObservedBoundsMs(
    ingestedAt,
    options,
  );

  for (const item of annotations) {
    if (!item || typeof item !== 'object') continue;
    const observedAt = parseStrictIsoDate(item.startDate);
    if (!observedAt) continue;
    const observedMs = Date.parse(observedAt);
    const interval = resolveEventInterval(
      observedMs,
      item.endDate,
      minObservedMs,
      maxObservedMs,
      futureBoundMs,
    );
    if (!interval.ok) continue;

    const outageObj = item.outage && typeof item.outage === 'object' ? item.outage : undefined;
    if (
      outageObj?.outageType !== undefined &&
      outageObj.outageType !== null &&
      typeof outageObj.outageType !== 'string'
    ) {
      continue;
    }
    if (
      item.eventType !== undefined &&
      item.eventType !== null &&
      typeof item.eventType !== 'string'
    ) {
      continue;
    }

    type ParsedAsnEntry = {
      asn: string;
      name?: string;
      centroid: { code: string; name: string; lat: number; lng: number } | null;
      hasExplicitLocation: boolean;
    };
    const explicitByKey = new Map<string, ParsedAsnEntry>();
    const fallbackNameByAsn = new Map<string, string>();
    const asnsWithExplicitLoc = new Set<string>();
    const asnsInDetails = new Set<string>();
    const unlocatedSlotAsns = new Set<string>();
    const orderedSlots: Array<
      { kind: 'explicit'; key: string } | { kind: 'unlocated'; asn: string }
    > = [];
    if (Array.isArray(item.asnsDetails)) {
      for (const detail of item.asnsDetails) {
        if (!detail || typeof detail !== 'object') continue;
        const normalized = normalizeAsn(detail.asn);
        if (!normalized) continue;
        asnsInDetails.add(normalized);
        const name =
          typeof detail.name === 'string' && detail.name.trim() ? detail.name.trim() : undefined;
        if (name && !fallbackNameByAsn.has(normalized)) {
          fallbackNameByAsn.set(normalized, name);
        }
        const loc = resolveAsnLocation(detail);
        const explicitCentroid =
          resolveCountryCentroid(loc.code) ?? resolveCountryCentroid(loc.name);
        if (explicitCentroid) {
          asnsWithExplicitLoc.add(normalized);
          const key = `${normalized}:${explicitCentroid.code}`;
          const existing = explicitByKey.get(key);
          if (existing) {
            if (!existing.name && name) existing.name = name;
          } else {
            explicitByKey.set(key, {
              asn: normalized,
              name,
              centroid: explicitCentroid,
              hasExplicitLocation: true,
            });
            orderedSlots.push({ kind: 'explicit', key });
          }
        } else if (!unlocatedSlotAsns.has(normalized)) {
          unlocatedSlotAsns.add(normalized);
          orderedSlots.push({ kind: 'unlocated', asn: normalized });
        }
      }
    }
    const parsedAsns: ParsedAsnEntry[] = [];
    for (const slot of orderedSlots) {
      if (slot.kind === 'explicit') {
        const entry = explicitByKey.get(slot.key);
        if (entry) {
          parsedAsns.push({
            ...entry,
            name: entry.name ?? fallbackNameByAsn.get(entry.asn),
          });
        }
      } else if (!asnsWithExplicitLoc.has(slot.asn)) {
        const inferredCentroid = resolveCountryCentroid(WELL_KNOWN_ASN_COUNTRIES[slot.asn]);
        parsedAsns.push({
          asn: slot.asn,
          name: fallbackNameByAsn.get(slot.asn),
          centroid: inferredCentroid,
          hasExplicitLocation: false,
        });
      }
    }
    if (Array.isArray(item.asns)) {
      const seenBareAsns = new Set<string>();
      for (const rawAsn of item.asns) {
        const normalized = normalizeAsn(rawAsn);
        if (!normalized || asnsInDetails.has(normalized) || seenBareAsns.has(normalized)) continue;
        seenBareAsns.add(normalized);
        const locCentroid = resolveCountryCentroid(WELL_KNOWN_ASN_COUNTRIES[normalized]);
        parsedAsns.push({ asn: normalized, centroid: locCentroid, hasExplicitLocation: false });
      }
    }
    parsedAsns.sort((a, b) => Number(a.asn) - Number(b.asn) || a.asn.localeCompare(b.asn));

    const targets = new Map<string, { code: string; name: string; lat: number; lng: number }>();

    if (Array.isArray(item.locationsDetails)) {
      for (const detail of item.locationsDetails) {
        const centroid =
          resolveCountryCentroid(detail?.code) ?? resolveCountryCentroid(detail?.name);
        if (centroid && !targets.has(centroid.code)) {
          targets.set(centroid.code, centroid);
        }
        if (targets.size >= MAX_OUTAGE_COUNTRIES) break;
      }
    }

    if (targets.size < MAX_OUTAGE_COUNTRIES && Array.isArray(item.locations)) {
      for (const code of item.locations) {
        const centroid = resolveCountryCentroid(code);
        if (centroid && !targets.has(centroid.code)) {
          targets.set(centroid.code, centroid);
        }
        if (targets.size >= MAX_OUTAGE_COUNTRIES) break;
      }
    }

    if (targets.size === 0) {
      for (const entry of parsedAsns) {
        if (entry.centroid && !targets.has(entry.centroid.code)) {
          targets.set(entry.centroid.code, entry.centroid);
        }
        if (targets.size >= MAX_OUTAGE_COUNTRIES) break;
      }
    }

    if (targets.size === 0) continue;

    const outageType =
      (typeof outageObj?.outageType === 'string' && outageObj.outageType.trim()) ||
      (typeof item.eventType === 'string' && item.eventType.trim()) ||
      'outage';
    const cause =
      typeof outageObj?.outageCause === 'string' && outageObj.outageCause.trim()
        ? outageObj.outageCause.trim()
        : undefined;
    const rawId =
      typeof item.id === 'string' || typeof item.id === 'number' ? String(item.id).trim() : '';
    const multiCountry = targets.size > 1;

    for (const centroid of targets.values()) {
      const explicitMatch = parsedAsns.find(
        (entry) => entry.hasExplicitLocation && entry.centroid?.code === centroid.code,
      );
      const inferredMatch = parsedAsns.find(
        (entry) => !entry.hasExplicitLocation && entry.centroid?.code === centroid.code,
      );
      const unlocatedFallback = !multiCountry
        ? parsedAsns.find((entry) => !entry.hasExplicitLocation && entry.centroid === null)
        : undefined;
      const inferredFallback = !multiCountry
        ? parsedAsns.find((entry) => !entry.hasExplicitLocation)
        : undefined;
      const selectedAsn = explicitMatch ?? inferredMatch ?? unlocatedFallback ?? inferredFallback;
      const countryAsn = selectedAsn?.asn;
      const countryAsnName = selectedAsn?.name;
      const outageTypeSlug = normalizeIdSlug(outageType) || 'outage';
      const scopeSlug =
        typeof item.scope === 'string' && item.scope.trim() ? normalizeIdSlug(item.scope) : '';
      const id = rawId
        ? `cf-outage-${rawId}-${centroid.code}`
        : outageTypeSlug === 'nationwide'
          ? `cf-outage-${centroid.code}-nationwide-${observedAt}`
          : countryAsn
            ? `cf-outage-${centroid.code}-${outageTypeSlug}-as${countryAsn}-${observedAt}`
            : `cf-outage-${centroid.code}-${outageTypeSlug}-${scopeSlug || 'region'}-${observedAt}`;
      const place = countryAsn
        ? countryAsnName
          ? `${countryAsnName} (AS${countryAsn}, ${centroid.name})`
          : `AS${countryAsn} (${centroid.name})`
        : centroid.name;
      const description =
        (typeof item.description === 'string' && item.description.trim()) ||
        `Cloudflare Radar reported a ${outageType} event affecting ${place}${cause ? ` (cause: ${cause})` : ''}.`;

      const provenance: TelemetryProvenance = {
        sourceTier: 'tier-1',
        observationType: 'sensor',
        observedAt,
        ingestedAt,
        rawRef: CF_RAW_REF,
        degradedMode: false,
        privacyScope: 'shareable',
      };

      out.push({
        id,
        domain: 'social',
        source: 'Cloudflare Radar',
        title: `Cloudflare Radar ${outageType}: ${place}`,
        description,
        timestamp: observedAt,
        magnitude: outageType.toUpperCase() === 'NATIONWIDE' ? 0.92 : 0.78,
        metadata: {
          category: 'network',
          coordinates: { latitude: centroid.lat, longitude: centroid.lng },
          place,
          countryCode: centroid.code,
          ...(countryAsn ? { asn: countryAsn } : {}),
          outageType,
          ...(cause ? { outageCause: cause } : {}),
          ...(interval.ongoing
            ? { ongoing: true, endDate: null }
            : interval.endDate !== undefined
              ? { ongoing: false, endDate: interval.endDate }
              : {}),
          provenance,
        },
      });
    }
  }

  return out;
}

export function mapCloudflareAnomalies(
  anomalies: ReadonlyArray<CloudflareTrafficAnomaly>,
  ingestedAt = new Date().toISOString(),
  options?: { minObservedMs?: number; maxObservedMs?: number },
): ExternalSignal[] {
  const out: ExternalSignal[] = [];
  const { minObservedMs, maxObservedMs, futureBoundMs } = resolveObservedBoundsMs(
    ingestedAt,
    options,
  );

  for (const item of anomalies) {
    if (!item || typeof item !== 'object') continue;
    if (
      item.status !== undefined &&
      item.status !== null &&
      (typeof item.status !== 'string' || item.status.trim().toUpperCase() !== 'VERIFIED')
    ) {
      continue;
    }
    if (item.type !== undefined && item.type !== null && typeof item.type !== 'string') continue;
    const observedAt = parseStrictIsoDate(item.startDate);
    if (!observedAt) continue;
    const observedMs = Date.parse(observedAt);
    const interval = resolveEventInterval(
      observedMs,
      item.endDate,
      minObservedMs,
      maxObservedMs,
      futureBoundMs,
    );
    if (!interval.ok) continue;

    const asn = normalizeAsn(item.asnDetails?.asn);
    const asnLoc = resolveAsnLocation(item.asnDetails);
    const targetCentroid =
      resolveCountryCentroid(item.locationDetails?.code) ??
      resolveCountryCentroid(item.locationDetails?.name);
    const asnExplicitCentroid =
      resolveCountryCentroid(asnLoc.code) ?? resolveCountryCentroid(asnLoc.name);
    const centroid =
      targetCentroid ??
      asnExplicitCentroid ??
      (asn ? resolveCountryCentroid(WELL_KNOWN_ASN_COUNTRIES[asn]) : null);
    if (!centroid) continue;

    const anomalyType =
      typeof item.type === 'string' && item.type.trim() ? item.type.trim() : 'traffic_anomaly';
    const isAsAnomaly = /^(?:AS|ASN)$/i.test(anomalyType);
    const asnName =
      typeof item.asnDetails?.name === 'string' && item.asnDetails.name.trim()
        ? item.asnDetails.name.trim()
        : undefined;
    const isExplicitlyForeignAsn = Boolean(
      !isAsAnomaly &&
        targetCentroid &&
        asnExplicitCentroid &&
        asnExplicitCentroid.code !== targetCentroid.code,
    );
    const effectiveAsn = isExplicitlyForeignAsn ? undefined : asn;
    const effectiveAsnName = isExplicitlyForeignAsn ? undefined : asnName;

    const rawUuid =
      typeof item.uuid === 'string' || typeof item.uuid === 'number'
        ? String(item.uuid).trim()
        : '';
    const rawLocName =
      typeof item.locationDetails?.name === 'string' && item.locationDetails.name.trim()
        ? item.locationDetails.name.trim()
        : undefined;
    const locNameCentroid = rawLocName ? resolveCountryCentroid(rawLocName) : null;
    const locName =
      rawLocName && (!locNameCentroid || locNameCentroid.code === centroid.code)
        ? rawLocName
        : undefined;
    const locSlug =
      locName && locName.toLowerCase() !== centroid.name.toLowerCase()
        ? normalizeIdSlug(locName)
        : '';
    const anomalyTypeSlug = normalizeIdSlug(anomalyType) || 'anomaly';
    const locIdPart = locSlug ? `${centroid.code}-${locSlug}` : centroid.code;
    const asnIdPart = effectiveAsn ?? (asn ? `rawas${asn}` : 'loc');
    const id = `cf-anomaly-${rawUuid || `${anomalyTypeSlug}-${locIdPart}-${asnIdPart}-${observedAt}`}`;
    const statusStr =
      typeof item.status === 'string' && item.status.trim() ? item.status.trim() : undefined;
    const place =
      effectiveAsn && effectiveAsnName
        ? `${effectiveAsnName} (AS${effectiveAsn}, ${centroid.name})`
        : locName || centroid.name;

    const provenance: TelemetryProvenance = {
      sourceTier: 'tier-1',
      observationType: 'sensor',
      observedAt,
      ingestedAt,
      rawRef: CF_RAW_REF,
      degradedMode: false,
      privacyScope: 'shareable',
    };

    out.push({
      id,
      domain: 'social',
      source: 'Cloudflare Radar',
      title: `Cloudflare Radar anomaly (${anomalyType}): ${place}`,
      description: `Verified Cloudflare Radar ${anomalyType} traffic anomaly affecting ${place} (status: ${statusStr ?? 'VERIFIED'}).`,
      timestamp: observedAt,
      magnitude: anomalyType.toUpperCase() === 'LOCATION' ? 0.8 : 0.72,
      metadata: {
        category: 'network',
        coordinates: { latitude: centroid.lat, longitude: centroid.lng },
        place,
        countryCode: centroid.code,
        ...(effectiveAsn ? { asn: effectiveAsn } : {}),
        anomalyType,
        ...(statusStr ? { anomalyStatus: statusStr } : {}),
        ...(interval.ongoing
          ? { ongoing: true, endDate: null }
          : interval.endDate !== undefined
            ? { ongoing: false, endDate: interval.endDate }
            : {}),
        provenance,
      },
    });
  }

  return out;
}

export interface CloudflareRadarAdapterOptions {
  http?: NetOpsHttpClient;
  getToken?: () => string | undefined;
  nowFn?: () => number;
  pageLimit?: number;
  maxPages?: number;
}

export class CloudflareRadarSignalAdapter implements SignalAdapter {
  readonly domain = 'social';
  readonly name = 'Cloudflare Radar';
  readonly scope = 'global' as const;
  readonly maxAgeMs = CF_CACHE_TTL_MS;

  private readonly logger = new Logger(CloudflareRadarSignalAdapter.name);
  private readonly http: NetOpsHttpClient;
  private readonly getToken: () => string | undefined;
  private readonly nowFn: () => number;
  private readonly pageLimit: number;
  private readonly maxPages: number;
  private health: NetOpsAdapterHealth = { degraded: false, lastError: null, lastSuccessAt: null };

  constructor(options: CloudflareRadarAdapterOptions = {}) {
    this.http = options.http ?? new NetOpsHttpClient({ nowFn: options.nowFn });
    this.getToken = options.getToken ?? (() => process.env['CLOUDFLARE_RADAR_API_TOKEN']);
    this.nowFn = options.nowFn ?? Date.now;
    this.pageLimit = options.pageLimit ?? CF_PAGE_LIMIT;
    this.maxPages = options.maxPages ?? CF_MAX_PAGES;
  }

  getHealth(): NetOpsAdapterHealth {
    return { ...this.health };
  }

  private resolveToken(): string | null {
    const raw = this.getToken();
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  isAvailable(): boolean {
    return this.resolveToken() !== null;
  }

  async fetchSignals(params: {
    keywords: string[];
    startDate: string;
    endDate: string;
    signal?: AbortSignal;
  }): Promise<ExternalSignal[]> {
    const token = this.resolveToken();
    if (!token) {
      return [];
    }
    if (params.signal?.aborted) {
      this.health = {
        degraded: true,
        lastError: 'Cloudflare Radar poll aborted before start',
        lastSuccessAt: this.health.lastSuccessAt,
      };
      throw new DOMException('The operation was aborted.', 'AbortError');
    }

    const headers = { Authorization: `Bearer ${token}` };
    const nowMs = this.nowFn();
    const ingestedAt = new Date(nowMs).toISOString();
    const parsedStart = Date.parse(params.startDate);
    const parsedEnd = Date.parse(params.endDate);
    const hasParsedStart = Number.isFinite(parsedStart);
    const hasParsedEnd = Number.isFinite(parsedEnd);
    if (
      (hasParsedStart && hasParsedEnd && parsedStart > parsedEnd) ||
      (hasParsedStart && parsedStart > nowMs)
    ) {
      return [];
    }
    const effectiveEndMs = hasParsedEnd ? Math.min(parsedEnd, nowMs) : nowMs;
    const effectiveStartMs = hasParsedStart ? parsedStart : effectiveEndMs - 24 * 60 * 60 * 1000;
    const hasExplicitWindow = hasParsedStart || hasParsedEnd;
    const startIso = new Date(effectiveStartMs).toISOString();
    const endIso = new Date(effectiveEndMs).toISOString();
    const maxObservedMs = hasExplicitWindow ? effectiveEndMs : nowMs + 5 * 60 * 1000;
    const windowOpts = { minObservedMs: effectiveStartMs, maxObservedMs };
    const cacheWindow = hasExplicitWindow ? `${startIso}:${endIso}` : '1d';
    const out: ExternalSignal[] = [];
    let succeeded = 0;
    let failed = 0;
    let truncated = false;
    let truncationMsg: string | null = null;
    let lastErrorMsg: string | null = null;

    for (let page = 0; page < this.maxPages; page++) {
      if (params.signal?.aborted) {
        this.health = {
          degraded: true,
          lastError: 'Cloudflare Radar poll timed out or aborted',
          lastSuccessAt: this.health.lastSuccessAt,
        };
        throw new DOMException('The operation was aborted.', 'AbortError');
      }
      try {
        const outagesUrl = new URL(CF_OUTAGES_URL);
        if (hasExplicitWindow) {
          outagesUrl.searchParams.set('dateStart', startIso);
          outagesUrl.searchParams.set('dateEnd', endIso);
        } else {
          outagesUrl.searchParams.set('dateRange', '1d');
        }
        outagesUrl.searchParams.set('limit', String(this.pageLimit));
        if (page > 0) {
          outagesUrl.searchParams.set('offset', String(page * this.pageLimit));
        }
        outagesUrl.searchParams.set('format', 'json');

        const outagesPayload = await this.http.getJson<
          CloudflareEnvelope<{ annotations?: CloudflareOutageAnnotation[] }>
        >({
          platform: 'cloudflare-radar',
          url: outagesUrl.toString(),
          cacheKey: `cf-radar:outages:${cacheWindow}:p${page}:l${this.pageLimit}`,
          cacheTtlMs: CF_CACHE_TTL_MS,
          headers,
          signal: params.signal,
          validate: (p) => {
            if (!p || p.success !== true || !Array.isArray(p.result?.annotations)) {
              throw new NetOpsHttpError(
                'cloudflare-radar outages returned invalid or unsuccessful envelope',
                200,
                'cloudflare-radar',
              );
            }
          },
        });
        const batch = outagesPayload.result!.annotations!;
        out.push(...mapCloudflareOutages(batch, ingestedAt, windowOpts));
        succeeded += 1;
        if (batch.length < this.pageLimit) {
          break;
        }
        if (page === this.maxPages - 1) {
          truncated = true;
          truncationMsg =
            'Cloudflare Radar response reached pagination limit; records may be truncated';
          this.logger.warn(
            `Cloudflare Radar outages reached maxPages=${this.maxPages} with full page (${batch.length}); records may be truncated`,
          );
        }
      } catch (err) {
        if (isAbortError(err) || params.signal?.aborted) {
          this.health = {
            degraded: true,
            lastError: 'Cloudflare Radar poll timed out or aborted',
            lastSuccessAt: this.health.lastSuccessAt,
          };
          throw sanitizeCloudflareError(err, token);
        }
        failed += 1;
        lastErrorMsg = redactToken(err instanceof Error ? err.message : String(err), token);
        this.logger.warn(`Cloudflare Radar outages fetch failed (page ${page}): ${lastErrorMsg}`);
        break;
      }
    }

    for (let page = 0; page < this.maxPages; page++) {
      if (params.signal?.aborted) {
        this.health = {
          degraded: true,
          lastError: 'Cloudflare Radar poll timed out or aborted',
          lastSuccessAt: this.health.lastSuccessAt,
        };
        throw new DOMException('The operation was aborted.', 'AbortError');
      }
      try {
        const anomaliesUrl = new URL(CF_ANOMALIES_URL);
        anomaliesUrl.searchParams.set('status', 'VERIFIED');
        if (hasExplicitWindow) {
          anomaliesUrl.searchParams.set('dateStart', startIso);
          anomaliesUrl.searchParams.set('dateEnd', endIso);
        } else {
          anomaliesUrl.searchParams.set('dateRange', '1d');
        }
        anomaliesUrl.searchParams.set('limit', String(this.pageLimit));
        if (page > 0) {
          anomaliesUrl.searchParams.set('offset', String(page * this.pageLimit));
        }
        anomaliesUrl.searchParams.set('format', 'json');

        const anomaliesPayload = await this.http.getJson<
          CloudflareEnvelope<{ trafficAnomalies?: CloudflareTrafficAnomaly[] }>
        >({
          platform: 'cloudflare-radar',
          url: anomaliesUrl.toString(),
          cacheKey: `cf-radar:anomalies:${cacheWindow}:p${page}:l${this.pageLimit}`,
          cacheTtlMs: CF_CACHE_TTL_MS,
          headers,
          signal: params.signal,
          validate: (p) => {
            if (!p || p.success !== true || !Array.isArray(p.result?.trafficAnomalies)) {
              throw new NetOpsHttpError(
                'cloudflare-radar anomalies returned invalid or unsuccessful envelope',
                200,
                'cloudflare-radar',
              );
            }
          },
        });
        const batch = anomaliesPayload.result!.trafficAnomalies!;
        out.push(...mapCloudflareAnomalies(batch, ingestedAt, windowOpts));
        succeeded += 1;
        if (batch.length < this.pageLimit) {
          break;
        }
        if (page === this.maxPages - 1) {
          truncated = true;
          truncationMsg =
            'Cloudflare Radar response reached pagination limit; records may be truncated';
          this.logger.warn(
            `Cloudflare Radar anomalies reached maxPages=${this.maxPages} with full page (${batch.length}); records may be truncated`,
          );
        }
      } catch (err) {
        if (isAbortError(err) || params.signal?.aborted) {
          this.health = {
            degraded: true,
            lastError: 'Cloudflare Radar poll timed out or aborted',
            lastSuccessAt: this.health.lastSuccessAt,
          };
          throw sanitizeCloudflareError(err, token);
        }
        failed += 1;
        lastErrorMsg = redactToken(err instanceof Error ? err.message : String(err), token);
        this.logger.warn(`Cloudflare Radar anomalies fetch failed (page ${page}): ${lastErrorMsg}`);
        break;
      }
    }

    if (succeeded === 0 && failed > 0) {
      this.health = {
        degraded: true,
        lastError: lastErrorMsg ?? 'Cloudflare Radar requests failed',
        lastSuccessAt: this.health.lastSuccessAt,
      };
      throw new Error(this.health.lastError ?? 'Cloudflare Radar requests failed');
    }

    this.health = {
      degraded: failed > 0 || truncated,
      lastError: lastErrorMsg ?? truncationMsg,
      lastSuccessAt: ingestedAt,
    };

    return out;
  }
}
