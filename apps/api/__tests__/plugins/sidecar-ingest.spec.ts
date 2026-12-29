import type { INestApplication } from '@nestjs/common';
import { APP_GUARD, type ModuleRef } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { GlobalEventAggregationService, type GlobalEvent } from '@veritas/analysis';
import {
  IngestionService,
  InvestigationRepository,
  SIDECAR_NODES_CONFIG,
  SidecarIngestService,
  WebSearchService,
} from '@veritas/ingestion';
import { InvestigationEvidenceService } from '../../../../libs/ingestion/src/lib/services/investigation-evidence.service';
import {
  filterShareableRecords,
  isLocalOnlyRecord,
  type SidecarNodeConfig,
} from '@veritas/shared/types';
import { CapabilitiesController } from '../../src/app/controllers/capabilities.controller';
import { SidecarIngestController } from '../../src/app/controllers/sidecar-ingest.controller';
import { ApiKeyGuard } from '../../src/app/guards/api-key.guard';
import { SidecarNodeAuthGuard } from '../../src/app/guards/sidecar-node-auth.guard';

const GLOBAL_API_KEY = 'veritas-global-admin-secret';
const NODE_ALPHA_TOKEN = 'node-alpha-bearer-secret-123';
const NODE_BETA_TOKEN = 'node-beta-bearer-secret-456';
const NODE_EVENTS_ONLY_TOKEN = 'node-events-only-secret-789';
const NODE_DISABLED_TOKEN = 'node-disabled-secret-000';

const DEFAULT_NODES: SidecarNodeConfig[] = [
  {
    nodeId: 'rf-edge-01',
    name: 'Rooftop RF Station',
    token: NODE_ALPHA_TOKEN,
    collectorType: 'sigdigger-sidecar',
    defaultPrivacyScope: 'local-only',
    collectorGeo: { lat: 37.7749, lng: -122.4194, label: 'SF Lab', altitudeM: 25 },
    rateLimitPerMinute: 100,
  },
  {
    nodeId: 'ground-02',
    name: 'Ground Station 2',
    token: NODE_BETA_TOKEN,
    collectorType: 'ground-station',
    defaultPrivacyScope: 'shareable',
    rateLimitPerMinute: 2,
  },
  {
    nodeId: 'events-only-03',
    name: 'Events Only Node',
    token: NODE_EVENTS_ONLY_TOKEN,
    collectorType: 'mesh-gateway',
    allowedScopes: ['events'],
    rateLimitPerMinute: 50,
  },
  {
    nodeId: 'disabled-04',
    name: 'Disabled Node',
    token: NODE_DISABLED_TOKEN,
    collectorType: 'mesh-gateway',
    enabled: false,
  },
];

