import {
  isOngoingEventActive,
  resolveOngoingEventUntilMs,
  shouldAcceptEventRevision,
  type EventRevisionLike,
  type GlobeLayerDefinition,
  type GlobeObjectSelection,
} from '@veritas/shared/types';
import {
  GLOBAL_MAX_OVERLAY_OBJECTS,
  normalizeHeatCellLayerObjects,
  normalizePointLayerObjects,
  normalizePolygonLayerObjects,
  normalizePolylineLayerObjects,
  resolveLayerBudget,
} from './globe-layer-registry';

export interface WorldMapOverlayFilterState {
  categories: ReadonlySet<string>;
  severities: ReadonlySet<string>;
  cutoffMs: number;
  nowMs?: number;
  search: string;
}

interface EventLikeData {
  category?: unknown;
  severity?: unknown;
  timestamp?: unknown;
  metadata?: unknown;
  provenance?: { ingestedAt?: unknown } | null;
  expiresAt?: unknown;
  title?: unknown;
  location?: { label?: unknown } | null;
}

/**
 * True when an event started at/after `cutoffMs`, is actively ongoing
 * (`metadata.ongoing === true` with null/missing `endDate` and freshness deadline past
 * both `nowMs` and `cutoffMs`), or has a valid `metadata.endDate` overlapping `[cutoffMs, ∞)`.
 */
export function isEventActiveAtCutoff(
  event: {
    timestamp?: unknown;
    metadata?: unknown;
    provenance?: { ingestedAt?: unknown } | null;
    expiresAt?: unknown;
  },
  cutoffMs: number,
  nowMs = Date.now(),
): boolean {
  const ts = typeof event.timestamp === 'string' ? Date.parse(event.timestamp) : Number.NaN;
  if (!Number.isFinite(ts)) return false;
  if (ts >= cutoffMs) return true;
  if (event.metadata && typeof event.metadata === 'object' && !Array.isArray(event.metadata)) {
    const meta = event.metadata as Record<string, unknown>;
    if (meta['ongoing'] === true && (meta['endDate'] === null || meta['endDate'] === undefined)) {
      if (!isOngoingEventActive(event, nowMs)) return false;
      const untilMs = resolveOngoingEventUntilMs(event);
      return untilMs === null || untilMs > cutoffMs;
    }
    if (typeof meta['endDate'] === 'string') {
      const endMs = Date.parse(meta['endDate']);
      if (Number.isFinite(endMs) && endMs >= ts && endMs >= cutoffMs) {
        return true;
      }
    }
  }
  return false;
}

function isEventBackedNetworkLayer(layer: GlobeLayerDefinition): boolean {
  if (layer.kind !== 'points') return false;
  if (layer.id === 'netops-outages') return true;
  const points = Array.isArray(layer.points) ? layer.points : [];
  if (points.length === 0) return false;
  return points.some((pt) => {
    if (!pt || typeof pt !== 'object') return false;
    const data = pt.data as EventLikeData | undefined;
    return (
      Boolean(data) &&
      typeof data === 'object' &&
      data?.category === 'network' &&
      typeof data.severity === 'string' &&
      typeof data.timestamp === 'string'
    );
  });
}

/**
 * Apply the worldmap's active category, severity, time-range, and search filters
 * to event-backed network overlay layers (e.g. `netops-outages`) so overlays stay
 * synchronized with the sidebar and chip bar.
 */
export function applyFiltersToEventBackedLayer(
  layer: GlobeLayerDefinition,
  filters: WorldMapOverlayFilterState,
): GlobeLayerDefinition {
  if (!isEventBackedNetworkLayer(layer)) return layer;

  const hasArrayPoints = Array.isArray(layer.points);
  const rawPoints = hasArrayPoints ? layer.points : [];
  if (!filters.categories.has('network')) {
    return { ...layer, points: [], itemCount: 0 };
  }

  const q = filters.search.trim().toLowerCase();
  const filteredPoints = rawPoints.filter((pt) => {
    if (!pt || typeof pt !== 'object') return false;
    const data = (pt.data && typeof pt.data === 'object' ? pt.data : {}) as EventLikeData;
    const pointCategory = typeof data.category === 'string' ? data.category : 'network';
    if (!filters.categories.has(pointCategory)) {
      return false;
    }
    if (typeof data.severity !== 'string' || !filters.severities.has(data.severity)) {
      return false;
    }
    if (!isEventActiveAtCutoff(data, filters.cutoffMs, filters.nowMs)) {
      return false;
    }
    if (q) {
      const title = typeof data.title === 'string' ? data.title.toLowerCase() : '';
      const locLabel =
        data.location && typeof data.location.label === 'string'
          ? data.location.label.toLowerCase()
          : '';
      const pointLabel = typeof pt.label === 'string' ? pt.label.toLowerCase() : '';
      if (!title.includes(q) && !locLabel.includes(q) && !pointLabel.includes(q)) {
        return false;
      }
    }
    return true;
  });

  if (
    hasArrayPoints &&
    filteredPoints.length === rawPoints.length &&
    layer.itemCount === filteredPoints.length
  ) {
    return layer;
  }
  return { ...layer, points: filteredPoints, itemCount: filteredPoints.length };
}

