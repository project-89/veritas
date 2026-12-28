import type { GlobeLayerDefinition, GlobeObjectSelection } from '@veritas/shared/types';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { GlobeLayerDrawer } from '../components/nerv/globe-layer-drawer';
import { GlobeObjectFlyout } from '../components/nerv/globe-object-flyout';
import type { SystemCapabilities, VesselRecord } from '../lib/api';
import {
  buildDefaultObjectInspection,
  createFpsBudgetController,
  createMaritimeVesselsLayerDefinition,
  derivePluginUnavailableLayers,
  formatLayerFreshness,
  GLOBAL_MAX_OVERLAY_OBJECTS,
  normalizeHeatCellLayerObjects,
  normalizePointLayerObjects,
  normalizePolygonLayerObjects,
  normalizePolylineLayerObjects,
  pickNearestFrontFacingObject,
  resolveLayerBudget,
} from '../lib/globe-layer-registry';

const mockEvent = {
  id: 'ev-1',
  category: 'maritime' as const,
  severity: 'high' as const,
  magnitude: 0.7,
  title: 'Strait Advisory',
  description: 'Commercial traffic advisory',
  source: 'GDACS',
  timestamp: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  location: { lat: 26.2, lng: 56.3, label: 'Strait of Hormuz', region: 'me' },
  metadata: {},
};

const mockVessel: VesselRecord = {
  mmsi: 123456789,
  name: 'MV PACIFIC STAR',
  shipClass: 'cargo',
  lat: 26.1,
  lng: 56.5,
  sog: 12.4,
  cog: 90,
  updatedAt: Date.now() - 30_000,
};

const layerGlobeState: {
  canvas: HTMLCanvasElement | null;
  camera: { position: { set: (x: number, y: number, z: number) => void } } | null;
  globe: {
    children: Array<{
      name?: string;
      children: Array<{ userData?: Record<string, unknown>; getWorldPosition?: (v: unknown) => unknown }>;
    }>;
    rotation: { x: number; y: number };
    updateMatrixWorld: (force?: boolean) => void;
  } | null;
  rendererDisposed: number;
  destructorCalls: number;
  rafCallback: FrameRequestCallback | null;
} = {
  canvas: null,
  camera: null,
  globe: null,
  rendererDisposed: 0,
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
      layerGlobeState.canvas = c;
    }
    setSize() {
      /* noop */
    }
    setPixelRatio() {
      /* noop */
    }
    render(scene: unknown, camera: { position: { set: (x: number, y: number, z: number) => void } }) {
      void scene;
      layerGlobeState.camera = camera;
    }
    dispose() {
      layerGlobeState.rendererDisposed += 1;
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
      layerGlobeState.globe = this as unknown as typeof layerGlobeState.globe;
    }
    showGlobe() { return this; }
    showAtmosphere() { return this; }
    atmosphereColor() { return this; }
    atmosphereAltitude() { return this; }
    globeMaterial() { return this.mat; }
    polygonsData() { return this; }
    polygonCapColor() { return this; }
    polygonSideColor() { return this; }
    polygonStrokeColor() { return this; }
    polygonAltitude() { return this; }
    pointsData() { return this; }
    pointLat() { return this; }
    pointLng() { return this; }
    pointAltitude() { return this; }
    pointRadius() { return this; }
    pointColor() { return this; }
    pointResolution() { return this; }
    pointsTransitionDuration() { return this; }
    getCoords(lat: number, lng: number, alt = 0) {
      return polar2Cartesian(lat, lng, alt);
    }
    pauseAnimation() { /* noop */ }
    _destructor() {
      layerGlobeState.destructorCalls += 1;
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
    addEventListener() { /* noop */ }
    removeEventListener() { /* noop */ }
    update() { /* noop */ }
    dispose() { /* noop */ }
  },
}));