async function createSidecarTestApp(
  nodes: SidecarNodeConfig[],
  opts?: { foldJournal?: { enabled: boolean; append: jest.Mock } },
) {
  const persistedEvents: GlobalEvent[] = [];
  const emittedEvents: GlobalEvent[] = [];
  const investigations = new Map<string, { id: string; evidenceSeeds: Array<Record<string, unknown>> }>([
    ['inv-1', { id: 'inv-1', evidenceSeeds: [] }],
  ]);

  const eventRepo = {
    upsertEvent: jest.fn(async (event: GlobalEvent) => {
      persistedEvents.push(event);
    }),
  };

  const fakeModuleRef = { get: jest.fn() } as unknown as ModuleRef;
  const globalEvents = new GlobalEventAggregationService(
    fakeModuleRef,
    eventRepo,
    opts?.foldJournal,
    [],
    undefined,
    [],
  );
  const sub = globalEvents.events$.subscribe((ev) => emittedEvents.push(ev));

  const mockInvestigationRepo = {
    findById: jest.fn(async (id: string) => investigations.get(id) ?? null),
    addEvidenceSeed: jest.fn(async (id: string, seed: Record<string, unknown>) => {
      const inv = investigations.get(id);
      if (!inv) throw new Error(`Not found: ${id}`);
      inv.evidenceSeeds.push(seed);
      return inv;
    }),
  };

  const mockEvidenceService = {
    prepareSeed: jest.fn(async (seed: Record<string, unknown>) => ({
      ...seed,
      status: 'processed',
      label: (seed['label'] as string) || String(seed['value']),
    })),
  };

  const mockIngestion = {
    getConnectorCapability: () => [{ platform: 'rss', status: 'live' }],
  };

  const mockWebSearch = { providers: [] };

  const moduleRef = await Test.createTestingModule({
    controllers: [SidecarIngestController, CapabilitiesController],
    providers: [
      { provide: APP_GUARD, useClass: ApiKeyGuard },
      SidecarNodeAuthGuard,
      SidecarIngestService,
      { provide: SIDECAR_NODES_CONFIG, useValue: nodes },
      { provide: GlobalEventAggregationService, useValue: globalEvents },
      { provide: InvestigationRepository, useValue: mockInvestigationRepo },
      { provide: InvestigationEvidenceService, useValue: mockEvidenceService },
      { provide: IngestionService, useValue: mockIngestion },
      { provide: WebSearchService, useValue: mockWebSearch },
    ],
  }).compile();

  const app: INestApplication = moduleRef.createNestApplication();
  await app.init();
  await app.listen(0, '127.0.0.1');
  const baseUrl = await app.getUrl();

  return {
    app,
    baseUrl,
    persistedEvents,
    emittedEvents,
    investigations,
    eventRepo,
    mockInvestigationRepo,
    close: async () => {
      sub.unsubscribe();
      globalEvents.onModuleDestroy();
      await app.close();
    },
  };
}

