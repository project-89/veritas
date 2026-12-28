import { Logger } from '@nestjs/common';
import type { ExternalSignal, SignalAdapter } from './signal-adapter.interface';

const USER_AGENT = 'veritas-osint/2.0 (+https://github.com/project-89/veritas)';
const MAX_ALERTS = 150;
const RETRY_BACKOFF_MS = 250;

const SEVERITY_MAGNITUDE: Record<string, number> = {
  Extreme: 0.95,
  Severe: 0.8,
  Moderate: 0.55,
  Minor: 0.35,
  Unknown: 0.4,
};

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function parseTimestampMs(timestamp: string): number {
  const ms = Date.parse(timestamp);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * NOAA / National Weather Service active alerts.
 *
 * Free, no key (a descriptive User-Agent is required). US-focused but dense and
 * live: tornado / hurricane / flood / winter-storm warnings, as GeoJSON with
 * geometry. Only Severe + Extreme are pulled to keep the signal meaningful.
 *
 * Docs: https://www.weather.gov/documentation/services-web-api
 */
export class NwsAdapter implements SignalAdapter {
  readonly domain = 'social';
  readonly scope = 'global' as const;
  readonly maxAgeMs = 15 * 60 * 1000; // 15 minutes
  readonly name = 'NOAA/NWS Alerts';

  private readonly logger = new Logger(NwsAdapter.name);
  private readonly baseUrl = 'https://api.weather.gov/alerts/active';

  async fetchSignals(): Promise<ExternalSignal[]> {
    const url = new URL(this.baseUrl);
    url.searchParams.set('status', 'actual');
    url.searchParams.set('message_type', 'alert');
    url.searchParams.set('severity', 'Extreme,Severe');

    let okResponse: Response | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await fetch(url.toString(), {
          headers: { 'User-Agent': USER_AGENT, Accept: 'application/geo+json' },
          signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) {
          if (attempt === 0 && isRetryableStatus(response.status)) {
            this.logger.debug(`NWS returned HTTP ${response.status}, retrying`);
            await new Promise((resolve) => setTimeout(resolve, RETRY_BACKOFF_MS));
            continue;
          }
          this.logger.warn(`NWS returned HTTP ${response.status}`);
          return [];
        }
        okResponse = response;
        break;
      } catch (err) {
        if (attempt === 0) {
          this.logger.debug(`NWS attempt 1 failed, retrying: ${err}`);
          await new Promise((resolve) => setTimeout(resolve, RETRY_BACKOFF_MS));
          continue;
        }
        this.logger.warn(`NWS fetch failed after 2 attempts: ${err}`);
        return [];
      }
    }

    if (!okResponse) {
      return [];
    }

    let data: NwsResponse;
    try {
      data = (await okResponse.json()) as NwsResponse;
    } catch (err) {
      this.logger.warn(`NWS response JSON parsing failed: ${err}`);
      return [];
    }

    try {
      return this.map(data);
    } catch (err) {
      this.logger.warn(`NWS response mapping failed: ${err}`);
      return [];
    }
  }

  private map(data: NwsResponse): ExternalSignal[] {
    if (!Array.isArray(data?.features)) {
      return [];
    }

    const out: ExternalSignal[] = [];
    for (const f of data.features) {
      try {
        if (!f || typeof f !== 'object') continue;
        const point = this.centroid(f.geometry);
        if (!point) continue; // zone-only or malformed alerts can't be placed
        const p = f.properties ?? {};
        const area = (p.areaDesc ?? '').split(';')[0]?.trim() ?? '';
        out.push({
          id: `nws-${f.id ?? p.id ?? p.event}-${area}`,
          domain: 'social',
          source: 'NOAA/NWS',
          title: area ? `${p.event ?? 'Weather Alert'} — ${area}` : (p.event ?? 'Weather Alert'),
          description: p.headline ?? p.event ?? 'Weather alert',
          timestamp: p.effective ?? p.sent ?? new Date().toISOString(),
          magnitude: SEVERITY_MAGNITUDE[p.severity ?? 'Unknown'] ?? 0.4,
          metadata: {
            coordinates: { latitude: point.lat, longitude: point.lng },
            nwsSeverity: p.severity ?? 'Unknown',
            nwsEvent: p.event,
            areaDesc: p.areaDesc,
          },
        });
      } catch {
        // Isolate malformed features so valid sibling alerts still survive.
        continue;
      }
    }

    // Prioritize higher severity, then more recent alerts before truncating.
    out.sort((a, b) => {
      if (b.magnitude !== a.magnitude) return b.magnitude - a.magnitude;
      return parseTimestampMs(b.timestamp) - parseTimestampMs(a.timestamp);
    });

    return out.slice(0, MAX_ALERTS);
  }

  private centroid(geom: NwsGeometry | null | undefined): { lat: number; lng: number } | null {
    if (!geom || typeof geom !== 'object') return null;
    let ring: unknown = null;
    if (geom.type === 'Polygon' && Array.isArray(geom.coordinates)) {
      ring = geom.coordinates[0] ?? null;
    } else if (geom.type === 'MultiPolygon' && Array.isArray(geom.coordinates)) {
      const firstPoly = geom.coordinates[0];
      ring = Array.isArray(firstPoly) ? (firstPoly[0] ?? null) : null;
    }
    if (!Array.isArray(ring) || ring.length === 0) return null;

    const validCoords: Array<[number, number]> = [];
    for (const coord of ring) {
      if (
        Array.isArray(coord) &&
        coord.length >= 2 &&
        typeof coord[0] === 'number' &&
        typeof coord[1] === 'number' &&
        Number.isFinite(coord[0]) &&
        Number.isFinite(coord[1])
      ) {
        validCoords.push([coord[0], coord[1]]);
      } else {
        return null;
      }
    }
    if (validCoords.length === 0) return null;

    // Exclude duplicated closing vertex in RFC 7946 closed LinearRings.
    const first = validCoords[0];
    const last = validCoords[validCoords.length - 1];
    const vertices =
      validCoords.length > 1 && first && last && first[0] === last[0] && first[1] === last[1]
        ? validCoords.slice(0, -1)
        : validCoords;

    let sx = 0;
    let sy = 0;
    for (const [lng, lat] of vertices) {
      sx += lng;
      sy += lat;
    }
    return { lng: sx / vertices.length, lat: sy / vertices.length };
  }
}

interface NwsResponse {
  features?: NwsFeature[];
}
interface NwsFeature {
  id?: string;
  geometry?: NwsGeometry | null;
  properties?: {
    id?: string;
    event?: string;
    headline?: string;
    severity?: string;
    areaDesc?: string;
    effective?: string;
    sent?: string;
  };
}
interface NwsGeometry {
  type?: string;
  coordinates?: unknown;
}
