import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import WorldMapPage from '../app/worldmap/page';
import {
  formatCourse,
  formatRelativeFreshness,
  formatUtcTimestamp,
  VesselDetailFlyout,
} from '../components/nerv/vessel-detail-flyout';
import type { VesselRecord } from '../lib/api';
import type { GlobalEvent } from '../lib/global-event.types';
import {
  computeVesselMarkerScale,
  computeVesselOrientationBasis,
  hasValidCourse,
  hasValidSpeed,
  normalizeVesselsForGlobe,
  pickNearestFrontFacingVessel,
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

// Shared harness state for real EventGlobe component tests below.
const globeTestState: {
  throwOnPointsData: boolean;
  throwOnShowAtmosphere: boolean;
  rendererDisposed: number;
  canvas: HTMLCanvasElement | null;
  camera: { position: { set: (x: number, y: number, z: number) => void } } | null;
  globe: {
    children: unknown[];
    rotation: { x: number; y: number };
    getCoords: (lat: number, lng: number, alt?: number) => { x: number; y: number; z: number };
  } | null;
  controlsDisposed: number;
  destructorCalls: number;
  rafCallback: FrameRequestCallback | null;
} = {
  throwOnPointsData: false,
  throwOnShowAtmosphere: false,
  rendererDisposed: 0,
  canvas: null,
  camera: null,
  globe: null,
  controlsDisposed: 0,
  destructorCalls: 0,
  rafCallback: null,
};

jest.mock('three', () => {
  const actual = jest.requireActual('three');
  class MockWebGLRenderer {
    domElement: HTMLCanvasElement;
    constructor() {
      const c = document.createElement('canvas');
      c.getBoundingClientRect = () => ({
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        right: 1200,
        bottom: 800,
        width: 1200,
        height: 800,
        toJSON: () => ({}),
      });
      this.domElement = c;
      globeTestState.canvas = c;
    }
    setSize() {
      /* noop */
    }
    setPixelRatio() {
      /* noop */
    }
    render(scene: unknown, camera: { position: { set: (x: number, y: number, z: number) => void } }) {
      void scene;
      globeTestState.camera = camera;
    }
    dispose() {
      globeTestState.rendererDisposed += 1;
    }
  }
  return { ...actual, WebGLRenderer: MockWebGLRenderer };
});

jest.mock('three-globe', () => {
  const actualThree = jest.requireActual('three') as typeof import('three');
  function polar2Cartesian(lat: number, lng: number, relAltitude = 0) {
    const phi = ((90 - lat) * Math.PI) / 180;
    const theta = ((90 - lng) * Math.PI) / 180;
    const r = 100 * (1 + relAltitude);
    const phiSin = Math.sin(phi);
    return {
      x: r * phiSin * Math.cos(theta),
      y: r * Math.cos(phi),
      z: r * phiSin * Math.sin(theta),
    };
  }
  class MockThreeGlobe extends actualThree.Group {
    private mat = new actualThree.MeshPhongMaterial();
    constructor() {
      super();
      globeTestState.globe = this;
    }
    showGlobe() {
      return this;
    }
    showAtmosphere() {
      if (globeTestState.throwOnShowAtmosphere) {
        throw new Error('simulated showAtmosphere failure');
      }
      return this;
    }
    atmosphereColor() {
      return this;
    }
    atmosphereAltitude() {
      return this;
    }
    globeMaterial() {
      return this.mat;
    }
    polygonsData() {
      return this;
    }
    polygonCapColor() {
      return this;
    }
    polygonSideColor() {
      return this;
    }
    polygonStrokeColor() {
      return this;
    }
    polygonAltitude() {
      return this;
    }
    pointsData() {
      if (globeTestState.throwOnPointsData) {
        throw new Error('simulated init failure');
      }
      return this;
    }
    pointLat() {
      return this;
    }
    pointLng() {
      return this;
    }
    pointAltitude() {
      return this;
    }
    pointRadius() {
      return this;
    }
    pointColor() {
      return this;
    }
    pointResolution() {
      return this;
    }
    pointsTransitionDuration() {
      return this;
    }
    getCoords(lat: number, lng: number, alt = 0) {
      return polar2Cartesian(lat, lng, alt);
    }
    pauseAnimation() {
      /* noop */
    }
    _destructor() {
      globeTestState.destructorCalls += 1;
    }
  }
  return { __esModule: true, default: MockThreeGlobe };
});

jest.mock('three/examples/jsm/controls/OrbitControls.js', () => ({
  OrbitControls: class MockOrbitControls {
    enableDamping = false;
    dampingFactor = 0;
    enablePan = false;
    minDistance = 0;
    maxDistance = 0;
    rotateSpeed = 0;
    zoomSpeed = 0;
    addEventListener() {
      /* noop */
    }
    removeEventListener() {
      /* noop */
    }
    update() {
      /* noop */
    }
    dispose() {
      globeTestState.controlsDisposed += 1;
    }
  },
}));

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
    recordOverlayRevisions: jest.fn(),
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

function makeCapabilitiesResponse(available: boolean) {
  return makeJsonResponse({
    connectors: [],
    feeds: {
      total: 0,
      tier1: 0,
      stateMedia: 0,
      publicBroadcaster: 0,
      domesticAudience: 0,
      languages: [],
    },
    signals: [],
    analysis: {
      llm: { available: false, chatModel: null, reasoningModel: null },
      features: {},
    },
    maritime: {
      events: { available: false, source: 'GFW', eventTypes: [] },
      vessels: { available, source: 'AISStream (chokepoint cargo + tankers)' },
    },
    searchModes: [],
    timeRangeFormats: [],
  });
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

  it('sends x-api-key, clamps limits (including fractional/edge values), passes AbortSignal, and filters invalid records', async () => {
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

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/maritime/vessels?limit=2000');
    expect((init.headers as Record<string, string>)['x-api-key']).toBe('maritime-test-key');
    expect(init.signal).toBeDefined();
    expect(res.available).toBe(true);
    expect(res.count).toBe(1);
    expect(res.vessels).toEqual([mockCargoVessel]);

    for (const [input, expected] of [
      [0.5, 1],
      [0, 500],
      [-5, 500],
      [Number.NaN, 500],
      [Number.POSITIVE_INFINITY, 500],
      [12.9, 12],
    ] as const) {
      fetchMock.mockClear();
      await api.fetchMaritimeVessels(input);
      expect((fetchMock.mock.calls[0] as [string])[0]).toBe(
        `/api/maritime/vessels?limit=${expected}`,
      );
    }
  });

  it('throws ApiError on malformed maritime payload', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue(makeJsonResponse({ nope: true })) as unknown as typeof fetch;

    let api!: typeof import('../lib/api');
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      api = require('../lib/api') as typeof import('../lib/api');
    });

    await expect(api.fetchMaritimeVessels()).rejects.toThrow('Invalid maritime vessels payload');
  });

  it('computes capped from raw array length before filtering invalid records', async () => {
    const rawWithOneInvalid = [
      ...Array.from({ length: 499 }, (_, i) => ({
        ...mockCargoVessel,
        mmsi: 300000000 + i,
      })),
      { ...mockCargoVessel, mmsi: 399999999, lat: 99 },
    ];
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(
        makeJsonResponse({ available: true, count: 500, vessels: rawWithOneInvalid }),
      )
      .mockResolvedValueOnce(
        makeJsonResponse({ available: true, count: 1, vessels: [mockCargoVessel] }),
      ) as unknown as typeof fetch;

    let api!: typeof import('../lib/api');
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      api = require('../lib/api') as typeof import('../lib/api');
    });

    const cappedRes = await api.fetchMaritimeVessels(500);
    expect(cappedRes.rawCount).toBe(500);
    expect(cappedRes.count).toBe(499);
    expect(cappedRes.capped).toBe(true);

    const uncappedRes = await api.fetchMaritimeVessels(500);
    expect(uncappedRes.rawCount).toBe(1);
    expect(uncappedRes.count).toBe(1);
    expect(uncappedRes.capped).toBe(false);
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

  it('produces right-handed orthonormal bases matching known directions and three-globe up', () => {
    for (const [lat, lng] of [
      [0, 0],
      [26.2, 56.3],
      [50.9, 1.4],
      [-33.8, 151.2],
      [90, 0],
      [-90, 45],
    ]) {
      const phi = ((90 - lat) * Math.PI) / 180;
      const theta = ((90 - lng) * Math.PI) / 180;
      const expectedUp: [number, number, number] = [
        Math.sin(phi) * Math.cos(theta),
        Math.cos(phi),
        Math.sin(phi) * Math.sin(theta),
      ];
      for (const cog of [undefined, 0, 90, 180, 270, 360]) {
        const { right, forward, up } = computeVesselOrientationBasis(lat, lng, cog);
        expect(len(right)).toBeCloseTo(1, 6);
        expect(len(forward)).toBeCloseTo(1, 6);
        expect(len(up)).toBeCloseTo(1, 6);
        expect(up[0]).toBeCloseTo(expectedUp[0], 6);
        expect(up[1]).toBeCloseTo(expectedUp[1], 6);
        expect(up[2]).toBeCloseTo(expectedUp[2], 6);
        expect(dot(right, forward)).toBeCloseTo(0, 6);
        expect(dot(right, up)).toBeCloseTo(0, 6);
        expect(dot(forward, up)).toBeCloseTo(0, 6);
        const rf = cross(right, forward);
        expect(rf[0]).toBeCloseTo(up[0], 6);
        expect(rf[1]).toBeCloseTo(up[1], 6);
        expect(rf[2]).toBeCloseTo(up[2], 6);
      }
    }

    // Explicit cardinal heading directions at (0, 0) and (0, 90).
    for (const [lat, lng, cog, expected] of [
      [0, 0, 0, [0, 1, 0]],
      [0, 0, 90, [1, 0, 0]],
      [0, 0, 180, [0, -1, 0]],
      [0, 0, 270, [-1, 0, 0]],
      [0, 90, 90, [0, 0, -1]],
    ] as const) {
      const { forward } = computeVesselOrientationBasis(lat, lng, cog);
      expect(forward[0]).toBeCloseTo(expected[0], 6);
      expect(forward[1]).toBeCloseTo(expected[1], 6);
      expect(forward[2]).toBeCloseTo(expected[2], 6);
    }
  });

  it('scales markers down when zoomed in and picks nearest front-facing vessel in radius', () => {
    const far = computeVesselMarkerScale(550);
    const mid = computeVesselMarkerScale(340);
    const near = computeVesselMarkerScale(150);
    expect(far).toBeGreaterThan(mid);
    expect(mid).toBeGreaterThan(near);
    expect(near).toBeGreaterThanOrEqual(0.18);
    expect(computeVesselMarkerScale(Number.NaN)).toBeCloseTo(0.85, 6);

    const vA = { ...mockCargoVessel, mmsi: 111 };
    const vB = { ...mockCargoVessel, mmsi: 222 };
    const vBack = { ...mockCargoVessel, mmsi: 333 };
    const picked = pickNearestFrontFacingVessel(
      [
        { vessel: vBack, sx: 100, sy: 100, ndcZ: 0.2, facingDot: -0.5 },
        { vessel: vA, sx: 107, sy: 100, ndcZ: 0.1, facingDot: 0.9 },
        { vessel: vB, sx: 102, sy: 100, ndcZ: 0.1, facingDot: 0.9 },
      ],
      100,
      100,
      12,
    );
    expect(picked?.mmsi).toBe(222);

    const missed = pickNearestFrontFacingVessel(
      [{ vessel: vA, sx: 130, sy: 100, ndcZ: 0.1, facingDot: 0.9 }],
      100,
      100,
      12,
    );
    expect(missed).toBeNull();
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
    expect(screen.getByText('90.0°')).toBeTruthy();
    expect(screen.getByText('SINGAPORE')).toBeTruthy();
    expect(screen.getByText('AISStream · Chokepoint commercial traffic')).toBeTruthy();
    expect(screen.getByText(formatUtcTimestamp(mockCargoVessel.updatedAt))).toBeTruthy();
    expect(screen.getByText(formatRelativeFreshness(mockCargoVessel.updatedAt))).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Close vessel detail' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('formats 359.9° without turning it into the 360° sentinel and wraps 359.96° to 0.0°', () => {
    expect(formatCourse(359.9)).toBe('359.9°');
    expect(formatCourse(359.96)).toBe('0.0°');
    expect(formatCourse(360)).toBe('Unavailable');
    expect(formatCourse(undefined)).toBe('Unavailable');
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
    const fetchMock = jest.fn().mockResolvedValue(makeCapabilitiesResponse(false));
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<WorldMapPage />);

    const btn = await screen.findByRole('button', { name: /VESSELS/i });
    await waitFor(() => {
      expect((btn as HTMLButtonElement).disabled).toBe(true);
    });
    expect(btn.textContent).toContain('OFF');
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/api/maritime/vessels'))).toBe(
      false,
    );
  });

  it('re-checks capabilities repeatedly while unavailable (false -> false -> true)', async () => {
    jest.useFakeTimers();
    let capCalls = 0;
    const fetchMock = jest.fn().mockImplementation((url: string) => {
      if (url.includes('/api/capabilities')) {
        capCalls += 1;
        return Promise.resolve(makeCapabilitiesResponse(capCalls >= 3));
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const { unmount } = render(<WorldMapPage />);
    const btn = await screen.findByRole('button', { name: /VESSELS/i });
    await waitFor(() => {
      expect(capCalls).toBe(1);
      expect(btn.textContent).toContain('OFF');
      expect((btn as HTMLButtonElement).disabled).toBe(true);
    });

    await act(async () => {
      jest.advanceTimersByTime(60_000);
    });
    await waitFor(() => {
      expect(capCalls).toBe(2);
      expect(btn.textContent).toContain('OFF');
      expect((btn as HTMLButtonElement).disabled).toBe(true);
    });

    await act(async () => {
      jest.advanceTimersByTime(60_000);
    });
    await waitFor(() => {
      expect(capCalls).toBe(3);
      expect((btn as HTMLButtonElement).disabled).toBe(false);
    });
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/api/maritime/vessels'))).toBe(
      false,
    );
    unmount();
  });

  it('auto-recovers after transient capability error (false -> error -> true)', async () => {
    jest.useFakeTimers();
    let capCalls = 0;
    const fetchMock = jest.fn().mockImplementation((url: string) => {
      if (url.includes('/api/capabilities')) {
        capCalls += 1;
        if (capCalls === 1) return Promise.resolve(makeCapabilitiesResponse(false));
        if (capCalls === 2) return Promise.reject(new Error('transient restart error'));
        return Promise.resolve(makeCapabilitiesResponse(true));
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const { unmount } = render(<WorldMapPage />);
    const btn = await screen.findByRole('button', { name: /VESSELS/i });
    await waitFor(() => {
      expect(capCalls).toBe(1);
      expect(btn.textContent).toContain('OFF');
    });

    await act(async () => {
      jest.advanceTimersByTime(60_000);
    });
    await waitFor(() => {
      expect(capCalls).toBe(2);
      expect(btn.textContent).toContain('RETRY');
    });

    await act(async () => {
      jest.advanceTimersByTime(60_000);
    });
    await waitFor(() => {
      expect(capCalls).toBe(3);
      expect(btn.textContent).toContain('OFF');
      expect((btn as HTMLButtonElement).disabled).toBe(false);
    });
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/api/maritime/vessels'))).toBe(
      false,
    );
    unmount();
  });

  it('exposes retry state when /api/capabilities fails and recovers on click', async () => {
    let capCalls = 0;
    const fetchMock = jest.fn().mockImplementation((url: string) => {
      if (url.includes('/api/capabilities')) {
        capCalls += 1;
        return capCalls === 1
          ? Promise.reject(new Error('network down'))
          : Promise.resolve(makeCapabilitiesResponse(true));
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<WorldMapPage />);

    const btn = await screen.findByRole('button', { name: /VESSELS/i });
    await waitFor(() => {
      expect(btn.textContent).toContain('RETRY');
    });
    expect((btn as HTMLButtonElement).disabled).toBe(false);
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/api/maritime/vessels'))).toBe(
      false,
    );

    fireEvent.click(btn);
    await waitFor(() => {
      expect(btn.textContent).toContain('OFF');
      expect((btn as HTMLButtonElement).disabled).toBe(false);
    });
    expect(capCalls).toBe(2);
  });

  it('updates open flyout across polls, closes on disappearance, enforces cap label, and handles errors', async () => {
    jest.useFakeTimers();
    let vesselCallCount = 0;

    const updatedCargo: VesselRecord = {
      ...mockCargoVessel,
      lat: 26.9,
      lng: 56.9,
      sog: 14.2,
      destination: 'FUJAIRAH',
    };

    const cappedList: VesselRecord[] = [
      ...Array.from({ length: 499 }, (_, i) => ({
        ...mockCargoVessel,
        mmsi: 200000000 + i,
      })),
      { ...mockCargoVessel, mmsi: 299999999, lat: 99 },
    ];

    const fetchMock = jest.fn().mockImplementation((url: string) => {
      if (url.includes('/api/capabilities')) {
        return Promise.resolve(makeCapabilitiesResponse(true));
      }
      if (url.includes('/api/maritime/vessels')) {
        vesselCallCount += 1;
        if (vesselCallCount === 1) {
          return Promise.resolve(
            makeJsonResponse({ available: true, count: 1, vessels: [mockCargoVessel] }),
          );
        }
        if (vesselCallCount === 2) {
          return Promise.resolve(
            makeJsonResponse({ available: true, count: 1, vessels: [updatedCargo] }),
          );
        }
        if (vesselCallCount === 3) {
          return Promise.resolve(makeJsonResponse({ error: 'Upstream hiccup' }, false, 502));
        }
        if (vesselCallCount === 4) {
          return Promise.resolve(
            makeJsonResponse({ available: true, count: 500, vessels: cappedList }),
          );
        }
        if (vesselCallCount === 5) {
          return Promise.resolve(
            makeJsonResponse({ available: true, count: 1, vessels: [cappedList[0]!] }),
          );
        }
        return Promise.resolve(makeJsonResponse({ available: false, count: 0, vessels: [] }));
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<WorldMapPage />);

    const btn = await screen.findByRole('button', { name: /VESSELS/i });
    await waitFor(() => {
      expect((btn as HTMLButtonElement).disabled).toBe(false);
    });

    // Poll 1: open vessel flyout
    fireEvent.click(btn);
    await waitFor(() => {
      expect(screen.getByTestId('globe-vessel-count').textContent).toBe('1');
    });
    fireEvent.click(screen.getByTestId('click-vessel'));
    expect(screen.getByText('12.4 kn')).toBeTruthy();
    expect(screen.getByText('SINGAPORE')).toBeTruthy();

    // Poll 2: same MMSI updated -> open flyout refreshes live without re-clicking
    await act(async () => {
      jest.advanceTimersByTime(60_000);
    });
    await waitFor(() => {
      expect(screen.getByText('14.2 kn')).toBeTruthy();
    });
    expect(screen.getByText('FUJAIRAH')).toBeTruthy();
    expect(screen.getByText('26.9000, 56.9000')).toBeTruthy();

    // Poll 3: error retains vessels and shows non-blocking banner
    await act(async () => {
      jest.advanceTimersByTime(60_000);
    });
    await waitFor(() => {
      expect(screen.getByText(/Vessels:/i)).toBeTruthy();
    });
    expect(screen.getByTestId('globe-vessel-count').textContent).toBe('1');

    // Poll 4: 500 raw records (1 invalid -> 499 valid) omitting open MMSI -> retain with notice
    await act(async () => {
      jest.advanceTimersByTime(60_000);
    });
    await waitFor(() => {
      expect(screen.getByText('499+ VESSELS LIVE (CAPPED)')).toBeTruthy();
    });
    expect(btn.textContent).toContain('499+');
    expect(screen.getByText('MV PACIFIC STAR')).toBeTruthy();
    expect(screen.getByText(/Outside newest 500 cap/i)).toBeTruthy();

    // Poll 5: uncapped response omitting original MMSI -> flyout closes cleanly
    await act(async () => {
      jest.advanceTimersByTime(60_000);
    });
    await waitFor(() => {
      expect(screen.getByText('1 VESSELS LIVE')).toBeTruthy();
    });
    expect(screen.queryByText('MV PACIFIC STAR')).toBeNull();

    // Mutual-exclusive flyouts
    fireEvent.click(screen.getByTestId('click-vessel'));
    expect(screen.getByText('MV PACIFIC STAR')).toBeTruthy();
    fireEvent.click(screen.getByTestId('click-event'));
    expect(screen.queryByText('MV PACIFIC STAR')).toBeNull();
    expect(screen.getByText('Strait Advisory')).toBeTruthy();

    // Poll 6: mid-session available:false disables toggle and clears vessels
    await act(async () => {
      jest.advanceTimersByTime(60_000);
    });
    await waitFor(() => {
      expect((btn as HTMLButtonElement).disabled).toBe(true);
    });
    expect(screen.getByTestId('globe-vessel-count').textContent).toBe('0');
  });

  it('aborts in-flight vessel requests on toggle-off and unmount and ignores stale responses', async () => {
    jest.useFakeTimers();
    const pending: Array<{
      signal: AbortSignal;
      resolve: (res: Response) => void;
    }> = [];
    let vesselCalls = 0;

    global.fetch = jest.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes('/api/capabilities')) {
        return Promise.resolve(makeCapabilitiesResponse(true));
      }
      if (url.includes('/api/maritime/vessels')) {
        vesselCalls += 1;
        return new Promise<Response>((resolve) => {
          pending.push({ signal: init!.signal!, resolve });
        });
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    }) as unknown as typeof fetch;

    const { unmount } = render(<WorldMapPage />);
    const btn = await screen.findByRole('button', { name: /VESSELS/i });
    await waitFor(() => {
      expect((btn as HTMLButtonElement).disabled).toBe(false);
    });

    // Toggle on, then immediately toggle off while request is pending
    fireEvent.click(btn);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.signal.aborted).toBe(false);
    fireEvent.click(btn);
    expect(pending[0]?.signal.aborted).toBe(true);

    // Resolve stale response -> ignored, no follow-up polls
    await act(async () => {
      pending[0]?.resolve(
        makeJsonResponse({ available: true, count: 1, vessels: [mockCargoVessel] }),
      );
    });
    expect(screen.getByTestId('globe-vessel-count').textContent).toBe('0');
    await act(async () => {
      jest.advanceTimersByTime(120_000);
    });
    expect(vesselCalls).toBe(1);

    // Toggle on again, then unmount while request is pending
    fireEvent.click(btn);
    expect(pending).toHaveLength(2);
    expect(pending[1]?.signal.aborted).toBe(false);
    unmount();
    expect(pending[1]?.signal.aborted).toBe(true);

    await act(async () => {
      pending[1]?.resolve(
        makeJsonResponse({ available: true, count: 1, vessels: [mockCargoVessel] }),
      );
      jest.advanceTimersByTime(120_000);
    });
    expect(vesselCalls).toBe(2);
  });
});

describe('VF-02 EventGlobe vessel layer (real Three.js math)', () => {
  const originalFetch = global.fetch;
  const originalResizeObserver = global.ResizeObserver;
  const originalRaf = global.requestAnimationFrame;
  const originalCaf = global.cancelAnimationFrame;
  const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
  const originalClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');

  beforeEach(() => {
    globeTestState.throwOnPointsData = false;
    globeTestState.throwOnShowAtmosphere = false;
    globeTestState.rendererDisposed = 0;
    globeTestState.canvas = null;
    globeTestState.camera = null;
    globeTestState.globe = null;
    globeTestState.controlsDisposed = 0;
    globeTestState.destructorCalls = 0;
    globeTestState.rafCallback = null;

    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get: () => 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get: () => 800,
    });

    global.fetch = jest
      .fn()
      .mockResolvedValue(makeJsonResponse({ features: [] })) as unknown as typeof fetch;
    global.ResizeObserver = class {
      observe() {
        /* noop */
      }
      disconnect() {
        /* noop */
      }
      unobserve() {
        /* noop */
      }
    } as unknown as typeof ResizeObserver;
    global.requestAnimationFrame = (cb) => {
      globeTestState.rafCallback = cb;
      return 1;
    };
    global.cancelAnimationFrame = () => undefined;
  });

  afterEach(() => {
    if (originalClientWidth) {
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalClientWidth);
    }
    if (originalClientHeight) {
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', originalClientHeight);
    }
    global.fetch = originalFetch;
    global.ResizeObserver = originalResizeObserver;
    global.requestAnimationFrame = originalRaf;
    global.cancelAnimationFrame = originalCaf;
    jest.restoreAllMocks();
  });

  it('syncs pre-loaded vessels, selects visible vessel from orbited camera without spinning away, rejects right/middle/drag-back clicks, and disposes on unmount', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { EventGlobe } = require('../components/nerv/event-globe') as typeof import('../components/nerv/event-globe');
    const onVesselClick = jest.fn();

    const frontAtNegZ: VesselRecord = {
      ...mockCargoVessel,
      mmsi: 111111111,
      name: 'ANTIPODE VESSEL',
      lat: 0,
      lng: 180,
      cog: 90,
    };
    const backAtNegZ: VesselRecord = {
      ...mockTankerVessel,
      mmsi: 222222222,
      name: 'ORIGIN VESSEL',
      lat: 0,
      lng: 0,
      cog: undefined,
    };

    const { unmount } = render(
      <EventGlobe
        events={[]}
        vessels={[frontAtNegZ, backAtNegZ]}
        onVesselClick={onVesselClick}
      />,
    );

    await waitFor(() => {
      expect(globeTestState.canvas).not.toBeNull();
      expect(globeTestState.camera).not.toBeNull();
      expect(globeTestState.globe).not.toBeNull();
    });

    const vesselGroup = globeTestState.globe!.children.find(
      (c) => (c as { name?: string }).name === 'maritime-vessels',
    ) as { children: Array<{ userData: { vessel?: VesselRecord } }> };
    expect(vesselGroup.children).toHaveLength(2);

    // Orbit camera to (0, 0, -340) so (0, 180) is centered in front and (0, 0) is behind the globe.
    globeTestState.camera!.position.set(0, 0, -340);
    const cam = globeTestState.camera as unknown as {
      lookAt: (x: number, y: number, z: number) => void;
      updateMatrixWorld: () => void;
    };
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld();

    const canvas = globeTestState.canvas!;
    const initialRotY = globeTestState.globe!.rotation.y;

    // Right click & middle click are rejected.
    fireEvent.mouseDown(canvas, { button: 2, clientX: 600, clientY: 400 });
    fireEvent.mouseUp(canvas, { button: 2, clientX: 600, clientY: 400 });
    fireEvent.mouseDown(canvas, { button: 1, clientX: 600, clientY: 400 });
    fireEvent.mouseUp(canvas, { button: 1, clientX: 600, clientY: 400 });
    expect(onVesselClick).not.toHaveBeenCalled();

    // Drag out and back to the exact start point is rejected.
    fireEvent.mouseDown(canvas, { button: 0, clientX: 600, clientY: 400 });
    fireEvent.mouseMove(canvas, { button: 0, clientX: 620, clientY: 400 });
    fireEvent.mouseUp(canvas, { button: 0, clientX: 600, clientY: 400 });
    expect(onVesselClick).not.toHaveBeenCalled();

    // Clean left click at center picks front-facing (0, 180) and does NOT alter globe rotation.
    fireEvent.mouseDown(canvas, { button: 0, clientX: 600, clientY: 400 });
    fireEvent.mouseUp(canvas, { button: 0, clientX: 600, clientY: 400 });
    expect(onVesselClick).toHaveBeenCalledTimes(1);
    expect(onVesselClick).toHaveBeenCalledWith(expect.objectContaining({ mmsi: 111111111 }));
    expect(globeTestState.globe!.rotation.y).toBe(initialRotY);

    unmount();
    expect(vesselGroup.children).toHaveLength(0);
    expect(globeTestState.rendererDisposed).toBe(1);
    expect(globeTestState.controlsDisposed).toBe(1);
    expect(globeTestState.destructorCalls).toBe(1);
  });

  it('cancels an active fly-to animation when clicking a visible vessel', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { EventGlobe } = require('../components/nerv/event-globe') as typeof import('../components/nerv/event-globe');
    const onVesselClick = jest.fn();

    const originVessel: VesselRecord = {
      ...mockCargoVessel,
      mmsi: 333333333,
      name: 'ORIGIN RUNNER',
      lat: 0,
      lng: 0,
      cog: 90,
    };

    const { unmount } = render(
      <EventGlobe
        events={[]}
        vessels={[originVessel]}
        onVesselClick={onVesselClick}
        focusLocation={{ lat: 40, lng: 150 }}
      />,
    );

    await waitFor(() => {
      expect(screen.queryByText(/INITIALIZING/)).toBeNull();
      expect(globeTestState.canvas).not.toBeNull();
      expect(globeTestState.rafCallback).not.toBeNull();
      expect(globeTestState.globe).not.toBeNull();
    });

    // Run 1 frame so the fly-to rotation actively moves both axes.
    globeTestState.rafCallback?.(16);
    expect(Math.abs(globeTestState.globe!.rotation.x)).toBeGreaterThan(0.02);
    expect(Math.abs(globeTestState.globe!.rotation.y)).toBeGreaterThan(0.05);
    const canvas = globeTestState.canvas!;

    // Compute vessel projected center after 1 frame and click it.
    const actualThree = jest.requireActual('three') as typeof import('three');
    const vesselGroup = globeTestState.globe!.children.find(
      (c) => (c as { name?: string }).name === 'maritime-vessels',
    ) as { children: Array<InstanceType<typeof actualThree.Object3D>> };
    const mesh = vesselGroup.children[0]!;
    const cam = globeTestState.camera as unknown as InstanceType<typeof actualThree.Camera>;
    (globeTestState.globe as unknown as InstanceType<typeof actualThree.Object3D>).updateMatrixWorld(true);
    const pos = new actualThree.Vector3();
    mesh.getWorldPosition(pos);
    pos.project(cam);
    const sx = (pos.x * 0.5 + 0.5) * 1200;
    const sy = (-pos.y * 0.5 + 0.5) * 800;

    fireEvent.mouseDown(canvas, { button: 0, clientX: sx, clientY: sy });
    fireEvent.mouseUp(canvas, { button: 0, clientX: sx, clientY: sy });
    expect(onVesselClick).toHaveBeenCalledTimes(1);
    expect(onVesselClick).toHaveBeenCalledWith(expect.objectContaining({ mmsi: 333333333 }));

    const rotXAtClick = globeTestState.globe!.rotation.x;
    const rotYAtClick = globeTestState.globe!.rotation.y;

    // 100 subsequent frames must NOT continue rotating toward lng=150.
    for (let i = 0; i < 100; i += 1) {
      globeTestState.rafCallback?.(32 + i * 16);
    }
    expect(globeTestState.globe!.rotation.x).toBe(rotXAtClick);
    expect(globeTestState.globe!.rotation.y).toBe(rotYAtClick);

    unmount();
  });

  it('disposes renderer and globe when showAtmosphere throws during early init', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { EventGlobe } = require('../components/nerv/event-globe') as typeof import('../components/nerv/event-globe');
    globeTestState.throwOnShowAtmosphere = true;

    const { container } = render(<EventGlobe events={[]} vessels={[mockCargoVessel]} />);

    await waitFor(() => {
      expect(screen.getByText('GLOBE RENDER ERROR')).toBeTruthy();
    });
    expect(globeTestState.rendererDisposed).toBe(1);
    expect(globeTestState.destructorCalls).toBe(1);
    expect(container.querySelector('canvas')).toBeNull();
  });

  it('disposes renderer and removes canvas when initGlobe throws midway', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { EventGlobe } = require('../components/nerv/event-globe') as typeof import('../components/nerv/event-globe');
    globeTestState.throwOnPointsData = true;

    const { container } = render(<EventGlobe events={[]} vessels={[mockCargoVessel]} />);

    await waitFor(() => {
      expect(screen.getByText('GLOBE RENDER ERROR')).toBeTruthy();
    });
    expect(globeTestState.rendererDisposed).toBe(1);
    expect(globeTestState.destructorCalls).toBe(1);
    expect(container.querySelector('canvas')).toBeNull();
  });
});
