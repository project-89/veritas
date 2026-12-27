import { render, screen, waitFor } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import { NervNav } from '../components/nerv/nerv-nav';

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

jest.mock('../lib/use-event-stream', () => ({
  prefetchRecentEvents: jest.fn().mockResolvedValue([]),
}));

describe('VF-01 launch hygiene', () => {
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

  it('builds SSE event stream URL with apiKey and filter params when NEXT_PUBLIC_VERITAS_API_KEY is set', () => {
    process.env['NEXT_PUBLIC_VERITAS_API_KEY'] = 'secret-sse-key';
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const api = require('../lib/api') as typeof import('../lib/api');

      const url = new URL(
        api.buildEventStreamUrl({ categories: ['environmental', 'maritime'], regions: ['eu'] }),
      );
      expect(url.pathname).toBe('/events/stream');
      expect(url.searchParams.get('apiKey')).toBe('secret-sse-key');
      expect(url.searchParams.get('categories')).toBe('environmental,maritime');
      expect(url.searchParams.get('regions')).toBe('eu');

      delete process.env['NEXT_PUBLIC_VERITAS_API_KEY'];
      const noKeyUrl = new URL(api.buildEventStreamUrl());
      expect(noKeyUrl.searchParams.has('apiKey')).toBe(false);
    });
  });

  it('routes fetchRecentEventsApi and fetchNarrativeDivergence through /api with x-api-key', async () => {
    process.env['NEXT_PUBLIC_VERITAS_API_KEY'] = 'client-test-key';
    const fetchMock = jest.fn().mockImplementation(async () => ({
      ok: true,
      status: 200,
      text: async () => '[]',
    }));
    global.fetch = fetchMock as unknown as typeof fetch;

    let api!: typeof import('../lib/api');
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      api = require('../lib/api') as typeof import('../lib/api');
    });

    await api.fetchRecentEventsApi(250);
    await api.fetchNarrativeDivergence(24, 30);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/events/recent?limit=250');
    expect(fetchMock.mock.calls[0][1].headers['x-api-key']).toBe('client-test-key');
    expect(fetchMock.mock.calls[1][0]).toBe('/api/events/divergence?limit=30&windowHours=24');
    expect(fetchMock.mock.calls[1][1].headers['x-api-key']).toBe('client-test-key');
  });

  it('handles 204 No Content cleanly inside request()', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 204,
      text: async () => '',
    }) as unknown as typeof fetch;

    let api!: typeof import('../lib/api');
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      api = require('../lib/api') as typeof import('../lib/api');
    });

    await expect(api.fetchHealth()).resolves.toBeUndefined();
  });

  it('renders live NervNav system health states from /api/health', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          status: 'ok',
          timestamp: '2026-12-27T12:00:00Z',
          uptimeSeconds: 100,
          mongo: 'connected',
        }),
    }) as unknown as typeof fetch;

    const first = render(<NervNav />);
    await waitFor(() => expect(screen.getByText('SYS:ONLINE')).toBeTruthy());
    first.unmount();

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          status: 'degraded',
          timestamp: '2026-12-27T12:00:00Z',
          uptimeSeconds: 100,
          mongo: 'disconnected',
        }),
    }) as unknown as typeof fetch;

    const second = render(<NervNav />);
    await waitFor(() => expect(screen.getByText('SYS:DEGRADED')).toBeTruthy());
    second.unmount();

    global.fetch = jest.fn().mockRejectedValue(new Error('offline')) as unknown as typeof fetch;
    render(<NervNav />);
    await waitFor(() => expect(screen.getByText('SYS:OFFLINE')).toBeTruthy());
  });

  it('contains zero runtime raw.githubusercontent.com references in client source', () => {
    const clientRoot = path.resolve(__dirname, '..');
    const dirs = ['app', 'components', 'lib', 'hooks'];
    const hits: string[] = [];

    const walk = (dir: string) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) {
          const content = fs.readFileSync(full, 'utf8');
          if (content.includes('raw.githubusercontent.com')) {
            hits.push(path.relative(clientRoot, full));
          }
        }
      }
    };

    for (const d of dirs) walk(path.join(clientRoot, d));
    expect(hits).toEqual([]);
  });
});
