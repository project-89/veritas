import type {
  GlobeHeatCellObject,
  GlobeLayerBudget,
  GlobeLayerDefinition,
  GlobeLayerGeometryKind,
  GlobeObjectInspection,
  GlobeObjectSelection,
  GlobePointObject,
  GlobePolygonObject,
  GlobePolylineObject,
} from '@veritas/shared/types';
import type { SystemCapabilities, VesselRecord } from './api';
import {
  hasValidCourse,
  MAX_VESSEL_MARKERS,
  VESSEL_ALTITUDE,
  VESSEL_COLORS,
  VESSEL_PICK_RADIUS_PX,
} from './vessel-globe-math';

export const GLOBAL_MAX_OVERLAY_OBJECTS = 2000;

export const DEFAULT_LAYER_BUDGETS: Record<GlobeLayerGeometryKind, Required<GlobeLayerBudget>> = {
  points: { maxObjects: 500, maxVertices: 0, minFps: 30 },
  polylines: { maxObjects: 250, maxVertices: 8000, minFps: 30 },
  polygons: { maxObjects: 200, maxVertices: 6000, minFps: 30 },
  'heat-cells': { maxObjects: 400, maxVertices: 0, minFps: 30 },
};

const VALID_GEOMETRY_KINDS = new Set<GlobeLayerGeometryKind>([
  'points',
  'polylines',
  'polygons',
  'heat-cells',
]);

export interface ProjectedObjectCandidate {
  selection: GlobeObjectSelection;
  sx: number;
  sy: number;
  ndcZ: number;
  facingDot: number;
}

export interface NormalizedPointObject {
  id: string;
  lat: number;
  lng: number;
  altitude: number;
  color: string;
  hasHeading: boolean;
  headingDeg: number | undefined;
  size: number;
  label: string;
  data: unknown;
}

export interface NormalizedPolylineObject {
  id: string;
  coordinates: Array<[number, number]>;
  midLat: number;
  midLng: number;
  altitude: number;
  color: string;
  opacity: number;
  label: string;
  data: unknown;
}

export interface NormalizedPolygonObject {
  id: string;
  ring: Array<[number, number]>;
  centerLat: number;
  centerLng: number;
  altitude: number;
  strokeColor: string;
  fillColor: string;
  fillOpacity: number;
  label: string;
  data: unknown;
}

export interface NormalizedHeatCellObject {
  id: string;
  lat: number;
  lng: number;
  cellDeg: number;
  intensity: number;
  altitude: number;
  color: string;
  opacity: number;
  label: string;
  data: unknown;
}

function isValidLatLng(lat: unknown, lng: unknown): lat is number {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

function clampUnit(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(1, value));
}

export function resolveLayerBudget(
  kind: GlobeLayerGeometryKind,
  override?: Partial<GlobeLayerBudget>,
  fpsScale = 1,
): Required<GlobeLayerBudget> {
  const base = DEFAULT_LAYER_BUDGETS[kind];
  const safeScale = Number.isFinite(fpsScale) ? Math.max(0.1, Math.min(1, fpsScale)) : 1;
  const rawMaxObjects =
    typeof override?.maxObjects === 'number' && Number.isFinite(override.maxObjects) && override.maxObjects > 0
      ? Math.floor(override.maxObjects)
      : base.maxObjects;
  const maxObjects = Math.max(1, Math.floor(rawMaxObjects * safeScale));

  const rawMaxVertices =
    typeof override?.maxVertices === 'number' && Number.isFinite(override.maxVertices) && override.maxVertices >= 0
      ? Math.floor(override.maxVertices)
      : base.maxVertices;
  const maxVertices =
    rawMaxVertices === 0 ? 0 : Math.max(3, Math.floor(rawMaxVertices * safeScale));

  const minFps =
    typeof override?.minFps === 'number' && Number.isFinite(override.minFps) && override.minFps > 0
      ? override.minFps
      : base.minFps;

  return { maxObjects, maxVertices, minFps };
}

export function normalizePointLayerObjects(
  items: ReadonlyArray<GlobePointObject>,
  maxObjects: number,
  fallbackColor: string,
): { items: NormalizedPointObject[]; truncated: boolean } {
  if (!Array.isArray(items)) return { items: [], truncated: false };
  const safeCap = Math.max(0, Math.floor(maxObjects));
  const out: NormalizedPointObject[] = [];
  let truncated = false;

  for (const raw of items) {
    if (!raw || !isValidLatLng(raw.lat, raw.lng)) continue;
    if (out.length >= safeCap) {
      truncated = true;
      break;
    }
    const validHeading = hasValidCourse(raw.headingDeg);
    out.push({
      id: raw.id,
      lat: raw.lat,
      lng: raw.lng,
      altitude:
        typeof raw.altitude === 'number' && Number.isFinite(raw.altitude)
          ? raw.altitude
          : 0.012,
      color: typeof raw.color === 'string' && raw.color ? raw.color : fallbackColor,
      hasHeading: validHeading,
      headingDeg: validHeading ? raw.headingDeg : undefined,
      size: typeof raw.size === 'number' && Number.isFinite(raw.size) && raw.size > 0 ? raw.size : 1,
      label: raw.label?.trim() || raw.id,
      data: raw.data,
    });
  }

  return { items: out, truncated };
}

