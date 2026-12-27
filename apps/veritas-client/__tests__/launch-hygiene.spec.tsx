import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import PerspectivesPage from '../app/perspectives/page';
import { NervNav } from '../components/nerv/nerv-nav';
import { useEventStream } from '../lib/use-event-stream';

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

function StreamProbe({ categories }: { categories?: string[] }) {
  const { events, connected, error } = useEventStream({ categories });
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
});
