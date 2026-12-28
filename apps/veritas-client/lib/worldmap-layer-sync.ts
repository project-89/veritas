import type { GlobeLayerDefinition } from '@veritas/shared/types';
import {
  GLOBAL_MAX_OVERLAY_OBJECTS,
  normalizePointLayerObjects,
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
 * Exclude base globe events whose IDs will actually be drawn by an active, available
 * overlay layer under the current FPS/global object budgets, so no marker renders twice
 * and budget-truncated overlay points fall back to the base globe layer instead of disappearing.
 */
export function excludeOverlayOwnedEvents<T extends { id: string }>(
  events: ReadonlyArray<T>,
  layers: ReadonlyArray<GlobeLayerDefinition>,
  fpsScale = 1,
): T[] {
  const ownedIds = new Set<string>();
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
      if (layer.id !== 'maritime-vessels') {
        for (const item of items) {
          ownedIds.add(item.id);
        }
      }
      globalRemaining -= items.length;
    } else if (layer.kind === 'polylines') {
      globalRemaining -= Math.min((layer.polylines ?? []).length, layerMaxObjects);
    } else if (layer.kind === 'polygons') {
      globalRemaining -= Math.min((layer.polygons ?? []).length, layerMaxObjects);
    } else if (layer.kind === 'heat-cells') {
      globalRemaining -= Math.min((layer.heatCells ?? []).length, layerMaxObjects);
    }
  }

  if (ownedIds.size === 0) return events as T[];
  return events.filter((ev) => !ownedIds.has(ev.id));
}