export function normalizePolylineLayerObjects(
  items: ReadonlyArray<GlobePolylineObject>,
  maxObjects: number,
  maxVertices: number,
  fallbackColor: string,
): { items: NormalizedPolylineObject[]; truncated: boolean } {
  if (!Array.isArray(items)) return { items: [], truncated: false };
  const safeObjCap = Math.max(0, Math.floor(maxObjects));
  const safeVertCap = maxVertices > 0 ? Math.floor(maxVertices) : Number.POSITIVE_INFINITY;
  const out: NormalizedPolylineObject[] = [];
  let vertexCount = 0;
  let truncated = false;

  for (const raw of items) {
    if (!raw || !Array.isArray(raw.coordinates)) continue;
    const validCoords: Array<[number, number]> = [];
    for (const coord of raw.coordinates) {
      if (Array.isArray(coord) && isValidLatLng(coord[0], coord[1])) {
        validCoords.push([coord[0], coord[1]]);
      }
    }
    if (validCoords.length < 2) continue;
    if (out.length >= safeObjCap || vertexCount + validCoords.length > safeVertCap) {
      truncated = true;
      break;
    }
    vertexCount += validCoords.length;
    const mid = validCoords[Math.floor(validCoords.length / 2)]!;
    out.push({
      id: raw.id,
      coordinates: validCoords,
      midLat: mid[0],
      midLng: mid[1],
      altitude:
        typeof raw.altitude === 'number' && Number.isFinite(raw.altitude)
          ? raw.altitude
          : 0.011,
      color: typeof raw.color === 'string' && raw.color ? raw.color : fallbackColor,
      opacity: clampUnit(raw.opacity ?? 0.85, 0.85),
      label: raw.label?.trim() || raw.id,
      data: raw.data,
    });
  }

  return { items: out, truncated };
}

export function normalizePolygonLayerObjects(
  items: ReadonlyArray<GlobePolygonObject>,
  maxObjects: number,
  maxVertices: number,
  fallbackColor: string,
): { items: NormalizedPolygonObject[]; truncated: boolean } {
  if (!Array.isArray(items)) return { items: [], truncated: false };
  const safeObjCap = Math.max(0, Math.floor(maxObjects));
  const safeVertCap = maxVertices > 0 ? Math.floor(maxVertices) : Number.POSITIVE_INFINITY;
  const out: NormalizedPolygonObject[] = [];
  let vertexCount = 0;
  let truncated = false;

  for (const raw of items) {
    if (!raw || !Array.isArray(raw.ring)) continue;
    const validRing: Array<[number, number]> = [];
    for (const coord of raw.ring) {
      if (Array.isArray(coord) && isValidLatLng(coord[0], coord[1])) {
        validRing.push([coord[0], coord[1]]);
      }
    }
    if (validRing.length < 3) continue;
    if (out.length >= safeObjCap || vertexCount + validRing.length > safeVertCap) {
      truncated = true;
      break;
    }
    vertexCount += validRing.length;
    let sumLat = 0;
    let sumLng = 0;
    for (const [lat, lng] of validRing) {
      sumLat += lat;
      sumLng += lng;
    }
    out.push({
      id: raw.id,
      ring: validRing,
      centerLat: sumLat / validRing.length,
      centerLng: sumLng / validRing.length,
      altitude:
        typeof raw.altitude === 'number' && Number.isFinite(raw.altitude)
          ? raw.altitude
          : 0.009,
      strokeColor:
        typeof raw.strokeColor === 'string' && raw.strokeColor ? raw.strokeColor : fallbackColor,
      fillColor:
        typeof raw.fillColor === 'string' && raw.fillColor ? raw.fillColor : fallbackColor,
      fillOpacity: clampUnit(raw.fillOpacity ?? 0.2, 0.2),
      label: raw.label?.trim() || raw.id,
      data: raw.data,
    });
  }

  return { items: out, truncated };
}

