import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import WorldMapPage from '../app/worldmap/page';
import {
  formatRelativeFreshness,
  formatUtcTimestamp,
  VesselDetailFlyout,
} from '../components/nerv/vessel-detail-flyout';
import type { VesselRecord } from '../lib/api';
import type { GlobalEvent } from '../lib/global-event.types';
import {
  computeVesselOrientationBasis,
  hasValidCourse,
  hasValidSpeed,
  normalizeVesselsForGlobe,
} from '../lib/vessel-globe-math';

const mockEvent: GlobalEvent = {
  id: 'ev-1',
  category: 'maritime',
  severity: 'high',
  magnitude: 0.7,
  title: 'Strait Advisory',
  description: 'Commercial traffic advisory',
  source: 'GDACS',
  timestamp: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
  location: { lat: 26.2, lng: 56.3, label: 'Strait of Hormuz', region: 'me' },
  metadata: {},
};

const mockCargoVessel: VesselRecord = {
  mmsi: 123456789,
  name: 'MV PACIFIC STAR',
  shipClass: 'cargo',
  lat: 26.1234,
  lng: 56.5678,
  sog: 12.4,
  cog: 90,
  destination: 'SINGAPORE',
  updatedAt: Date.now() - 5 * 60 * 1000,
};

const mockTankerVessel: VesselRecord = {
  mmsi: 987654321,
  name: '987654321',
  shipClass: 'tanker',
  lat: 1.25,
  lng: 103.82,
  sog: 102.3,
  cog: 360,
  updatedAt: Date.now() - 2 * 60 * 60 * 1000,
};

let lastGlobeProps: {
  events: GlobalEvent[];
  onEventClick?: (event: GlobalEvent) => void;
  vessels?: VesselRecord[];
  onVesselClick?: (vessel: VesselRecord) => void;
} | null = null;

jest.mock('next/dynamic', () => () => {
  return function MockEventGlobe(props: NonNullable<typeof lastGlobeProps>) {
    lastGlobeProps = props;
    return (
      <div data-testid="mock-globe">
        <span data-testid="globe-vessel-count">{props.vessels?.length ?? 0}</span>
        <button
          type="button"
          data-testid="click-event"
          onClick={() => props.onEventClick?.(mockEvent)}
        >
          event
        </button>
        <button
          type="button"
          data-testid="click-vessel"
          onClick={() => props.vessels?.[0] && props.onVesselClick?.(props.vessels[0])}
        >
          vessel
        </button>
      </div>
    );
  };
});

jest.mock('../lib/use-event-stream', () => ({
  useEventStream: () => ({
    events: [mockEvent],
    connected: true,
    error: null,
  }),
}));

jest.mock('../components/nerv/event-filter-panel', () => ({
  EventFilterPanel: () => <div data-testid="filter-panel" />,
}));

jest.mock('../components/nerv/nerv-ticker', () => ({
  NervTicker: () => <div data-testid="ticker" />,
}));

function makeJsonResponse(body: unknown, ok = true, status = 200) {
  return {
    ok,
    status,
    statusText: ok ? 'OK' : 'Error',
    body: null,
    text: async () => JSON.stringify(body),
    json: async () => body,
  } as unknown as Response;
}

describe('VF-02 maritime vessels API helper', () => {
  const originalFetch = global.fetch;
  const originalApiKey = process.env['NEXT_PUBLIC_VERITAS_API_KEY'];

  afterEach(() => {
    global.fetch = originalFetch;
    if (originalApiKey === undefined) {
      delete process.env['NEXT_PUBLIC_VERITAS_API_KEY'];
    } else {
      process.env['NEXT_PUBLIC_VERITAS_API_KEY'] = originalApiKey;
    }
    jest.restoreAllMocks();
  });

  it('sends x-api-key, clamps limit, passes AbortSignal, and filters invalid records', async () => {
    process.env['NEXT_PUBLIC_VERITAS_API_KEY'] = 'maritime-test-key';
    const fetchMock = jest.fn().mockResolvedValue(
      makeJsonResponse({
        available: true,
        count: 3,
        vessels: [
          mockCargoVessel,
          { mmsi: 'bad', name: 'INVALID', shipClass: 'cargo', lat: 0, lng: 0, updatedAt: 1 },
          { ...mockTankerVessel, lat: 95 },
        ],
      }),
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    let api!: typeof import('../lib/api');
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      api = require('../lib/api') as typeof import('../lib/api');
    });

    const controller = new AbortController();
    const res = await api.fetchMaritimeVessels(9999, controller.signal);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/maritime/vessels?limit=2000');
    expect((init.headers as Record<string, string>)['x-api-key']).toBe('maritime-test-key');
    expect(init.signal).toBeDefined();
    expect(res.available).toBe(true);
    expect(res.count).toBe(1);
    expect(res.vessels).toEqual([mockCargoVessel]);
  });

  it('throws ApiError on malformed maritime payload', async () => {
    global.fetch = jest.fn().mockResolvedValue(makeJsonResponse({ nope: true })) as unknown as typeof fetch;

    let api!: typeof import('../lib/api');
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      api = require('../lib/api') as typeof import('../lib/api');
    });

    await expect(api.fetchMaritimeVessels()).rejects.toThrow('Invalid maritime vessels payload');
  });
});

