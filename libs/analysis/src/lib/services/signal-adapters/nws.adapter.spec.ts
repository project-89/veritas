import { NwsAdapter } from './nws.adapter';

describe('NwsAdapter', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('requests active Severe/Extreme alerts without the rejected limit query param', async () => {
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
    const requestedUrl = new URL(fetchMock.mock.calls[0][0] as string);
    expect(requestedUrl.searchParams.has('limit')).toBe(false);
    expect(requestedUrl.searchParams.get('status')).toBe('actual');
    expect(requestedUrl.searchParams.get('message_type')).toBe('alert');
    expect(requestedUrl.searchParams.get('severity')).toBe('Extreme,Severe');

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

  it('caps mapped alerts at 150 entries', async () => {
    const features = Array.from({ length: 200 }, (_, i) => ({
      id: `urn:oid:${i}`,
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [-95, 35],
            [-94, 35],
            [-94, 36],
            [-95, 36],
          ],
        ],
      },
      properties: {
        id: `alert-${i}`,
        event: 'Severe Alert',
        severity: 'Severe',
        areaDesc: `County ${i}`,
      },
    }));

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ features }),
    }) as unknown as typeof fetch;

    const signals = await new NwsAdapter().fetchSignals();
    expect(signals).toHaveLength(150);
  });

  it('returns [] on HTTP error or network failure', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 400,
    }) as unknown as typeof fetch;

    const adapter = new NwsAdapter();
    await expect(adapter.fetchSignals()).resolves.toEqual([]);

    global.fetch = jest.fn().mockRejectedValue(new Error('network down')) as unknown as typeof fetch;
    await expect(adapter.fetchSignals()).resolves.toEqual([]);
  });
});