/**
 * Reconcile event-backed network overlay points against fresher live SSE events
 * (e.g., an outage closure arriving before the next 60s overlay poll) so inspection
 * cards and time-range filters reflect the latest state immediately.
 */
export function reconcileEventBackedLayerWithEvents<
  T extends EventRevisionLike & {
    id: string;
    category?: string;
    title?: string;
    severity?: string;
    source?: string;
    location?: { lat: number; lng: number; label: string };
  },
>(
  layer: GlobeLayerDefinition,
  liveEvents: ReadonlyArray<T>,
  knownRevisions: ReadonlyArray<T> = [],
): GlobeLayerDefinition {
  if (
    !isEventBackedNetworkLayer(layer) ||
    (liveEvents.length === 0 && knownRevisions.length === 0) ||
    !Array.isArray(layer.points) ||
    layer.points.length === 0
  ) {
    return layer;
  }
  const liveById = new Map<string, T>();
  for (const ev of knownRevisions) {
    if (!ev || typeof ev.id !== 'string') continue;
    const prev = liveById.get(ev.id);
    if (!prev || shouldAcceptEventRevision(prev, ev, true)) {
      liveById.set(ev.id, ev);
    }
  }
  for (const ev of liveEvents) {
    if (!ev || typeof ev.id !== 'string') continue;
    const prev = liveById.get(ev.id);
    if (!prev || shouldAcceptEventRevision(prev, ev, true)) {
      liveById.set(ev.id, ev);
    }
  }
  if (liveById.size === 0) return layer;

  let changed = false;
  const nextPoints: typeof layer.points = [];
  for (const pt of layer.points) {
    if (!pt || typeof pt !== 'object') {
      nextPoints.push(pt);
      continue;
    }
    const liveEv = liveById.get(pt.id);
    if (!liveEv) {
      nextPoints.push(pt);
      continue;
    }
    const currentData =
      pt.data && typeof pt.data === 'object' ? (pt.data as EventLikeData) : undefined;
    if (
      !currentData ||
      currentData === liveEv ||
      !shouldAcceptEventRevision(currentData, liveEv, true)
    ) {
      nextPoints.push(pt);
      continue;
    }
    changed = true;
    if (typeof liveEv.category === 'string' && liveEv.category !== 'network') {
      continue;
    }
    const sourceLower = typeof liveEv.source === 'string' ? liveEv.source.toLowerCase() : '';
    const nextColor =
      liveEv.severity === 'critical'
        ? '#FF1744'
        : pt.color === '#FF1744'
          ? sourceLower.includes('cloudflare')
            ? '#FF9100'
            : sourceLower.includes('ripestat')
              ? '#00E5FF'
              : '#B388FF'
          : pt.color;
    const nextSize = liveEv.severity === 'critical' ? 1.4 : liveEv.severity === 'high' ? 1.1 : 0.85;
    nextPoints.push({
      ...pt,
      lat:
        typeof liveEv.location?.lat === 'number' && Number.isFinite(liveEv.location.lat)
          ? liveEv.location.lat
          : pt.lat,
      lng:
        typeof liveEv.location?.lng === 'number' && Number.isFinite(liveEv.location.lng)
          ? liveEv.location.lng
          : pt.lng,
      color: nextColor,
      size: nextSize,
      label: typeof liveEv.title === 'string' && liveEv.title.trim() ? liveEv.title : pt.label,
      data: liveEv,
    });
  }

  return changed ? { ...layer, points: nextPoints, itemCount: nextPoints.length } : layer;
}

/**
 * Upgrade base stream events with strictly newer revisions present in any
 * event-backed plugin overlay BEFORE severity/category/time/search filtering runs,
 * so filtering out a newer low-severity revision in an overlay never resurrects
 * a superseded stale base marker.
 */