describe('VF-02 vessel-globe-math', () => {
  const dot = (a: [number, number, number], b: [number, number, number]) =>
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (
    a: [number, number, number],
    b: [number, number, number],
  ): [number, number, number] => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
  const len = (a: [number, number, number]) => Math.hypot(a[0], a[1], a[2]);

  it('produces right-handed orthonormal bases across latitudes and headings', () => {
    for (const [lat, lng] of [
      [0, 0],
      [26.2, 56.3],
      [50.9, 1.4],
      [-33.8, 151.2],
      [90, 0],
      [-90, 45],
    ]) {
      for (const cog of [undefined, 0, 90, 180, 270, 360]) {
        const { right, forward, up } = computeVesselOrientationBasis(lat, lng, cog);
        expect(len(right)).toBeCloseTo(1, 6);
        expect(len(forward)).toBeCloseTo(1, 6);
        expect(len(up)).toBeCloseTo(1, 6);
        expect(dot(right, forward)).toBeCloseTo(0, 6);
        expect(dot(right, up)).toBeCloseTo(0, 6);
        expect(dot(forward, up)).toBeCloseTo(0, 6);
        const rf = cross(right, forward);
        expect(rf[0]).toBeCloseTo(up[0], 6);
        expect(rf[1]).toBeCloseTo(up[1], 6);
        expect(rf[2]).toBeCloseTo(up[2], 6);
      }
    }
  });

  it('rejects AIS unavailable sentinels and enforces 500-marker cap', () => {
    expect(hasValidCourse(0)).toBe(true);
    expect(hasValidCourse(359.9)).toBe(true);
    expect(hasValidCourse(360)).toBe(false);
    expect(hasValidSpeed(0)).toBe(true);
    expect(hasValidSpeed(102.3)).toBe(false);

    const many: VesselRecord[] = Array.from({ length: 520 }, (_, i) => ({
      ...mockCargoVessel,
      mmsi: 100000000 + i,
      cog: i === 0 ? 360 : 90,
    }));
    const normalized = normalizeVesselsForGlobe(many);
    expect(normalized).toHaveLength(500);
    expect(normalized[0]?.hasHeading).toBe(false);
    expect(normalized[1]?.hasHeading).toBe(true);
  });
});

