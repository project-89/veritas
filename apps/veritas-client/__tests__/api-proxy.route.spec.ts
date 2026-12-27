/** @jest-environment node */
import { DELETE, GET, PATCH, POST, PUT } from '../app/api/[...path]/route';

function makeRequest(
  url: string,
  init: { method: string; headers?: Record<string, string>; body?: string },
) {
  const nextUrl = new URL(url);
  const headers = new Headers(init.headers);
  return {
    method: init.method,
    nextUrl,
    headers,
    text: async () => init.body ?? '',
  } as unknown as Parameters<typeof GET>[0];
}

describe('apps/veritas-client API proxy route', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('forwards GET, POST, PUT, PATCH, and DELETE with x-api-key while stripping framing/next headers', async () => {
    const fetchMock = jest.fn().mockImplementation(
      async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    const handlers = [
      ['GET', GET],
      ['POST', POST],
      ['PUT', PUT],
      ['PATCH', PATCH],
      ['DELETE', DELETE],
    ] as const;

    for (const [method, handler] of handlers) {
      const req = makeRequest('http://localhost:4200/api/investigations/abc/rename?foo=bar', {
        method,
        headers: {
          host: 'localhost:4200',
          connection: 'keep-alive',
          'content-length': '999',
          'transfer-encoding': 'chunked',
          'x-next-router-state-tree': 'secret',
          'x-api-key': 'client-key-123',
          'content-type': 'application/json',
        },
        body: method === 'GET' ? undefined : JSON.stringify({ name: 'Renamed' }),
      });

      const res = await handler(req, {
        params: Promise.resolve({ path: ['investigations', 'abc', 'rename'] }),
      });
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({ ok: true });
    }

    expect(fetchMock).toHaveBeenCalledTimes(5);
    for (const [targetUrl, options] of fetchMock.mock.calls) {
      expect(targetUrl).toBe('http://localhost:3000/investigations/abc/rename?foo=bar');
      const sentHeaders = options.headers as Record<string, string>;
      expect(sentHeaders['x-api-key']).toBe('client-key-123');
      expect(sentHeaders['host']).toBeUndefined();
      expect(sentHeaders['connection']).toBeUndefined();
      expect(sentHeaders['content-length']).toBeUndefined();
      expect(sentHeaders['transfer-encoding']).toBeUndefined();
      expect(sentHeaders['x-next-router-state-tree']).toBeUndefined();
    }
  });

  it('returns null-body Response cleanly for 204/205/304 statuses', async () => {
    for (const status of [204, 205, 304]) {
      global.fetch = jest
        .fn()
        .mockResolvedValue(new Response(null, { status, statusText: `Status ${status}` })) as unknown as typeof fetch;

      const req = makeRequest('http://localhost:4200/api/investigations/abc/archive', {
        method: 'PATCH',
      });
      const res = await PATCH(req, {
        params: Promise.resolve({ path: ['investigations', 'abc', 'archive'] }),
      });
      expect(res.status).toBe(status);
      expect(await res.text()).toBe('');
    }
  });

  it('rejects path traversal and unsafe encoded segments with 400', async () => {
    const fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;

    const unsafePaths = [
      [],
      ['..', 'etc', 'passwd'],
      ['investigations', '%2e%2e', 'secret'],
      ['investigations', 'a%2fb'],
      ['investigations', 'a\\b'],
      ['investigations', ''],
      ['investigations', '%E0%A4%A'],
    ];

    for (const segments of unsafePaths) {
      const req = makeRequest('http://localhost:4200/api/test', { method: 'GET' });
      const res = await GET(req, { params: Promise.resolve({ path: segments }) });
      expect(res.status).toBe(400);
    }

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns 502 JSON error when upstream fetch fails', async () => {
    global.fetch = jest
      .fn()
      .mockRejectedValue(new Error('ECONNREFUSED')) as unknown as typeof fetch;

    const req = makeRequest('http://localhost:4200/api/health', { method: 'GET' });
    const res = await GET(req, { params: Promise.resolve({ path: ['health'] }) });
    expect(res.status).toBe(502);
    await expect(res.json()).resolves.toEqual({ error: 'ECONNREFUSED' });
  });
});
