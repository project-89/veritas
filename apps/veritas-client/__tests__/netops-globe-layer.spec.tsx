import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  formatNetOpsObjectInspection,
  mapNetworkEventsToGlobePoints,
  NetOpsGlobeLayer,
  type NetOpsGlobeEvent,
} from '@veritas/plugin-netops';
import type { GlobeLayerDefinition, GlobeObjectSelection } from '@veritas/shared/types';
import WorldMapPage from '../app/worldmap/page';
import type { SystemCapabilities } from '../lib/api';
import type { GlobalEvent } from '../lib/global-event.types';
import {
  derivePluginUnavailableLayers,
  GLOBAL_MAX_OVERLAY_OBJECTS,
} from '../lib/globe-layer-registry';
import {
  applyFiltersToEventBackedLayer,
  collectRenderedOverlayObjectIds,
  excludeOverlayOwnedEvents,
  isEventActiveAtCutoff,
  resolveLiveObjectSelection,
} from '../lib/worldmap-layer-sync';

const mockNowIso = new Date().toISOString();
const mockNetworkStreamEvent: GlobalEvent = {
  id: 'ioda-country-DE-bgp-1798350300-critical',
  source: 'IODA (Georgia Tech)',
  category: 'network',
  severity: 'critical',
  magnitude: 0.92,
  title: 'IODA CRITICAL connectivity alert: Germany [bgp]',
  description: 'Georgia Tech IODA detected a critical bgp anomaly.',
  timestamp: mockNowIso,
  expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
  location: { lat: 51.17, lng: 10.45, label: 'Germany', region: 'eu' },
  metadata: { countryCode: 'DE', iodaDatasource: 'bgp', dropPct: 79.6 },
};
const mockNonNetworkStreamEvent: GlobalEvent = {
  id: 'ev-env-1',
  source: 'USGS',
  category: 'environmental',
  severity: 'high',
  magnitude: 0.7,
  title: 'Seismic event near Tokyo',
  description: 'M5.2 tremor',
  timestamp: mockNowIso,
  expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
  location: { lat: 35.68, lng: 139.69, label: 'Tokyo', region: 'apac' },
  metadata: {},
};
let mockStreamEvents: GlobalEvent[] = [mockNetworkStreamEvent, mockNonNetworkStreamEvent];
const mockGlobeCapture: {
  events: GlobalEvent[];
  layers: GlobeLayerDefinition[];
  onObjectClick?: (selection: GlobeObjectSelection) => void;
  onFpsBudgetChange?: (info: { fps: number; scale: number }) => void;
} = {
  events: [],
  layers: [],
};

jest.mock('next/dynamic', () => () => {
  return function MockEventGlobe(props: {
    events?: GlobalEvent[];
    layers?: GlobeLayerDefinition[];
    onObjectClick?: (selection: GlobeObjectSelection) => void;
    onFpsBudgetChange?: (info: { fps: number; scale: number }) => void;
  }) {
    mockGlobeCapture.events = props.events ?? [];
    mockGlobeCapture.layers = props.layers ?? [];
    mockGlobeCapture.onObjectClick = props.onObjectClick;
    mockGlobeCapture.onFpsBudgetChange = props.onFpsBudgetChange;
    return <div data-testid="mock-event-globe" />;
  };
});

jest.mock('../lib/use-event-stream', () => ({
  useEventStream: () => ({
    events: mockStreamEvents,
    connected: true,
    error: null,
    recordOverlayRevisions: jest.fn(),
  }),
}));

jest.mock('../components/nerv/event-filter-panel', () => ({
  EventFilterPanel: (props: {
    filters: { categories: Set<string>; severities: Set<string>; timeRange: string };
    onFilterChange: (next: {
      categories: Set<string>;
      severities: Set<string>;
      timeRange: string;
    }) => void;
  }) => (
    <div data-testid="filter-panel">
      <button
        type="button"
        data-testid="set-range-1h"
        onClick={() => props.onFilterChange({ ...props.filters, timeRange: '1h' })}
      >
        1h
      </button>
    </div>
  ),
}));

jest.mock('../components/nerv/nerv-ticker', () => ({
  NervTicker: () => <div data-testid="ticker" />,
}));

const sampleNetEvent: NetOpsGlobeEvent = {
  id: 'ioda-country-DE-bgp-1798350300-critical',
  source: 'IODA (Georgia Tech)',
  category: 'network',
  severity: 'critical',
  title: 'IODA CRITICAL connectivity alert: Germany [bgp]',
  description: 'Georgia Tech IODA detected a critical bgp anomaly.',
  timestamp: '2026-12-28T05:00:00.000Z',
  location: { lat: 51.17, lng: 10.45, label: 'Germany', countryCode: 'DE' },
  magnitude: 0.92,
  metadata: {
    countryCode: 'DE',
    iodaDatasource: 'bgp',
    dropPct: 79.6,
  },
  provenance: {
    sourceTier: 'tier-1',
    observationType: 'sensor',
    observedAt: '2026-12-28T05:00:00.000Z',
    ingestedAt: '2026-12-28T05:01:00.000Z',
    rawRef: 'https://ioda.inetintel.cc.gatech.edu/',
    degradedMode: false,
    privacyScope: 'shareable',
  },
};