export function reconcileEventsWithPluginLayers<T extends EventRevisionLike & { id: string }>(
  events: ReadonlyArray<T>,
  layers: ReadonlyArray<GlobeLayerDefinition>,
): T[] {
  if (events.length === 0 || layers.length === 0) return events as T[];
  const overlayById = new Map<string, EventLikeData>();
  for (const layer of layers) {
    if (!layer || !isEventBackedNetworkLayer(layer) || !Array.isArray(layer.points)) continue;
    for (const pt of layer.points) {
      if (!pt || typeof pt !== 'object' || typeof pt.id !== 'string') continue;
      if (!pt.data || typeof pt.data !== 'object') continue;
      const cand = pt.data as EventLikeData;
      const prev = overlayById.get(pt.id);
      if (!prev || shouldAcceptEventRevision(prev, cand, true)) {
        overlayById.set(pt.id, cand);
      }
    }
  }
  if (overlayById.size === 0) return events as T[];

  let changed = false;
  const next = events.map((ev) => {
    const overlayEv = overlayById.get(ev.id);
    if (!overlayEv) return ev;
    if (shouldAcceptEventRevision(ev, overlayEv, false)) {
      changed = true;
      return overlayEv as unknown as T;
    }
    return ev;
  });
  return changed ? next : (events as T[]);
}

/**
 * Compute the exact set of object IDs per layer that will be rendered under the
 * current FPS and global overlay object budgets, matching `EventGlobe.syncLayers`.
 */
export function collectRenderedOverlayObjectIds(
  layers: ReadonlyArray<GlobeLayerDefinition>,
  fpsScale = 1,
): Map<string, Set<string>> {
  const rendered = new Map<string, Set<string>>();
  let globalRemaining = GLOBAL_MAX_OVERLAY_OBJECTS;

  for (const layer of layers) {
    if (
      !layer ||
      typeof layer !== 'object' ||
      !layer.enabled ||
      layer.capability?.status !== 'available' ||
      globalRemaining <= 0
    ) {
      continue;
    }
    const budget = resolveLayerBudget(layer.kind, layer.budget, fpsScale);
    const layerMaxObjects = Math.max(0, Math.min(budget.maxObjects, globalRemaining));
    if (layerMaxObjects <= 0) continue;

    if (layer.kind === 'points') {
      const { items } = normalizePointLayerObjects(
        Array.isArray(layer.points) ? layer.points : [],
        layerMaxObjects,
        layer.accentColor,
      );
      rendered.set(layer.id, new Set(items.map((item) => item.id)));
      globalRemaining -= items.length;
    } else if (layer.kind === 'polylines') {
      const { items } = normalizePolylineLayerObjects(
        Array.isArray(layer.polylines) ? layer.polylines : [],
        layerMaxObjects,
        budget.maxVertices,
        layer.accentColor,
      );
      rendered.set(layer.id, new Set(items.map((item) => item.id)));
      globalRemaining -= items.length;
    } else if (layer.kind === 'polygons') {
      const { items } = normalizePolygonLayerObjects(
        Array.isArray(layer.polygons) ? layer.polygons : [],
        layerMaxObjects,
        budget.maxVertices,
        layer.accentColor,
      );
      rendered.set(layer.id, new Set(items.map((item) => item.id)));
      globalRemaining -= items.length;
    } else if (layer.kind === 'heat-cells') {
      const { items } = normalizeHeatCellLayerObjects(
        Array.isArray(layer.heatCells) ? layer.heatCells : [],
        layerMaxObjects,
        layer.accentColor,
      );
      rendered.set(layer.id, new Set(items.map((item) => item.id)));
      globalRemaining -= items.length;
    }
  }

  return rendered;
}

/**
 * Rebind a selected overlay object snapshot to the latest matching object inside
 * its live layer definition so inspection cards refresh on poll updates.
 */
