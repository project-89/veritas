import { act, render, waitFor } from '@testing-library/react';
import type { GlobeLayerDefinition, GlobeObjectSelection } from '@veritas/shared/types';
import {
  formatNetOpsObjectInspection,
  mapNetworkEventsToGlobePoints,
  NetOpsGlobeLayer,
  type NetOpsGlobeEvent,
} from '@veritas/plugin-netops';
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

  afterEach(() => {
    global.fetch = originalFetch;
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

  it('does not fetch when inactive, polls when active, and unregisters on unmount', async () => {
    const fetchMock = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => [sampleNetEvent],
    })) as unknown as typeof fetch;
    global.fetch = fetchMock;

    const registered: Array<GlobeLayerDefinition | null> = [];
    const onRegisterLayer = jest.fn((layer: GlobeLayerDefinition | null) => {
      registered.push(layer);
    });

    const { rerender, unmount } = render(
      <NetOpsGlobeLayer active={false} onRegisterLayer={onRegisterLayer} />,
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(registered[registered.length - 1]).toMatchObject({
      id: 'netops-outages',
      enabled: false,
      itemCount: 0,
    });

    await act(async () => {
      rerender(<NetOpsGlobeLayer active={true} onRegisterLayer={onRegisterLayer} />);
    });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/events/recent?category=network&limit=200',
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(registered[registered.length - 1]?.itemCount).toBe(1);
    });
    expect(registered[registered.length - 1]?.enabled).toBe(true);

    unmount();
    expect(registered[registered.length - 1]).toBeNull();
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