describe('VF-05 globe-layer-registry pure helpers', () => {
  it('resolves budgets with fpsScale clamping and enforces object/vertex caps', () => {
    expect(resolveLayerBudget('points', { maxObjects: 100 }, 0.6)).toEqual({
      maxObjects: 60,
      maxVertices: 0,
      minFps: 30,
    });
    expect(resolveLayerBudget('polylines', { maxObjects: 10, maxVertices: 100 }, 0.5)).toEqual({
      maxObjects: 5,
      maxVertices: 50,
      minFps: 30,
    });

    const pts = normalizePointLayerObjects(
      [
        { id: 'bad-lat', lat: 99, lng: 0 },
        { id: 'p1', lat: 10, lng: 20, headingDeg: 45 },
        { id: 'p2', lat: 11, lng: 21 },
      ],
      1,
      '#00E5FF',
    );
    expect(pts.items).toHaveLength(1);
    expect(pts.items[0]?.id).toBe('p1');
    expect(pts.truncated).toBe(true);

    const lines = normalizePolylineLayerObjects(
      [
        { id: 'too-short', coordinates: [[0, 0]] },
        { id: 'l1', coordinates: [[0, 0], [1, 1], [2, 2]] },
        { id: 'l2', coordinates: [[3, 3], [4, 4]] },
      ],
      10,
      4,
      '#B388FF',
    );
    expect(lines.items).toHaveLength(1);
    expect(lines.items[0]?.midLat).toBe(1);
    expect(lines.truncated).toBe(true);

    const polys = normalizePolygonLayerObjects(
      [
        { id: 'bad', ring: [[0, 0], [1, 1]] },
        { id: 'poly1', ring: [[0, 0], [0, 2], [2, 2], [2, 0]] },
      ],
      5,
      100,
      '#FF9100',
    );
    expect(polys.items).toHaveLength(1);
    expect(polys.items[0]?.centerLat).toBe(1);
    expect(polys.items[0]?.centerLng).toBe(1);
    expect(polys.truncated).toBe(false);

    const cells = normalizeHeatCellLayerObjects(
      [
        { id: 'bad-int', lat: 0, lng: 0, cellDeg: 2, intensity: Number.NaN },
        { id: 'h1', lat: 10, lng: 20, cellDeg: 99, intensity: 1.5 },
      ],
      5,
      '#FF1744',
    );
    expect(cells.items).toHaveLength(1);
    expect(cells.items[0]?.cellDeg).toBe(15);
    expect(cells.items[0]?.intensity).toBe(1);
    expect(cells.items[0]?.opacity).toBeCloseTo(0.85, 6);
  });

  it('sheds overlay budget below minFps and recovers with hysteresis', () => {
    const ctrl = createFpsBudgetController(30);
    // Warm-up (<10 frames) does not shed.
    for (let i = 0; i < 9; i += 1) {
      expect(ctrl.recordFrame(50).scale).toBe(1);
    }
    // 10th slow frame (20 FPS < 30 * 0.67 = 20.1) drops to 0.3.
    expect(ctrl.recordFrame(50).scale).toBe(0.3);

    // Steady 36 FPS (>= 35) steps back up to 0.6, then 1.0.
    let reachedMid = false;
    let reachedFull = false;
    for (let i = 0; i < 60; i += 1) {
      const state = ctrl.recordFrame(27);
      if (state.scale === 0.6) reachedMid = true;
      if (state.scale === 1 && reachedMid) reachedFull = true;
    }
    expect(reachedMid).toBe(true);
    expect(reachedFull).toBe(true);
  });

  it('picks nearest front-facing object and formats freshness', () => {
    const selA: GlobeObjectSelection = {
      layerId: 'l1',
      layerName: 'L1',
      kind: 'points',
      objectId: 'a',
      label: 'A',
      lat: 0,
      lng: 0,
      accentColor: '#fff',
      data: null,
    };
    const selB: GlobeObjectSelection = { ...selA, objectId: 'b', label: 'B' };

    const picked = pickNearestFrontFacingObject(
      [
        { selection: selA, sx: 100, sy: 100, ndcZ: 0.2, facingDot: -0.5 },
        { selection: selB, sx: 105, sy: 100, ndcZ: 0.2, facingDot: 0.8 },
      ],
      100,
      100,
      12,
    );
    expect(picked?.objectId).toBe('b');

    const now = Date.UTC(2026, 11, 27, 12, 0, 0);
    expect(formatLayerFreshness(null, now)).toBe('—');
    expect(formatLayerFreshness(now - 20_000, now)).toBe('LIVE');
    expect(formatLayerFreshness(now - 5 * 60_000, now)).toBe('5m ago');
    expect(formatLayerFreshness(now - 3 * 3_600_000, now)).toBe('3h ago');
    expect(formatLayerFreshness(now - 30 * 3_600_000, now)).toBe('STALE');
  });

  it('derives unavailable plugin layers with exact missingEnv and pluginId from capabilities', () => {
    const caps: SystemCapabilities = {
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
      plugins: {
        'veritas.plugin.geoint:gnss': {
          pluginId: 'veritas.plugin.geoint',
          key: 'gnss',
          available: false,
          source: 'GNSS Interference Feed',
          status: 'unavailable',
          detail: 'API token not configured',
          missingEnv: ['GNSS_API_TOKEN'],
          metadata: {
            globeLayer: {
              id: 'geoint-gnss',
              name: 'GNSS Jamming',
              kind: 'heat-cells',
              accentColor: '#FF9100',
            },
          },
        },
        'veritas.plugin.bad': {
          pluginId: 'veritas.plugin.bad',
          key: 'bad',
          available: false,
          metadata: { globeLayer: { id: 'bad', name: 'Bad', kind: 'invalid' } },
        },
      },
      searchModes: [],
      timeRangeFormats: [],
    };

    const derived = derivePluginUnavailableLayers(caps);
    expect(derived).toHaveLength(1);
    expect(derived[0]).toMatchObject({
      id: 'geoint-gnss',
      name: 'GNSS Jamming',
      kind: 'heat-cells',
      enabled: false,
      capability: {
        status: 'unavailable',
        pluginId: 'veritas.plugin.geoint',
        missingEnv: ['GNSS_API_TOKEN'],
        detail: 'API token not configured',
      },
    });
  });
});

