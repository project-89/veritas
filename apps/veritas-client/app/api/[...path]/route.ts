import { NextRequest } from 'next/server';

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const SKIP_REQUEST_HEADERS = new Set([...HOP_BY_HOP_HEADERS, 'host', 'content-length']);

const ALLOWED_RESPONSE_HEADERS = new Set([
  'content-type',
  'cache-control',
  'etag',
  'last-modified',
  'vary',
  'retry-after',
  'content-disposition',
  'x-accel-buffering',
]);

const NULL_BODY_STATUSES = new Set([204, 205, 304]);

function getApiUrl(): string {
  return process.env.API_URL || 'http://localhost:3000';
}

/**
 * Catch-all API proxy route. Replaces Next.js rewrites to give us
 * control over timeouts, streaming (SSE), and binary payloads.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  return proxy(req, await params);
}

export async function HEAD(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  return proxy(req, await params);
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  return proxy(req, await params);
}

export async function PUT(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  return proxy(req, await params);
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  return proxy(req, await params);
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ path: string[] }> },
) {
  return proxy(req, await params);
}

/**
 * Next.js already URL-decodes catch-all `params.path` segments once before
 * invoking the handler. Reject dot-segments, separators (including encoded `%2F`
 * decoded to `/`), backslashes, NUL bytes, and empty segments without decoding
 * a second time (so literal `%25` values like `100%` stay valid).
 */
function hasUnsafeSegment(segments: string[]): boolean {
  return segments.some(
    (seg) =>
      seg === '' ||
      seg === '.' ||
      seg === '..' ||
      seg.includes('/') ||
      seg.includes('\\') ||
      seg.includes('\0'),
  );
}

function parseConnectionNominated(headers: Headers): Set<string> {
  const nominated = new Set<string>();
  const connectionHeader = headers.get('connection');
  if (connectionHeader) {
    for (const token of connectionHeader.split(',')) {
      const normalized = token.trim().toLowerCase();
      if (normalized) nominated.add(normalized);
    }
  }
  return nominated;
}

function sanitizeLocationHeader(rawLocation: string, upstreamOrigin: string): string | null {
  if (/[\r\n]/.test(rawLocation)) {
    return null;
  }

  let relativePath: string | null = null;
  if (rawLocation.startsWith('/')) {
    if (rawLocation.startsWith('//') || rawLocation.startsWith('/\\')) {
      return null;
    }
    relativePath = rawLocation;
  } else {
    try {
      const parsed = new URL(rawLocation);
      if (
        parsed.origin !== upstreamOrigin ||
        !parsed.pathname.startsWith('/') ||
        parsed.pathname.startsWith('//') ||
        parsed.pathname.startsWith('/\\')
      ) {
        return null;
      }
      relativePath = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch {
      return null;
    }
  }

  if (/^\/api(?:\/|\?|#|$)/.test(relativePath)) {
    return relativePath;
  }
  return `/api${relativePath}`;
}

async function proxy(req: NextRequest, params: { path: string[] }) {
  if (!Array.isArray(params.path) || params.path.length === 0 || hasUnsafeSegment(params.path)) {
    return new Response(JSON.stringify({ error: 'Invalid proxy path' }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    });
  }

  const base = new URL(getApiUrl());
  const encodedPath = params.path.map((seg) => encodeURIComponent(seg)).join('/');
  const url = new URL(`/${encodedPath}`, base);

  // Guard against origin override or traversal escaping the configured API origin.
  if (url.origin !== base.origin) {
    return new Response(JSON.stringify({ error: 'Invalid proxy target origin' }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    });
  }

  // Forward repeated query parameters faithfully.
  req.nextUrl.searchParams.forEach((value, key) => {
    url.searchParams.append(key, value);
  });

  const connectionNominated = parseConnectionNominated(req.headers);

  const headers: Record<string, string> = {};
  req.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    // Skip hop-by-hop, Connection-nominated, host, framing, and next-specific headers.
    // Do NOT inject server-side VERITAS_API_KEY here — preserve the caller's auth boundary.
    if (
      !SKIP_REQUEST_HEADERS.has(lower) &&
      !connectionNominated.has(lower) &&
      !lower.startsWith('x-next-')
    ) {
      headers[key] = value;
    }
  });

  const body = req.method !== 'GET' && req.method !== 'HEAD' ? await req.arrayBuffer() : undefined;

  try {
    const response = await fetch(url.toString(), {
      method: req.method,
      headers,
      body,
      redirect: 'manual',
      signal: req.signal,
    });

    const responseConnectionNominated = parseConnectionNominated(response.headers);
    const responseHeaders = new Headers();
    response.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (responseConnectionNominated.has(lower)) {
        return;
      }
      if (ALLOWED_RESPONSE_HEADERS.has(lower)) {
        responseHeaders.set(lower, value);
      } else if (lower === 'location') {
        const safeLocation = sanitizeLocationHeader(value, base.origin);
        if (safeLocation) {
          responseHeaders.set('location', safeLocation);
        }
      }
    });

    if (req.method === 'HEAD' || NULL_BODY_STATUSES.has(response.status)) {
      return new Response(null, {
        status: response.status,
        statusText: response.statusText,
        headers: responseHeaders,
      });
    }

    if (!responseHeaders.has('content-type')) {
      responseHeaders.set('content-type', 'application/octet-stream');
    }

    // Stream response bytes directly to preserve binary payloads and SSE streams.
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Proxy error';
    return new Response(JSON.stringify({ error: message }), {
      status: 502,
      headers: { 'content-type': 'application/json' },
    });
  }
}
