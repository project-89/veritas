import { Logger } from '@nestjs/common';
import type { ExternalSignal, SignalAdapter } from '@veritas/analysis';
import type { TelemetryProvenance } from '@veritas/shared/types';
import {
  resolveCountryCentroid,
  WELL_KNOWN_ASN_COUNTRIES,
} from './country-centroids';
import type { NetOpsAdapterHealth } from './ioda.adapter';
import { isAbortError, NetOpsHttpClient, NetOpsHttpError } from './netops-http';
import { normalizeAsn } from './netops-validation';

const CF_OUTAGES_URL = 'https://api.cloudflare.com/client/v4/radar/annotations/outages';
const CF_ANOMALIES_URL = 'https://api.cloudflare.com/client/v4/radar/traffic_anomalies';
const CF_RAW_REF = 'https://radar.cloudflare.com/outage-center';
const CF_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_OUTAGE_COUNTRIES = 10;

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
  endDate?: string;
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
  endDate?: string;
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
  if (!token || token.length < 6) return text;
  return text.split(token).join('[REDACTED]');
}

function resolveIso(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function resolveAsnLocation(detail: CloudflareAsnDetail | undefined): {
  code?: string;
  name?: string;
} {
  const loc = detail?.location ?? detail?.locations;
  return {
    code: loc?.code ?? loc?.alpha2,
    name: loc?.name,
  };
}

export function mapCloudflareOutages(
  annotations: ReadonlyArray<CloudflareOutageAnnotation>,
  ingestedAt = new Date().toISOString(),
): ExternalSignal[] {
  const out: ExternalSignal[] = [];

  for (const item of annotations) {
    if (!item || typeof item !== 'object') continue;
    const observedAt = resolveIso(item.startDate);
    if (!observedAt) continue;

    const firstAsnDetail = item.asnsDetails?.[0];
    const firstAsnRaw = firstAsnDetail?.asn ?? item.asns?.[0];
    const asn = normalizeAsn(firstAsnRaw);
    const asnLoc = resolveAsnLocation(firstAsnDetail);

    const targets = new Map<string, { code: string; name: string; lat: number; lng: number }>();

    if (Array.isArray(item.locationsDetails)) {
      for (const detail of item.locationsDetails) {
        const centroid = resolveCountryCentroid(detail?.code) ?? resolveCountryCentroid(detail?.name);
        if (centroid && !targets.has(centroid.code)) {
          targets.set(centroid.code, centroid);
        }
        if (targets.size >= MAX_OUTAGE_COUNTRIES) break;
      }
    }

    if (targets.size === 0 && Array.isArray(item.locations)) {
      for (const code of item.locations) {
        const centroid = resolveCountryCentroid(code);
        if (centroid && !targets.has(centroid.code)) {
          targets.set(centroid.code, centroid);
        }
        if (targets.size >= MAX_OUTAGE_COUNTRIES) break;
      }
    }

    if (targets.size === 0) {
      const asnCentroid =
        resolveCountryCentroid(asnLoc.code) ??
        resolveCountryCentroid(asnLoc.name) ??
        (asn ? resolveCountryCentroid(WELL_KNOWN_ASN_COUNTRIES[asn]) : null);
      if (asnCentroid) {
        targets.set(asnCentroid.code, asnCentroid);
      }
    }

    if (targets.size === 0) continue;

    const outageType = item.outage?.outageType ?? item.eventType ?? 'outage';
    const cause = item.outage?.outageCause;
    const multiCountry = targets.size > 1;

    for (const centroid of targets.values()) {
      const baseId = item.id ?? `${centroid.code}-${asn ?? 'region'}-${observedAt}`;
      const id = multiCountry ? `cf-outage-${baseId}-${centroid.code}` : `cf-outage-${baseId}`;
      const place =
        asn && firstAsnDetail?.name
          ? `${firstAsnDetail.name} (AS${asn}, ${centroid.name})`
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
          ...(asn ? { asn } : {}),
          outageType,
          ...(cause ? { outageCause: cause } : {}),
          ...(item.endDate ? { endDate: resolveIso(item.endDate) ?? item.endDate } : {}),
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
): ExternalSignal[] {
  const out: ExternalSignal[] = [];

  for (const item of anomalies) {
    if (!item || typeof item !== 'object') continue;
    if (
      item.status !== undefined &&
      item.status !== null &&
      (typeof item.status !== 'string' || item.status.trim().toUpperCase() !== 'VERIFIED')
    ) {
      continue;
    }
    const observedAt = resolveIso(item.startDate);
    if (!observedAt) continue;

    const asn = normalizeAsn(item.asnDetails?.asn);
    const asnLoc = resolveAsnLocation(item.asnDetails);
    const centroid =
      resolveCountryCentroid(item.locationDetails?.code) ??
      resolveCountryCentroid(asnLoc.code) ??
      resolveCountryCentroid(item.locationDetails?.name) ??
      resolveCountryCentroid(asnLoc.name) ??
      (asn ? resolveCountryCentroid(WELL_KNOWN_ASN_COUNTRIES[asn]) : null);
    if (!centroid) continue;

    const id = `cf-anomaly-${item.uuid ?? `${centroid.code}-${asn ?? 'loc'}-${observedAt}`}`;
    const anomalyType = item.type ?? 'traffic_anomaly';
    const place =
      asn && item.asnDetails?.name
        ? `${item.asnDetails.name} (AS${asn}, ${centroid.name})`
        : item.locationDetails?.name || centroid.name;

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
      description: `Verified Cloudflare Radar ${anomalyType} traffic anomaly affecting ${place} (status: ${item.status ?? 'VERIFIED'}).`,
      timestamp: observedAt,
      magnitude: anomalyType.toUpperCase() === 'LOCATION' ? 0.8 : 0.72,
      metadata: {
        category: 'network',
        coordinates: { latitude: centroid.lat, longitude: centroid.lng },
        place,
        countryCode: centroid.code,
        ...(asn ? { asn } : {}),
        anomalyType,
        ...(item.status ? { anomalyStatus: item.status } : {}),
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
  private health: NetOpsAdapterHealth = { degraded: false, lastError: null, lastSuccessAt: null };

  constructor(options: CloudflareRadarAdapterOptions = {}) {
    this.http = options.http ?? new NetOpsHttpClient({ nowFn: options.nowFn });
    this.getToken = options.getToken ?? (() => process.env['CLOUDFLARE_RADAR_API_TOKEN']);
    this.nowFn = options.nowFn ?? Date.now;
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
    const ingestedAt = new Date(this.nowFn()).toISOString();
    const out: ExternalSignal[] = [];
    let succeeded = 0;
    let failed = 0;
    let lastErrorMsg: string | null = null;

    try {
      const outagesUrl = new URL(CF_OUTAGES_URL);
      outagesUrl.searchParams.set('dateRange', '1d');
      outagesUrl.searchParams.set('limit', '50');
      outagesUrl.searchParams.set('format', 'json');

      const outagesPayload = await this.http.getJson<
        CloudflareEnvelope<{ annotations?: CloudflareOutageAnnotation[] }>
      >({
        platform: 'cloudflare-radar',
        url: outagesUrl.toString(),
        cacheKey: 'cf-radar:outages:1d',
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
      succeeded += 1;
      out.push(...mapCloudflareOutages(outagesPayload.result!.annotations!, ingestedAt));
    } catch (err) {
      if (isAbortError(err) || params.signal?.aborted) {
        this.health = {
          degraded: true,
          lastError: 'Cloudflare Radar poll timed out or aborted',
          lastSuccessAt: this.health.lastSuccessAt,
        };
        throw err;
      }
      failed += 1;
      lastErrorMsg = redactToken(err instanceof Error ? err.message : String(err), token);
      this.logger.warn(`Cloudflare Radar outages fetch failed: ${lastErrorMsg}`);
    }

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
      anomaliesUrl.searchParams.set('dateRange', '1d');
      anomaliesUrl.searchParams.set('limit', '50');
      anomaliesUrl.searchParams.set('format', 'json');

      const anomaliesPayload = await this.http.getJson<
        CloudflareEnvelope<{ trafficAnomalies?: CloudflareTrafficAnomaly[] }>
      >({
        platform: 'cloudflare-radar',
        url: anomaliesUrl.toString(),
        cacheKey: 'cf-radar:anomalies:1d',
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
      succeeded += 1;
      out.push(...mapCloudflareAnomalies(anomaliesPayload.result!.trafficAnomalies!, ingestedAt));
    } catch (err) {
      if (isAbortError(err) || params.signal?.aborted) {
        this.health = {
          degraded: true,
          lastError: 'Cloudflare Radar poll timed out or aborted',
          lastSuccessAt: this.health.lastSuccessAt,
        };
        throw err;
      }
      failed += 1;
      lastErrorMsg = redactToken(err instanceof Error ? err.message : String(err), token);
      this.logger.warn(`Cloudflare Radar anomalies fetch failed: ${lastErrorMsg}`);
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
      degraded: failed > 0,
      lastError: lastErrorMsg,
      lastSuccessAt: ingestedAt,
    };

    return out;
  }
}