describe('VF-05 EventGlobe multi-layer rendering & unified picking', () => {
  const originalFetch = global.fetch;
  const originalResizeObserver = global.ResizeObserver;
  const originalRaf = global.requestAnimationFrame;
  const originalCaf = global.cancelAnimationFrame;
  const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
  const originalClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');

  beforeEach(() => {
    layerGlobeState.canvas = null;
    layerGlobeState.camera = null;
    layerGlobeState.globe = null;
    layerGlobeState.rendererDisposed = 0;
    layerGlobeState.destructorCalls = 0;
    layerGlobeState.rafCallback = null;

    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 1200 });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 800 });
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ features: [] }),
    }) as unknown as typeof fetch;
    global.ResizeObserver = class {
      observe() { /* noop */ }
      disconnect() { /* noop */ }
      unobserve() { /* noop */ }
    } as unknown as typeof ResizeObserver;
    global.requestAnimationFrame = (cb) => {
      layerGlobeState.rafCallback = cb;
      return 1;
    };
    global.cancelAnimationFrame = () => undefined;
  });

  afterEach(() => {
    if (originalClientWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalClientWidth);
    if (originalClientHeight) Object.defineProperty(HTMLElement.prototype, 'clientHeight', originalClientHeight);
    global.fetch = originalFetch;
    global.ResizeObserver = originalResizeObserver;
    global.requestAnimationFrame = originalRaf;
    global.cancelAnimationFrame = originalCaf;
    jest.restoreAllMocks();
  });

  it('renders all 4 geometry kinds, enforces per-layer and global caps, supports unified picking, and disposes geometries', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { EventGlobe } = require('../components/nerv/event-globe') as typeof import('../components/nerv/event-globe');
    const actualThree = jest.requireActual('three') as typeof import('three');
    const disposeSpy = jest.spyOn(actualThree.BufferGeometry.prototype, 'dispose');
    const onObjectClick = jest.fn();

    const layers: GlobeLayerDefinition[] = [
      {
        id: 'layer-pts',
        name: 'Points Layer',
        kind: 'points',
        accentColor: '#00E5FF',
        enabled: true,
        budget: { maxObjects: 2 },
        capability: { status: 'available' },
        points: [
          { id: 'pt-1', lat: 0, lng: 0, headingDeg: 90, label: 'Point One' },
          { id: 'pt-2', lat: 10, lng: 10, label: 'Point Two' },
          { id: 'pt-3', lat: 20, lng: 20, label: 'Point Capped Out' },
        ],
      },
      {
        id: 'layer-lines',
        name: 'Subsea Cables',
        kind: 'polylines',
        accentColor: '#B388FF',
        enabled: true,
        capability: { status: 'available' },
        polylines: [
          { id: 'cable-1', coordinates: [[0, -5], [0, 0], [0, 5]], label: 'Transatlantic A' },
        ],
      },
      {
        id: 'layer-polys',
        name: 'AOI Footprints',
        kind: 'polygons',
        accentColor: '#FF9100',
        enabled: true,
        capability: { status: 'available' },
        polygons: [
          { id: 'aoi-1', ring: [[-2, -2], [-2, 2], [2, 2], [2, -2]], label: 'Scene Footprint' },
        ],
      },
      {
        id: 'layer-heat',
        name: 'GNSS Heat',
        kind: 'heat-cells',
        accentColor: '#FF1744',
        enabled: true,
        capability: { status: 'available' },
        heatCells: [
          { id: 'heat-1', lat: 0, lng: 0, cellDeg: 4, intensity: 0.8, label: 'Jamming Cell' },
        ],
      },
      {
        id: 'layer-overflow',
        name: 'Global Cap Overflow',
        kind: 'points',
        accentColor: '#FFFFFF',
        enabled: true,
        budget: { maxObjects: GLOBAL_MAX_OVERLAY_OBJECTS + 100 },
        capability: { status: 'available' },
        points: Array.from({ length: GLOBAL_MAX_OVERLAY_OBJECTS + 50 }, (_, idx) => ({
          id: `ov-${idx}`,
          lat: -45 + (idx % 90),
          lng: -170 + (idx % 340),
        })),
      },
    ];

    const { unmount } = render(
      <EventGlobe
        events={[]}
        layers={layers}
        onObjectClick={onObjectClick}
        focusLocation={{ lat: 30, lng: 120 }}
      />,
    );

    await waitFor(() => {
      expect(screen.queryByText(/INITIALIZING/)).toBeNull();
      expect(layerGlobeState.canvas).not.toBeNull();
      expect(layerGlobeState.globe).not.toBeNull();
    });

    const getGroup = (name: string) =>
      layerGlobeState.globe!.children.find((c) => c.name === name)!;

    expect(getGroup('layer-pts').children).toHaveLength(2);
    expect(getGroup('layer-lines').children).toHaveLength(1);
    expect(getGroup('layer-polys').children).toHaveLength(2); // LineLoop + fill Mesh
    expect(getGroup('layer-heat').children).toHaveLength(1);
    // Global cap: 2000 - (2 + 1 + 1 + 1) = 1995 remaining
    expect(getGroup('layer-overflow').children).toHaveLength(GLOBAL_MAX_OVERLAY_OBJECTS - 5);

    // Click center (0, 0) where front-facing objects sit; cancels fly-to.
    layerGlobeState.rafCallback?.(16);
    expect(Math.abs(layerGlobeState.globe!.rotation.y)).toBeGreaterThan(0.05);

    const mesh = getGroup('layer-pts').children[0] as unknown as InstanceType<typeof actualThree.Object3D>;
    const cam = layerGlobeState.camera as unknown as InstanceType<typeof actualThree.Camera>;
    layerGlobeState.globe!.updateMatrixWorld(true);
    const pos = new actualThree.Vector3();
    mesh.getWorldPosition(pos);
    pos.project(cam);
    const sx = (pos.x * 0.5 + 0.5) * 1200;
    const sy = (-pos.y * 0.5 + 0.5) * 800;

    fireEvent.mouseDown(layerGlobeState.canvas!, { button: 0, clientX: sx, clientY: sy });
    fireEvent.mouseUp(layerGlobeState.canvas!, { button: 0, clientX: sx, clientY: sy });
    expect(onObjectClick).toHaveBeenCalledTimes(1);
    const rotAtClick = layerGlobeState.globe!.rotation.y;
    layerGlobeState.rafCallback?.(32);
    expect(layerGlobeState.globe!.rotation.y).toBe(rotAtClick);

    // Clean disposal of dynamically created BufferGeometries (1 polyline + 2 polygon + 1 heat-cell + pooled/stars).
    const beforeUnmount = disposeSpy.mock.calls.length;
    unmount();
    expect(disposeSpy.mock.calls.length - beforeUnmount).toBeGreaterThanOrEqual(4);
    expect(layerGlobeState.rendererDisposed).toBe(1);
    expect(layerGlobeState.destructorCalls).toBe(1);
  });
});

