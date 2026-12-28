import mongoose from 'mongoose';
import {
  CORE_EVENT_CATEGORIES,
  EVIDENCE_SEED_KINDS,
  type TelemetryProvenance,
} from '@veritas/shared/types';
import { BaseRateRepository } from '../../src/lib/repositories/base-rate.repository';
import { GlobalEventRepository } from '../../src/lib/repositories/global-event.repository';
import { GlobalEventModel } from '../../src/lib/schemas/global-event.schema';
import { InvestigationModel } from '../../src/lib/schemas/investigation.schema';

const VALID_PROVENANCE: TelemetryProvenance = {
  sourceTier: 'tier-1',
  observationType: 'sensor',
  observedAt: '2026-12-27T12:00:00.000Z',
  ingestedAt: '2026-12-27T12:00:05.000Z',
  rawRef: 's3://captures/pkt-001.bin',
  degradedMode: false,
  privacyScope: 'shareable',
};

function getTestModel(name: string, schema: mongoose.Schema): mongoose.Model<Record<string, unknown>> {
  return (
    (mongoose.models[name] as mongoose.Model<Record<string, unknown>> | undefined) ??
    mongoose.model<Record<string, unknown>>(name, schema)
  );
}

describe('Multi-INT Mongoose schemas & backward compatibility', () => {
  const EventModel = getTestModel('Vf04GlobalEventTest', GlobalEventModel);
  const InvModel = getTestModel('Vf04InvestigationTest', InvestigationModel);

  const baseEvent = (overrides: Record<string, unknown> = {}) => ({
    eventId: 'plugin:test:1',
    source: 'TestPlugin',
    category: 'network',
    severity: 'medium',
    title: 'BGP route leak observed',
    description: 'AS13335 prefix anomaly',
    timestamp: new Date('2026-12-27T12:00:00.000Z'),
    location: { lat: 37.77, lng: -122.42, label: 'San Francisco' },
    magnitude: 0.5,
    metadata: {},
    expiresAt: new Date('2027-01-03T12:00:00.000Z'),
    ...overrides,
  });

  const baseInvestigation = (seeds: Array<Record<string, unknown>>) => ({
    query: 'test-query',
    name: 'Test Investigation',
    status: 'active',
    evidenceSeeds: seeds,
  });

  describe('GlobalEventModel', () => {
    it('validates all 10 CORE_EVENT_CATEGORIES and rejects unknown categories', () => {
      expect(CORE_EVENT_CATEGORIES).toHaveLength(10);
      for (const category of CORE_EVENT_CATEGORIES) {
        const doc = new EventModel(baseEvent({ category }));
        expect(doc.validateSync()).toBeUndefined();
      }
      const invalid = new EventModel(baseEvent({ category: 'unknown-int' }));
      expect(invalid.validateSync()?.errors?.['category']).toBeDefined();
    });

    it('hydrates and validates legacy GlobalEvent documents missing provenance', () => {
      const hydrated = EventModel.hydrate({
        _id: new mongoose.Types.ObjectId(),
        ...baseEvent({ category: 'political' }),
      });
      expect(hydrated.validateSync()).toBeUndefined();
      expect((hydrated.toObject() as Record<string, unknown>)['provenance']).toBeUndefined();
    });

    it('validates a complete provenance envelope and rejects invalid variants', () => {
      const validDoc = new EventModel(baseEvent({ provenance: VALID_PROVENANCE }));
      expect(validDoc.validateSync()).toBeUndefined();

      const validMinimal = new EventModel(
        baseEvent({
          provenance: {
            sourceTier: 'tier-2',
            observationType: 'registry',
            observedAt: '2026-12-27T12:00:00+02:00',
            ingestedAt: new Date('2026-12-27T10:00:05.000Z'),
            degradedMode: true,
          },
        }),
      );
      expect(validMinimal.validateSync()).toBeUndefined();
      expect((validMinimal.get('provenance') as TelemetryProvenance).observedAt).toBe(
        '2026-12-27T10:00:00.000Z',
      );

      const invalidCases: Array<[string, unknown]> = [
        ['explicit null provenance', null],
        ['missing sourceTier', { ...VALID_PROVENANCE, sourceTier: undefined }],
        ['invalid sourceTier', { ...VALID_PROVENANCE, sourceTier: 'tier-9' }],
        ['invalid observationType', { ...VALID_PROVENANCE, observationType: 'rumor' }],
        ['missing observedAt', { ...VALID_PROVENANCE, observedAt: undefined }],
        ['calendar rollover date', { ...VALID_PROVENANCE, observedAt: '2026-02-31T00:00:00Z' }],
        ['non-ISO date string', { ...VALID_PROVENANCE, ingestedAt: 'not-a-date' }],
        ['date-only string', { ...VALID_PROVENANCE, ingestedAt: '2026-12-27' }],
        ['string degradedMode', { ...VALID_PROVENANCE, degradedMode: 'true' }],
        ['numeric degradedMode', { ...VALID_PROVENANCE, degradedMode: 1 }],
        ['missing degradedMode', { ...VALID_PROVENANCE, degradedMode: undefined }],
        ['empty rawRef', { ...VALID_PROVENANCE, rawRef: '' }],
        ['whitespace rawRef', { ...VALID_PROVENANCE, rawRef: '   ' }],
        ['non-string rawRef', { ...VALID_PROVENANCE, rawRef: 123 }],
        ['null rawRef', { ...VALID_PROVENANCE, rawRef: null }],
        ['invalid privacyScope', { ...VALID_PROVENANCE, privacyScope: 'public' }],
        ['null privacyScope', { ...VALID_PROVENANCE, privacyScope: null }],
        ['numeric privacyScope', { ...VALID_PROVENANCE, privacyScope: 42 }],
      ];

      for (const [label, provenance] of invalidCases) {
        const doc = new EventModel(baseEvent({ provenance }));
        const err = doc.validateSync();
        expect({ label, hasError: Boolean(err) }).toEqual({ label, hasError: true });
      }
    });
  });

  describe('GlobalEventRepository round-trip', () => {
    const makeRepo = () => {
      const store = new Map<string, Record<string, unknown>>();
      const mockRepo = {
        findOne: jest.fn(async (query: Record<string, unknown>) => {
          return store.get(String(query['eventId'])) ?? null;
        }),
        create: jest.fn(async (doc: Record<string, unknown>) => {
          store.set(String(doc['eventId']), { _id: `id-${store.size + 1}`, ...doc });
          return doc;
        }),
        updateById: jest.fn(async (_id: string, doc: Record<string, unknown>) => {
          store.set(String(doc['eventId']), { _id, ...doc });
          return doc;
        }),
      };
      const mockDb = {
        registerModel: jest.fn(),
        getRepository: jest.fn((name: string) =>
          name === 'GlobalEvent' ? mockRepo : { create: jest.fn(), createMany: jest.fn() },
        ),
      };
      const repo = new GlobalEventRepository(mockDb as never);
      return { repo, store, mockRepo };
    };

    it('round-trips events with and without provenance, including raw Date timestamps', async () => {
      const { repo, store } = makeRepo();

      await repo.upsertEvent({
        id: 'legacy-1',
        source: 'USGS',
        category: 'environmental',
        severity: 'low',
        title: 'Quake',
        description: 'desc',
        timestamp: '2026-12-27T10:00:00.000Z',
        location: { lat: 35, lng: 139, label: 'Tokyo' },
        magnitude: 0.4,
        metadata: {},
        expiresAt: '2027-01-03T10:00:00.000Z',
      });
      const legacy = await repo.getEventById('legacy-1');
      expect(legacy?.provenance).toBeUndefined();
      expect('provenance' in (legacy ?? {})).toBe(false);

      await repo.upsertEvent({
        id: 'prov-1',
        source: 'NetOps',
        category: 'network',
        severity: 'high',
        title: 'Outage',
        description: 'desc',
        timestamp: '2026-12-27T12:00:00.000Z',
        location: { lat: 51.5, lng: -0.1, label: 'London' },
        magnitude: 0.8,
        metadata: {},
        expiresAt: '2027-01-03T12:00:00.000Z',
        provenance: VALID_PROVENANCE,
      });
      const withProv = await repo.getEventById('prov-1');
      expect(withProv?.provenance).toEqual(VALID_PROVENANCE);

      // Simulate a raw document storing Date objects and null optional fields.
      store.set('raw-date-1', {
        _id: 'id-raw',
        eventId: 'raw-date-1',
        source: 'Orbital',
        category: 'orbital',
        severity: 'medium',
        title: 'Conjunction',
        description: 'desc',
        timestamp: new Date('2026-12-27T12:00:00.000Z'),
        location: { lat: 0, lng: 0, label: 'LEO' },
        magnitude: 0.5,
        metadata: {},
        expiresAt: new Date('2027-01-03T12:00:00.000Z'),
        provenance: {
          sourceTier: 'tier-1',
          observationType: 'sensor',
          observedAt: new Date('2026-12-27T11:55:00.000Z'),
          ingestedAt: new Date('2026-12-27T11:56:00.000Z'),
          rawRef: null,
          degradedMode: false,
          privacyScope: null,
        },
      });
      const fromRaw = await repo.getEventById('raw-date-1');
      expect(fromRaw?.provenance).toEqual({
        sourceTier: 'tier-1',
        observationType: 'sensor',
        observedAt: '2026-12-27T11:55:00.000Z',
        ingestedAt: '2026-12-27T11:56:00.000Z',
        degradedMode: false,
      });
    });
  });

  describe('InvestigationModel', () => {
    it('validates all 19 EVIDENCE_SEED_KINDS and rejects unknown kinds', () => {
      expect(EVIDENCE_SEED_KINDS).toHaveLength(19);
      const seeds = EVIDENCE_SEED_KINDS.map((kind, idx) => ({
        id: `seed-${idx}`,
        kind,
        value: `value-${idx}`,
      }));
      const doc = new InvModel(baseInvestigation(seeds));
      expect(doc.validateSync()).toBeUndefined();

      const badDoc = new InvModel(
        baseInvestigation([{ id: 'bad', kind: 'invalid-kind', value: 'x' }]),
      );
      expect(badDoc.validateSync()?.errors?.['evidenceSeeds.0.kind']).toBeDefined();
    });

    it('hydrates legacy investigations missing seed provenance and rejects invalid seed provenance', () => {
      const legacy = InvModel.hydrate({
        _id: new mongoose.Types.ObjectId(),
        ...baseInvestigation([{ id: 's-1', kind: 'url', value: 'https://example.com' }]),
      });
      expect(legacy.validateSync()).toBeUndefined();
      const legacySeed = (
        legacy.toObject() as unknown as { evidenceSeeds: Array<Record<string, unknown>> }
      ).evidenceSeeds[0];
      expect(legacySeed?.['provenance']).toBeUndefined();

      const validWithProv = new InvModel(
        baseInvestigation([
          { id: 's-2', kind: 'rf-capture', value: 'capture://144.39', provenance: VALID_PROVENANCE },
        ]),
      );
      expect(validWithProv.validateSync()).toBeUndefined();

      const nullProv = new InvModel(
        baseInvestigation([{ id: 's-3', kind: 'asn', value: 'AS13335', provenance: null }]),
      );
      expect(nullProv.validateSync()).toBeDefined();

      const badBool = new InvModel(
        baseInvestigation([
          {
            id: 's-4',
            kind: 'ip',
            value: '198.51.100.1',
            provenance: { ...VALID_PROVENANCE, degradedMode: 'true' },
          },
        ]),
      );
      expect(badBool.validateSync()).toBeDefined();
    });
  });

  describe('BaseRateRepository.findInWindow', () => {
    it('supports single category, categories $in, and empty categories short-circuit', async () => {
      const find = jest.fn().mockResolvedValue([
        {
          eventId: 'e-1',
          timestamp: new Date('2026-12-27T12:00:00.000Z'),
          category: 'network',
        },
      ]);
      const mockDb = {
        getRepository: jest.fn(() => ({ find })),
      };
      const repo = new BaseRateRepository(mockDb as never);
      await repo.onModuleInit();

      await repo.findInWindow(0, 1000, { category: 'political' });
      expect(find).toHaveBeenLastCalledWith(
        expect.objectContaining({ category: 'political' }),
        { limit: 5000 },
      );

      await repo.findInWindow(0, 1000, { categories: ['network', 'aviation'] });
      expect(find).toHaveBeenLastCalledWith(
        expect.objectContaining({ category: { $in: ['network', 'aviation'] } }),
        { limit: 5000 },
      );

      find.mockClear();
      const empty = await repo.findInWindow(0, 1000, { categories: [] });
      expect(empty).toEqual([]);
      expect(find).not.toHaveBeenCalled();
    });
  });
});
