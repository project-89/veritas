import { Logger } from '@nestjs/common';
import type { ExternalSignal, SignalAdapter, SignalCacheStore } from '@veritas/analysis';
import type { TelemetryProvenance } from '@veritas/shared/types';
import {
  resolveCountryCentroid,
  WELL_KNOWN_ASN_COUNTRIES,
} from './country-centroids';
import { isAbortError, NetOpsHttpClient, NetOpsHttpError } from './netops-http';
import { normalizeAsn } from './netops-validation';

const IODA_ALERTS_URL = 'https://api.ioda.inetintel.cc.gatech.edu/v2/outages/alerts';
const RIPESTAT_RIR_COUNTRY_URL = 'https://stat.ripe.net/data/rir-stats-country/data.json';
const IODA_CACHE_TTL_MS = 5 * 60 * 1000;
const ASN_COUNTRY_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const ASN_COUNTRY_NEGATIVE_TTL_MS = 60 * 60 * 1000;
const IODA_DEFAULT_WINDOW_HOURS = 6;
const IODA_PAGE_LIMIT = 500;
const IODA_MAX_PAGES = 3;
const MAX_ASN_COUNTRY_LOOKUPS = 25;
const MAX_ASN_CACHE_ENTRIES = 2048;
const ASN_ENRICHMENT_BUDGET_MS = 8_000;
const IODA_POLL_BUDGET_MS = 20_000;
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

interface RipeStatRirCountryResponse {
  status?: string;
  status_code?: number;
  data?: {
    located_resources?: Array<{ resource?: string; location?: string }>;
  };
}

export interface NetOpsAdapterHealth {
  degraded: boolean;
  lastError: string | null;
  lastSuccessAt: string | null;
  unlocatedCount?: number;
}

