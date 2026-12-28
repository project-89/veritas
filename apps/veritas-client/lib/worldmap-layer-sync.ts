import type { GlobeLayerDefinition } from '@veritas/shared/types';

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
 * Exclude base globe events whose IDs are already rendered by an active, available
 * overlay layer so no event marker renders twice on the globe.
 */
export function excludeOverlayOwnedEvents<T extends { id: string }>(
  events: ReadonlyArray<T>,
  layers: ReadonlyArray<GlobeLayerDefinition>,
): T[] {
  const ownedIds = new Set<string>();
  for (const layer of layers) {
    if (
      !layer.enabled ||
      layer.capability.status !== 'available' ||
      layer.id === 'maritime-vessels' ||
      layer.kind !== 'points'
    ) {
      continue;
    }
    for (const pt of layer.points ?? []) {
      ownedIds.add(pt.id);
    }
  }
  if (ownedIds.size === 0) return events as T[];
  return events.filter((ev) => !ownedIds.has(ev.id));
}
