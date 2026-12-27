/** @jest-environment node */
import { DELETE, GET, HEAD, PATCH, POST, PUT } from '../app/api/[...path]/route';

function makeRequest(
  url: string,
  init: { method: string; headers?: Record<string, string>; body?: Uint8Array | string },
) {
  const nextUrl = new URL(url);
  const headers = new Headers(init.headers);
  const rawBody =
    init.body === undefined
      ? new Uint8Array()
      : typeof init.body === 'string'
        ? new TextEncoder().encode(init.body)
        : init.body;
  const controller = new AbortController();
  return {
    method: init.method,
    nextUrl,
    headers,
    signal: controller.signal,
    arrayBuffer: async () => rawBody.slice().buffer,
  } as unknown as Parameters<typeof GET>[0];
}

describe('apps/veritas-client API proxy route', () => {
  const originalFetch = global.fetch;
  const originalApiUrl = process.env['API_URL'];

  beforeEach(() => {
    process.env['API_URL'] = 'http://upstream.test:4000';
  });

  afterEach(() => {
    global.fetch = originalFetch;
    if (originalApiUrl === undefined) {
      delete process.env['API_URL'];
    } else {
      process.env['API_URL'] = originalApiUrl;
    }
    jest.restoreAllMocks();
  });

  it('forwards GET, POST, PUT, PATCH, and DELETE methods/bodies/x-api-key while stripping hop-by-hop & Connection-nominated headers', async () => {
    const fetchMock = jest.fn().mockImplementation(
      async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'cache-control': 'no-store',
            etag: '"v1"',
            'content-encoding': 'gzip',
            'set-cookie': 'internal=should-drop',
          },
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
      const payload = method === 'GET' ? undefined : JSON.stringify({ name: `Renamed ${method}` });
      const req = makeRequest(
        'http://localhost:4200/api/investigations/abc/rename?tag=a&tag=b',
        {
          method,
          headers: {
            host: 'localhost:4200',
            connection: 'keep-alive, x-custom-hop',
            'x-custom-hop': 'strip-me',
            'keep-alive': 'timeout=5',
            'content-length': '999',
            'transfer-encoding': 'chunked',
            'x-next-router-state-tree': 'secret',
            'x-api-key': 'client-key-123',
            'content-type': 'application/json',
          },
          body: payload,
        },
      );

      const res = await handler(req, {
        params: Promise.resolve({ path: ['investigations', 'abc', 'rename'] }),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('etag')).toBe('"v1"');
      expect(res.headers.get('content-encoding')).toBeNull();
      expect(res.headers.get('set-cookie')).toBeNull();
      await expect(res.json()).resolves.toEqual({ ok: true });
    }

    expect(fetchMock).toHaveBeenCalledTimes(5);
    handlers.forEach(([method], idx) => {
      const [targetUrl, options] = fetchMock.mock.calls[idx] as [string, RequestInit];
      expect(targetUrl).toBe('http://upstream.test:4000/investigations/abc/rename?tag=a&tag=b');
      expect(options.method).toBe(method);
      expect(options.redirect).toBe('manual');
      expect(options.signal).toBeDefined();
      if (method === 'GET') {
        expect(options.body).toBeUndefined();
      } else {
        expect(new TextDecoder().decode(options.body as ArrayBuffer)).toBe(
          JSON.stringify({ name: `Renamed ${method}` }),
        );
      }
      const sentHeaders = options.headers as Record<string, string>;
      expect(sentHeaders['x-api-key']).toBe('client-key-123');
      expect(sentHeaders['host']).toBeUndefined();
      expect(sentHeaders['connection']).toBeUndefined();
      expect(sentHeaders['x-custom-hop']).toBeUndefined();
      expect(sentHeaders['keep-alive']).toBeUndefined();
      expect(sentHeaders['content-length']).toBeUndefined();
      expect(sentHeaders['transfer-encoding']).toBeUndefined();
      expect(sentHeaders['x-next-router-state-tree']).toBeUndefined();
    });
  });

  it('preserves binary bytes end-to-end without UTF-8 corruption', async () => {
    const rawBytes = new Uint8Array([0xff, 0x41, 0x00, 0xfe]);
    global.fetch = jest.fn().mockResolvedValue(
      new Response(rawBytes, {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      }),
    ) as unknown as typeof fetch;

    const req = makeRequest('http://localhost:4200/api/artifacts/bin', {
      method: 'POST',
      body: rawBytes,
    });
    const res = await POST(req, { params: Promise.resolve({ path: ['artifacts', 'bin'] }) });
    expect(res.status).toBe(200);
    const received = new Uint8Array(await res.arrayBuffer());
    expect(Array.from(received)).toEqual([255, 65, 0, 254]);
  });

  it('handles HEAD, 204, 205, and 304 with null bodies and preserves safe headers', async () => {
    global.fetch = jest.fn().mockResolvedValue(
      new Response(null, {
        status: 200,
        headers: { 'content-type': 'application/json', etag: '"abc"' },
      }),
    ) as unknown as typeof fetch;
    const headRes = await HEAD(
      makeRequest('http://localhost:4200/api/health', { method: 'HEAD' }),
      { params: Promise.resolve({ path: ['health'] }) },
    );
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('etag')).toBe('"abc"');
    expect(await headRes.text()).toBe('');

    for (const status of [204, 205, 304]) {
      global.fetch = jest.fn().mockResolvedValue(
        new Response(null, {
          status,
          statusText: `Status ${status}`,
          headers: status === 304 ? { etag: '"keep"' } : undefined,
        }),
      ) as unknown as typeof fetch;

      const req = makeRequest('http://localhost:4200/api/investigations/abc/archive', {
        method: 'PATCH',
      });
      const res = await PATCH(req, {
        params: Promise.resolve({ path: ['investigations', 'abc', 'archive'] }),
      });
      expect(res.status).toBe(status);
      if (status === 304) {
        expect(res.headers.get('etag')).toBe('"keep"');
      }
      expect(await res.text()).toBe('');
    }
  });

  it('sanitizes cross-origin and protocol-relative redirects and prefixes same-origin paths with /api', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example/steal' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: '//evil.example/steal' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'http://upstream.test:4000//evil.example/steal' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: '/events/recent' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'http://upstream.test:4000/events/recent?limit=10' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: '/api/events/recent?limit=5' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: '/../monitor' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: '/api/../monitor' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: '/%2e%2e/monitor' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: '/api/%2e%2e/monitor' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: '/%2e%2e%2fmonitor' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: '/events/100%25' },
        }),
      ) as unknown as typeof fetch;

    const callRedir = () =>
      GET(makeRequest('http://localhost:4200/api/redir', { method: 'GET' }), {
        params: Promise.resolve({ path: ['redir'] }),
      });

    expect((await callRedir()).headers.get('location')).toBeNull();
    expect((await callRedir()).headers.get('location')).toBeNull();
    expect((await callRedir()).headers.get('location')).toBeNull();
    expect((await callRedir()).headers.get('location')).toBe('/api/events/recent');
    expect((await callRedir()).headers.get('location')).toBe('/api/events/recent?limit=10');
    expect((await callRedir()).headers.get('location')).toBe('/api/events/recent?limit=5');
    expect((await callRedir()).headers.get('location')).toBe('/api/monitor');
    expect((await callRedir()).headers.get('location')).toBe('/api/monitor');
    expect((await callRedir()).headers.get('location')).toBeNull();
    expect((await callRedir()).headers.get('location')).toBeNull();
    expect((await callRedir()).headers.get('location')).toBeNull();
    expect((await callRedir()).headers.get('location')).toBe('/api/events/100%25');
  });

  it('strips Connection-nominated response headers even when allowlisted', async () => {
    global.fetch = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          connection: 'keep-alive, etag',
          etag: '"drop-me"',
          'cache-control': 'public, max-age=60',
        },
      }),
    ) as unknown as typeof fetch;

    const res = await GET(makeRequest('http://localhost:4200/api/resource', { method: 'GET' }), {
      params: Promise.resolve({ path: ['resource'] }),
    });
    expect(res.headers.get('etag')).toBeNull();
    expect(res.headers.get('connection')).toBeNull();
    expect(res.headers.get('cache-control')).toBe('public, max-age=60');
  });

  it('allows decoded literal percent values like 100% while rejecting traversal and separators', async () => {
    const fetchMock = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    const okRes = await GET(makeRequest('http://localhost:4200/api/identity/100%25', { method: 'GET' }), {
      params: Promise.resolve({ path: ['identity', '100%'] }),
    });
    expect(okRes.status).toBe(200);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://upstream.test:4000/identity/100%25');

    fetchMock.mockClear();
    const unsafePaths = [
      [],
      ['..', 'etc', 'passwd'],
      ['.'],
      ['investigations', 'a/b'],
      ['investigations', 'a\\b'],
      ['investigations', 'a\0b'],
      ['investigations', ''],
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