describe('VF-02 VesselDetailFlyout', () => {
  it('renders cargo details, provenance, and handles close click', () => {
    const onClose = jest.fn();
    render(<VesselDetailFlyout vessel={mockCargoVessel} onClose={onClose} />);

    expect(screen.getByText('MV PACIFIC STAR')).toBeTruthy();
    expect(screen.getByText('CARGO')).toBeTruthy();
    expect(screen.getByText('MMSI 123456789')).toBeTruthy();
    expect(screen.getByText('26.1234, 56.5678')).toBeTruthy();
    expect(screen.getByText('12.4 kn')).toBeTruthy();
    expect(screen.getByText('90°')).toBeTruthy();
    expect(screen.getByText('SINGAPORE')).toBeTruthy();
    expect(screen.getByText('AISStream · Chokepoint commercial traffic')).toBeTruthy();
    expect(screen.getByText(formatUtcTimestamp(mockCargoVessel.updatedAt))).toBeTruthy();
    expect(screen.getByText(formatRelativeFreshness(mockCargoVessel.updatedAt))).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Close vessel detail' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows honest fallbacks when name, speed, course, and destination are missing or sentinel', () => {
    render(<VesselDetailFlyout vessel={mockTankerVessel} onClose={jest.fn()} />);

    expect(screen.getByRole('heading', { name: 'MMSI 987654321' })).toBeTruthy();
    expect(screen.getByText('TANKER')).toBeTruthy();
    expect(screen.getAllByText('Unavailable')).toHaveLength(2);
    expect(screen.getByText('Not reported')).toBeTruthy();
  });
});

describe('VF-02 WorldMapPage integration', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    lastGlobeProps = null;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('keeps VESSELS disabled and makes zero /api/maritime/vessels calls when unavailable', async () => {
    const fetchMock = jest.fn().mockResolvedValue(
      makeJsonResponse({
        connectors: [],
        feeds: { total: 0, tier1: 0, stateMedia: 0, publicBroadcaster: 0, domesticAudience: 0, languages: [] },
        signals: [],
        analysis: { llm: { available: false, chatModel: null, reasoningModel: null }, features: {} },
        maritime: {
          events: { available: false, source: 'GFW', eventTypes: [] },
          vessels: { available: false, source: 'AISStream' },
        },
        searchModes: [],
        timeRangeFormats: [],
      }),
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<WorldMapPage />);

    const btn = await screen.findByRole('button', { name: /VESSELS/i });
    await waitFor(() => {
      expect((btn as HTMLButtonElement).disabled).toBe(true);
    });
    expect(btn.textContent).toContain('OFF');
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/api/maritime/vessels'))).toBe(false);
  });

  it('disables VESSELS cleanly when /api/capabilities fails', async () => {
    const fetchMock = jest.fn().mockRejectedValue(new Error('network down'));
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<WorldMapPage />);

    const btn = await screen.findByRole('button', { name: /VESSELS/i });
    await waitFor(() => {
      expect((btn as HTMLButtonElement).disabled).toBe(true);
    });
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/api/maritime/vessels'))).toBe(false);
  });

  it('polls when toggled on, enforces mutual-exclusive flyouts, handles errors, and cleans up', async () => {
    jest.useFakeTimers();
    const abortSignals: AbortSignal[] = [];
    let vesselCallCount = 0;

    const fetchMock = jest.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes('/api/capabilities')) {
        return Promise.resolve(
          makeJsonResponse({
            connectors: [],
            feeds: { total: 0, tier1: 0, stateMedia: 0, publicBroadcaster: 0, domesticAudience: 0, languages: [] },
            signals: [],
            analysis: { llm: { available: false, chatModel: null, reasoningModel: null }, features: {} },
            maritime: {
              events: { available: false, source: 'GFW', eventTypes: [] },
              vessels: { available: true, source: 'AISStream (chokepoint cargo + tankers)' },
            },
            searchModes: [],
            timeRangeFormats: [],
          }),
        );
      }
      if (url.includes('/api/maritime/vessels')) {
        vesselCallCount += 1;
        if (init?.signal) abortSignals.push(init.signal);
        if (vesselCallCount === 1) {
          return Promise.resolve(
            makeJsonResponse({ available: true, count: 1, vessels: [mockCargoVessel] }),
          );
        }
        if (vesselCallCount === 2) {
          return Promise.resolve(makeJsonResponse({ error: 'Upstream hiccup' }, false, 502));
        }
        return Promise.resolve(
          makeJsonResponse({ available: false, count: 0, vessels: [] }),
        );
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const { unmount } = render(<WorldMapPage />);

    const btn = await screen.findByRole('button', { name: /VESSELS/i });
    await waitFor(() => {
      expect((btn as HTMLButtonElement).disabled).toBe(false);
    });
    expect(vesselCallCount).toBe(0);

    // Toggle on
    fireEvent.click(btn);
    await waitFor(() => {
      expect(screen.getByTestId('globe-vessel-count').textContent).toBe('1');
    });
    expect(screen.getByText('1 VESSELS LIVE')).toBeTruthy();

    // Mutual-exclusive flyouts
    fireEvent.click(screen.getByTestId('click-vessel'));
    expect(screen.getByText('MV PACIFIC STAR')).toBeTruthy();
    fireEvent.click(screen.getByTestId('click-event'));
    expect(screen.queryByText('MV PACIFIC STAR')).toBeNull();
    expect(screen.getByText('Strait Advisory')).toBeTruthy();

    // Next 60s poll fails non-blockingly and retains vessels
    await act(async () => {
      jest.advanceTimersByTime(60_000);
    });
    await waitFor(() => {
      expect(screen.getByText(/Vessels:/i)).toBeTruthy();
    });
    expect(screen.getByTestId('globe-vessel-count').textContent).toBe('1');

    // Mid-session available:false flips toggle back to disabled and clears vessels
    await act(async () => {
      jest.advanceTimersByTime(60_000);
    });
    await waitFor(() => {
      expect((btn as HTMLButtonElement).disabled).toBe(true);
    });
    expect(screen.getByTestId('globe-vessel-count').textContent).toBe('0');

    unmount();
    expect(abortSignals.length).toBeGreaterThanOrEqual(1);
  });
});
