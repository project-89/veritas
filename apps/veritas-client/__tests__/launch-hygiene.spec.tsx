import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import PerspectivesPage from '../app/perspectives/page';
import { EventDetailFlyout } from '../components/nerv/event-detail-flyout';
import { NervNav } from '../components/nerv/nerv-nav';
import {
  mergeEvents,
  prefetchRecentEvents,
  recordKnownEventRevisions,
  useEventStream,
} from '../lib/use-event-stream';
import {
  applyFiltersToEventBackedLayer,
  excludeOverlayOwnedEvents,
  reconcileEventBackedLayerWithEvents,
  reconcileEventsWithPluginLayers,
  resolveLiveEventSelection,
} from '../lib/worldmap-layer-sync';
import type { GlobeLayerDefinition } from '@veritas/shared/types';
import type { GlobalEvent } from '../lib/global-event.types';

jest.mock('next/navigation', () => ({
  usePathname: () => '/',
}));

jest.mock('../lib/plugins', () => ({
  getTopNavItemsFromPlugins: () => [],
  usePluginManifest: () => ({ plugins: [] }),
}));

jest.mock('../components/nerv/notification-bell', () => ({
  NotificationBell: () => null,
}));

class FakeEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  static instances: FakeEventSource[] = [];

  url: string;
  readyState = FakeEventSource.CONNECTING;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private listeners = new Map<string, Array<(e: MessageEvent) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, cb: (e: MessageEvent) => void) {
    const existing = this.listeners.get(type) ?? [];
    existing.push(cb);
    this.listeners.set(type, existing);
  }

  emit(type: string, data: unknown) {
    for (const cb of this.listeners.get(type) ?? []) {
      cb({ data: JSON.stringify(data) } as MessageEvent);
    }
  }

  close() {
    this.readyState = FakeEventSource.CLOSED;
  }
}

function StreamProbe({ categories, regions }: { categories?: string[]; regions?: string[] }) {
  const { events, connected, error } = useEventStream({ categories, regions });
  return (
    <div>
      <span data-testid="count">{events.length}</span>
      <span data-testid="connected">{String(connected)}</span>
      <span data-testid="error">{error ?? 'none'}</span>
    </div>
  );
}