export function resolveLiveObjectSelection(
  selection: GlobeObjectSelection,
  layer: GlobeLayerDefinition | undefined,
): GlobeObjectSelection {
  if (!layer) return selection;
  if (layer.kind === 'points') {
    const rawPoints = Array.isArray(layer.points) ? layer.points : [];
    const { items } = normalizePointLayerObjects(rawPoints, rawPoints.length, layer.accentColor);
    const pt = items.find((p) => p.id === selection.objectId);
    if (!pt) return selection;
    return {
      ...selection,
      layerName: layer.name,
      label: pt.label,
      lat: pt.lat,
      lng: pt.lng,
      accentColor: pt.color,
      data: pt.data,
    };
  }
  if (layer.kind === 'polylines') {
    const rawLines = Array.isArray(layer.polylines) ? layer.polylines : [];
    const { items } = normalizePolylineLayerObjects(
      rawLines,
      rawLines.length,
      0,
      layer.accentColor,
    );
    const line = items.find((p) => p.id === selection.objectId);
    if (!line) return selection;
    return {
      ...selection,
      layerName: layer.name,
      label: line.label,
      lat: line.midLat,
      lng: line.midLng,
      accentColor: line.color,
      data: line.data,
    };
  }
  if (layer.kind === 'polygons') {
    const rawPolys = Array.isArray(layer.polygons) ? layer.polygons : [];
    const { items } = normalizePolygonLayerObjects(rawPolys, rawPolys.length, 0, layer.accentColor);
    const poly = items.find((p) => p.id === selection.objectId);
    if (!poly) return selection;
    const rawPoly = rawPolys.find((p) => p && p.id === selection.objectId);
    const hasStroke = typeof rawPoly?.strokeColor === 'string' && rawPoly.strokeColor.length > 0;
    return {
      ...selection,
      layerName: layer.name,
      label: poly.label,
      lat: poly.centerLat,
      lng: poly.centerLng,
      accentColor: hasStroke ? poly.strokeColor : poly.fillColor,
      data: poly.data,
    };
  }
  if (layer.kind === 'heat-cells') {
    const rawCells = Array.isArray(layer.heatCells) ? layer.heatCells : [];
    const { items } = normalizeHeatCellLayerObjects(rawCells, rawCells.length, layer.accentColor);
    const cell = items.find((c) => c.id === selection.objectId);
    if (!cell) return selection;
    return {
      ...selection,
      layerName: layer.name,
      label: cell.label,
      lat: cell.lat,
      lng: cell.lng,
      accentColor: cell.color,
      data: cell.data,
    };
  }
  return selection;
}

/**
 * Rebind a selected base/ticker event snapshot to the latest matching revision
 * across `knownRevisions` and `reconciledEvents` (preserving terminal closures
 * even after the event is evicted from the bounded display list).
 */
export function resolveLiveEventSelection<T extends EventRevisionLike & { id: string }>(
  selected: T | null,
  reconciledEvents: ReadonlyArray<T>,
  knownRevisions: ReadonlyArray<T> = [],
): T | null {
  if (!selected) return null;
  let best: T = selected;
  for (const rev of knownRevisions) {
    if (!rev || rev.id !== selected.id) continue;
    if (shouldAcceptEventRevision(best, rev, true)) {
      best = rev;
    }
  }
  for (const ev of reconciledEvents) {
    if (!ev || ev.id !== selected.id) continue;
    if (shouldAcceptEventRevision(best, ev, true)) {
      best = ev;
    }
  }
  return best;
}

/**
 * Exclude base globe events whose IDs will actually be drawn by an active, available
 * overlay layer under the current FPS/global object budgets, so no marker renders twice
 * and budget-truncated overlay points fall back to the base globe layer instead of disappearing.
 */
export function excludeOverlayOwnedEvents<T extends { id: string }>(
  events: ReadonlyArray<T>,
  layers: ReadonlyArray<GlobeLayerDefinition>,
  fpsScale = 1,
): T[] {
  const renderedByLayer = collectRenderedOverlayObjectIds(layers, fpsScale);
  const ownedIds = new Set<string>();
  const overlayDataById = new Map<string, EventLikeData>();

  for (const layer of layers) {
    if (layer.kind !== 'points' || layer.id === 'maritime-vessels') continue;
    const ids = renderedByLayer.get(layer.id);
    if (!ids) continue;
    const rawPoints = Array.isArray(layer.points) ? layer.points : [];
    for (const pt of rawPoints) {
      if (!pt || !ids.has(pt.id)) continue;
      if (pt.data && typeof pt.data === 'object') {
        overlayDataById.set(pt.id, pt.data as EventLikeData);
      }
    }
    for (const id of ids) {
      ownedIds.add(id);
    }
  }

  if (ownedIds.size === 0) return events as T[];
  return events.filter((ev) => {
    if (!ownedIds.has(ev.id)) return true;
    const overlayData = overlayDataById.get(ev.id);
    if (overlayData && shouldAcceptEventRevision(overlayData, ev as EventRevisionLike, false)) {
      return true;
    }
    return false;
  });
}
