import mongoose from 'mongoose';
import type { ModuleRef } from '@nestjs/core';
import { GlobalEventAggregationService } from '@veritas/analysis';
import {
  FoldJournalCursorModel,
  FoldJournalModel,
  FoldJournalRepository,
  GlobalEventClosureModel,
  GlobalEventFoldOutboxModel,
  GlobalEventModel,
  GlobalEventRepository,
  ZoneAggregationReadError,
} from '@veritas/ingestion';
import { EventsController } from '../../src/app/controllers/events.controller';

const MONGO_URI = process.env['MONGODB_TEST_URI'];
const describeMongo = MONGO_URI ? describe : describe.skip;

function wrapModel(model: mongoose.Model<Record<string, unknown>>) {
  return {
    find: async (
      filter: Record<string, unknown> = {},
      opts: {
        projection?: Record<string, 0 | 1>;
        sort?: Record<string, 1 | -1>;
        skip?: number;
        limit?: number;
        lean?: boolean;
        maxTimeMS?: number;
      } = {},
    ) => {
      let q = model.find(filter);
      if (opts.projection) q = q.select(opts.projection);
      if (opts.sort) q = q.sort(opts.sort);
      if (opts.skip) q = q.skip(opts.skip);
      if (opts.limit) q = q.limit(opts.limit);
      if (opts.maxTimeMS) q = q.maxTimeMS(opts.maxTimeMS);
      return opts.lean ? q.lean().exec() : q.exec();
    },
    findOne: async (
      filter: Record<string, unknown> = {},
      opts: { projection?: Record<string, 0 | 1>; lean?: boolean; maxTimeMS?: number } = {},
    ) => {
      let q = model.findOne(filter);
      if (opts.projection) q = q.select(opts.projection);
      if (opts.maxTimeMS) q = q.maxTimeMS(opts.maxTimeMS);
      return opts.lean ? q.lean().exec() : q.exec();
    },
    create: async (doc: Record<string, unknown>) => model.create(doc),
    updateMany: async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
      const res = await model.updateMany(filter, update).exec();
      return res.modifiedCount ?? 0;
    },
    updateById: async (id: string, update: Record<string, unknown>) =>
      model.findByIdAndUpdate(id, update, { new: true }).exec(),
    deleteMany: async (filter: Record<string, unknown>) => {
      const res = await model.deleteMany(filter).exec();
      return res.deletedCount ?? 0;
    },
    aggregate: async (
      pipeline: Array<Record<string, unknown>>,
      opts: { maxTimeMS?: number } = {},
    ) => {
      const agg = model.aggregate(pipeline as never);
      if (opts.maxTimeMS) agg.option({ maxTimeMS: opts.maxTimeMS });
      return agg.exec();
    },
    ensureIndexes: async () => {
      await model.createIndexes();
    },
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
      corruptBatch.push({ ...fb, revisionSeq: 2, timestamp: 't'.repeat(1_000_000), lastCommittedSnapshot: fb });
      corruptClosures.push({ eventId: eid, revisionSeq: 2, liveCommittedSeq: 0, lastAbandonedSeq: 0, abandonedSeqs: [], source: 'Cloudflare Radar' });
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
      hugeIdClosures.push({ eventId: eid, revisionSeq: 2, liveCommittedSeq: 0, lastAbandonedSeq: 0, abandonedSeqs: [], source: 'Cloudflare Radar' });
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
      { eventId: eidAb, revisionSeq: 2, liveCommittedSeq: 1, lastAbandonedSeq: 2, abandonedSeqs: [2], source: 'Cloudflare Radar' },
      { eventId: eidInv, revisionSeq: 1, liveCommittedSeq: 1, lastAbandonedSeq: 0, abandonedSeqs: [], source: 'Cloudflare Radar' },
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
    const stages = (exp[0] as { stages?: Array<Record<string, unknown>> } | undefined)?.stages ?? [];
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
    await Promise.all([EventModel.deleteMany({}), ClosureModel.deleteMany({}), OutboxModel.deleteMany({})]);
    await ClosureModel.collection.insertOne({ eventId: null, revisionSeq: 1, liveCommittedSeq: 0, lastAbandonedSeq: 1, abandonedSeqs: [1] });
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
    const exp = await EventModel.collection.aggregate(capturedPipe as never, { explain: true }).toArray();
    const stages = (exp[0] as { stages?: Array<Record<string, unknown>> } | undefined)?.stages ?? [];
    const lookupStats = stages.find((s) => '$lookup' in s) as { totalDocsExamined?: number; totalKeysExamined?: number } | undefined;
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
      { eventId: 'nan-legacy', revisionSeq: 1, liveCommittedSeq: 1, lastAbandonedSeq: 0, abandonedSeqs: [] },
      { eventId: 'inf-fb', revisionSeq: 2, liveCommittedSeq: 1, lastAbandonedSeq: 2, abandonedSeqs: [2] },
    ]);
    expect(
      await repo.aggregateZoneActivity({ cellDeg: 6, sinceMs: 24 * 3_600_000, recentMs: 6 * 3_600_000 }),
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
    await Promise.all([EventModel.deleteMany({}), ClosureModel.deleteMany({}), OutboxModel.deleteMany({})]);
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
    expect((await ClosureModel.findOne({ eventId: eid3 }).lean())?.['foldPublishedSeq'] ?? 0).toBe(0);

    // 4. Committed rev 1 + 70 abandoned failed writes + committed rev 72 drains BOTH [1, 72] into Fold journal.
    await Promise.all([EventModel.deleteMany({}), ClosureModel.deleteMany({}), OutboxModel.deleteMany({})]);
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
    expect(Number(ledgerAfterFinal?.['abandonedSeqsOverflowThroughSeq'] ?? 0)).toBeGreaterThanOrEqual(1);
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
    await Promise.all([EventModel.deleteMany({}), ClosureModel.deleteMany({}), OutboxModel.deleteMany({})]);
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
    const netErr = () => Object.assign(new Error('connection reset'), { name: 'MongoNetworkError' });
    const origClFind = repos['GlobalEventClosure']!.find;
    const origClFindOne = repos['GlobalEventClosure']!.findOne;
    const origObFind = repos['GlobalEventFoldOutbox']!.find;
    const origObFindOne = repos['GlobalEventFoldOutbox']!.findOne;
    const origObAgg = repos['GlobalEventFoldOutbox']!.aggregate;
    const origEvAgg = repos['GlobalEvent']!.aggregate;

    const faultCtrl = new EventsController({} as never, repo as never);
    repos['GlobalEventClosure']!.find = async () => { throw netErr(); };
    repos['GlobalEventClosure']!.findOne = async () => { throw netErr(); };
    await expect(faultCtrl.getRecent('10')).rejects.toMatchObject({ status: 503 });
    await expect(faultCtrl.getDivergence('10', '48')).rejects.toMatchObject({ status: 503 });
    repos['GlobalEventClosure']!.find = origClFind;
    repos['GlobalEventClosure']!.findOne = origClFindOne;
    expect(await faultCtrl.getRecent('10')).toHaveLength(2);

    await ClosureModel.updateOne({ eventId: 'fault-ev-2' }, { $unset: { liveCommittedSeq: 1 } });
    repos['GlobalEventFoldOutbox']!.find = async () => { throw netErr(); };
    repos['GlobalEventFoldOutbox']!.findOne = async () => { throw netErr(); };
    repos['GlobalEventFoldOutbox']!.aggregate = async () => { throw netErr(); };
    const partialCtrl = new EventsController({} as never, repo as never);
    expect((await partialCtrl.getRecent('10')).map((e) => e.id)).toEqual(['fault-ev-1']);
    repos['GlobalEventFoldOutbox']!.find = origObFind;
    repos['GlobalEventFoldOutbox']!.findOne = origObFindOne;
    repos['GlobalEventFoldOutbox']!.aggregate = origObAgg;
    expect((await partialCtrl.getRecent('10')).map((e) => e.id).sort()).toEqual(['fault-ev-1', 'fault-ev-2']);

    repos['GlobalEvent']!.aggregate = async () => { throw netErr(); };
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
      await Promise.all([EventModel.deleteMany({}), ClosureModel.deleteMany({}), OutboxModel.deleteMany({})]);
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
    await Promise.all([EventModel.deleteMany({}), ClosureModel.deleteMany({}), OutboxModel.deleteMany({})]);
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
      { _id: mongoose.mongo.Long.fromString('9007199254740993'), eventId: `${sharedPrefix}-long`, lng: 7 },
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
      { eventId: { $in: [`${sharedPrefix}-str`, `${sharedPrefix}-bin0`, `${sharedPrefix}-bin128`] } },
      { $set: { revisionSeq: 2, liveCommittedSeq: 1 } },
    );
    expect(await ctrl.getSurgeZones()).toBeDefined();

    // 3. Later hydration batch MongoNetworkError on 65 real MongoDB events preserves 64 verified events uncached.
    await Promise.all([EventModel.deleteMany({}), ClosureModel.deleteMany({}), OutboxModel.deleteMany({})]);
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
      bulkCls.push({ eventId: eid, revisionSeq: 1, liveCommittedSeq: 1, lastAbandonedSeq: 0, abandonedSeqs: [] });
    }
    await EventModel.collection.insertMany(bulkEvs);
    await ClosureModel.collection.insertMany(bulkCls);
    const origEvAgg = repos['GlobalEvent']!.aggregate;
    let hydCall = 0;
    repos['GlobalEvent']!.aggregate = async (p, opts) => {
      const m = (p[0]?.['$match'] ?? {}) as Record<string, unknown>;
      if (m['eventId'] && typeof m['eventId'] === 'object' && '$in' in (m['eventId'] as Record<string, unknown>)) {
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
});
