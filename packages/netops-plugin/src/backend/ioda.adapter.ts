import { Logger } from '@nestjs/common';
import type { ExternalSignal, SignalAdapter, SignalCacheStore } from '@veritas/analysis';
import type { TelemetryProvenance } from '@veritas/shared/types';
import {
  resolveCountryCentroid,
  WELL_KNOWN_ASN_COUNTRIES,
} from './country-centroids';
import { NetOpsHttpClient } from './netops-http';
import { normalizeAsn } from './netops-validation';

const IODA_ALERTS_URL = 'https://api.ioda.inetintel.cc.gatech.edu/v2/outages/alerts';
const IODA_CACHE_TTL_MS = 5 * 60 * 1000;
const IODA_DEFAULT_WINDOW_HOURS = 6;
const IODA_MAX_ALERTS_PER_TYPE = 100;
const IODA_RAW_REF = 'https://ioda.inetintel.cc.gatech.edu/';

export interface IodaAlertEntity {
  code?: string;
  name?: string;
  type?: string;
  subnames?: string[];
  attrs?: Record<string, unknown>;
}

export interface IodaAlert {
  datasource?: string;
  entity?: IodaAlertEntity;
  time?: number;
  level?: string;
  condition?: string;
  value?: number;
  historyValue?: number;
  method?: string;
}

interface IodaAlertsResponse {
  data?: IodaAlert[];
  error?: unknown;
}

function resolveIodaLocation(entity: IodaAlertEntity): {
  lat: number;
  lng: number;
  place: string;
  countryCode: string;
  asn?: string;
} | null {
  const type = typeof entity.type === 'string' ? entity.type.toLowerCase() : '';
  const code = typeof entity.code === 'string' ? entity.code.trim() : '';
  const name = typeof entity.name === 'string' ? entity.name.trim() : '';

  if (type === 'country') {
    const centroid = resolveCountryCentroid(code) ?? resolveCountryCentroid(name);
    if (!centroid) return null;
    return {
      lat: centroid.lat,
      lng: centroid.lng,
      place: name || centroid.name,
      countryCode: centroid.code,
    };
  }

  if (type === 'geoasn') {
    // Format: "<asn>-<CC>"
    const match = /^(\d+)-([A-Za-z]{2})$/.exec(code);
    if (!match || !match[1] || !match[2]) return null;
    const centroid = resolveCountryCentroid(match[2]);
    if (!centroid) return null;
    return {
      lat: centroid.lat,
      lng: centroid.lng,
      place: name || `AS${match[1]} (${centroid.name})`,
      countryCode: centroid.code,
      asn: match[1],
    };
  }

  if (type === 'asn') {
    const asn = normalizeAsn(code);
    if (!asn) return null;
    const attrCountry =
      typeof entity.attrs?.['country'] === 'string'
        ? entity.attrs['country']
        : typeof entity.attrs?.['countryCode'] === 'string'
          ? entity.attrs['countryCode']
          : typeof entity.attrs?.['cc'] === 'string'
            ? entity.attrs['cc']
            : undefined;
    const fallbackCountry = attrCountry ?? WELL_KNOWN_ASN_COUNTRIES[asn];
    const centroid = resolveCountryCentroid(fallbackCountry);
    if (!centroid) return null;
    return {
      lat: centroid.lat,
      lng: centroid.lng,
      place: name || `AS${asn} (${centroid.name})`,
      countryCode: centroid.code,
      asn,
    };
  }

  return null;
}

function computeDropPct(value: unknown, historyValue: unknown): number | null {
  if (
    typeof value !== 'number' ||
    typeof historyValue !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isFinite(historyValue) ||
    historyValue <= 0
  ) {
    return null;
  }
  const pct = ((historyValue - value) / historyValue) * 100;
  return Math.round(Math.max(0, Math.min(100, pct)) * 10) / 10;
}

