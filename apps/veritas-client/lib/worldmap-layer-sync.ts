import type { GlobeLayerDefinition, GlobeObjectSelection } from '@veritas/shared/types';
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
  search: string;
}

interface EventLikeData {
  category?: unknown;
  severity?: unknown;
  timestamp?: unknown;
  title?: unknown;
  location?: { label?: unknown } | null;
}

function isEventBackedNetworkLayer(layer: GlobeLayerDefinition): boolean {
  if (layer.kind !== 'points') return false;
  if (layer.id === 'netops-outages') return true;
  const points = layer.points ?? [];
  if (points.length === 0) return false;
  return points.some((pt) => {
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

  const rawPoints = layer.points ?? [];
  if (!filters.categories.has('network')) {
    return { ...layer, points: [], itemCount: 0 };
  }

  const q = filters.search.trim().toLowerCase();
  const filteredPoints = rawPoints.filter((pt) => {
    const data = (pt.data ?? {}) as EventLikeData;
    if (typeof data.severity === 'string' && !filters.severities.has(data.severity)) {
      return false;
    }
    if (typeof data.timestamp === 'string') {
      const ts = Date.parse(data.timestamp);
      if (Number.isFinite(ts) && ts < filters.cutoffMs) {
        return false;
      }
    }
    if (q) {
      const title = typeof data.title === 'string' ? data.title.toLowerCase() : '';
      const locLabel =
        data.location && typeof data.location.label === 'string'
          ? data.location.label.toLowerCase()
          : '';
      const pointLabel = pt.label.toLowerCase();
      if (!title.includes(q) && !locLabel.includes(q) && !pointLabel.includes(q)) {
        return false;
      }
    }
    return true;
  });

  if (filteredPoints.length === rawPoints.length) return layer;
  return { ...layer, points: filteredPoints, itemCount: filteredPoints.length };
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
    if (!layer.enabled || layer.capability.status !== 'available' || globalRemaining <= 0) {
      continue;
    }
    const budget = resolveLayerBudget(layer.kind, layer.budget, fpsScale);
    const layerMaxObjects = Math.max(0, Math.min(budget.maxObjects, globalRemaining));
    if (layerMaxObjects <= 0) continue;

    if (layer.kind === 'points') {
      const { items } = normalizePointLayerObjects(
        layer.points ?? [],
        layerMaxObjects,
        layer.accentColor,
      );
      rendered.set(layer.id, new Set(items.map((item) => item.id)));
      globalRemaining -= items.length;
    } else if (layer.kind === 'polylines') {
      const { items } = normalizePolylineLayerObjects(
        layer.polylines ?? [],
        layerMaxObjects,
        budget.maxVertices,
        layer.accentColor,
      );
      rendered.set(layer.id, new Set(items.map((item) => item.id)));
      globalRemaining -= items.length;
    } else if (layer.kind === 'polygons') {
      const { items } = normalizePolygonLayerObjects(
        layer.polygons ?? [],
        layerMaxObjects,
        budget.maxVertices,
        layer.accentColor,
      );
      rendered.set(layer.id, new Set(items.map((item) => item.id)));
      globalRemaining -= items.length;
    } else if (layer.kind === 'heat-cells') {
      const { items } = normalizeHeatCellLayerObjects(
        layer.heatCells ?? [],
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
    const pt = (layer.points ?? []).find((p) => p.id === selection.objectId);
    if (!pt) return selection;
    return {
      ...selection,
      layerName: layer.name,
      label: pt.label?.trim() || pt.id,
      lat: pt.lat,
      lng: pt.lng,
      accentColor: pt.color || layer.accentColor,
      data: pt.data,
    };
  }
  if (layer.kind === 'polylines') {
    const line = (layer.polylines ?? []).find((p) => p.id === selection.objectId);
    if (!line) return selection;
    const mid = line.coordinates[Math.floor(line.coordinates.length / 2)];
    return {
      ...selection,
      layerName: layer.name,
      label: line.label?.trim() || line.id,
      ...(mid ? { lat: mid[0], lng: mid[1] } : {}),
      accentColor: line.color || layer.accentColor,
      data: line.data,
    };
  }
  if (layer.kind === 'polygons') {
    const poly = (layer.polygons ?? []).find((p) => p.id === selection.objectId);
    if (!poly) return selection;
    const len = poly.ring.length;
    const center =
      len > 0
        ? {
            lat: poly.ring.reduce((sum, c) => sum + c[0], 0) / len,
            lng: poly.ring.reduce((sum, c) => sum + c[1], 0) / len,
          }
        : null;
    return {
      ...selection,
      layerName: layer.name,
      label: poly.label?.trim() || poly.id,
      ...(center ? center : {}),
      accentColor: poly.strokeColor || poly.fillColor || layer.accentColor,
      data: poly.data,
    };
  }
  if (layer.kind === 'heat-cells') {
    const cell = (layer.heatCells ?? []).find((c) => c.id === selection.objectId);
    if (!cell) return selection;
    return {
      ...selection,
      layerName: layer.name,
      label: cell.label?.trim() || cell.id,
      lat: cell.lat,
      lng: cell.lng,
      accentColor: cell.color || layer.accentColor,
      data: cell.data,
    };
  }
  return selection;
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

  for (const layer of layers) {
    if (layer.kind !== 'points' || layer.id === 'maritime-vessels') continue;
    const ids = renderedByLayer.get(layer.id);
    if (!ids) continue;
    for (const id of ids) {
      ownedIds.add(id);
    }
  }

  if (ownedIds.size === 0) return events as T[];
  return events.filter((ev) => !ownedIds.has(ev.id));
}