describe('VF-07 NetOpsGlobeLayer', () => {
  const originalFetch = global.fetch;
  const originalPublicKey = process.env['NEXT_PUBLIC_VERITAS_API_KEY'];

  afterEach(() => {
    global.fetch = originalFetch;
    if (originalPublicKey === undefined) {
      delete process.env['NEXT_PUBLIC_VERITAS_API_KEY'];
    } else {
      process.env['NEXT_PUBLIC_VERITAS_API_KEY'] = originalPublicKey;
    }
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('maps network events to globe points and formats inspection cards', () => {
    const points = mapNetworkEventsToGlobePoints([
      sampleNetEvent,
      { ...sampleNetEvent, id: 'wrong-cat', category: 'environmental' },
    ]);
    expect(points).toHaveLength(1);
    expect(points[0]).toMatchObject({
      id: sampleNetEvent.id,
      lat: 51.17,
      lng: 10.45,
      color: '#FF1744',
    });

    const selection: GlobeObjectSelection<NetOpsGlobeEvent> = {
      layerId: 'netops-outages',
      layerName: 'Network Outages & BGP',
      kind: 'points',
      objectId: sampleNetEvent.id,
      label: sampleNetEvent.title,
      lat: 51.17,
      lng: 10.45,
      accentColor: '#FF1744',
      data: sampleNetEvent,
    };
    const inspection = formatNetOpsObjectInspection(selection);
    expect(inspection.categoryLabel).toBe('NETWORK');
    expect(inspection.fields).toEqual(
      expect.arrayContaining([
        { label: 'Country', value: 'DE' },
        { label: 'Datasource', value: 'bgp' },
        { label: 'Drop %', value: '79.6%' },
        { label: 'Source Tier', value: 'tier-1' },
      ]),
    );
  });

  it('does not fetch when inactive, uses authenticated fetchEvents with since window when active, and unregisters on unmount', async () => {
    const fetchEvents = jest.fn(async () => [sampleNetEvent]);
    const rawFetch = jest.fn() as unknown as typeof fetch;
    global.fetch = rawFetch;

    const registered: Array<GlobeLayerDefinition | null> = [];
    const onRegisterLayer = jest.fn((layer: GlobeLayerDefinition | null) => {
      registered.push(layer);
    });

    const { rerender, unmount } = render(
      <NetOpsGlobeLayer
        active={false}
        onRegisterLayer={onRegisterLayer}
        fetchEvents={fetchEvents}
      />,
    );

    expect(fetchEvents).not.toHaveBeenCalled();
    expect(rawFetch).not.toHaveBeenCalled();
    expect(registered[registered.length - 1]).toMatchObject({
      id: 'netops-outages',
      enabled: false,
      itemCount: 0,
    });

    await act(async () => {
      rerender(
        <NetOpsGlobeLayer
          active={true}
          onRegisterLayer={onRegisterLayer}
          fetchEvents={fetchEvents}
        />,
      );
    });

    await waitFor(() => {
      expect(fetchEvents).toHaveBeenCalledWith(
        expect.objectContaining({
          category: 'network',
          limit: 200,
          since: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d[05]:00\.000Z$/),
          signal: expect.any(AbortSignal),
        }),
      );
      expect(registered[registered.length - 1]?.itemCount).toBe(1);
    });
    expect(rawFetch).not.toHaveBeenCalled();
    expect(registered[registered.length - 1]?.enabled).toBe(true);

    unmount();
    expect(registered[registered.length - 1]).toBeNull();
  });

  it('sends x-api-key header when fetchRecentEventsApi runs with NEXT_PUBLIC_VERITAS_API_KEY configured', async () => {
    process.env['NEXT_PUBLIC_VERITAS_API_KEY'] = 'test-client-key-99';
    const fetchMock = jest.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify([sampleNetEvent]),
      json: async () => [sampleNetEvent],
    })) as unknown as typeof fetch;
    global.fetch = fetchMock;

    let apiMod!: typeof import('../lib/api');
    jest.isolateModules(() => {
      apiMod = require('../lib/api') as typeof import('../lib/api');
    });

    const events = await apiMod.fetchRecentEventsApi({
      category: 'network',
      limit: 200,
      since: '2026-12-27T05:00:00.000Z',
    });
    expect(events).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/events/recent?limit=200&category=network&since=2026-12-27T05%3A00%3A00.000Z',
      expect.objectContaining({
        headers: expect.objectContaining({ 'x-api-key': 'test-client-key-99' }),
      }),
    );
  });

  it('times out a stalled request and continues polling on the next interval', async () => {
    jest.useFakeTimers();
    let calls = 0;
    const fetchEvents = jest.fn(({ signal }: { signal?: AbortSignal }) => {
      calls += 1;
      if (calls === 1) {
        return new Promise<unknown[]>((_resolve, reject) => {
          signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        });
      }
      return Promise.resolve([sampleNetEvent]);
    });

    const registered: Array<GlobeLayerDefinition | null> = [];
    render(
      <NetOpsGlobeLayer
        active={true}
        onRegisterLayer={(l) => registered.push(l)}
        fetchEvents={fetchEvents}
      />,
    );

    expect(calls).toBe(1);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(15_100);
    });
    expect(registered[registered.length - 1]?.error).toBe('NetOps: Request timed out');

    await act(async () => {
      await jest.advanceTimersByTimeAsync(60_100);
    });
    expect(calls).toBe(2);
    expect(registered[registered.length - 1]?.error).toBeNull();
    expect(registered[registered.length - 1]?.itemCount).toBe(1);
  });

  it('surfaces unavailable Cloudflare Radar layer metadata via derivePluginUnavailableLayers', () => {
    const caps = {
      plugins: {
        'netops-cloudflare-radar': {
          pluginId: 'veritas.plugin.netops',
          key: 'netops-cloudflare-radar',
          available: false,
          source: 'Cloudflare Radar',
          status: 'unavailable',
          detail: 'Configure CLOUDFLARE_RADAR_API_TOKEN to enable Cloudflare Radar telemetry.',
          missingEnv: ['CLOUDFLARE_RADAR_API_TOKEN'],
          metadata: {
            globeLayer: {
              id: 'netops-cloudflare-radar',
              name: 'Cloudflare Radar Outages',
              kind: 'points',
              accentColor: '#FF9100',
            },
          },
        },
      },
    } as unknown as SystemCapabilities;

    const layers = derivePluginUnavailableLayers(caps);
    expect(layers).toEqual([
      expect.objectContaining({
        id: 'netops-cloudflare-radar',
        enabled: false,
        capability: expect.objectContaining({
          status: 'unavailable',
          missingEnv: ['CLOUDFLARE_RADAR_API_TOKEN'],
          pluginId: 'veritas.plugin.netops',
        }),
      }),
    ]);
  });

  it('deduplicates overlay-owned network events and syncs worldmap filters with netops-outages', async () => {
    const freshNetEvent: NetOpsGlobeEvent = { ...sampleNetEvent, timestamp: mockNowIso };
    const layerDef: GlobeLayerDefinition = {
      id: 'netops-outages',
      name: 'Network Outages (24h)',
      shortLabel: 'NETOPS',
      kind: 'points',
      accentColor: '#B388FF',
      enabled: true,
      capability: {
        status: 'available',
        source: 'IODA + RIPEstat',
        pluginId: 'veritas.plugin.netops',
      },
      points: mapNetworkEventsToGlobePoints([freshNetEvent]),
      itemCount: 1,
    };

    // Pure helper checks.
    expect(
      excludeOverlayOwnedEvents(
        [mockNetworkStreamEvent, mockNonNetworkStreamEvent],
        [layerDef],
      ).map((e) => e.id),
    ).toEqual(['ev-env-1']);
    const netOffLayer = applyFiltersToEventBackedLayer(layerDef, {
      categories: new Set(['environmental']),
      severities: new Set(['critical', 'high', 'medium', 'low']),
      cutoffMs: Date.now() - 86_400_000,
      search: '',
    });
    expect(netOffLayer.itemCount).toBe(0);
    expect(netOffLayer.points).toEqual([]);

    const sevFilteredLayer = applyFiltersToEventBackedLayer(layerDef, {
      categories: new Set(['network']),
      severities: new Set(['low']),
      cutoffMs: Date.now() - 86_400_000,
      search: '',
    });
    expect(sevFilteredLayer.itemCount).toBe(0);

    // Mounted WorldMapPage integration test (Codex P2-14).
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/capabilities')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () =>
            JSON.stringify({ maritime: { available: false, source: 'AISStream' }, plugins: {} }),
          json: async () => ({ maritime: { available: false, source: 'AISStream' }, plugins: {} }),
        };
      }
      if (url.includes('/api/events/recent')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify([freshNetEvent]),
          json: async () => [freshNetEvent],
        };
      }
      return {
        ok: false,
        status: 404,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => '{}',
        json: async () => ({}),
      };
    }) as unknown as typeof fetch;

    render(<WorldMapPage />);

    // Layer OFF initially: network event renders once in base events.
    await waitFor(() => {
      expect(mockGlobeCapture.events.map((e) => e.id).sort()).toEqual([
        'ev-env-1',
        'ioda-country-DE-bgp-1798350300-critical',
      ]);
      expect(mockGlobeCapture.layers.find((l) => l.id === 'netops-outages')?.enabled).toBe(false);
    });

    // Open LAYERS drawer and enable netops-outages.
    fireEvent.click(screen.getByRole('button', { name: /LAYERS/i }));
    const drawer = screen.getByTestId('globe-layer-drawer');
    const netopsRow = drawer.querySelector('div')
      ? screen.getByText('Network Outages (24h)').closest('div.p-2\\.5')
      : null;
    expect(netopsRow).not.toBeNull();
    const toggleBtn = netopsRow!.querySelector('button')!;
    fireEvent.click(toggleBtn);

    await waitFor(() => {
      const layer = mockGlobeCapture.layers.find((l) => l.id === 'netops-outages');
      expect(layer?.enabled).toBe(true);
      expect(layer?.points?.map((p) => p.id)).toEqual(['ioda-country-DE-bgp-1798350300-critical']);
      expect(mockGlobeCapture.events.map((e) => e.id)).toEqual(['ev-env-1']);
    });

    // Toggle NET category chip off: removes network event from BOTH base events and overlay layer.
    fireEvent.click(screen.getByRole('button', { name: /^NET\b/i }));
    await waitFor(() => {
      const layer = mockGlobeCapture.layers.find((l) => l.id === 'netops-outages');
      expect(layer?.points).toEqual([]);
      expect(layer?.itemCount).toBe(0);
      expect(mockGlobeCapture.events.map((e) => e.id)).toEqual(['ev-env-1']);
    });

    // Re-enable NET, then filter by search query matching only Tokyo.
    fireEvent.click(screen.getByRole('button', { name: /^NET\b/i }));
    fireEvent.change(screen.getByPlaceholderText(/search a place or keyword/i), {
      target: { value: 'tokyo' },
    });
    await waitFor(() => {
      const layer = mockGlobeCapture.layers.find((l) => l.id === 'netops-outages');
      expect(layer?.points).toEqual([]);
      expect(layer?.itemCount).toBe(0);
      expect(mockGlobeCapture.events.map((e) => e.id)).toEqual(['ev-env-1']);
    });

    // Clear search, select the overlay object, then disable NET -> stale selectedObject flyout closes (Claude P2-13).
    fireEvent.change(screen.getByPlaceholderText(/search a place or keyword/i), {
      target: { value: '' },
    });
    await waitFor(() => {
      expect(mockGlobeCapture.layers.find((l) => l.id === 'netops-outages')?.itemCount).toBe(1);
    });
    act(() => {
      mockGlobeCapture.onObjectClick?.({
        layerId: 'netops-outages',
        layerName: 'Network Outages (24h)',
        kind: 'points',
        objectId: freshNetEvent.id,
        label: freshNetEvent.title,
        lat: 51.17,
        lng: 10.45,
        accentColor: '#FF1744',
        data: freshNetEvent,
      });
    });
    expect(screen.getByText(freshNetEvent.title)).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^NET\b/i }));
    await waitFor(() => {
      expect(screen.queryByText(freshNetEvent.title)).toBeNull();
    });
  });

  it('respects overlay enabled state and FPS budgets during deduplication and expires old events on periodic clock ticks', async () => {
    // 1. Disabled overlay never suppresses base events.
    const disabledLayer: GlobeLayerDefinition = {
      id: 'netops-outages',
      name: 'Network Outages (24h)',
      shortLabel: 'NETOPS',
      kind: 'points',
      accentColor: '#B388FF',
      enabled: false,
      capability: { status: 'available', source: 'IODA', pluginId: 'veritas.plugin.netops' },
      points: mapNetworkEventsToGlobePoints([sampleNetEvent]),
      itemCount: 1,
    };
    expect(excludeOverlayOwnedEvents([mockNetworkStreamEvent], [disabledLayer])).toHaveLength(1);

    // 2. FPS budget truncation falls overflow points back to base events (Claude P2-12) and global budgets subtract points/polylines.
    const manyEvents = Array.from({ length: 1_200 }, (_, i) => ({
      ...sampleNetEvent,
      id: `net-${i}`,
    }));
    const manyLayer: GlobeLayerDefinition = {
      ...disabledLayer,
      enabled: true,
      points: mapNetworkEventsToGlobePoints(manyEvents),
      itemCount: manyEvents.length,
    };
    expect(excludeOverlayOwnedEvents(manyEvents, [manyLayer], 1)).toHaveLength(700);
    expect(
      excludeOverlayOwnedEvents(
        manyEvents.slice(0, 200),
        [{ ...manyLayer, budget: { maxObjects: 300, minFps: 30 } }],
        0.3,
      ),
    ).toHaveLength(110);

    const reservedCount = GLOBAL_MAX_OVERLAY_OBJECTS - 10;
    const fillerPointsLayer: GlobeLayerDefinition = {
      id: 'filler-points',
      name: 'Filler Points',
      shortLabel: 'FILL',
      kind: 'points',
      accentColor: '#00E5FF',
      enabled: true,
      capability: { status: 'available', source: 'Test', pluginId: 'test.filler' },
      budget: { maxObjects: GLOBAL_MAX_OVERLAY_OBJECTS, minFps: 15 },
      points: Array.from({ length: reservedCount }, (_, i) => ({
        id: `fp-${i}`,
        lat: 10,
        lng: 20,
        label: `fp-${i}`,
      })),
      itemCount: reservedCount,
    };
    const netBatch20 = manyEvents.slice(0, 20);
    const netBatch20Layer: GlobeLayerDefinition = {
      ...disabledLayer,
      enabled: true,
      points: mapNetworkEventsToGlobePoints(netBatch20),
      itemCount: netBatch20.length,
    };
    expect(
      excludeOverlayOwnedEvents(netBatch20, [fillerPointsLayer, netBatch20Layer], 1),
    ).toHaveLength(10);

    const fillerPolylinesLayer: GlobeLayerDefinition = {
      id: 'filler-polylines',
      name: 'Filler Polylines',
      shortLabel: 'LINE',
      kind: 'polylines',
      accentColor: '#00E5FF',
      enabled: true,
      capability: { status: 'available', source: 'Test', pluginId: 'test.filler' },
      budget: {
        maxObjects: GLOBAL_MAX_OVERLAY_OBJECTS,
        maxVertices: GLOBAL_MAX_OVERLAY_OBJECTS * 2,
        minFps: 15,
      },
      polylines: Array.from({ length: reservedCount }, (_, i) => ({
        id: `pl-${i}`,
        coordinates: [
          [10, 20],
          [11, 21],
        ] as Array<[number, number]>,
        label: `pl-${i}`,
      })),
      itemCount: reservedCount,
    };
    expect(
      excludeOverlayOwnedEvents(netBatch20, [fillerPolylinesLayer, netBatch20Layer], 1),
    ).toHaveLength(10);

    // 3. Periodic clock expires a 59m59s-old event under 1h window in BOTH base events and overlay within 30s (no overlay refetch).
    jest.useFakeTimers();
    const baseMs = Date.parse('2026-12-28T06:00:00.000Z');
    jest.setSystemTime(baseMs);
    const almostExpiredIso = new Date(baseMs - (59 * 60 + 59) * 1000).toISOString();
    const expiringStreamEv: GlobalEvent = {
      ...mockNetworkStreamEvent,
      id: 'exp-net-1',
      timestamp: almostExpiredIso,
    };
    const expiringOverlayEv: NetOpsGlobeEvent = {
      ...sampleNetEvent,
      id: 'exp-net-1',
      timestamp: almostExpiredIso,
    };
    mockStreamEvents = [expiringStreamEv];
    let overlayFetchCount = 0;
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/capabilities')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () =>
            JSON.stringify({ maritime: { available: false, source: 'AISStream' }, plugins: {} }),
          json: async () => ({ maritime: { available: false, source: 'AISStream' }, plugins: {} }),
        };
      }
      overlayFetchCount += 1;
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify([expiringOverlayEv]),
        json: async () => [expiringOverlayEv],
      };
    }) as unknown as typeof fetch;

    try {
      const { unmount } = render(<WorldMapPage />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      fireEvent.click(screen.getByTestId('set-range-1h'));
      fireEvent.click(screen.getByRole('button', { name: /LAYERS/i }));
      const netopsRow = screen.getByText('Network Outages (24h)').closest('div.p-2\\.5')!;
      await act(async () => {
        fireEvent.click(netopsRow.querySelector('button')!);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(overlayFetchCount).toBe(1);
      expect(mockGlobeCapture.layers.find((l) => l.id === 'netops-outages')?.itemCount).toBe(1);

      await act(async () => {
        await jest.advanceTimersByTimeAsync(30_000);
      });
      expect(overlayFetchCount).toBe(1);
      expect(mockGlobeCapture.layers.find((l) => l.id === 'netops-outages')?.itemCount).toBe(0);
      expect(mockGlobeCapture.events).toHaveLength(0);
      unmount();
    } finally {
      jest.useRealTimers();
      mockStreamEvents = [mockNetworkStreamEvent, mockNonNetworkStreamEvent];
    }
  });

  it('closes selectedObject flyout and falls truncated overlay points back to base events when FPS budget drops', async () => {
    const freshIso = new Date().toISOString();
    const fpsOverlayEvents: NetOpsGlobeEvent[] = Array.from({ length: 200 }, (_, i) => ({
      ...sampleNetEvent,
      id: `net-fps-${i}`,
      title: `NetOps FPS Event #${i}`,
      timestamp: freshIso,
    }));
    const fpsStreamEvents: GlobalEvent[] = fpsOverlayEvents.map((ev) => ({
      ...mockNetworkStreamEvent,
      id: ev.id,
      title: ev.title,
      timestamp: freshIso,
    }));
    mockStreamEvents = fpsStreamEvents;
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/capabilities')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () =>
            JSON.stringify({ maritime: { available: false, source: 'AISStream' }, plugins: {} }),
          json: async () => ({ maritime: { available: false, source: 'AISStream' }, plugins: {} }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify(fpsOverlayEvents),
        json: async () => fpsOverlayEvents,
      };
    }) as unknown as typeof fetch;

    try {
      render(<WorldMapPage />);
      fireEvent.click(screen.getByRole('button', { name: /LAYERS/i }));
      const netopsRow = screen.getByText('Network Outages (24h)').closest('div.p-2\\.5')!;
      fireEvent.click(netopsRow.querySelector('button')!);
      await waitFor(() => {
        expect(mockGlobeCapture.layers.find((l) => l.id === 'netops-outages')?.itemCount).toBe(200);
        expect(mockGlobeCapture.events).toHaveLength(0);
      });

      const evictedEv = fpsOverlayEvents[199]!;
      act(() => {
        mockGlobeCapture.onObjectClick?.({
          layerId: 'netops-outages',
          layerName: 'Network Outages (24h)',
          kind: 'points',
          objectId: evictedEv.id,
          label: evictedEv.title,
          lat: 51.17,
          lng: 10.45,
          accentColor: '#FF1744',
          data: evictedEv,
        });
      });
      expect(screen.getByText(evictedEv.title)).not.toBeNull();

      act(() => {
        mockGlobeCapture.onFpsBudgetChange?.({ fps: 18, scale: 0.3 });
      });
      await waitFor(() => {
        // netops-outages declares budget.maxObjects=300; at scale 0.3 only 90 render, leaving 110 fallback base events.
        expect(mockGlobeCapture.events).toHaveLength(110);
        expect(mockGlobeCapture.events[0]?.id).toBe('net-fps-90');
        expect(screen.queryByText(evictedEv.title)).toBeNull();
      });
    } finally {
      mockStreamEvents = [mockNetworkStreamEvent, mockNonNetworkStreamEvent];
    }
  });

  it('handles malformed network events without throwing and refreshes open selectedObject inspection details on poll updates', async () => {
    // 1. Missing source on a low-severity network event never throws in mapNetworkEventsToGlobePoints or NetOpsGlobeLayer (Codex P2-13).
    const malformedNetEvent = {
      id: 'malformed-net-1',
      category: 'network',
      severity: 'low',
      title: 'Malformed network alert',
      timestamp: new Date().toISOString(),
      location: { lat: 48.1, lng: 11.5, label: 'Munich' },
    } as unknown as NetOpsGlobeEvent;
    const mapped = mapNetworkEventsToGlobePoints([malformedNetEvent]);
    expect(mapped).toHaveLength(1);
    expect(mapped[0]?.color).toBe('#B388FF');

    const registered: Array<GlobeLayerDefinition | null> = [];
    const { unmount: unmountLayer } = render(
      <NetOpsGlobeLayer
        active={true}
        onRegisterLayer={(l) => registered.push(l)}
        fetchEvents={jest.fn(async () => [malformedNetEvent])}
      />,
    );
    await waitFor(() => {
      expect(registered[registered.length - 1]?.itemCount).toBe(1);
    });
    unmountLayer();

    // 2. Live selectedObject inspection refreshes when a poll returns updated title/severity for the same ID (Codex P2-12).
    jest.useFakeTimers();
    const baseMs = Date.parse('2026-12-28T06:00:00.000Z');
    jest.setSystemTime(baseMs);
    const freshIso = new Date(baseMs).toISOString();
    const initialEv: NetOpsGlobeEvent = {
      ...sampleNetEvent,
      id: 'refresh-net-1',
      title: 'OLD OBSERVATION',
      severity: 'high',
      timestamp: freshIso,
    };
    const updatedEv: NetOpsGlobeEvent = {
      ...initialEv,
      title: 'UPDATED OBSERVATION',
      severity: 'critical',
      timestamp: new Date(baseMs + 60_000).toISOString(),
    };
    let overlayPoll = 0;
    mockStreamEvents = [];
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/capabilities')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () =>
            JSON.stringify({ maritime: { available: false, source: 'AISStream' }, plugins: {} }),
          json: async () => ({ maritime: { available: false, source: 'AISStream' }, plugins: {} }),
        };
      }
      overlayPoll += 1;
      const body = overlayPoll === 1 ? [initialEv] : [updatedEv];
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify(body),
        json: async () => body,
      };
    }) as unknown as typeof fetch;

    try {
      const { unmount } = render(<WorldMapPage />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      fireEvent.click(screen.getByRole('button', { name: /LAYERS/i }));
      const netopsRow = screen.getByText('Network Outages (24h)').closest('div.p-2\\.5')!;
      await act(async () => {
        fireEvent.click(netopsRow.querySelector('button')!);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(overlayPoll).toBe(1);
      act(() => {
        mockGlobeCapture.onObjectClick?.({
          layerId: 'netops-outages',
          layerName: 'Network Outages (24h)',
          kind: 'points',
          objectId: initialEv.id,
          label: initialEv.title,
          lat: initialEv.location.lat,
          lng: initialEv.location.lng,
          accentColor: '#B388FF',
          data: initialEv,
        });
      });
      expect(screen.getByText('OLD OBSERVATION')).not.toBeNull();

      await act(async () => {
        await jest.advanceTimersByTimeAsync(61_000);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(overlayPoll).toBeGreaterThanOrEqual(2);
      expect(screen.getByText('UPDATED OBSERVATION')).not.toBeNull();
      expect(screen.queryByText('OLD OBSERVATION')).toBeNull();
      unmount();
    } finally {
      jest.useRealTimers();
      mockStreamEvents = [mockNetworkStreamEvent, mockNonNetworkStreamEvent];
    }
  });

  it('guards malformed provenance fields, drops non-finite timestamps, and normalizes live object selection', () => {
    // 1. Malformed provenance fields never crash inspection formatting (Codex P2-14).
    const badProvSelection = {
      layerId: 'netops-outages',
      layerName: 'Network Outages (24h)',
      kind: 'points',
      objectId: 'bad-prov-1',
      label: 'Bad provenance event',
      lat: 51.17,
      lng: 10.45,
      accentColor: '#FF1744',
      data: {
        ...sampleNetEvent,
        id: 'bad-prov-1',
        provenance: {
          sourceTier: { nested: true },
          observationType: 42,
          rawRef: { url: 'https://example.com' },
        },
      } as unknown as NetOpsGlobeEvent,
    } satisfies GlobeObjectSelection<NetOpsGlobeEvent>;
    const inspection = formatNetOpsObjectInspection(badProvSelection);
    expect(inspection.fields.some((f) => f.label === 'Source Tier')).toBe(false);
    expect(inspection.fields.some((f) => f.label === 'Observation')).toBe(false);
    expect(inspection.fields.some((f) => f.label === 'Raw Ref')).toBe(false);

    // 2. Non-finite timestamps are dropped by event-backed layer filters (Codex P2-15).
    const layerWithInvalidTs: GlobeLayerDefinition = {
      id: 'netops-outages',
      name: 'Network Outages (24h)',
      kind: 'points',
      enabled: true,
      accentColor: '#FF1744',
      capability: { status: 'available' },
      itemCount: 2,
      points: [
        {
          id: 'bad-ts',
          lat: 51,
          lng: 10,
          label: 'Bad TS',
          data: { category: 'network', severity: 'critical', timestamp: 'invalid' },
        },
        {
          id: 'good-ts',
          lat: 35,
          lng: 51,
          label: 'Good TS',
          data: { category: 'network', severity: 'critical', timestamp: '2026-12-28T05:00:00Z' },
        },
      ],
    };
    const filtered = applyFiltersToEventBackedLayer(layerWithInvalidTs, {
      categories: new Set(['network']),
      severities: new Set(['critical']),
      cutoffMs: Date.parse('2026-12-28T00:00:00Z'),
      search: '',
    });
    expect(filtered.points?.map((p) => p.id)).toEqual(['good-ts']);

    // 3. resolveLiveObjectSelection normalizes null/invalid entries and refreshes position + color (Claude P2-7, P2-9).
    const movedPointSelection: GlobeObjectSelection = {
      layerId: 'netops-outages',
      layerName: 'Network Outages (24h)',
      kind: 'points',
      objectId: 'pt-1',
      label: 'Old',
      lat: 1,
      lng: 2,
      accentColor: '#000000',
      data: {},
    };
    const refreshedPoint = resolveLiveObjectSelection(movedPointSelection, {
      id: 'netops-outages',
      name: 'Network Outages (24h)',
      kind: 'points',
      enabled: true,
      accentColor: '#123456',
      capability: { status: 'available' },
      itemCount: 2,
      points: [
        null as unknown as NonNullable<GlobeLayerDefinition['points']>[number],
        {
          id: 'pt-1',
          lat: 48.8,
          lng: 2.3,
          color: '#00FF00',
          label: 'Moved',
          data: { updated: true },
        },
      ],
    });
    expect(refreshedPoint.lat).toBe(48.8);
    expect(refreshedPoint.lng).toBe(2.3);
    expect(refreshedPoint.accentColor).toBe('#00FF00');
    expect(refreshedPoint.label).toBe('Moved');

    const polySelection: GlobeObjectSelection = {
      layerId: 'zones',
      layerName: 'Zones',
      kind: 'polygons',
      objectId: 'poly-1',
      label: 'Zone',
      lat: 0,
      lng: 0,
      accentColor: '#AAAAAA',
      data: {},
    };
    const refreshedPoly = resolveLiveObjectSelection(polySelection, {
      id: 'zones',
      name: 'Zones',
      kind: 'polygons',
      enabled: true,
      accentColor: '#999999',
      capability: { status: 'available' },
      itemCount: 1,
      polygons: [
        {
          id: 'poly-1',
          label: 'Zone Updated',
          fillColor: '#224466',
          ring: [null as unknown as [number, number], [999, 3], [10, 20], [10, 30], [20, 40]],
          data: {},
        },
      ],
    });
    expect(refreshedPoly.lat).toBeCloseTo(40 / 3, 5);
    expect(refreshedPoly.lng).toBeCloseTo(30, 5);
    expect(refreshedPoly.accentColor).toBe('#224466');

    // 4. Null point inside a non-netops-outages event-backed layer never throws during filter detection (Codex P2-8, Claude P2-10).
    const otherLayerWithNullPoint: GlobeLayerDefinition = {
      id: 'other-plugin',
      name: 'Other Plugin Layer',
      kind: 'points',
      enabled: true,
      accentColor: '#00AAFF',
      capability: { status: 'available' },
      itemCount: 2,
      points: [
        null as unknown as NonNullable<GlobeLayerDefinition['points']>[number],
        {
          id: 'valid-net-pt',
          lat: 35,
          lng: 51,
          label: 'Valid Network Point',
          data: { category: 'network', severity: 'critical', timestamp: '2026-12-28T05:00:00Z' },
        },
      ],
    };
    const filteredOther = applyFiltersToEventBackedLayer(otherLayerWithNullPoint, {
      categories: new Set(['network']),
      severities: new Set(['critical']),
      cutoffMs: Date.parse('2026-12-28T00:00:00Z'),
      search: '',
    });
    expect(filteredOther.points?.map((p) => p.id)).toEqual(['valid-net-pt']);

    // 5. Non-array points collections never throw and normalize stale itemCount to [] / 0 (Codex P2-7, P2-9, Claude P2-8).
    const malformedCollectionLayer: GlobeLayerDefinition = {
      id: 'netops-outages',
      name: 'Network Outages (24h)',
      kind: 'points',
      enabled: true,
      accentColor: '#FF1744',
      capability: { status: 'available' },
      itemCount: 7,
      points: {} as unknown as GlobeLayerDefinition['points'],
    };
    const normalizedMalformed = applyFiltersToEventBackedLayer(malformedCollectionLayer, {
      categories: new Set(['network']),
      severities: new Set(['critical']),
      cutoffMs: Date.parse('2026-12-28T00:00:00Z'),
      search: '',
    });
    expect(normalizedMalformed.points).toEqual([]);
    expect(normalizedMalformed.itemCount).toBe(0);
    expect(() => collectRenderedOverlayObjectIds([malformedCollectionLayer])).not.toThrow();
    expect(() =>
      collectRenderedOverlayObjectIds([{ ...malformedCollectionLayer, id: 'other-plugin' }]),
    ).not.toThrow();
    expect(() =>
      resolveLiveObjectSelection(movedPointSelection, malformedCollectionLayer),
    ).not.toThrow();

    // 6. Malformed overlay events missing timestamp or severity are dropped by active filters (Codex R23 P2-6).
    const missingFieldsLayer: GlobeLayerDefinition = {
      id: 'netops-outages',
      name: 'Network Outages (24h)',
      kind: 'points',
      enabled: true,
      accentColor: '#FF1744',
      capability: { status: 'available' },
      itemCount: 3,
      points: [
        {
          id: 'missing-ts',
          lat: 35,
          lng: 51,
          label: 'Missing TS',
          data: { category: 'network', severity: 'critical' },
        },
        {
          id: 'missing-sev',
          lat: 36,
          lng: 52,
          label: 'Missing Sev',
          data: { category: 'network', timestamp: '2026-12-28T05:00:00Z' },
        },
        {
          id: 'valid-pt',
          lat: 37,
          lng: 53,
          label: 'Valid Pt',
          data: { category: 'network', severity: 'critical', timestamp: '2026-12-28T05:00:00Z' },
        },
      ],
    };
    const filteredMissing = applyFiltersToEventBackedLayer(missingFieldsLayer, {
      categories: new Set(['network']),
      severities: new Set(['critical']),
      cutoffMs: Date.parse('2026-12-28T00:00:00Z'),
      search: '',
    });
    expect(filteredMissing.points?.map((p) => p.id)).toEqual(['valid-pt']);
    expect(filteredMissing.itemCount).toBe(1);
    expect([
      ...(collectRenderedOverlayObjectIds([filteredMissing]).get('netops-outages') ?? []),
    ]).toEqual(['valid-pt']);
  });

  it('retains ongoing and overlapping closed outages past the 24h cutoff while dropping expired and unknown-end events', () => {
    const cutoffMs = Date.parse('2026-12-27T05:40:00.000Z');
    const makeEv = (
      id: string,
      timestamp: string,
      metadata: Record<string, unknown>,
    ): NetOpsGlobeEvent => ({
      id,
      source: 'Cloudflare Radar',
      category: 'network',
      severity: 'high',
      title: `Outage ${id}`,
      timestamp,
      location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
      metadata,
    });
    const events: NetOpsGlobeEvent[] = [
      makeEv('ongoing-out', '2026-12-26T00:00:00.000Z', { ongoing: true, endDate: null }),
      makeEv('overlap-closed', '2026-12-26T00:00:00.000Z', {
        ongoing: false,
        endDate: '2026-12-27T17:40:00.000Z',
      }),
      makeEv('expired-closed', '2026-12-26T00:00:00.000Z', {
        ongoing: false,
        endDate: '2026-12-26T23:40:00.000Z',
      }),
      makeEv('unknown-end-old', '2026-12-26T00:00:00.000Z', {}),
    ];
    const points = mapNetworkEventsToGlobePoints(events);
    const layerDef: GlobeLayerDefinition = {
      id: 'netops-outages',
      name: 'Network Outages',
      kind: 'points',
      enabled: true,
      itemCount: points.length,
      accentColor: '#FF9100',
      capability: {
        status: 'available',
        source: 'Cloudflare Radar',
        pluginId: 'veritas.plugin.netops',
      },
      points,
    };
    const filtered = applyFiltersToEventBackedLayer(layerDef, {
      categories: new Set(['network']),
      severities: new Set(['high']),
      cutoffMs,
      search: '',
    });
    expect(filtered.points?.map((p) => p.id)).toEqual(['ongoing-out', 'overlap-closed']);
    const ongoingSelection: GlobeObjectSelection<NetOpsGlobeEvent> = {
      layerId: 'netops-outages',
      layerName: 'Network Outages',
      objectId: 'ongoing-out',
      kind: 'points',
      label: 'Outage ongoing-out',
      lat: 32,
      lng: 53,
      accentColor: '#FF9100',
      data: events[0]!,
    };
    const inspection = formatNetOpsObjectInspection(ongoingSelection);
    expect(inspection.fields).toContainEqual({
      label: 'Observed',
      value: '2026-12-26T00:00:00.000Z',
    });
    expect(inspection.fields).toContainEqual({ label: 'Status', value: 'Ongoing' });
  });

  it('enforces the 24h staleness cap on ongoing outages in filtering and inspection (R49)', () => {
    const nowMs = Date.parse('2026-12-28T05:40:00.000Z');
    const cutoffMs = nowMs - 24 * 60 * 60 * 1000;
    const startedIso = new Date(nowMs - 48 * 60 * 60 * 1000).toISOString();
    const staleIngestedIso = new Date(nowMs - 30 * 60 * 60 * 1000).toISOString();
    const staleUntilIso = new Date(nowMs - 6 * 60 * 60 * 1000).toISOString();

    const staleWithProv: NetOpsGlobeEvent = {
      id: 'stale-prov',
      source: 'Cloudflare Radar',
      category: 'network',
      severity: 'high',
      title: 'Stale outage (prov)',
      timestamp: startedIso,
      location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
      metadata: { ongoing: true, endDate: null },
      provenance: {
        sourceTier: 'tier-1',
        observationType: 'sensor',
        observedAt: startedIso,
        ingestedAt: staleIngestedIso,
        degradedMode: false,
      },
    };
    const staleWithUntil: NetOpsGlobeEvent = {
      ...staleWithProv,
      id: 'stale-until',
      metadata: { ongoing: true, endDate: null, ongoingUntil: staleUntilIso },
      provenance: undefined,
    };
    expect(isEventActiveAtCutoff(staleWithProv, cutoffMs, nowMs)).toBe(false);
    expect(isEventActiveAtCutoff(staleWithUntil, cutoffMs, nowMs)).toBe(false);

    const inspection = formatNetOpsObjectInspection(
      {
        layerId: 'netops-outages',
        layerName: 'Network Outages',
        objectId: 'stale-prov',
        kind: 'points',
        label: 'Stale outage',
        lat: 32,
        lng: 53,
        accentColor: '#FF9100',
        data: staleWithProv,
      },
      nowMs,
    );
    expect(inspection.fields).toContainEqual({
      label: 'Status',
      value: 'Stale (unconfirmed >24h)',
    });
  });
});