describe('VF-01 launch hygiene', () => {
  const originalFetch = global.fetch;
  const originalEventSource = global.EventSource;
  const originalApiKey = process.env['NEXT_PUBLIC_VERITAS_API_KEY'];
  const originalPublicApiUrl = process.env['NEXT_PUBLIC_API_URL'];

  beforeEach(() => {
    FakeEventSource.instances = [];
    window.sessionStorage.clear();
    global.EventSource = FakeEventSource as unknown as typeof EventSource;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    global.EventSource = originalEventSource;
    if (originalApiKey === undefined) {
      delete process.env['NEXT_PUBLIC_VERITAS_API_KEY'];
    } else {
      process.env['NEXT_PUBLIC_VERITAS_API_KEY'] = originalApiKey;
    }
    if (originalPublicApiUrl === undefined) {
      delete process.env['NEXT_PUBLIC_API_URL'];
    } else {
      process.env['NEXT_PUBLIC_API_URL'] = originalPublicApiUrl;
    }
    jest.restoreAllMocks();
  });

  it('builds same-origin /api/events/stream URL by default and honors explicit NEXT_PUBLIC_API_URL', () => {
    delete process.env['NEXT_PUBLIC_API_URL'];
    process.env['NEXT_PUBLIC_VERITAS_API_KEY'] = 'secret-sse-key';

    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const api = require('../lib/api') as typeof import('../lib/api');

      const defaultUrl = api.buildEventStreamUrl({
        categories: ['environmental', 'maritime'],
        regions: ['eu'],
      });
      expect(defaultUrl).toBe(
        '/api/events/stream?categories=environmental%2Cmaritime&regions=eu&apiKey=secret-sse-key',
      );

      process.env['NEXT_PUBLIC_API_URL'] = 'https://api.example.com/';
      const explicitUrl = api.buildEventStreamUrl();
      expect(explicitUrl).toBe('https://api.example.com/events/stream?apiKey=secret-sse-key');

      delete process.env['NEXT_PUBLIC_VERITAS_API_KEY'];
      expect(api.buildEventStreamUrl()).toBe('https://api.example.com/events/stream');
    });
  });

  it('builds same-origin /api/scan/:id/stream URL by default and honors explicit NEXT_PUBLIC_API_URL', () => {
    delete process.env['NEXT_PUBLIC_API_URL'];
    process.env['NEXT_PUBLIC_VERITAS_API_KEY'] = 'scan-sse-key';

    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const api = require('../lib/api') as typeof import('../lib/api');

      expect(api.buildScanStreamUrl('scan/123')).toBe(
        '/api/scan/scan%2F123/stream?apiKey=scan-sse-key',
      );

      process.env['NEXT_PUBLIC_API_URL'] = 'https://api.example.com/';
      expect(api.buildScanStreamUrl('scan/123')).toBe(
        'https://api.example.com/scan/scan%2F123/stream?apiKey=scan-sse-key',
      );

      delete process.env['NEXT_PUBLIC_VERITAS_API_KEY'];
      expect(api.buildScanStreamUrl('scan/123')).toBe(
        'https://api.example.com/scan/scan%2F123/stream',
      );
    });
  });

  it('times out stalled response bodies after headers arrive and cancels the stream', async () => {
    const cancelMock = jest.fn().mockResolvedValue(undefined);
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      body: { cancel: cancelMock },
      text: () => new Promise<string>(() => undefined),
    }) as unknown as typeof fetch;

    jest.useFakeTimers();
    try {
      let api!: typeof import('../lib/api');
      jest.isolateModules(() => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        api = require('../lib/api') as typeof import('../lib/api');
      });

      const pending = api.fetchHealth();
      const expectation = expect(pending).rejects.toMatchObject({
        name: 'ApiError',
        status: 408,
      });
      await jest.advanceTimersByTimeAsync(8_050);
      await expectation;
      expect(cancelMock).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('rejects already-aborted requests before calling fetch and avoids unhandled rejections', async () => {
    const fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;

    const controller = new AbortController();
    controller.abort(new DOMException('Caller aborted', 'AbortError'));

    let api!: typeof import('../lib/api');
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      api = require('../lib/api') as typeof import('../lib/api');
    });

    await expect(api.fetchHealth(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('routes JSON endpoints through /api with x-api-key and enforces strict JSON vs void vs nullable contracts', async () => {
    process.env['NEXT_PUBLIC_VERITAS_API_KEY'] = 'client-test-key';
    const fetchMock = jest.fn().mockImplementation(async (url: string) => {
      if (url.includes('/archive')) {
        return { ok: true, status: 204, statusText: 'No Content', text: async () => '' };
      }
      if (url.includes('/analysis-cache')) {
        return { ok: true, status: 200, statusText: 'OK', text: async () => '' };
      }
      if (url.includes('/health')) {
        return { ok: true, status: 204, statusText: 'No Content', text: async () => '' };
      }
      if (url.includes('/divergence')) {
        return { ok: true, status: 200, statusText: 'OK', text: async () => '{"not":"array"}' };
      }
      return { ok: true, status: 200, statusText: 'OK', text: async () => '[]' };
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    let api!: typeof import('../lib/api');
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      api = require('../lib/api') as typeof import('../lib/api');
    });

    await expect(api.fetchRecentEventsApi(250)).resolves.toEqual([]);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/events/recent?limit=250');
    expect(fetchMock.mock.calls[0]?.[1].headers['x-api-key']).toBe('client-test-key');

    await expect(api.archiveInvestigation('inv-1')).resolves.toBeUndefined();
    await expect(api.getAnalysisCache('scan-1')).resolves.toBeNull();
    await expect(api.fetchHealth()).rejects.toThrow(/Unexpected empty response \(204\)/);
    await expect(api.fetchNarrativeDivergence(24, 30)).rejects.toThrow(/non-array/);
  });

  it('renders NervNav health states accurately for ok, degraded, 429, 500, 502, and network error', async () => {
    const cases: Array<{ response: () => Promise<unknown>; expected: string }> = [
      {
        response: async () => ({
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              status: 'ok',
              timestamp: '2026-12-27T12:00:00Z',
              uptimeSeconds: 100,
              mongo: 'connected',
            }),
        }),
        expected: 'SYS:ONLINE',
      },
      {
        response: async () => ({
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              status: 'degraded',
              timestamp: '2026-12-27T12:00:00Z',
              uptimeSeconds: 100,
              mongo: 'disconnected',
            }),
        }),
        expected: 'SYS:DEGRADED',
      },
      {
        response: async () => ({
          ok: false,
          status: 429,
          statusText: 'Too Many Requests',
          json: async () => ({ message: 'throttled' }),
        }),
        expected: 'SYS:DEGRADED',
      },
      {
        response: async () => ({
          ok: false,
          status: 500,
          statusText: 'Internal Server Error',
          json: async () => ({ message: 'boom' }),
        }),
        expected: 'SYS:DEGRADED',
      },
      {
        response: async () => ({
          ok: false,
          status: 502,
          statusText: 'Bad Gateway',
          json: async () => ({ error: 'ECONNREFUSED' }),
        }),
        expected: 'SYS:OFFLINE',
      },
      {
        response: async () => {
          throw new Error('network down');
        },
        expected: 'SYS:OFFLINE',
      },
    ];

    for (const c of cases) {
      global.fetch = jest.fn().mockImplementation(c.response) as unknown as typeof fetch;
      const view = render(<NervNav />);
      await waitFor(() => expect(screen.getByText(c.expected)).toBeTruthy());
      view.unmount();
    }
  });

  it('surfaces /events/recent failures and CLOSED SSE state in useEventStream', async () => {
    global.fetch = jest.fn().mockImplementation(async (url: string) => {
      if (url.includes('/events/recent')) {
        return {
          ok: false,
          status: 500,
          statusText: 'Server Error',
          json: async () => ({ message: 'db down' }),
        };
      }
      return { ok: true, status: 200, text: async () => '[]' };
    }) as unknown as typeof fetch;

    render(<StreamProbe categories={['environmental']} />);
    await waitFor(() =>
      expect(screen.getByTestId('error').textContent).toMatch(/Recent events unavailable/),
    );
    expect(FakeEventSource.instances).toHaveLength(1);
    const es = FakeEventSource.instances[0]!;
    expect(es.url).toContain('/api/events/stream?categories=environmental');

    act(() => {
      es.readyState = FakeEventSource.CLOSED;
      es.onerror?.();
    });
    await waitFor(() =>
      expect(screen.getByTestId('error').textContent).toBe('Stream closed — live updates unavailable'),
    );
  });

  it('merges live SSE events received during pending prefetch into scoped cache and drops malformed events', async () => {
    let resolveRecent: ((value: unknown) => void) | undefined;
    const fetchMock = jest.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRecent = resolve;
        }),
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    const nowMs = Date.now();
    const geoEvent = {
      id: 'evt-geo-1',
      source: 'GDELT',
      category: 'geopolitical',
      severity: 'medium',
      title: 'Diplomatic summit',
      description: 'desc',
      timestamp: new Date(nowMs).toISOString(),
      location: { lat: 48.8, lng: 2.3, label: 'Paris' },
      magnitude: 0.6,
      metadata: {},
      expiresAt: new Date(nowMs + 86_400_000).toISOString(),
    };
    const envEvent = {
      ...geoEvent,
      id: 'evt-env-1',
      category: 'environmental',
      title: 'Storm alert',
    };

    const prefetchPromise = prefetchRecentEvents(true);
    render(<StreamProbe categories={['geopolitical']} />);

    // Emit a live SSE event BEFORE the pending HTTP snapshot resolves, plus malformed events.
    const es = FakeEventSource.instances[0]!;
    act(() => {
      es.emit('event', {
        id: 'evt-bad-no-meta',
        source: 'GDELT',
        category: 'geopolitical',
        severity: 'medium',
        title: 'Broken event',
        description: 'desc',
        timestamp: new Date(nowMs).toISOString(),
        location: { lat: 40, lng: -74, label: 'NYC' },
      });
      es.emit('event', {
        ...geoEvent,
        id: 'evt-bad-num-label',
        location: { lat: 40, lng: -74, label: 12345 },
      });
      es.emit('event', {
        ...geoEvent,
        id: 'evt-bad-obj-desc',
        description: { nested: true },
      });
      es.emit('event', {
        ...geoEvent,
        id: 'evt-bad-ts',
        timestamp: 'not-a-date',
      });
      es.emit('event', {
        ...geoEvent,
        id: 'evt-geo-live-first',
        title: 'Live update during prefetch',
        timestamp: new Date(nowMs + 2_000).toISOString(),
      });
    });

    await waitFor(() => expect(screen.getByTestId('count').textContent).toBe('1'));

    act(() => {
      resolveRecent?.({
        ok: true,
        status: 200,
        statusText: 'OK',
        text: async () => JSON.stringify([geoEvent, envEvent]),
      });
    });

    await act(async () => {
      await prefetchPromise;
    });

    await waitFor(() => expect(screen.getByTestId('count').textContent).toBe('2'));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const scopedRaw = window.sessionStorage.getItem('veritas:worldmap:recent-events:geopolitical|');
    expect(scopedRaw).not.toBeNull();
    const scopedParsed = JSON.parse(scopedRaw!) as { events: Array<{ id: string }> };
    expect(scopedParsed.events.map((e) => e.id).sort()).toEqual([
      'evt-geo-1',
      'evt-geo-live-first',
    ]);
  });

  it('filters out-of-scope and regionless SSE events when regions filter is active', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => '[]',
    }) as unknown as typeof fetch;

    render(<StreamProbe regions={['eu']} />);
    const es = FakeEventSource.instances[0]!;
    const base = {
      source: 'GDELT',
      category: 'political',
      severity: 'high',
      description: 'desc',
      timestamp: new Date().toISOString(),
      magnitude: 0.7,
      metadata: {},
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    };

    act(() => {
      es.emit('event', {
        ...base,
        id: 'evt-no-region',
        title: 'No region',
        location: { lat: 50, lng: 10, label: 'Unknown' },
      });
      es.emit('event', {
        ...base,
        id: 'evt-us',
        title: 'US event',
        location: { lat: 38.9, lng: -77, label: 'DC', region: 'us' },
      });
      es.emit('event', {
        ...base,
        id: 'evt-eu',
        title: 'EU event',
        location: { lat: 50.8, lng: 4.3, label: 'Brussels', region: 'eu' },
      });
    });

    await waitFor(() => expect(screen.getByTestId('count').textContent).toBe('1'));
    const euRaw = window.sessionStorage.getItem('veritas:worldmap:recent-events:|eu');
    expect(euRaw).not.toBeNull();
    const euParsed = JSON.parse(euRaw!) as { events: Array<{ id: string }> };
    expect(euParsed.events.map((e) => e.id)).toEqual(['evt-eu']);
  });

  it('discards stale fetchedAt=0 scoped events when a subsequent snapshot succeeds empty', async () => {
    let fail = true;
    global.fetch = jest.fn().mockImplementation(async () => {
      if (fail) {
        return {
          ok: false,
          status: 500,
          statusText: 'Server Error',
          json: async () => ({ message: 'down' }),
        };
      }
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        text: async () => '[]',
      };
    }) as unknown as typeof fetch;

    const first = render(<StreamProbe categories={['media']} />);
    await waitFor(() =>
      expect(screen.getByTestId('error').textContent).toMatch(/Recent events unavailable/),
    );
    const es = FakeEventSource.instances[0]!;
    act(() => {
      es.emit('event', {
        id: 'evt-expired-media',
        source: 'GDELT',
        category: 'media',
        severity: 'low',
        title: 'Old media event',
        description: 'desc',
        timestamp: '2026-12-20T00:00:00Z',
        location: { lat: 40, lng: -74, label: 'NYC' },
        magnitude: 0.2,
        metadata: {},
        expiresAt: '2026-12-21T00:00:00Z',
      });
    });
    await waitFor(() => expect(screen.getByTestId('count').textContent).toBe('1'));
    first.unmount();

    fail = false;
    render(<StreamProbe categories={['media']} />);
    await waitFor(() => {
      const raw = window.sessionStorage.getItem('veritas:worldmap:recent-events:media|');
      expect(raw).not.toBeNull();
      const parsed = JSON.parse(raw!) as { events: unknown[]; fetchedAt: number };
      expect(parsed.fetchedAt).toBeGreaterThan(0);
      expect(parsed.events).toEqual([]);
    });
    expect(screen.getByTestId('count').textContent).toBe('0');
  });

  it('rejects malformed metadata.originalTitle in useEventStream and renders EventDetailFlyout safely', async () => {
    const view = render(
      <EventDetailFlyout
        event={{
          id: 'evt-meta-bad',
          source: 'GDELT',
          category: 'political',
          severity: 'medium',
          title: 'Translated item',
          description: 'desc',
          timestamp: '2026-12-27T12:00:00Z',
          location: { lat: 52.5, lng: 13.4, label: 'Berlin' },
          magnitude: 0.5,
          metadata: {
            translated: true,
            originalLanguage: 'de',
            originalTitle: { bad: true },
          },
          expiresAt: '2026-12-28T12:00:00Z',
        }}
        onClose={() => undefined}
      />,
    );
    expect(screen.getByText('Translated item')).toBeTruthy();
    expect(screen.getByText(/Machine-translated from de/)).toBeTruthy();
    view.unmount();

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => '[]',
    }) as unknown as typeof fetch;

    render(<StreamProbe categories={['economic']} />);
    const es = FakeEventSource.instances[0]!;
    act(() => {
      es.emit('event', {
        id: 'evt-econ-bad-meta',
        source: 'GDELT',
        category: 'economic',
        severity: 'low',
        title: 'Bad meta event',
        description: 'desc',
        timestamp: new Date().toISOString(),
        location: { lat: 51.5, lng: -0.1, label: 'London' },
        magnitude: 0.3,
        metadata: {
          translated: true,
          originalLanguage: 'de',
          originalTitle: { bad: true },
        },
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      });
    });
    expect(screen.getByTestId('count').textContent).toBe('0');
  });

  it('preserves in-flight live events in scoped cache even when snapshot returns 500 newer other-category events', async () => {
    let resolveRecent: ((value: unknown) => void) | undefined;
    global.fetch = jest.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRecent = resolve;
        }),
    ) as unknown as typeof fetch;

    const baseMs = Date.now();
    const envSnapshot = Array.from({ length: 500 }, (_, i) => ({
      id: `evt-env-full-${i}`,
      source: 'EONET',
      category: 'environmental',
      severity: 'medium',
      title: `Env event ${i}`,
      description: 'desc',
      timestamp: new Date(baseMs + 10_000 + i * 100).toISOString(),
      location: { lat: 10 + (i % 40), lng: 10 + (i % 40), label: `Loc ${i}` },
      magnitude: 0.4,
      metadata: {},
      expiresAt: new Date(baseMs + 86_400_000).toISOString(),
    }));

    const prefetchPromise = prefetchRecentEvents(true);
    const first = render(<StreamProbe categories={['maritime']} />);
    const es = FakeEventSource.instances[0]!;

    act(() => {
      es.emit('event', {
        id: 'evt-maritime-live-500',
        source: 'GFW',
        category: 'maritime',
        severity: 'high',
        title: 'Vessel dark event',
        description: 'desc',
        timestamp: new Date(baseMs).toISOString(),
        location: { lat: 36, lng: -5, label: 'Gibraltar' },
        magnitude: 0.8,
        metadata: {},
        expiresAt: new Date(baseMs + 86_400_000).toISOString(),
      });
    });

    await waitFor(() => expect(screen.getByTestId('count').textContent).toBe('1'));

    act(() => {
      resolveRecent?.({
        ok: true,
        status: 200,
        statusText: 'OK',
        text: async () => JSON.stringify(envSnapshot),
      });
    });

    await act(async () => {
      await prefetchPromise;
    });

    await waitFor(() => {
      const raw = window.sessionStorage.getItem('veritas:worldmap:recent-events:maritime|');
      expect(raw).not.toBeNull();
      const parsed = JSON.parse(raw!) as { events: Array<{ id: string }>; fetchedAt: number };
      expect(parsed.fetchedAt).toBeGreaterThan(0);
      expect(parsed.events.map((e) => e.id)).toEqual(['evt-maritime-live-500']);
    });

    first.unmount();
    render(<StreamProbe categories={['maritime']} />);
    expect(screen.getByTestId('count').textContent).toBe('1');
  });

  it('aborts stale window requests and keeps existing stories visible on refresh failure in PerspectivesPage', async () => {
    const cluster24 = [
      {
        id: 'story-24h',
        title: 'Fresh 24h story',
        category: 'political',
        location: { lat: 50, lng: 30, label: 'Kyiv' },
        earliest: '2026-12-27T10:00:00Z',
        latest: '2026-12-27T11:00:00Z',
        perspectives: ['independent'],
        events: [
          {
            id: 'e1',
            source: 'RSS:Test',
            category: 'political',
            severity: 'high',
            title: 'Fresh 24h story',
            description: 'desc',
            timestamp: '2026-12-27T11:00:00Z',
            location: { lat: 50, lng: 30, label: 'Kyiv' },
            magnitude: 0.7,
            metadata: {},
            expiresAt: '2026-12-28T11:00:00Z',
          },
        ],
      },
    ];

    let resolveFirst: ((value: unknown) => void) | undefined;
    let firstSignal: AbortSignal | undefined;
    const fetchMock = jest.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes('windowHours=48')) {
        firstSignal = init?.signal as AbortSignal | undefined;
        return new Promise((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(cluster24),
      });
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<PerspectivesPage />);
    fireEvent.click(screen.getByRole('button', { name: '24h' }));

    expect(firstSignal?.aborted).toBe(true);
    await waitFor(() => expect(screen.getAllByText('Fresh 24h story').length).toBeGreaterThan(0));

    // Resolving the aborted 48h request must not overwrite the 24h view.
    act(() => {
      resolveFirst?.({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify([{ ...cluster24[0], id: 'story-48h', title: 'Stale 48h story' }]),
      });
    });
    expect(screen.queryByText('Stale 48h story')).toBeNull();
  });

  it('clears previous window stories when switching to a failing window, and retains them on same-window refresh failure', async () => {
    const cluster48 = [
      {
        id: 'story-48h',
        title: 'Cached 48h story',
        category: 'political',
        location: { lat: 50, lng: 30, label: 'Kyiv' },
        earliest: '2026-12-26T10:00:00Z',
        latest: '2026-12-27T11:00:00Z',
        perspectives: ['independent'],
        events: [
          {
            id: 'e48',
            source: 'RSS:Test',
            category: 'political',
            severity: 'high',
            title: 'Cached 48h story',
            description: 'desc',
            timestamp: '2026-12-27T11:00:00Z',
            location: { lat: 50, lng: 30, label: 'Kyiv' },
            magnitude: 0.7,
            metadata: {},
            expiresAt: '2026-12-28T11:00:00Z',
          },
        ],
      },
    ];

    global.fetch = jest.fn().mockImplementation(async (url: string) => {
      if (url.includes('windowHours=48')) {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          text: async () => JSON.stringify(cluster48),
        };
      }
      return {
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
        json: async () => ({ message: '24h failed' }),
      };
    }) as unknown as typeof fetch;

    const view = render(<PerspectivesPage />);
    await waitFor(() => expect(screen.getAllByText('Cached 48h story').length).toBeGreaterThan(0));

    fireEvent.click(screen.getByRole('button', { name: '24h' }));
    await waitFor(() =>
      expect(screen.getByText(/failed to load divergence data/i)).toBeTruthy(),
    );
    expect(screen.queryByText('Cached 48h story')).toBeNull();
    view.unmount();

    // Same-window refresh failure retains loaded stories with a non-blocking banner.
    jest.useFakeTimers();
    try {
      let calls = 0;
      global.fetch = jest.fn().mockImplementation(async () => {
        calls += 1;
        if (calls === 1) {
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            text: async () => JSON.stringify(cluster48),
          };
        }
        return {
          ok: false,
          status: 500,
          statusText: 'Internal Server Error',
          json: async () => ({ message: 'transient refresh error' }),
        };
      }) as unknown as typeof fetch;

      render(<PerspectivesPage />);
      await waitFor(() => expect(screen.getAllByText('Cached 48h story').length).toBeGreaterThan(0));

      await act(async () => {
        await jest.advanceTimersByTimeAsync(5 * 60 * 1000);
      });
      await waitFor(() =>
        expect(screen.getByText(/Refresh failed \(showing cached stories\)/)).toBeTruthy(),
      );
      expect(screen.getAllByText('Cached 48h story').length).toBeGreaterThan(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('bundles valid Natural Earth 110m GeoJSON with NAME and ISO_A3 and zero raw.githubusercontent.com references', () => {
    const clientRoot = path.resolve(__dirname, '..');
    const geoPath = path.join(clientRoot, 'public/geo/ne_110m_admin_0_countries.geojson');
    const parsed = JSON.parse(fs.readFileSync(geoPath, 'utf8')) as {
      type: string;
      features: Array<{ properties?: Record<string, unknown> }>;
    };
    expect(parsed.type).toBe('FeatureCollection');
    expect(parsed.features.length).toBeGreaterThanOrEqual(150);
    expect(typeof parsed.features[0]?.properties?.['NAME']).toBe('string');
    expect(typeof parsed.features[0]?.properties?.['ISO_A3']).toBe('string');

    const dirs = ['app', 'components', 'lib', 'hooks'];
    const hits: string[] = [];
    const walk = (dir: string) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) {
          if (fs.readFileSync(full, 'utf8').includes('raw.githubusercontent.com')) {
            hits.push(path.relative(clientRoot, full));
          }
        }
      }
    };
    for (const d of dirs) walk(path.join(clientRoot, d));
    expect(hits).toEqual([]);
  });

  it('accepts new INT category events with valid or omitted provenance and drops malformed provenance', async () => {
    const nowIso = new Date().toISOString();
    const base = {
      source: 'NetOps',
      category: 'network',
      severity: 'high',
      title: 'BGP anomaly',
      description: 'Route leak detected',
      timestamp: nowIso,
      location: { lat: 37.77, lng: -122.42, label: 'SF' },
      magnitude: 0.7,
      metadata: {},
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    };

    render(<StreamProbe categories={['network']} />);
    const es = FakeEventSource.instances[0]!;
    act(() => {
      es.emit('event', { ...base, id: 'net-no-prov' });
      es.emit('event', {
        ...base,
        id: 'net-valid-prov',
        title: 'ASN hijack',
        location: { lat: 51.5, lng: -0.1, label: 'London' },
        provenance: {
          sourceTier: 'tier-1',
          observationType: 'sensor',
          observedAt: nowIso,
          ingestedAt: nowIso,
          degradedMode: false,
          privacyScope: 'shareable',
        },
      });
      es.emit('event', {
        ...base,
        id: 'net-bad-prov',
        title: 'Malformed provenance event',
        location: { lat: 35.6, lng: 139.6, label: 'Tokyo' },
        provenance: {
          sourceTier: 'tier-9',
          observationType: 'sensor',
          observedAt: '2026-02-31T00:00:00Z',
          ingestedAt: nowIso,
          degradedMode: 'false',
        },
      });
    });

    await waitFor(() => expect(screen.getByTestId('count').textContent).toBe('2'));
  });

  it('reconciles same-ID outage closures/updates across SSE, refetch, remount cache, and snapshot races while preserving distinct network incidents (R49)', async () => {
    const baseMs = Date.now();
    const startIso = new Date(baseMs - 2 * 60 * 60 * 1000).toISOString();
    const endIso = new Date(baseMs - 30 * 60 * 1000).toISOString();
    const ttlIso = new Date(baseMs + 7 * 24 * 60 * 60 * 1000).toISOString();
    const openEvent = {
      id: 'cf-outage-r49-IR',
      source: 'Cloudflare Radar',
      category: 'network' as const,
      severity: 'high' as const,
      title: 'Cloudflare Radar REGIONAL: Iran',
      description: 'Ongoing',
      timestamp: startIso,
      location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
      magnitude: 0.78,
      metadata: { ongoing: true, endDate: null, asn: '13335' },
      expiresAt: ttlIso,
      provenance: {
        sourceTier: 'tier-1' as const,
        observationType: 'sensor' as const,
        observedAt: startIso,
        ingestedAt: new Date(baseMs - 60 * 60 * 1000).toISOString(),
        degradedMode: false,
      },
    };
    const closedEvent = {
      ...openEvent,
      severity: 'critical' as const,
      metadata: { ongoing: false, endDate: endIso, asn: '13335' },
      provenance: {
        ...openEvent.provenance,
        ingestedAt: new Date(baseMs - 10 * 60 * 1000).toISOString(),
      },
    };

    const R49Probe = () => {
      const { events } = useEventStream({ categories: ['network'] });
      return <div data-testid="r49-events">{JSON.stringify(events)}</div>;
    };

    // 1. Live SSE closure replaces open event in state AND survives remount from cache.
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => JSON.stringify([openEvent]),
    }) as unknown as typeof fetch;
    const first = render(<R49Probe />);
    await waitFor(() => expect(screen.getByTestId('r49-events').textContent).toContain('"ongoing":true'));
    const es = FakeEventSource.instances[FakeEventSource.instances.length - 1]!;
    act(() => {
      es.emit('event', closedEvent);
    });
    await waitFor(() => {
      const parsed = JSON.parse(screen.getByTestId('r49-events').textContent || '[]');
      expect(parsed).toHaveLength(1);
      expect(parsed[0].severity).toBe('critical');
      expect(parsed[0].metadata.ongoing).toBe(false);
      expect(parsed[0].metadata.endDate).toBe(endIso);
    });
    first.unmount();

    const remount = render(<R49Probe />);
    const remountParsed = JSON.parse(screen.getByTestId('r49-events').textContent || '[]');
    expect(remountParsed).toHaveLength(1);
    expect(remountParsed[0].metadata.ongoing).toBe(false);
    expect(remountParsed[0].metadata.endDate).toBe(endIso);
    remount.unmount();

    // 2. Direct mergeEvents checks: refetch closure, live-vs-snapshot race, and distinct network ASNs.
    const refetched = mergeEvents([openEvent], [closedEvent]);
    expect(refetched).toHaveLength(1);
    expect(refetched[0]!.metadata.ongoing).toBe(false);
    expect(refetched[0]!.severity).toBe('critical');

    const snapshotVsLive = mergeEvents([openEvent], [closedEvent]);
    expect(snapshotVsLive[0]!.metadata.ongoing).toBe(false);

    const closedWithoutIngested = { ...closedEvent, provenance: undefined };
    const openWithoutIngested = { ...openEvent, provenance: undefined };
    expect(mergeEvents([closedWithoutIngested], [openWithoutIngested])[0]!.metadata.ongoing).toBe(false);

    const asnA = {
      ...openEvent,
      id: 'cf-outage-A-US',
      title: 'Identical outage title',
      location: { lat: 37.1, lng: -95.7, label: 'United States', countryCode: 'US' },
      metadata: { ongoing: true, endDate: null, asn: '13335' },
    };
    const asnB = {
      ...asnA,
      id: 'cf-outage-B-US',
      metadata: { ongoing: true, endDate: null, asn: '15169' },
    };
    const mergedDistinct = mergeEvents([asnA], [asnB]);
    expect(mergedDistinct.map((e) => e.id).sort()).toEqual(['cf-outage-A-US', 'cf-outage-B-US']);
  });

  it('preserves active ongoing outages past MAX_EVENTS, accepts backward start revisions, rejects stale open replays, and reconciles stale overlays (R50)', () => {
    const nowMs = Date.now();
    const ongoingStart = new Date(nowMs - 48 * 60 * 60 * 1000).toISOString();
    const ongoingIngested = new Date(nowMs - 10 * 60 * 1000).toISOString();
    const ttl = new Date(nowMs + 7 * 24 * 60 * 60 * 1000).toISOString();
    const activeOngoing = {
      id: 'cf-r50-ongoing-keep',
      source: 'Cloudflare Radar',
      category: 'network' as const,
      severity: 'critical' as const,
      title: 'Long ongoing outage',
      description: 'Active',
      timestamp: ongoingStart,
      location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
      magnitude: 0.92,
      metadata: { ongoing: true, endDate: null },
      expiresAt: ttl,
      provenance: {
        sourceTier: 'tier-1' as const,
        observationType: 'sensor' as const,
        observedAt: ongoingStart,
        ingestedAt: ongoingIngested,
        degradedMode: false,
      },
    };
    const recent500 = Array.from({ length: 500 }, (_, i) => ({
      id: `pt-${i}`,
      source: 'USGS',
      category: 'environmental' as const,
      severity: 'low' as const,
      title: `Point ${i}`,
      description: 'Event',
      timestamp: new Date(nowMs - (500 - i) * 1000).toISOString(),
      location: { lat: (i % 40) - 20, lng: (i % 80) - 40, label: `Site ${i}` },
      magnitude: 0.2,
      metadata: {},
      expiresAt: ttl,
    }));
    const liveNewer = {
      ...recent500[0]!,
      id: 'pt-live-new',
      timestamp: new Date(nowMs + 1000).toISOString(),
    };
    const mergedCap = mergeEvents([activeOngoing, ...recent500], [liveNewer]);
    expect(mergedCap).toHaveLength(500);
    expect(mergedCap.some((e) => e.id === 'cf-r50-ongoing-keep')).toBe(true);

    // USGS backward origin-time correction & Cloudflare backward startDate closure accepted.
    const usgsV1 = {
      ...recent500[0]!,
      id: 'usgs-r50-client',
      title: 'M 5.1',
      timestamp: new Date(nowMs - 10_000).toISOString(),
    };
    const usgsV2 = {
      ...usgsV1,
      title: 'M 6.8',
      severity: 'high' as const,
      timestamp: new Date(nowMs - 11_500).toISOString(),
    };
    expect(mergeEvents([usgsV1], [usgsV2])[0]!.title).toBe('M 6.8');

    const closedEnd = new Date(nowMs - 90 * 60 * 1000).toISOString();
    const cfClosedBack = {
      ...activeOngoing,
      timestamp: new Date(nowMs - 52 * 60 * 60 * 1000).toISOString(),
      metadata: { ongoing: false, endDate: closedEnd },
      provenance: {
        ...activeOngoing.provenance,
        observedAt: new Date(nowMs - 52 * 60 * 60 * 1000).toISOString(),
        ingestedAt: new Date(nowMs - 5 * 60 * 1000).toISOString(),
      },
    };
    expect(mergeEvents([activeOngoing], [cfClosedBack])[0]!.metadata.ongoing).toBe(false);

    // Stale open replay with fresher local ingestedAt must NOT reopen a closed outage.
    const staleOpenReplay = {
      ...activeOngoing,
      provenance: {
        ...activeOngoing.provenance,
        ingestedAt: new Date(nowMs + 5_000).toISOString(),
      },
    };
    expect(mergeEvents([cfClosedBack], [staleOpenReplay])[0]!.metadata.ongoing).toBe(false);

    // Worldmap overlay reconciles stale open point against fresher live SSE closure BEFORE filtering.
    const staleLayer: GlobeLayerDefinition = {
      id: 'netops-outages',
      name: 'NetOps Outages',
      kind: 'points',
      enabled: true,
      accentColor: '#B388FF',
      itemCount: 1,
      capability: { status: 'available', pluginId: 'veritas.plugin.netops' },
      points: [
        {
          id: activeOngoing.id,
          lat: 32,
          lng: 53,
          altitude: 0.015,
          color: '#FF1744',
          size: 1.4,
          label: activeOngoing.title,
          data: activeOngoing,
        },
      ],
    };
    const reconciled = reconcileEventBackedLayerWithEvents(staleLayer, [cfClosedBack]);
    expect((reconciled.points?.[0]?.data as typeof cfClosedBack).metadata.ongoing).toBe(false);
    const filtered = applyFiltersToEventBackedLayer(reconciled, {
      categories: new Set(['network']),
      severities: new Set(['low', 'medium', 'high', 'critical']),
      cutoffMs: nowMs - 60 * 60 * 1000,
      nowMs,
      search: '',
    });
    expect(filtered.points).toHaveLength(0);
    // excludeOverlayOwnedEvents safety net preserves fresher base event when overlay data is older.
    expect(excludeOverlayOwnedEvents([cfClosedBack], [staleLayer]).map((e) => e.id)).toEqual([
      activeOngoing.id,
    ]);
  });

  it('prevents stale base resurrection via reconcileEventsWithPluginLayers and enforces 3-step closure permanence in mergeEvents (R51)', () => {
    const nowMs = Date.now();
    const staleOpenHigh = {
      id: 'cf-r51-ui-1',
      source: 'Cloudflare Radar',
      category: 'network' as const,
      severity: 'high' as const,
      title: 'Outage IR',
      description: 'Active',
      timestamp: new Date(nowMs - 2 * 60 * 60 * 1000).toISOString(),
      location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
      magnitude: 0.8,
      expiresAt: new Date(nowMs + 7 * 24 * 60 * 60 * 1000).toISOString(),
      metadata: { ongoing: true },
      provenance: {
        sourceTier: 'tier-1' as const,
        observationType: 'sensor' as const,
        observedAt: new Date(nowMs - 2 * 60 * 60 * 1000).toISOString(),
        ingestedAt: new Date(nowMs - 10 * 60 * 1000).toISOString(),
        degradedMode: false,
      },
    };
    const newerClosedLow = {
      ...staleOpenHigh,
      severity: 'low' as const,
      metadata: { ongoing: false, endDate: new Date(nowMs - 15 * 60 * 1000).toISOString() },
      provenance: {
        ...staleOpenHigh.provenance,
        ingestedAt: new Date(nowMs - 1 * 60 * 1000).toISOString(),
      },
    };
    const overlayLayer: GlobeLayerDefinition = {
      id: 'netops-outages',
      name: 'NetOps Outages',
      kind: 'points',
      enabled: true,
      accentColor: '#B388FF',
      itemCount: 1,
      capability: { status: 'available', pluginId: 'veritas.plugin.netops' },
      points: [
        {
          id: newerClosedLow.id,
          lat: 32,
          lng: 53,
          altitude: 0.015,
          color: '#00E676',
          size: 1.0,
          label: newerClosedLow.title,
          data: newerClosedLow,
        },
      ],
    };

    // Codex P1-7: Upgrading base events before filtering stops filtered-out low-severity overlay closure from resurrecting high-severity base marker.
    const upgradedEvents = reconcileEventsWithPluginLayers([staleOpenHigh], [overlayLayer]);
    expect(upgradedEvents[0]!.severity).toBe('low');
    expect(upgradedEvents[0]!.metadata.ongoing).toBe(false);
    const filteredOverlay = applyFiltersToEventBackedLayer(overlayLayer, {
      categories: new Set(['network']),
      severities: new Set(['high', 'critical']),
      cutoffMs: nowMs - 24 * 60 * 60 * 1000,
      nowMs,
      search: '',
    });
    expect(filteredOverlay.points).toHaveLength(0);
    const remainingBase = excludeOverlayOwnedEvents(
      upgradedEvents.filter((e) => e.severity === 'high' || e.severity === 'critical'),
      [filteredOverlay],
    );
    expect(remainingBase).toHaveLength(0);

    // Codex P1-1: 3-step closed -> omitted -> ongoing refuses to reopen terminal closure.
    const omittedRev = {
      ...newerClosedLow,
      metadata: {},
      provenance: {
        ...newerClosedLow.provenance,
        ingestedAt: new Date(nowMs + 10_000).toISOString(),
      },
    };
    const reopenRev = {
      ...newerClosedLow,
      metadata: { ongoing: true },
      provenance: {
        ...newerClosedLow.provenance,
        ingestedAt: new Date(nowMs + 20_000).toISOString(),
      },
    };
    const step2 = mergeEvents([newerClosedLow], [omittedRev]);
    expect(step2[0]!.metadata.ongoing).toBe(false);
    const step3 = mergeEvents(step2, [reopenRev]);
    expect(step3[0]!.metadata.ongoing).toBe(false);
  });

  it('retains accepted closures in knownRevisions after 500-event feed eviction (R52)', () => {
    const nowMs = Date.now();
    const ttl = new Date(nowMs + 7 * 24 * 60 * 60 * 1000).toISOString();
    const makeProv = (ingMs: number, obsMs = nowMs - 3 * 60 * 60 * 1000) => ({
      sourceTier: 'tier-1' as const,
      observationType: 'sensor' as const,
      observedAt: new Date(obsMs).toISOString(),
      ingestedAt: new Date(ingMs).toISOString(),
      degradedMode: false,
    });
    const oldOngoing = {
      id: 'cf-r52-evict-1',
      source: 'Cloudflare Radar',
      category: 'network' as const,
      severity: 'high' as const,
      title: 'Outage IR',
      description: 'Active',
      timestamp: new Date(nowMs - 48 * 60 * 60 * 1000).toISOString(),
      location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
      magnitude: 0.8,
      expiresAt: ttl,
      metadata: { ongoing: true },
      provenance: makeProv(nowMs - 10 * 60 * 1000, nowMs - 48 * 60 * 60 * 1000),
    };
    const recent500 = Array.from({ length: 500 }, (_, i) => ({
      ...oldOngoing,
      id: `pt-r52-${i}`,
      title: `Point ${i}`,
      category: 'political' as const,
      metadata: {},
      timestamp: new Date(nowMs - (500 - i) * 1000).toISOString(),
      provenance: makeProv(nowMs - (500 - i) * 1000, nowMs - (500 - i) * 1000),
    }));
    const closedOld = {
      ...oldOngoing,
      metadata: { ongoing: false, endDate: new Date(nowMs - 2 * 60 * 1000).toISOString() },
      provenance: makeProv(nowMs - 1 * 60 * 1000, nowMs - 48 * 60 * 60 * 1000),
    };
    const newerPt = {
      ...recent500[499]!,
      id: 'pt-r52-newest',
      title: 'Point newest',
      timestamp: new Date(nowMs + 5_000).toISOString(),
      provenance: makeProv(nowMs + 5_000, nowMs + 5_000),
    };

    // Reserve keeps ongoing outage in the 500-event feed initially; closure arrives and then gets evicted by newerPt.
    const initial = mergeEvents([oldOngoing, ...recent500], []);
    expect(initial.some((e) => e.id === oldOngoing.id)).toBe(true);
    let ledger = recordKnownEventRevisions(new Map(), [oldOngoing, closedOld]);
    const afterClose = mergeEvents(initial, [closedOld]);
    const afterEvict = mergeEvents(afterClose, [newerPt]);
    expect(afterEvict).toHaveLength(500);
    expect(afterEvict.some((e) => e.id === oldOngoing.id)).toBe(false);
    ledger = recordKnownEventRevisions(ledger, afterEvict);

    const staleOverlay: GlobeLayerDefinition = {
      id: 'netops-outages',
      name: 'NetOps Outages',
      kind: 'points',
      enabled: true,
      accentColor: '#B388FF',
      itemCount: 1,
      capability: { status: 'available', pluginId: 'veritas.plugin.netops' },
      points: [
        {
          id: oldOngoing.id,
          lat: 32,
          lng: 53,
          altitude: 0.015,
          color: '#FF1744',
          size: 1.4,
          label: oldOngoing.title,
          data: oldOngoing,
        },
      ],
    };
    // Codex P2-8: Passing knownRevisions prevents evicted closure from resurrecting stale ongoing overlay point.
    const reconciled = reconcileEventBackedLayerWithEvents(
      staleOverlay,
      afterEvict,
      Array.from(ledger.values()),
    );
    expect((reconciled.points?.[0]?.data as typeof closedOld).metadata.ongoing).toBe(false);
    expect((reconciled.points?.[0]?.data as typeof closedOld).metadata.endDate).toBe(
      closedOld.metadata.endDate,
    );

    // Codex P2-2 (R53): Replaying stale ongoing outage through mergeEvents with knownRevisions must NOT re-enter the base feed.
    const staleReplay = {
      ...oldOngoing,
      provenance: makeProv(nowMs + 10_000, nowMs - 48 * 60 * 60 * 1000),
    };
    const afterReplay = mergeEvents(afterEvict, [staleReplay], Array.from(ledger.values()));
    expect(afterReplay).toHaveLength(500);
    expect(afterReplay.some((e) => e.id === oldOngoing.id && e.metadata.ongoing === true)).toBe(false);
    expect(afterReplay.find((e) => e.id === oldOngoing.id)?.metadata.ongoing ?? false).toBe(false);
  });

  it('persists overlay closures across remount without caching overlay-only IDs and memoizes knownRevisions (R54)', async () => {
    const nowMs = Date.now();
    const startIso = new Date(nowMs - 2 * 60 * 60 * 1000).toISOString();
    const endIso = new Date(nowMs - 30 * 60 * 1000).toISOString();
    const ttlIso = new Date(nowMs + 7 * 24 * 60 * 60 * 1000).toISOString();
    const openEvent = {
      id: 'cf-r54-overlay-remount',
      source: 'Cloudflare Radar',
      category: 'network' as const,
      severity: 'high' as const,
      title: 'Overlay outage R54',
      description: 'Active',
      timestamp: startIso,
      location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR', region: 'r54' },
      magnitude: 0.85,
      metadata: { ongoing: true, endDate: null },
      expiresAt: ttlIso,
      provenance: {
        sourceTier: 'tier-1' as const,
        observationType: 'sensor' as const,
        observedAt: startIso,
        ingestedAt: new Date(nowMs - 60 * 60 * 1000).toISOString(),
        degradedMode: false,
      },
    };
    const closedOverlay = {
      ...openEvent,
      metadata: { ongoing: false, endDate: endIso },
      provenance: {
        ...openEvent.provenance,
        ingestedAt: new Date(nowMs - 10 * 60 * 1000).toISOString(),
      },
    };
    const overlayOnly = {
      ...openEvent,
      id: 'cf-r54-overlay-only',
      title: 'Overlay only item',
      metadata: { ongoing: false, endDate: endIso },
    };

    const seenKnownRefs: Array<unknown> = [];
    let triggerOverlay!: (items: typeof closedOverlay[]) => void;
    const R54Probe = ({ tick }: { tick: number }) => {
      const { events, knownRevisions, recordOverlayRevisions } = useEventStream({
        categories: ['network'],
        regions: ['r54'],
      });
      seenKnownRefs.push(knownRevisions);
      triggerOverlay = recordOverlayRevisions;
      return (
        <div data-testid="r54-events" data-tick={String(tick)}>
          {JSON.stringify(events)}
        </div>
      );
    };

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => JSON.stringify([openEvent]),
    }) as unknown as typeof fetch;

    const first = render(<R54Probe tick={0} />);
    await waitFor(() =>
      expect(screen.getByTestId('r54-events').textContent).toContain('"ongoing":true'),
    );

    // Claude P2-6: unrelated rerender keeps knownRevisions referentially stable.
    const refBeforeRerender = seenKnownRefs[seenKnownRefs.length - 1];
    first.rerender(<R54Probe tick={1} />);
    expect(seenKnownRefs[seenKnownRefs.length - 1]).toBe(refBeforeRerender);

    // Codex P2-9: overlay closure updates state AND fresh cache (preserving fetchedAt) without adding overlay-only IDs.
    const cacheKey = 'veritas:worldmap:recent-events:network|r54';
    const fetchedAtBefore = JSON.parse(window.sessionStorage.getItem(cacheKey) || '{}').fetchedAt;
    expect(typeof fetchedAtBefore).toBe('number');
    expect(fetchedAtBefore).toBeGreaterThan(0);

    act(() => {
      triggerOverlay([closedOverlay, overlayOnly]);
    });
    await waitFor(() => {
      const parsed = JSON.parse(screen.getByTestId('r54-events').textContent || '[]');
      expect(parsed).toHaveLength(1);
      expect(parsed[0].id).toBe(openEvent.id);
      expect(parsed[0].metadata.ongoing).toBe(false);
    });
    const cacheAfter = JSON.parse(window.sessionStorage.getItem(cacheKey) || '{}');
    expect(cacheAfter.fetchedAt).toBe(fetchedAtBefore);
    expect(cacheAfter.events.map((e: { id: string }) => e.id)).toEqual([openEvent.id]);
    expect(cacheAfter.events[0].metadata.ongoing).toBe(false);
    first.unmount();

    // Remount reads Closed directly from the reconciled cache.
    const remount = render(<R54Probe tick={2} />);
    const remountParsed = JSON.parse(screen.getByTestId('r54-events').textContent || '[]');
    expect(remountParsed).toHaveLength(1);
    expect(remountParsed[0].metadata.ongoing).toBe(false);
    expect(remountParsed[0].metadata.endDate).toBe(endIso);
    remount.unmount();
  });

  it('prevents an in-flight stale refresh from overwriting an overlay closure after unmount (R55)', async () => {
    const nowMs = Date.now();
    const startIso = new Date(nowMs - 2 * 60 * 60 * 1000).toISOString();
    const endIso = new Date(nowMs - 20 * 60 * 1000).toISOString();
    const ttlIso = new Date(nowMs + 7 * 24 * 60 * 60 * 1000).toISOString();
    const openEvent = {
      id: 'cf-r55-stale-refresh',
      source: 'Cloudflare Radar',
      category: 'network' as const,
      severity: 'high' as const,
      title: 'Overlay outage R55',
      description: 'Active',
      timestamp: startIso,
      location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR', region: 'r55' },
      magnitude: 0.85,
      metadata: { ongoing: true, endDate: null },
      expiresAt: ttlIso,
      provenance: {
        sourceTier: 'tier-1' as const,
        observationType: 'sensor' as const,
        observedAt: startIso,
        ingestedAt: new Date(nowMs - 60 * 60 * 1000).toISOString(),
        degradedMode: false,
      },
    };
    const closedOverlay = {
      ...openEvent,
      metadata: { ongoing: false, endDate: endIso },
      provenance: {
        ...openEvent.provenance,
        ingestedAt: new Date(nowMs - 5 * 60 * 1000).toISOString(),
      },
    };
    const overlayOnly = {
      ...openEvent,
      id: 'cf-r55-overlay-only',
      title: 'Overlay only R55',
      metadata: { ongoing: false, endDate: endIso },
    };

    // Start with fresh initial fetch returning openEvent.
    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => JSON.stringify([openEvent]),
    }) as unknown as typeof fetch;

    let triggerOverlay!: (items: typeof closedOverlay[]) => void;
    const R55Probe = () => {
      const { events, recordOverlayRevisions } = useEventStream({
        categories: ['network'],
        regions: ['r55'],
      });
      triggerOverlay = recordOverlayRevisions;
      return <div data-testid="r55-events">{JSON.stringify(events)}</div>;
    };

    const first = render(<R55Probe />);
    await waitFor(() =>
      expect(screen.getByTestId('r55-events').textContent).toContain('"ongoing":true'),
    );

    // Apply overlay closure and unmount.
    act(() => {
      triggerOverlay([closedOverlay, overlayOnly]);
    });
    await waitFor(() =>
      expect(screen.getByTestId('r55-events').textContent).toContain('"ongoing":false'),
    );
    first.unmount();

    // Start an in-flight forced prefetch resolving with the stale open snapshot while unmounted.
    let resolveStale!: (value: Response) => void;
    const stalePromise = new Promise<Response>((resolve) => {
      resolveStale = resolve;
    });
    global.fetch = jest.fn().mockReturnValueOnce(stalePromise) as unknown as typeof fetch;
    const { prefetchRecentEvents } = await import('../lib/use-event-stream');
    const prefetchTask = prefetchRecentEvents(true);
    resolveStale({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => JSON.stringify([openEvent]),
    } as unknown as Response);
    await prefetchTask;

    // Remounting hydrates Closed from cache and does NOT inject overlay-only IDs.
    const remount = render(<R55Probe />);
    const parsed = JSON.parse(screen.getByTestId('r55-events').textContent || '[]');
    expect(parsed.map((e: { id: string }) => e.id)).toEqual([openEvent.id]);
    expect(parsed[0].metadata.ongoing).toBe(false);
    expect(parsed[0].metadata.endDate).toBe(endIso);
    remount.unmount();
  });

  it('records snapshot closures evicted past 500 events by an in-flight SSE event (R56)', async () => {
    const nowMs = Date.now();
    const ttlIso = new Date(nowMs + 7 * 24 * 60 * 60 * 1000).toISOString();
    const olderStartIso = new Date(nowMs - 48 * 60 * 60 * 1000).toISOString();
    const olderEndIso = new Date(nowMs - 47 * 60 * 60 * 1000).toISOString();
    const closedEvicted = {
      id: 'cf-r56-evicted-closed',
      source: 'Cloudflare Radar',
      category: 'network' as const,
      severity: 'high' as const,
      title: 'Evicted closed outage R56',
      description: 'Resolved before cutoff',
      timestamp: olderStartIso,
      location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR', region: 'r56' },
      magnitude: 0.8,
      metadata: { ongoing: false, endDate: olderEndIso },
      expiresAt: ttlIso,
      provenance: {
        sourceTier: 'tier-1' as const,
        observationType: 'sensor' as const,
        observedAt: olderStartIso,
        ingestedAt: new Date(nowMs - 10 * 60 * 1000).toISOString(),
        degradedMode: false,
      },
    };
    const staleOpen = {
      ...closedEvicted,
      metadata: { ongoing: true, endDate: null },
      provenance: {
        ...closedEvicted.provenance,
        ingestedAt: new Date(nowMs - 60 * 60 * 1000).toISOString(),
      },
    };
    const newer499 = Array.from({ length: 499 }, (_, i) => {
      const ts = new Date(nowMs - (i + 2) * 60_000).toISOString();
      return {
        id: `ev-r56-new-${i}`,
        source: 'Test',
        category: 'network' as const,
        severity: 'low' as const,
        title: `Newer ${i}`,
        description: `Event ${i}`,
        timestamp: ts,
        location: { lat: 10, lng: 10, label: 'Region', region: 'r56' },
        magnitude: 0.2,
        metadata: {},
        expiresAt: ttlIso,
      };
    });
    const sseNewer = {
      id: 'ev-r56-sse-newest',
      source: 'Test',
      category: 'network' as const,
      severity: 'medium' as const,
      title: 'In-flight SSE newest',
      description: 'Arrived during fetch',
      timestamp: new Date(nowMs - 30_000).toISOString(),
      location: { lat: 10, lng: 10, label: 'Region', region: 'r56' },
      magnitude: 0.3,
      metadata: {},
      expiresAt: ttlIso,
    };

    let resolveFetch!: (value: Response) => void;
    const deferredFetch = new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    });
    global.fetch = jest.fn().mockReturnValueOnce(deferredFetch) as unknown as typeof fetch;

    let latestKnown: typeof closedEvicted[] = [];
    let latestEvents: typeof closedEvicted[] = [];
    const R56Probe = () => {
      const { events, knownRevisions } = useEventStream({
        categories: ['network'],
        regions: ['r56'],
      });
      latestEvents = events as typeof closedEvicted[];
      latestKnown = knownRevisions as typeof closedEvicted[];
      return (
        <div data-testid="r56-count" data-known={String(knownRevisions.length)}>
          {String(events.length)}
        </div>
      );
    };

    const view = render(<R56Probe />);
    const es = FakeEventSource.instances[FakeEventSource.instances.length - 1]!;
    act(() => {
      es.emit('event', sseNewer);
    });
    act(() => {
      resolveFetch({
        ok: true,
        status: 200,
        statusText: 'OK',
        text: async () => JSON.stringify([...newer499, closedEvicted]),
      } as unknown as Response);
    });

    await waitFor(() => {
      expect(screen.getByTestId('r56-count').textContent).toBe('500');
      expect(latestKnown.some((e) => e.id === closedEvicted.id)).toBe(true);
    });
    expect(latestEvents.some((e) => e.id === closedEvicted.id)).toBe(false);
    const recorded = latestKnown.find((e) => e.id === closedEvicted.id)!;
    expect(recorded.metadata.ongoing).toBe(false);
    expect(recorded.metadata.endDate).toBe(olderEndIso);
    const reconciled = mergeEvents([staleOpen], [], latestKnown);
    expect(reconciled[0]!.metadata.ongoing).toBe(false);
    view.unmount();
  });

  it('rebinds selected worldmap base/ticker events live and preserves evicted closures (R57)', () => {
    const baseMs = Date.parse('2026-12-27T12:00:00.000Z');
    const selectedOpen: GlobalEvent = {
      id: 'net-r57-sel-1',
      source: 'Cloudflare Radar',
      category: 'network' as const,
      severity: 'high' as const,
      title: 'Regional outage ongoing',
      description: 'Ongoing',
      timestamp: new Date(baseMs).toISOString(),
      location: { lat: 37.77, lng: -122.42, label: 'US' },
      magnitude: 0.7,
      metadata: { ongoing: true },
      expiresAt: new Date(baseMs + 86_400_000).toISOString(),
      provenance: {
        sourceTier: 'tier-1' as const,
        observationType: 'sensor' as const,
        observedAt: new Date(baseMs).toISOString(),
        ingestedAt: new Date(baseMs).toISOString(),
        degradedMode: false,
      },
    };
    const updatedHigh: GlobalEvent = {
      ...selectedOpen,
      title: 'Regional outage escalated',
      severity: 'critical',
      provenance: {
        ...selectedOpen.provenance!,
        ingestedAt: new Date(baseMs + 60_000).toISOString(),
      },
    };
    const evictedClosed: GlobalEvent = {
      ...updatedHigh,
      title: 'Regional outage resolved',
      severity: 'medium',
      metadata: { ongoing: false, endDate: new Date(baseMs + 120_000).toISOString() },
      provenance: {
        ...selectedOpen.provenance!,
        ingestedAt: new Date(baseMs + 120_000).toISOString(),
      },
    };

    // Live rebind from reconciledEvents upgrades an open selection.
    expect(resolveLiveEventSelection(selectedOpen, [updatedHigh], [])).toEqual(updatedHigh);

    // After eviction from reconciledEvents, knownRevisions keeps the terminal closure bound.
    expect(resolveLiveEventSelection(selectedOpen, [], [evictedClosed])).toEqual(evictedClosed);

    // A stale open event in reconciledEvents never regresses an already-closed selection.
    expect(resolveLiveEventSelection(evictedClosed, [selectedOpen], [])).toEqual(evictedClosed);

    // Null selection stays null.
    expect(resolveLiveEventSelection(null, [updatedHigh], [evictedClosed])).toBeNull();
  });

  it('keeps stream, base, and overlay consistent on equal-ingestedAt ties and evicts reclassified non-network events (R58)', () => {
    const baseMs = Date.parse('2026-12-27T12:00:00.000Z');
    const ingIso = new Date(baseMs).toISOString();
    const baseCritical: GlobalEvent = {
      id: 'net-r58-tie',
      source: 'Cloudflare Radar',
      category: 'network',
      severity: 'critical',
      title: 'Outage critical',
      description: 'Initial',
      timestamp: ingIso,
      location: { lat: 35, lng: 51, label: 'Tehran' },
      magnitude: 0.9,
      metadata: { ongoing: true },
      expiresAt: new Date(baseMs + 86_400_000).toISOString(),
      provenance: {
        sourceTier: 'tier-1',
        observationType: 'sensor',
        observedAt: ingIso,
        ingestedAt: ingIso,
        degradedMode: false,
      },
    };
    const correctedLow: GlobalEvent = {
      ...baseCritical,
      severity: 'low',
      title: 'Outage corrected low',
    };
    const layer: GlobeLayerDefinition = {
      id: 'netops-outages',
      pluginId: 'netops',
      name: 'Network Outages',
      description: 'Outages',
      kind: 'points',
      enabled: true,
      accentColor: '#B388FF',
      itemCount: 1,
      capability: { status: 'available', source: 'Cloudflare Radar' },
      points: [
        {
          id: baseCritical.id,
          lat: 35,
          lng: 51,
          color: '#FF1744',
          size: 1.4,
          label: baseCritical.title,
          data: baseCritical,
        },
      ],
    };

    // Legacy equal-ingestedAt tie without revisionSeq resolves consistently to `low` across stream/base/overlay.
    const streamTie = mergeEvents([baseCritical], [correctedLow], []);
    const baseTie = reconcileEventsWithPluginLayers([correctedLow], [layer]);
    const overlayTie = reconcileEventBackedLayerWithEvents(layer, streamTie, []);
    expect(streamTie[0]?.severity).toBe('low');
    expect(baseTie[0]?.severity).toBe('low');
    expect((overlayTie.points?.[0]?.data as GlobalEvent).severity).toBe('low');

    // Authoritative revisionSeq breaks equal-ingestedAt ties in both directions.
    const seq1 = { ...baseCritical, revisionSeq: 1 };
    const seq2 = { ...correctedLow, revisionSeq: 2 };
    const layerSeq2: GlobeLayerDefinition = {
      ...layer,
      points: [{ ...layer.points![0]!, data: seq2 }],
    };
    expect(reconcileEventsWithPluginLayers([seq1], [layerSeq2])[0]?.severity).toBe('low');
    expect(
      (
        reconcileEventBackedLayerWithEvents(
          { ...layer, points: [{ ...layer.points![0]!, data: seq1 }] },
          [seq2],
          [],
        ).points?.[0]?.data as GlobalEvent
      ).severity,
    ).toBe('low');
    expect(
      (reconcileEventBackedLayerWithEvents(layerSeq2, [seq1], []).points?.[0]?.data as GlobalEvent)
        .severity,
    ).toBe('low');

    // Category reclassification from `network` -> `geoint` evicts the point from netops-outages.
    const reclassified: GlobalEvent = {
      ...baseCritical,
      category: 'geoint',
      title: 'Reclassified as GEOINT',
      provenance: {
        ...baseCritical.provenance!,
        ingestedAt: new Date(baseMs + 60_000).toISOString(),
      },
    };
    const evictedLayer = reconcileEventBackedLayerWithEvents(layer, [reclassified], []);
    expect(evictedLayer.points).toHaveLength(0);
    expect(evictedLayer.itemCount).toBe(0);

    // Defensive filter check rejects any point whose data.category is disabled even if `network` is enabled.
    const mixedLayer: GlobeLayerDefinition = {
      ...layer,
      points: [{ ...layer.points![0]!, data: reclassified }],
    };
    const filteredMixed = applyFiltersToEventBackedLayer(mixedLayer, {
      categories: new Set(['network']),
      severities: new Set(['low', 'medium', 'high', 'critical']),
      cutoffMs: baseMs - 60_000,
      nowMs: baseMs + 120_000,
      search: '',
    });
    expect(filteredMixed.points).toHaveLength(0);
    expect(filteredMixed.itemCount).toBe(0);
  });

  it('never compares revisionSeq across distinct sidecar event IDs during mergeEvents', () => {
    const baseMs = Date.UTC(2026, 5, 1, 12, 0, 0);
    const olderHighSeq: GlobalEvent = {
      id: 'sidecar:node-a:ev1',
      source: 'Cloudflare Radar',
      category: 'network',
      severity: 'high',
      title: 'Outage IR',
      description: 'Older collector report',
      timestamp: new Date(baseMs).toISOString(),
      location: { lat: 32, lng: 53, label: 'Iran', countryCode: 'IR' },
      magnitude: 0.8,
      metadata: { ongoing: true, sourceEventId: 'ev1' },
      expiresAt: new Date(baseMs + 86_400_000).toISOString(),
      revisionSeq: 5,
      provenance: {
        sourceTier: 'tier-1',
        observationType: 'sensor',
        observedAt: new Date(baseMs).toISOString(),
        ingestedAt: new Date(baseMs).toISOString(),
        degradedMode: false,
      },
    };
    const newerLowSeq: GlobalEvent = {
      ...olderHighSeq,
      id: 'sidecar:node-b:ev1',
      description: 'Newer collector report',
      revisionSeq: 1,
      provenance: {
        ...olderHighSeq.provenance!,
        ingestedAt: new Date(baseMs + 60_000).toISOString(),
      },
    };
    const merged = mergeEvents([olderHighSeq], [newerLowSeq]);
    expect(merged.map((e) => e.id)).toEqual(['sidecar:node-b:ev1']);
  });
});
