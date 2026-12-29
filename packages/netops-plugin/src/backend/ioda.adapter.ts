import { Logger } from '@nestjs/common';
import type { ExternalSignal, SignalAdapter, SignalCacheStore } from '@veritas/analysis';
import type { TelemetryProvenance } from '@veritas/shared/types';
import {
  type CountryCentroid,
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
const ASN_ENRICHMENT_BUDGET_MS = 12_000;
const ASN_ENRICHMENT_CONCURRENCY = 2;
const MAX_BACKGROUND_BACKFILL = 60;
const IODA_POLL_BUDGET_MS = 20_000;
const IODA_RAW_REF = 'https://ioda.inetintel.cc.gatech.edu/';
const VALID_RIR_REGIONAL_CODES = new Set(['EU', 'AP']);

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
  backfillPending?: boolean;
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
    const candidates = [
      typeof entity.attrs?.['country'] === 'string' ? entity.attrs['country'] : undefined,
      typeof entity.attrs?.['countryCode'] === 'string' ? entity.attrs['countryCode'] : undefined,
      typeof entity.attrs?.['cc'] === 'string' ? entity.attrs['cc'] : undefined,
      asnCountryMap?.[asn],
      WELL_KNOWN_ASN_COUNTRIES[asn],
    ];
    let centroid: CountryCentroid | null = null;
    for (const candidate of candidates) {
      const resolved = resolveCountryCentroid(candidate);
      if (resolved) {
        centroid = resolved;
        break;
      }
    }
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

const MIN_VALID_EPOCH_SECONDS = 946_684_800; // 2000-01-01T00:00:00Z
const MAX_VALID_EPOCH_SECONDS = 4_102_444_800; // 2100-01-01T00:00:00Z (rejects ms epochs)
const MAX_FUTURE_SKEW_SECONDS = 300;

export interface IodaEpochOptions {
  maxEpochSec?: number;
  windowStartSec?: number;
  windowEndSec?: number;
}

function isValidEpochSeconds(raw: unknown, options?: IodaEpochOptions): raw is number {
  let lowerBound = MIN_VALID_EPOCH_SECONDS;
  if (typeof options?.windowStartSec === 'number' && Number.isFinite(options.windowStartSec)) {
    lowerBound = Math.max(lowerBound, options.windowStartSec);
  }
  let upperBound = MAX_VALID_EPOCH_SECONDS;
  if (typeof options?.maxEpochSec === 'number' && Number.isFinite(options.maxEpochSec)) {
    upperBound = Math.min(upperBound, options.maxEpochSec + MAX_FUTURE_SKEW_SECONDS);
  }
  if (typeof options?.windowEndSec === 'number' && Number.isFinite(options.windowEndSec)) {
    upperBound = Math.min(upperBound, options.windowEndSec);
  }
  return (
    typeof raw === 'number' &&
    Number.isFinite(raw) &&
    raw >= lowerBound &&
    raw <= upperBound &&
    !Number.isNaN(new Date(raw * 1000).getTime())
  );
}

function canonicalizeIodaEntityCode(entityType: string, entityCode: string): string {
  if (entityType === 'asn') {
    return normalizeAsn(entityCode) ?? entityCode.toLowerCase();
  }
  if (entityType === 'country') {
    return resolveCountryCentroid(entityCode)?.code.toLowerCase() ?? entityCode.toLowerCase();
  }
  if (entityType === 'region') {
    const dotIdx = entityCode.indexOf('.');
    if (dotIdx > 0) {
      const prefix = entityCode.slice(0, dotIdx);
      const iso = resolveCountryCentroid(prefix)?.code.toLowerCase();
      if (iso) return `${iso}${entityCode.slice(dotIdx).toLowerCase()}`;
    }
  }
  return entityCode.toLowerCase();
}

export function selectActiveIodaAlerts(
  alerts: ReadonlyArray<IodaAlert>,
  options?: IodaEpochOptions,
): IodaAlert[] {
  const latestByKey = new Map<string, IodaAlert>();
  for (const alert of alerts) {
    if (!alert || typeof alert !== 'object' || !alert.entity) continue;
    if (!isValidEpochSeconds(alert.time, options)) continue;
    const level = typeof alert.level === 'string' ? alert.level.toLowerCase().trim() : '';
    if (level !== 'normal' && level !== 'warning' && level !== 'critical') continue;
    const timeSec = alert.time;
    const entityType = String(alert.entity.type ?? 'unknown').toLowerCase();
    const entityCode = String(alert.entity.code ?? '').trim();
    const datasource =
      typeof alert.datasource === 'string' && alert.datasource.trim()
        ? alert.datasource.trim()
        : 'unknown';
    if (!entityCode) continue;
    const normalizedCode = canonicalizeIodaEntityCode(entityType, entityCode);
    const key = `${entityType}:${normalizedCode}:${datasource.toLowerCase()}`;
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
  options?: IodaEpochOptions,
): ExternalSignal[] {
  return mapIodaAlertsWithStats(alerts, ingestedAt, asnCountryMap, options).signals;
}

export function mapIodaAlertsWithStats(
  alerts: ReadonlyArray<IodaAlert>,
  ingestedAt = new Date().toISOString(),
  asnCountryMap?: Readonly<Record<string, string>>,
  options?: IodaEpochOptions,
): { signals: ExternalSignal[]; unlocatedCount: number } {
  const activeAlerts = selectActiveIodaAlerts(alerts, options);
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

    const timeSec = alert.time;
    if (!isValidEpochSeconds(timeSec, options)) continue;
    const observedAt = new Date(timeSec * 1000).toISOString();
    const dropPct = computeDropPct(alert.value, alert.historyValue);
    const magnitude = computeMagnitude(level, dropPct);

    const datasource =
      typeof alert.datasource === 'string' && alert.datasource.trim()
        ? alert.datasource.trim()
        : 'unknown';
    const entityType = String(alert.entity.type ?? 'unknown').toLowerCase();
    const entityCode = String(alert.entity.code ?? '').trim();
    const normalizedCode = canonicalizeIodaEntityCode(entityType, entityCode);
    const normalizedDatasource = datasource.toLowerCase();
    const id = `ioda-${entityType}-${normalizedCode}-${normalizedDatasource}-${timeSec}-${level}`;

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
  backgroundBackfill?: boolean;
  maxBackgroundBackfill?: number;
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
  private readonly backgroundBackfill: boolean;
  private readonly maxBackgroundBackfill: number;
  private readonly resolvedAsnCountries = new Map<string, { cc: string | null; expiresAt: number }>();
  private readonly recentlyFailedAsns = new Set<string>();
  private backfillInFlight: Promise<void> | null = null;
  private backfillAbort: AbortController | null = null;
  private health: NetOpsAdapterHealth = {
    degraded: false,
    lastError: null,
    lastSuccessAt: null,
    unlocatedCount: 0,
    backfillPending: false,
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
    this.backgroundBackfill = options.backgroundBackfill ?? false;
    this.maxBackgroundBackfill = options.maxBackgroundBackfill ?? MAX_BACKGROUND_BACKFILL;
  }

  getHealth(): NetOpsAdapterHealth {
    return { ...this.health };
  }

  stopBackgroundBackfill(): void {
    this.backfillAbort?.abort();
    this.backfillAbort = null;
  }

  dispose(): void {
    this.stopBackgroundBackfill();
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

  private markAsnFailed(asn: string): void {
    this.recentlyFailedAsns.delete(asn);
    while (this.recentlyFailedAsns.size >= MAX_ASN_CACHE_ENTRIES) {
      const oldest = this.recentlyFailedAsns.values().next().value;
      if (oldest === undefined) break;
      this.recentlyFailedAsns.delete(oldest);
    }
    this.recentlyFailedAsns.add(asn);
  }

  private rememberAsnCountry(asn: string, cc: string | null, resolvedAtMs: number): void {
    if (this.resolvedAsnCountries.has(asn)) {
      this.resolvedAsnCountries.delete(asn);
    }
    while (this.resolvedAsnCountries.size >= MAX_ASN_CACHE_ENTRIES) {
      const oldest = this.resolvedAsnCountries.keys().next().value;
      if (oldest === undefined) break;
      this.resolvedAsnCountries.delete(oldest);
    }
    const ttlMs = cc ? ASN_COUNTRY_CACHE_TTL_MS : ASN_COUNTRY_NEGATIVE_TTL_MS;
    this.resolvedAsnCountries.set(asn, { cc, expiresAt: resolvedAtMs + ttlMs });
  }

  private collectCachedAsnCountries(
    alerts: ReadonlyArray<IodaAlert>,
    nowMs: number,
    epochOpts?: IodaEpochOptions,
  ): Record<string, string> {
    const map: Record<string, string> = {};
    for (const alert of selectActiveIodaAlerts(alerts, epochOpts)) {
      const entity = alert.entity;
      if (!entity || String(entity.type ?? '').toLowerCase() !== 'asn') continue;
      const asn = normalizeAsn(entity.code);
      if (!asn || resolveIodaLocation(entity)) continue;
      const cached = this.getCachedAsnCountry(asn, nowMs);
      if (cached.hit && cached.cc) {
        map[asn] = cached.cc;
      }
    }
    return map;
  }

  private async lookupSingleAsnCountry(
    asn: string,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<string | null> {
    const url = `${RIPESTAT_RIR_COUNTRY_URL}?resource=AS${encodeURIComponent(asn)}&sourceapp=veritas-osint`;
    // No HTTP-layer cacheTtlMs here: `resolvedAsnCountries` is the single cache owner
    // (24h positive, 1h negative), preventing double-TTL renewal across two caches.
    const payload = await this.http.getJson<RipeStatRirCountryResponse>({
      platform: 'ripestat',
      url,
      cacheKey: `ripestat:rir-country:${asn}`,
      timeoutMs,
      maxWaitMs: timeoutMs,
      signal,
      validate: (p) => {
        if (
          !p ||
          typeof p !== 'object' ||
          p.status !== 'ok' ||
          p.status_code !== 200 ||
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
        for (const entry of p.data.located_resources) {
          if (
            !entry ||
            typeof entry !== 'object' ||
            typeof entry.resource !== 'string' ||
            typeof entry.location !== 'string' ||
            normalizeAsn(entry.resource) !== asn
          ) {
            throw new NetOpsHttpError(
              'ripestat rir-stats-country returned malformed, mismatched, or unresolvable located_resources entry',
              200,
              'ripestat',
            );
          }
          const loc = entry.location.trim().toUpperCase();
          if (
            loc.length > 0 &&
            resolveCountryCentroid(loc) === null &&
            !VALID_RIR_REGIONAL_CODES.has(loc)
          ) {
            throw new NetOpsHttpError(
              'ripestat rir-stats-country returned malformed, mismatched, or unresolvable located_resources entry',
              200,
              'ripestat',
            );
          }
        }
      },
    });
    let validCc: string | null = null;
    for (const entry of payload.data!.located_resources!) {
      const resolved = resolveCountryCentroid(entry.location);
      if (resolved) {
        validCc = resolved.code;
        break;
      }
    }
    this.recentlyFailedAsns.delete(asn);
    this.rememberAsnCountry(asn, validCc, this.nowFn());
    return validCc;
  }

  private startBackgroundBackfill(asns: ReadonlyArray<string>): void {
    if (this.backfillInFlight || asns.length === 0) return;
    const batch = asns.slice(0, this.maxBackgroundBackfill);
    const controller = new AbortController();
    this.backfillAbort = controller;

    let task: Promise<void> | null = null;
    const run = async () => {
      await Promise.resolve();
      let bgFailed = 0;
      let bgLastError: string | null = null;
      try {
        for (const asn of batch) {
          if (controller.signal.aborted) break;
          if (this.getCachedAsnCountry(asn, this.nowFn()).hit) continue;
          try {
            await this.lookupSingleAsnCountry(asn, controller.signal, 3_000);
          } catch (err) {
            if (isAbortError(err) || controller.signal.aborted) break;
            bgFailed += 1;
            const errMsg = err instanceof Error ? err.message : String(err);
            if (!bgLastError || (err instanceof Error && err.name !== 'RateLimitCooldownError')) {
              bgLastError = errMsg;
            }
            this.markAsnFailed(asn);
            this.logger.debug(`IODA background ASN backfill failed for AS${asn}: ${errMsg}`);
          }
        }
      } finally {
        if (this.backfillAbort === controller) {
          this.backfillAbort = null;
        }
        if (this.backfillInFlight === task) {
          this.backfillInFlight = null;
        }
        if (!controller.signal.aborted) {
          const degraded = this.health.degraded || bgFailed > 0;
          const lastError =
            this.health.lastError ??
            (bgFailed > 0 ? (bgLastError ?? 'IODA background ASN backfill failed') : null);
          this.health = {
            ...this.health,
            degraded,
            lastError,
            backfillPending: false,
          };
        }
      }
    };

    // Detach from poll lifecycle without risking unhandled rejections.
    task = run().catch(() => undefined);
    this.backfillInFlight = task;
  }

  private async resolveMissingAsnCountries(
    alerts: ReadonlyArray<IodaAlert>,
    nowMs: number,
    budgetMs: number,
    pollSignal: AbortSignal,
    epochOpts?: IodaEpochOptions,
  ): Promise<{
    map: Record<string, string>;
    enrichmentTimedOut: boolean;
    enrichmentResolved: number;
    inlineCount: number;
    remainingUnresolved: string[];
    enrichmentFailures: number;
    lastEnrichmentError: string | null;
  }> {
    const map: Record<string, string> = {};
    const allUnresolved: string[] = [];
    const seenUnresolved = new Set<string>();

    for (const alert of selectActiveIodaAlerts(alerts, epochOpts)) {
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
      if (!seenUnresolved.has(asn)) {
        seenUnresolved.add(asn);
        allUnresolved.push(asn);
      }
    }

    // Order fresh ASNs ahead of recently failed ones so persistent failures never starve backfill.
    allUnresolved.sort((a, b) => Number(this.recentlyFailedAsns.has(a)) - Number(this.recentlyFailedAsns.has(b)));

    const inlineUnresolved = allUnresolved.slice(0, this.maxAsnLookups);
    const overflowUnresolved = allUnresolved.slice(this.maxAsnLookups);

    if (inlineUnresolved.length === 0) {
      return {
        map,
        enrichmentTimedOut: false,
        enrichmentResolved: 0,
        inlineCount: 0,
        remainingUnresolved: overflowUnresolved,
        enrichmentFailures: 0,
        lastEnrichmentError: null,
      };
    }

    if (pollSignal.aborted || budgetMs <= 0) {
      return {
        map,
        enrichmentTimedOut: !pollSignal.aborted && budgetMs <= 0,
        enrichmentResolved: 0,
        inlineCount: inlineUnresolved.length,
        remainingUnresolved: allUnresolved,
        enrichmentFailures: 0,
        lastEnrichmentError: null,
      };
    }

    const enrichController = new AbortController();
    let timedOut = false;
    let enrichmentResolved = 0;
    let enrichmentFailures = 0;
    let lastEnrichmentError: string | null = null;
    const completedOrAttempted = new Set<string>();

    const onPollAbort = () => {
      enrichController.abort(new DOMException('The operation was aborted.', 'AbortError'));
    };
    pollSignal.addEventListener('abort', onPollAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      enrichController.abort(new DOMException('ASN enrichment budget elapsed', 'TimeoutError'));
    }, budgetMs);
    timer.unref?.();

    const perLookupTimeoutMs = Math.min(4_000, budgetMs);
    let nextIdx = 0;
    const workerCount = Math.min(ASN_ENRICHMENT_CONCURRENCY, inlineUnresolved.length);

    const worker = async () => {
      for (;;) {
        if (pollSignal.aborted || timedOut || enrichController.signal.aborted) break;
        const idx = nextIdx++;
        if (idx >= inlineUnresolved.length) break;
        const asn = inlineUnresolved[idx]!;
        completedOrAttempted.add(asn);
        try {
          const validCc = await this.lookupSingleAsnCountry(
            asn,
            enrichController.signal,
            perLookupTimeoutMs,
          );
          enrichmentResolved += 1;
          if (validCc) {
            map[asn] = validCc;
          }
        } catch (err) {
          if (pollSignal.aborted || timedOut || enrichController.signal.aborted) {
            completedOrAttempted.delete(asn);
            break;
          }
          enrichmentFailures += 1;
          this.markAsnFailed(asn);
          const errMsg = err instanceof Error ? err.message : String(err);
          if (!lastEnrichmentError || (err instanceof Error && err.name !== 'RateLimitCooldownError')) {
            lastEnrichmentError = errMsg;
          }
          this.logger.debug(`RIPEstat rir-stats-country lookup failed for AS${asn}: ${errMsg}`);
        }
      }
    };

    try {
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
    } finally {
      clearTimeout(timer);
      pollSignal.removeEventListener('abort', onPollAbort);
    }

    const unattemptedInline = inlineUnresolved.filter((asn) => !completedOrAttempted.has(asn));
    const remainingUnresolved = [...unattemptedInline, ...overflowUnresolved];

    return {
      map,
      enrichmentTimedOut: timedOut,
      enrichmentResolved,
      inlineCount: inlineUnresolved.length,
      remainingUnresolved,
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
    const hasParsedStart = Number.isFinite(parsedStart);
    const hasParsedEnd = Number.isFinite(parsedEnd);
    if (
      (hasParsedStart && hasParsedEnd && parsedStart > parsedEnd) ||
      (hasParsedStart && parsedStart > nowMs)
    ) {
      return [];
    }
    const untilSec = Math.floor((hasParsedEnd ? parsedEnd : nowMs) / 1000);
    const fromSec = hasParsedStart
      ? Math.ceil(parsedStart / 1000)
      : Math.floor((untilSec * 1000 - IODA_DEFAULT_WINDOW_HOURS * 3600 * 1000) / 1000);
    if (hasParsedStart && fromSec > untilSec) {
      return [];
    }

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
    const maxEpochSec = Math.floor(nowMs / 1000);
    const epochOpts: IodaEpochOptions = {
      maxEpochSec,
      windowStartSec: fromSec,
      ...(Number.isFinite(parsedEnd) ? { windowEndSec: untilSec } : {}),
    };
    const alerts: IodaAlert[] = [];
    let succeededRequests = 0;
    let failedRequests = 0;
    let truncatedPages = false;
    let lastError: unknown = null;
    let pollAborted = false;
    let budgetElapsed = false;

    const pollController = new AbortController();
    const onParentAbort = () => {
      pollController.abort(new DOMException('The operation was aborted.', 'AbortError'));
    };
    params.signal?.addEventListener('abort', onParentAbort, { once: true });
    const budgetTimer = setTimeout(() => {
      budgetElapsed = true;
      pollController.abort(new DOMException('IODA poll budget elapsed', 'TimeoutError'));
    }, this.pollBudgetMs);
    budgetTimer.unref?.();

    let asnCountries: Record<string, string> = {};
    let enrichmentTimedOut = false;
    let enrichmentResolved = 0;
    let inlineCount = 0;
    let remainingUnresolved: string[] = [];
    let enrichmentFailures = 0;
    let lastEnrichmentError: string | null = null;

    try {
      paginationLoop: for (const entityType of ['country', 'asn'] as const) {
        for (let page = 0; page < this.maxPages; page++) {
          if (params.signal?.aborted || pollController.signal.aborted || budgetElapsed) {
            pollAborted = true;
            break paginationLoop;
          }
          const url = new URL(IODA_ALERTS_URL);
          url.searchParams.set('from', String(fromSec));
          url.searchParams.set('until', String(untilSec));
          url.searchParams.set('entityType', entityType);
          url.searchParams.set('limit', String(this.pageLimit));
          if (page > 0) {
            url.searchParams.set('page', String(page));
          }

          const cacheFromSec =
            untilSec - fromSec >= 3600 ? Math.floor(fromSec / 60) * 60 : fromSec;
          const cacheUntilSec =
            untilSec - fromSec >= 3600 ? Math.floor(untilSec / 60) * 60 : untilSec;
          try {
            const payload = await this.http.getJson<IodaAlertsResponse>({
              platform: 'ioda',
              url: url.toString(),
              cacheKey: `ioda:alerts:${entityType}:${cacheFromSec}:${cacheUntilSec}:p${page}:l${this.pageLimit}`,
              cacheTtlMs: IODA_CACHE_TTL_MS,
              signal: pollController.signal,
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
            if (
              isAbortError(err) ||
              params.signal?.aborted ||
              pollController.signal.aborted ||
              budgetElapsed
            ) {
              pollAborted = true;
              break paginationLoop;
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

      if (pollAborted) {
        if (succeededRequests === 0) {
          const abortMsg = budgetElapsed
            ? 'IODA poll budget elapsed before receiving alert pages'
            : 'IODA poll timed out or aborted';
          this.health = {
            ...this.health,
            degraded: true,
            lastError: abortMsg,
          };
          if (params.signal?.aborted) {
            throw new DOMException('The operation was aborted.', 'AbortError');
          }
          throw new DOMException(abortMsg, 'TimeoutError');
        }
        asnCountries = this.collectCachedAsnCountries(alerts, nowMs, epochOpts);
        const { signals: mapped, unlocatedCount } = mapIodaAlertsWithStats(
          alerts,
          ingestedAt,
          asnCountries,
          epochOpts,
        );
        this.health = {
          degraded: true,
          lastError: budgetElapsed
            ? 'IODA poll budget elapsed before completing alert pagination'
            : 'IODA poll timed out or aborted during pagination',
          lastSuccessAt: ingestedAt,
          unlocatedCount,
          backfillPending: this.health.backfillPending,
        };
        return mapped;
      }

      if (succeededRequests === 0 && failedRequests > 0) {
        const errorMsg = lastError instanceof Error ? lastError.message : String(lastError);
        this.health = {
          degraded: true,
          lastError: errorMsg,
          lastSuccessAt: this.health.lastSuccessAt,
          unlocatedCount: this.health.unlocatedCount,
          backfillPending: this.health.backfillPending,
        };
        throw lastError instanceof Error ? lastError : new Error(errorMsg);
      }

      const remainingPollMs = Math.max(0, this.pollBudgetMs - (Date.now() - pollWallStart));
      const effectiveBudgetMs = Math.min(this.enrichmentBudgetMs, remainingPollMs);
      const enriched = await this.resolveMissingAsnCountries(
        alerts,
        nowMs,
        effectiveBudgetMs,
        pollController.signal,
        epochOpts,
      );
      asnCountries = enriched.map;
      enrichmentTimedOut = enriched.enrichmentTimedOut;
      enrichmentResolved = enriched.enrichmentResolved;
      inlineCount = enriched.inlineCount;
      remainingUnresolved = enriched.remainingUnresolved;
      enrichmentFailures = enriched.enrichmentFailures;
      lastEnrichmentError = enriched.lastEnrichmentError;
      if (params.signal?.aborted || pollController.signal.aborted || budgetElapsed) {
        pollAborted = true;
      }
    } finally {
      clearTimeout(budgetTimer);
      params.signal?.removeEventListener('abort', onParentAbort);
    }

    const { signals: mapped, unlocatedCount } = mapIodaAlertsWithStats(
      alerts,
      ingestedAt,
      asnCountries,
      epochOpts,
    );
    if (unlocatedCount > 0) {
      this.logger.debug(`IODA dropped ${unlocatedCount} unlocated active alert(s)`);
    }

    const enrichmentStalled = enrichmentTimedOut && enrichmentResolved === 0 && inlineCount > 0;
    const backfillPending =
      remainingUnresolved.length > 0 || (enrichmentTimedOut && enrichmentResolved > 0);
    const degraded =
      pollAborted ||
      failedRequests > 0 ||
      truncatedPages ||
      enrichmentFailures > 0 ||
      enrichmentStalled;
    const degradedReason = pollAborted
      ? budgetElapsed
        ? 'IODA poll budget elapsed during ASN enrichment'
        : 'IODA poll timed out or aborted during ASN enrichment'
      : failedRequests > 0
        ? (lastError instanceof Error ? lastError.message : String(lastError))
        : enrichmentStalled
          ? 'ASN country enrichment budget elapsed with no lookups completed'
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
      backfillPending,
    };

    if (
      this.backgroundBackfill &&
      remainingUnresolved.length > 0 &&
      !pollAborted &&
      failedRequests === 0 &&
      !enrichmentStalled
    ) {
      this.startBackgroundBackfill(remainingUnresolved);
    }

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
