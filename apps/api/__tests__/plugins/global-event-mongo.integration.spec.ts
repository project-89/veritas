import type { ModuleRef } from '@nestjs/core';
import { GlobalEventAggregationService } from '@veritas/analysis';
import { MongoDBRepository } from '@veritas/database';
import {
  EventPayloadTooLargeError,
  FoldJournalCursorModel,
  FoldJournalModel,
  FoldJournalRepository,
  GlobalEventClosureModel,
  GlobalEventFoldOutboxModel,
  GlobalEventModel,
  GlobalEventRepository,
  InvalidEventPayloadError,
  MAX_PERSISTED_EVENT_BSON_BYTES,
  MAX_PERSISTED_METADATA_NODES,
  ZoneAggregationReadError,
} from '@veritas/ingestion';
import mongoose from 'mongoose';
import { EventsController } from '../../src/app/controllers/events.controller';

const MONGO_URI = process.env['MONGODB_TEST_URI'];
const describeMongo = MONGO_URI ? describe : describe.skip;

function wrapModel(model: mongoose.Model<Record<string, unknown>>) {
  const repo = new MongoDBRepository<Record<string, unknown>>(model as never);
  return {
    find: (
      filter: Record<string, unknown> = {},
      opts: {
        projection?: Record<string, 0 | 1>;
        sort?: Record<string, 1 | -1>;
        skip?: number;
        limit?: number;
        lean?: boolean;
        maxTimeMS?: number;
      } = {},
    ) => repo.find(filter, opts),
    findOne: (
      filter: Record<string, unknown> = {},
      opts: { projection?: Record<string, 0 | 1>; lean?: boolean; maxTimeMS?: number } = {},
    ) => repo.findOne(filter, opts),
    create: (doc: Record<string, unknown>) => repo.create(doc),
    updateMany: (filter: Record<string, unknown>, update: Record<string, unknown>) =>
      repo.updateMany(filter, update),
    updateById: (id: string, update: Record<string, unknown>) => repo.updateById(id, update),
    deleteMany: (filter: Record<string, unknown>) => repo.deleteMany(filter),
    aggregate: (pipeline: Array<Record<string, unknown>>, opts: { maxTimeMS?: number } = {}) =>
      repo.aggregate<Record<string, unknown>>(pipeline, opts),
    ensureIndexes: () => repo.ensureIndexes(),
  };
}

