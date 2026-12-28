import type { VesselClass, VesselRecord } from './api';

export const MAX_VESSEL_MARKERS = 500;
export const VESSEL_ALTITUDE = 0.012;
export const VESSEL_PICK_RADIUS_PX = 12;

export interface ProjectedVesselCandidate {
  vessel: VesselRecord;
  sx: number;
  sy: number;
  ndcZ: number;
  facingDot: number;
}

/**
 * Scales vessel markers with camera surface distance so they remain legible
 * when zoomed out and shrink cleanly inside tight chokepoints when zoomed in.
 */
export function computeVesselMarkerScale(cameraDistance: number, globeRadius = 100): number {
  if (!Number.isFinite(cameraDistance)) return 0.85;
  const surfaceDist = Math.max(20, cameraDistance - globeRadius);
  return Math.max(0.18, Math.min(1.35, (surfaceDist / 240) * 0.85));
}

/**
 * Picks the front-facing vessel whose projected screen center is closest to
 * the pointer within maxRadiusPx (tie-breaking on facing dot, then depth).
 */
export function pickNearestFrontFacingVessel(
  candidates: readonly ProjectedVesselCandidate[],
  clickX: number,
  clickY: number,
  maxRadiusPx = VESSEL_PICK_RADIUS_PX,
): VesselRecord | null {
  let best: ProjectedVesselCandidate | null = null;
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

  return best ? best.vessel : null;
}

export const VESSEL_COLORS: Record<VesselClass, string> = {
  cargo: '#00E5FF',
  tanker: '#FFB300',
  other: '#94A3B8',
};

export const VESSEL_HEX_COLORS: Record<VesselClass, number> = {
  cargo: 0x00e5ff,
  tanker: 0xffb300,
  other: 0x94a3b8,
};

export type Vec3Tuple = [number, number, number];

export interface NormalizedVesselMarker {
  record: VesselRecord;
  lat: number;
  lng: number;
  shipClass: VesselClass;
  hasHeading: boolean;
  cog: number | undefined;
}

export interface VesselOrientationBasis {
  right: Vec3Tuple;
  forward: Vec3Tuple;
  up: Vec3Tuple;
}

/** AIS reports COG = 360 when course over ground is unavailable. */
export function hasValidCourse(cog: number | undefined): cog is number {
  return typeof cog === 'number' && Number.isFinite(cog) && cog >= 0 && cog < 360;
}

/** AIS reports SOG = 102.3 when speed over ground is unavailable. */
export function hasValidSpeed(sog: number | undefined): sog is number {
  return typeof sog === 'number' && Number.isFinite(sog) && sog >= 0 && sog < 102.3;
}

export function normalizeVesselsForGlobe(
  vessels: readonly VesselRecord[],
  cap = MAX_VESSEL_MARKERS,
): NormalizedVesselMarker[] {
  const safeCap = Math.max(0, Math.floor(cap));
  const out: NormalizedVesselMarker[] = [];
  for (const record of vessels) {
    if (out.length >= safeCap) break;
    if (
      !Number.isFinite(record.lat) ||
      !Number.isFinite(record.lng) ||
      record.lat < -90 ||
      record.lat > 90 ||
      record.lng < -180 ||
      record.lng > 180
    ) {
      continue;
    }
    const validCog = hasValidCourse(record.cog);
    out.push({
      record,
      lat: record.lat,
      lng: record.lng,
      shipClass: record.shipClass,
      hasHeading: validCog,
      cog: validCog ? record.cog : undefined,
    });
  }
  return out;
}

function cross(a: Vec3Tuple, b: Vec3Tuple): Vec3Tuple {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function normalize(v: Vec3Tuple): Vec3Tuple {
  const mag = Math.hypot(v[0], v[1], v[2]);
  if (mag === 0) return [0, 0, 0];
  return [v[0] / mag, v[1] / mag, v[2] / mag];
}

/**
 * Right-handed orthonormal tangent frame aligned with three-globe's
 * polar2Cartesian(lat, lng) convention:
 *   x = r * cos(lat) * sin(lng)
 *   y = r * sin(lat)
 *   z = r * cos(lat) * cos(lng)
 * Maps local +X -> right, +Y -> forward (along COG clockwise from North), +Z -> up.
 */
export function computeVesselOrientationBasis(
  lat: number,
  lng: number,
  cogDeg?: number,
): VesselOrientationBasis {
  const latRad = (lat * Math.PI) / 180;
  const lngRad = (lng * Math.PI) / 180;
  const sinLat = Math.sin(latRad);
  const cosLat = Math.cos(latRad);
  const sinLng = Math.sin(lngRad);
  const cosLng = Math.cos(lngRad);

  const up: Vec3Tuple = [cosLat * sinLng, sinLat, cosLat * cosLng];
  const north: Vec3Tuple = [-sinLat * sinLng, cosLat, -sinLat * cosLng];
  const east: Vec3Tuple = [cosLng, 0, -sinLng];

  if (hasValidCourse(cogDeg)) {
    const h = (cogDeg * Math.PI) / 180;
    const cosH = Math.cos(h);
    const sinH = Math.sin(h);
    const forward = normalize([
      north[0] * cosH + east[0] * sinH,
      north[1] * cosH + east[1] * sinH,
      north[2] * cosH + east[2] * sinH,
    ]);
    const right = normalize(cross(forward, up));
    return { right, forward, up };
  }

  return { right: east, forward: north, up };
}