export function mapIodaAlerts(
  alerts: ReadonlyArray<IodaAlert>,
  ingestedAt = new Date().toISOString(),
): ExternalSignal[] {
  const out: ExternalSignal[] = [];

  for (const alert of alerts) {
    if (!alert || typeof alert !== 'object' || !alert.entity) continue;
    const level = typeof alert.level === 'string' ? alert.level.toLowerCase().trim() : '';
    // Skip recovery/baseline notices.
    if (level !== 'warning' && level !== 'critical') continue;

    const location = resolveIodaLocation(alert.entity);
    if (!location) continue;

    const timeSec =
      typeof alert.time === 'number' && Number.isFinite(alert.time) && alert.time > 0
        ? alert.time
        : null;
    if (timeSec === null) continue;
    const observedAt = new Date(timeSec * 1000).toISOString();

    const dropPct = computeDropPct(alert.value, alert.historyValue);
    const dropFactor = dropPct !== null ? dropPct / 100 : 0.3;
    const magnitude =
      level === 'critical'
        ? Math.min(0.98, Math.round((0.8 + dropFactor * 0.18) * 100) / 100)
        : Math.min(0.75, Math.round((0.55 + dropFactor * 0.2) * 100) / 100);

    const datasource =
      typeof alert.datasource === 'string' && alert.datasource.trim()
        ? alert.datasource.trim()
        : 'unknown';
    const entityType = String(alert.entity.type ?? 'unknown').toLowerCase();
    const entityCode = String(alert.entity.code ?? '').trim();
    const id = `ioda-${entityType}-${entityCode}-${datasource}-${timeSec}-${level}`;

    const dropClause = dropPct !== null ? ` (${dropPct}% below baseline)` : '';
    const title = `IODA ${level.toUpperCase()} connectivity alert: ${location.place} [${datasource}]`;
    const description =
      `Georgia Tech IODA detected a ${level} ${datasource} signal anomaly for ${location.place}${dropClause}. ` +
      (alert.condition ? `Condition: ${alert.condition}.` : '');

    const provenance: TelemetryProvenance = {
      sourceTier: 'tier-1',
      observationType: 'sensor',
      observedAt,
      ingestedAt,
      rawRef: IODA_RAW_REF,
      degradedMode: false,
      privacyScope: 'shareable',
    };

    out.push({
      id,
      domain: 'social',
      source: 'IODA (Georgia Tech)',
      title,
      description: description.trim(),
      timestamp: observedAt,
      magnitude,
      metadata: {
        category: 'network',
        coordinates: { latitude: location.lat, longitude: location.lng },
        place: location.place,
        countryCode: location.countryCode,
        ...(location.asn ? { asn: location.asn } : {}),
        entityType,
        iodaDatasource: datasource,
        iodaLevel: level,
        condition: alert.condition ?? null,
        value: typeof alert.value === 'number' ? alert.value : null,
        historyValue: typeof alert.historyValue === 'number' ? alert.historyValue : null,
        ...(dropPct !== null ? { dropPct } : {}),
        provenance,
      },
    });
  }

  return out;
}

export interface IodaSignalAdapterOptions {
  http?: NetOpsHttpClient;
  cacheStore?: SignalCacheStore;
  nowFn?: () => number;
}

export class IodaSignalAdapter implements SignalAdapter {
  readonly domain = 'social';
  readonly name = 'IODA Outages';
  readonly scope = 'global' as const;
  readonly maxAgeMs = IODA_CACHE_TTL_MS;

  private readonly logger = new Logger(IodaSignalAdapter.name);
  private readonly http: NetOpsHttpClient;
  private readonly cacheStore?: SignalCacheStore;
  private readonly nowFn: () => number;

  constructor(options: IodaSignalAdapterOptions = {}) {
    this.http = options.http ?? new NetOpsHttpClient({ nowFn: options.nowFn });
    this.cacheStore = options.cacheStore;
    this.nowFn = options.nowFn ?? Date.now;
  }

  async fetchSignals(params: {
    keywords: string[];
    startDate: string;
    endDate: string;
    signal?: AbortSignal;
  }): Promise<ExternalSignal[]> {
    const nowMs = this.nowFn();
    const parsedEnd = Date.parse(params.endDate);
    const parsedStart = Date.parse(params.startDate);
    const untilSec = Math.floor((Number.isFinite(parsedEnd) ? parsedEnd : nowMs) / 1000);
    const fromSec = Math.floor(
      (Number.isFinite(parsedStart) && parsedStart < untilSec * 1000
        ? parsedStart
        : untilSec * 1000 - IODA_DEFAULT_WINDOW_HOURS * 3600 * 1000) / 1000,
    );

    if (this.cacheStore) {
      try {
        const cached = await this.cacheStore.findGlobalCache(
          this.name,
          params.startDate,
          params.endDate,
        );
        if (cached && Array.isArray(cached.signals)) {
          return cached.signals;
        }
      } catch (err) {
        this.logger.warn(`IODA cacheStore read failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const ingestedAt = new Date(nowMs).toISOString();
    const alerts: IodaAlert[] = [];

    for (const [entityType, limit] of [
      ['country', IODA_MAX_ALERTS_PER_TYPE],
      ['asn', 50],
    ] as const) {
      const url = new URL(IODA_ALERTS_URL);
      url.searchParams.set('from', String(fromSec));
      url.searchParams.set('until', String(untilSec));
      url.searchParams.set('entityType', entityType);
      url.searchParams.set('limit', String(limit));

      try {
        const payload = await this.http.getJson<IodaAlertsResponse>({
          platform: 'ioda',
          url: url.toString(),
          cacheKey: `ioda:alerts:${entityType}:${Math.floor(fromSec / 300)}:${Math.floor(untilSec / 300)}`,
          cacheTtlMs: IODA_CACHE_TTL_MS,
          signal: params.signal,
        });
        if (Array.isArray(payload?.data)) {
          alerts.push(...payload.data);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(`IODA ${entityType} alerts fetch failed: ${msg}`);
      }
    }

    const mapped = mapIodaAlerts(alerts, ingestedAt);

    if (this.cacheStore && mapped.length > 0) {
      try {
        await this.cacheStore.saveSignals({
          adapterName: this.name,
          scope: 'global',
          keywords: [],
          startDate: params.startDate,
          endDate: params.endDate,
          signals: mapped,
          maxAgeMs: this.maxAgeMs,
        });
      } catch (err) {
        this.logger.warn(`IODA cacheStore write failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return mapped;
  }
}
