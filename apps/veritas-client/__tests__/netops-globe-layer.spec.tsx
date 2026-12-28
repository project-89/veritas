import { act, render, waitFor } from '@testing-library/react';
import {
  formatNetOpsObjectInspection,
  mapNetworkEventsToGlobePoints,
  NetOpsGlobeLayer,
  type NetOpsGlobeEvent,
} from '@veritas/plugin-netops';
import type { GlobeLayerDefinition, GlobeObjectSelection } from '@veritas/shared/types';
import type { SystemCapabilities } from '../lib/api';
import { derivePluginUnavailableLayers } from '../lib/globe-layer-registry';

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
      // eslint-disable-next-line @typescript-eslint/no-require-imports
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
});
