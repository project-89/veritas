import { NwsAdapter } from './nws.adapter';

describe('NwsAdapter', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('requests active Severe/Extreme alerts without limit and computes exact closed-ring centroids while isolating malformed features', async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        features: [
          {
            id: 'urn:oid:1',
            geometry: {
              type: 'Polygon',
              coordinates: [
                [
                  [-90, 30],
                  [-88, 30],
                  [-88, 32],
                  [-90, 32],
                  [-90, 30], // RFC 7946 closing vertex must not skew centroid
                ],
              ],
            },
            properties: {
              id: 'alert-1',
              event: 'Tornado Warning',
              headline: 'Tornado Warning issued',
              severity: 'Extreme',
              areaDesc: 'Sample County; Other County',
              effective: '2026-12-27T12:00:00Z',
            },
          },
          {
            id: 'urn:oid:bad',
            geometry: {
              type: 'Polygon',
              coordinates: [[['not-a-number', 30], null]],
            },
            properties: {
              id: 'alert-bad',
              event: 'Malformed Alert',
              severity: 'Extreme',
              areaDesc: 'Bad County',
            },
          },
          {
            id: 'urn:oid:2',
            geometry: {
              type: 'MultiPolygon',
              coordinates: [
                [
                  [
                    [-100, 40],
                    [-98, 40],
                    [-98, 42],
                    [-100, 42],
                    [-100, 40],
                  ],
                ],
              ],
            },
            properties: {
              id: 'alert-2',
              event: 'Severe Thunderstorm Warning',
              severity: 'Severe',
              areaDesc: 'Plains County',
              sent: '2026-12-27T11:30:00Z',
            },
          },
          {
            id: 'urn:oid:3',
            geometry: null,
            properties: {
              id: 'alert-3',
              event: 'Zone Only Warning',
              severity: 'Severe',
              areaDesc: 'No Geometry Zone',
            },
          },
        ],
      }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const adapter = new NwsAdapter();
    const signals = await adapter.fetchSignals();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [rawUrl, fetchInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    const requestedUrl = new URL(rawUrl);
    expect(requestedUrl.searchParams.has('limit')).toBe(false);
    expect(requestedUrl.searchParams.get('status')).toBe('actual');
    expect(requestedUrl.searchParams.get('message_type')).toBe('alert');
    expect(requestedUrl.searchParams.get('severity')).toBe('Extreme,Severe');
    expect((fetchInit.headers as Record<string, string>)['Accept']).toBe('application/geo+json');
    expect((fetchInit.headers as Record<string, string>)['User-Agent']).toMatch(/veritas-osint/);

    expect(signals).toHaveLength(2);
    expect(signals[0]).toMatchObject({
      source: 'NOAA/NWS',
      title: 'Tornado Warning — Sample County',
      magnitude: 0.95,
      timestamp: '2026-12-27T12:00:00Z',
      metadata: {
        coordinates: { latitude: 31, longitude: -89 },
        nwsSeverity: 'Extreme',
      },
    });
    expect(signals[1]).toMatchObject({
      source: 'NOAA/NWS',
      title: 'Severe Thunderstorm Warning — Plains County',
      magnitude: 0.8,
      timestamp: '2026-12-27T11:30:00Z',
      metadata: {
        coordinates: { latitude: 41, longitude: -99 },
        nwsSeverity: 'Severe',
      },
    });
  });

  it('prioritizes Extreme alerts ahead of Severe alerts when capping at 150 entries', async () => {
    const severeFeatures = Array.from({ length: 160 }, (_, i) => ({
      id: `urn:oid:sev-${i}`,
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [-95, 35],
            [-94, 35],
            [-94, 36],
            [-95, 36],
            [-95, 35],
          ],
        ],
      },
      properties: {
        id: `sev-${i}`,
        event: 'Severe Alert',
        severity: 'Severe',
        areaDesc: `Severe County ${i}`,
        effective: '2026-12-27T12:00:00Z',
      },
    }));
    const extremeFeature = {
      id: 'urn:oid:ext-1',
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [-95, 35],
            [-94, 35],
            [-94, 36],
            [-95, 36],
            [-95, 35],
          ],
        ],
      },
      properties: {
        id: 'ext-1',
        event: 'Extreme Alert',
        severity: 'Extreme',
        areaDesc: 'Critical County',
        effective: '2026-12-27T10:00:00Z',
      },
    };

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ features: [...severeFeatures, extremeFeature] }),
    }) as unknown as typeof fetch;

    const signals = await new NwsAdapter().fetchSignals();
    expect(signals).toHaveLength(150);
    expect(signals[0]?.title).toBe('Extreme Alert — Critical County');
    expect(signals[0]?.magnitude).toBe(0.95);
  });

  it('does not retry on HTTP 400 and retries once on HTTP 503 or network failure', async () => {
    const fetch400 = jest.fn().mockResolvedValue({ ok: false, status: 400 });
    global.fetch = fetch400 as unknown as typeof fetch;
    await expect(new NwsAdapter().fetchSignals()).resolves.toEqual([]);
    expect(fetch400).toHaveBeenCalledTimes(1);

    const fetch503 = jest
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ features: [] }) });
    global.fetch = fetch503 as unknown as typeof fetch;
    await expect(new NwsAdapter().fetchSignals()).resolves.toEqual([]);
    expect(fetch503).toHaveBeenCalledTimes(2);

    const fetchErr = jest.fn().mockRejectedValue(new Error('network down'));
    global.fetch = fetchErr as unknown as typeof fetch;
    await expect(new NwsAdapter().fetchSignals()).resolves.toEqual([]);
    expect(fetchErr).toHaveBeenCalledTimes(2);
  });

  it('does not retry when HTTP 200 returns malformed JSON', async () => {
    const fetchMalformed = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => {
        throw new SyntaxError('Unexpected token < in JSON');
      },
    });
    global.fetch = fetchMalformed as unknown as typeof fetch;
    await expect(new NwsAdapter().fetchSignals()).resolves.toEqual([]);
    expect(fetchMalformed).toHaveBeenCalledTimes(1);
  });
});