function resolveIodaLocation(
  entity: IodaAlertEntity,
  asnCountryMap?: Readonly<Record<string, string>>,
): {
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
    const fallbackCountry = attrCountry ?? asnCountryMap?.[asn] ?? WELL_KNOWN_ASN_COUNTRIES[asn];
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

function computeMagnitude(level: 'warning' | 'critical', dropPct: number | null): number {
  if (dropPct === null) {
    return level === 'critical' ? 0.7 : 0.55;
  }
  if (dropPct < 5) {
    return Math.round((0.35 + (dropPct / 5) * 0.1) * 100) / 100;
  }
  if (dropPct < 15) {
    return Math.round((0.5 + ((dropPct - 5) / 10) * 0.18) * 100) / 100;
  }
  if (dropPct < 30) {
    return Math.round((0.68 + ((dropPct - 15) / 15) * 0.16) * 100) / 100;
  }
  const base = level === 'critical' ? 0.86 : 0.76;
  return Math.min(0.98, Math.round((base + ((dropPct - 30) / 70) * 0.12) * 100) / 100);
}

export function selectActiveIodaAlerts(alerts: ReadonlyArray<IodaAlert>): IodaAlert[] {
  const latestByKey = new Map<string, IodaAlert>();
  for (const alert of alerts) {
    if (!alert || typeof alert !== 'object' || !alert.entity) continue;
    const timeSec =
      typeof alert.time === 'number' && Number.isFinite(alert.time) && alert.time > 0
        ? alert.time
        : null;
    if (timeSec === null) continue;
    const entityType = String(alert.entity.type ?? 'unknown').toLowerCase();
    const entityCode = String(alert.entity.code ?? '').trim();
    const datasource =
      typeof alert.datasource === 'string' && alert.datasource.trim()
        ? alert.datasource.trim()
        : 'unknown';
    if (!entityCode) continue;
    const key = `${entityType}:${entityCode}:${datasource}`;
    const prev = latestByKey.get(key);
    const prevTime = typeof prev?.time === 'number' ? prev.time : -1;
    if (!prev || timeSec >= prevTime) {
      latestByKey.set(key, alert);
    }
  }
  const active: IodaAlert[] = [];
  for (const alert of latestByKey.values()) {
    const level = typeof alert.level === 'string' ? alert.level.toLowerCase().trim() : '';
    if (level === 'warning' || level === 'critical') {
      active.push(alert);
    }
  }
  return active;
}

export function mapIodaAlerts(
  alerts: ReadonlyArray<IodaAlert>,
  ingestedAt = new Date().toISOString(),
  asnCountryMap?: Readonly<Record<string, string>>,
): ExternalSignal[] {
  return mapIodaAlertsWithStats(alerts, ingestedAt, asnCountryMap).signals;
}

export function mapIodaAlertsWithStats(
  alerts: ReadonlyArray<IodaAlert>,
  ingestedAt = new Date().toISOString(),
  asnCountryMap?: Readonly<Record<string, string>>,
): { signals: ExternalSignal[]; unlocatedCount: number } {
  const activeAlerts = selectActiveIodaAlerts(alerts);
  const out: ExternalSignal[] = [];
  let unlocatedCount = 0;

  for (const alert of activeAlerts) {
    if (!alert.entity) continue;
    const level = String(alert.level ?? '').toLowerCase().trim() as 'warning' | 'critical';
    const location = resolveIodaLocation(alert.entity, asnCountryMap);
    if (!location) {
      unlocatedCount += 1;
      continue;
    }

    const timeSec = alert.time!;
    const observedAt = new Date(timeSec * 1000).toISOString();
    const dropPct = computeDropPct(alert.value, alert.historyValue);
    const magnitude = computeMagnitude(level, dropPct);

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

  return { signals: out, unlocatedCount };
}

export interface IodaSignalAdapterOptions {
  http?: NetOpsHttpClient;
  cacheStore?: SignalCacheStore;
  nowFn?: () => number;
  pageLimit?: number;
  maxPages?: number;
  maxAsnLookups?: number;
  enrichmentBudgetMs?: number;
  pollBudgetMs?: number;
}

function validateIodaEnvelope(payload: IodaAlertsResponse): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new NetOpsHttpError('ioda returned invalid response envelope', 200, 'ioda');
  }
  if (payload.error) {
    throw new NetOpsHttpError(
      `ioda returned application error: ${typeof payload.error === 'string' ? payload.error : 'error'}`,
      200,
      'ioda',
    );
  }
  if (!Array.isArray(payload.data)) {
    throw new NetOpsHttpError('ioda returned non-array data payload', 200, 'ioda');
  }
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
  private readonly pageLimit: number;
  private readonly maxPages: number;
  private readonly maxAsnLookups: number;
  private readonly enrichmentBudgetMs: number;
  private readonly pollBudgetMs: number;
  private readonly resolvedAsnCountries = new Map<string, { cc: string | null; expiresAt: number }>();
  private health: NetOpsAdapterHealth = {
    degraded: false,
    lastError: null,
    lastSuccessAt: null,
    unlocatedCount: 0,
  };

  constructor(options: IodaSignalAdapterOptions = {}) {
    this.http = options.http ?? new NetOpsHttpClient({ nowFn: options.nowFn });
    this.cacheStore = options.cacheStore;
    this.nowFn = options.nowFn ?? Date.now;
    this.pageLimit = options.pageLimit ?? IODA_PAGE_LIMIT;
    this.maxPages = options.maxPages ?? IODA_MAX_PAGES;
    this.maxAsnLookups = options.maxAsnLookups ?? MAX_ASN_COUNTRY_LOOKUPS;
    this.enrichmentBudgetMs = options.enrichmentBudgetMs ?? ASN_ENRICHMENT_BUDGET_MS;
    this.pollBudgetMs = options.pollBudgetMs ?? IODA_POLL_BUDGET_MS;
  }

  getHealth(): NetOpsAdapterHealth {
    return { ...this.health };
  }

  private getCachedAsnCountry(asn: string, nowMs: number): { hit: boolean; cc: string | null } {
    const entry = this.resolvedAsnCountries.get(asn);
    if (!entry) return { hit: false, cc: null };
    if (entry.expiresAt <= nowMs) {
      this.resolvedAsnCountries.delete(asn);
      return { hit: false, cc: null };
    }
    this.resolvedAsnCountries.delete(asn);
    this.resolvedAsnCountries.set(asn, entry);
    return { hit: true, cc: entry.cc };
  }

  private rememberAsnCountry(asn: string, cc: string | null, nowMs: number): void {
    if (this.resolvedAsnCountries.has(asn)) {
      this.resolvedAsnCountries.delete(asn);
    }
    while (this.resolvedAsnCountries.size >= MAX_ASN_CACHE_ENTRIES) {
      const oldest = this.resolvedAsnCountries.keys().next().value;
      if (oldest === undefined) break;
      this.resolvedAsnCountries.delete(oldest);
    }
    const ttlMs = cc ? ASN_COUNTRY_CACHE_TTL_MS : ASN_COUNTRY_NEGATIVE_TTL_MS;
    this.resolvedAsnCountries.set(asn, { cc, expiresAt: nowMs + ttlMs });
  }

  private async resolveMissingAsnCountries(
    alerts: ReadonlyArray<IodaAlert>,
    nowMs: number,
    budgetMs: number,
    parentSignal?: AbortSignal,
  ): Promise<{
    map: Record<string, string>;
    enrichmentTimedOut: boolean;
    enrichmentFailures: number;
    lastEnrichmentError: string | null;
  }> {
    if (parentSignal?.aborted) {
      throw new DOMException('The operation was aborted.', 'AbortError');
    }

    const map: Record<string, string> = {};
    const unresolved: string[] = [];
    const seenUnresolved = new Set<string>();

    for (const alert of selectActiveIodaAlerts(alerts)) {
      const entity = alert.entity;
      if (!entity || String(entity.type ?? '').toLowerCase() !== 'asn') continue;
      const asn = normalizeAsn(entity.code);
      if (!asn) continue;
      if (resolveIodaLocation(entity)) continue;

      const cached = this.getCachedAsnCountry(asn, nowMs);
      if (cached.hit) {
        if (cached.cc) map[asn] = cached.cc;
        continue;
      }
      if (!seenUnresolved.has(asn) && unresolved.length < this.maxAsnLookups) {
        seenUnresolved.add(asn);
        unresolved.push(asn);
      }
    }

    if (unresolved.length === 0) {
      return {
        map,
        enrichmentTimedOut: false,
        enrichmentFailures: 0,
        lastEnrichmentError: null,
      };
    }

    if (budgetMs <= 0) {
      return {
        map,
        enrichmentTimedOut: true,
        enrichmentFailures: 0,
        lastEnrichmentError: null,
      };
    }

    const enrichController = new AbortController();
    let timedOut = false;
    let enrichmentFailures = 0;
    let lastEnrichmentError: string | null = null;
    const onParentAbort = () => {
      enrichController.abort(new DOMException('The operation was aborted.', 'AbortError'));
    };
    parentSignal?.addEventListener('abort', onParentAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      enrichController.abort(new DOMException('ASN enrichment budget elapsed', 'TimeoutError'));
    }, budgetMs);
    timer.unref?.();

    try {
      for (const asn of unresolved) {
        if (parentSignal?.aborted) {
          throw new DOMException('The operation was aborted.', 'AbortError');
        }
        if (timedOut || enrichController.signal.aborted) {
          return { map, enrichmentTimedOut: true, enrichmentFailures, lastEnrichmentError };
        }
        try {
          const url = `${RIPESTAT_RIR_COUNTRY_URL}?resource=AS${encodeURIComponent(asn)}&sourceapp=veritas-osint`;
          const payload = await this.http.getJson<RipeStatRirCountryResponse>({
            platform: 'ripestat',
            url,
            cacheKey: `ripestat:rir-country:${asn}`,
            cacheTtlMs: ASN_COUNTRY_NEGATIVE_TTL_MS,
            timeoutMs: Math.min(4_000, budgetMs),
            maxWaitMs: Math.min(4_000, budgetMs),
            signal: enrichController.signal,
            validate: (p) => {
              if (
                !p ||
                typeof p !== 'object' ||
                (p.status !== undefined && p.status !== 'ok') ||
                (p.status_code !== undefined && p.status_code !== 200) ||
                !p.data ||
                typeof p.data !== 'object' ||
                !Array.isArray(p.data.located_resources)
              ) {
                throw new NetOpsHttpError(
                  'ripestat rir-stats-country returned invalid or error envelope',
                  200,
                  'ripestat',
                );
              }
            },
          });
          const cc = payload.data!.located_resources![0]?.location;
          const validCc =
            typeof cc === 'string' && resolveCountryCentroid(cc) ? cc.trim().toUpperCase() : null;
          this.rememberAsnCountry(asn, validCc, nowMs);
          if (validCc) {
            map[asn] = validCc;
          }
        } catch (err) {
          if (parentSignal?.aborted) {
            throw err;
          }
          if (timedOut || enrichController.signal.aborted) {
            return { map, enrichmentTimedOut: true, enrichmentFailures, lastEnrichmentError };
          }
          enrichmentFailures += 1;
          const errMsg = err instanceof Error ? err.message : String(err);
          if (!lastEnrichmentError || (err instanceof Error && err.name !== 'RateLimitCooldownError')) {
            lastEnrichmentError = errMsg;
          }
          this.logger.debug(`RIPEstat rir-stats-country lookup failed for AS${asn}: ${errMsg}`);
        }
      }
    } finally {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    }

    return {
      map,
      enrichmentTimedOut: timedOut,
      enrichmentFailures,
      lastEnrichmentError,
    };
  }

  async fetchSignals(params: {
    keywords: string[];
    startDate: string;
    endDate: string;
    signal?: AbortSignal;
  }): Promise<ExternalSignal[]> {
    if (params.signal?.aborted) {
      this.health = {
        ...this.health,
        degraded: true,
        lastError: 'IODA poll aborted before start',
      };
      throw new DOMException('The operation was aborted.', 'AbortError');
    }

    const pollWallStart = Date.now();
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
    let succeededRequests = 0;
    let failedRequests = 0;
    let truncatedPages = false;
    let lastError: unknown = null;

    for (const entityType of ['country', 'asn'] as const) {
      for (let page = 0; page < this.maxPages; page++) {
        if (params.signal?.aborted) {
          this.health = {
            ...this.health,
            degraded: true,
            lastError: 'IODA poll timed out or aborted',
          };
          throw new DOMException('The operation was aborted.', 'AbortError');
        }
        const url = new URL(IODA_ALERTS_URL);
        url.searchParams.set('from', String(fromSec));
        url.searchParams.set('until', String(untilSec));
        url.searchParams.set('entityType', entityType);
        url.searchParams.set('limit', String(this.pageLimit));
        if (page > 0) {
          url.searchParams.set('page', String(page));
        }

        try {
          const payload = await this.http.getJson<IodaAlertsResponse>({
            platform: 'ioda',
            url: url.toString(),
            cacheKey: `ioda:alerts:${entityType}:${Math.floor(fromSec / 300)}:${Math.floor(untilSec / 300)}:p${page}:l${this.pageLimit}`,
            cacheTtlMs: IODA_CACHE_TTL_MS,
            signal: params.signal,
            validate: validateIodaEnvelope,
          });
          succeededRequests += 1;
          const batch = payload.data ?? [];
          alerts.push(...batch);
          if (batch.length < this.pageLimit) break;
          if (page === this.maxPages - 1) {
            truncatedPages = true;
            this.logger.warn(
              `IODA ${entityType} alerts hit maxPages=${this.maxPages} with full page (${batch.length}); newest alerts may be truncated`,
            );
          }
        } catch (err) {
          if (isAbortError(err) || params.signal?.aborted) {
            this.health = {
              ...this.health,
              degraded: true,
              lastError: 'IODA poll timed out or aborted',
            };
            throw err;
          }
          failedRequests += 1;
          if (!lastError || (err instanceof Error && err.name !== 'RateLimitCooldownError')) {
            lastError = err;
          }
          const msg = err instanceof Error ? err.message : String(err);
          this.logger.warn(`IODA ${entityType} alerts fetch failed (page ${page}): ${msg}`);
          break;
        }
      }
    }

    if (succeededRequests === 0 && failedRequests > 0) {
      const errorMsg = lastError instanceof Error ? lastError.message : String(lastError);
      this.health = {
        degraded: true,
        lastError: errorMsg,
        lastSuccessAt: this.health.lastSuccessAt,
        unlocatedCount: this.health.unlocatedCount,
      };
      throw lastError instanceof Error ? lastError : new Error(errorMsg);
    }

    const remainingPollMs = Math.max(0, this.pollBudgetMs - (Date.now() - pollWallStart));
    const effectiveBudgetMs = Math.min(this.enrichmentBudgetMs, remainingPollMs);
    let asnCountries: Record<string, string>;
    let enrichmentTimedOut: boolean;
    let enrichmentFailures: number;
    let lastEnrichmentError: string | null;
    try {
      const enriched = await this.resolveMissingAsnCountries(
        alerts,
        nowMs,
        effectiveBudgetMs,
        params.signal,
      );
      asnCountries = enriched.map;
      enrichmentTimedOut = enriched.enrichmentTimedOut;
      enrichmentFailures = enriched.enrichmentFailures;
      lastEnrichmentError = enriched.lastEnrichmentError;
    } catch (err) {
      if (isAbortError(err) || params.signal?.aborted) {
        this.health = {
          ...this.health,
          degraded: true,
          lastError: 'IODA poll timed out or aborted during ASN enrichment',
        };
      }
      throw err;
    }

    const { signals: mapped, unlocatedCount } = mapIodaAlertsWithStats(
      alerts,
      ingestedAt,
      asnCountries,
    );
    if (unlocatedCount > 0) {
      this.logger.debug(`IODA dropped ${unlocatedCount} unlocated active alert(s)`);
    }

    const degraded =
      failedRequests > 0 || truncatedPages || enrichmentTimedOut || enrichmentFailures > 0;
    const degradedReason =
      failedRequests > 0
        ? (lastError instanceof Error ? lastError.message : String(lastError))
        : enrichmentTimedOut
          ? 'ASN country enrichment budget elapsed'
          : enrichmentFailures > 0
            ? (lastEnrichmentError ?? 'ASN country enrichment failed')
            : truncatedPages
              ? 'IODA pagination limit reached; newest alerts may be truncated'
              : null;

    this.health = {
      degraded,
      lastError: degradedReason,
      lastSuccessAt: ingestedAt,
      unlocatedCount,
    };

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