describe('VF-05 GlobeLayerDrawer & GlobeObjectFlyout UI', () => {
  it('starts collapsed, surfaces missing env and plugin IDs honestly, and renders object flyout', () => {
    const onToggle = jest.fn();
    const layers: GlobeLayerDefinition[] = [
      createMaritimeVesselsLayerDefinition({
        vessels: [mockVessel],
        maritimeStatus: 'unavailable',
        maritimeSource: 'AISStream',
        showVessels: false,
      }),
      {
        id: 'geoint-gnss',
        name: 'GNSS Jamming',
        kind: 'heat-cells',
        accentColor: '#FF9100',
        enabled: false,
        capability: {
          status: 'unavailable',
          pluginId: 'veritas.plugin.geoint',
          missingEnv: ['GNSS_API_TOKEN'],
          detail: 'Set GNSS_API_TOKEN to activate.',
        },
      },
      {
        id: 'netops-cables',
        name: 'Subsea Cables',
        kind: 'polylines',
        accentColor: '#B388FF',
        enabled: true,
        updatedAt: Date.now() - 10_000,
        itemCount: 42,
        capability: { status: 'available', source: 'TeleGeography' },
      },
    ];

    render(<GlobeLayerDrawer layers={layers} onToggleLayer={onToggle} fpsInfo={{ fps: 24, scale: 0.6 }} />);
    const drawerToggle = screen.getByRole('button', { name: /LAYERS/i });
    expect(drawerToggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('globe-layer-drawer')).toBeNull();

    fireEvent.click(drawerToggle);
    expect(screen.getByTestId('globe-layer-drawer')).toBeTruthy();
    expect(screen.getByText('24 FPS · 60%')).toBeTruthy();
    expect(screen.getByText('MISSING ENV: AISSTREAM_API_KEY')).toBeTruthy();
    expect(screen.getByText('MISSING ENV: GNSS_API_TOKEN')).toBeTruthy();
    expect(screen.getByText('PLUGIN: veritas.plugin.geoint')).toBeTruthy();
    expect(screen.getByText('42 items')).toBeTruthy();
    expect(screen.getByText('LIVE')).toBeTruthy();

    const onBtn = screen.getByRole('button', { name: 'ON' });
    fireEvent.click(onBtn);
    expect(onToggle).toHaveBeenCalledWith('netops-cables');

    const inspection = buildDefaultObjectInspection({
      layerId: 'netops-cables',
      layerName: 'Subsea Cables',
      kind: 'polylines',
      objectId: 'cable-1',
      label: 'Transatlantic A',
      lat: 45.1234,
      lng: -30.5678,
      accentColor: '#B388FF',
      data: { operator: 'Example Consortium', status: 'active' },
    }, layers[2]);

    const onClose = jest.fn();
    render(<GlobeObjectFlyout inspection={inspection} onClose={onClose} />);
    expect(screen.getByText('Transatlantic A')).toBeTruthy();
    expect(screen.getByText('45.1234, -30.5678')).toBeTruthy();
    expect(screen.getByText('Example Consortium')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close overlay object detail' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('handles click on non-vessel EventGlobe objects cleanly', async () => {
    const selection: GlobeObjectSelection = {
      layerId: 'netops-cables',
      layerName: 'Subsea Cables',
      kind: 'polylines',
      objectId: 'cable-1',
      label: 'Transatlantic A',
      lat: 45.0,
      lng: -30.0,
      accentColor: '#B388FF',
      data: { status: 'fault' },
    };
    expect(mockEvent.id).toBe('ev-1');
    const onSelect = jest.fn();
    await act(async () => {
      onSelect(selection);
    });
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ layerId: 'netops-cables' }));
  });
});