export function normalizeHeatCellLayerObjects(
  items: ReadonlyArray<GlobeHeatCellObject>,
  maxObjects: number,
  fallbackColor: string,
): { items: NormalizedHeatCellObject[]; truncated: boolean } {
  if (!Array.isArray(items)) return { items: [], truncated: false };
  const safeCap = Math.max(0, Math.floor(maxObjects));
  const out: NormalizedHeatCellObject[] = [];
  let truncated = false;

  for (const raw of items) {
    if (!raw || !isValidLatLng(raw.lat, raw.lng)) continue;
    if (typeof raw.cellDeg !== 'number' || !Number.isFinite(raw.cellDeg)) continue;
    if (typeof raw.intensity !== 'number' || !Number.isFinite(raw.intensity)) continue;
    if (out.length >= safeCap) {
      truncated = true;
      break;
    }
    const cellDeg = Math.max(0.25, Math.min(15, raw.cellDeg));
    const intensity = clampUnit(raw.intensity, 0);
    const opacity = 0.15 + intensity * 0.7;
    out.push({
      id: raw.id,
      lat: raw.lat,
      lng: raw.lng,
      cellDeg,
      intensity,
      altitude:
        typeof raw.altitude === 'number' && Number.isFinite(raw.altitude)
          ? raw.altitude
          : 0.008,
      color: typeof raw.color === 'string' && raw.color ? raw.color : fallbackColor,
      opacity,
      label: raw.label?.trim() || raw.id,
      data: raw.data,
    });
  }

  return { items: out, truncated };
}

export interface FpsBudgetController {
  recordFrame: (deltaMs: number) => { fps: number; scale: number; changed: boolean };
  getScale: () => number;
  getFps: () => number;
}

const FPS_SAMPLE_WINDOW = 20;
const FPS_MIN_SAMPLES = 10;

export function createFpsBudgetController(minFps = 30): FpsBudgetController {
  const safeMinFps = Number.isFinite(minFps) && minFps > 0 ? minFps : 30;
  const samples: number[] = [];
  let scale = 1;
  let lastFps = 60;

  return {
    recordFrame(deltaMs: number) {
      const clamped = Number.isFinite(deltaMs) ? Math.max(1, Math.min(500, deltaMs)) : 16.67;
      samples.push(clamped);
      if (samples.length > FPS_SAMPLE_WINDOW) {
        samples.shift();
      }
      const totalMs = samples.reduce((acc, v) => acc + v, 0);
      lastFps = totalMs > 0 ? Math.round((samples.length * 1000) / totalMs) : 60;

      if (samples.length < FPS_MIN_SAMPLES) {
        return { fps: lastFps, scale, changed: false };
      }

      let nextScale = scale;
      if (lastFps < safeMinFps * 0.67) {
        nextScale = 0.3;
      } else if (lastFps < safeMinFps) {
        nextScale = Math.min(scale, 0.6);
      } else if (lastFps >= safeMinFps + 5) {
        if (scale < 0.6) nextScale = 0.6;
        else nextScale = 1;
      }

      const changed = nextScale !== scale;
      scale = nextScale;
      return { fps: lastFps, scale, changed };
    },
    getScale: () => scale,
    getFps: () => lastFps,
  };
}

export function pickNearestFrontFacingObject(
  candidates: ReadonlyArray<ProjectedObjectCandidate>,
  clickX: number,
  clickY: number,
  maxRadiusPx = VESSEL_PICK_RADIUS_PX,
): GlobeObjectSelection | null {
  let best: ProjectedObjectCandidate | null = null;
  let bestDist = maxRadiusPx;

  for (const c of candidates) {
    if (c.facingDot <= 0 || c.ndcZ < -1 || c.ndcZ > 1) continue;
    if (!Number.isFinite(c.sx) || !Number.isFinite(c.sy)) continue;
    const dist = Math.hypot(c.sx - clickX, c.sy - clickY);
    if (dist > maxRadiusPx) continue;
    if (
      !best ||
      dist < bestDist - 1e-6 ||
      (Math.abs(dist - bestDist) <= 1e-6 &&
        (c.facingDot > best.facingDot ||
          (c.facingDot === best.facingDot && c.ndcZ < best.ndcZ)))
    ) {
      best = c;
      bestDist = dist;
    }
  }

  return best ? best.selection : null;
}

export function formatLayerFreshness(
  updatedAt: number | null | undefined,
  nowMs = Date.now(),
): string {
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt <= 0) {
    return '—';
  }
  const diffSec = Math.max(0, Math.floor((nowMs - updatedAt) / 1000));
  if (diffSec < 60) return 'LIVE';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return 'STALE';
}

