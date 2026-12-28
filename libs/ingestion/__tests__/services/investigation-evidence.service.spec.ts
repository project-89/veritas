import { InvestigationEvidenceService } from '../../src/lib/services/investigation-evidence.service';

describe('InvestigationEvidenceService', () => {
  const mockJinaReader = {
    readUrl: jest.fn(),
  };

  const mockYoutubeConnector = {
    getVideoTranscript: jest.fn(),
  };

  const buildService = () =>
    new InvestigationEvidenceService(mockJinaReader as any, mockYoutubeConnector as any);

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('extracts and processes YouTube evidence seeds', async () => {
    mockYoutubeConnector.getVideoTranscript.mockResolvedValue(
      'Rexas Finance sends users to 0x1234567890abcdef1234567890abcdef12345678 and rexas.example',
    );

    const service = buildService();
    const result = await service.prepareSeed({
      id: 'seed-1',
      kind: 'youtube',
      value: 'https://www.youtube.com/watch?v=abc123xyz99',
      label: '',
      status: 'pending',
      notes: null,
      metadata: {},
      extractedEntities: [],
      createdAt: new Date('2026-04-06T00:00:00Z'),
      updatedAt: new Date('2026-04-06T00:00:00Z'),
    });

    expect(result.kind).toBe('youtube');
    expect(result.status).toBe('processed');
    expect(result.metadata['videoId']).toBe('abc123xyz99');
    expect(result.metadata['transcriptAvailable']).toBe(true);
    expect(result.extractedEntities).toEqual(
      expect.arrayContaining([
        { type: 'youtube_video', value: 'abc123xyz99' },
        { type: 'address', value: '0x1234567890abcdef1234567890abcdef12345678' },
        { type: 'domain', value: 'rexas.example' },
      ]),
    );
  });

  it('reads article URLs and extracts infrastructure entities', async () => {
    mockJinaReader.readUrl.mockResolvedValue({
      url: 'https://example.com/investigations/rexas',
      title: 'Rexas explainer',
      description: 'Analyst breakdown',
      content: 'See t.me/rexasintel and @NetCrypto for updates from example.com',
    });

    const service = buildService();
    const result = await service.prepareSeed({
      id: 'seed-2',
      kind: 'url',
      value: 'https://example.com/investigations/rexas',
      label: '',
      status: 'pending',
      notes: null,
      metadata: {},
      extractedEntities: [],
      createdAt: new Date('2026-04-06T00:00:00Z'),
      updatedAt: new Date('2026-04-06T00:00:00Z'),
    });

    expect(result.kind).toBe('article');
    expect(result.status).toBe('processed');
    expect(result.label).toBe('Rexas explainer');
    expect(result.metadata['host']).toBe('example.com');
    expect(result.extractedEntities).toEqual(
      expect.arrayContaining([
        { type: 'domain', value: 'example.com' },
        { type: 'telegram', value: 'rexasintel' },
        { type: 'handle', value: '@NetCrypto' },
      ]),
    );
  });

  it('marks the seed as error when external fetch fails but keeps raw extraction', async () => {
    mockJinaReader.readUrl.mockRejectedValue(new Error('timeout'));

    const service = buildService();
    const result = await service.prepareSeed({
      id: 'seed-3',
      kind: 'url',
      value: 'https://project89.example/report',
      label: '',
      status: 'pending',
      notes: 'mirror at project89.example and @project89intel',
      metadata: {},
      extractedEntities: [],
      createdAt: new Date('2026-04-06T00:00:00Z'),
      updatedAt: new Date('2026-04-06T00:00:00Z'),
    });

    expect(result.status).toBe('error');
    expect(result.metadata['error']).toBe('timeout');
    expect(result.extractedEntities).toEqual(
      expect.arrayContaining([
        { type: 'domain', value: 'project89.example' },
        { type: 'handle', value: '@project89intel' },
      ]),
    );
  });

  it('builds a grouped dossier view from processed seeds', async () => {
    const service = buildService();
    const dossier = service.buildDossier([
      {
        id: 'seed-1',
        kind: 'youtube',
        value: 'https://www.youtube.com/watch?v=abc',
        label: 'Video 1',
        status: 'processed',
        notes: null,
        metadata: {},
        extractedEntities: [
          { type: 'domain', value: 'rexas.example' },
          { type: 'handle', value: '@NetCrypto' },
        ],
        createdAt: new Date('2026-04-06T00:00:00Z'),
        updatedAt: new Date('2026-04-06T00:00:00Z'),
      },
      {
        id: 'seed-2',
        kind: 'article',
        value: 'https://example.com/rexas',
        label: 'Article 1',
        status: 'processed',
        notes: null,
        metadata: {},
        extractedEntities: [
          { type: 'domain', value: 'rexas.example' },
          { type: 'handle', value: '@netcrypto' },
          { type: 'wallet', value: '0x1234567890abcdef1234567890abcdef12345678' },
        ],
        createdAt: new Date('2026-04-06T00:00:00Z'),
        updatedAt: new Date('2026-04-06T00:00:00Z'),
      },
    ]);

    expect(dossier.totalSeeds).toBe(2);
    expect(dossier.processedSeeds).toBe(2);
    expect(dossier.entityCounts['domain']).toBe(1);
    expect(dossier.entityCounts['handle']).toBe(1);
    const domains = dossier.groupedEntities['domain'] ?? [];
    const handles = dossier.groupedEntities['handle'] ?? [];
    expect(domains[0]).toMatchObject({
      value: 'rexas.example',
      sourceCount: 2,
      occurrenceCount: 2,
    });
    expect(handles[0]).toMatchObject({
      value: '@netcrypto',
      sourceCount: 2,
      occurrenceCount: 2,
    });
  });

  it('processes all 10 multi-INT seed kinds without URL fetching while preserving provenance', async () => {
    const provenance = {
      sourceTier: 'tier-1' as const,
      observationType: 'sensor' as const,
      observedAt: '2026-12-27T12:00:00.000Z',
      ingestedAt: '2026-12-27T12:00:05.000Z',
      rawRef: 'ref://sensor-01',
      degradedMode: false,
      privacyScope: 'local-only' as const,
    };
    const service = buildService();
    const cases: Array<{
      kind:
        | 'asn'
        | 'ip'
        | 'vessel-mmsi'
        | 'aircraft-icao'
        | 'satellite-norad'
        | 'geo-bbox'
        | 'rf-capture'
        | 'telemetry-packet'
        | 'imagery-scene'
        | 'filing';
      value: string;
      expectedEntity: { type: string; value: string };
      expectedLabel: string;
    }> = [
      { kind: 'asn', value: 'as13335', expectedEntity: { type: 'asn', value: 'AS13335' }, expectedLabel: 'AS13335' },
      { kind: 'ip', value: '198.51.100.42', expectedEntity: { type: 'ip', value: '198.51.100.42' }, expectedLabel: '198.51.100.42' },
      { kind: 'vessel-mmsi', value: '367123456', expectedEntity: { type: 'vessel_mmsi', value: '367123456' }, expectedLabel: 'MMSI 367123456' },
      { kind: 'aircraft-icao', value: 'a1b2c3', expectedEntity: { type: 'aircraft_icao', value: 'A1B2C3' }, expectedLabel: 'ICAO A1B2C3' },
      { kind: 'satellite-norad', value: '25544', expectedEntity: { type: 'satellite_norad', value: '25544' }, expectedLabel: 'NORAD 25544' },
      { kind: 'geo-bbox', value: '-122.6,37.6,-122.2,37.9', expectedEntity: { type: 'geo_bbox', value: '-122.6,37.6,-122.2,37.9' }, expectedLabel: 'BBOX -122.6,37.6,-122.2,37.9' },
      { kind: 'rf-capture', value: 'capture://144.39MHz/1', expectedEntity: { type: 'rf_capture', value: 'capture://144.39MHz/1' }, expectedLabel: 'RF · capture://144.39MHz/1' },
      { kind: 'telemetry-packet', value: 'pkt://mesh/01', expectedEntity: { type: 'telemetry_packet', value: 'pkt://mesh/01' }, expectedLabel: 'Telemetry · pkt://mesh/01' },
      { kind: 'imagery-scene', value: 'https://www.youtube.com/watch?v=keep-kind', expectedEntity: { type: 'imagery_scene', value: 'https://www.youtube.com/watch?v=keep-kind' }, expectedLabel: 'Imagery · https://www.youtube.com/watch?v=keep-kind' },
      { kind: 'filing', value: 'https://sec.gov/Archives/edgar/data/123', expectedEntity: { type: 'filing', value: 'https://sec.gov/Archives/edgar/data/123' }, expectedLabel: 'Filing · https://sec.gov/Archives/edgar/data/123' },
    ];

    for (const tc of cases) {
      const result = await service.prepareSeed({
        id: `seed-${tc.kind}`,
        kind: tc.kind,
        value: tc.value,
        label: '',
        status: 'pending',
        notes: null,
        metadata: {},
        extractedEntities: [],
        provenance,
        createdAt: new Date('2026-12-27T12:00:00Z'),
        updatedAt: new Date('2026-12-27T12:00:00Z'),
      });
      expect(result.kind).toBe(tc.kind);
      expect(result.status).toBe('processed');
      expect(result.label).toBe(tc.expectedLabel);
      expect(result.provenance).toEqual(provenance);
      expect(result.extractedEntities).toContainEqual(tc.expectedEntity);
    }

    expect(mockJinaReader.readUrl).not.toHaveBeenCalled();
    expect(mockYoutubeConnector.getVideoTranscript).not.toHaveBeenCalled();
  });
});