describe('VF-06 Sidecar Push/Webhook Ingestion Bridge', () => {
  const originalApiKey = process.env['VERITAS_API_KEY'];

  beforeEach(() => {
    process.env['VERITAS_API_KEY'] = GLOBAL_API_KEY;
  });

  afterEach(() => {
    if (originalApiKey === undefined) {
      delete process.env['VERITAS_API_KEY'];
    } else {
      process.env['VERITAS_API_KEY'] = originalApiKey;
    }
  });

  it('enforces per-node bearer auth, scope isolation, global key rejection, and zero token leakage', async () => {
    const ctx = await createSidecarTestApp(DEFAULT_NODES);
    try {
      const samplePayload = {
        events: [
          {
            id: 'rf-1',
            category: 'rf-comms',
            severity: 'medium',
            title: 'Carrier spike at 144.39 MHz',
            timestamp: '2026-12-27T12:00:00.000Z',
            location: { lat: 37.77, lng: -122.42, label: 'San Francisco' },
          },
        ],
      };

      // Missing bearer -> 401
      const missingRes = await fetch(`${ctx.baseUrl}/plugins/ingest/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(samplePayload),
      });
      expect(missingRes.status).toBe(401);

      // Invalid bearer -> 401
      const badTokenRes = await fetch(`${ctx.baseUrl}/plugins/ingest/events`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer completely-wrong-token',
        },
        body: JSON.stringify(samplePayload),
      });
      expect(badTokenRes.status).toBe(401);

      // Global VERITAS_API_KEY rejected on sidecar ingest -> 403
      const globalKeyRes = await fetch(`${ctx.baseUrl}/plugins/ingest/events`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${GLOBAL_API_KEY}`,
        },
        body: JSON.stringify(samplePayload),
      });
      expect(globalKeyRes.status).toBe(403);

      // Wrong x-veritas-node-id -> 403
      const mismatchRes = await fetch(`${ctx.baseUrl}/plugins/ingest/events`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${NODE_ALPHA_TOKEN}`,
          'x-veritas-node-id': 'ground-02',
        },
        body: JSON.stringify(samplePayload),
      });
      expect(mismatchRes.status).toBe(403);

      // Disabled node -> 403
      const disabledRes = await fetch(`${ctx.baseUrl}/plugins/ingest/events`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${NODE_DISABLED_TOKEN}`,
        },
        body: JSON.stringify(samplePayload),
      });
      expect(disabledRes.status).toBe(403);

      // Unauthorized scope (events-only node calling heartbeat) -> 403
      const wrongScopeRes = await fetch(`${ctx.baseUrl}/plugins/ingest/heartbeat`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${NODE_EVENTS_ONLY_TOKEN}`,
        },
        body: JSON.stringify({ status: 'ok' }),
      });
      expect(wrongScopeRes.status).toBe(403);

      // GET /plugins/ingest/nodes requires global VERITAS_API_KEY
      const nodesNoKey = await fetch(`${ctx.baseUrl}/plugins/ingest/nodes`);
      expect(nodesNoKey.status).toBe(401);

      const nodesOk = await fetch(`${ctx.baseUrl}/plugins/ingest/nodes`, {
        headers: { 'x-api-key': GLOBAL_API_KEY },
      });
      expect(nodesOk.status).toBe(200);
      const nodesText = await nodesOk.text();
      expect(nodesText).not.toContain(NODE_ALPHA_TOKEN);
      expect(nodesText).not.toContain(NODE_BETA_TOKEN);
      expect(nodesText).not.toContain(NODE_EVENTS_ONLY_TOKEN);
      expect(nodesText).not.toContain(NODE_DISABLED_TOKEN);
    } finally {
      await ctx.close();
    }
  });

  it('rejects unconfigured nodes with 403', async () => {
    const ctx = await createSidecarTestApp([]);
    try {
      const res = await fetch(`${ctx.baseUrl}/plugins/ingest/heartbeat`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${NODE_ALPHA_TOKEN}`,
        },
        body: JSON.stringify({ status: 'ok' }),
      });
      expect(res.status).toBe(403);
    } finally {
      await ctx.close();
    }
  });

  it('rejects malformed payloads with 400 across events, evidence-seeds, and heartbeat', async () => {
    const ctx = await createSidecarTestApp(DEFAULT_NODES);
    const headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${NODE_ALPHA_TOKEN}`,
    };
    try {
      const badBodies: Array<[string, unknown]> = [
        ['/plugins/ingest/events', { events: [] }],
        ['/plugins/ingest/events', { events: [{ id: '1', category: 'bogus', severity: 'low', title: 'x', timestamp: '2026-12-27T12:00:00Z', location: { lat: 0, lng: 0, label: 'x' } }] }],
        ['/plugins/ingest/events', { events: [{ id: '1', category: 'rf-comms', severity: 'low', title: 'x', timestamp: '2026-02-31T00:00:00Z', location: { lat: 0, lng: 0, label: 'x' } }] }],
        ['/plugins/ingest/events', { events: [{ id: '1', category: 'rf-comms', severity: 'low', title: 'x', timestamp: '2026-12-27T12:00:00Z', location: { lat: 99, lng: 0, label: 'x' } }] }],
        ['/plugins/ingest/events', { unexpectedField: true, events: [{ id: '1', category: 'rf-comms', severity: 'low', title: 'x', timestamp: '2026-12-27T12:00:00Z', location: { lat: 0, lng: 0, label: 'x' } }] }],
        ['/plugins/ingest/evidence-seeds', { investigationId: 'inv-1', seeds: [{ kind: 'invalid', value: 'x' }] }],
        ['/plugins/ingest/evidence-seeds', { investigationId: 'inv-1', seeds: [{ kind: 'rf-capture', value: 'x', privacyScope: 'public' }] }],
        ['/plugins/ingest/heartbeat', { status: 'broken' }],
      ];

      for (const [endpoint, body] of badBodies) {
        const res = await fetch(`${ctx.baseUrl}${endpoint}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
        });
        expect({ endpoint, status: res.status }).toEqual({ endpoint, status: 400 });
      }
    } finally {
      await ctx.close();
    }
  });

  it('stamps provenance, preserves local-only default, emits live, persists, and deduplicates replays', async () => {
    const ctx = await createSidecarTestApp(DEFAULT_NODES);
    const headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${NODE_ALPHA_TOKEN}`,
    };
    try {
      const payload = {
        batchId: 'batch-alpha-1',
        events: [
          {
            id: 'rf-100',
            category: 'rf-comms',
            severity: 'high',
            title: 'APRS burst detected',
            timestamp: '2026-12-27T12:00:00.000Z',
            location: { lat: 37.77, lng: -122.42, label: 'SF Bay' },
            metadata: {
              freqMhz: 144.39,
              // Attempted spoofing must be overwritten by server stamp
              collectorNodeId: 'spoofed-node',
              privacyScope: 'shareable',
            },
          },
          {
            id: 'rf-101',
            category: 'orbital',
            severity: 'medium',
            title: 'Weather satellite pass',
            timestamp: '2026-12-27T12:01:00.000Z',
            location: { lat: 37.9, lng: -122.1, label: 'East Bay' },
            privacyScope: 'shareable',
          },
        ],
      };

      const res1 = await fetch(`${ctx.baseUrl}/plugins/ingest/events`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });
      expect(res1.status).toBe(201);
      const body1 = await res1.json();
      expect(body1).toEqual({
        accepted: 2,
        deduplicated: 0,
        eventIds: ['sidecar:rf-edge-01:rf-100', 'sidecar:rf-edge-01:rf-101'],
      });

      expect(ctx.emittedEvents).toHaveLength(2);
      expect(ctx.persistedEvents).toHaveLength(2);

      const first = ctx.emittedEvents[0]!;
      expect(first.provenance?.privacyScope).toBe('local-only');
      expect(first.metadata['collectorNodeId']).toBe('rf-edge-01');
      expect(first.metadata['collectorType']).toBe('sigdigger-sidecar');
      expect(first.metadata['collectorGeo']).toEqual({
        lat: 37.7749,
        lng: -122.4194,
        label: 'SF Lab',
        altitudeM: 25,
      });
      expect(first.metadata['privacyScope']).toBe('local-only');
      expect(isLocalOnlyRecord(first)).toBe(true);

      const second = ctx.emittedEvents[1]!;
      expect(isLocalOnlyRecord(second)).toBe(false);
      expect(filterShareableRecords(ctx.emittedEvents)).toEqual([second]);

      // Replay exact batchId -> deduplicated, zero extra emissions
      const resBatchReplay = await fetch(`${ctx.baseUrl}/plugins/ingest/events`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });
      expect(await resBatchReplay.json()).toEqual({
        accepted: 0,
        deduplicated: 2,
        eventIds: [],
      });

      // Replay item id without batchId -> deduplicated
      const resItemReplay = await fetch(`${ctx.baseUrl}/plugins/ingest/events`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ events: [payload.events[0]] }),
      });
      expect(await resItemReplay.json()).toEqual({
        accepted: 0,
        deduplicated: 1,
        eventIds: [],
      });
      expect(ctx.emittedEvents).toHaveLength(2);
      expect(ctx.persistedEvents).toHaveLength(2);
    } finally {
      await ctx.close();
    }
  });

  it('attaches evidence seeds with provenance, enforces replay dedup, and returns 404 for unknown investigation', async () => {
    const ctx = await createSidecarTestApp(DEFAULT_NODES);
    const headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${NODE_ALPHA_TOKEN}`,
    };
    try {
      // Unknown investigation -> 404 (and does not poison replay cache)
      const missingInv = await fetch(`${ctx.baseUrl}/plugins/ingest/evidence-seeds`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          investigationId: 'inv-missing',
          batchId: 'seed-b1',
          seeds: [{ kind: 'rf-capture', value: 'capture://144.39/1' }],
        }),
      });
      expect(missingInv.status).toBe(404);

      const okRes = await fetch(`${ctx.baseUrl}/plugins/ingest/evidence-seeds`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          investigationId: 'inv-1',
          batchId: 'seed-b1',
          seeds: [
            { kind: 'rf-capture', value: 'capture://144.39/1', idempotencyKey: 'rf-seed-1' },
            { kind: 'telemetry-packet', value: 'pkt://mesh/99' },
          ],
        }),
      });
      expect(okRes.status).toBe(201);
      const body = (await okRes.json()) as { accepted: number; deduplicated: number; seedIds: string[] };
      expect(body.accepted).toBe(2);
      expect(body.deduplicated).toBe(0);
      expect(body.seedIds).toHaveLength(2);

      const savedSeeds = ctx.investigations.get('inv-1')!.evidenceSeeds;
      expect(savedSeeds).toHaveLength(2);
      expect(isLocalOnlyRecord(savedSeeds[0]!)).toBe(true);
      expect((savedSeeds[0]!['metadata'] as Record<string, unknown>)['collectorNodeId']).toBe(
        'rf-edge-01',
      );

      // Replay by idempotencyKey + content hash -> both deduped
      const replayRes = await fetch(`${ctx.baseUrl}/plugins/ingest/evidence-seeds`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          investigationId: 'inv-1',
          seeds: [
            { kind: 'rf-capture', value: 'capture://144.39/1', idempotencyKey: 'rf-seed-1' },
            { kind: 'telemetry-packet', value: 'pkt://mesh/99' },
          ],
        }),
      });
      expect((await replayRes.json()).accepted).toBe(0);
      expect(ctx.investigations.get('inv-1')!.evidenceSeeds).toHaveLength(2);
    } finally {
      await ctx.close();
    }
  });

  it('enforces per-node rate limits (429) and surfaces heartbeats in /nodes and /capabilities', async () => {
    const ctx = await createSidecarTestApp(DEFAULT_NODES);
    try {
      // Initial state: ground-02 is offline
      const capsBefore = await fetch(`${ctx.baseUrl}/capabilities`, {
        headers: { 'x-api-key': GLOBAL_API_KEY },
      });
      expect(capsBefore.status).toBe(200);
      const capsBeforeJson = await capsBefore.json();
      expect(capsBeforeJson.sidecarIngest.available).toBe(true);
      expect(capsBeforeJson.sidecarIngest.onlineNodes).toBe(0);

      // ground-02 has rateLimitPerMinute = 2
      const hb1 = await fetch(`${ctx.baseUrl}/plugins/ingest/heartbeat`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${NODE_BETA_TOKEN}`,
        },
        body: JSON.stringify({ status: 'ok', detail: 'dish locked' }),
      });
      expect(hb1.status).toBe(201);

      const hb2 = await fetch(`${ctx.baseUrl}/plugins/ingest/heartbeat`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${NODE_BETA_TOKEN}`,
        },
        body: JSON.stringify({ status: 'ok', detail: 'tracking NOAA-19' }),
      });
      expect(hb2.status).toBe(201);

      // 3rd request within 60s -> 429
      const hb3 = await fetch(`${ctx.baseUrl}/plugins/ingest/heartbeat`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${NODE_BETA_TOKEN}`,
        },
        body: JSON.stringify({ status: 'ok' }),
      });
      expect(hb3.status).toBe(429);

      // Alpha node unaffected by ground-02 rate limit
      const alphaHb = await fetch(`${ctx.baseUrl}/plugins/ingest/heartbeat`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${NODE_ALPHA_TOKEN}`,
        },
        body: JSON.stringify({ status: 'ok' }),
      });
      expect(alphaHb.status).toBe(201);

      const capsAfter = await fetch(`${ctx.baseUrl}/capabilities`, {
        headers: { 'x-api-key': GLOBAL_API_KEY },
      });
      const capsAfterText = await capsAfter.text();
      expect(capsAfterText).not.toContain(NODE_ALPHA_TOKEN);
      expect(capsAfterText).not.toContain(NODE_BETA_TOKEN);
      const capsAfterJson = JSON.parse(capsAfterText);
      expect(capsAfterJson.sidecarIngest.onlineNodes).toBe(2);
      const ground = capsAfterJson.sidecarIngest.nodes.find(
        (n: { nodeId: string }) => n.nodeId === 'ground-02',
      );
      expect(ground.status).toBe('online');
      expect(ground.detail).toBe('tracking NOAA-19');
      expect(ground.rateLimitedCount).toBe(1);
    } finally {
      await ctx.close();
    }
  });

  it('returns 503 on DB persistence failure without poisoning replay keys and succeeds on retry (R56)', async () => {
    const foldJournal = { enabled: true, append: jest.fn(async () => 1) };
    const ctx = await createSidecarTestApp(DEFAULT_NODES, { foldJournal });
    const headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${NODE_ALPHA_TOKEN}`,
    };
    try {
      const singlePayload = {
        batchId: 'r56-fail-once-batch',
        events: [
          {
            id: 'rf-r56-1',
            idempotencyKey: 'rf-r56-key-1',
            category: 'rf-comms',
            severity: 'high',
            title: 'Transient DB failure event',
            timestamp: '2026-12-27T12:00:00.000Z',
            location: { lat: 37.77, lng: -122.42, label: 'SF Bay' },
          },
        ],
      };

      ctx.eventRepo.upsertEvent.mockRejectedValueOnce(new Error('mongo write timeout'));
      const failRes = await fetch(`${ctx.baseUrl}/plugins/ingest/events`, {
        method: 'POST',
        headers,
        body: JSON.stringify(singlePayload),
      });
      expect(failRes.status).toBe(503);
      expect(ctx.persistedEvents).toHaveLength(0);
      expect(ctx.emittedEvents).toHaveLength(0);
      expect(foldJournal.append).not.toHaveBeenCalled();

      const retryRes = await fetch(`${ctx.baseUrl}/plugins/ingest/events`, {
        method: 'POST',
        headers,
        body: JSON.stringify(singlePayload),
      });
      expect(retryRes.status).toBe(201);
      expect(await retryRes.json()).toEqual({
        accepted: 1,
        deduplicated: 0,
        eventIds: ['sidecar:rf-edge-01:rf-r56-1'],
      });
      expect(ctx.persistedEvents).toHaveLength(1);
      expect(ctx.emittedEvents).toHaveLength(1);
      expect(foldJournal.append).toHaveBeenCalledTimes(1);

      // Partial-batch failure: item 1 succeeds, item 2 fails -> 503; retry deduplicates item 1 and accepts item 2.
      const partialPayload = {
        batchId: 'r56-partial-batch',
        events: [
          {
            id: 'rf-r56-p1',
            idempotencyKey: 'rf-r56-pkey-1',
            category: 'rf-comms',
            severity: 'medium',
            title: 'Partial batch item 1',
            timestamp: '2026-12-27T12:05:00.000Z',
            location: { lat: 37.77, lng: -122.42, label: 'SF Bay' },
          },
          {
            id: 'rf-r56-p2',
            idempotencyKey: 'rf-r56-pkey-2',
            category: 'rf-comms',
            severity: 'medium',
            title: 'Partial batch item 2',
            timestamp: '2026-12-27T12:06:00.000Z',
            location: { lat: 37.78, lng: -122.41, label: 'SF Bay' },
          },
        ],
      };

      const origUpsert = ctx.eventRepo.upsertEvent.getMockImplementation()!;
      ctx.eventRepo.upsertEvent.mockImplementationOnce(origUpsert);
      ctx.eventRepo.upsertEvent.mockRejectedValueOnce(new Error('item 2 write error'));
      const partialFailRes = await fetch(`${ctx.baseUrl}/plugins/ingest/events`, {
        method: 'POST',
        headers,
        body: JSON.stringify(partialPayload),
      });
      expect(partialFailRes.status).toBe(503);
      expect(ctx.persistedEvents.map((e) => e.id)).toEqual([
        'sidecar:rf-edge-01:rf-r56-1',
        'sidecar:rf-edge-01:rf-r56-p1',
      ]);

      const partialRetryRes = await fetch(`${ctx.baseUrl}/plugins/ingest/events`, {
        method: 'POST',
        headers,
        body: JSON.stringify(partialPayload),
      });
      expect(partialRetryRes.status).toBe(201);
      expect(await partialRetryRes.json()).toEqual({
        accepted: 1,
        deduplicated: 1,
        eventIds: ['sidecar:rf-edge-01:rf-r56-p2'],
      });
      expect(ctx.persistedEvents.map((e) => e.id)).toEqual([
        'sidecar:rf-edge-01:rf-r56-1',
        'sidecar:rf-edge-01:rf-r56-p1',
        'sidecar:rf-edge-01:rf-r56-p2',
      ]);
      expect(ctx.emittedEvents).toHaveLength(3);
      expect(foldJournal.append).toHaveBeenCalledTimes(3);
    } finally {
      await ctx.close();
    }
  });

  it('recovers Fold closure via drainPendingFoldOutbox despite recorded sidecar idempotency key and returns 503 on exhausted CAS contention (R57)', async () => {
    const closures = new Map<
      string,
      {
        revisionSeq: number;
        foldPublishedSeq: number;
        liveCommittedSeq: number;
        outboxCompactedThroughSeq: number;
        closed: boolean;
        liveMatchesLedger: boolean;
        revisionSnapshots: Array<{
          seq: number;
          fingerprint: string;
          emitTs: number;
          event: Record<string, unknown>;
        }>;
      }
    >();
    const foldAppends: unknown[] = [];
    let foldReady = false;
    const foldJournal = {
      get enabled() {
        return foldReady;
      },
      tryInitialize: jest.fn(() => {
        foldReady = true;
        return true;
      }),
      append: jest.fn(async (events: unknown[]) => {
        foldAppends.push(...events);
        return events.length;
      }),
    };
    const ctx = await createSidecarTestApp(DEFAULT_NODES, { foldJournal });
    const headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${NODE_ALPHA_TOKEN}`,
    };
    const eventRepoExt = ctx.eventRepo as unknown as {
      getLifecycleState?: jest.Mock;
      markFoldPublished?: jest.Mock;
      listPendingFoldOutboxEventIds?: jest.Mock;
      upsertEvent: jest.Mock;
    };
    const origUpsert = eventRepoExt.upsertEvent.getMockImplementation()!;
    eventRepoExt.upsertEvent.mockImplementation(async (ev: Record<string, unknown>) => {
      const res = await origUpsert(ev);
      const id = ev['id'] as string;
      const meta = (ev['metadata'] ?? {}) as Record<string, unknown>;
      closures.set(id, {
        revisionSeq: 1,
        foldPublishedSeq: 0,
        liveCommittedSeq: 1,
        outboxCompactedThroughSeq: 0,
        closed: meta['ongoing'] === false && typeof meta['endDate'] === 'string',
        liveMatchesLedger: false,
        revisionSnapshots: [
          {
            seq: 1,
            fingerprint: 'fp-1',
            emitTs: Date.parse(String(ev['timestamp'])),
            event: ev,
          },
        ],
      });
      return res;
    });
    eventRepoExt.getLifecycleState = jest.fn(async (id: string) => closures.get(id) ?? null);
    eventRepoExt.markFoldPublished = jest.fn(async (id: string, seq: number) => {
      const row = closures.get(id);
      if (row) {
        row.foldPublishedSeq = Math.max(row.foldPublishedSeq, seq);
        row.revisionSnapshots = row.revisionSnapshots.filter((s) => s.seq > row.foldPublishedSeq);
      }
    });
    eventRepoExt.listPendingFoldOutboxEventIds = jest.fn(async () =>
      Array.from(closures.entries())
        .filter(([, r]) => r.foldPublishedSeq < r.revisionSeq)
        .map(([id]) => id),
    );
    try {
      const closedPayload = {
        batchId: 'r57-outbox-batch',
        events: [
          {
            id: 'rf-r57-outbox-1',
            idempotencyKey: 'rf-r57-outbox-key-1',
            category: 'rf-comms',
            severity: 'high',
            title: 'Closed RF outage',
            timestamp: '2026-12-27T12:00:00.000Z',
            location: { lat: 37.77, lng: -122.42, label: 'SF Bay' },
            metadata: { ongoing: false, endDate: '2026-12-27T12:30:00.000Z' },
          },
        ],
      };
      const firstRes = await fetch(`${ctx.baseUrl}/plugins/ingest/events`, {
        method: 'POST',
        headers,
        body: JSON.stringify(closedPayload),
      });
      expect(firstRes.status).toBe(201);
      // Fold was unavailable at ingest time; replaying with same idempotency key is deduped.
      expect(foldAppends).toHaveLength(0);
      const replayRes = await fetch(`${ctx.baseUrl}/plugins/ingest/events`, {
        method: 'POST',
        headers,
        body: JSON.stringify(closedPayload),
      });
      expect(replayRes.status).toBe(201);
      expect(await replayRes.json()).toEqual({ accepted: 0, deduplicated: 1, eventIds: [] });

      // Independent outbox sweep retries Fold init and publishes post-TTL closure (liveMatchesLedger: false).
      const sweep = await ctx.app.get(GlobalEventAggregationService).drainPendingFoldOutbox();
      expect(sweep).toEqual({ drainedEvents: 1, publishedRevisions: 1 });
      expect(foldJournal.tryInitialize).toHaveBeenCalledTimes(1);
      expect(foldAppends).toHaveLength(1);
      expect(closures.get('sidecar:rf-edge-01:rf-r57-outbox-1')?.foldPublishedSeq).toBe(1);

      // Exhausted CAS contention thrown by repository returns 503 without poisoning replay key.
      const casPayload = {
        batchId: 'r57-cas-batch',
        events: [
          {
            id: 'rf-r57-cas-1',
            idempotencyKey: 'rf-r57-cas-key-1',
            category: 'rf-comms',
            severity: 'high',
            title: 'CAS retry event',
            timestamp: '2026-12-27T12:10:00.000Z',
            location: { lat: 37.77, lng: -122.42, label: 'SF Bay' },
          },
        ],
      };
      eventRepoExt.upsertEvent.mockRejectedValueOnce(
        new Error('Exhausted CAS retries updating live event sidecar:rf-edge-01:rf-r57-cas-1; retry required'),
      );
      const casFailRes = await fetch(`${ctx.baseUrl}/plugins/ingest/events`, {
        method: 'POST',
        headers,
        body: JSON.stringify(casPayload),
      });
      expect(casFailRes.status).toBe(503);

      const casRetryRes = await fetch(`${ctx.baseUrl}/plugins/ingest/events`, {
        method: 'POST',
        headers,
        body: JSON.stringify(casPayload),
      });
      expect(casRetryRes.status).toBe(201);
      expect(await casRetryRes.json()).toEqual({
        accepted: 1,
        deduplicated: 0,
        eventIds: ['sidecar:rf-edge-01:rf-r57-cas-1'],
      });
    } finally {
      await ctx.close();
    }
  });
});