export function derivePluginUnavailableLayers(
  capabilities: SystemCapabilities | null | undefined,
): GlobeLayerDefinition[] {
  const plugins = capabilities?.plugins;
  if (!plugins || typeof plugins !== 'object') return [];

  const layers: GlobeLayerDefinition[] = [];
  for (const entry of Object.values(plugins)) {
    const meta = entry?.metadata;
    if (!meta || typeof meta !== 'object') continue;
    const layerMeta = meta['globeLayer'];
    if (!layerMeta || typeof layerMeta !== 'object' || Array.isArray(layerMeta)) continue;
    const rec = layerMeta as Record<string, unknown>;
    const id = typeof rec['id'] === 'string' ? rec['id'].trim() : '';
    const name = typeof rec['name'] === 'string' ? rec['name'].trim() : '';
    const rawKind = rec['kind'];
    if (!id || !name || typeof rawKind !== 'string') continue;
    if (!VALID_GEOMETRY_KINDS.has(rawKind as GlobeLayerGeometryKind)) continue;

    const accentColor =
      typeof rec['accentColor'] === 'string' && rec['accentColor'].trim()
        ? rec['accentColor'].trim()
        : '#94A3B8';
    const description =
      typeof rec['description'] === 'string' && rec['description'].trim()
        ? rec['description'].trim()
        : undefined;
    const missingEnv = Array.isArray(entry.missingEnv)
      ? entry.missingEnv.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : undefined;

    layers.push({
      id,
      name,
      description,
      kind: rawKind as GlobeLayerGeometryKind,
      accentColor,
      enabled: false,
      capability: {
        status: entry.available
          ? 'available'
          : entry.status === 'degraded'
            ? 'error'
            : 'unavailable',
        source: entry.source,
        missingEnv,
        pluginId: entry.pluginId,
        detail: entry.detail,
      },
      itemCount: 0,
    });
  }

  return layers;
}

export function createMaritimeVesselsLayerDefinition(params: {
  vessels: ReadonlyArray<VesselRecord>;
  maritimeStatus: 'loading' | 'available' | 'unavailable' | 'error';
  maritimeSource: string;
  showVessels: boolean;
  vesselsCapped?: boolean;
  vesselsLoading?: boolean;
  vesselsError?: string | null;
  updatedAt?: number | null;
}): GlobeLayerDefinition<VesselRecord> {
  const {
    vessels,
    maritimeStatus,
    maritimeSource,
    showVessels,
    vesselsCapped = false,
    vesselsLoading = false,
    vesselsError = null,
    updatedAt = null,
  } = params;

  const points: GlobePointObject[] = vessels.map((v) => ({
    id: String(v.mmsi),
    lat: v.lat,
    lng: v.lng,
    altitude: VESSEL_ALTITUDE,
    color: VESSEL_COLORS[v.shipClass] ?? VESSEL_COLORS.other,
    headingDeg: v.cog,
    size: 1,
    label: v.name?.trim() || `MMSI ${v.mmsi}`,
    data: v,
  }));

  return {
    id: 'maritime-vessels',
    name: 'Maritime Vessels',
    shortLabel: 'VESSELS',
    description: 'Live AIS commercial cargo and tanker positions across chokepoints.',
    kind: 'points',
    accentColor: VESSEL_COLORS.cargo,
    enabled: maritimeStatus === 'available' && showVessels,
    loading: vesselsLoading,
    capped: vesselsCapped,
    error: vesselsError,
    updatedAt,
    legend: [
      { label: 'Cargo', color: VESSEL_COLORS.cargo },
      { label: 'Tanker', color: VESSEL_COLORS.tanker },
    ],
    budget: { maxObjects: MAX_VESSEL_MARKERS, minFps: 30 },
    capability: {
      status: maritimeStatus,
      source: maritimeSource,
      missingEnv: maritimeStatus === 'unavailable' ? ['AISSTREAM_API_KEY'] : undefined,
      detail:
        maritimeStatus === 'unavailable'
          ? 'Configure AISSTREAM_API_KEY to enable live AIS telemetry.'
          : maritimeStatus === 'error'
            ? 'Capability check failed — click retry.'
            : undefined,
    },
    points,
    itemCount: vessels.length,
  };
}

export function buildDefaultObjectInspection(
  selection: GlobeObjectSelection,
  layer?: GlobeLayerDefinition,
): GlobeObjectInspection {
  if (layer?.formatInspection) {
    return layer.formatInspection(selection);
  }
  const fields: Array<{ label: string; value: string }> = [
    { label: 'Layer', value: selection.layerName },
    { label: 'Geometry', value: selection.kind },
    { label: 'Object ID', value: selection.objectId },
  ];
  if (layer?.capability.source) {
    fields.push({ label: 'Source', value: layer.capability.source });
  }
  if (selection.data && typeof selection.data === 'object' && !Array.isArray(selection.data)) {
    for (const [k, v] of Object.entries(selection.data as Record<string, unknown>)) {
      if (v === null || v === undefined || v === '') continue;
      if (typeof v === 'object') continue;
      fields.push({ label: k, value: String(v) });
      if (fields.length >= 12) break;
    }
  }
  return {
    title: selection.label,
    subtitle: selection.layerName,
    categoryLabel: selection.kind.toUpperCase(),
    accentColor: selection.accentColor,
    coordinates: { lat: selection.lat, lng: selection.lng },
    updatedAt: layer?.updatedAt ?? null,
    fields,
  };
}
