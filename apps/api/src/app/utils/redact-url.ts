const SENSITIVE_QUERY_PARAM = /^(api[-_]?key|token|access[-_]?token|secret|key)$/i;

/**
 * Redacts sensitive query parameters (e.g., `?apiKey=...` on SSE streams) so
 * credentials are never written to HTTP logs or echoed back in error payloads.
 */
export function redactSensitiveQueryParams(rawUrl: string): string {
  if (!rawUrl || !rawUrl.includes('?')) {
    return rawUrl;
  }

  try {
    const parsed = new URL(rawUrl, 'http://localhost');
    let changed = false;
    for (const key of Array.from(new Set(parsed.searchParams.keys()))) {
      if (SENSITIVE_QUERY_PARAM.test(key)) {
        const count = parsed.searchParams.getAll(key).length;
        parsed.searchParams.delete(key);
        for (let i = 0; i < count; i += 1) {
          parsed.searchParams.append(key, '[REDACTED]');
        }
        changed = true;
      }
    }
    if (!changed) {
      return rawUrl;
    }
    const query = parsed.search.replace(/%5BREDACTED%5D/gi, '[REDACTED]');
    return `${parsed.pathname}${query}${parsed.hash}`;
  } catch {
    return rawUrl.replace(
      /([?&])(api[-_]?key|token|access[-_]?token|secret|key)=([^&#]*)/gi,
      '$1$2=[REDACTED]',
    );
  }
}
