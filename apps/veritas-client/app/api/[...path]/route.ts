import { NextRequest } from 'next/server';

const API_URL = process.env.API_URL || 'http://localhost:3000';

const SKIP_FORWARD_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
]);

const NULL_BODY_STATUSES = new Set([204, 205, 304]);

/**
 * Catch-all API proxy route. Replaces Next.js rewrites to give us
 * control over timeouts. The default rewrite proxy times out at ~30s
 * which is too short for search + classification pipelines.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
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

function hasUnsafeSegment(segments: string[]): boolean {
  return segments.some((seg) => {
    let decoded = seg;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return true;
    }
    return (
      seg === '' ||
      seg === '.' ||
      seg === '..' ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes('\0')
    );
  });
}

async function proxy(req: NextRequest, params: { path: string[] }) {
  if (!Array.isArray(params.path) || params.path.length === 0 || hasUnsafeSegment(params.path)) {
    return new Response(JSON.stringify({ error: 'Invalid proxy path' }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    });
  }

  const base = new URL(API_URL);
  const encodedPath = params.path.map((seg) => encodeURIComponent(seg)).join('/');
  const url = new URL(`/${encodedPath}`, base);

  // Guard against origin override or traversal escaping the configured API origin.
  if (url.origin !== base.origin) {
    return new Response(JSON.stringify({ error: 'Invalid proxy target origin' }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    });
  }

  // Forward query params
  req.nextUrl.searchParams.forEach((value, key) => {
    url.searchParams.set(key, value);
  });

  const headers: Record<string, string> = {};
  req.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    // Skip hop-by-hop, framing, host, and next-specific headers.
    // Do NOT inject server-side VERITAS_API_KEY here — preserve the caller's auth boundary.
    if (!SKIP_FORWARD_HEADERS.has(lower) && !lower.startsWith('x-next-')) {
      headers[key] = value;
    }
  });

  const body = req.method !== 'GET' && req.method !== 'HEAD' ? await req.text() : undefined;

  try {
    const response = await fetch(url.toString(), {
      method: req.method,
      headers,
      body,
      // No timeout — let the browser handle it (default ~5 min)
    });

    if (NULL_BODY_STATUSES.has(response.status)) {
      return new Response(null, {
        status: response.status,
        statusText: response.statusText,
      });
    }

    const responseBody = await response.text();

    return new Response(responseBody, {
      status: response.status,
      statusText: response.statusText,
      headers: {
        'content-type': response.headers.get('content-type') || 'application/json',
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Proxy error';
    return new Response(JSON.stringify({ error: message }), {
      status: 502,
      headers: { 'content-type': 'application/json' },
    });
  }
}
