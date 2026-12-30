'use client';

import type { GlobeLayerDefinition, GlobeObjectSelection } from '@veritas/shared/types';
import dynamic from 'next/dynamic';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { EventDetailFlyout } from '../../components/nerv/event-detail-flyout';
import type { EventFilters } from '../../components/nerv/event-filter-panel';
import { EventFilterPanel } from '../../components/nerv/event-filter-panel';
import { GlobeLayerDrawer } from '../../components/nerv/globe-layer-drawer';
import { GlobeObjectFlyout } from '../../components/nerv/globe-object-flyout';
import { NervStatus } from '../../components/nerv/nerv-status';
import { NervTicker } from '../../components/nerv/nerv-ticker';
import { VesselDetailFlyout } from '../../components/nerv/vessel-detail-flyout';
import {
  fetchCapabilities,
  fetchMaritimeVessels,
  fetchRecentEventsApi,
  type SystemCapabilities,
  type VesselRecord,
} from '../../lib/api';
import { GENERATED_GLOBE_LAYER_COMPONENTS } from '../../lib/generated-plugin-components';
import {
  buildDefaultObjectInspection,
  createMaritimeVesselsLayerDefinition,
  derivePluginUnavailableLayers,
} from '../../lib/globe-layer-registry';
import {
  CORE_EVENT_CATEGORIES,
  EVENT_COLORS,
  type EventCategory,
  type EventSeverity,
  type GlobalEvent,
} from '../../lib/global-event.types';
import { useEventStream } from '../../lib/use-event-stream';
import { VESSEL_COLORS } from '../../lib/vessel-globe-math';
import {
  applyFiltersToEventBackedLayer,
  collectRenderedOverlayObjectIds,
  isEventActiveAtCutoff,
  excludeOverlayOwnedEvents,
  reconcileEventBackedLayerWithEvents,
  reconcileEventsWithPluginLayers,
  resolveLiveEventSelection,
  resolveLiveObjectSelection,
} from '../../lib/worldmap-layer-sync';

const CATEGORY_CHIPS: ReadonlyArray<{ key: EventCategory; label: string }> = [
  { key: 'environmental', label: 'ENV' },
  { key: 'political', label: 'POL' },
  { key: 'economic', label: 'ECON' },
  { key: 'media', label: 'MEDIA' },
  { key: 'maritime', label: 'SEA' },
  { key: 'network', label: 'NET' },
  { key: 'geoint', label: 'GEO' },
  { key: 'aviation', label: 'AIR' },
  { key: 'orbital', label: 'ORB' },
  { key: 'rf-comms', label: 'RF' },
];
const SEVERITY_RANK: Record<EventSeverity, number> = { critical: 3, high: 2, medium: 1, low: 0 };

// Dynamic import — Three.js requires window
const EventGlobe = dynamic(
  () => import('../../components/nerv/event-globe').then((m) => ({ default: m.EventGlobe })),
  { ssr: false },
);

const TIME_RANGE_MS: Record<string, number> = {
  '1h': 60 * 60 * 1000,
  '6h': 6 * 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
};

const ALL_CATEGORIES = new Set<EventCategory>(CORE_EVENT_CATEGORIES);
const ALL_SEVERITIES = new Set<EventSeverity>(['low', 'medium', 'high', 'critical']);
const VESSEL_POLL_MS = 60_000;
const VESSEL_FETCH_LIMIT = 500;
const EMPTY_VESSELS: VesselRecord[] = [];
const PLUGIN_GLOBE_LAYER_ENTRIES = Object.entries(GENERATED_GLOBE_LAYER_COMPONENTS);

function isWorldMapEvent(event: GlobalEvent): boolean {
  if (event.source === 'CoinGecko') return false;
  if (event.metadata.feedCategory === 'crypto') return false;
  // An RSS event whose headline didn't geocode is anchored at its OUTLET's
  // home region — a map pin there claims knowledge we don't have (RT's US
  // story rendered in Russia). Un-geocoded stories live in the feed, not on
  // the map. Signal sources (USGS, GDACS, EONET...) always carry real coords.
  if (event.source.startsWith('RSS:') && event.location.region !== 'geocoded') return false;
  return true;
}