describeMongo('GlobalEventRepository real MongoDB integration', () => {
  let conn: mongoose.Connection;
  let EventModel: mongoose.Model<Record<string, unknown>>;
  let ClosureModel: mongoose.Model<Record<string, unknown>>;
  let OutboxModel: mongoose.Model<Record<string, unknown>>;
  let repo: GlobalEventRepository;
  let repos: Record<string, ReturnType<typeof wrapModel>>;

  beforeAll(async () => {
    conn = await mongoose.createConnection(MONGO_URI!).asPromise();
    EventModel = conn.model(
      'GlobalEvent',
      GlobalEventModel as unknown as mongoose.Schema,
      'global_events',
    );
    ClosureModel = conn.model(
      'GlobalEventClosure',
      GlobalEventClosureModel as unknown as mongoose.Schema,
      'global_event_closures',
    );
    OutboxModel = conn.model(
      'GlobalEventFoldOutbox',
      GlobalEventFoldOutboxModel as unknown as mongoose.Schema,
      'global_event_fold_outbox',
    );
    repos = {
      GlobalEvent: wrapModel(EventModel),
      GlobalEventClosure: wrapModel(ClosureModel),
      GlobalEventFoldOutbox: wrapModel(OutboxModel),
    };
    repo = new GlobalEventRepository({
      registerModel: () => undefined,
      getRepository: (name: string) => repos[name],
    } as never);
    await repo.onModuleInit();
  });

  beforeEach(async () => {
    await Promise.all([
      EventModel.deleteMany({}),
      ClosureModel.deleteMany({}),
      OutboxModel.deleteMany({}),
    ]);
  });

  afterAll(async () => {
    await conn.close();
  });

  it('keeps fresh closed rev 1 durably closed when rev 2 is abandoned after live TTL expiry', async () => {
    const nowMs = Date.now();
    const eid = 'mongo-fresh-closed';
    const closedRes = await repo.upsertEvent({
      id: eid,
      source: 'Cloudflare Radar',
      category: 'network',
      severity: 'high',
      title: 'Closed Outage',
      description: 'desc',
      timestamp: new Date(nowMs - 3_600_000).toISOString(),
      location: { lat: 32, lng: 53, label: 'Tehran', countryCode: 'IR', region: 'me' },
      magnitude: 0.8,
      metadata: { ongoing: false, endDate: new Date(nowMs - 1_800_000).toISOString() },
      expiresAt: new Date(nowMs + 86_400_000).toISOString(),
    });
    expect(closedRes.accepted).toBe(true);
    const ledgerAfter1 = await ClosureModel.findOne({ eventId: eid }).lean();
    expect(ledgerAfter1?.['committedClosed']).toBe(true);
    expect(ledgerAfter1?.['closed']).toBe(true);

    await ClosureModel.updateOne(
      { eventId: eid },
      { $set: { revisionSeq: 2, hasUncommittedTip: true } },
    );
    await EventModel.deleteMany({ eventId: eid });
    const claimFn = (
      repo as unknown as { claimDurableAbandonment: (e: string, s: number) => Promise<string> }
    ).claimDurableAbandonment.bind(repo);
    expect(await claimFn(eid, 2)).toBe('claimed');
    const ledgerAfterAbandon = await ClosureModel.findOne({ eventId: eid }).lean();
    expect(ledgerAfterAbandon?.['closed']).toBe(true);

    const reopenRes = await repo.upsertEvent({
      id: eid,
      source: 'Cloudflare Radar',
      category: 'network',
      severity: 'high',
      title: 'Reopen Attempt',
      description: 'desc',
      timestamp: new Date(nowMs - 1_000).toISOString(),
      location: { lat: 32, lng: 53, label: 'Tehran', countryCode: 'IR', region: 'me' },
      magnitude: 0.8,
      metadata: { ongoing: true },
      expiresAt: new Date(nowMs + 86_400_000).toISOString(),
    });
    expect(reopenRes.accepted).toBe(false);
  });

  it('bounds pending bucket BSON size, normalizes 257-char sources, and guards no-ledger scalar types', async () => {
    const nowMs = Date.now();
    const recentDate = new Date(nowMs - 60_000);
    const expiresDate = new Date(nowMs + 86_400_000);
    const srcBase = 'Z'.repeat(256);
    const srcA = `${srcBase}A`;
    const srcB = `${srcBase}B`;

    // 257-char sources remain distinct.
    await EventModel.collection.insertMany([
      {
        eventId: 'src-257-a',
        revisionSeq: 1,
        source: srcA,
        category: 'network',
        severity: 'high',
        title: 'A',
        description: 'd',
        timestamp: recentDate,
        location: { lat: 32, lng: 53, label: 'Tehran', region: 'me' },
        magnitude: 0.7,
        metadata: {},
        expiresAt: expiresDate,
      },
      {
        eventId: 'src-257-b',
        revisionSeq: 1,
        source: srcB,
        category: 'network',
        severity: 'high',
        title: 'B',
        description: 'd',
        timestamp: recentDate,
        location: { lat: 32, lng: 53, label: 'Tehran', region: 'me' },
        magnitude: 0.7,
        metadata: {},
        expiresAt: expiresDate,
      },
    ]);
    const srcZones = await repo.aggregateZoneActivity({
      cellDeg: 6,
      sinceMs: 24 * 3_600_000,
      recentMs: 6 * 3_600_000,
    });
    expect(srcZones).toHaveLength(1);
    expect(srcZones[0]!.recentSources.sort()).toEqual([srcA, srcB]);

    // 20 pending rows with 1,000,000 B corrupt string timestamps + 2,000 pending rows with 9,000 B legacy IDs do not trigger 10334.
    await Promise.all([EventModel.deleteMany({}), ClosureModel.deleteMany({})]);
    const corruptBatch: Array<Record<string, unknown>> = [];
    const corruptClosures: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 20; i += 1) {
      const eid = `corrupt-ts-${i}`;
      const fb = {
        eventId: eid,
        revisionSeq: 1,
        source: 'Cloudflare Radar',
        category: 'network',
        severity: 'high',
        title: 'FB',
        description: 'd',
        timestamp: recentDate,
        location: { lat: 32, lng: 53, label: 'Tehran', region: 'me' },
        magnitude: 0.5,
        metadata: {},
        expiresAt: expiresDate,
      };
      corruptBatch.push({
        ...fb,
        revisionSeq: 2,
        timestamp: 't'.repeat(1_000_000),
        lastCommittedSnapshot: fb,
      });
      corruptClosures.push({
        eventId: eid,
        revisionSeq: 2,
        liveCommittedSeq: 0,
        lastAbandonedSeq: 0,
        abandonedSeqs: [],
        source: 'Cloudflare Radar',
      });
    }
    await EventModel.collection.insertMany(corruptBatch, { ordered: false });
    await ClosureModel.collection.insertMany(corruptClosures, { ordered: false });
    await expect(
      repo.aggregateZoneActivity({ cellDeg: 6, sinceMs: 24 * 3_600_000, recentMs: 6 * 3_600_000 }),
    ).resolves.toBeDefined();

    await Promise.all([EventModel.deleteMany({}), ClosureModel.deleteMany({})]);
    const hugeIdDocs: Array<Record<string, unknown>> = [];
    const hugeIdClosures: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 2_000; i += 1) {
      const eid = `legacy-${String(i).padStart(4, '0')}-${'x'.repeat(9_000)}`;
      hugeIdDocs.push({
        eventId: eid,
        revisionSeq: 2,
        source: 'Cloudflare Radar',
        category: 'network',
        severity: 'high',
        title: 'Huge ID',
        description: 'd',
        timestamp: recentDate,
        location: { lat: 32, lng: 53, label: 'Tehran', region: 'me' },
        magnitude: 0.5,
        metadata: {},
        expiresAt: expiresDate,
      });
      hugeIdClosures.push({
        eventId: eid,
        revisionSeq: 2,
        liveCommittedSeq: 0,
        lastAbandonedSeq: 0,
        abandonedSeqs: [],
        source: 'Cloudflare Radar',
      });
    }
    await EventModel.collection.insertMany(hugeIdDocs, { ordered: false });
    await ClosureModel.collection.insertMany(hugeIdClosures, { ordered: false });
    await expect(
      repo.aggregateZoneActivity({ cellDeg: 6, sinceMs: 24 * 3_600_000, recentMs: 6 * 3_600_000 }),
    ).resolves.toBeDefined();

    // No-ledger path rejects timestamp arrays and eventId arrays.
    await EventModel.deleteMany({});
    await EventModel.collection.insertMany([
      {
        eventId: 'arr-ts',
        revisionSeq: 1,
        source: 'Cloudflare Radar',
        category: 'network',
        severity: 'high',
        title: 'ArrTS',
        description: 'd',
        timestamp: [recentDate],
        location: { lat: 32, lng: 53, label: 'Tehran', region: 'me' },
        magnitude: 0.5,
        metadata: {},
        expiresAt: expiresDate,
      },
      {
        eventId: ['arr-eid'],
        revisionSeq: 1,
        source: 'Cloudflare Radar',
        category: 'network',
        severity: 'high',
        title: 'ArrEID',
        description: 'd',
        timestamp: recentDate,
        location: { lat: 32, lng: 53, label: 'Tehran', region: 'me' },
        magnitude: 0.5,
        metadata: {},
        expiresAt: expiresDate,
      },
    ]);
    const noLedgerRepo = new GlobalEventRepository({
      registerModel: () => undefined,
      getRepository: (name: string) => (name === 'GlobalEvent' ? repos['GlobalEvent'] : undefined),
    } as never);
    await noLedgerRepo.onModuleInit();
    expect(
      await noLedgerRepo.aggregateZoneActivity({
        cellDeg: 6,
        sinceMs: 24 * 3_600_000,
        recentMs: 6 * 3_600_000,
      }),
    ).toEqual([]);
  }, 60_000);

  it('recovers truncated 1,200 B legacy ID fallbacks and caps 32,000 distinct 586 B sources', async () => {
    const nowMs = Date.now();
    const recentDate = new Date(nowMs - 60_000);
    const expiresDate = new Date(nowMs + 86_400_000);
    const eidAb = `trunc-ab-${'a'.repeat(1200)}`;
    const eidInv = `trunc-inv-${'b'.repeat(1200)}`;
    const mkRev1 = (eventId: string, title: string) => ({
      eventId,
      revisionSeq: 1,
      source: 'Cloudflare Radar',
      category: 'network',
      severity: 'high',
      title,
      description: 'good',
      timestamp: recentDate,
      location: { lat: 32, lng: 53, label: 'Tehran', region: 'me' },
      magnitude: 0.8,
      metadata: {},
      expiresAt: expiresDate,
    });
    const r1Ab = mkRev1(eidAb, 'Recovered Trunc Abandoned');
    const r1Inv = mkRev1(eidInv, 'Recovered Trunc Invalid');
    await EventModel.collection.insertMany([
      { ...r1Ab, revisionSeq: 2, title: 'Bad 2', lastCommittedSnapshot: r1Ab },
      { ...r1Inv, revisionSeq: 0, title: 'Bad 0', lastCommittedSnapshot: r1Inv },
    ]);
    await ClosureModel.collection.insertMany([
      {
        eventId: eidAb,
        revisionSeq: 2,
        liveCommittedSeq: 1,
        lastAbandonedSeq: 2,
        abandonedSeqs: [2],
        source: 'Cloudflare Radar',
      },
      {
        eventId: eidInv,
        revisionSeq: 1,
        liveCommittedSeq: 1,
        lastAbandonedSeq: 0,
        abandonedSeqs: [],
        source: 'Cloudflare Radar',
      },
    ]);
    const rec = await repo.getRecentEvents({ limit: 10 });
    expect(rec.map((e) => e.title).sort()).toEqual([
      'Recovered Trunc Abandoned',
      'Recovered Trunc Invalid',
    ]);

    await Promise.all([EventModel.deleteMany({}), ClosureModel.deleteMany({})]);
    for (let start = 0; start < 32_000; start += 2_000) {
      const batch: Array<Record<string, unknown>> = [];
      for (let i = start; i < start + 2_000; i += 1) {
        const src = `${String(i).padStart(6, '0')}-${'中'.repeat(193)}`;
        batch.push({
          eventId: `stress-${i}`,
          revisionSeq: 1,
          source: src,
          category: 'network',
          severity: 'high',
          title: `S ${i}`,
          description: 'd',
          timestamp: recentDate,
          location: { lat: 32, lng: 53, label: 'Tehran', region: 'me' },
          magnitude: 0.7,
          metadata: {},
          expiresAt: expiresDate,
        });
      }
      await EventModel.collection.insertMany(batch, { ordered: false });
    }
    const zones = await repo.aggregateZoneActivity({
      cellDeg: 6,
      sinceMs: 24 * 3_600_000,
      recentMs: 6 * 3_600_000,
    });
    expect(zones).toHaveLength(1);
    expect(zones[0]!.recent).toBe(32_000);
    expect(zones[0]!.recentSources).toHaveLength(16);

    // Same 32,000 distinct 586 B UTF-8 sources with committedSeq=1 (pre-lookup $group fast path).
    await EventModel.updateMany({}, { $set: { committedSeq: 1 } });
    const fastZones = await repo.aggregateZoneActivity({
      cellDeg: 6,
      sinceMs: 24 * 3_600_000,
      recentMs: 6 * 3_600_000,
    });
    expect(fastZones).toHaveLength(1);
    expect(fastZones[0]!.recent).toBe(32_000);
    expect(fastZones[0]!.recentSources).toHaveLength(16);
  }, 60_000);

  it('stamps committedSeq post-commit, bypasses $lookup for committed events, and skips out-of-window docs', async () => {
    const nowMs = Date.now();
    const eid = 'mongo-committed-seq-life';
    const r1 = await repo.upsertEvent({
      id: eid,
      source: 'Cloudflare Radar',
      category: 'network',
      severity: 'high',
      title: 'Rev 1',
      description: 'd1',
      timestamp: new Date(nowMs - 60_000).toISOString(),
      location: { lat: 32, lng: 53, label: 'Tehran', region: 'me' },
      magnitude: 0.7,
      metadata: { ongoing: true, endDate: null },
      expiresAt: new Date(nowMs + 86_400_000).toISOString(),
    });
    expect(r1.accepted).toBe(true);
    const live1 = await EventModel.findOne({ eventId: eid }).lean();
    expect(live1?.['revisionSeq']).toBe(1);
    expect(live1?.['committedSeq']).toBe(1);

    // Simulate uncommitted rev 2 with rev 1 fallback: aggregateZoneActivity must count rev 1 (RIPE/Tehran) not uncommitted rev 2.
    await EventModel.updateOne(
      { eventId: eid },
      {
        $set: {
          revisionSeq: 2,
          committedSeq: 0,
          source: 'UncommittedRev2',
          location: { lat: 10, lng: 10, label: 'Other', region: 'af' },
          lastCommittedSnapshot: {
            eventId: eid,
            revisionSeq: 1,
            source: 'Cloudflare Radar',
            category: 'network',
            severity: 'high',
            title: 'Rev 1',
            description: 'd1',
            timestamp: new Date(nowMs - 60_000),
            location: { lat: 32, lng: 53, label: 'Tehran', region: 'me' },
            magnitude: 0.7,
            metadata: {},
            expiresAt: new Date(nowMs + 86_400_000),
          },
        },
      },
    );
    await ClosureModel.updateOne(
      { eventId: eid },
      { $set: { revisionSeq: 2, liveCommittedSeq: 1, hasUncommittedTip: true } },
    );
    const midZones = await repo.aggregateZoneActivity({
      cellDeg: 6,
      sinceMs: 24 * 3_600_000,
      recentMs: 6 * 3_600_000,
    });
    expect(midZones).toHaveLength(1);
    expect(midZones[0]!.recentSources).toEqual(['Cloudflare Radar']);

    // Commit substantive update via upsertEvent after uncommitted rev 2: allocates rev 3, clears lastCommittedSnapshot, and stamps committedSeq = 3.
    const r2 = await repo.upsertEvent({
      id: eid,
      source: 'Cloudflare Radar',
      category: 'network',
      severity: 'high',
      title: 'Rev 2 Committed',
      description: 'd2',
      timestamp: new Date(nowMs - 30_000).toISOString(),
      location: { lat: 32, lng: 53, label: 'Tehran', region: 'me' },
      magnitude: 0.8,
      metadata: { ongoing: true, endDate: null },
      expiresAt: new Date(nowMs + 86_400_000).toISOString(),
    });
    expect(r2.accepted).toBe(true);
    const live2 = await EventModel.findOne({ eventId: eid }).lean();
    expect(live2?.['revisionSeq']).toBe(3);
    expect(live2?.['committedSeq']).toBe(3);
    expect(live2?.['lastCommittedSnapshot']).toBeUndefined();

    // Scale + explain: 100k committed in-window + 25k old + 5 abandoned(fallback) + 100 legacy (no committedSeq).
    await Promise.all([
      EventModel.deleteMany({}),
      ClosureModel.deleteMany({}),
      OutboxModel.deleteMany({}),
    ]);
    const sources = ['IODA', 'RIPE', 'USGS', 'ACLED', 'GDELT', 'ReliefWeb'];
    const batchSize = 10_000;
    for (let off = 0; off < 100_000; off += batchSize) {
      const evs: Array<Record<string, unknown>> = [];
      const cls: Array<Record<string, unknown>> = [];
      for (let i = 0; i < batchSize; i += 1) {
        const idx = off + i;
        const id = `scale-ev-${idx}`;
        evs.push({
          eventId: id,
          source: sources[idx % sources.length],
          category: 'network',
          severity: 'high',
          title: 't',
          description: 'd',
          timestamp: new Date(nowMs - (idx % 43_200) * 1_000),
          revisionSeq: 1,
          committedSeq: 1,
          location: {
            lat: (idx % 120) - 60 + 0.5,
            lng: ((idx * 7) % 300) - 150 + 0.5,
            label: 'Z',
            region: 'r',
          },
          magnitude: 1,
          metadata: {},
          expiresAt: new Date(nowMs + 7 * 86_400_000),
        });
        cls.push({
          eventId: id,
          revisionSeq: 1,
          liveCommittedSeq: 1,
          lastAbandonedSeq: 0,
          abandonedSeqs: [],
        });
      }
      await EventModel.collection.insertMany(evs, { ordered: false });
      await ClosureModel.collection.insertMany(cls, { ordered: false });
    }
    for (let off = 0; off < 25_000; off += batchSize) {
      const size = Math.min(batchSize, 25_000 - off);
      const evs: Array<Record<string, unknown>> = [];
      for (let i = 0; i < size; i += 1) {
        evs.push({
          eventId: `scale-old-${off + i}`,
          source: 'IODA',
          category: 'network',
          severity: 'low',
          title: 't',
          description: 'd',
          timestamp: new Date(nowMs - 5 * 86_400_000),
          revisionSeq: 1,
          committedSeq: 1,
          location: { lat: 10, lng: 10, label: 'Z', region: 'r' },
          magnitude: 1,
          metadata: {},
          expiresAt: new Date(nowMs + 7 * 86_400_000),
        });
      }
      await EventModel.collection.insertMany(evs, { ordered: false });
    }
    const extraEvs: Array<Record<string, unknown>> = [];
    const extraCls: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 5; i += 1) {
      const id = `scale-ab-${i}`;
      extraEvs.push({
        eventId: id,
        source: 'IODA',
        category: 'network',
        severity: 'high',
        title: 't',
        description: 'd',
        timestamp: new Date(nowMs - 1_000),
        revisionSeq: 2,
        committedSeq: 1,
        location: { lat: 12, lng: 12, label: 'Z', region: 'r' },
        lastCommittedSnapshot: {
          eventId: id,
          revisionSeq: 1,
          source: 'RIPE',
          timestamp: new Date(nowMs - 2_000),
          location: { lat: 12, lng: 12, label: 'Z', region: 'r' },
        },
        magnitude: 1,
        metadata: {},
        expiresAt: new Date(nowMs + 7 * 86_400_000),
      });
      extraCls.push({
        eventId: id,
        revisionSeq: 2,
        liveCommittedSeq: 1,
        lastAbandonedSeq: 2,
        abandonedSeqs: [2],
      });
    }
    for (let i = 0; i < 100; i += 1) {
      const id = `scale-leg-${i}`;
      extraEvs.push({
        eventId: id,
        source: 'USGS',
        category: 'network',
        severity: 'high',
        title: 't',
        description: 'd',
        timestamp: new Date(nowMs - 1_000),
        revisionSeq: 1,
        location: { lat: 18, lng: 18, label: 'Z', region: 'r' },
        magnitude: 1,
        metadata: {},
        expiresAt: new Date(nowMs + 7 * 86_400_000),
      });
      extraCls.push({
        eventId: id,
        revisionSeq: 1,
        liveCommittedSeq: 1,
        lastAbandonedSeq: 0,
        abandonedSeqs: [],
      });
    }
    await EventModel.collection.insertMany(extraEvs, { ordered: false });
    await ClosureModel.collection.insertMany(extraCls, { ordered: false });

    const origAggregate = repos['GlobalEvent']!.aggregate;
    let capturedPipeline: Array<Record<string, unknown>> = [];
    repos['GlobalEvent']!.aggregate = async (p, opts) => {
      capturedPipeline = p;
      return origAggregate(p, opts);
    };
    const t0 = Date.now();
    const scaleZones = await repo.aggregateZoneActivity({
      cellDeg: 6,
      sinceMs: 24 * 3_600_000,
      recentMs: 6 * 3_600_000,
    });
    const elapsedMs = Date.now() - t0;
    repos['GlobalEvent']!.aggregate = origAggregate;
    const totalCount = scaleZones.reduce((acc, z) => acc + z.recent + z.prior, 0);
    expect(totalCount).toBe(100_105);
    expect(elapsedMs).toBeLessThan(5_000);

    const exp = await EventModel.collection
      .aggregate(capturedPipeline as never, { explain: true })
      .toArray();
    const stages =
      (exp[0] as { stages?: Array<Record<string, unknown>> } | undefined)?.stages ?? [];
    const cursorStats = (
      stages[0]?.['$cursor'] as { executionStats?: { totalDocsExamined?: number } } | undefined
    )?.executionStats;
    const lookupStats = stages.find((s) => '$lookup' in s) as
      | { totalDocsExamined?: number }
      | undefined;
    expect(cursorStats?.totalDocsExamined).toBeLessThanOrEqual(100_200);
    expect(lookupStats?.totalDocsExamined).toBe(105);
  }, 60_000);

  it('refuses abandoning committed rev 1, ignores null foreign ledger IDs, rejects non-finite coordinates, and heals legacy committedClosed:false', async () => {
    const nowMs = Date.now();
    const recentDate = new Date(nowMs - 60_000);
    const expiresDate = new Date(nowMs + 86_400_000);

    // 1. markFoldPublished refuses abandoning liveCommittedSeq === 1 even if outbox status contradicts ledger.
    const eid1 = 'mongo-refuse-abandon-1';
    await repo.upsertEvent({
      id: eid1,
      source: 'Cloudflare Radar',
      category: 'network',
      severity: 'high',
      title: 'Committed 1',
      description: 'd',
      timestamp: recentDate.toISOString(),
      location: { lat: 32, lng: 53, label: 'Tehran', region: 'me' },
      magnitude: 0.8,
      metadata: { ongoing: true, endDate: null },
      expiresAt: expiresDate.toISOString(),
    });
    await OutboxModel.updateOne({ outboxKey: `${eid1}#1` }, { $set: { status: 'abandoned' } });
    expect(await repo.markFoldPublished(eid1, 1, { abandoned: true })).toBe(false);
    const c1 = await ClosureModel.findOne({ eventId: eid1 }).lean();
    expect(c1?.['abandonedSeqs'] ?? []).toEqual([]);

    // 2. Poisoned closure doc with eventId: null causes 0 lookup docs/keys examined for pre-grouped committed rows.
    await Promise.all([
      EventModel.deleteMany({}),
      ClosureModel.deleteMany({}),
      OutboxModel.deleteMany({}),
    ]);
    await ClosureModel.collection.insertOne({
      eventId: null,
      revisionSeq: 1,
      liveCommittedSeq: 0,
      lastAbandonedSeq: 1,
      abandonedSeqs: [1],
    });
    await EventModel.collection.insertMany(
      Array.from({ length: 4 }, (_, i) => ({
        eventId: `sentinel-ev-${i}`,
        source: i % 2 === 0 ? 'IODA' : 'RIPE',
        category: 'network',
        severity: 'high',
        title: 't',
        description: 'd',
        timestamp: recentDate,
        revisionSeq: 1,
        committedSeq: 1,
        location: { lat: 32, lng: 53, label: 'Tehran', region: 'me' },
        magnitude: 0.8,
        metadata: {},
        expiresAt: expiresDate,
      })),
    );
    const origAgg = repos['GlobalEvent']!.aggregate;
    let capturedPipe: Array<Record<string, unknown>> = [];
    repos['GlobalEvent']!.aggregate = async (p, opts) => {
      capturedPipe = p;
      return origAgg(p, opts);
    };
    const sentZones = await repo.aggregateZoneActivity({
      cellDeg: 6,
      sinceMs: 24 * 3_600_000,
      recentMs: 6 * 3_600_000,
    });
    repos['GlobalEvent']!.aggregate = origAgg;
    expect(sentZones).toHaveLength(1);
    expect(sentZones[0]!.recent).toBe(4);
    const exp = await EventModel.collection
      .aggregate(capturedPipe as never, { explain: true })
      .toArray();
    const stages =
      (exp[0] as { stages?: Array<Record<string, unknown>> } | undefined)?.stages ?? [];
    const lookupStats = stages.find((s) => '$lookup' in s) as
      | { totalDocsExamined?: number; totalKeysExamined?: number }
      | undefined;
    expect(lookupStats?.totalDocsExamined).toBe(0);
    expect(lookupStats?.totalKeysExamined).toBe(0);

    // 3. Non-finite (NaN / Infinity) coordinates are excluded on both legacy live and abandoned-fallback paths.
    await Promise.all([EventModel.deleteMany({}), ClosureModel.deleteMany({})]);
    await EventModel.collection.insertMany([
      {
        eventId: 'nan-legacy',
        source: 'IODA',
        category: 'network',
        severity: 'high',
        title: 'NaN',
        description: 'd',
        timestamp: recentDate,
        revisionSeq: 1,
        location: { lat: Number.NaN, lng: 53, label: 'X', region: 'me' },
        magnitude: 0.8,
        metadata: {},
        expiresAt: expiresDate,
      },
      {
        eventId: 'inf-fb',
        source: 'RIPE',
        category: 'network',
        severity: 'high',
        title: 'Inf',
        description: 'd',
        timestamp: recentDate,
        revisionSeq: 2,
        committedSeq: 0,
        location: { lat: 32, lng: 53, label: 'X', region: 'me' },
        lastCommittedSnapshot: {
          eventId: 'inf-fb',
          revisionSeq: 1,
          source: 'RIPE',
          timestamp: recentDate,
          location: { lat: Number.POSITIVE_INFINITY, lng: 53, label: 'X', region: 'me' },
        },
        magnitude: 0.8,
        metadata: {},
        expiresAt: expiresDate,
      },
    ]);
    await ClosureModel.collection.insertMany([
      {
        eventId: 'nan-legacy',
        revisionSeq: 1,
        liveCommittedSeq: 1,
        lastAbandonedSeq: 0,
        abandonedSeqs: [],
      },
      {
        eventId: 'inf-fb',
        revisionSeq: 2,
        liveCommittedSeq: 1,
        lastAbandonedSeq: 2,
        abandonedSeqs: [2],
      },
    ]);
    expect(
      await repo.aggregateZoneActivity({
        cellDeg: 6,
        sinceMs: 24 * 3_600_000,
        recentMs: 6 * 3_600_000,
      }),
    ).toEqual([]);

    // 4. Legacy committedClosed:false closed rev 1 heals on abandonment after TTL expiry and rejects open rev 3.
    const eid4 = 'mongo-heal-closed';
    await repo.upsertEvent({
      id: eid4,
      source: 'Cloudflare Radar',
      category: 'network',
      severity: 'high',
      title: 'Closed Legacy',
      description: 'd',
      timestamp: new Date(nowMs - 3_600_000).toISOString(),
      location: { lat: 32, lng: 53, label: 'Tehran', region: 'me' },
      magnitude: 0.8,
      metadata: { ongoing: false, endDate: new Date(nowMs - 1_800_000).toISOString() },
      expiresAt: expiresDate.toISOString(),
    });
    await ClosureModel.updateOne(
      { eventId: eid4 },
      { $set: { committedClosed: false, revisionSeq: 2, hasUncommittedTip: true } },
    );
    await EventModel.deleteMany({ eventId: eid4 });
    const claimFn = (
      repo as unknown as { claimDurableAbandonment: (e: string, s: number) => Promise<string> }
    ).claimDurableAbandonment.bind(repo);
    expect(await claimFn(eid4, 2)).toBe('claimed');
    const c4 = await ClosureModel.findOne({ eventId: eid4 }).lean();
    expect(c4?.['closed']).toBe(true);
    expect(c4?.['committedClosed']).toBe(true);
    const reopen4 = await repo.upsertEvent({
      id: eid4,
      source: 'Cloudflare Radar',
      category: 'network',
      severity: 'high',
      title: 'Open 3',
      description: 'd',
      timestamp: recentDate.toISOString(),
      location: { lat: 32, lng: 53, label: 'Tehran', region: 'me' },
      magnitude: 0.8,
      metadata: { ongoing: true, endDate: null },
      expiresAt: expiresDate.toISOString(),
    });
    expect(reopen4.accepted).toBe(false);
  }, 60_000);

  it('rejects array-valued ledger IDs, isolates unstringifiable truncated _id, refuses abandoning committed rev 1, preserves rev 1 across abandonment overflow, and avoids caching transient read errors', async () => {
    const nowMs = Date.now();
    const recentDate = new Date(nowMs - 60_000);
    const expiresDate = new Date(nowMs + 86_400_000);

    // 1. Array-valued closure { eventId: ['aaa-arr-ledger'] } is rejected by aggregateZoneActivity (matching getEventById/getRecentEvents).
    await EventModel.collection.insertMany([
      {
        eventId: 'aaa-arr-ledger',
        revisionSeq: 1,
        source: 'Cloudflare Radar',
        category: 'network',
        severity: 'high',
        title: 'Array Ledger Event',
        description: 'd',
        timestamp: recentDate,
        location: { lat: 32, lng: 53, label: 'Tehran', region: 'me' },
        magnitude: 0.7,
        metadata: {},
        expiresAt: expiresDate,
      },
      {
        eventId: 'healthy-missing-ledger',
        revisionSeq: 1,
        source: 'IODA',
        category: 'network',
        severity: 'high',
        title: 'Healthy Missing Ledger',
        description: 'd',
        timestamp: recentDate,
        location: { lat: 32, lng: 53, label: 'Tehran', region: 'me' },
        magnitude: 0.7,
        metadata: {},
        expiresAt: expiresDate,
      },
    ]);
    await ClosureModel.collection.insertOne({
      eventId: ['aaa-arr-ledger'],
      revisionSeq: 1,
      liveCommittedSeq: 1,
    });
    expect(await repo.getEventById('aaa-arr-ledger')).toBeNull();
    expect((await repo.getRecentEvents({ limit: 10 })).map((e) => e.id)).toEqual([
      'healthy-missing-ledger',
    ]);
    const arrZones = await repo.aggregateZoneActivity({
      cellDeg: 6,
      sinceMs: 24 * 3_600_000,
      recentMs: 6 * 3_600_000,
    });
    expect(arrZones).toHaveLength(1);
    expect(arrZones[0]!.recent).toBe(1);
    expect(arrZones[0]!.recentSources).toEqual(['IODA']);

    // 2. Unstringifiable BSON _id: { toString: 7 } on truncated 1,200-char eventId is isolated cleanly.
    await Promise.all([EventModel.deleteMany({}), ClosureModel.deleteMany({})]);
    await EventModel.collection.insertMany([
      {
        _id: 'healthy-trunc-sibling' as unknown as mongoose.Types.ObjectId,
        eventId: 'healthy-trunc-sibling',
        revisionSeq: 1,
        source: 'Cloudflare Radar',
        category: 'network',
        severity: 'high',
        title: 'Healthy Sibling',
        description: 'ok',
        timestamp: recentDate,
        location: { lat: 32, lng: 53, label: 'Tehran', region: 'me' },
        magnitude: 0.7,
        metadata: {},
        expiresAt: expiresDate,
      },
      {
        _id: { toString: 7 } as unknown as mongoose.Types.ObjectId,
        eventId: `bad-${'x'.repeat(1200)}`,
        revisionSeq: 1,
        source: 'Cloudflare Radar',
        category: 'network',
        severity: 'high',
        title: 'Bad Id Trunc',
        description: 'bad',
        timestamp: recentDate,
        location: { lat: 32, lng: 53, label: 'Tehran', region: 'me' },
        magnitude: 0.7,
        metadata: {},
        expiresAt: expiresDate,
      },
    ]);
    const ctrl = new EventsController({} as never, repo as never);
    expect((await ctrl.getRecent('10')).map((e) => e.id)).toEqual(['healthy-trunc-sibling']);

    // 3. Contradictory { liveCommittedSeq: 1, abandonedSeqs: [1] } refuses abandonment and preserves outbox row.
    await Promise.all([
      EventModel.deleteMany({}),
      ClosureModel.deleteMany({}),
      OutboxModel.deleteMany({}),
    ]);
    const eid3 = 'mongo-contradict-ab';
    await repo.upsertEvent({
      id: eid3,
      source: 'Cloudflare Radar',
      category: 'network',
      severity: 'high',
      title: 'Committed 1',
      description: 'd',
      timestamp: recentDate.toISOString(),
      location: { lat: 32, lng: 53, label: 'Tehran', region: 'me' },
      magnitude: 0.8,
      metadata: { ongoing: true, endDate: null },
      expiresAt: expiresDate.toISOString(),
    });
    await ClosureModel.updateOne(
      { eventId: eid3 },
      { $set: { abandonedSeqs: [1], lastAbandonedSeq: 1, abandonedCount: 1 } },
    );
    expect(await repo.markFoldPublished(eid3, 1, { abandoned: true })).toBe(false);
    expect(await OutboxModel.countDocuments({ outboxKey: `${eid3}#1` })).toBe(1);
    expect((await ClosureModel.findOne({ eventId: eid3 }).lean())?.['foldPublishedSeq'] ?? 0).toBe(
      0,
    );

    // 4. Committed rev 1 + 70 abandoned failed writes + committed rev 72 drains BOTH [1, 72] into Fold journal.
    await Promise.all([
      EventModel.deleteMany({}),
      ClosureModel.deleteMany({}),
      OutboxModel.deleteMany({}),
    ]);
    const FoldEntryModel = conn.model(
      'FoldJournal',
      FoldJournalModel as unknown as mongoose.Schema,
      'fold_journal',
    );
    const FoldJournalModelRef = conn.model(
      'FoldJournalCursor',
      FoldJournalCursorModel as unknown as mongoose.Schema,
      'fold_journal_cursors',
    );
    const foldEntryWrapped = wrapModel(FoldEntryModel);
    const foldWrapped = wrapModel(FoldJournalModelRef);
    await Promise.all([FoldEntryModel.deleteMany({}), FoldJournalModelRef.deleteMany({})]);
    const foldDbService = {
      registerModel: () => undefined,
      getRepository: (name: string) =>
        name === 'FoldJournal'
          ? foldEntryWrapped
          : name === 'FoldJournalCursor'
            ? foldWrapped
            : repos[name],
    };
    const foldRepo = new FoldJournalRepository(foldDbService as never);
    await foldRepo.onModuleInit();
    expect(await foldRepo.initializeAsync()).toBe(true);
    const agg = new GlobalEventAggregationService(
      { get: jest.fn() } as unknown as ModuleRef,
      repo as never,
      foldRepo,
      [],
      undefined,
      [],
    );
    const eid4 = 'mongo-overflow-rev1';
    await repo.upsertEvent({
      id: eid4,
      source: 'Cloudflare Radar',
      category: 'network',
      severity: 'high',
      title: 'Rev 1 Durable',
      description: 'd1',
      timestamp: new Date(nowMs - 80_000).toISOString(),
      location: { lat: 32, lng: 53, label: 'Tehran', region: 'me' },
      magnitude: 0.7,
      metadata: { ongoing: true, endDate: null },
      expiresAt: expiresDate.toISOString(),
    });
    const origUpdateMany = repos['GlobalEvent']!.updateMany;
    for (let i = 1; i <= 70; i += 1) {
      repos['GlobalEvent']!.updateMany = async () => {
        throw new Error(`write fail ${i}`);
      };
      await expect(
        repo.upsertEvent({
          id: eid4,
          source: 'Cloudflare Radar',
          category: 'network',
          severity: 'high',
          title: `Failed ${i}`,
          description: `d-${i}`,
          timestamp: new Date(nowMs - 80_000 + i * 100).toISOString(),
          location: { lat: 32, lng: 53, label: 'Tehran', region: 'me' },
          magnitude: 0.7,
          metadata: { ongoing: true, endDate: null },
          expiresAt: expiresDate.toISOString(),
        }),
      ).rejects.toThrow(`write fail ${i}`);
    }
    repos['GlobalEvent']!.updateMany = origUpdateMany;
    const finalUp = await repo.upsertEvent({
      id: eid4,
      source: 'Cloudflare Radar',
      category: 'network',
      severity: 'high',
      title: 'Rev 72 Durable',
      description: 'd72',
      timestamp: recentDate.toISOString(),
      location: { lat: 32, lng: 53, label: 'Tehran', region: 'me' },
      magnitude: 0.8,
      metadata: { ongoing: true, endDate: null },
      expiresAt: expiresDate.toISOString(),
    });
    expect(finalUp.revisionSeq).toBe(72);
    const ledgerAfterFinal = await ClosureModel.findOne({ eventId: eid4 }).lean();
    expect(
      Number(ledgerAfterFinal?.['abandonedSeqsOverflowThroughSeq'] ?? 0),
    ).toBeGreaterThanOrEqual(1);
    for (let p = 0; p < 5; p += 1) {
      await agg.drainPendingFoldOutbox();
      if ((await OutboxModel.countDocuments({ eventId: eid4 })) === 0) break;
    }
    const journalDocs = await FoldEntryModel.find({ drainEventId: eid4 })
      .sort({ drainSeq: 1 })
      .lean();
    expect(journalDocs.map((d) => d['drainSeq'])).toEqual([1, 72]);
    expect(await foldRepo.read({ limit: 10 })).toHaveLength(2);
    expect((await ClosureModel.findOne({ eventId: eid4 }).lean())?.['foldPublishedSeq']).toBe(72);
    expect(await OutboxModel.countDocuments({ eventId: eid4 })).toBe(0);
    await agg.onModuleDestroy();

    // 5. Fault-injected MongoNetworkError on closureRepo, outboxRepo, and initial GlobalEvent.aggregate returns uncached 503 / partial 200 and recovers immediately.
    await Promise.all([
      EventModel.deleteMany({}),
      ClosureModel.deleteMany({}),
      OutboxModel.deleteMany({}),
    ]);
    for (const id of ['fault-ev-1', 'fault-ev-2']) {
      await repo.upsertEvent({
        id,
        source: id === 'fault-ev-1' ? 'RSS:BBC' : 'RSS:AlJazeera',
        category: 'network',
        severity: 'high',
        title: id === 'fault-ev-1' ? 'Summit Talks Open' : 'Trade Accord Signed',
        description: 'd',
        timestamp: recentDate.toISOString(),
        location: { lat: 32, lng: 53, label: 'Tehran', region: 'me' },
        magnitude: 0.7,
        metadata: {},
        expiresAt: expiresDate.toISOString(),
      });
    }
    const netErr = () =>
      Object.assign(new Error('connection reset'), { name: 'MongoNetworkError' });
    const origClFind = repos['GlobalEventClosure']!.find;
    const origClFindOne = repos['GlobalEventClosure']!.findOne;
    const origObFind = repos['GlobalEventFoldOutbox']!.find;
    const origObFindOne = repos['GlobalEventFoldOutbox']!.findOne;
    const origObAgg = repos['GlobalEventFoldOutbox']!.aggregate;
    const origEvAgg = repos['GlobalEvent']!.aggregate;

    const faultCtrl = new EventsController({} as never, repo as never);
    repos['GlobalEventClosure']!.find = async () => {
      throw netErr();
    };
    repos['GlobalEventClosure']!.findOne = async () => {
      throw netErr();
    };
    await expect(faultCtrl.getRecent('10')).rejects.toMatchObject({ status: 503 });
    await expect(faultCtrl.getDivergence('10', '48')).rejects.toMatchObject({ status: 503 });
    repos['GlobalEventClosure']!.find = origClFind;
    repos['GlobalEventClosure']!.findOne = origClFindOne;
    expect(await faultCtrl.getRecent('10')).toHaveLength(2);

    await ClosureModel.updateOne({ eventId: 'fault-ev-2' }, { $unset: { liveCommittedSeq: 1 } });
    repos['GlobalEventFoldOutbox']!.find = async () => {
      throw netErr();
    };
    repos['GlobalEventFoldOutbox']!.findOne = async () => {
      throw netErr();
    };
    repos['GlobalEventFoldOutbox']!.aggregate = async () => {
      throw netErr();
    };
    const partialCtrl = new EventsController({} as never, repo as never);
    expect((await partialCtrl.getRecent('10')).map((e) => e.id)).toEqual(['fault-ev-1']);
    repos['GlobalEventFoldOutbox']!.find = origObFind;
    repos['GlobalEventFoldOutbox']!.findOne = origObFindOne;
    repos['GlobalEventFoldOutbox']!.aggregate = origObAgg;
    expect((await partialCtrl.getRecent('10')).map((e) => e.id).sort()).toEqual([
      'fault-ev-1',
      'fault-ev-2',
    ]);

    repos['GlobalEvent']!.aggregate = async () => {
      throw netErr();
    };
    await expect(
      repo.aggregateZoneActivity({
        cellDeg: 6,
        sinceMs: 7 * 86_400_000,
        recentMs: 86_400_000,
        throwOnReadError: true,
      }),
    ).rejects.toBeInstanceOf(ZoneAggregationReadError);
    await expect(faultCtrl.getSurgeZones()).rejects.toMatchObject({ status: 503 });
    repos['GlobalEvent']!.aggregate = origEvAgg;
    expect(await faultCtrl.getSurgeZones()).toBeDefined();
  }, 60_000);

  it('preserves authoritative legacy snapshots across coarse abandonment, resolves mixed BSON _id types and Binary subtypes without collision, preserves partial hydration batches on network errors, and rejects out-of-range snapshot dates', async () => {
    const nowMs = Date.now();
    const recentDate = new Date(nowMs - 60_000);
    const expiresDate = new Date(nowMs + 86_400_000);

    // 1. Legacy inline snapshot under overflow watermark and legacy lastAbandonedSeq.
    for (const mode of ['overflow', 'legacyLastAbandoned'] as const) {
      await Promise.all([
        EventModel.deleteMany({}),
        ClosureModel.deleteMany({}),
        OutboxModel.deleteMany({}),
      ]);
      const eid = `mongo-legacy-snap-${mode}`;
      await repo.upsertEvent({
        id: eid,
        source: 'Cloudflare Radar',
        category: 'network',
        severity: 'high',
        title: 'Authoritative Rev 1',
        description: 'd1',
        timestamp: new Date(nowMs - 30_000).toISOString(),
        location: { lat: 32, lng: 53, label: 'Tehran', region: 'me' },
        magnitude: 0.7,
        metadata: { ongoing: true, endDate: null },
        expiresAt: expiresDate.toISOString(),
      });
      await repo.upsertEvent({
        id: eid,
        source: 'Cloudflare Radar',
        category: 'network',
        severity: 'high',
        title: 'Conflicting Payload Rev 2',
        description: 'd2',
        timestamp: new Date(nowMs - 20_000).toISOString(),
        location: { lat: 32, lng: 53, label: 'Tehran', region: 'me' },
        magnitude: 0.8,
        metadata: { ongoing: true, endDate: null },
        expiresAt: expiresDate.toISOString(),
      });
      const orig1 = await OutboxModel.findOne({ outboxKey: `${eid}#1` }).lean();
      const conflict2 = await OutboxModel.findOne({ outboxKey: `${eid}#2` }).lean();
      expect(orig1 && conflict2).toBeTruthy();
      await ClosureModel.updateOne(
        { eventId: eid },
        {
          $set: {
            revisionSeq: 68,
            liveCommittedSeq: 68,
            foldPublishedSeq: 0,
            outboxCompactedThroughSeq: 0,
            revisionSnapshots: [
              {
                seq: 1,
                fingerprint: orig1!['fingerprint'],
                emitTs: orig1!['emitTs'],
                event: orig1!['event'],
              },
            ],
            ...(mode === 'overflow'
              ? {
                  abandonedSeqs: Array.from({ length: 64 }, (_, i) => i + 4),
                  abandonedSeqsOverflowThroughSeq: 3,
                  lastAbandonedSeq: 67,
                }
              : {
                  abandonedSeqsOverflowThroughSeq: 0,
                  lastAbandonedSeq: 3,
                }),
          },
          ...(mode === 'legacyLastAbandoned' ? { $unset: { abandonedSeqs: 1 } } : {}),
        },
      );
      await OutboxModel.deleteMany({ eventId: eid });
      await OutboxModel.collection.insertOne({
        ...conflict2,
        _id: new mongoose.Types.ObjectId(),
        outboxKey: `${eid}#1`,
        seq: 1,
        status: 'committed',
        nextAttemptAt: new Date(nowMs - 1_000),
      });
      const conflictRow = await OutboxModel.findOne({ outboxKey: `${eid}#1` }).lean();
      const lc = await repo.getLifecycleState(eid, { includeSnapshots: true });
      expect(lc?.legacySnapshotFingerprints?.[1]).toBe(orig1!['fingerprint']);
      expect(lc?.abandonedSeqs).not.toContain(1);
      expect(await repo.validateOutboxRowForPublish(eid, conflictRow as never)).toBe('reject');

      await OutboxModel.deleteMany({ eventId: eid });
      expect(await repo.reconcileOutboxGap(eid, 1, undefined, nowMs)).toBe('repaired_committed');
      const repaired = await OutboxModel.findOne({ outboxKey: `${eid}#1` }).lean();
      expect(repaired?.['fingerprint']).toBe(orig1!['fingerprint']);
    }

    // 2. Mixed non-ObjectId _id types + Binary subtype separation + synthesized candidate ID collision.
    await Promise.all([
      EventModel.deleteMany({}),
      ClosureModel.deleteMany({}),
      OutboxModel.deleteMany({}),
    ]);
    const oidA = new mongoose.Types.ObjectId();
    const sharedPrefix = `mix-${'m'.repeat(1200)}`;
    const truncOidId = `${sharedPrefix}-oidA`;
    const synthCollisionId = `${truncOidId.slice(0, 984)}#${oidA.toHexString()}`;
    const b0 = new mongoose.mongo.BSON.Binary(Buffer.from('abc'), 0);
    const b128 = new mongoose.mongo.BSON.Binary(Buffer.from('abc'), 128);
    const uuid = new mongoose.mongo.BSON.UUID();
    const mixedSpecs: Array<{ _id: unknown; eventId: string; lng: number }> = [
      { _id: new mongoose.Types.ObjectId(), eventId: 'normal-base-ev', lng: 1 },
      { _id: oidA, eventId: truncOidId, lng: 2 },
      { _id: new mongoose.Types.ObjectId(), eventId: synthCollisionId, lng: 3 },
      { _id: 'alpha', eventId: `${sharedPrefix}-str`, lng: 4 },
      { _id: '507f1f77bcf86cd799439011', eventId: `${sharedPrefix}-hex24`, lng: 5 },
      { _id: 42, eventId: `${sharedPrefix}-num`, lng: 6 },
      {
        _id: mongoose.mongo.Long.fromString('9007199254740993'),
        eventId: `${sharedPrefix}-long`,
        lng: 7,
      },
      { _id: b0, eventId: `${sharedPrefix}-bin0`, lng: 8 },
      { _id: b128, eventId: `${sharedPrefix}-bin128`, lng: 9 },
      { _id: uuid, eventId: `${sharedPrefix}-uuid`, lng: 10 },
      { _id: new Date('2026-01-01T00:00:00.000Z'), eventId: `${sharedPrefix}-date`, lng: 11 },
      { _id: true, eventId: `${sharedPrefix}-bool`, lng: 12 },
    ];
    await EventModel.collection.insertMany(
      mixedSpecs.map((s) => ({
        _id: s._id as mongoose.Types.ObjectId,
        eventId: s.eventId,
        revisionSeq: 1,
        source: 'Cloudflare Radar',
        category: 'network',
        severity: 'high',
        title: `Mixed ${s.lng} Region${s.lng}`,
        description: 'd',
        timestamp: new Date(nowMs - s.lng * 1_000),
        location: { lat: 20 + s.lng, lng: s.lng * 5, label: `Place${s.lng}`, region: 'me' },
        magnitude: 0.7,
        metadata: {},
        expiresAt: expiresDate,
      })),
    );
    await ClosureModel.collection.insertMany(
      mixedSpecs.map((s) => ({
        eventId: s.eventId,
        revisionSeq: 1,
        liveCommittedSeq: 1,
        lastAbandonedSeq: 0,
        abandonedSeqs: [],
      })),
    );
    const ctrl = new EventsController({} as never, repo as never);
    const recentIds = (await ctrl.getRecent('20')).map((e) => e.id).sort();
    expect(recentIds).toEqual(mixedSpecs.map((s) => s.eventId).sort());

    // Pending zone resolution with mixed non-ObjectId oversized events returns HTTP 200 without ZoneAggregationReadError.
    await EventModel.collection.updateMany(
      { _id: { $in: ['alpha', b0, b128] } as never },
      { $set: { revisionSeq: 2 } },
    );
    await ClosureModel.collection.updateMany(
      {
        eventId: { $in: [`${sharedPrefix}-str`, `${sharedPrefix}-bin0`, `${sharedPrefix}-bin128`] },
      },
      { $set: { revisionSeq: 2, liveCommittedSeq: 1 } },
    );
    expect(await ctrl.getSurgeZones()).toBeDefined();

    // 3. Later hydration batch MongoNetworkError on 65 real MongoDB events preserves 64 verified events uncached.
    await Promise.all([
      EventModel.deleteMany({}),
      ClosureModel.deleteMany({}),
      OutboxModel.deleteMany({}),
    ]);
    const bulkEvs: Array<Record<string, unknown>> = [];
    const bulkCls: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 65; i += 1) {
      const eid = `mongo-partial-${String(i).padStart(2, '0')}`;
      bulkEvs.push({
        eventId: eid,
        revisionSeq: 1,
        source: 'Cloudflare Radar',
        category: 'network',
        severity: 'high',
        title: `Unique Event ${i} City${i}`,
        description: `desc-${i}`,
        timestamp: new Date(nowMs - i * 1_000),
        location: { lat: 10 + (i % 40), lng: 10 + i, label: `Loc${i}`, region: 'me' },
        magnitude: 0.5,
        payloadBytes: 1024,
        payloadBytesVersion: 2,
        metadata: {},
        expiresAt: expiresDate,
      });
      bulkCls.push({
        eventId: eid,
        revisionSeq: 1,
        liveCommittedSeq: 1,
        lastAbandonedSeq: 0,
        abandonedSeqs: [],
      });
    }
    await EventModel.collection.insertMany(bulkEvs);
    await ClosureModel.collection.insertMany(bulkCls);
    const origEvAgg = repos['GlobalEvent']!.aggregate;
    let hydCall = 0;
    repos['GlobalEvent']!.aggregate = async (p, opts) => {
      const m = (p[0]?.['$match'] ?? {}) as Record<string, unknown>;
      if (
        m['eventId'] &&
        typeof m['eventId'] === 'object' &&
        '$in' in (m['eventId'] as Record<string, unknown>)
      ) {
        hydCall += 1;
        if (hydCall === 2) {
          throw Object.assign(new Error('connection reset'), { name: 'MongoNetworkError' });
        }
      }
      return origEvAgg(p, opts);
    };
    const partialCtrl = new EventsController({} as never, repo as never);
    expect(await partialCtrl.getRecent('100')).toHaveLength(64);
    repos['GlobalEvent']!.aggregate = origEvAgg;
    expect(await partialCtrl.getRecent('100')).toHaveLength(65);

    // 4. Out-of-range numeric snapshot timestamp 8.7e15 does not make getEventById throw.
    await Promise.all([EventModel.deleteMany({}), ClosureModel.deleteMany({})]);
    await EventModel.collection.insertOne({
      eventId: 'mongo-oob-date',
      revisionSeq: 2,
      source: 'Cloudflare Radar',
      category: 'network',
      severity: 'high',
      title: 'Uncommitted 2',
      description: 'd',
      timestamp: recentDate,
      location: { lat: 32, lng: 53, label: 'Tehran', region: 'me' },
      magnitude: 0.7,
      metadata: {},
      expiresAt: expiresDate,
      lastCommittedSnapshot: {
        eventId: 'mongo-oob-date',
        revisionSeq: 1,
        source: 'Cloudflare Radar',
        category: 'network',
        severity: 'high',
        title: 'OOB Snap',
        timestamp: 8.7e15,
        location: { lat: 32, lng: 53, label: 'Tehran', region: 'me' },
        expiresAt: expiresDate,
      },
    });
    await ClosureModel.collection.insertOne({
      eventId: 'mongo-oob-date',
      revisionSeq: 2,
      liveCommittedSeq: 1,
      lastAbandonedSeq: 0,
      abandonedSeqs: [],
    });
    expect(await repo.getEventById('mongo-oob-date')).toBeNull();
  }, 60_000);

  it('preserves authoritative legacy snapshots on staging reconciliation, retains exact legacy abandoned seq during migration, maintains coarse visibility consistency, avoids projectedOnly ID collisions, recovers mid-read commit races, rolls back abandoned open tips, and fast-paths unchanged upserts', async () => {
    const nowMs = Date.now();
    const recentDate = new Date(nowMs - 60_000);
    const expiresDate = new Date(nowMs + 86_400_000);

    const FoldEntryModel = conn.model(
      'FoldJournal',
      FoldJournalModel as unknown as mongoose.Schema,
      'fold_journal',
    );
    const FoldJournalModelRef = conn.model(
      'FoldJournalCursor',
      FoldJournalCursorModel as unknown as mongoose.Schema,
      'fold_journal_cursors',
    );
    const foldEntryWrapped = wrapModel(FoldEntryModel);
    const foldWrapped = wrapModel(FoldJournalModelRef);
    const foldDbService = {
      registerModel: () => undefined,
      getRepository: (name: string) =>
        name === 'FoldJournal'
          ? foldEntryWrapped
          : name === 'FoldJournalCursor'
            ? foldWrapped
            : repos[name],
    };
    const foldRepo = new FoldJournalRepository(foldDbService as never);
    await foldRepo.onModuleInit();
    expect(await foldRepo.initializeAsync()).toBe(true);
    const agg = new GlobalEventAggregationService(
      { get: jest.fn() } as unknown as ModuleRef,
      repo as never,
      foldRepo,
      [],
      undefined,
      [],
    );
    const drainDetailed = (
      agg as unknown as {
        drainPendingFoldRevisionsDetailed: (
          eventId: string,
          upToSeq: number,
        ) => Promise<{ highestSeq: number; publishedCount: number }>;
      }
    ).drainPendingFoldRevisionsDetailed.bind(agg);

    const mkEv = (
      id: string,
      title: string,
      tsMs: number,
      overrides: Record<string, unknown> = {},
    ) => ({
      id,
      source: 'Cloudflare Radar',
      category: 'network' as const,
      severity: 'high' as const,
      title,
      description: `desc-${title}`,
      timestamp: new Date(tsMs).toISOString(),
      location: { lat: 32, lng: 53, label: `Place-${title}`, region: 'me' },
      magnitude: 0.7,
      metadata: { ongoing: true, endDate: null },
      expiresAt: expiresDate.toISOString(),
      ...overrides,
    });

    const clearAll = () =>
      Promise.all([
        EventModel.deleteMany({}),
        ClosureModel.deleteMany({}),
        OutboxModel.deleteMany({}),
        FoldEntryModel.deleteMany({}),
        FoldJournalModelRef.deleteMany({}),
      ]);

    // 1. Staging reconciliation preserves authoritative legacy snapshots under both watermark formats.
    for (const mode of ['overflow', 'legacy'] as const) {
      await clearAll();
      const eid = `mongo-stage-legacy-${mode}`;
      for (let r = 1; r <= 4; r += 1) {
        await repo.upsertEvent(mkEv(eid, `Rev ${r}`, nowMs - (100 - r) * 1_000));
      }
      const row1 = await OutboxModel.findOne({ outboxKey: `${eid}#1` }).lean();
      expect(row1).toBeTruthy();
      const legacySnap1 = {
        seq: 1,
        fingerprint: row1!['fingerprint'],
        emitTs: row1!['emitTs'],
        event: row1!['event'],
      };
      await OutboxModel.deleteMany({ outboxKey: { $ne: `${eid}#1` } });
      await OutboxModel.updateOne({ outboxKey: `${eid}#1` }, { $set: { status: 'staging' } });
      await EventModel.deleteMany({ eventId: eid });
      await ClosureModel.updateOne(
        { eventId: eid },
        mode === 'overflow'
          ? {
              $set: {
                liveCommittedSeq: 4,
                foldPublishedSeq: 0,
                abandonedSeqsOverflowThroughSeq: 2,
                abandonedSeqs: [3],
                lastAbandonedSeq: 3,
                revisionSnapshots: [legacySnap1],
              },
            }
          : {
              $set: {
                liveCommittedSeq: 4,
                foldPublishedSeq: 0,
                lastAbandonedSeq: 3,
                revisionSnapshots: [legacySnap1],
              },
              $unset: { abandonedSeqs: '', abandonedSeqsOverflowThroughSeq: '' },
            },
      );
      expect(await repo.markFoldPublished(eid, 1, { abandoned: true })).toBe(false);
      const drainRes = await drainDetailed(eid, 1);
      expect(drainRes).toEqual({ highestSeq: 1, publishedCount: 1 });
      expect(await FoldEntryModel.countDocuments({ drainEventId: eid, drainSeq: 1 })).toBe(1);

      // Conflicting staging row defers ('in_flight') and keeps legacy snapshot intact.
      const eidConf = `mongo-stage-conflict-${mode}`;
      for (let r = 1; r <= 4; r += 1) {
        await repo.upsertEvent(mkEv(eidConf, `Conflict Rev ${r}`, nowMs - (100 - r) * 1_000));
      }
      const cRow1 = await OutboxModel.findOne({ outboxKey: `${eidConf}#1` }).lean();
      const cSnap1 = {
        seq: 1,
        fingerprint: cRow1!['fingerprint'],
        emitTs: cRow1!['emitTs'],
        event: cRow1!['event'],
      };
      await OutboxModel.updateOne(
        { outboxKey: `${eidConf}#1` },
        {
          $set: {
            status: 'staging',
            fingerprint: 'tampered-fp',
            event: { ...(cRow1!['event'] as Record<string, unknown>), title: 'Tampered' },
          },
        },
      );
      await EventModel.deleteMany({ eventId: eidConf });
      await ClosureModel.updateOne(
        { eventId: eidConf },
        mode === 'overflow'
          ? {
              $set: {
                liveCommittedSeq: 4,
                foldPublishedSeq: 0,
                abandonedSeqsOverflowThroughSeq: 2,
                abandonedSeqs: [3],
                lastAbandonedSeq: 3,
                revisionSnapshots: [cSnap1],
              },
            }
          : {
              $set: {
                liveCommittedSeq: 4,
                foldPublishedSeq: 0,
                lastAbandonedSeq: 3,
                revisionSnapshots: [cSnap1],
              },
              $unset: { abandonedSeqs: '', abandonedSeqsOverflowThroughSeq: '' },
            },
      );
      const staleStaging = await OutboxModel.findOne({ outboxKey: `${eidConf}#1` }).lean();
      expect(await repo.reconcileStagingOutboxRow(eidConf, staleStaging as never)).toBe(
        'in_flight',
      );
      const lcConf = await repo.getLifecycleState(eidConf);
      expect(lcConf?.legacySnapshotSeqs).toContain(1);
    }

    // 2. Legacy watermark migration preserves exact abandoned seq=3 in abandonedSeqs (overflowThrough=2).
    {
      await clearAll();
      const eid = 'mongo-legacy-mig-3';
      for (let r = 1; r <= 4; r += 1) {
        await repo.upsertEvent(mkEv(eid, `Mig Rev ${r}`, nowMs - (100 - r) * 1_000));
      }
      const row3 = await OutboxModel.findOne({ outboxKey: `${eid}#3` }).lean();
      const snap3 = {
        seq: 3,
        fingerprint: row3!['fingerprint'],
        emitTs: row3!['emitTs'],
        event: row3!['event'],
      };
      await Promise.all([
        EventModel.deleteMany({ eventId: eid }),
        OutboxModel.deleteMany({ eventId: eid }),
      ]);
      await ClosureModel.updateOne(
        { eventId: eid },
        {
          $set: {
            liveCommittedSeq: 4,
            foldPublishedSeq: 0,
            lastAbandonedSeq: 3,
            revisionSnapshots: [snap3],
          },
          $unset: { abandonedSeqs: '', abandonedSeqsOverflowThroughSeq: '' },
        },
      );
      expect((await repo.getLifecycleState(eid))?.legacySnapshotSeqs ?? []).toEqual([]);
      const migRes = await drainDetailed(eid, 3);
      expect(migRes).toEqual({ highestSeq: 3, publishedCount: 0 });
      expect(await FoldEntryModel.countDocuments({ drainEventId: eid, drainSeq: 3 })).toBe(0);
      const afterMig = await ClosureModel.findOne({ eventId: eid }).lean();
      expect(afterMig?.['abandonedSeqs']).toContain(3);
      expect(afterMig?.['abandonedSeqsOverflowThroughSeq']).toBe(2);
    }

    // 3. Authoritative live rev 1 remains visible across lifecycle, getEventById, getRecentEvents, and zones under coarse abandonment.
    for (const mode of ['overflow', 'legacy'] as const) {
      await clearAll();
      const eid = `mongo-coarse-vis-${mode}`;
      await repo.upsertEvent(mkEv(eid, `Coarse Vis ${mode}`, recentDate.getTime()));
      const row1 = await OutboxModel.findOne({ outboxKey: `${eid}#1` }).lean();
      const snap1 = {
        seq: 1,
        fingerprint: row1!['fingerprint'],
        emitTs: row1!['emitTs'],
        event: row1!['event'],
      };
      await OutboxModel.deleteMany({ eventId: eid });
      await EventModel.updateOne({ eventId: eid }, { $unset: { committedSeq: '' } });
      await ClosureModel.updateOne(
        { eventId: eid },
        mode === 'overflow'
          ? {
              $set: {
                abandonedSeqsOverflowThroughSeq: 2,
                abandonedSeqs: [3],
                lastAbandonedSeq: 3,
                revisionSnapshots: [snap1],
              },
              $unset: { liveCommittedSeq: '' },
            }
          : {
              $set: {
                lastAbandonedSeq: 3,
                revisionSnapshots: [snap1],
              },
              $unset: {
                liveCommittedSeq: '',
                abandonedSeqs: '',
                abandonedSeqsOverflowThroughSeq: '',
              },
            },
      );
      expect((await repo.getLifecycleState(eid))?.liveEvent?.id).toBe(eid);
      expect((await repo.getEventById(eid))?.id).toBe(eid);
      expect((await repo.getRecentEvents({ limit: 10 })).map((e) => e.id)).toEqual([eid]);
      const zones = await repo.aggregateZoneActivity({
        cellDeg: 6,
        sinceMs: 24 * 3_600_000,
        recentMs: 6 * 3_600_000,
      });
      expect(zones.reduce((s, z) => s + z.recent + z.prior, 0)).toBe(1);

      // Tampering live doc hides across all 4 reads.
      await EventModel.updateOne({ eventId: eid }, { $set: { title: 'Tampered Live Title' } });
      expect((await repo.getLifecycleState(eid))?.liveEvent).toBeNull();
      expect(await repo.getEventById(eid)).toBeNull();
      expect(await repo.getRecentEvents({ limit: 10 })).toEqual([]);
      const tamZones = await repo.aggregateZoneActivity({
        cellDeg: 6,
        sinceMs: 24 * 3_600_000,
        recentMs: 6 * 3_600_000,
      });
      expect(tamZones.reduce((s, z) => s + z.recent + z.prior, 0)).toBe(0);

      // Explicit abandonment hides even an untampered live doc across all 4 reads.
      await EventModel.updateOne({ eventId: eid }, { $set: { title: `Coarse Vis ${mode}` } });
      await ClosureModel.updateOne({ eventId: eid }, { $set: { abandonedSeqs: [1] } });
      expect((await repo.getLifecycleState(eid))?.liveEvent).toBeNull();
      expect(await repo.getEventById(eid)).toBeNull();
      expect(await repo.getRecentEvents({ limit: 10 })).toEqual([]);
      const expZones = await repo.aggregateZoneActivity({
        cellDeg: 6,
        sinceMs: 24 * 3_600_000,
        recentMs: 6 * 3_600_000,
      });
      expect(expZones.reduce((s, z) => s + z.recent + z.prior, 0)).toBe(0);
    }

    // 4. projectedOnly with cloning selectCandidates preserves 13 distinct IDs across mixed BSON _id types + <prefix>#<oid>.
    {
      await clearAll();
      const sharedPrefix = `ov-${'z'.repeat(1050)}`;
      const oid = new mongoose.Types.ObjectId();
      const synthCollId = `${sharedPrefix.slice(0, 984)}#${oid.toHexString()}`;
      const bin0 = new mongoose.mongo.Binary(Buffer.from('abc'), 0);
      const bin128 = new mongoose.mongo.Binary(Buffer.from('abc'), 128);
      const bin0b = new mongoose.mongo.Binary(Buffer.from('def'), 0);
      const uuid = new mongoose.mongo.UUID();
      const specs: Array<{ _id: unknown; eventId: string; idx: number }> = [
        { _id: oid, eventId: `${sharedPrefix}-oid`, idx: 0 },
        { _id: oid.toHexString(), eventId: `${sharedPrefix}-hexstr`, idx: 1 },
        { _id: 'ord-str', eventId: `${sharedPrefix}-str`, idx: 2 },
        { _id: 0, eventId: `${sharedPrefix}-zero`, idx: 3 },
        { _id: 42, eventId: `${sharedPrefix}-num`, idx: 4 },
        {
          _id: mongoose.mongo.Long.fromString('9007199254740993'),
          eventId: `${sharedPrefix}-long`,
          idx: 5,
        },
        { _id: bin0, eventId: `${sharedPrefix}-bin0`, idx: 6 },
        { _id: bin128, eventId: `${sharedPrefix}-bin128`, idx: 7 },
        { _id: bin0b, eventId: `${sharedPrefix}-bin0b`, idx: 8 },
        { _id: uuid, eventId: `${sharedPrefix}-uuid`, idx: 9 },
        { _id: new Date('2026-01-01T00:00:00.000Z'), eventId: `${sharedPrefix}-date`, idx: 10 },
        { _id: true, eventId: `${sharedPrefix}-true`, idx: 11 },
        { _id: new mongoose.Types.ObjectId(), eventId: synthCollId, idx: 12 },
      ];
      await EventModel.collection.insertMany(
        specs.map((s) => ({
          _id: s._id as mongoose.Types.ObjectId,
          eventId: s.eventId,
          revisionSeq: 1,
          source: 'Cloudflare Radar',
          category: 'network',
          severity: 'high',
          title: `ProjOnly Event ${s.idx} City${s.idx}`,
          description: 'd',
          timestamp: new Date(nowMs - s.idx * 1_000),
          location: { lat: 10 + s.idx, lng: 10 + s.idx * 2, label: `Loc${s.idx}`, region: 'me' },
          magnitude: 0.5,
          metadata: {},
          expiresAt: expiresDate,
        })),
      );
      await ClosureModel.collection.insertMany(
        specs.map((s) => ({
          eventId: s.eventId,
          revisionSeq: 1,
          liveCommittedSeq: 1,
          lastAbandonedSeq: 0,
          abandonedSeqs: [],
        })),
      );
      const proj = await repo.getRecentEvents({
        limit: 30,
        projectedOnly: true,
        selectCandidates: (cands) => cands.map((c) => ({ ...c })),
      });
      expect(proj).toHaveLength(13);
      expect(new Set(proj.map((e) => e.id)).size).toBe(13);
      expect(proj.map((e) => e.id).sort()).toEqual(specs.map((s) => s.eventId).sort());
    }

    // 5. Mid-read commit race recovers now-committed rev 2 across Phase 1 (unfiltered/category/since), Phase 2, and aggregateZoneActivity.
    {
      await clearAll();
      const eid = 'mongo-midread-race';
      await repo.upsertEvent(mkEv(eid, 'Race Rev 1', nowMs - 10_000));
      const origClosureUpdateMany = repos['GlobalEventClosure']!.updateMany;
      const origEvFind = repos['GlobalEvent']!.find;
      const origEvFindOne = repos['GlobalEvent']!.findOne;
      const origEvAgg = repos['GlobalEvent']!.aggregate;

      const runDeterministicPhase1Race = async (opts: Record<string, unknown>) => {
        await EventModel.deleteMany({});
        await ClosureModel.deleteMany({});
        await OutboxModel.deleteMany({});
        await repo.upsertEvent(mkEv(eid, 'Race Rev 1', nowMs - 10_000));
        let releaseWriter!: () => void;
        let writerPaused!: () => void;
        const pausePromise = new Promise<void>((res) => {
          writerPaused = res;
        });
        const gatePromise = new Promise<void>((res) => {
          releaseWriter = res;
        });
        let pausedOnce = false;
        repos['GlobalEventClosure']!.updateMany = async (f, u) => {
          if (!pausedOnce && (u as Record<string, unknown>)['liveCommittedSeq'] === 2) {
            pausedOnce = true;
            writerPaused();
            await gatePromise;
          }
          return origClosureUpdateMany(f, u);
        };
        const writeTask = repo.upsertEvent(mkEv(eid, 'Race Rev 2', nowMs - 5_000));
        await pausePromise;
        let released = false;
        let incomplete = false;
        repos['GlobalEvent']!.find = async (f, o) => {
          if (
            !released &&
            (f as Record<string, unknown>)['eventId'] &&
            o?.projection?.['lastCommittedSnapshot.eventId'] === 1
          ) {
            released = true;
            releaseWriter();
            await writeTask;
          }
          return origEvFind(f, o);
        };
        const res = await repo.getRecentEvents({
          limit: 10,
          ...opts,
          onIncompleteRead: () => {
            incomplete = true;
          },
        });
        repos['GlobalEventClosure']!.updateMany = origClosureUpdateMany;
        repos['GlobalEvent']!.find = origEvFind;
        await writeTask;
        expect(incomplete).toBe(false);
        expect(res.map((e) => e.id)).toContain(eid);
      };

      await runDeterministicPhase1Race({});
      await runDeterministicPhase1Race({ category: 'network' });
      await runDeterministicPhase1Race({ since: new Date(nowMs - 3_600_000).toISOString() });

      // Phase 2 loadFallbackForAbandoned mid-read commit race.
      await clearAll();
      await repo.upsertEvent(mkEv(eid, 'Race P2 Rev 1', nowMs - 10_000));
      let releaseP2!: () => void;
      let pausedP2!: () => void;
      const pauseP2 = new Promise<void>((res) => {
        pausedP2 = res;
      });
      const gateP2 = new Promise<void>((res) => {
        releaseP2 = res;
      });
      let p2PausedOnce = false;
      repos['GlobalEventClosure']!.updateMany = async (f, u) => {
        if (!p2PausedOnce && (u as Record<string, unknown>)['liveCommittedSeq'] === 2) {
          p2PausedOnce = true;
          pausedP2();
          await gateP2;
        }
        return origClosureUpdateMany(f, u);
      };
      const writeP2 = repo.upsertEvent(mkEv(eid, 'Race P2 Rev 2', nowMs - 5_000));
      await pauseP2;
      let p2Released = false;
      let p2Incomplete = false;
      repos['GlobalEvent']!.aggregate = async (p, o) => {
        const proj = p.find((st) => '$project' in st)?.['$project'] as
          | Record<string, unknown>
          | undefined;
        if (!p2Released && proj && 'lastCommittedSnapshot' in proj && !('title' in proj)) {
          p2Released = true;
          releaseP2();
          await writeP2;
        }
        return origEvAgg(p, o);
      };
      const p2Res = await repo.getRecentEvents({
        limit: 10,
        onIncompleteRead: () => {
          p2Incomplete = true;
        },
      });
      repos['GlobalEventClosure']!.updateMany = origClosureUpdateMany;
      repos['GlobalEvent']!.aggregate = origEvAgg;
      await writeP2;
      expect(p2Incomplete).toBe(false);
      expect(p2Res.map((e) => e.id)).toContain(eid);

      // aggregateZoneActivity mid-read commit race.
      await clearAll();
      await repo.upsertEvent(mkEv(eid, 'Race Zone Rev 1', nowMs - 10_000));
      let releaseZ!: () => void;
      let pausedZ!: () => void;
      const pauseZ = new Promise<void>((res) => {
        pausedZ = res;
      });
      const gateZ = new Promise<void>((res) => {
        releaseZ = res;
      });
      let zPausedOnce = false;
      repos['GlobalEventClosure']!.updateMany = async (f, u) => {
        if (!zPausedOnce && (u as Record<string, unknown>)['liveCommittedSeq'] === 2) {
          zPausedOnce = true;
          pausedZ();
          await gateZ;
        }
        return origClosureUpdateMany(f, u);
      };
      const writeZ = repo.upsertEvent(mkEv(eid, 'Race Zone Rev 2', nowMs - 5_000));
      await pauseZ;
      let zReleased = false;
      repos['GlobalEvent']!.find = async (f, o) => {
        if (
          !zReleased &&
          (f as Record<string, unknown>)['eventId'] &&
          o?.projection?.['lastCommittedSnapshot.eventId'] === 1
        ) {
          zReleased = true;
          releaseZ();
          await writeZ;
        }
        return origEvFind(f, o);
      };
      const zRes = await repo.aggregateZoneActivity({
        cellDeg: 6,
        sinceMs: 24 * 3_600_000,
        recentMs: 6 * 3_600_000,
        throwOnReadError: true,
      });
      repos['GlobalEventClosure']!.updateMany = origClosureUpdateMany;
      repos['GlobalEvent']!.find = origEvFind;
      await writeZ;
      expect(zRes.reduce((s, z) => s + z.recent + z.prior, 0)).toBe(1);

      // Unresolved cleared snapshot triggers onIncompleteRead / ZoneAggregationReadError.
      await clearAll();
      await repo.upsertEvent(mkEv(eid, 'Unresolved Rev 1', nowMs - 10_000));
      await repo.upsertEvent(mkEv(eid, 'Unresolved Rev 2', nowMs - 5_000));
      await ClosureModel.updateOne({ eventId: eid }, { $set: { liveCommittedSeq: 1 } });
      await OutboxModel.updateOne({ outboxKey: `${eid}#2` }, { $set: { status: 'staging' } });
      await EventModel.updateOne(
        { eventId: eid },
        {
          $set: {
            committedSeq: 0,
            lastCommittedSnapshot: {
              eventId: eid,
              revisionSeq: 1,
              source: 'Cloudflare Radar',
              category: 'network',
              severity: 'high',
              title: 'S',
              timestamp: recentDate,
              location: { lat: 32, lng: 53, label: 'P', region: 'me' },
              expiresAt: expiresDate,
            },
          },
        },
      );
      let clearedOnce = false;
      repos['GlobalEvent']!.find = async (f, o) => {
        if (
          !clearedOnce &&
          (f as Record<string, unknown>)['eventId'] &&
          o?.projection?.['lastCommittedSnapshot.eventId'] === 1
        ) {
          clearedOnce = true;
          await EventModel.updateOne({ eventId: eid }, { $set: { lastCommittedSnapshot: null } });
        }
        return origEvFind(f, o);
      };
      await expect(
        repo.aggregateZoneActivity({
          cellDeg: 6,
          sinceMs: 24 * 3_600_000,
          recentMs: 6 * 3_600_000,
          throwOnReadError: true,
        }),
      ).rejects.toBeInstanceOf(ZoneAggregationReadError);
      repos['GlobalEvent']!.find = origEvFind;
      repos['GlobalEvent']!.findOne = origEvFindOne;
    }

    // 6. Abandoned open tip rolls back watermarks so older T3 (> T1, < T5) is accepted.
    {
      await clearAll();
      const eid = 'mongo-open-tip-rollback';
      const t1 = nowMs - 100_000;
      const t3 = nowMs - 50_000;
      const t5 = nowMs - 10_000;
      await repo.upsertEvent(
        mkEv(eid, 'Open T1', t1, {
          provenance: {
            sourceTier: 'tier-1',
            observationType: 'sensor',
            observedAt: new Date(t1).toISOString(),
            ingestedAt: new Date(t1).toISOString(),
            degradedMode: false,
          },
        }),
      );
      const origEvUpdateMany = repos['GlobalEvent']!.updateMany;
      repos['GlobalEvent']!.updateMany = async () => {
        throw new Error('crash before live write');
      };
      await expect(
        repo.upsertEvent(
          mkEv(eid, 'Open T5', t5, {
            provenance: {
              sourceTier: 'tier-1',
              observationType: 'sensor',
              observedAt: new Date(t5).toISOString(),
              ingestedAt: new Date(t5).toISOString(),
              degradedMode: false,
            },
          }),
        ),
      ).rejects.toThrow('crash before live write');
      repos['GlobalEvent']!.updateMany = origEvUpdateMany;
      const oldCreated = new Date(nowMs - 120_000);
      await OutboxModel.collection.updateOne(
        { outboxKey: `${eid}#2` },
        { $set: { createdAt: oldCreated } },
      );
      await ClosureModel.collection.updateOne(
        { eventId: eid },
        { $set: { contentPersistedAt: oldCreated } },
      );
      const out2 = await OutboxModel.findOne({ outboxKey: `${eid}#2` }).lean();
      expect(await repo.reconcileStagingOutboxRow(eid, out2 as never)).toBe('abandoned');
      const resT3 = await repo.upsertEvent(
        mkEv(eid, 'Open T3', t3, {
          provenance: {
            sourceTier: 'tier-1',
            observationType: 'sensor',
            observedAt: new Date(t3).toISOString(),
            ingestedAt: new Date(t3).toISOString(),
            degradedMode: false,
          },
        }),
      );
      expect(resT3.accepted).toBe(true);
      expect((await repo.getEventById(eid))?.title).toBe('Open T3');
    }

    // 7. Unchanged upsert fast-path executes in <= 4 repository DB calls on committed+published event.
    {
      await clearAll();
      const eid = 'mongo-fast-unchanged';
      const ev = mkEv(eid, 'Stable Event', recentDate.getTime(), {
        provenance: {
          sourceTier: 'tier-1',
          observationType: 'sensor',
          observedAt: recentDate.toISOString(),
          ingestedAt: recentDate.toISOString(),
          degradedMode: false,
        },
      });
      await repo.upsertEvent(ev);
      await drainDetailed(eid, 1);

      let dbCalls = 0;
      const wrapCount = <T extends Record<string, (...args: never[]) => unknown>>(obj: T) => {
        const saved: Record<string, (...args: never[]) => unknown> = {};
        for (const k of ['findOne', 'find', 'updateMany', 'updateById', 'create', 'deleteMany']) {
          if (typeof obj[k] === 'function') {
            saved[k] = obj[k];
            (obj as Record<string, unknown>)[k] = (...args: never[]) => {
              dbCalls += 1;
              return saved[k]!(...args);
            };
          }
        }
        return () => {
          for (const [k, fn] of Object.entries(saved)) {
            (obj as Record<string, unknown>)[k] = fn;
          }
        };
      };
      const restoreEv = wrapCount(repos['GlobalEvent']! as never);
      const restoreCl = wrapCount(repos['GlobalEventClosure']! as never);
      const restoreOb = wrapCount(repos['GlobalEventFoldOutbox']! as never);
      try {
        const noopRes = await repo.upsertEvent(ev);
        expect(noopRes.accepted).toBe(true);
        expect(noopRes.contentChanged).toBe(false);
        expect(dbCalls).toBeLessThanOrEqual(3);
      } finally {
        restoreEv();
        restoreCl();
        restoreOb();
      }
      dbCalls = 0;
      const restoreEv2 = wrapCount(repos['GlobalEvent']! as never);
      const restoreCl2 = wrapCount(repos['GlobalEventClosure']! as never);
      const restoreOb2 = wrapCount(repos['GlobalEventFoldOutbox']! as never);
      try {
        const newerIngest = new Date(recentDate.getTime() + 5_000).toISOString();
        const hbRes = await repo.upsertEvent(
          mkEv(eid, 'Stable Event', recentDate.getTime(), {
            provenance: {
              sourceTier: 'tier-1',
              observationType: 'sensor',
              observedAt: recentDate.toISOString(),
              ingestedAt: newerIngest,
              degradedMode: false,
            },
          }),
        );
        expect(hbRes.accepted).toBe(true);
        expect(hbRes.contentChanged).toBe(false);
        expect(dbCalls).toBeLessThanOrEqual(6);
      } finally {
        restoreEv2();
        restoreCl2();
        restoreOb2();
      }
    }
  }, 60_000);

  it('recovers consecutive-commit snapshot replacements, rolls back abandoned open tips after live write, validates coarse fallbacks, binds staging promotion CAS, and preserves revisions committed during superseded-writer races', async () => {
    const nowMs = Date.now();
    const recentDate = new Date(nowMs - 60_000);
    const expiresDate = new Date(nowMs + 86_400_000);

    const FoldEntryModel = conn.model(
      'FoldJournal',
      FoldJournalModel as unknown as mongoose.Schema,
      'fold_journal',
    );
    const FoldJournalModelRef = conn.model(
      'FoldJournalCursor',
      FoldJournalCursorModel as unknown as mongoose.Schema,
      'fold_journal_cursors',
    );
    const foldDbService = {
      registerModel: () => undefined,
      getRepository: (name: string) =>
        name === 'FoldJournal'
          ? wrapModel(FoldEntryModel)
          : name === 'FoldJournalCursor'
            ? wrapModel(FoldJournalModelRef)
            : repos[name],
    };
    const foldRepo = new FoldJournalRepository(foldDbService as never);
    await foldRepo.onModuleInit();
    await foldRepo.initializeAsync();
    const mkEv = (
      id: string,
      title: string,
      tsMs: number,
      overrides: Record<string, unknown> = {},
    ) => ({
      id,
      source: 'Cloudflare Radar',
      category: 'network' as const,
      severity: 'high' as const,
      title,
      description: `desc-${title}`,
      timestamp: new Date(tsMs).toISOString(),
      location: { lat: 32, lng: 53, label: `Place-${title}`, region: 'me' },
      magnitude: 0.7,
      metadata: { ongoing: true, endDate: null },
      expiresAt: expiresDate.toISOString(),
      ...overrides,
    });
    const clearAll = () =>
      Promise.all([
        EventModel.deleteMany({}),
        ClosureModel.deleteMany({}),
        OutboxModel.deleteMany({}),
        FoldEntryModel.deleteMany({}),
        FoldJournalModelRef.deleteMany({}),
      ]);

    const origEvFind = repos['GlobalEvent']!.find;
    const origEvFindOne = repos['GlobalEvent']!.findOne;
    const origEvAggregate = repos['GlobalEvent']!.aggregate;
    const origEvUpdateMany = repos['GlobalEvent']!.updateMany;
    const origClosureUpdateMany = repos['GlobalEventClosure']!.updateMany;
    const origClosureFindOne = repos['GlobalEventClosure']!.findOne;
    const restoreAll = () => {
      repos['GlobalEvent']!.find = origEvFind;
      repos['GlobalEvent']!.findOne = origEvFindOne;
      repos['GlobalEvent']!.aggregate = origEvAggregate;
      repos['GlobalEvent']!.updateMany = origEvUpdateMany;
      repos['GlobalEventClosure']!.updateMany = origClosureUpdateMany;
      repos['GlobalEventClosure']!.findOne = origClosureFindOne;
    };

    try {
      // 1. Consecutive commits mid-read (rev 2 commits & rev 3 writes live during fallback lookup).
      const runConsecutiveRead = async (
        mode: 'phase1' | 'phase2' | 'zone' | 'getById',
      ): Promise<void> => {
        await clearAll();
        const eid = `mongo-consec-${mode}`;
        const repoB = new GlobalEventRepository({
          registerModel: () => undefined,
          getRepository: (name: string) =>
            wrapModel(
              name === 'GlobalEvent'
                ? EventModel
                : name === 'GlobalEventClosure'
                  ? ClosureModel
                  : OutboxModel,
            ),
        } as never);
        await repoB.onModuleInit();
        await repo.upsertEvent(mkEv(eid, 'Consec Rev 1', nowMs - 30_000));

        let paused2!: () => void;
        let release2!: () => void;
        let paused3!: () => void;
        let release3!: () => void;
        const p2 = new Promise<void>((r) => {
          paused2 = r;
        });
        const g2 = new Promise<void>((r) => {
          release2 = r;
        });
        const p3 = new Promise<void>((r) => {
          paused3 = r;
        });
        const g3 = new Promise<void>((r) => {
          release3 = r;
        });

        let w2Gate = true;
        let w3Gate = true;
        const origBClosureUpd = (
          repoB as unknown as {
            closureRepo: { updateMany: typeof origClosureUpdateMany };
          }
        ).closureRepo.updateMany;
        (
          repoB as unknown as {
            closureRepo: { updateMany: typeof origClosureUpdateMany };
          }
        ).closureRepo.updateMany = async (f, u) => {
          const rec = u as Record<string, unknown>;
          if (w2Gate && rec['liveCommittedSeq'] === 2) {
            w2Gate = false;
            paused2();
            await g2;
          }
          if (w3Gate && rec['liveCommittedSeq'] === 3) {
            w3Gate = false;
            paused3();
            await g3;
          }
          return origBClosureUpd(f, u);
        };

        const w2 = repoB.upsertEvent(mkEv(eid, 'Consec Rev 2', nowMs - 20_000));
        await p2;

        let swappedOnce = false;
        const triggerSwap = async () => {
          if (swappedOnce) return;
          swappedOnce = true;
          release2();
          await w2;
          const w3 = repoB.upsertEvent(mkEv(eid, 'Consec Rev 3', nowMs - 10_000));
          await p3;
          pendingW3 = w3;
        };
        let pendingW3: Promise<unknown> | null = null;

        repos['GlobalEvent']!.find = async (f, o) => {
          if (
            (mode === 'phase1' || mode === 'zone') &&
            (f as Record<string, unknown>)['eventId'] &&
            o?.projection?.['lastCommittedSnapshot.eventId'] === 1
          ) {
            await triggerSwap();
          }
          return origEvFind(f, o);
        };
        let phase2AggHookFired = false;
        repos['GlobalEvent']!.aggregate = async (pipe, opts) => {
          const isPhase2FallbackAgg =
            Array.isArray(pipe) &&
            pipe.some((stage) => {
              const proj = (stage as Record<string, unknown>)?.['$project'] as
                | Record<string, unknown>
                | undefined;
              const lcs = proj?.['lastCommittedSnapshot'];
              return Boolean(
                lcs && typeof lcs === 'object' && '$cond' in (lcs as Record<string, unknown>),
              );
            });
          if (mode === 'phase2' && isPhase2FallbackAgg) {
            phase2AggHookFired = true;
            await triggerSwap();
          }
          return origEvAggregate(pipe, opts);
        };
        repos['GlobalEvent']!.findOne = async (f, o) => {
          if (
            mode === 'phase2' &&
            (f as Record<string, unknown>)['eventId'] === eid &&
            o?.projection?.['lastCommittedSnapshot'] === 1
          ) {
            await triggerSwap();
          }
          return origEvFindOne(f, o);
        };

        let incomplete = false;
        if (mode === 'phase1') {
          const res = await repo.getRecentEvents({
            limit: 10,
            projectedOnly: true,
            onIncompleteRead: () => {
              incomplete = true;
            },
          });
          expect(incomplete).toBe(false);
          expect(res.map((e) => e.title)).toEqual(['Consec Rev 2']);
        } else if (mode === 'phase2') {
          const res = await repo.getRecentEvents({
            limit: 10,
            onIncompleteRead: () => {
              incomplete = true;
            },
          });
          expect(phase2AggHookFired).toBe(true);
          expect(incomplete).toBe(false);
          expect(res.map((e) => e.title)).toEqual(['Consec Rev 2']);
        } else if (mode === 'zone') {
          const zones = await repo.aggregateZoneActivity({
            cellDeg: 6,
            sinceMs: 24 * 3_600_000,
            recentMs: 6 * 3_600_000,
            throwOnReadError: true,
          });
          expect(zones.reduce((s, z) => s + z.recent + z.prior, 0)).toBe(1);
        } else {
          await triggerSwap();
          expect((await repo.getEventById(eid))?.title).toBe('Consec Rev 2');
        }
        restoreAll();
        release3();
        await pendingW3;
      };

      await runConsecutiveRead('phase1');
      await runConsecutiveRead('phase2');
      await runConsecutiveRead('zone');
      await runConsecutiveRead('getById');

      // Repeated mutation mid-recovery signals onIncompleteRead / ZoneAggregationReadError.
      {
        await clearAll();
        const eid = 'mongo-consec-repeat-fail';
        await repo.upsertEvent(mkEv(eid, 'Repeat R1', nowMs - 30_000));
        await repo.upsertEvent(mkEv(eid, 'Repeat R2', nowMs - 20_000));
        await ClosureModel.updateOne({ eventId: eid }, { $set: { liveCommittedSeq: 1 } });
        await OutboxModel.updateOne({ outboxKey: `${eid}#2` }, { $set: { status: 'staging' } });
        await EventModel.updateOne(
          { eventId: eid },
          {
            $set: {
              committedSeq: 0,
              lastCommittedSnapshot: {
                eventId: eid,
                revisionSeq: 1,
                source: 'Cloudflare Radar',
                category: 'network',
                severity: 'high',
                title: 'Repeat R1',
                timestamp: recentDate,
                location: { lat: 32, lng: 53, label: 'Place-Repeat R1', region: 'me' },
                expiresAt: expiresDate,
              },
            },
          },
        );
        // Simulate rev 3 replacing snapshot during recovery read with uncommitted live rev 3.
        await EventModel.updateOne(
          { eventId: eid },
          {
            $set: {
              revisionSeq: 2,
              committedSeq: 0,
            },
          },
        );
        repos['GlobalEvent']!.find = async (f, o) => {
          if (
            (f as Record<string, unknown>)['eventId'] &&
            o?.projection?.['lastCommittedSnapshot.eventId'] === 1
          ) {
            await EventModel.updateOne(
              { eventId: eid },
              {
                $set: {
                  revisionSeq: 3,
                  committedSeq: 0,
                  lastCommittedSnapshot: {
                    eventId: eid,
                    revisionSeq: 2,
                    source: 'Cloudflare Radar',
                    category: 'network',
                    severity: 'high',
                    title: 'Repeat R2',
                    timestamp: recentDate,
                    location: { lat: 32, lng: 53, label: 'Place-Repeat R2', region: 'me' },
                    expiresAt: expiresDate,
                  },
                },
              },
            );
          }
          return origEvFind(f, o);
        };
        let incomplete = false;
        await repo.getRecentEvents({
          limit: 10,
          projectedOnly: true,
          onIncompleteRead: () => {
            incomplete = true;
          },
        });
        expect(incomplete).toBe(true);
        await EventModel.updateOne(
          { eventId: eid },
          {
            $set: {
              revisionSeq: 2,
              committedSeq: 0,
              lastCommittedSnapshot: {
                eventId: eid,
                revisionSeq: 1,
                source: 'Cloudflare Radar',
                category: 'network',
                severity: 'high',
                title: 'Repeat R1',
                timestamp: recentDate,
                location: { lat: 32, lng: 53, label: 'Place-Repeat R1', region: 'me' },
                expiresAt: expiresDate,
              },
            },
          },
        );
        await expect(
          repo.aggregateZoneActivity({
            cellDeg: 6,
            sinceMs: 24 * 3_600_000,
            recentMs: 6 * 3_600_000,
            throwOnReadError: true,
          }),
        ).rejects.toBeInstanceOf(ZoneAggregationReadError);
        restoreAll();
      }

      // 2. Abandoned open tip where T5's live write completes before abandonment rolls back watermark.
      for (const deleteLiveBeforeT3 of [false, true] as const) {
        await clearAll();
        const eid = deleteLiveBeforeT3
          ? 'mongo-open-tip-live-race-ttl'
          : 'mongo-open-tip-live-race';
        const t1 = nowMs - 100_000;
        const t3 = nowMs - 50_000;
        const t5 = nowMs - 10_000;
        const mkProv = (ms: number) => ({
          sourceTier: 'tier-1',
          observationType: 'sensor',
          observedAt: new Date(ms).toISOString(),
          ingestedAt: new Date(ms).toISOString(),
          degradedMode: false,
        });
        await repo.upsertEvent(mkEv(eid, 'Race T1', t1, { provenance: mkProv(t1) }));
        const writerDb = {
          registerModel: () => undefined,
          getRepository: (name: string) =>
            wrapModel(
              name === 'GlobalEvent'
                ? EventModel
                : name === 'GlobalEventClosure'
                  ? ClosureModel
                  : OutboxModel,
            ),
        };
        const repoWriter = new GlobalEventRepository(writerDb as never);
        await repoWriter.onModuleInit();
        const writerEv = (
          repoWriter as unknown as { repo: { updateMany: typeof origEvUpdateMany } }
        ).repo;
        const writerCl = (
          repoWriter as unknown as { closureRepo: { updateMany: typeof origClosureUpdateMany } }
        ).closureRepo;
        const origWUpd = writerEv.updateMany;
        const origWClUpd = writerCl.updateMany;
        let pausedBeforeWrite!: () => void;
        let releaseWrite!: () => void;
        const pWrite = new Promise<void>((r) => {
          pausedBeforeWrite = r;
        });
        const gWrite = new Promise<void>((r) => {
          releaseWrite = r;
        });
        let pausedOnce = false;
        writerEv.updateMany = async (f, u) => {
          if (!pausedOnce && (u as Record<string, unknown>)['revisionSeq'] === 2) {
            pausedOnce = true;
            pausedBeforeWrite();
            await gWrite;
          }
          return origWUpd(f, u);
        };
        writerCl.updateMany = async (f, u) => {
          if ((u as Record<string, unknown>)['liveCommittedSeq'] === 2) {
            throw new Error('crash after live write before commit');
          }
          return origWClUpd(f, u);
        };
        const w5 = repoWriter.upsertEvent(mkEv(eid, 'Race T5', t5, { provenance: mkProv(t5) }));
        await pWrite;

        const oldCreated = new Date(nowMs - 120_000);
        await OutboxModel.collection.updateOne(
          { outboxKey: `${eid}#2` },
          { $set: { createdAt: oldCreated } },
        );
        await ClosureModel.collection.updateOne(
          { eventId: eid },
          { $set: { contentPersistedAt: oldCreated } },
        );
        const out2 = await OutboxModel.findOne({ outboxKey: `${eid}#2` }).lean();
        let sawInitialT1 = false;
        repos['GlobalEvent']!.findOne = async (f, o) => {
          const hit = await origEvFindOne(f, o);
          if (!sawInitialT1 && (f as Record<string, unknown>)['eventId'] === eid) {
            sawInitialT1 = true;
            releaseWrite();
            await expect(w5).rejects.toThrow('crash after live write before commit');
          }
          return hit;
        };
        expect(await repo.reconcileStagingOutboxRow(eid, out2 as never)).toBe('abandoned');
        repos['GlobalEvent']!.findOne = origEvFindOne;
        const lcAfter = await ClosureModel.findOne({ eventId: eid }).lean();
        expect((lcAfter?.['ingestedAt'] as Date).getTime()).toBe(t1);
        expect((await repo.getEventById(eid))?.title).toBe('Race T1');

        if (deleteLiveBeforeT3) {
          await EventModel.deleteMany({ eventId: eid });
        }
        const resT3 = await repo.upsertEvent(
          mkEv(eid, deleteLiveBeforeT3 ? 'Race T3 TTL' : 'Race T3 Live', t3, {
            provenance: mkProv(t3),
          }),
        );
        expect(resT3.accepted).toBe(true);
        expect((await repo.getEventById(eid))?.title).toBe(
          deleteLiveBeforeT3 ? 'Race T3 TTL' : 'Race T3 Live',
        );
      }

      // 3. Coarse-abandonment fallbacks: valid counted in zone agg + projectedOnly; conflicting rejected everywhere.
      for (const mode of ['legacy', 'overflow-live2'] as const) {
        await clearAll();
        const eid = `mongo-coarse-fb-${mode}`;
        for (let r = 1; r <= 4; r += 1) {
          await repo.upsertEvent(mkEv(eid, `Coarse Rev ${r}`, nowMs - (100 - r) * 1_000));
        }
        const row1 = await OutboxModel.findOne({ outboxKey: `${eid}#1` }).lean();
        const row1Ev = row1!['event'] as Record<string, unknown>;
        const snap1Legacy = {
          seq: 1,
          fingerprint: row1!['fingerprint'],
          emitTs: row1!['emitTs'],
          event: row1Ev,
        };
        const validFbSnap = {
          eventId: eid,
          revisionSeq: 1,
          source: row1Ev['source'],
          category: row1Ev['category'],
          severity: row1Ev['severity'],
          title: row1Ev['title'],
          description: row1Ev['description'],
          timestamp: new Date(String(row1Ev['timestamp'])),
          ongoing:
            (row1Ev['metadata'] as Record<string, unknown> | undefined)?.['ongoing'] === true,
          location: row1Ev['location'],
          magnitude: row1Ev['magnitude'],
          metadata: row1Ev['metadata'],
          expiresAt: new Date(String(row1Ev['expiresAt'])),
        };
        await ClosureModel.updateOne(
          { eventId: eid },
          mode === 'legacy'
            ? {
                $set: {
                  foldPublishedSeq: 0,
                  lastAbandonedSeq: 3,
                  revisionSnapshots: [snap1Legacy],
                },
                $unset: {
                  abandonedSeqs: '',
                  abandonedSeqsOverflowThroughSeq: '',
                  liveCommittedSeq: '',
                },
              }
            : {
                $set: {
                  liveCommittedSeq: 2,
                  foldPublishedSeq: 0,
                  abandonedSeqsOverflowThroughSeq: 3,
                  abandonedSeqs: [],
                  lastAbandonedSeq: 3,
                  revisionSnapshots: [snap1Legacy],
                },
              },
        );
        await OutboxModel.deleteMany({ eventId: eid });
        await EventModel.updateOne(
          { eventId: eid },
          { $set: { revisionSeq: 4, committedSeq: 0, lastCommittedSnapshot: validFbSnap } },
        );

        const zonesOk = await repo.aggregateZoneActivity({
          cellDeg: 6,
          sinceMs: 24 * 3_600_000,
          recentMs: 6 * 3_600_000,
          throwOnReadError: true,
        });
        expect(zonesOk.reduce((s, z) => s + z.recent + z.prior, 0)).toBe(1);
        const projOk = await repo.getRecentEvents({ limit: 10, projectedOnly: true });
        expect(projOk.map((e) => e.title)).toEqual(['Coarse Rev 1']);

        // Tamper snapshot title -> must be rejected across ALL read paths including projectedOnly.
        await EventModel.updateOne(
          { eventId: eid },
          { $set: { 'lastCommittedSnapshot.title': 'conflict' } },
        );
        expect(await repo.getEventById(eid)).toBeNull();
        expect(await repo.getRecentEvents({ limit: 10 })).toEqual([]);
        expect(await repo.getRecentEvents({ limit: 10, projectedOnly: true })).toEqual([]);
        const zonesBad = await repo.aggregateZoneActivity({
          cellDeg: 6,
          sinceMs: 24 * 3_600_000,
          recentMs: 6 * 3_600_000,
          throwOnReadError: true,
        });
        expect(zonesBad.reduce((s, z) => s + z.recent + z.prior, 0)).toBe(0);
      }

      // 4. Staging promotion CAS rejects payload+fingerprint replacement and payload-only replacement.
      {
        await clearAll();
        const eid = 'mongo-stage-cas-bind';
        await repo.upsertEvent(mkEv(eid, 'Cas Rev 1', nowMs - 20_000));
        await repo.upsertEvent(mkEv(eid, 'Cas Rev 2', nowMs - 10_000));
        const r1 = await OutboxModel.findOne({ outboxKey: `${eid}#1` }).lean();
        const r2 = await OutboxModel.findOne({ outboxKey: `${eid}#2` }).lean();
        const snap1 = {
          seq: 1,
          fingerprint: r1!['fingerprint'],
          emitTs: r1!['emitTs'],
          event: r1!['event'],
        };
        await ClosureModel.updateOne(
          { eventId: eid },
          {
            $set: {
              liveCommittedSeq: 2,
              abandonedSeqsOverflowThroughSeq: 1,
              abandonedSeqs: [],
              lastAbandonedSeq: 1,
              revisionSnapshots: [snap1],
            },
          },
        );
        await OutboxModel.updateOne({ outboxKey: `${eid}#1` }, { $set: { status: 'staging' } });
        const retained = await OutboxModel.findOne({ outboxKey: `${eid}#1` }).lean();

        // Replace BOTH payload and fingerprint in DB with rev 2's valid payload.
        await OutboxModel.updateOne(
          { outboxKey: `${eid}#1` },
          { $set: { fingerprint: r2!['fingerprint'], event: r2!['event'] } },
        );
        expect(await repo.reconcileStagingOutboxRow(eid, retained as never)).toBe('in_flight');
        expect((await OutboxModel.findOne({ outboxKey: `${eid}#1` }).lean())?.['status']).toBe(
          'staging',
        );

        // Replace ONLY payload (keep original matching fingerprint).
        await OutboxModel.updateOne(
          { outboxKey: `${eid}#1` },
          { $set: { fingerprint: r1!['fingerprint'], event: r2!['event'] } },
        );
        expect(await repo.reconcileStagingOutboxRow(eid, retained as never)).toBe('in_flight');
        expect((await OutboxModel.findOne({ outboxKey: `${eid}#1` }).lean())?.['status']).toBe(
          'staging',
        );
      }

      // 5. Superseded writer vs outbox sweep commit race (update crash + first-write crash + error propagation).
      for (const path of ['update', 'first_write'] as const) {
        await clearAll();
        const eid = `mongo-superseded-race-${path}`;
        const makePeer = () =>
          new GlobalEventRepository({
            registerModel: () => undefined,
            getRepository: (name: string) =>
              wrapModel(
                name === 'GlobalEvent'
                  ? EventModel
                  : name === 'GlobalEventClosure'
                    ? ClosureModel
                    : OutboxModel,
              ),
          } as never);
        const repoA = makePeer();
        const repoB = makePeer();
        await repoA.onModuleInit();
        await repoB.onModuleInit();
        if (path === 'update') {
          await repoA.upsertEvent(mkEv(eid, 'Base V1', nowMs - 30_000));
        }
        const targetSeq = path === 'update' ? 2 : 1;
        const aTitle = path === 'update' ? 'Writer A V2' : 'Writer A V1';
        const bTitle = path === 'update' ? 'Writer B V3' : 'Writer B V2';
        void bTitle;
        let aPaused!: () => void;
        let aRelease!: () => void;
        const pA = new Promise<void>((r) => {
          aPaused = r;
        });
        const gA = new Promise<void>((r) => {
          aRelease = r;
        });
        const aCl = (
          repoA as unknown as {
            closureRepo: { updateMany: typeof origClosureUpdateMany };
          }
        ).closureRepo;
        const origAClosureUpdateMany = aCl.updateMany;
        let pausedOnce = false;
        aCl.updateMany = async (f, u) => {
          if (!pausedOnce && (u as Record<string, unknown>)['liveCommittedSeq'] === targetSeq) {
            pausedOnce = true;
            aPaused();
            await gA;
          }
          return origAClosureUpdateMany(f, u);
        };
        const origClaimAbandon = (
          repoA as unknown as {
            claimDurableAbandonment: (
              eventId: string,
              seq: number,
            ) => Promise<'claimed' | 'already_abandoned' | 'committed'>;
          }
        ).claimDurableAbandonment.bind(repoA);
        let sweepRan = false;
        (
          repoA as unknown as {
            claimDurableAbandonment: (
              eventId: string,
              seq: number,
            ) => Promise<'claimed' | 'already_abandoned' | 'committed'>;
          }
        ).claimDurableAbandonment = async (eventId, seq) => {
          if (!sweepRan && eventId === eid && seq === targetSeq) {
            sweepRan = true;
            const stagedRow = await OutboxModel.findOne({
              outboxKey: `${eid}#${targetSeq}`,
            }).lean();
            expect(await repoB.reconcileStagingOutboxRow(eid, stagedRow as never)).toBe(
              'committed',
            );
          }
          return origClaimAbandon(eventId, seq);
        };
        const writeA = repoA.upsertEvent(mkEv(eid, aTitle, nowMs - 20_000));
        await pA;

        // Instance B has allocated targetSeq + 1 while targetSeq is still uncommitted (liveCommittedSeq < targetSeq).
        await ClosureModel.updateOne(
          { eventId: eid },
          { $set: { revisionSeq: targetSeq + 1, hasUncommittedTip: true } },
        );

        aRelease();
        const resA = await writeA;
        expect(sweepRan).toBe(true);
        expect(resA.accepted).toBe(true);
        const liveAfter = await EventModel.findOne({ eventId: eid }).lean();
        expect(liveAfter).toBeTruthy();
        expect((await repo.getEventById(eid))?.title).toBe(aTitle);
        aCl.updateMany = origAClosureUpdateMany;
      }

      // Unknown abandonment error must propagate and NEVER delete the live document.
      {
        await clearAll();
        const eid = 'mongo-abandon-err-prop';
        const makePeer = () =>
          new GlobalEventRepository({
            registerModel: () => undefined,
            getRepository: (name: string) =>
              wrapModel(
                name === 'GlobalEvent'
                  ? EventModel
                  : name === 'GlobalEventClosure'
                    ? ClosureModel
                    : OutboxModel,
              ),
          } as never);
        const repoA = makePeer();
        const repoB = makePeer();
        await repoA.onModuleInit();
        await repoB.onModuleInit();
        let paused!: () => void;
        let release!: () => void;
        const p = new Promise<void>((r) => {
          paused = r;
        });
        const g = new Promise<void>((r) => {
          release = r;
        });
        const aCl = (
          repoA as unknown as {
            closureRepo: { updateMany: typeof origClosureUpdateMany };
          }
        ).closureRepo;
        const origAClosureUpdateMany = aCl.updateMany;
        let pausedOnce = false;
        aCl.updateMany = async (f, u) => {
          if (!pausedOnce && (u as Record<string, unknown>)['liveCommittedSeq'] === 1) {
            pausedOnce = true;
            paused();
            await g;
          }
          return origAClosureUpdateMany(f, u);
        };
        (
          repoA as unknown as {
            claimDurableAbandonment: () => Promise<never>;
          }
        ).claimDurableAbandonment = async () => {
          throw new Error('simulated abandon ledger outage');
        };
        const writeA = repoA.upsertEvent(mkEv(eid, 'Keep Me V1', nowMs - 20_000));
        await p;
        await ClosureModel.updateOne(
          { eventId: eid },
          { $set: { revisionSeq: 2, hasUncommittedTip: true } },
        );
        release();
        await expect(writeA).rejects.toThrow('simulated abandon ledger outage');
        expect(await EventModel.exists({ eventId: eid })).toBeTruthy();
        aCl.updateMany = origAClosureUpdateMany;
      }

      // 6. Forced reallocation keeps allocatedByThisCallSeq synchronized on update and create paths.
      {
        const makePeer = () =>
          new GlobalEventRepository({
            registerModel: () => undefined,
            getRepository: (name: string) =>
              wrapModel(
                name === 'GlobalEvent'
                  ? EventModel
                  : name === 'GlobalEventClosure'
                    ? ClosureModel
                    : OutboxModel,
              ),
          } as never);

        // Mode A (update path): writer allocates seq 2, abandons & reallocates seq 3, misses live CAS once (live already mirrored at seq 3), retries -> accepted at seq 3 (NOT dropped or bumped to 4).
        await clearAll();
        const eidA = 'mongo-realloc-mode-a';
        const peerA = makePeer();
        await peerA.onModuleInit();
        await peerA.upsertEvent(mkEv(eidA, 'ModeA V1', nowMs - 60_000));
        await peerA.upsertEvent(mkEv(eidA, 'ModeA V2', nowMs - 50_000));
        await ClosureModel.updateOne(
          { eventId: eidA },
          {
            $set: {
              liveCommittedSeq: 1,
              abandonedSeqs: [2],
              lastAbandonedSeq: 2,
              abandonedCount: 1,
            },
          },
        );
        await OutboxModel.updateOne({ outboxKey: `${eidA}#2` }, { $set: { status: 'staging' } });
        const peerAEv = (
          peerA as unknown as {
            repo: { updateMany: typeof origEvUpdateMany };
          }
        ).repo;
        const origAUpd = peerAEv.updateMany;
        let missedOnce = false;
        peerAEv.updateMany = async (f, u) => {
          if (!missedOnce && (u as Record<string, unknown>)['revisionSeq'] === 3) {
            missedOnce = true;
            // Simulate a lost ack / peer mirror that already wrote our seq 3 payload to live.
            await EventModel.updateOne(
              { eventId: eidA },
              { $set: { ...(u as Record<string, unknown>) } },
            );
            return 0;
          }
          return origAUpd(f, u);
        };
        const resA = await peerA.upsertEvent(mkEv(eidA, 'ModeA V3 Newest', nowMs - 10_000));
        peerAEv.updateMany = origAUpd;
        expect(missedOnce).toBe(true);
        expect(resA.accepted).toBe(true);
        expect(resA.revisionSeq).toBe(3);
        const ledgerA = await ClosureModel.findOne({ eventId: eidA }).lean();
        expect(ledgerA?.['revisionSeq']).toBe(3);
        expect(ledgerA?.['liveCommittedSeq']).toBe(3);
        expect((await OutboxModel.findOne({ outboxKey: `${eidA}#2` }).lean())?.['status']).toBe(
          'abandoned',
        );
        expect((await OutboxModel.findOne({ outboxKey: `${eidA}#3` }).lean())?.['status']).toBe(
          'committed',
        );
        expect((await repo.getEventById(eidA))?.title).toBe('ModeA V3 Newest');

        // Mode B (create path): first-sight writer allocates seq 1, loses & reallocates seq 2; sweeper commits seq 2 while competitor bumps tip to seq 3 -> seq 2 stays committed (live doc not deleted).
        await clearAll();
        const eidB = 'mongo-realloc-mode-b';
        const peerB = makePeer();
        await peerB.onModuleInit();
        const peerBCl = (
          peerB as unknown as {
            closureRepo: { updateMany: typeof origClosureUpdateMany };
          }
        ).closureRepo;
        const origBClUpd = peerBCl.updateMany;
        let forcedOnce = false;
        let bumpedTip = false;
        peerBCl.updateMany = async (f, u) => {
          const rec = u as Record<string, unknown>;
          if (!forcedOnce && rec['liveCommittedSeq'] === 1) {
            forcedOnce = true;
            await ClosureModel.updateOne(
              { eventId: eidB },
              {
                $set: {
                  revisionSeq: 1,
                  abandonedSeqs: [1],
                  lastAbandonedSeq: 1,
                  abandonedCount: 1,
                },
              },
            );
            await OutboxModel.updateOne(
              { outboxKey: `${eidB}#1` },
              { $set: { status: 'abandoned' } },
            );
            return 0;
          }
          if (!bumpedTip && rec['liveCommittedSeq'] === 2) {
            bumpedTip = true;
            // Sweeper durably commits seq 2 while competitor advances tip to seq 3.
            await OutboxModel.updateOne(
              { outboxKey: `${eidB}#2` },
              { $set: { status: 'committed' } },
            );
            await ClosureModel.updateOne(
              { eventId: eidB },
              { $set: { revisionSeq: 3, liveCommittedSeq: 2, hasUncommittedTip: true } },
            );
            return 0;
          }
          return origBClUpd(f, u);
        };
        const resB = await peerB.upsertEvent(mkEv(eidB, 'ModeB First Sight', nowMs - 10_000));
        peerBCl.updateMany = origBClUpd;
        expect(forcedOnce).toBe(true);
        expect(bumpedTip).toBe(true);
        expect(resB.accepted).toBe(true);
        expect(resB.revisionSeq).toBe(2);
        const ledgerB = await ClosureModel.findOne({ eventId: eidB }).lean();
        const liveB = await EventModel.findOne({ eventId: eidB }).lean();
        expect(ledgerB?.['revisionSeq']).toBe(3);
        expect(ledgerB?.['hasUncommittedTip']).toBe(true);
        expect(ledgerB?.['liveCommittedSeq']).toBe(2);
        expect(liveB?.['revisionSeq']).toBe(2);
        expect((await OutboxModel.findOne({ outboxKey: `${eidB}#1` }).lean())?.['status']).toBe(
          'abandoned',
        );
        expect((await OutboxModel.findOne({ outboxKey: `${eidB}#2` }).lean())?.['status']).toBe(
          'committed',
        );
        expect((await repo.getEventById(eidB))?.title).toBe('ModeB First Sight');
      }

      // 7. Peer abandonment window: abandonment occurs AFTER baseline resolution (inside markRevisionLiveCommitted).
      {
        await clearAll();
        const eid = 'mongo-peer-abandon-window';
        await repo.upsertEvent(mkEv(eid, 'PeerWin V1', nowMs - 40_000));
        await repo.upsertEvent(mkEv(eid, 'PeerWin V2', nowMs - 30_000));
        await ClosureModel.updateOne(
          { eventId: eid },
          {
            $set: {
              revisionSeq: 2,
              liveCommittedSeq: 1,
              abandonedSeqs: [],
              lastAbandonedSeq: 0,
              abandonedCount: 0,
            },
          },
        );
        await OutboxModel.updateOne({ outboxKey: `${eid}#2` }, { $set: { status: 'staging' } });
        const peerWin = new GlobalEventRepository({
          registerModel: () => undefined,
          getRepository: (name: string) =>
            wrapModel(
              name === 'GlobalEvent'
                ? EventModel
                : name === 'GlobalEventClosure'
                  ? ClosureModel
                  : OutboxModel,
            ),
        } as never);
        await peerWin.onModuleInit();
        const origMark = (
          peerWin as unknown as {
            markRevisionLiveCommitted: (
              e: string,
              s: number,
              o?: Record<string, unknown>,
            ) => Promise<string>;
          }
        ).markRevisionLiveCommitted.bind(peerWin);
        let markHookFired = false;
        (
          peerWin as unknown as {
            markRevisionLiveCommitted: (
              e: string,
              s: number,
              o?: Record<string, unknown>,
            ) => Promise<string>;
          }
        ).markRevisionLiveCommitted = async (e, s, o) => {
          if (!markHookFired && e === eid && s === 2) {
            markHookFired = true;
            await ClosureModel.updateOne(
              { eventId: eid },
              { $set: { abandonedSeqs: [2], lastAbandonedSeq: 2, abandonedCount: 1 } },
            );
          }
          return origMark(e, s, o);
        };
        const res = await peerWin.upsertEvent(mkEv(eid, 'PeerWin V3', nowMs - 10_000));
        expect(markHookFired).toBe(true);
        expect(res.accepted).toBe(true);
        expect(res.revisionSeq).toBe(3);
        const ledgerWin = await ClosureModel.findOne({ eventId: eid }).lean();
        expect(ledgerWin?.['liveCommittedSeq']).toBe(3);
        expect((await OutboxModel.findOne({ outboxKey: `${eid}#2` }).lean())?.['status']).toBe(
          'abandoned',
        );
        expect((await OutboxModel.findOne({ outboxKey: `${eid}#3` }).lean())?.['status']).toBe(
          'committed',
        );
        expect((await repo.getEventById(eid))?.title).toBe('PeerWin V3');
      }

      // 8. Staging promotion CAS binds stageOutboxRow & ensureCommittedStagingOutboxPromoted and handles Decimal128 / integer-like metadata keys / tampered non-object location.
      {
        const makePeer = () =>
          new GlobalEventRepository({
            registerModel: () => undefined,
            getRepository: (name: string) =>
              wrapModel(
                name === 'GlobalEvent'
                  ? EventModel
                  : name === 'GlobalEventClosure'
                    ? ClosureModel
                    : OutboxModel,
              ),
          } as never);

        // 8a. stageOutboxRow(..., 'committed') rejects title mutation between validation and updateMany.
        await clearAll();
        const eidStage = 'mongo-stage-outbox-cas';
        await repo.upsertEvent(mkEv(eidStage, 'Stage Orig', nowMs - 20_000));
        await OutboxModel.updateOne(
          { outboxKey: `${eidStage}#1` },
          { $set: { status: 'staging' } },
        );
        const rStage1 = await OutboxModel.findOne({ outboxKey: `${eidStage}#1` }).lean();
        const peerStage = makePeer();
        await peerStage.onModuleInit();
        const peerStageOut = (
          peerStage as unknown as {
            outboxRepo: {
              findOne: (
                f: Record<string, unknown>,
                o?: Record<string, unknown>,
              ) => Promise<unknown>;
            };
          }
        ).outboxRepo;
        const origSFindOne = peerStageOut.findOne;
        let mutatedStageOnce = false;
        peerStageOut.findOne = async (f, o) => {
          const hit = await origSFindOne(f, o);
          if (
            !mutatedStageOnce &&
            (f as Record<string, unknown>)['outboxKey'] === `${eidStage}#1`
          ) {
            mutatedStageOnce = true;
            await OutboxModel.updateOne(
              { outboxKey: `${eidStage}#1` },
              { $set: { 'event.title': 'Tampered Stage Title' } },
            );
          }
          return hit;
        };
        const stageEv = mkEv(eidStage, 'Stage Orig', nowMs - 20_000);
        const stageDoc = await EventModel.findOne({ eventId: eidStage }).lean();
        await expect(
          (
            peerStage as unknown as {
              stageOutboxRow: (
                e: unknown,
                d: unknown,
                s: number,
                fp: string,
                ing: number | null,
                st: 'staging' | 'committed',
              ) => Promise<void>;
            }
          ).stageOutboxRow(
            stageEv,
            stageDoc,
            1,
            String(rStage1!['fingerprint']),
            nowMs - 20_000,
            'committed',
          ),
        ).rejects.toThrow(/Failed to establish committed outbox row/);
        expect((await OutboxModel.findOne({ outboxKey: `${eidStage}#1` }).lean())?.['status']).toBe(
          'staging',
        );

        // 8b. ensureCommittedStagingOutboxPromoted rejects post-validation mutation (expectedFp defined AND undefined) and rejects corrupt preRow when expectedFp is undefined.
        for (const withExpectedFp of [true, false] as const) {
          await clearAll();
          const eidEns = `mongo-ensure-cas-${withExpectedFp ? 'fp' : 'nofp'}`;
          await repo.upsertEvent(mkEv(eidEns, 'Ensure Orig', nowMs - 20_000));
          if (!withExpectedFp) {
            await repo.upsertEvent(mkEv(eidEns, 'Ensure Rev2', nowMs - 10_000));
          }
          await OutboxModel.updateOne(
            { outboxKey: `${eidEns}#1` },
            { $set: { status: 'staging' } },
          );
          const ledgerEns = await ClosureModel.findOne({ eventId: eidEns }).lean();
          const peerEns = makePeer();
          await peerEns.onModuleInit();
          const peerEnsOut = (
            peerEns as unknown as {
              outboxRepo: {
                findOne: (
                  f: Record<string, unknown>,
                  o?: Record<string, unknown>,
                ) => Promise<unknown>;
              };
            }
          ).outboxRepo;
          const origEFindOne = peerEnsOut.findOne;
          let mutatedEnsOnce = false;
          peerEnsOut.findOne = async (f, o) => {
            const hit = await origEFindOne(f, o);
            if (!mutatedEnsOnce && (f as Record<string, unknown>)['outboxKey'] === `${eidEns}#1`) {
              mutatedEnsOnce = true;
              await OutboxModel.updateOne(
                { outboxKey: `${eidEns}#1` },
                { $set: { 'event.title': 'Tampered Ensure Title' } },
              );
            }
            return hit;
          };
          await expect(
            (
              peerEns as unknown as {
                ensureCommittedStagingOutboxPromoted: (
                  eid: string,
                  seq: number,
                  l: unknown,
                ) => Promise<void>;
              }
            ).ensureCommittedStagingOutboxPromoted(eidEns, 1, ledgerEns),
          ).rejects.toThrow(/Cannot advance post-TTL event/);
          expect((await OutboxModel.findOne({ outboxKey: `${eidEns}#1` }).lean())?.['status']).toBe(
            'staging',
          );
        }
        // Corrupt preRow when expectedFp is undefined must fail before updateMany.
        await expect(
          (
            repo as unknown as {
              ensureCommittedStagingOutboxPromoted: (
                eid: string,
                seq: number,
                l: unknown,
              ) => Promise<void>;
            }
          ).ensureCommittedStagingOutboxPromoted(
            'mongo-ensure-cas-nofp',
            1,
            await ClosureModel.findOne({ eventId: 'mongo-ensure-cas-nofp' }).lean(),
          ),
        ).rejects.toThrow(/Cannot advance post-TTL event/);

        // 8c. Decimal128('32') numeric substitution on event.location.lat rejected; non-object location fails cleanly without Mongo execution error.
        await clearAll();
        const eidDec = 'mongo-decimal-cas';
        await repo.upsertEvent(mkEv(eidDec, 'Dec Orig', nowMs - 20_000));
        await OutboxModel.updateOne({ outboxKey: `${eidDec}#1` }, { $set: { status: 'staging' } });
        const retainedDec = await OutboxModel.findOne({ outboxKey: `${eidDec}#1` }).lean();
        await OutboxModel.collection.updateOne(
          { outboxKey: `${eidDec}#1` },
          { $set: { 'event.location.lat': mongoose.mongo.Decimal128.fromString('32') } },
        );
        expect(await repo.reconcileStagingOutboxRow(eidDec, retainedDec as never)).toBe(
          'in_flight',
        );
        expect((await OutboxModel.findOne({ outboxKey: `${eidDec}#1` }).lean())?.['status']).toBe(
          'staging',
        );
        await OutboxModel.collection.updateOne(
          { outboxKey: `${eidDec}#1` },
          { $set: { 'event.location': 'bad' } },
        );
        expect(await repo.reconcileStagingOutboxRow(eidDec, retainedDec as never)).toBe(
          'in_flight',
        );
        expect((await OutboxModel.findOne({ outboxKey: `${eidDec}#1` }).lean())?.['status']).toBe(
          'staging',
        );

        // 8d. Valid staging row with integer-like metadata keys in non-JS BSON key order (nested + >25 flat keys) promotes on first attempt, while Decimal128 inside >25 flat keys is rejected.
        await clearAll();
        const eidKeys = 'mongo-int-keys-cas';
        const flatMeta: Record<string, unknown> = { z: 'first', '123': 42, a: 'last' };
        for (let i = 0; i < 26; i += 1) {
          flatMeta[`k${i}`] = i % 2 === 0 ? `v${i}` : i;
        }
        await repo.upsertEvent(
          mkEv(eidKeys, 'IntKeys Orig', nowMs - 20_000, {
            metadata: { nested: { beta: 1, '0': 'zero' }, ...flatMeta },
          }),
        );
        const origKeyRow = await OutboxModel.findOne({ outboxKey: `${eidKeys}#1` }).lean();
        const origEvObj = origKeyRow!['event'] as Record<string, unknown>;
        const reorderedMeta = new Map<string, unknown>([
          ['z', 'first'],
          ['a', 'last'],
          ['123', 42],
          [
            'nested',
            new Map<string, unknown>([
              ['beta', 1],
              ['0', 'zero'],
            ]),
          ],
        ]);
        for (let i = 0; i < 26; i += 1) {
          reorderedMeta.set(`k${i}`, i % 2 === 0 ? `v${i}` : i);
        }
        await OutboxModel.collection.updateOne(
          { outboxKey: `${eidKeys}#1` },
          {
            $set: {
              status: 'staging',
              event: { ...origEvObj, metadata: reorderedMeta },
            },
          },
        );
        const loadedKeyRow = await OutboxModel.findOne({ outboxKey: `${eidKeys}#1` }).lean();
        expect(await repo.reconcileStagingOutboxRow(eidKeys, loadedKeyRow as never)).toBe(
          'committed',
        );
        expect((await OutboxModel.findOne({ outboxKey: `${eidKeys}#1` }).lean())?.['status']).toBe(
          'committed',
        );

        // Flat >25-key object: valid promotion succeeds; Decimal128 substitution rejected.
        await clearAll();
        const eidFlat = 'mongo-flat-meta-cas';
        await repo.upsertEvent(
          mkEv(eidFlat, 'FlatMeta Orig', nowMs - 20_000, { metadata: flatMeta }),
        );
        await OutboxModel.updateOne({ outboxKey: `${eidFlat}#1` }, { $set: { status: 'staging' } });
        const flatRetained = await OutboxModel.findOne({ outboxKey: `${eidFlat}#1` }).lean();
        await OutboxModel.collection.updateOne(
          { outboxKey: `${eidFlat}#1` },
          { $set: { 'event.metadata.123': mongoose.mongo.Decimal128.fromString('42') } },
        );
        expect(await repo.reconcileStagingOutboxRow(eidFlat, flatRetained as never)).toBe(
          'in_flight',
        );
        await OutboxModel.collection.updateOne(
          { outboxKey: `${eidFlat}#1` },
          { $set: { 'event.metadata.123': 42 } },
        );
        expect(await repo.reconcileStagingOutboxRow(eidFlat, flatRetained as never)).toBe(
          'committed',
        );
      }

      // 9. Coarse verification snapshot clearance recovers committed rev 4 (or signals incomplete/error when replaced by uncommitted rev 5), and lifecycle/expiry drift is rejected.
      for (const mode of ['legacy', 'overflow-live2'] as const) {
        await clearAll();
        const eid = `mongo-coarse-clear-${mode}`;
        for (let r = 1; r <= 4; r += 1) {
          await repo.upsertEvent(mkEv(eid, `CoarseClr Rev ${r}`, nowMs - (100 - r) * 1_000));
        }
        const row1 = await OutboxModel.findOne({ outboxKey: `${eid}#1` }).lean();
        const row1Ev = row1!['event'] as Record<string, unknown>;
        const snap1Legacy = {
          seq: 1,
          fingerprint: row1!['fingerprint'],
          emitTs: row1!['emitTs'],
          event: row1Ev,
        };
        const validFbSnap = {
          eventId: eid,
          revisionSeq: 1,
          source: row1Ev['source'],
          category: row1Ev['category'],
          severity: row1Ev['severity'],
          title: row1Ev['title'],
          description: row1Ev['description'],
          timestamp: new Date(String(row1Ev['timestamp'])),
          ongoing:
            (row1Ev['metadata'] as Record<string, unknown> | undefined)?.['ongoing'] === true,
          ongoingUntil: null,
          location: row1Ev['location'],
          magnitude: row1Ev['magnitude'],
          metadata: row1Ev['metadata'],
          expiresAt: new Date(String(row1Ev['expiresAt'])),
        };
        const resetFixture = async () => {
          await ClosureModel.updateOne(
            { eventId: eid },
            mode === 'legacy'
              ? {
                  $set: {
                    revisionSeq: 4,
                    foldPublishedSeq: 0,
                    lastAbandonedSeq: 3,
                    revisionSnapshots: [snap1Legacy],
                  },
                  $unset: {
                    abandonedSeqs: '',
                    abandonedSeqsOverflowThroughSeq: '',
                    liveCommittedSeq: '',
                  },
                }
              : {
                  $set: {
                    revisionSeq: 4,
                    liveCommittedSeq: 2,
                    foldPublishedSeq: 0,
                    abandonedSeqsOverflowThroughSeq: 3,
                    abandonedSeqs: [],
                    lastAbandonedSeq: 3,
                    revisionSnapshots: [snap1Legacy],
                  },
                },
          );
          await OutboxModel.updateOne({ outboxKey: `${eid}#4` }, { $set: { status: 'staging' } });
          await EventModel.updateOne(
            { eventId: eid },
            { $set: { revisionSeq: 4, committedSeq: 0, lastCommittedSnapshot: validFbSnap } },
          );
        };
        const installClearHook = (commitRev4: boolean): (() => boolean) => {
          let clearedOnce = false;
          const maybeClear = async () => {
            if (clearedOnce) return;
            clearedOnce = true;
            if (commitRev4) {
              await OutboxModel.updateOne(
                { outboxKey: `${eid}#4` },
                { $set: { status: 'committed' } },
              );
              await ClosureModel.updateOne({ eventId: eid }, { $set: { liveCommittedSeq: 4 } });
              await EventModel.updateOne(
                { eventId: eid },
                { $set: { committedSeq: 4, lastCommittedSnapshot: null } },
              );
            } else {
              await EventModel.updateOne(
                { eventId: eid },
                { $set: { revisionSeq: 5, committedSeq: 0, lastCommittedSnapshot: null } },
              );
              await ClosureModel.updateOne(
                { eventId: eid },
                { $set: { revisionSeq: 5, hasUncommittedTip: true } },
              );
            }
          };
          repos['GlobalEvent']!.aggregate = async (pipe, opts) => {
            const isCoarseLoad =
              Array.isArray(pipe) &&
              pipe.some(
                (st) =>
                  (
                    (st as Record<string, unknown>)?.['$match'] as
                      | Record<string, unknown>
                      | undefined
                  )?.['eventId'] === eid,
              ) &&
              pipe.some((st) => {
                const p = (st as Record<string, unknown>)?.['$project'] as
                  | Record<string, unknown>
                  | undefined;
                const lcs = p?.['lastCommittedSnapshot'];
                return Boolean(
                  lcs && typeof lcs === 'object' && '$cond' in (lcs as Record<string, unknown>),
                );
              });
            if (isCoarseLoad) {
              await maybeClear();
            }
            return origEvAggregate(pipe, opts);
          };
          repos['GlobalEvent']!.findOne = async (f, o) => {
            if (
              (f as Record<string, unknown>)['eventId'] === eid &&
              o?.projection?.['lastCommittedSnapshot'] === 1
            ) {
              await maybeClear();
            }
            return origEvFindOne(f, o);
          };
          return () => clearedOnce;
        };

        // 9a. Committed rev 4 + cleared snapshot recovers in zone agg, projectedOnly, and hydrated.
        await resetFixture();
        let didClear = installClearHook(true);
        const zOk = await repo.aggregateZoneActivity({
          cellDeg: 6,
          sinceMs: 24 * 3_600_000,
          recentMs: 6 * 3_600_000,
          throwOnReadError: true,
        });
        expect(didClear()).toBe(true);
        expect(zOk.reduce((s, z) => s + z.recent + z.prior, 0)).toBe(1);
        restoreAll();

        await resetFixture();
        didClear = installClearHook(true);
        let incProj = false;
        const pOk = await repo.getRecentEvents({
          limit: 10,
          projectedOnly: true,
          onIncompleteRead: () => {
            incProj = true;
          },
        });
        expect(didClear()).toBe(true);
        expect(incProj).toBe(false);
        expect(pOk.map((e) => e.title)).toEqual(['CoarseClr Rev 4']);
        restoreAll();

        await resetFixture();
        didClear = installClearHook(true);
        let incHyd = false;
        const hOk = await repo.getRecentEvents({
          limit: 10,
          onIncompleteRead: () => {
            incHyd = true;
          },
        });
        expect(didClear()).toBe(true);
        expect(incHyd).toBe(false);
        expect(hOk.map((e) => e.title)).toEqual(['CoarseClr Rev 4']);
        restoreAll();

        // 9b. Uncommitted rev 5 + cleared snapshot throws ZoneAggregationReadError and signals onIncompleteRead.
        await resetFixture();
        didClear = installClearHook(false);
        await expect(
          repo.aggregateZoneActivity({
            cellDeg: 6,
            sinceMs: 24 * 3_600_000,
            recentMs: 6 * 3_600_000,
            throwOnReadError: true,
          }),
        ).rejects.toBeInstanceOf(ZoneAggregationReadError);
        expect(didClear()).toBe(true);
        restoreAll();

        await resetFixture();
        didClear = installClearHook(false);
        let incFail = false;
        await repo.getRecentEvents({
          limit: 10,
          projectedOnly: true,
          onIncompleteRead: () => {
            incFail = true;
          },
        });
        expect(didClear()).toBe(true);
        expect(incFail).toBe(true);
        restoreAll();

        // 9c. Stale projected expiresAt drift rejected by matchesProjectedFallbackSnapshot.
        await resetFixture();
        let mutatedExpOnce = false;
        repos['GlobalEvent']!.aggregate = async (pipe, opts) => {
          const isCoarseLoad =
            Array.isArray(pipe) &&
            pipe.some(
              (st) =>
                (
                  (st as Record<string, unknown>)?.['$match'] as Record<string, unknown> | undefined
                )?.['eventId'] === eid,
            ) &&
            pipe.some((st) => {
              const p = (st as Record<string, unknown>)?.['$project'] as
                | Record<string, unknown>
                | undefined;
              const lcs = p?.['lastCommittedSnapshot'];
              return Boolean(
                lcs && typeof lcs === 'object' && '$cond' in (lcs as Record<string, unknown>),
              );
            });
          if (!mutatedExpOnce && isCoarseLoad) {
            mutatedExpOnce = true;
            await EventModel.updateOne(
              { eventId: eid },
              {
                $set: {
                  'lastCommittedSnapshot.expiresAt': new Date(
                    validFbSnap.expiresAt.getTime() + 5_000,
                  ),
                },
              },
            );
          }
          return origEvAggregate(pipe, opts);
        };
        let incDrift9c = false;
        const drifted = await repo.getRecentEvents({
          limit: 10,
          projectedOnly: true,
          onIncompleteRead: () => {
            incDrift9c = true;
          },
        });
        expect(mutatedExpOnce).toBe(true);
        expect(incDrift9c).toBe(false);
        expect(drifted).toHaveLength(1);
        expect(Date.parse(String(drifted[0]!.expiresAt))).toBe(
          validFbSnap.expiresAt.getTime() + 5_000,
        );
        restoreAll();
      }

      // 10. Phase 2 recoverClearedFallbackLiveDoc precharges rejected/mismatched snapshots against maxHydratedBytes.
      {
        await clearAll();
        const pad = 'x'.repeat(3000);
        for (let i = 0; i < 6; i += 1) {
          const eid = `mongo-budget-precharge-${i}`;
          await repo.upsertEvent(
            mkEv(eid, `Budget R1 ${i}`, nowMs - (60 - i) * 1_000, { description: pad }),
          );
          const docR1 = await EventModel.findOne({ eventId: eid }).lean();
          const snapR1 = (
            repo as unknown as {
              buildLastCommittedLiveSnapshot: (d: unknown, s: number) => Record<string, unknown>;
            }
          ).buildLastCommittedLiveSnapshot(docR1, 1);
          const snapBytes = (
            repo as unknown as {
              measureSnapshotPayloadBytes: (s: Record<string, unknown>) => number;
            }
          ).measureSnapshotPayloadBytes(snapR1);
          await repo.upsertEvent(
            mkEv(eid, `Budget R2 ${i}`, nowMs - (40 - i) * 1_000, { description: 'short' }),
          );
          await ClosureModel.updateOne({ eventId: eid }, { $set: { liveCommittedSeq: 1 } });
          await OutboxModel.updateOne({ outboxKey: `${eid}#2` }, { $set: { status: 'staging' } });
          await EventModel.updateOne(
            { eventId: eid },
            {
              $set: {
                committedSeq: 0,
                lastCommittedSnapshot: snapR1,
                fallbackPayloadBytes: snapBytes,
                payloadBytesVersion: 2,
              },
            },
          );
        }
        let recoverySnapCalls = 0;
        let totalRecoveredSnapBytes = 0;
        repos['GlobalEvent']!.aggregate = async (pipe, opts) => {
          const isFallbackCond =
            Array.isArray(pipe) &&
            pipe.some((st) => {
              const p = (st as Record<string, unknown>)?.['$project'] as
                | Record<string, unknown>
                | undefined;
              const lcs = p?.['lastCommittedSnapshot'];
              return Boolean(
                lcs && typeof lcs === 'object' && '$cond' in (lcs as Record<string, unknown>),
              );
            });
          const isSingleEventMatch =
            Array.isArray(pipe) &&
            pipe.some(
              (st) =>
                typeof (
                  (st as Record<string, unknown>)?.['$match'] as Record<string, unknown> | undefined
                )?.['eventId'] === 'string',
            );
          const rows = await origEvAggregate(pipe, opts);
          if (isFallbackCond && !isSingleEventMatch) {
            // Simulate cleared snapshot on batch read so every event enters recoverClearedFallbackLiveDoc.
            return rows.map((r) => {
              const next = { ...(r as Record<string, unknown>) };
              delete next['lastCommittedSnapshot'];
              next['hasLastCommittedSnapshot'] = false;
              return next;
            });
          }
          if (
            isFallbackCond &&
            isSingleEventMatch &&
            rows.length > 0 &&
            (rows[0] as Record<string, unknown>)['lastCommittedSnapshot']
          ) {
            recoverySnapCalls += 1;
            const r = rows[0] as Record<string, unknown>;
            totalRecoveredSnapBytes += mongoose.mongo.BSON.calculateObjectSize(
              r['lastCommittedSnapshot'] as Record<string, unknown>,
            );
            return [
              {
                ...r,
                revisionSeq: Number(r['revisionSeq'] ?? 2) + 1,
              },
            ];
          }
          return rows;
        };
        let incompleteBudget = false;
        await repo.getRecentEvents({
          limit: 6,
          maxHydratedBytes: 12_000,
          onIncompleteRead: () => {
            incompleteBudget = true;
          },
        });
        restoreAll();
        expect(incompleteBudget).toBe(true);
        // Each R1 snapshot is ~3.3 KiB and live R2 is ~0.4 KiB; precharging must halt recovery at <= 12 KiB (far below all 6 events / ~20 KiB).
        expect(recoverySnapCalls).toBeGreaterThan(0);
        expect(recoverySnapCalls).toBeLessThanOrEqual(3);
        expect(totalRecoveredSnapBytes).toBeLessThanOrEqual(12_000);
      }

      // 11. Large arrays, Long/Double numeric parity, Decimal128 rejection, and compact object-array/deep-array CAS filters.
      {
        await clearAll();
        const eidBig = 'mongo-big-arr-cas';
        await repo.upsertEvent(
          mkEv(eidBig, 'BigArr Orig', nowMs - 20_000, {
            metadata: { arr: Array(2600).fill(1), num: 2 },
          }),
        );
        await OutboxModel.updateOne({ outboxKey: `${eidBig}#1` }, { $set: { status: 'staging' } });
        const bigRetained = await OutboxModel.findOne({ outboxKey: `${eidBig}#1` }).lean();
        await OutboxModel.collection.updateOne(
          { outboxKey: `${eidBig}#1` },
          { $set: { 'event.metadata.arr.0': 2 } },
        );
        expect(await repo.reconcileStagingOutboxRow(eidBig, bigRetained as never)).toBe(
          'in_flight',
        );
        expect((await OutboxModel.findOne({ outboxKey: `${eidBig}#1` }).lean())?.['status']).toBe(
          'staging',
        );

        await OutboxModel.collection.updateOne(
          { outboxKey: `${eidBig}#1` },
          {
            $set: {
              'event.metadata.arr.0': 1,
              'event.metadata.num': mongoose.mongo.Decimal128.fromString('2'),
            },
          },
        );
        expect(await repo.reconcileStagingOutboxRow(eidBig, bigRetained as never)).toBe(
          'in_flight',
        );

        for (const [label, numVal] of [
          ['long', mongoose.mongo.Long.fromNumber(2)],
          ['double', new mongoose.mongo.Double(2)],
        ] as const) {
          const eidNum = `mongo-big-num-${label}`;
          await repo.upsertEvent(
            mkEv(eidNum, `BigNum ${label}`, nowMs - 20_000, {
              metadata: { arr: Array(2600).fill(1), num: 2 },
            }),
          );
          await OutboxModel.collection.updateOne(
            { outboxKey: `${eidNum}#1` },
            { $set: { status: 'staging', 'event.metadata.num': numVal } },
          );
          const numRow = await OutboxModel.findOne({ outboxKey: `${eidNum}#1` }).lean();
          expect(await repo.reconcileStagingOutboxRow(eidNum, numRow as never)).toBe('committed');
          expect((await OutboxModel.findOne({ outboxKey: `${eidNum}#1` }).lean())?.['status']).toBe(
            'committed',
          );
        }

        const eidRows = 'mongo-rows-arr-cas';
        const rows = Array.from({ length: 100 }, (_, i) => ({
          id: i,
          name: `row-${i}`,
          v: i * 1.5,
        }));
        await repo.upsertEvent(mkEv(eidRows, 'Rows Orig', nowMs - 20_000, { metadata: { rows } }));
        await OutboxModel.updateOne({ outboxKey: `${eidRows}#1` }, { $set: { status: 'staging' } });
        const rowsRetained = await OutboxModel.findOne({ outboxKey: `${eidRows}#1` }).lean();
        const rowsFilter = (
          repo as unknown as {
            buildValidStagingPromotionFilter: (
              e: string,
              s: number,
              fp?: string,
              cas?: Record<string, unknown>,
            ) => Record<string, unknown>;
          }
        ).buildValidStagingPromotionFilter(eidRows, 1, String(rowsRetained!['fingerprint']), {
          id: rowsRetained!['_id'],
          event: rowsRetained!['event'] as Record<string, unknown>,
        });
        expect(mongoose.mongo.BSON.serialize(rowsFilter).byteLength).toBeLessThan(64 * 1024);
        await OutboxModel.collection.updateOne(
          { outboxKey: `${eidRows}#1` },
          { $set: { 'event.metadata.rows.5.v': mongoose.mongo.Decimal128.fromString('7.5') } },
        );
        expect(await repo.reconcileStagingOutboxRow(eidRows, rowsRetained as never)).toBe(
          'in_flight',
        );
        await OutboxModel.collection.updateOne(
          { outboxKey: `${eidRows}#1` },
          { $set: { 'event.metadata.rows.5.v': 7.5 } },
        );
        expect(await repo.reconcileStagingOutboxRow(eidRows, rowsRetained as never)).toBe(
          'committed',
        );

        let deepNode: unknown = Array.from({ length: 2300 }, (_, i) => i % 7);
        for (let d = 0; d < 9; d += 1) {
          deepNode = { [`w${d}`]: deepNode };
        }
        const eidDeep = 'mongo-deep-arr-cas';
        await repo.upsertEvent(
          mkEv(eidDeep, 'Deep Orig', nowMs - 20_000, {
            metadata: deepNode as Record<string, unknown>,
          }),
        );
        await OutboxModel.updateOne({ outboxKey: `${eidDeep}#1` }, { $set: { status: 'staging' } });
        const deepRow = await OutboxModel.findOne({ outboxKey: `${eidDeep}#1` }).lean();
        expect(await repo.reconcileStagingOutboxRow(eidDeep, deepRow as never)).toBe('committed');
      }

      // 12. Missing preRow in markRevisionLiveCommitted must not issue an unbound promotion.
      {
        await clearAll();
        const eidMiss = 'mongo-missing-prerow-cas';
        await repo.upsertEvent(mkEv(eidMiss, 'MissRev1 Orig', nowMs - 30_000));
        const origMissOut = await OutboxModel.findOne({ outboxKey: `${eidMiss}#1` }).lean();
        await OutboxModel.deleteOne({ outboxKey: `${eidMiss}#1` });
        await ClosureModel.updateOne({ eventId: eidMiss }, { $set: { liveCommittedSeq: 0 } });
        await EventModel.updateOne({ eventId: eidMiss }, { $set: { committedSeq: 0 } });
        const peerMiss = new GlobalEventRepository({
          registerModel: () => undefined,
          getRepository: (name: string) =>
            wrapModel(
              name === 'GlobalEvent'
                ? EventModel
                : name === 'GlobalEventClosure'
                  ? ClosureModel
                  : OutboxModel,
            ),
        } as never);
        await peerMiss.onModuleInit();
        const peerMissCl = (
          peerMiss as unknown as {
            closureRepo: { updateMany: typeof origClosureUpdateMany };
          }
        ).closureRepo;
        const origMissClUpd = peerMissCl.updateMany;
        let injectedTampered = false;
        peerMissCl.updateMany = async (f, u) => {
          const out = await origMissClUpd(f, u);
          if (!injectedTampered && (u as Record<string, unknown>)['liveCommittedSeq'] === 1) {
            injectedTampered = true;
            await OutboxModel.collection.insertOne({
              outboxKey: `${eidMiss}#1`,
              eventId: eidMiss,
              seq: 1,
              fingerprint: origMissOut!['fingerprint'],
              emitTs: origMissOut!['emitTs'],
              status: 'staging',
              payloadBytes: origMissOut!['payloadBytes'],
              createdAt: new Date(),
              nextAttemptAt: new Date(),
              event: {
                ...(origMissOut!['event'] as Record<string, unknown>),
                title: 'Tampered Late Insert',
              },
            });
          }
          return out;
        };
        await expect(
          peerMiss.upsertEvent(mkEv(eidMiss, 'MissRev2 Next', nowMs - 10_000)),
        ).rejects.toThrow(/Invalid or mismatched staging outbox row/);
        peerMissCl.updateMany = origMissClUpd;
        expect(injectedTampered).toBe(true);
        expect((await OutboxModel.findOne({ outboxKey: `${eidMiss}#1` }).lean())?.['status']).toBe(
          'staging',
        );
      }

      // 13. Authoritative legacy staging rows under coarse abandonment must NOT be tombstoned (both legacy and overflow).
      for (const mode of ['legacy', 'overflow'] as const) {
        await clearAll();
        const eidLeg = `mongo-auth-legacy-preserve-${mode}`;
        const tLeg = nowMs - 40_000;
        await repo.upsertEvent(mkEv(eidLeg, 'AuthLeg V1', tLeg));
        const r1Leg = await OutboxModel.findOne({ outboxKey: `${eidLeg}#1` }).lean();
        const snap1Leg = {
          seq: 1,
          fingerprint: r1Leg!['fingerprint'],
          emitTs: r1Leg!['emitTs'],
          event: r1Leg!['event'],
        };
        await ClosureModel.updateOne(
          { eventId: eidLeg },
          mode === 'legacy'
            ? {
                $set: {
                  revisionSeq: 3,
                  foldPublishedSeq: 0,
                  lastAbandonedSeq: 3,
                  revisionSnapshots: [snap1Leg],
                },
                $unset: {
                  abandonedSeqs: '',
                  abandonedSeqsOverflowThroughSeq: '',
                  liveCommittedSeq: '',
                },
              }
            : {
                $set: {
                  revisionSeq: 3,
                  foldPublishedSeq: 0,
                  liveCommittedSeq: 2,
                  abandonedSeqsOverflowThroughSeq: 3,
                  abandonedSeqs: [],
                  lastAbandonedSeq: 3,
                  revisionSnapshots: [snap1Leg],
                },
              },
        );
        await OutboxModel.updateOne({ outboxKey: `${eidLeg}#1` }, { $set: { status: 'staging' } });
        const replayRes = await repo.upsertEvent(mkEv(eidLeg, 'AuthLeg V1', tLeg));
        expect(replayRes.accepted).toBe(true);
        expect((await OutboxModel.findOne({ outboxKey: `${eidLeg}#1` }).lean())?.['status']).toBe(
          'committed',
        );
      }

      // 14. candidateMeta.collectorIngestedAt drift recovers fresh snapshot and signals onIncompleteRead when repeatedly mutated.
      for (const mode of ['legacy', 'overflow-live2'] as const) {
        await clearAll();
        const eidDrift = `mongo-candmeta-drift-${mode}`;
        for (let r = 1; r <= 4; r += 1) {
          await repo.upsertEvent(
            mkEv(eidDrift, `Drift Rev ${r}`, nowMs - (100 - r) * 1_000, {
              metadata: {
                ongoing: true,
                collectorNodeId: 'node-d',
                collectorIngestedAt: new Date(nowMs - 50_000).toISOString(),
              },
            }),
          );
        }
        const row1 = await OutboxModel.findOne({ outboxKey: `${eidDrift}#1` }).lean();
        const row1Ev = row1!['event'] as Record<string, unknown>;
        const snap1 = {
          seq: 1,
          fingerprint: row1!['fingerprint'],
          emitTs: row1!['emitTs'],
          event: row1Ev,
        };
        const staleColDate = new Date(nowMs - 60_000);
        const freshColDate = new Date(nowMs - 50_000);
        const fbSnap = {
          eventId: eidDrift,
          revisionSeq: 1,
          source: row1Ev['source'],
          category: row1Ev['category'],
          severity: row1Ev['severity'],
          title: row1Ev['title'],
          description: row1Ev['description'],
          timestamp: new Date(String(row1Ev['timestamp'])),
          ongoing: true,
          ongoingUntil: null,
          location: row1Ev['location'],
          magnitude: row1Ev['magnitude'],
          metadata: row1Ev['metadata'],
          candidateMeta: { collectorNodeId: 'node-d', collectorIngestedAt: staleColDate },
          expiresAt: new Date(String(row1Ev['expiresAt'])),
        };
        await ClosureModel.updateOne(
          { eventId: eidDrift },
          mode === 'legacy'
            ? {
                $set: {
                  revisionSeq: 4,
                  foldPublishedSeq: 0,
                  lastAbandonedSeq: 3,
                  revisionSnapshots: [snap1],
                },
                $unset: {
                  abandonedSeqs: '',
                  abandonedSeqsOverflowThroughSeq: '',
                  liveCommittedSeq: '',
                },
              }
            : {
                $set: {
                  revisionSeq: 4,
                  liveCommittedSeq: 2,
                  foldPublishedSeq: 0,
                  abandonedSeqsOverflowThroughSeq: 3,
                  abandonedSeqs: [],
                  lastAbandonedSeq: 3,
                  revisionSnapshots: [snap1],
                },
              },
        );
        await OutboxModel.updateOne(
          { outboxKey: `${eidDrift}#4` },
          { $set: { status: 'staging' } },
        );
        await EventModel.updateOne(
          { eventId: eidDrift },
          { $set: { revisionSeq: 4, committedSeq: 0, lastCommittedSnapshot: fbSnap } },
        );
        let driftHookCount = 0;
        repos['GlobalEvent']!.aggregate = async (pipe, opts) => {
          const matchesId =
            Array.isArray(pipe) &&
            pipe.some(
              (st) =>
                (
                  (st as Record<string, unknown>)?.['$match'] as Record<string, unknown> | undefined
                )?.['eventId'] === eidDrift,
            );
          const hasCond =
            Array.isArray(pipe) &&
            pipe.some((st) => {
              const p = (st as Record<string, unknown>)?.['$project'] as
                | Record<string, unknown>
                | undefined;
              const lcs = p?.['lastCommittedSnapshot'];
              return Boolean(
                lcs && typeof lcs === 'object' && '$cond' in (lcs as Record<string, unknown>),
              );
            });
          if (matchesId && hasCond) {
            driftHookCount += 1;
            await EventModel.updateOne(
              { eventId: eidDrift },
              {
                $set: {
                  'lastCommittedSnapshot.candidateMeta.collectorIngestedAt': new Date(
                    freshColDate.getTime() + driftHookCount * 1000,
                  ),
                },
              },
            );
          }
          return origEvAggregate(pipe, opts);
        };
        let incDrift = false;
        const driftRes = await repo.getRecentEvents({
          limit: 10,
          projectedOnly: true,
          onIncompleteRead: () => {
            incDrift = true;
          },
        });
        restoreAll();
        expect(driftHookCount).toBeGreaterThanOrEqual(1);
        expect(incDrift).toBe(true);
        expect(driftRes).toEqual([]);
      }

      // 15. Phase 2 findOne recovery enforces remaining budget before/inside query and skips oversized replacement snapshot.
      {
        await clearAll();
        const eidFo = 'mongo-findone-budget';
        const hugePad = 'z'.repeat(40_000);
        await repo.upsertEvent(mkEv(eidFo, 'FindOne R1', nowMs - 40_000, { description: 'small' }));
        const r1Doc = await EventModel.findOne({ eventId: eidFo }).lean();
        const smallSnap = (
          repo as unknown as {
            buildLastCommittedLiveSnapshot: (d: unknown, s: number) => Record<string, unknown>;
          }
        ).buildLastCommittedLiveSnapshot(r1Doc, 1);
        const smallBytes = (
          repo as unknown as {
            measureSnapshotPayloadBytes: (s: Record<string, unknown>) => number;
          }
        ).measureSnapshotPayloadBytes(smallSnap);
        await repo.upsertEvent(mkEv(eidFo, 'FindOne R2', nowMs - 20_000, { description: 'short' }));
        await ClosureModel.updateOne({ eventId: eidFo }, { $set: { liveCommittedSeq: 1 } });
        await OutboxModel.updateOne({ outboxKey: `${eidFo}#2` }, { $set: { status: 'staging' } });
        await EventModel.updateOne(
          { eventId: eidFo },
          {
            $set: {
              committedSeq: 0,
              lastCommittedSnapshot: smallSnap,
              fallbackPayloadBytes: smallBytes,
              payloadBytesVersion: 2,
            },
          },
        );
        const bigSnap = { ...smallSnap, description: hugePad };
        const bigBytes = (
          repo as unknown as {
            measureSnapshotPayloadBytes: (s: Record<string, unknown>) => number;
          }
        ).measureSnapshotPayloadBytes(bigSnap);
        let fetchedOversizedBytes = 0;
        const origAggRef = repos['GlobalEvent']!.aggregate;
        delete (repos['GlobalEvent']! as Record<string, unknown>)['aggregate'];
        let clearedOnceFo = false;
        let injectedConcurrentBig = false;
        repos['GlobalEvent']!.findOne = async (f, o) => {
          const hit = await origEvFindOne(f, o);
          if (
            !clearedOnceFo &&
            (f as Record<string, unknown>)['eventId'] === eidFo &&
            o?.projection?.['lastCommittedSnapshot'] === 1
          ) {
            clearedOnceFo = true;
            return null;
          }
          if (
            clearedOnceFo &&
            !injectedConcurrentBig &&
            (f as Record<string, unknown>)['eventId'] === eidFo &&
            !o?.projection?.['lastCommittedSnapshot'] &&
            o?.projection?.['fallbackPayloadBytes'] === 1
          ) {
            injectedConcurrentBig = true;
            // After recovery metaDoc reports smallBytes, replace snapshot with 40 KB before findSnapFilter runs.
            await EventModel.updateOne(
              { eventId: eidFo },
              {
                $set: {
                  lastCommittedSnapshot: bigSnap,
                  fallbackPayloadBytes: bigBytes,
                  payloadBytesVersion: 2,
                },
              },
            );
            return hit;
          }
          if (hit && (hit as Record<string, unknown>)['lastCommittedSnapshot']) {
            fetchedOversizedBytes += mongoose.mongo.BSON.calculateObjectSize(
              (hit as Record<string, unknown>)['lastCommittedSnapshot'] as Record<string, unknown>,
            );
          }
          return hit;
        };
        const foRes = await repo.getRecentEvents({ limit: 5, maxHydratedBytes: 12_000 });
        repos['GlobalEvent']!.aggregate = origAggRef;
        restoreAll();
        expect(clearedOnceFo).toBe(true);
        expect(injectedConcurrentBig).toBe(true);
        expect(fetchedOversizedBytes).toBeLessThanOrEqual(12_000);
        expect(foRes).toEqual([]);
      }

      // 16. Complex nested metadata shapes, tricky UTF-8 keys, and max-depth mixed containers promote and reject tampers cleanly.
      {
        await clearAll();

        // 16a. 700 nested row objects (previously exceeded node budget): insert, retry, update/close, and Decimal128 tamper rejection.
        const eidRows700 = 'mongo-rows700-canon';
        const rows700 = Array.from({ length: 700 }, (_, i) => ({
          id: i,
          reading: { value: i },
        }));
        const insRows700 = await repo.upsertEvent(
          mkEv(eidRows700, 'Rows700 Open', nowMs - 40_000, {
            metadata: { ongoing: true, endDate: null, rows: rows700 },
          }),
        );
        expect(insRows700.accepted).toBe(true);
        expect(insRows700.revisionSeq).toBe(1);
        expect(
          (await OutboxModel.findOne({ outboxKey: `${eidRows700}#1` }).lean())?.['status'],
        ).toBe('committed');

        await OutboxModel.updateOne(
          { outboxKey: `${eidRows700}#1` },
          { $set: { status: 'staging' } },
        );
        const rows700Row = await OutboxModel.findOne({ outboxKey: `${eidRows700}#1` }).lean();
        await OutboxModel.collection.updateOne(
          { outboxKey: `${eidRows700}#1` },
          {
            $set: {
              'event.metadata.rows.350.reading.value': mongoose.mongo.Decimal128.fromString('350'),
            },
          },
        );
        expect(await repo.reconcileStagingOutboxRow(eidRows700, rows700Row as never)).toBe(
          'in_flight',
        );
        await OutboxModel.collection.updateOne(
          { outboxKey: `${eidRows700}#1` },
          { $set: { 'event.metadata.rows.350.reading.value': 350 } },
        );
        expect(await repo.reconcileStagingOutboxRow(eidRows700, rows700Row as never)).toBe(
          'committed',
        );

        const dupRows700 = await repo.upsertEvent(
          mkEv(eidRows700, 'Rows700 Open', nowMs - 40_000, {
            metadata: { ongoing: true, endDate: null, rows: rows700 },
          }),
        );
        expect(dupRows700.accepted).toBe(true);
        expect(dupRows700.contentChanged).toBe(false);
        expect(dupRows700.revisionSeq).toBe(1);

        const closeRows700 = await repo.upsertEvent(
          mkEv(eidRows700, 'Rows700 Closed', nowMs - 10_000, {
            metadata: {
              ongoing: false,
              endDate: new Date(nowMs - 5_000).toISOString(),
              resolved: true,
            },
          }),
        );
        expect(closeRows700.accepted).toBe(true);
        expect(closeRows700.revisionSeq).toBe(2);
        expect(
          (await OutboxModel.findOne({ outboxKey: `${eidRows700}#2` }).lean())?.['status'],
        ).toBe('committed');

        // 16b. 5,000-point GeoJSON polygon and 900 feature objects promote fast and reject tampers.
        const eidPoly = 'mongo-poly5000-canon';
        const poly5000 = {
          type: 'Polygon',
          coordinates: [Array.from({ length: 5000 }, (_, i) => [i * 0.01, -i * 0.01])],
        };
        const insPoly = await repo.upsertEvent(
          mkEv(eidPoly, 'Poly5000', nowMs - 30_000, { metadata: poly5000 }),
        );
        expect(insPoly.accepted).toBe(true);
        expect((await OutboxModel.findOne({ outboxKey: `${eidPoly}#1` }).lean())?.['status']).toBe(
          'committed',
        );
        await OutboxModel.updateOne({ outboxKey: `${eidPoly}#1` }, { $set: { status: 'staging' } });
        const polyRow = await OutboxModel.findOne({ outboxKey: `${eidPoly}#1` }).lean();
        await OutboxModel.collection.updateOne(
          { outboxKey: `${eidPoly}#1` },
          {
            $set: {
              'event.metadata.coordinates.0.2500.0': mongoose.mongo.Decimal128.fromString('25'),
            },
          },
        );
        expect(await repo.reconcileStagingOutboxRow(eidPoly, polyRow as never)).toBe('in_flight');
        await OutboxModel.collection.updateOne(
          { outboxKey: `${eidPoly}#1` },
          { $set: { 'event.metadata.coordinates.0.2500.0': 25 } },
        );
        expect(await repo.reconcileStagingOutboxRow(eidPoly, polyRow as never)).toBe('committed');
        const updPoly = await repo.upsertEvent(
          mkEv(eidPoly, 'Poly5000 Closed', nowMs - 10_000, {
            metadata: {
              ongoing: false,
              endDate: new Date(nowMs - 5_000).toISOString(),
              closed: true,
            },
          }),
        );
        expect(updPoly.accepted).toBe(true);
        expect(updPoly.revisionSeq).toBe(2);

        const eidFeat = 'mongo-feat900-canon';
        const features = Array.from({ length: 900 }, (_, i) => ({
          id: i,
          tags: ['a', 'b'],
          p: { x: i },
        }));
        const insFeat = await repo.upsertEvent(
          mkEv(eidFeat, 'Feat900', nowMs - 30_000, { metadata: { features } }),
        );
        expect(insFeat.accepted).toBe(true);
        expect((await OutboxModel.findOne({ outboxKey: `${eidFeat}#1` }).lean())?.['status']).toBe(
          'committed',
        );
        await OutboxModel.updateOne({ outboxKey: `${eidFeat}#1` }, { $set: { status: 'staging' } });
        const featRow = await OutboxModel.findOne({ outboxKey: `${eidFeat}#1` }).lean();
        await OutboxModel.collection.updateOne(
          { outboxKey: `${eidFeat}#1` },
          { $set: { 'event.metadata.features.450.p.x': '450' } },
        );
        expect(await repo.reconcileStagingOutboxRow(eidFeat, featRow as never)).toBe('in_flight');
        await OutboxModel.collection.updateOne(
          { outboxKey: `${eidFeat}#1` },
          { $set: { 'event.metadata.features.450.p.x': 450 } },
        );
        expect(await repo.reconcileStagingOutboxRow(eidFeat, featRow as never)).toBe('committed');

        // 16c. Tricky UTF-8, numeric-index, empty, punctuation, and dotted keys promote and reject single-key tampers.
        const eidTricky = 'mongo-tricky-keys-canon';
        const trickyMeta: Record<string, unknown> = {
          '🔥': 1,
          '\uffff': 2,
          '123': { 'a.b': [1, null, true], '!bang': 0 },
          '10': 'ten',
          '2': 'two',
          '0': 'zero',
          '': 'empty-val',
          emptyObj: {},
          emptyArr: [],
        };
        const insTricky = await repo.upsertEvent(
          mkEv(eidTricky, 'Tricky Keys', nowMs - 20_000, { metadata: trickyMeta }),
        );
        expect(insTricky.accepted).toBe(true);
        expect(
          (await OutboxModel.findOne({ outboxKey: `${eidTricky}#1` }).lean())?.['status'],
        ).toBe('committed');
        await OutboxModel.updateOne(
          { outboxKey: `${eidTricky}#1` },
          { $set: { status: 'staging' } },
        );
        const trickyOrigRow = await OutboxModel.findOne({ outboxKey: `${eidTricky}#1` }).lean();
        const origTrickyMeta = (trickyOrigRow!['event'] as Record<string, unknown>)[
          'metadata'
        ] as Record<string, unknown>;
        for (const tamperedMeta of [
          {
            ...origTrickyMeta,
            '123': { ...(origTrickyMeta['123'] as Record<string, unknown>), '!bang': 1 },
          },
          {
            ...origTrickyMeta,
            '123': {
              ...(origTrickyMeta['123'] as Record<string, unknown>),
              'a.b': [1, null, false],
            },
          },
          { ...origTrickyMeta, '': 'empty-tamper' },
        ]) {
          await OutboxModel.collection.updateOne(
            { outboxKey: `${eidTricky}#1` },
            { $set: { 'event.metadata': tamperedMeta } },
          );
          expect(await repo.reconcileStagingOutboxRow(eidTricky, trickyOrigRow as never)).toBe(
            'in_flight',
          );
        }
        await OutboxModel.collection.updateOne(
          { outboxKey: `${eidTricky}#1` },
          { $set: { 'event.metadata': origTrickyMeta } },
        );
        expect(await repo.reconcileStagingOutboxRow(eidTricky, trickyOrigRow as never)).toBe(
          'committed',
        );

        // 16d. Worst-case depth-16 mixed arrays and objects stays below MongoDB's 200 BSON nesting cap and rejects deep Decimal128 tamper.
        const eidDepth = 'mongo-depth16-mixed-canon';
        let chainA: unknown = { b: 2, a: 1, n: null, e: [] };
        let chainB: unknown = { y: 4, x: 3, n: null, e: {} };
        for (let i = 0; i < 14; i += 1) {
          chainA = { z: chainA, a: [null, i] };
          chainB = [chainB, null, []];
        }
        const insDepth = await repo.upsertEvent(
          mkEv(eidDepth, 'Depth16 Mixed', nowMs - 20_000, {
            metadata: { chainA, chainB },
          }),
        );
        expect(insDepth.accepted).toBe(true);
        expect((await OutboxModel.findOne({ outboxKey: `${eidDepth}#1` }).lean())?.['status']).toBe(
          'committed',
        );
        await OutboxModel.updateOne(
          { outboxKey: `${eidDepth}#1` },
          { $set: { status: 'staging' } },
        );
        const depthRow = await OutboxModel.findOne({ outboxKey: `${eidDepth}#1` }).lean();
        const deepXPath = `event.metadata.chainB.${Array(14).fill('0').join('.')}.x`;
        await OutboxModel.collection.updateOne(
          { outboxKey: `${eidDepth}#1` },
          { $set: { [deepXPath]: mongoose.mongo.Decimal128.fromString('3') } },
        );
        expect(await repo.reconcileStagingOutboxRow(eidDepth, depthRow as never)).toBe('in_flight');
        await OutboxModel.collection.updateOne(
          { outboxKey: `${eidDepth}#1` },
          { $set: { [deepXPath]: 3 } },
        );
        expect(await repo.reconcileStagingOutboxRow(eidDepth, depthRow as never)).toBe('committed');

        // 16e. Pure string metadata (no numbers) promotes cleanly and rejects Decimal128 tamper.
        const eidStr = 'mongo-string-only-canon';
        const insStr = await repo.upsertEvent(
          mkEv(eidStr, 'Str Only', nowMs - 20_000, {
            metadata: { a: '1', nested: { z: '2', b: '3' } },
          }),
        );
        expect(insStr.accepted).toBe(true);
        expect((await OutboxModel.findOne({ outboxKey: `${eidStr}#1` }).lean())?.['status']).toBe(
          'committed',
        );
        await OutboxModel.updateOne({ outboxKey: `${eidStr}#1` }, { $set: { status: 'staging' } });
        const strRow = await OutboxModel.findOne({ outboxKey: `${eidStr}#1` }).lean();
        await OutboxModel.collection.updateOne(
          { outboxKey: `${eidStr}#1` },
          {
            $set: {
              'event.metadata.a': mongoose.mongo.Decimal128.fromString('1'),
            },
          },
        );
        expect(await repo.reconcileStagingOutboxRow(eidStr, strRow as never)).toBe('in_flight');
        await OutboxModel.collection.updateOne(
          { outboxKey: `${eidStr}#1` },
          { $set: { 'event.metadata.a': '1' } },
        );
        expect(await repo.reconcileStagingOutboxRow(eidStr, strRow as never)).toBe('committed');
      }

      // 17. Preflight rejects reserved/non-plain/over-wide metadata before allocation, raw reserved-key staging rows reconcile via Map CAS, and unsafe Long / BSONSymbol are rejected.
      {
        await clearAll();

        // 17a. Reserved keys, non-plain values, and > MAX_PERSISTED_METADATA_NODES fail fast with zero durable mutations.
        const eidPreflight = 'mongo-preflight-reject';
        const protoObj = Object.create(null) as Record<string, unknown>;
        protoObj['prototype'] = 'xx';
        protoObj['v'] = 1;
        const ctorObj = Object.create(null) as Record<string, unknown>;
        ctorObj['constructor'] = 'c';
        ctorObj['v'] = 1;
        const dunderObj = Object.create(null) as Record<string, unknown>;
        dunderObj['__proto__'] = 'p';
        dunderObj['v'] = 1;
        const wideMeta: Record<string, number> = {};
        for (let i = 0; i < MAX_PERSISTED_METADATA_NODES + 50; i += 1) {
          wideMeta[`k${i}`] = i;
        }
        for (const badMeta of [
          { x: { _bsontype: null, v: 1 } },
          { x: protoObj },
          { x: ctorObj },
          { x: dunderObj },
          { x: { buf: Buffer.from('hi') } },
          wideMeta,
        ]) {
          const t0 = Date.now();
          await expect(
            repo.upsertEvent(mkEv(eidPreflight, 'Rejected', nowMs - 20_000, { metadata: badMeta })),
          ).rejects.toBeInstanceOf(InvalidEventPayloadError);
          expect(Date.now() - t0).toBeLessThan(500);
        }
        expect(await EventModel.findOne({ eventId: eidPreflight }).lean()).toBeNull();
        expect(await ClosureModel.findOne({ eventId: eidPreflight }).lean()).toBeNull();
        expect(await OutboxModel.findOne({ eventId: eidPreflight }).lean()).toBeNull();

        const validAfterReject = await repo.upsertEvent(
          mkEv(eidPreflight, 'Valid After Reject', nowMs - 10_000, { metadata: { ok: true } }),
        );
        expect(validAfterReject.accepted).toBe(true);
        expect(
          (await OutboxModel.findOne({ outboxKey: `${eidPreflight}#1` }).lean())?.['status'],
        ).toBe('committed');

        // 17b. Raw pre-existing staging row with metadata.provenance.prototype and metadata.provenance._bsontype: null
        // reconciles unchanged via ordered Map literal and rejects removal tamper.
        const eidRawProto = 'mongo-raw-proto-map';
        await repo.upsertEvent(
          mkEv(eidRawProto, 'Raw Proto', nowMs - 20_000, { metadata: { ok: 1 } }),
        );
        await OutboxModel.updateOne(
          { outboxKey: `${eidRawProto}#1` },
          { $set: { status: 'staging' } },
        );
        const rawBaseRow = await OutboxModel.findOne({ outboxKey: `${eidRawProto}#1` }).lean();
        const rawBaseMeta = (rawBaseRow!['event'] as Record<string, unknown>)['metadata'] as Record<
          string,
          unknown
        >;
        const rawProvMap = new Map<string, unknown>([
          ['prototype', 'xx'],
          ['_bsontype', null],
          ['source', 'legacy-raw'],
        ]);
        const rawMetaMap = new Map<string, unknown>(Object.entries(rawBaseMeta));
        rawMetaMap.set('provenance', rawProvMap);
        await OutboxModel.collection.updateOne(
          { outboxKey: `${eidRawProto}#1` },
          { $set: { 'event.metadata': rawMetaMap } },
        );
        const rawProtoRow = await OutboxModel.findOne({ outboxKey: `${eidRawProto}#1` }).lean();
        // Tamper by dropping prototype key from DB before reconciliation -> must fail closed ('in_flight').
        const rawProvMissingProto = new Map<string, unknown>([
          ['_bsontype', null],
          ['source', 'legacy-raw'],
        ]);
        const rawMetaTampered = new Map<string, unknown>(Object.entries(rawBaseMeta));
        rawMetaTampered.set('provenance', rawProvMissingProto);
        await OutboxModel.collection.updateOne(
          { outboxKey: `${eidRawProto}#1` },
          { $set: { 'event.metadata': rawMetaTampered } },
        );
        expect(await repo.reconcileStagingOutboxRow(eidRawProto, rawProtoRow as never)).toBe(
          'in_flight',
        );
        // Restore exact raw staging row -> must commit cleanly via Map literal CAS.
        await OutboxModel.collection.updateOne(
          { outboxKey: `${eidRawProto}#1` },
          { $set: { 'event.metadata': rawMetaMap } },
        );
        expect(await repo.reconcileStagingOutboxRow(eidRawProto, rawProtoRow as never)).toBe(
          'committed',
        );

        // 17c. Unsafe Long (2**54) and BSONSymbol are rejected while Double(2**54) and safe Long commit.
        const eidTypes = 'mongo-leaf-allowlist';
        await repo.upsertEvent(
          mkEv(eidTypes, 'Leaf Types', nowMs - 20_000, {
            metadata: { big: 2 ** 54, safe: 9007199254740991, label: 'hello' },
          }),
        );
        await OutboxModel.updateOne(
          { outboxKey: `${eidTypes}#1` },
          { $set: { status: 'staging' } },
        );
        const typesRow = await OutboxModel.findOne({ outboxKey: `${eidTypes}#1` }).lean();

        await OutboxModel.collection.updateOne(
          { outboxKey: `${eidTypes}#1` },
          {
            $set: {
              'event.metadata.big': mongoose.mongo.Long.fromString('18014398509481984'),
            },
          },
        );
        expect(await repo.reconcileStagingOutboxRow(eidTypes, typesRow as never)).toBe('in_flight');

        await OutboxModel.collection.updateOne(
          { outboxKey: `${eidTypes}#1` },
          {
            $set: {
              'event.metadata.big': new mongoose.mongo.Double(2 ** 54),
              'event.metadata.label': new mongoose.mongo.BSONSymbol('hello'),
            },
          },
        );
        expect(await repo.reconcileStagingOutboxRow(eidTypes, typesRow as never)).toBe('in_flight');

        await OutboxModel.collection.updateOne(
          { outboxKey: `${eidTypes}#1` },
          {
            $set: {
              'event.metadata.big': new mongoose.mongo.Double(2 ** 54),
              'event.metadata.safe': mongoose.mongo.Long.fromNumber(9007199254740991),
              'event.metadata.label': 'hello',
            },
          },
        );
        expect(await repo.reconcileStagingOutboxRow(eidTypes, typesRow as never)).toBe('committed');
      }

      // 18. Non-object/array provenance & collectorIngestedAt CAS lifecycle, Object.prototype key rejection, and Date snapshot BSON preflight.
      {
        await clearAll();
        // 18a. Array/empty-array/non-string provenance & collectorIngestedAt create -> update -> close cleanly on real MongoDB 7.
        const largeColArr = Array.from(
          { length: 200 },
          (_, idx) => `sensor-entry-${idx}-${'x'.repeat(12)}`,
        );
        const shapeCases: Array<[string, Record<string, unknown>]> = [
          ['arr-prov', { provenance: ['sensor-a'] }],
          ['empty-arr-prov', { provenance: [] }],
          [
            'arr-obj-prov',
            { provenance: [{ ingestedAt: new Date(nowMs - 30_000).toISOString() }] },
          ],
          ['empty-arr-col', { collectorIngestedAt: [] }],
          ['num-prov-ingested', { provenance: { ingestedAt: 123 } }],
          ['large-arr-col', { collectorIngestedAt: largeColArr }],
        ];
        for (const [label, extraMeta] of shapeCases) {
          const eid = `mongo-shape-${label}`;
          const mkShapeEv = (title: string, offsetMs: number, ongoing: boolean) =>
            mkEv(eid, title, nowMs - 40_000 + offsetMs, {
              metadata: {
                ...extraMeta,
                ongoing,
                endDate: ongoing ? null : new Date(nowMs - 40_000 + offsetMs).toISOString(),
              },
              provenance: {
                sourceTier: 'tier-1',
                observationType: 'sensor',
                observedAt: new Date(nowMs - 50_000).toISOString(),
                ingestedAt: new Date(nowMs - 40_000 + offsetMs).toISOString(),
                degradedMode: false,
              },
            });
          const r1 = await repo.upsertEvent(mkShapeEv(`${label}-v1`, 1_000, true));
          const r2 = await repo.upsertEvent(mkShapeEv(`${label}-v2`, 2_000, true));
          const r3 = await repo.upsertEvent(mkShapeEv(`${label}-v3`, 3_000, false));
          expect(r1.accepted).toBe(true);
          expect(r2.accepted).toBe(true);
          expect(r3.accepted).toBe(true);
          expect(r3.revisionSeq).toBe(3);
          const ledger = await ClosureModel.findOne({ eventId: eid }).lean();
          expect(ledger?.['liveCommittedSeq']).toBe(3);
          expect(ledger?.['closed']).toBe(true);
          expect((await OutboxModel.findOne({ outboxKey: `${eid}#3` }).lean())?.['status']).toBe(
            'committed',
          );
          expect((await repo.getEventById(eid))?.title).toBe(`${label}-v3`);
          const recent = await repo.getRecentEvents({ limit: 50 });
          expect(recent.find((e) => e.id === eid)?.title).toBe(`${label}-v3`);
        }

        // Concurrent mutation of metadata.provenance from ['sensor-a'] to { ingestedAt: ... } must fail CAS.
        const eidCasRace = 'mongo-shape-cas-race';
        const raceEv = mkEv(eidCasRace, 'Race v1', nowMs - 20_000, {
          metadata: { provenance: ['sensor-a'], ongoing: true, endDate: null },
        });
        expect((await repo.upsertEvent(raceEv)).accepted).toBe(true);
        const liveBefore = await EventModel.findOne({ eventId: eidCasRace }).lean();
        expect(liveBefore).not.toBeNull();
        const buildFilterFn = (
          repo as unknown as {
            buildWrittenConcurrencyFilter: (
              base: Record<string, unknown>,
              written: Record<string, unknown>,
              existing: Record<string, unknown> | undefined,
              seq: number,
            ) => Record<string, unknown>;
          }
        ).buildWrittenConcurrencyFilter.bind(repo);
        const raceFilter = buildFilterFn(
          { eventId: eidCasRace },
          liveBefore as Record<string, unknown>,
          undefined,
          1,
        );
        await EventModel.collection.updateOne(
          { eventId: eidCasRace },
          {
            $set: {
              'metadata.provenance': { ingestedAt: new Date(nowMs + 60_000).toISOString() },
            },
          },
        );
        const mutatedRes = await EventModel.updateMany(raceFilter, {
          $set: { title: 'Stale Overwrite' },
        }).exec();
        expect(mutatedRes.modifiedCount).toBe(0);

        // Large same-type concurrency token mutations (> 1,024 bytes) must fail CAS on real MongoDB 7.
        const largeTokenMutations: Array<[string, unknown, unknown]> = [
          ['str', 'a'.repeat(1025), 'b'.repeat(1025)],
          ['arr', ['a'.repeat(1025)], []],
          ['obj', { x: 'z'.repeat(1025) }, {}],
        ];
        for (const [label, origVal, mutatedVal] of largeTokenMutations) {
          const eidLarge = `mongo-large-cas-${label}`;
          expect(
            (
              await repo.upsertEvent(
                mkEv(eidLarge, `Large ${label}`, nowMs - 20_000, {
                  metadata: { collectorIngestedAt: origVal, ongoing: true, endDate: null },
                }),
              )
            ).accepted,
          ).toBe(true);
          const liveLarge = await EventModel.findOne({ eventId: eidLarge }).lean();
          const largeFilter = buildFilterFn(
            { eventId: eidLarge },
            liveLarge as Record<string, unknown>,
            undefined,
            1,
          );
          await EventModel.collection.updateOne(
            { eventId: eidLarge },
            { $set: { 'metadata.collectorIngestedAt': mutatedVal } },
          );
          expect(
            (
              await EventModel.updateMany(largeFilter, {
                $set: { title: 'Stale Large Overwrite' },
              }).exec()
            ).modifiedCount,
          ).toBe(0);
          await EventModel.collection.updateOne(
            { eventId: eidLarge },
            { $set: { 'metadata.collectorIngestedAt': origVal } },
          );
          expect(
            (
              await EventModel.updateMany(largeFilter, {
                $set: { title: 'Matched Large Write' },
              }).exec()
            ).modifiedCount,
          ).toBe(1);
        }

        // 18b. Object.prototype property names are rejected before any durable rows are allocated.
        await clearAll();
        const protoPayloads: Array<Record<string, unknown>> = [
          { n: { toString: [1, { a: 1 }] } },
          { valueOf: 1 },
          { hasOwnProperty: true },
        ];
        for (const meta of protoPayloads) {
          await expect(
            repo.upsertEvent(mkEv('mongo-proto-reject', 'Proto Reject', nowMs, { metadata: meta })),
          ).rejects.toBeInstanceOf(InvalidEventPayloadError);
        }
        expect(await EventModel.countDocuments({})).toBe(0);
        expect(await ClosureModel.countDocuments({})).toBe(0);
        expect(await OutboxModel.countDocuments({})).toBe(0);

        // 18c. Date metadata JSON-snapshot BSON overflow is rejected before durable allocation; smaller Date payload commits cleanly.
        const dates = Array.from({ length: 30_000 }, (_, i) => new Date(nowMs - i * 1000));
        const overflowMeta = { dates, pad: 'p'.repeat(11_750_000) };
        expect(mongoose.mongo.BSON.calculateObjectSize(overflowMeta)).toBeLessThan(
          MAX_PERSISTED_EVENT_BSON_BYTES,
        );
        expect(
          mongoose.mongo.BSON.calculateObjectSize(
            JSON.parse(JSON.stringify(overflowMeta)) as Record<string, unknown>,
          ),
        ).toBeGreaterThan(MAX_PERSISTED_EVENT_BSON_BYTES);
        await expect(
          repo.upsertEvent(
            mkEv('mongo-date-overflow', 'Date Overflow', nowMs, { metadata: overflowMeta }),
          ),
        ).rejects.toBeInstanceOf(EventPayloadTooLargeError);
        expect(await EventModel.countDocuments({})).toBe(0);
        expect(await ClosureModel.countDocuments({})).toBe(0);
        expect(await OutboxModel.countDocuments({})).toBe(0);

        const safeDatesRes = await repo.upsertEvent(
          mkEv('mongo-date-ok', 'Date OK', nowMs, {
            metadata: { dates: dates.slice(0, 200), note: 'fits' },
          }),
        );
        expect(safeDatesRes.accepted).toBe(true);
        expect(
          (await OutboxModel.findOne({ outboxKey: 'mongo-date-ok#1' }).lean())?.['status'],
        ).toBe('committed');

        // 18d. Pre-existing raw staging rows containing inherited Object.prototype keys (`toString`, `valueOf`, `constructor`, `__proto__`) deserialize cleanly via MongoDBRepository (native null-prototype fieldsAsRaw) and promote via Map literal CAS.
        const outboxMongoRepo = new MongoDBRepository<Record<string, unknown>>(
          OutboxModel as never,
        );
        for (const protoKey of ['toString', 'valueOf', 'constructor', '__proto__'] as const) {
          const eidProtoKey = `mongo-raw-${protoKey.replace(/[^a-z]/gi, '').toLowerCase()}-staging`;
          await repo.upsertEvent(mkEv(eidProtoKey, `Raw ${protoKey}`, nowMs - 20_000));
          await OutboxModel.updateOne(
            { outboxKey: `${eidProtoKey}#1` },
            { $set: { status: 'staging' } },
          );
          const rawBaseRow = await outboxMongoRepo.findOne(
            { outboxKey: `${eidProtoKey}#1` },
            { lean: true },
          );
          const rawBaseMeta = (rawBaseRow!['event'] as Record<string, unknown>)[
            'metadata'
          ] as Record<string, unknown>;
          const rawProv = new Map<string, unknown>([
            [protoKey, [1, { a: 1 }]],
            ['source', 'legacy-raw'],
          ]);
          const rawMeta = new Map<string, unknown>(Object.entries(rawBaseMeta));
          rawMeta.set('provenance', rawProv);
          await OutboxModel.collection.updateOne(
            { outboxKey: `${eidProtoKey}#1` },
            { $set: { 'event.metadata': rawMeta } },
          );
          const rawRow = await outboxMongoRepo.findOne(
            { outboxKey: `${eidProtoKey}#1` },
            { lean: true },
          );
          expect(rawRow).not.toBeNull();
          const readProv = (
            (rawRow?.['event'] as Record<string, unknown>)['metadata'] as Record<string, unknown>
          )['provenance'] as Record<string, unknown>;
          expect(Object.prototype.hasOwnProperty.call(readProv, protoKey)).toBe(true);
          const readArr = readProv[protoKey] as unknown[];
          expect(Buffer.isBuffer(readArr[1])).toBe(false);
          expect(readArr[1]).toEqual({ a: 1 });
          // Tamper DB row -> must fail closed ('in_flight').
          const rawTampered = new Map<string, unknown>(Object.entries(rawBaseMeta));
          rawTampered.set(
            'provenance',
            new Map<string, unknown>([
              [protoKey, [1, { a: 2 }]],
              ['source', 'legacy-raw'],
            ]),
          );
          await OutboxModel.collection.updateOne(
            { outboxKey: `${eidProtoKey}#1` },
            { $set: { 'event.metadata': rawTampered } },
          );
          expect(await repo.reconcileStagingOutboxRow(eidProtoKey, rawRow as never)).toBe(
            'in_flight',
          );
          // Restore exact raw row -> must commit cleanly.
          await OutboxModel.collection.updateOne(
            { outboxKey: `${eidProtoKey}#1` },
            { $set: { 'event.metadata': rawMeta } },
          );
          expect(await repo.reconcileStagingOutboxRow(eidProtoKey, rawRow as never)).toBe(
            'committed',
          );
        }

        // 18e. Empty and recursively empty objects are preserved by Mongoose (`minimize: false`) so lost-ownership rollback deletes the orphan live doc.
        await clearAll();
        const emptyCases: Array<[string, Record<string, unknown>]> = [
          ['empty', { collectorIngestedAt: {}, sibling: true, ongoing: true, endDate: null }],
          [
            'nested-empty',
            { collectorIngestedAt: { nested: {} }, sibling: true, ongoing: true, endDate: null },
          ],
        ];
        for (const [label, meta] of emptyCases) {
          const eidEmpty = `mongo-empty-rollback-${label}`;
          const evWrapped = wrapModel(EventModel);
          const origEvDeleteMany = evWrapped.deleteMany;
          let rollbackDeleted = 0;
          evWrapped.deleteMany = async (f: Record<string, unknown>) => {
            const count = await origEvDeleteMany(f);
            rollbackDeleted += count;
            return count;
          };
          const peerRollback = new GlobalEventRepository({
            registerModel: () => undefined,
            getRepository: (name: string) =>
              name === 'GlobalEvent'
                ? evWrapped
                : wrapModel(name === 'GlobalEventClosure' ? ClosureModel : OutboxModel),
          } as never);
          await peerRollback.onModuleInit();
          const origMarkCommit = (
            peerRollback as unknown as {
              markRevisionLiveCommitted: (
                e: string,
                s: number,
                o?: Record<string, unknown>,
              ) => Promise<string>;
            }
          ).markRevisionLiveCommitted.bind(peerRollback);
          let fired = false;
          (
            peerRollback as unknown as {
              markRevisionLiveCommitted: (
                e: string,
                s: number,
                o?: Record<string, unknown>,
              ) => Promise<string>;
            }
          ).markRevisionLiveCommitted = async (e, s, o) => {
            if (!fired && e === eidEmpty && s === 1) {
              fired = true;
              const storedBeforeRollback = await EventModel.collection.findOne({
                eventId: eidEmpty,
              });
              expect(
                (storedBeforeRollback?.['metadata'] as Record<string, unknown>)?.[
                  'collectorIngestedAt'
                ],
              ).toEqual(meta['collectorIngestedAt']);
              await ClosureModel.updateOne(
                { eventId: eidEmpty },
                { $set: { abandonedSeqs: [1], lastAbandonedSeq: 1, abandonedCount: 1 } },
              );
              await OutboxModel.updateOne(
                { outboxKey: `${eidEmpty}#1` },
                { $set: { status: 'abandoned' } },
              );
              return 'abandoned_lost';
            }
            return origMarkCommit(e, s, o);
          };
          const retryRes = await peerRollback.upsertEvent(
            mkEv(eidEmpty, `Empty ${label}`, nowMs - 10_000, { metadata: meta }),
          );
          expect(fired).toBe(true);
          expect(rollbackDeleted).toBe(1);
          expect(retryRes.accepted).toBe(true);
          expect(retryRes.revisionSeq).toBe(2);
          const liveDocsForEvent = await EventModel.find({ eventId: eidEmpty }).lean();
          expect(liveDocsForEvent).toHaveLength(1);
          expect(liveDocsForEvent[0]?.['revisionSeq']).toBe(2);
          expect(await EventModel.countDocuments({ eventId: eidEmpty, revisionSeq: 1 })).toBe(0);
        }

        // 18f. Large concurrency token updates drop optional lastCommittedSnapshot when needed so valid rev 2 commits within the 15 MiB command budget.
        await clearAll();
        const eidSnapDrop = 'mongo-optional-snapshot-budget';
        const hugeToken = 'z'.repeat(5_347_737);
        const snapDropR1 = await repo.upsertEvent(
          mkEv(eidSnapDrop, 'Snap Drop V1', nowMs - 20_000, {
            metadata: { collectorIngestedAt: hugeToken, ongoing: true, endDate: null },
          }),
        );
        expect(snapDropR1.accepted).toBe(true);
        const snapDropR2 = await repo.upsertEvent(
          mkEv(eidSnapDrop, 'Snap Drop V2', nowMs - 10_000, {
            metadata: { collectorIngestedAt: hugeToken, ongoing: true, endDate: null },
          }),
        );
        expect(snapDropR2.accepted).toBe(true);
        expect(snapDropR2.revisionSeq).toBe(2);
        expect(
          (await OutboxModel.findOne({ outboxKey: `${eidSnapDrop}#2` }).lean())?.['status'],
        ).toBe('committed');
        expect((await EventModel.findOne({ eventId: eidSnapDrop }).lean())?.['title']).toBe(
          'Snap Drop V2',
        );

        // 18g. BSON Double sizing for -0 fails closed when serialized filter + update bytes exceed the 15 MiB budget.
        await clearAll();
        const eidNegZero = 'mongo-neg-zero-budget';
        const negZeroDoc: Record<string, unknown> = {
          eventId: eidNegZero,
          revisionSeq: 1,
          ongoing: false,
          endTimestamp: null,
          ongoingUntil: null,
          metadata: {
            collectorIngestedAt: {
              pad: 'x'.repeat(4 * 1024 * 1024),
              negZeros: Array.from({ length: 20_000 }, () => -0),
            },
          },
          timestamp: new Date(nowMs - 10_000),
          expiresAt: new Date(nowMs + 86_400_000),
        };
        await EventModel.collection.insertOne(negZeroDoc);
        const buildBudgetFilter = (
          repo as unknown as {
            buildWrittenConcurrencyFilter: (
              base: Record<string, unknown>,
              written: Record<string, unknown>,
              existing: Record<string, unknown> | undefined,
              seq: number,
              updatePayloadBytes?: number | null,
            ) => Record<string, unknown>;
          }
        ).buildWrittenConcurrencyFilter.bind(repo);
        const negZeroFilter = buildBudgetFilter(
          { eventId: eidNegZero },
          negZeroDoc,
          undefined,
          1,
          11_254_609,
        );
        expect(negZeroFilter['$expr']).toEqual({ $eq: [1, 0] });
        expect(
          (
            await EventModel.updateMany(negZeroFilter, {
              $set: { title: 'Should Not Write' },
            }).exec()
          ).modifiedCount,
        ).toBe(0);

        // 18h. Undefined object properties are omitted and array undefined entries normalize to null so BSON sizing and rollback CAS match MongoDB writes.
        await clearAll();
        const eidUndef = 'mongo-undef-metadata';
        expect((await repo.upsertEvent(mkEv(eidUndef, 'Undef V1', nowMs - 20_000))).accepted).toBe(
          true,
        );
        const hugeUndefKey = 'x'.repeat(13_000_000);
        const undefR2 = await repo.upsertEvent(
          mkEv(eidUndef, 'Undef V2', nowMs - 10_000, {
            metadata: {
              [hugeUndefKey]: undefined,
              arr: [1, undefined, 2],
              ongoing: true,
              endDate: null,
            },
          }),
        );
        expect(undefR2.accepted).toBe(true);
        expect(undefR2.revisionSeq).toBe(2);
        const storedUndef = await EventModel.collection.findOne({ eventId: eidUndef });
        expect(storedUndef).not.toBeNull();
        const storedUndefBytes = mongoose.mongo.BSON.calculateObjectSize(
          storedUndef as Record<string, unknown>,
        );
        expect(storedUndefBytes).toBeLessThan(MAX_PERSISTED_EVENT_BSON_BYTES);
        expect(Math.abs((storedUndef?.['payloadBytes'] as number) - storedUndefBytes)).toBeLessThan(
          128,
        );
        const storedUndefMeta = storedUndef?.['metadata'] as Record<string, unknown>;
        expect(Object.prototype.hasOwnProperty.call(storedUndefMeta, hugeUndefKey)).toBe(false);
        expect(storedUndefMeta['arr']).toEqual([1, null, 2]);

        // Rollback CAS matches `{}` when `collectorIngestedAt: { x: undefined }` was normalized before write.
        const eidUndefRb = 'mongo-undef-rollback';
        const evUndefWrap = wrapModel(EventModel);
        const origUndefUpd = evUndefWrap.updateMany;
        let undefRbModified = 0;
        let capturedRb = false;
        evUndefWrap.updateMany = async (f: Record<string, unknown>, u: Record<string, unknown>) => {
          const cnt = await origUndefUpd(f, u);
          if (capturedRb) {
            capturedRb = false;
            undefRbModified = cnt;
          }
          return cnt;
        };
        const peerUndef = new GlobalEventRepository({
          registerModel: () => undefined,
          getRepository: (name: string) =>
            name === 'GlobalEvent'
              ? evUndefWrap
              : wrapModel(name === 'GlobalEventClosure' ? ClosureModel : OutboxModel),
        } as never);
        await peerUndef.onModuleInit();
        expect(
          (await peerUndef.upsertEvent(mkEv(eidUndefRb, 'Undef RB V1', nowMs - 20_000))).accepted,
        ).toBe(true);
        const origUndefMark = (
          peerUndef as unknown as {
            markRevisionLiveCommitted: (
              e: string,
              s: number,
              o?: Record<string, unknown>,
            ) => Promise<string>;
          }
        ).markRevisionLiveCommitted.bind(peerUndef);
        let firedUndefRb = false;
        (
          peerUndef as unknown as {
            markRevisionLiveCommitted: (
              e: string,
              s: number,
              o?: Record<string, unknown>,
            ) => Promise<string>;
          }
        ).markRevisionLiveCommitted = async (e, s, o) => {
          if (!firedUndefRb && e === eidUndefRb && s === 2) {
            firedUndefRb = true;
            capturedRb = true;
            await ClosureModel.updateOne(
              { eventId: eidUndefRb },
              { $set: { abandonedSeqs: [2], lastAbandonedSeq: 2, abandonedCount: 1 } },
            );
            await OutboxModel.updateOne(
              { outboxKey: `${eidUndefRb}#2` },
              { $set: { status: 'abandoned' } },
            );
            return 'abandoned_lost';
          }
          return origUndefMark(e, s, o);
        };
        const undefRbRes = await peerUndef.upsertEvent(
          mkEv(eidUndefRb, 'Undef RB V2', nowMs - 10_000, {
            metadata: { collectorIngestedAt: { x: undefined }, ongoing: true, endDate: null },
          }),
        );
        expect(firedUndefRb).toBe(true);
        expect(undefRbModified).toBe(1);
        expect(undefRbRes.accepted).toBe(true);
        expect(undefRbRes.revisionSeq).toBe(3);

        // 18i. Uncommitted ledger tips never falsely deduplicate eligible updates (open, close, reopen, stale, concurrent commit, and 10% fault injection).
        await clearAll();
        const FoldEntryModel18i =
          (conn.models['FoldJournal'] as mongoose.Model<Record<string, unknown>> | undefined) ??
          conn.model('FoldJournal', FoldJournalModel as unknown as mongoose.Schema, 'fold_journal');
        const FoldCursorModel18i =
          (conn.models['FoldJournalCursor'] as
            | mongoose.Model<Record<string, unknown>>
            | undefined) ??
          conn.model(
            'FoldJournalCursor',
            FoldJournalCursorModel as unknown as mongoose.Schema,
            'fold_journal_cursors',
          );
        await Promise.all([FoldEntryModel18i.deleteMany({}), FoldCursorModel18i.deleteMany({})]);
        const makeStack = (
          opts: {
            interceptEvUpdate?: (
              orig: (f: Record<string, unknown>, u: Record<string, unknown>) => Promise<number>,
              f: Record<string, unknown>,
              u: Record<string, unknown>,
            ) => Promise<number>;
            faultProb?: number;
          } = {},
        ) => {
          const maybeFault = () => {
            if (opts.faultProb && Math.random() < opts.faultProb) {
              throw new Error('injected transient db fault');
            }
          };
          const wrapWithFault = (m: mongoose.Model<Record<string, unknown>>, isEv = false) => {
            const w = wrapModel(m);
            const origFind = w.find;
            const origFindOne = w.findOne;
            const origCreate = w.create;
            const origUpdateMany = w.updateMany;
            const origDeleteMany = w.deleteMany;
            const origAgg = w.aggregate;
            if (opts.faultProb) {
              w.find = async (f, o) => {
                maybeFault();
                return origFind(f, o);
              };
              w.findOne = async (f, o) => {
                maybeFault();
                return origFindOne(f, o);
              };
              w.create = async (d) => {
                maybeFault();
                return origCreate(d);
              };
              w.updateMany = async (f, u) => {
                maybeFault();
                return isEv && opts.interceptEvUpdate
                  ? opts.interceptEvUpdate(origUpdateMany, f, u)
                  : origUpdateMany(f, u);
              };
              w.deleteMany = async (f) => {
                maybeFault();
                return origDeleteMany(f);
              };
              w.aggregate = async (p, o) => {
                maybeFault();
                return origAgg(p, o);
              };
            } else if (isEv && opts.interceptEvUpdate) {
              w.updateMany = (f, u) => opts.interceptEvUpdate!(origUpdateMany, f, u);
            }
            return w;
          };
          const map: Record<string, ReturnType<typeof wrapModel>> = {
            GlobalEvent: wrapWithFault(EventModel, true),
            GlobalEventClosure: wrapWithFault(ClosureModel),
            GlobalEventFoldOutbox: wrapWithFault(OutboxModel),
            FoldJournal: wrapWithFault(FoldEntryModel18i),
            FoldJournalCursor: wrapWithFault(FoldCursorModel18i),
          };
          const dbSvc = {
            registerModel: () => undefined,
            getRepository: (n: string) => map[n],
          };
          const r = new GlobalEventRepository(dbSvc as never);
          const fRepo = new FoldJournalRepository(dbSvc as never);
          const svc = new GlobalEventAggregationService(
            { get: jest.fn() } as unknown as ModuleRef,
            r as never,
            fRepo,
            [],
            undefined,
            [],
          );
          return { r, fRepo, svc };
        };

        const initStack = async (opts: Parameters<typeof makeStack>[0] = {}) => {
          const s = makeStack(opts);
          await s.r.onModuleInit();
          await s.fRepo.onModuleInit();
          await s.fRepo.initializeAsync();
          return s;
        };

        const mkVerEv = (
          id: string,
          title: string,
          tsMs: number,
          overrides: Record<string, unknown> = {},
        ) =>
          mkEv(id, title, nowMs - 120_000, {
            provenance: {
              sourceTier: 'tier-1',
              observationType: 'sensor',
              observedAt: new Date(nowMs - 120_000).toISOString(),
              ingestedAt: new Date(tsMs).toISOString(),
              degradedMode: false,
            },
            ...overrides,
          });

        // Case 1: open v5 committed -> open v7 live write fails -> open v6 returns retryable failure -> sweep abandons rev 2 -> resend v6 commits rev 3.
        {
          let failNextLive = false;
          const s = await initStack({
            interceptEvUpdate: async (orig, f, u) => {
              if (failNextLive) {
                failNextLive = false;
                throw new Error('injected live write fail');
              }
              return orig(f, u);
            },
          });
          const eid = 'mongo-uncomm-open';
          const v5 = mkVerEv(eid, 'Open v5', nowMs - 50_000);
          const v6 = mkVerEv(eid, 'Open v6', nowMs - 40_000);
          const v7 = mkVerEv(eid, 'Open v7', nowMs - 30_000);
          expect((await s.svc.ingestExternalEventsDetailed([v5])).accepted).toBe(1);
          failNextLive = true;
          expect((await s.svc.ingestExternalEventsDetailed([v7])).failedEventIds).toEqual([eid]);
          const rV6 = await s.svc.ingestExternalEventsDetailed([v6]);
          expect(rV6.accepted).toBe(0);
          expect(rV6.deduplicated).toBe(0);
          expect(rV6.failedEventIds).toEqual([eid]);
          await OutboxModel.collection.updateOne(
            { outboxKey: `${eid}#2` },
            { $set: { createdAt: new Date(nowMs - 120_000) } },
          );
          await ClosureModel.collection.updateOne(
            { eventId: eid },
            { $set: { contentPersistedAt: new Date(nowMs - 120_000) } },
          );
          await s.svc.drainPendingFoldOutbox(5);
          const rowAfterDrain = await OutboxModel.findOne({ outboxKey: `${eid}#2` }).lean();
          const lcAfterDrain = await ClosureModel.findOne({ eventId: eid }).lean();
          expect(
            rowAfterDrain?.['status'] === 'abandoned' ||
              (rowAfterDrain === null &&
                (((lcAfterDrain?.['abandonedSeqs'] as number[] | undefined) ?? []).includes(2) ||
                  ((lcAfterDrain?.['outboxCompactedThroughSeq'] as number | undefined) ?? 0) >= 2)),
          ).toBe(true);
          const rV6Retry = await s.svc.ingestExternalEventsDetailed([v6]);
          expect(rV6Retry.accepted).toBe(1);
          expect((await EventModel.findOne({ eventId: eid }).lean())?.['title']).toBe('Open v6');
          expect((await EventModel.findOne({ eventId: eid }).lean())?.['revisionSeq']).toBe(3);

          // Case 4: stale v4 < v5 while a newer open rev is uncommitted immediately deduplicates.
          failNextLive = true;
          const v9 = mkVerEv(eid, 'Open v9', nowMs - 10_000);
          const v4 = mkVerEv(eid, 'Open v4', nowMs - 60_000);
          expect((await s.svc.ingestExternalEventsDetailed([v9])).failedEventIds).toEqual([eid]);
          const rV4 = await s.svc.ingestExternalEventsDetailed([v4]);
          expect(rV4.accepted).toBe(0);
          expect(rV4.deduplicated).toBe(1);
          expect(rV4.failedEventIds ?? []).toEqual([]);
          await s.svc.onModuleDestroy();
        }

        // Case 2: close v5 committed -> close v7 live write fails -> older close v6 returns failedEventIds.
        {
          let failNextLive = false;
          const s = await initStack({
            interceptEvUpdate: async (orig, f, u) => {
              if (failNextLive) {
                failNextLive = false;
                throw new Error('injected close write fail');
              }
              return orig(f, u);
            },
          });
          const eid = 'mongo-uncomm-close';
          const mkClose = (title: string, offsetMs: number) =>
            mkVerEv(eid, title, nowMs - offsetMs, {
              metadata: { ongoing: false, endDate: new Date(nowMs - 80_000).toISOString() },
            });
          expect(
            (await s.svc.ingestExternalEventsDetailed([mkClose('Close v5', 50_000)])).accepted,
          ).toBe(1);
          failNextLive = true;
          expect(
            (await s.svc.ingestExternalEventsDetailed([mkClose('Close v7', 30_000)]))
              .failedEventIds,
          ).toEqual([eid]);
          const rCloseV6 = await s.svc.ingestExternalEventsDetailed([mkClose('Close v6', 40_000)]);
          expect(rCloseV6.accepted).toBe(0);
          expect(rCloseV6.deduplicated).toBe(0);
          expect(rCloseV6.failedEventIds).toEqual([eid]);
          // Age out uncommitted rev 2 and drain so closed watermark rolls back to v5, allowing v6 retry to commit rev 3.
          await OutboxModel.collection.updateOne(
            { outboxKey: `${eid}#2` },
            { $set: { createdAt: new Date(nowMs - 120_000) } },
          );
          await ClosureModel.collection.updateOne(
            { eventId: eid },
            { $set: { contentPersistedAt: new Date(nowMs - 120_000) } },
          );
          await s.svc.drainPendingFoldOutbox(5);
          const closeV6Retry = await s.svc.ingestExternalEventsDetailed([
            mkClose('Close v6', 40_000),
          ]);
          expect(closeV6Retry.accepted).toBe(1);
          const liveCloseAfter = await EventModel.findOne({ eventId: eid }).lean();
          expect(liveCloseAfter?.['title']).toBe('Close v6');
          expect(liveCloseAfter?.['revisionSeq']).toBe(3);
          await s.svc.onModuleDestroy();
        }

        // Case 3: open v5 committed -> close v7 live write fails -> newer open v8 returns failedEventIds while direct repo returns accepted:false + supersededByUncommitted:true.
        {
          let failNextLive = false;
          const s = await initStack({
            interceptEvUpdate: async (orig, f, u) => {
              if (failNextLive) {
                failNextLive = false;
                throw new Error('injected close write fail');
              }
              return orig(f, u);
            },
          });
          const eid = 'mongo-uncomm-reopen';
          const v5 = mkVerEv(eid, 'Open v5', nowMs - 50_000);
          const closeV7 = mkVerEv(eid, 'Close v7', nowMs - 30_000, {
            metadata: { ongoing: false, endDate: new Date(nowMs - 80_000).toISOString() },
          });
          const openV8 = mkVerEv(eid, 'Open v8', nowMs - 20_000);
          expect((await s.svc.ingestExternalEventsDetailed([v5])).accepted).toBe(1);
          failNextLive = true;
          expect((await s.svc.ingestExternalEventsDetailed([closeV7])).failedEventIds).toEqual([
            eid,
          ]);
          const directRes = await s.r.upsertEvent(openV8);
          expect(directRes.accepted).toBe(false);
          expect(directRes.supersededByUncommitted).toBe(true);
          const svcRes = await s.svc.ingestExternalEventsDetailed([openV8]);
          expect(svcRes.accepted).toBe(0);
          expect(svcRes.deduplicated).toBe(0);
          expect(svcRes.failedEventIds).toEqual([eid]);
          await s.svc.onModuleDestroy();
        }

        // Case 5: concurrent writer commits v7 during wait -> v6 cleanly returns deduplicated:1 with no failure.
        {
          let failNextLive = false;
          const s1 = await initStack({
            interceptEvUpdate: async (orig, f, u) => {
              if (failNextLive) {
                failNextLive = false;
                throw new Error('injected pause fail');
              }
              return orig(f, u);
            },
          });
          const s2 = await initStack();
          const eid = 'mongo-uncomm-concurrent-commit';
          const v5 = mkVerEv(eid, 'Conc v5', nowMs - 50_000);
          const v6 = mkVerEv(eid, 'Conc v6', nowMs - 40_000);
          const v7 = mkVerEv(eid, 'Conc v7', nowMs - 30_000);
          expect((await s1.svc.ingestExternalEventsDetailed([v5])).accepted).toBe(1);
          failNextLive = true;
          expect((await s1.svc.ingestExternalEventsDetailed([v7])).failedEventIds).toEqual([eid]);
          const waitTimer = setTimeout(() => {
            void s2.svc.ingestExternalEventsDetailed([v7]);
          }, 10);
          const rV6 = await s1.svc.ingestExternalEventsDetailed([v6]);
          clearTimeout(waitTimer);
          expect(rV6.accepted).toBe(0);
          expect(rV6.deduplicated).toBe(1);
          expect(rV6.failedEventIds ?? []).toEqual([]);
          expect((await EventModel.findOne({ eventId: eid }).lean())?.['title']).toBe('Conc v7');
          await Promise.all([s1.svc.onModuleDestroy(), s2.svc.onModuleDestroy()]);
        }

        // Case 6: 3 replicas with 10% transient DB faults across 40 events never end below their newest acknowledged revision.
        {
          await clearAll();
          await Promise.all([FoldEntryModel18i.deleteMany({}), FoldCursorModel18i.deleteMany({})]);
          const replicas = await Promise.all([
            initStack({ faultProb: 0.1 }),
            initStack({ faultProb: 0.1 }),
            initStack({ faultProb: 0.1 }),
          ]);
          const clean = await initStack();
          const maxAckVer = new Map<string, number>();
          const eventIds = Array.from({ length: 40 }, (_, i) => `mongo-fault-ev-${i}`);
          for (const eid of eventIds) {
            await clean.svc.ingestExternalEventsDetailed([
              mkVerEv(eid, `${eid}-v1`, nowMs - 100_000),
            ]);
            maxAckVer.set(eid, 1);
          }
          for (let ver = 2; ver <= 4; ver += 1) {
            await Promise.all(
              eventIds.map(async (eid, idx) => {
                const rep = replicas[(idx + ver) % replicas.length]!;
                const ev = mkVerEv(eid, `${eid}-v${ver}`, nowMs - (100 - ver * 10) * 1_000);
                const res = await rep.svc.ingestExternalEventsDetailed([ev]);
                if (res.accepted > 0 || res.deduplicated > 0) {
                  maxAckVer.set(eid, Math.max(maxAckVer.get(eid) ?? 0, ver));
                }
              }),
            );
          }
          // Age out any uncommitted staging rows and drain so every unretried failure is abandoned.
          await OutboxModel.collection.updateMany(
            { status: 'staging' },
            { $set: { createdAt: new Date(nowMs - 120_000) } },
          );
          await ClosureModel.collection.updateMany(
            {},
            { $set: { contentPersistedAt: new Date(nowMs - 120_000) } },
          );
          await clean.svc.drainPendingFoldOutbox(50);
          let lostCount = 0;
          for (const eid of eventIds) {
            const live = await clean.r.getEventById(eid);
            const title = live?.title ?? '';
            const m = /-v(\d+)$/.exec(title);
            const liveVer = m ? Number(m[1]) : 0;
            if (liveVer < (maxAckVer.get(eid) ?? 1)) {
              lostCount += 1;
            }
          }
          expect(lostCount).toBe(0);
          await Promise.all([
            ...replicas.map((s) => s.svc.onModuleDestroy()),
            clean.svc.onModuleDestroy(),
          ]);
        }
      }
    } finally {
      restoreAll();
    }
  }, 120_000);
});