export default function WorldMapPage() {
  const { events, knownRevisions, recordOverlayRevisions, connected, error } = useEventStream();
  const [selectedEventSnapshot, setSelectedEventSnapshot] = useState<GlobalEvent | null>(null);
  const [selectedVesselSnapshot, setSelectedVesselSnapshot] = useState<VesselRecord | null>(null);
  const [selectedObject, setSelectedObject] = useState<GlobeObjectSelection | null>(null);
  const [capabilitiesSnapshot, setCapabilitiesSnapshot] = useState<SystemCapabilities | null>(null);
  const [maritimeStatus, setMaritimeStatus] = useState<
    'loading' | 'available' | 'unavailable' | 'error'
  >('loading');
  const [capabilityCheck, setCapabilityCheck] = useState<{ tick: number; delayMs: number }>({
    tick: 0,
    delayMs: 0,
  });
  const [maritimeSource, setMaritimeSource] = useState('AISStream');
  const [showVessels, setShowVessels] = useState(false);
  const [vessels, setVessels] = useState<VesselRecord[]>([]);
  const [vesselsUpdatedAt, setVesselsUpdatedAt] = useState<number | null>(null);
  const [vesselsCapped, setVesselsCapped] = useState(false);
  const [vesselsLoading, setVesselsLoading] = useState(false);
  const [vesselsError, setVesselsError] = useState<string | null>(null);
  const [pluginLayers, setPluginLayers] = useState<Record<string, GlobeLayerDefinition>>({});
  const [layerEnabledOverrides, setLayerEnabledOverrides] = useState<Record<string, boolean>>({});
  const [fpsInfo, setFpsInfo] = useState<{ fps: number; scale: number }>({ fps: 60, scale: 1 });
  const [filters, setFilters] = useState<EventFilters>({
    categories: new Set(ALL_CATEGORIES),
    severities: new Set(ALL_SEVERITIES),
    timeRange: '24h',
  });
  const [search, setSearch] = useState('');
  const [focus, setFocus] = useState<{ lat: number; lng: number } | null>(null);
  const [clockMs, setClockMs] = useState(() => Date.now());

  useEffect(() => {
    const overlayEvents: GlobalEvent[] = [];
    for (const layer of Object.values(pluginLayers)) {
      if (!Array.isArray(layer.points)) continue;
      for (const pt of layer.points) {
        if (pt?.data && typeof pt.data === 'object' && 'id' in pt.data && 'timestamp' in pt.data) {
          overlayEvents.push(pt.data as GlobalEvent);
        }
      }
    }
    if (overlayEvents.length > 0) {
      recordOverlayRevisions(overlayEvents);
    }
  }, [pluginLayers, recordOverlayRevisions]);

  useEffect(() => {
    const id = setInterval(() => setClockMs(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);

  const liveSelectedVessel = useMemo(
    () =>
      selectedVesselSnapshot === null
        ? null
        : (vessels.find((v) => v.mmsi === selectedVesselSnapshot.mmsi) ?? null),
    [selectedVesselSnapshot, vessels],
  );
  const selectedVessel = liveSelectedVessel ?? selectedVesselSnapshot;
  const selectedVesselOutsideCap =
    selectedVesselSnapshot !== null && liveSelectedVessel === null;

  // Check deployment capabilities and re-check periodically while unavailable
  // (without calling /api/maritime/vessels).
  useEffect(() => {
    let cancelled = false;
    let activeController: AbortController | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const checkCapabilities = async () => {
      if (cancelled) return;
      activeController = new AbortController();
      try {
        const caps = await fetchCapabilities({ signal: activeController.signal });
        if (cancelled || activeController.signal.aborted) return;
        setCapabilitiesSnapshot(caps);
        const vesselCaps = caps.maritime?.vessels;
        if (vesselCaps?.source) {
          setMaritimeSource(vesselCaps.source);
        }
        if (vesselCaps?.available === true) {
          setMaritimeStatus('available');
        } else {
          setMaritimeStatus('unavailable');
          retryTimer = setTimeout(checkCapabilities, VESSEL_POLL_MS);
        }
      } catch {
        if (cancelled || activeController.signal.aborted) return;
        setMaritimeStatus('error');
        retryTimer = setTimeout(checkCapabilities, VESSEL_POLL_MS);
      }
    };

    if (capabilityCheck.delayMs > 0) {
      retryTimer = setTimeout(checkCapabilities, capabilityCheck.delayMs);
    } else {
      checkCapabilities();
    }

    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
      activeController?.abort();
    };
  }, [capabilityCheck]);

  // Poll /api/maritime/vessels only when capability is live and user toggles it on.
  useEffect(() => {
    if (!showVessels || maritimeStatus !== 'available') {
      setVessels([]);
      setVesselsUpdatedAt(null);
      setVesselsCapped(false);
      setVesselsLoading(false);
      setVesselsError(null);
      setSelectedVesselSnapshot(null);
      return undefined;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let activeController: AbortController | null = null;

    const poll = async () => {
      if (cancelled) return;
      activeController = new AbortController();
      setVesselsLoading(true);
      try {
        const res = await fetchMaritimeVessels(VESSEL_FETCH_LIMIT, activeController.signal);
        if (cancelled) return;
        if (!res.available) {
          setMaritimeStatus('unavailable');
          setShowVessels(false);
          setVessels([]);
          setVesselsUpdatedAt(null);
          setVesselsCapped(false);
          setSelectedVesselSnapshot(null);
          setVesselsError(null);
          setVesselsLoading(false);
          setCapabilityCheck((prev) => ({ tick: prev.tick + 1, delayMs: VESSEL_POLL_MS }));
          return;
        }
        setVessels(res.vessels);
        setVesselsUpdatedAt(Date.now());
        setVesselsCapped(res.capped);
        setSelectedVesselSnapshot((prev) => {
          if (!prev) return null;
          const fresh = res.vessels.find((v) => v.mmsi === prev.mmsi);
          if (fresh) return fresh;
          return res.capped ? prev : null;
        });
        setVesselsError(null);
      } catch (err) {
        if (cancelled || activeController.signal.aborted) return;
        const message = err instanceof Error ? err.message : 'Failed to load vessels';
        setVesselsError(`Vessels: ${message}`);
      } finally {
        if (!cancelled) {
          setVesselsLoading(false);
          timer = setTimeout(poll, VESSEL_POLL_MS);
        }
      }
    };

    poll();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      activeController?.abort();
    };
  }, [showVessels, maritimeStatus]);

  // Fly-to handoff from the tactical map (?lat=&lng=). Read from
  // window.location instead of useSearchParams to avoid a Suspense boundary.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const lat = Number(params.get('lat'));
    const lng = Number(params.get('lng'));
    if (Number.isFinite(lat) && Number.isFinite(lng) && (lat !== 0 || lng !== 0)) {
      setFocus({ lat, lng });
    }
  }, []);

  const effectiveNowMs = useMemo(
    () => Math.max(clockMs, Date.now()),
    [clockMs, events, pluginLayers, filters.timeRange, search],
  );
  const filterCutoffMs = effectiveNowMs - (TIME_RANGE_MS[filters.timeRange] ?? 86400000);

  // Reconcile revisions across base stream and overlays BEFORE filtering so
  // hiding a newer low-severity revision in an overlay never resurrects a stale marker.
  const reconciledEvents = useMemo(
    () => reconcileEventsWithPluginLayers(events, Object.values(pluginLayers)),
    [events, pluginLayers],
  );

  const selectedEvent = useMemo(
    () => resolveLiveEventSelection(selectedEventSnapshot, reconciledEvents, knownRevisions),
    [selectedEventSnapshot, reconciledEvents, knownRevisions],
  );

  // Apply filters client-side using one shared cutoff across base events and overlays.
  const filteredEvents = useMemo(() => {
    const q = search.trim().toLowerCase();

    return reconciledEvents.filter((ev) => {
      if (!isWorldMapEvent(ev)) return false;
      if (!filters.categories.has(ev.category)) return false;
      if (!filters.severities.has(ev.severity)) return false;
      if (!isEventActiveAtCutoff(ev, filterCutoffMs)) return false;
      if (
        q &&
        !ev.title.toLowerCase().includes(q) &&
        !ev.location.label.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [reconciledEvents, filterCutoffMs, filters, search]);

  // Live per-category counts (everything but the category filter) for the chip bar.
  const categoryCounts = useMemo(() => {
    const counts: Record<EventCategory, number> = {
      environmental: 0,
      political: 0,
      economic: 0,
      media: 0,
      maritime: 0,
      network: 0,
      geoint: 0,
      aviation: 0,
      orbital: 0,
      'rf-comms': 0,
    };
    for (const ev of reconciledEvents) {
      if (!isWorldMapEvent(ev)) continue;
      if (!filters.severities.has(ev.severity)) continue;
      if (!isEventActiveAtCutoff(ev, filterCutoffMs)) continue;
      if (counts[ev.category] !== undefined) counts[ev.category] += 1;
    }
    return counts;
  }, [reconciledEvents, filterCutoffMs, filters.severities]);

  const toggleCategory = useCallback((cat: EventCategory) => {
    setFilters((f) => {
      const next = new Set(f.categories);
      if (next.has(cat)) next.delete(cat);
      else next.add(cat);
      return { ...f, categories: next };
    });
  }, []);

  // Fly-to: swing the globe to the strongest geo-anchored match for the query.
  const runSearch = useCallback(() => {
    if (!search.trim()) {
      setFocus(null);
      return;
    }
    const top = [...filteredEvents]
      .filter((ev) => ev.location.region !== 'global' && ev.location.label !== 'Global')
      .sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity])[0];
    if (top) setFocus({ lat: top.location.lat, lng: top.location.lng });
  }, [search, filteredEvents]);

  // Ticker items from high/critical events
  const tickerItems = useMemo(() => {
    return filteredEvents
      .filter((ev) => ev.severity === 'high' || ev.severity === 'critical')
      .slice(0, 30)
      .map((ev) => ({
        id: ev.id,
        severity: ev.severity === 'critical' ? 'critical' : 'warning',
        text: `[${ev.category.toUpperCase()}] ${ev.title} — ${ev.location.label}`,
        timestamp: new Date(ev.timestamp).toISOString().slice(11, 16),
      }));
  }, [filteredEvents]);

  const handleEventClick = useCallback((event: GlobalEvent) => {
    setSelectedVesselSnapshot(null);
    setSelectedObject(null);
    setSelectedEventSnapshot(event);
  }, []);

  const handleVesselClick = useCallback((vessel: VesselRecord) => {
    setSelectedEventSnapshot(null);
    setSelectedObject(null);
    setSelectedVesselSnapshot(vessel);
  }, []);

  const handleObjectClick = useCallback(
    (selection: GlobeObjectSelection) => {
      if (selection.layerId === 'maritime-vessels' && selection.data) {
        handleVesselClick(selection.data as VesselRecord);
        return;
      }
      setSelectedEventSnapshot(null);
      setSelectedVesselSnapshot(null);
      setSelectedObject(selection);
    },
    [handleVesselClick],
  );

  const handleTickerClick = useCallback(
    (id: string) => {
      const ev = reconciledEvents.find((event) => event.id === id);
      if (ev) {
        setSelectedVesselSnapshot(null);
        setSelectedObject(null);
        setSelectedEventSnapshot(ev);
      }
    },
    [reconciledEvents],
  );

  const handleFetchPluginEvents = useCallback(
    (params: { category?: string; limit?: number; since?: string; signal?: AbortSignal }) =>
      fetchRecentEventsApi({ ...params, timeoutMs: 15_000 }),
    [],
  );

  const handleRegisterPluginLayer = useCallback(
    (slotKey: string, layer: GlobeLayerDefinition | null) => {
      setPluginLayers((prev) => {
        if (!layer) {
          if (!(slotKey in prev)) return prev;
          const next = { ...prev };
          delete next[slotKey];
          return next;
        }
        if (prev[slotKey] === layer) return prev;
        return { ...prev, [slotKey]: layer };
      });
    },
    [],
  );

  const globeLayers = useMemo<GlobeLayerDefinition[]>(() => {
    const maritimeLayer = createMaritimeVesselsLayerDefinition({
      vessels: showVessels ? vessels : EMPTY_VESSELS,
      maritimeStatus,
      maritimeSource,
      showVessels,
      vesselsCapped,
      vesselsLoading,
      vesselsError,
      updatedAt: vesselsUpdatedAt,
    });
    const combined: GlobeLayerDefinition[] = [maritimeLayer];
    const seenIds = new Set<string>([maritimeLayer.id]);
    const normalizedSearch = search.trim().toLowerCase();

    for (const layer of Object.values(pluginLayers)) {
      if (seenIds.has(layer.id)) continue;
      seenIds.add(layer.id);
      const override = layerEnabledOverrides[layer.id];
      const withEnabled = override === undefined ? layer : { ...layer, enabled: override };
      const reconciled = reconcileEventBackedLayerWithEvents(
        withEnabled,
        reconciledEvents,
        knownRevisions,
      );
      combined.push(
        applyFiltersToEventBackedLayer(reconciled, {
          categories: filters.categories,
          severities: filters.severities,
          cutoffMs: filterCutoffMs,
          search: normalizedSearch,
        }),
      );
    }

    for (const layer of derivePluginUnavailableLayers(capabilitiesSnapshot)) {
      if (seenIds.has(layer.id)) continue;
      seenIds.add(layer.id);
      combined.push(layer);
    }

    return combined;
  }, [
    capabilitiesSnapshot,
    reconciledEvents,
    knownRevisions,
    filterCutoffMs,
    filters.categories,
    filters.severities,
    layerEnabledOverrides,
    maritimeSource,
    maritimeStatus,
    pluginLayers,
    search,
    showVessels,
    vessels,
    vesselsCapped,
    vesselsError,
    vesselsLoading,
    vesselsUpdatedAt,
  ]);

  const renderedOverlayIds = useMemo(
    () => collectRenderedOverlayObjectIds(globeLayers, fpsInfo.scale),
    [fpsInfo.scale, globeLayers],
  );

  const baseGlobeEvents = useMemo(
    () => excludeOverlayOwnedEvents(filteredEvents, globeLayers, fpsInfo.scale),
    [filteredEvents, fpsInfo.scale, globeLayers],
  );

  useEffect(() => {
    if (!selectedObject) return;
    const visibleIds = renderedOverlayIds.get(selectedObject.layerId);
    if (!visibleIds || !visibleIds.has(selectedObject.objectId)) {
      setSelectedObject(null);
    }
  }, [renderedOverlayIds, selectedObject]);

  const handleToggleLayer = useCallback(
    (layerId: string) => {
      if (layerId === 'maritime-vessels') {
        if (maritimeStatus === 'error') {
          setMaritimeStatus('loading');
          setCapabilityCheck((prev) => ({ tick: prev.tick + 1, delayMs: 0 }));
          return;
        }
        setShowVessels((prev) => !prev);
        return;
      }
      setLayerEnabledOverrides((prev) => {
        const current = globeLayers.find((l) => l.id === layerId)?.enabled ?? false;
        return { ...prev, [layerId]: !current };
      });
    },
    [globeLayers, maritimeStatus],
  );

  const selectedObjectInspection = useMemo(() => {
    if (!selectedObject) return null;
    const ownerLayer = globeLayers.find((l) => l.id === selectedObject.layerId);
    const liveSelection = resolveLiveObjectSelection(selectedObject, ownerLayer);
    return buildDefaultObjectInspection(liveSelection, ownerLayer);
  }, [globeLayers, selectedObject]);

  const handlePluginSelectObject = useCallback(
    (item: unknown) => {
      if (item && typeof item === 'object' && 'layerId' in item && 'objectId' in item) {
        handleObjectClick(item as GlobeObjectSelection);
      }
    },
    [handleObjectClick],
  );

  const pluginLayerRegistrars = useMemo(() => {
    const map: Record<string, (layer: GlobeLayerDefinition | null) => void> = {};
    for (const [slotKey] of PLUGIN_GLOBE_LAYER_ENTRIES) {
      map[slotKey] = (layer) => handleRegisterPluginLayer(slotKey, layer);
    }
    return map;
  }, [handleRegisterPluginLayer]);

  return (
    <div className="flex flex-col h-[calc(100vh-49px)] bg-nerv-bg">
      {/* Main content area */}
      <div className="flex flex-1 min-h-0">
        {/* Left: Filter panel */}
        <EventFilterPanel events={filteredEvents} filters={filters} onFilterChange={setFilters} />

        {/* Center: Globe */}
        <div className="flex-1 relative min-w-0">
          <EventGlobe
            events={baseGlobeEvents}
            onEventClick={handleEventClick}
            layers={globeLayers}
            onObjectClick={handleObjectClick}
            onFpsBudgetChange={setFpsInfo}
            vessels={showVessels ? vessels : EMPTY_VESSELS}
            onVesselClick={handleVesselClick}
            focusLocation={focus}
          />
          {PLUGIN_GLOBE_LAYER_ENTRIES.length > 0 && (
            <div className="hidden" aria-hidden="true">
              {PLUGIN_GLOBE_LAYER_ENTRIES.map(([slotKey, LayerComponent]) => (
                <LayerComponent
                  key={slotKey}
                  capabilities={capabilitiesSnapshot?.plugins}
                  active={layerEnabledOverrides[pluginLayers[slotKey]?.id ?? slotKey] ?? false}
                  onSelectObject={handlePluginSelectObject}
                  onRegisterLayer={pluginLayerRegistrars[slotKey]}
                  fetchEvents={handleFetchPluginEvents}
                />
              ))}
            </div>
          )}
          <GlobeLayerDrawer
            layers={globeLayers}
            onToggleLayer={handleToggleLayer}
            fpsInfo={fpsInfo}
          />

          {/* HUD overlay */}
          <div className="absolute top-3 left-3 pointer-events-none z-10">
            <div className="text-[11px] font-mono uppercase tracking-widest text-nerv-text-muted mb-1">
              Global Event Intelligence
            </div>
            <div className="text-[12px] font-mono text-nerv-orange tabular-nums">
              {filteredEvents.length} EVENTS TRACKED
            </div>
            {showVessels && (
              <div className="mt-1 space-y-0.5">
                <div
                  className="text-[11px] font-mono tabular-nums"
                  style={{ color: VESSEL_COLORS.cargo }}
                >
                  {vesselsCapped
                    ? `${vessels.length}+ VESSELS LIVE (CAPPED)`
                    : `${vessels.length} VESSELS LIVE`}
                </div>
                <div className="flex items-center gap-2 text-[10px] font-mono uppercase tracking-wider text-nerv-text-muted">
                  <span className="flex items-center gap-1">
                    <span
                      className="inline-block h-1.5 w-1.5 rounded-full"
                      style={{ background: VESSEL_COLORS.cargo }}
                    />
                    Cargo
                  </span>
                  <span className="flex items-center gap-1">
                    <span
                      className="inline-block h-1.5 w-1.5 rounded-full"
                      style={{ background: VESSEL_COLORS.tanker }}
                    />
                    Tanker
                  </span>
                </div>
              </div>
            )}
          </div>

          {/* Search (fly-to) + category chips */}
          <div className="absolute top-3 left-1/2 z-20 flex -translate-x-1/2 flex-col items-center gap-2">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                runSearch();
              }}
              className="flex items-center border border-nerv-border bg-nerv-bg-panel/90 backdrop-blur-sm"
            >
              <span className="pl-2.5 pr-1.5 text-[13px] font-mono text-nerv-orange">{'>'}</span>
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="search a place or keyword — fly there"
                className="w-56 bg-transparent py-1.5 pr-2 text-[12px] font-mono text-nerv-text placeholder:text-nerv-text-muted outline-none"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => {
                    setSearch('');
                    setFocus(null);
                  }}
                  className="px-2 text-[12px] font-mono text-nerv-text-muted hover:text-nerv-orange"
                >
                  ✕
                </button>
              )}
              <button
                type="submit"
                className="border-l border-nerv-border px-2.5 py-1.5 text-[11px] font-mono uppercase tracking-wider text-nerv-orange hover:bg-nerv-orange/10"
              >
                fly
              </button>
            </form>

            <div className="flex flex-wrap items-center gap-1.5">
              {CATEGORY_CHIPS.map((chip) => {
                const active = filters.categories.has(chip.key);
                return (
                  <button
                    key={chip.key}
                    type="button"
                    onClick={() => toggleCategory(chip.key)}
                    className={`flex items-center gap-1.5 rounded-sm border px-2 py-1 text-[10px] font-mono uppercase tracking-wider transition-colors ${
                      active
                        ? 'border-nerv-border bg-nerv-bg-panel/90 text-nerv-text'
                        : 'border-nerv-border/40 bg-nerv-bg-panel/40 text-nerv-text-muted/60'
                    }`}
                  >
                    <span
                      className="inline-block h-2 w-2 rounded-full"
                      style={{
                        background: EVENT_COLORS[chip.key],
                        opacity: active ? 1 : 0.35,
                      }}
                    />
                    {chip.label}
                    <span className="tabular-nums opacity-70">{categoryCounts[chip.key]}</span>
                  </button>
                );
              })}
              <span className="h-4 w-px bg-nerv-border/70 mx-0.5" aria-hidden="true" />
              <button
                type="button"
                disabled={maritimeStatus === 'loading' || maritimeStatus === 'unavailable'}
                aria-pressed={maritimeStatus === 'available' ? showVessels : false}
                title={
                  maritimeStatus === 'available'
                    ? `Toggle live vessel positions (${maritimeSource})`
                    : maritimeStatus === 'error'
                      ? 'Failed to check vessel capabilities — click to retry'
                      : maritimeStatus === 'loading'
                        ? 'Checking vessel capabilities...'
                        : 'Live vessels unavailable — configure AISSTREAM_API_KEY'
                }
                onClick={() => {
                  if (maritimeStatus === 'error') {
                    setMaritimeStatus('loading');
                    setCapabilityCheck((prev) => ({ tick: prev.tick + 1, delayMs: 0 }));
                    return;
                  }
                  setShowVessels((prev) => !prev);
                }}
                className={`flex items-center gap-1.5 rounded-sm border px-2 py-1 text-[10px] font-mono uppercase tracking-wider transition-colors ${
                  maritimeStatus === 'error'
                    ? 'border-nerv-amber/60 bg-nerv-amber/10 text-nerv-amber hover:bg-nerv-amber/20'
                    : maritimeStatus !== 'available'
                      ? 'border-nerv-border/30 bg-nerv-bg-panel/30 text-nerv-text-muted/50 cursor-not-allowed'
                      : showVessels
                        ? 'border-[#00E5FF]/60 bg-nerv-bg-panel/90 text-nerv-text'
                        : 'border-nerv-border/40 bg-nerv-bg-panel/40 text-nerv-text-muted/70 hover:text-nerv-text'
                }`}
              >
                <span
                  className="inline-block h-2 w-2 rounded-full"
                  style={{
                    background:
                      maritimeStatus === 'error' ? VESSEL_COLORS.tanker : VESSEL_COLORS.cargo,
                    opacity:
                      maritimeStatus === 'error' ||
                      (maritimeStatus === 'available' && showVessels)
                        ? 1
                        : 0.3,
                  }}
                />
                VESSELS
                <span className="tabular-nums opacity-70">
                  {maritimeStatus === 'loading'
                    ? '...'
                    : maritimeStatus === 'error'
                      ? 'RETRY'
                      : maritimeStatus === 'unavailable'
                        ? 'OFF'
                        : showVessels
                          ? vesselsLoading && vessels.length === 0
                            ? '...'
                            : vesselsCapped
                              ? `${vessels.length}+`
                              : vessels.length
                          : 'OFF'}
                </span>
              </button>
            </div>
          </div>

          {/* Live indicator */}
          <div className="absolute top-3 right-3 z-10 flex items-center gap-2">
            <NervStatus status={connected ? 'online' : error ? 'critical' : 'offline'} size="sm" />
            <span className="text-[12px] font-mono uppercase tracking-wider text-nerv-text-muted">
              {connected ? 'LIVE' : 'CONNECTING...'}
            </span>
          </div>

          {/* Connection & overlay error banners */}
          {(error || vesselsError) && (
            <div className="absolute top-10 right-3 z-10 flex flex-col items-end gap-1.5">
              {error && (
                <div className="px-2.5 py-1.5 bg-nerv-red/10 border border-nerv-red/30 rounded-sm">
                  <span className="text-[11px] font-mono text-nerv-red">{error}</span>
                </div>
              )}
              {vesselsError && (
                <div className="px-2.5 py-1.5 bg-nerv-amber/10 border border-nerv-amber/30 rounded-sm">
                  <span className="text-[11px] font-mono text-nerv-amber">{vesselsError}</span>
                </div>
              )}
            </div>
          )}

        </div>

        {/* Right: Detail flyout (mutually exclusive) */}
        {selectedEvent ? (
          <EventDetailFlyout event={selectedEvent} onClose={() => setSelectedEventSnapshot(null)} />
        ) : selectedVessel ? (
          <VesselDetailFlyout
            vessel={selectedVessel}
            outsideCap={selectedVesselOutsideCap}
            onClose={() => setSelectedVesselSnapshot(null)}
          />
        ) : selectedObjectInspection ? (
          <GlobeObjectFlyout
            inspection={selectedObjectInspection}
            onClose={() => setSelectedObject(null)}
          />
        ) : null}
      </div>

      {/* Bottom: Ticker */}
      <NervTicker items={tickerItems} onItemClick={handleTickerClick} />
    </div>
  );
}
