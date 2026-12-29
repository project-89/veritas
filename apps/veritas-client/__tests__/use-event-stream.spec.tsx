import { act, render, waitFor } from '@testing-library/react';
import * as api from '../lib/api';
import type { GlobalEvent } from '../lib/global-event.types';
import { mergeEvents, recordKnownEventRevisions, useEventStream } from '../lib/use-event-stream';

class MockEventSource {
  static CLOSED = 2;
  static instances: MockEventSource[] = [];
  url: string;
  readyState = 1;
  onopen: ((ev: Event) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  listeners = new Map<string, Array<(ev: MessageEvent) => void>>();
  closed = false;

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, cb: (ev: MessageEvent) => void) {
    const arr = this.listeners.get(type) ?? [];
    arr.push(cb);
    this.listeners.set(type, arr);
  }

  emitOpen() {
    this.onopen?.(new Event('open'));
  }

  emitError() {
    this.onerror?.(new Event('error'));
  }

  emitEvent(data: unknown) {
    const ev = { data: JSON.stringify(data) } as MessageEvent;
    for (const cb of this.listeners.get('event') ?? []) {
      cb(ev);
    }
  }

  close() {
    this.closed = true;
  }
}

function makeOngoingEvent(id: string, overrides: Partial<GlobalEvent> = {}, region = 'eu'): GlobalEvent {
  const nowMs = Date.now();
  const baseTs = new Date(nowMs - 48 * 60 * 60 * 1000).toISOString();
  return {
    id,
    source: 'IODA (Georgia Tech)',
    category: 'network',
    severity: 'high',
    magnitude: 0.8,
    title: `Outage ${id}`,
    description: `Ongoing outage ${id}`,
    timestamp: baseTs,
    expiresAt: new Date(nowMs + 7 * 24 * 60 * 60 * 1000).toISOString(),
    location: { lat: 51.17, lng: 10.45, label: 'Germany', region },
    revisionSeq: 1,
    metadata: { ongoing: true, endDate: null },
    provenance: {
      sourceTier: 'tier-2',
      observationType: 'sensor',
      observedAt: baseTs,
      ingestedAt: new Date(nowMs - 60_000).toISOString(),
      degradedMode: false,
    },
    ...overrides,
  };
}

describe('useEventStream reconnect & missed-closure reconciliation', () => {
  const origEventSource = (globalThis as Record<string, unknown>)['EventSource'];

  beforeEach(() => {
    MockEventSource.instances = [];
    window.sessionStorage.clear();
    (globalThis as Record<string, unknown>)['EventSource'] = MockEventSource;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    (globalThis as Record<string, unknown>)['EventSource'] = origEventSource;
  });

  it('reconciles previously active ongoing outages omitted after reconnect via fetchEventByIdApi', async () => {
    const nowMs = Date.now();
    const openOutage = makeOngoingEvent('outage-missed-close');
    const openExpired = makeOngoingEvent('outage-expired-404');
    const openTransientErr = makeOngoingEvent('outage-transient-500');
    const closedOutage = makeOngoingEvent('outage-missed-close', {
      revisionSeq: 2,
      metadata: {
        ongoing: false,
        endDate: new Date(nowMs - 5_000).toISOString(),
      },
      provenance: {
        sourceTier: 'tier-2',
        observationType: 'sensor',
        observedAt: openOutage.timestamp,
        ingestedAt: new Date(nowMs).toISOString(),
        degradedMode: false,
      },
    });
    const newerEvent = makeOngoingEvent('newer-unrelated', {
      category: 'environmental',
      timestamp: new Date(nowMs).toISOString(),
      metadata: {},
    });

    const recentSpy = jest
      .spyOn(api, 'fetchRecentEventsApi')
      .mockResolvedValueOnce([openOutage, openExpired, openTransientErr])
      .mockResolvedValueOnce([newerEvent]);

    const byIdSpy = jest.spyOn(api, 'fetchEventByIdApi').mockImplementation(async (id: string) => {
      if (id === 'outage-missed-close') return closedOutage;
      if (id === 'outage-expired-404') return null;
      throw new api.ApiError('Transient 500', 500);
    });

    let captured: ReturnType<typeof useEventStream> | undefined;
    function Harness() {
      captured = useEventStream({ categories: ['network'], regions: ['eu'] });
      return null;
    }

    render(<Harness />);

    await waitFor(() => {
      expect(captured?.events.map((e) => e.id).sort()).toEqual([
        'outage-expired-404',
        'outage-missed-close',
        'outage-transient-500',
      ]);
    });
    expect(byIdSpy).not.toHaveBeenCalled();

    const es = MockEventSource.instances[0]!;
    await act(async () => {
      es.emitError();
    });
    await act(async () => {
      es.emitOpen();
    });

    await waitFor(() => {
      expect(recentSpy).toHaveBeenCalledTimes(2);
      expect(recentSpy).toHaveBeenLastCalledWith({ limit: 500, fresh: true });
      expect(byIdSpy).toHaveBeenCalledWith('outage-missed-close');
      expect(byIdSpy).toHaveBeenCalledWith('outage-expired-404');
      expect(byIdSpy).toHaveBeenCalledWith('outage-transient-500');
    });

    await waitFor(() => {
      const closed = captured?.events.find((e) => e.id === 'outage-missed-close');
      expect(closed?.metadata?.['ongoing']).toBe(false);
      expect(closed?.revisionSeq).toBe(2);
      expect(captured?.events.some((e) => e.id === 'outage-expired-404')).toBe(false);
      expect(captured?.events.some((e) => e.id === 'outage-transient-500')).toBe(true);
      const ledgerClosed = captured?.knownRevisions.find((e) => e.id === 'outage-missed-close');
      expect(ledgerClosed?.metadata?.['ongoing']).toBe(false);
    });
  });

  it('does not let a delayed 404 probe delete a newer SSE revision received while in flight', async () => {
    const nowMs = Date.now();
    const initial = makeOngoingEvent('outage-race', { revisionSeq: 1 }, 'eu-race');
    const newerSse = makeOngoingEvent(
      'outage-race',
      {
        revisionSeq: 2,
        title: 'Outage outage-race updated',
        provenance: {
          sourceTier: 'tier-2',
          observationType: 'sensor',
          observedAt: initial.timestamp,
          ingestedAt: new Date(nowMs).toISOString(),
          degradedMode: false,
        },
      },
      'eu-race',
    );
    const newerUnrelated = makeOngoingEvent(
      'unrelated-1',
      {
        category: 'environmental',
        timestamp: new Date(nowMs).toISOString(),
        metadata: {},
      },
      'eu-race',
    );

    jest
      .spyOn(api, 'fetchRecentEventsApi')
      .mockResolvedValueOnce([initial])
      .mockResolvedValueOnce([newerUnrelated]);

    let resolveProbe!: (val: GlobalEvent | null) => void;
    const probePromise = new Promise<GlobalEvent | null>((resolve) => {
      resolveProbe = resolve;
    });
    jest.spyOn(api, 'fetchEventByIdApi').mockReturnValueOnce(probePromise);

    let captured: ReturnType<typeof useEventStream> | undefined;
    function Harness() {
      captured = useEventStream({ categories: ['network'], regions: ['eu-race'] });
      return null;
    }
    render(<Harness />);

    await waitFor(() => {
      expect(captured?.events.some((e) => e.id === 'outage-race')).toBe(true);
    });

    const es = MockEventSource.instances[0]!;
    await act(async () => {
      es.emitError();
    });
    await act(async () => {
      es.emitOpen();
    });
    await waitFor(() => {
      expect(api.fetchEventByIdApi).toHaveBeenCalledWith('outage-race');
    });

    // Deliver newer SSE revision while the 404 probe is still in flight.
    await act(async () => {
      for (const cb of es.listeners.get('event') ?? []) {
        cb(new MessageEvent('event', { data: JSON.stringify(newerSse) }));
      }
    });
    await act(async () => {
      resolveProbe(null);
      await probePromise;
    });

    await waitFor(() => {
      const kept = captured?.events.find((e) => e.id === 'outage-race');
      expect(kept).toBeDefined();
      expect(kept?.revisionSeq).toBe(2);
      expect(kept?.title).toBe('Outage outage-race updated');
    });
  });

  it('rotates missing-ongoing probes across 50 omitted outages with backoff so none starve', async () => {
    const nowMs = Date.now();
    const fifty = Array.from({ length: 50 }, (_, idx) =>
      makeOngoingEvent(`outage-batch-${idx}`, {}, 'eu-rotate'),
    );
    const unrelated = makeOngoingEvent(
      'env-fresh',
      {
        category: 'environmental',
        timestamp: new Date(nowMs).toISOString(),
        metadata: {},
      },
      'eu-rotate',
    );

    jest
      .spyOn(api, 'fetchRecentEventsApi')
      .mockResolvedValueOnce(fifty)
      .mockResolvedValueOnce([unrelated])
      .mockResolvedValueOnce([unrelated]);

    const probedIds: string[] = [];
    jest.spyOn(api, 'fetchEventByIdApi').mockImplementation(async (id: string) => {
      probedIds.push(id);
      return fifty.find((e) => e.id === id) ?? null;
    });

    let captured: ReturnType<typeof useEventStream> | undefined;
    function Harness() {
      captured = useEventStream({ categories: ['network'], regions: ['eu-rotate'] });
      return null;
    }
    render(<Harness />);

    await waitFor(() => {
      expect(captured?.events).toHaveLength(50);
    });

    const es = MockEventSource.instances[0]!;
    // Reconnect #1 probes first 25.
    await act(async () => {
      es.emitError();
    });
    await act(async () => {
      es.emitOpen();
    });
    await waitFor(() => {
      expect(new Set(probedIds).size).toBe(25);
    });

    // Reconnect #2 rotates past backed-off IDs and probes remaining 25.
    await act(async () => {
      es.emitError();
    });
    await act(async () => {
      es.emitOpen();
    });
    await waitFor(() => {
      expect(new Set(probedIds).size).toBe(50);
    });
  });

  it('prevents an older overlapping refresh from overwriting a newer snapshot in cache or state', async () => {
    const evA = makeOngoingEvent('overlap-a', {}, 'eu-overlap');
    const evB = makeOngoingEvent('overlap-b', {}, 'eu-overlap');

    let resolveOlder!: (val: GlobalEvent[]) => void;
    const olderPromise = new Promise<GlobalEvent[]>((resolve) => {
      resolveOlder = resolve;
    });
    let resolveNewer!: (val: GlobalEvent[]) => void;
    const newerPromise = new Promise<GlobalEvent[]>((resolve) => {
      resolveNewer = resolve;
    });

    const recentSpy = jest
      .spyOn(api, 'fetchRecentEventsApi')
      .mockReturnValueOnce(olderPromise)
      .mockReturnValueOnce(newerPromise);

    let captured: ReturnType<typeof useEventStream> | undefined;
    function Harness() {
      captured = useEventStream({ categories: ['network'], regions: ['eu-overlap'] });
      return null;
    }

    const first = render(<Harness />);
    const es = MockEventSource.instances[0]!;

    // Trigger forced reconnect refresh while the initial request is still in flight.
    await act(async () => {
      es.emitError();
    });
    await act(async () => {
      es.emitOpen();
    });
    expect(recentSpy).toHaveBeenCalledTimes(2);

    // Newer reconnect snapshot resolves first with [evA, evB].
    await act(async () => {
      resolveNewer([evA, evB]);
      await newerPromise;
    });
    await waitFor(() => {
      expect(captured?.events.map((e) => e.id).sort()).toEqual(['overlap-a', 'overlap-b']);
    });

    // Older initial snapshot resolves afterward missing evB.
    await act(async () => {
      resolveOlder([evA]);
      await olderPromise;
    });
    expect(captured?.events.map((e) => e.id).sort()).toEqual(['overlap-a', 'overlap-b']);

    // Remounting hydrates the preserved newer snapshot from cache without losing evB.
    first.unmount();
    let remounted: ReturnType<typeof useEventStream> | undefined;
    function RemountHarness() {
      remounted = useEventStream({ categories: ['network'], regions: ['eu-overlap'] });
      return null;
    }
    render(<RemountHarness />);
    await waitFor(() => {
      expect(remounted?.events.map((e) => e.id).sort()).toEqual(['overlap-a', 'overlap-b']);
    });
    expect(recentSpy).toHaveBeenCalledTimes(2);
  });

  it('reconciles a newer terminal closure delivered in an older overlapping refresh without losing newer-snapshot additions', async () => {
    const nowMs = Date.now();
    const openRev1 = makeOngoingEvent(
      'overlap-rev-1',
      {
        revisionSeq: 1,
        metadata: { ongoing: true, endDate: null },
        provenance: {
          sourceTier: 'tier-2',
          observationType: 'sensor',
          observedAt: new Date(nowMs - 48 * 60 * 60 * 1000).toISOString(),
          ingestedAt: new Date(nowMs - 10_000).toISOString(),
          degradedMode: false,
        },
      },
      'eu-overlap-rev',
    );
    const closedRev2 = makeOngoingEvent(
      'overlap-rev-1',
      {
        revisionSeq: 2,
        metadata: {
          ongoing: false,
          endDate: new Date(nowMs - 2_000).toISOString(),
        },
        provenance: {
          sourceTier: 'tier-2',
          observationType: 'sensor',
          observedAt: openRev1.timestamp,
          ingestedAt: new Date(nowMs).toISOString(),
          degradedMode: false,
        },
      },
      'eu-overlap-rev',
    );
    const newerOnlyB = makeOngoingEvent('overlap-new-b', {}, 'eu-overlap-rev');

    let resolveOlder!: (val: GlobalEvent[]) => void;
    const olderPromise = new Promise<GlobalEvent[]>((resolve) => {
      resolveOlder = resolve;
    });
    let resolveNewer!: (val: GlobalEvent[]) => void;
    const newerPromise = new Promise<GlobalEvent[]>((resolve) => {
      resolveNewer = resolve;
    });

    const recentSpy = jest
      .spyOn(api, 'fetchRecentEventsApi')
      .mockReturnValueOnce(olderPromise)
      .mockReturnValueOnce(newerPromise);

    let captured: ReturnType<typeof useEventStream> | undefined;
    function Harness() {
      captured = useEventStream({ categories: ['network'], regions: ['eu-overlap-rev'] });
      return null;
    }

    const first = render(<Harness />);
    const es = MockEventSource.instances[0]!;

    await act(async () => {
      es.emitError();
    });
    await act(async () => {
      es.emitOpen();
    });

    // Later-started reconnect refresh returns open rev 1 + overlap-new-b first.
    await act(async () => {
      resolveNewer([openRev1, newerOnlyB]);
      await newerPromise;
    });
    await waitFor(() => {
      expect(captured?.events.map((e) => e.id).sort()).toEqual(['overlap-new-b', 'overlap-rev-1']);
      expect(captured?.events.find((e) => e.id === 'overlap-rev-1')?.metadata?.['ongoing']).toBe(true);
    });

    // Earlier-started initial request returns closed rev 2 (missing overlap-new-b) afterward.
    await act(async () => {
      resolveOlder([closedRev2]);
      await olderPromise;
    });
    await waitFor(() => {
      expect(captured?.events.map((e) => e.id).sort()).toEqual(['overlap-new-b', 'overlap-rev-1']);
      const closed = captured?.events.find((e) => e.id === 'overlap-rev-1');
      expect(closed?.metadata?.['ongoing']).toBe(false);
      expect(closed?.revisionSeq).toBe(2);
      const ledgerClosed = captured?.knownRevisions.find((e) => e.id === 'overlap-rev-1');
      expect(ledgerClosed?.metadata?.['ongoing']).toBe(false);
    });

    // Remounting hydrates cache preserving overlap-new-b AND closed rev 2.
    first.unmount();
    let remounted: ReturnType<typeof useEventStream> | undefined;
    function RemountHarness() {
      remounted = useEventStream({ categories: ['network'], regions: ['eu-overlap-rev'] });
      return null;
    }
    render(<RemountHarness />);
    await waitFor(() => {
      expect(remounted?.events.map((e) => e.id).sort()).toEqual(['overlap-new-b', 'overlap-rev-1']);
      expect(remounted?.events.find((e) => e.id === 'overlap-rev-1')?.metadata?.['ongoing']).toBe(false);
      expect(remounted?.events.find((e) => e.id === 'overlap-rev-1')?.revisionSeq).toBe(2);
    });
    expect(recentSpy).toHaveBeenCalledTimes(2);
  });

  it('evicts scoped events moved out of category or region on reconnect probe without letting stale probes clobber newer SSE revisions', async () => {
    const nowMs = Date.now();
    const regionMoveV1 = makeOngoingEvent(
      'scope-move-region',
      {
        revisionSeq: 1,
        metadata: { ongoing: true, endDate: null },
        provenance: {
          sourceTier: 'tier-2',
          observationType: 'sensor',
          observedAt: new Date(nowMs - 3_600_000).toISOString(),
          ingestedAt: new Date(nowMs - 60_000).toISOString(),
          degradedMode: false,
        },
      },
      'eu-scope-move',
    );
    const regionMoveV2OutOfScope = {
      ...regionMoveV1,
      revisionSeq: 2,
      location: { ...regionMoveV1.location, region: 'asia' },
      provenance: {
        ...regionMoveV1.provenance!,
        ingestedAt: new Date(nowMs).toISOString(),
      },
    };
    const catMoveV1 = makeOngoingEvent(
      'scope-move-cat',
      {
        revisionSeq: 1,
        metadata: { ongoing: true, endDate: null },
        provenance: {
          sourceTier: 'tier-2',
          observationType: 'sensor',
          observedAt: new Date(nowMs - 3_600_000).toISOString(),
          ingestedAt: new Date(nowMs - 60_000).toISOString(),
          degradedMode: false,
        },
      },
      'eu-scope-move',
    );
    const catMoveV2OutOfScope: GlobalEvent = {
      ...catMoveV1,
      revisionSeq: 2,
      category: 'environmental',
      provenance: {
        ...catMoveV1.provenance!,
        ingestedAt: new Date(nowMs).toISOString(),
      },
    };
    const sseStayV1 = makeOngoingEvent(
      'scope-stay-sse',
      {
        revisionSeq: 1,
        metadata: { ongoing: true, endDate: null },
        provenance: {
          sourceTier: 'tier-2',
          observationType: 'sensor',
          observedAt: new Date(nowMs - 3_600_000).toISOString(),
          ingestedAt: new Date(nowMs - 60_000).toISOString(),
          degradedMode: false,
        },
      },
      'eu-scope-move',
    );
    const sseStayV2OutOfScopeStale = {
      ...sseStayV1,
      revisionSeq: 2,
      location: { ...sseStayV1.location, region: 'africa' },
      provenance: {
        ...sseStayV1.provenance!,
        ingestedAt: new Date(nowMs - 10_000).toISOString(),
      },
    };
    const sseStayV3InScope = {
      ...sseStayV1,
      revisionSeq: 3,
      location: { ...sseStayV1.location, region: 'EU-SCOPE-MOVE' },
      provenance: {
        ...sseStayV1.provenance!,
        ingestedAt: new Date(nowMs + 5_000).toISOString(),
      },
    };

    jest
      .spyOn(api, 'fetchRecentEventsApi')
      .mockResolvedValueOnce([regionMoveV1, catMoveV1, sseStayV1])
      .mockResolvedValueOnce([]);

    let resolveStaleProbe!: (val: GlobalEvent) => void;
    const staleProbePromise = new Promise<GlobalEvent>((resolve) => {
      resolveStaleProbe = resolve;
    });
    jest.spyOn(api, 'fetchEventByIdApi').mockImplementation(async (id: string) => {
      if (id === 'scope-move-region') return regionMoveV2OutOfScope;
      if (id === 'scope-move-cat') return catMoveV2OutOfScope;
      if (id === 'scope-stay-sse') return staleProbePromise;
      return null;
    });

    let captured: ReturnType<typeof useEventStream> | undefined;
    function Harness() {
      captured = useEventStream({ categories: ['NETWORK'], regions: ['eu-scope-move'] });
      return null;
    }

    const first = render(<Harness />);
    const es = MockEventSource.instances[0]!;

    await waitFor(() => {
      expect(captured?.events.map((e) => e.id).sort()).toEqual([
        'scope-move-cat',
        'scope-move-region',
        'scope-stay-sse',
      ]);
    });

    // Reconnect triggers empty snapshot + missing-ongoing by-ID probes.
    await act(async () => {
      es.emitError();
    });
    await act(async () => {
      es.emitOpen();
    });

    // Newer in-scope revision arrives over SSE (with uppercase region) before stale out-of-scope probe resolves.
    await act(async () => {
      es.emitEvent(sseStayV3InScope);
    });
    await act(async () => {
      resolveStaleProbe(sseStayV2OutOfScopeStale);
      await staleProbePromise;
    });

    await waitFor(() => {
      expect(captured?.events.map((e) => e.id)).toEqual(['scope-stay-sse']);
      expect(captured?.events[0]?.revisionSeq).toBe(3);
      expect(captured?.knownRevisions.find((e) => e.id === 'scope-move-region')?.location.region).toBe(
        'asia',
      );
      expect(captured?.knownRevisions.find((e) => e.id === 'scope-move-cat')?.category).toBe(
        'environmental',
      );
      expect(captured?.knownRevisions.find((e) => e.id === 'scope-stay-sse')?.revisionSeq).toBe(3);
    });

    first.unmount();
    let remounted: ReturnType<typeof useEventStream> | undefined;
    function RemountHarness() {
      remounted = useEventStream({ categories: ['NETWORK'], regions: ['eu-scope-move'] });
      return null;
    }
    render(<RemountHarness />);
    await waitFor(() => {
      expect(remounted?.events.map((e) => e.id)).toEqual(['scope-stay-sse']);
    });
  });

  it('reserves active revision capacity when the ledger is saturated with closures', () => {
    const nowMs = Date.now();
    const closures: GlobalEvent[] = Array.from({ length: 1000 }, (_, i) =>
      makeOngoingEvent(`closed-${i}`, {
        revisionSeq: 2,
        metadata: {
          ongoing: false,
          endDate: new Date(nowMs - (2000 - i) * 1000).toISOString(),
        },
        provenance: {
          sourceTier: 'tier-2',
          observationType: 'sensor',
          observedAt: new Date(nowMs - 3600_000).toISOString(),
          ingestedAt: new Date(nowMs - (2000 - i) * 1000).toISOString(),
          degradedMode: false,
        },
      }),
    );

    const saturated = recordKnownEventRevisions(new Map(), closures, 1000);
    expect(saturated.size).toBe(1000);

    const freshOngoingRev2 = makeOngoingEvent('active-new', {
      revisionSeq: 2,
      title: 'Fresh ongoing outage rev 2',
      metadata: { ongoing: true, endDate: null },
      provenance: {
        sourceTier: 'tier-2',
        observationType: 'sensor',
        observedAt: new Date(nowMs - 10_000).toISOString(),
        ingestedAt: new Date(nowMs).toISOString(),
        degradedMode: false,
      },
    });
    const afterOngoing = recordKnownEventRevisions(saturated, [freshOngoingRev2], 1000);
    expect(afterOngoing.size).toBe(1000);
    expect(afterOngoing.get('active-new')?.revisionSeq).toBe(2);
    expect(afterOngoing.has('closed-0')).toBe(false);

    // Replaying stale rev 1 for the active outage must be ignored while rev 2 stays recorded.
    const staleRev1 = makeOngoingEvent('active-new', {
      revisionSeq: 1,
      title: 'Stale ongoing outage rev 1',
      metadata: { ongoing: true, endDate: null },
      provenance: {
        sourceTier: 'tier-2',
        observationType: 'sensor',
        observedAt: new Date(nowMs - 20_000).toISOString(),
        ingestedAt: new Date(nowMs - 15_000).toISOString(),
        degradedMode: false,
      },
    });
    const afterStale = recordKnownEventRevisions(afterOngoing, [staleRev1], 1000);
    expect(afterStale.get('active-new')?.revisionSeq).toBe(2);
    expect(afterStale.get('active-new')?.title).toBe('Fresh ongoing outage rev 2');
  });

  it('evicts ordinary network point events before terminal closures or active ongoing outages', () => {
    const nowMs = Date.now();
    const closures: GlobalEvent[] = [0, 1, 2].map((i) =>
      makeOngoingEvent(`c-${i}`, {
        revisionSeq: 2,
        metadata: {
          ongoing: false,
          endDate: new Date(nowMs - (1000 - i) * 1000).toISOString(),
        },
        provenance: {
          sourceTier: 'tier-2',
          observationType: 'sensor',
          observedAt: new Date(nowMs - 3600_000).toISOString(),
          ingestedAt: new Date(nowMs - (1000 - i) * 1000).toISOString(),
          degradedMode: false,
        },
      }),
    );
    const activeOutage = makeOngoingEvent('active-outage', {
      revisionSeq: 1,
      metadata: { ongoing: true, endDate: null },
      provenance: {
        sourceTier: 'tier-2',
        observationType: 'sensor',
        observedAt: new Date(nowMs - 10_000).toISOString(),
        ingestedAt: new Date(nowMs - 5_000).toISOString(),
        degradedMode: false,
      },
    });
    const ordinaryNetworkPoint = makeOngoingEvent('net-point', {
      revisionSeq: 1,
      metadata: {},
      timestamp: new Date(nowMs).toISOString(),
      provenance: {
        sourceTier: 'tier-2',
        observationType: 'sensor',
        observedAt: new Date(nowMs).toISOString(),
        ingestedAt: new Date(nowMs).toISOString(),
        degradedMode: false,
      },
    });

    const saturated = recordKnownEventRevisions(
      new Map(),
      [...closures, activeOutage],
      4,
      nowMs,
    );
    expect(saturated.size).toBe(4);
    const afterOrdinary = recordKnownEventRevisions(
      saturated,
      [ordinaryNetworkPoint],
      4,
      nowMs,
    );
    expect(afterOrdinary.size).toBe(4);
    expect(afterOrdinary.has('net-point')).toBe(false);
    expect(afterOrdinary.has('active-outage')).toBe(true);
    expect(afterOrdinary.has('c-0')).toBe(true);
    expect(afterOrdinary.has('c-1')).toBe(true);
    expect(afterOrdinary.has('c-2')).toBe(true);
  });

  it('evicts stale outage projections before active ongoing outages and true terminal closures', () => {
    const nowMs = Date.now();
    const closed = makeOngoingEvent('closed-real', {
      revisionSeq: 2,
      metadata: {
        ongoing: false,
        endDate: new Date(nowMs - 5_000).toISOString(),
      },
      provenance: {
        sourceTier: 'tier-2',
        observationType: 'sensor',
        observedAt: new Date(nowMs - 3600_000).toISOString(),
        ingestedAt: new Date(nowMs - 5_000).toISOString(),
        degradedMode: false,
      },
    });
    const active = makeOngoingEvent('active-real', {
      revisionSeq: 1,
      metadata: { ongoing: true, endDate: null },
      provenance: {
        sourceTier: 'tier-2',
        observationType: 'sensor',
        observedAt: new Date(nowMs - 10_000).toISOString(),
        ingestedAt: new Date(nowMs - 1_000).toISOString(),
        degradedMode: false,
      },
    });
    const staleProjection = makeOngoingEvent('stale-proj', {
      revisionSeq: 1,
      metadata: {
        ongoing: false,
        ongoingStale: true,
        ongoingUntil: new Date(nowMs - 60_000).toISOString(),
      },
      provenance: {
        sourceTier: 'tier-2',
        observationType: 'sensor',
        observedAt: new Date(nowMs - 48 * 3600_000).toISOString(),
        ingestedAt: new Date(nowMs - 30 * 3600_000).toISOString(),
        degradedMode: false,
      },
    });
    const extraClosed = makeOngoingEvent('closed-extra', {
      revisionSeq: 2,
      metadata: {
        ongoing: false,
        endDate: new Date(nowMs - 2_000).toISOString(),
      },
      provenance: {
        sourceTier: 'tier-2',
        observationType: 'sensor',
        observedAt: new Date(nowMs - 3600_000).toISOString(),
        ingestedAt: new Date(nowMs - 2_000).toISOString(),
        degradedMode: false,
      },
    });

    const saturated = recordKnownEventRevisions(
      new Map(),
      [staleProjection, closed, active],
      3,
      nowMs,
    );
    expect(saturated.size).toBe(3);

    const afterExtraClosed = recordKnownEventRevisions(
      saturated,
      [extraClosed],
      3,
      nowMs,
    );
    expect(afterExtraClosed.size).toBe(3);
    expect(afterExtraClosed.has('stale-proj')).toBe(false);
    expect(afterExtraClosed.has('closed-real')).toBe(true);
    expect(afterExtraClosed.has('closed-extra')).toBe(true);
    expect(afterExtraClosed.has('active-real')).toBe(true);
  });

  it('enforces same-ID revision order before cross-ID signature deduplication in mergeEvents', () => {
    const baseMs = Date.parse('2026-12-28T12:00:00.000Z');
    const mkEnv = (id: string, source: string, rev: number, ingestedOffsetMs: number) => ({
      id,
      source,
      category: 'conflict' as const,
      severity: 'high' as const,
      magnitude: 0.8,
      title: 'Shared border incident',
      description: 'Regional report',
      timestamp: new Date(baseMs).toISOString(),
      expiresAt: new Date(baseMs + 7 * 24 * 60 * 60 * 1000).toISOString(),
      location: { lat: 35.68, lng: 139.69, label: 'Tokyo', countryCode: 'JP', region: 'ap' },
      revisionSeq: rev,
      metadata: {},
      provenance: {
        sourceTier: 'tier-1' as const,
        observationType: 'sensor' as const,
        observedAt: new Date(baseMs).toISOString(),
        ingestedAt: new Date(baseMs + ingestedOffsetMs).toISOString(),
        degradedMode: false,
      },
    });

    // Case 1: Holding A rev3 (distinct title) and B (same source, different signature than A rev3).
    // Late A rev2 arrives matching B's signature and preferred over B; it must NOT overwrite A rev3 or drop B.
    const aRev3 = {
      ...mkEnv('a-evt', 'ACLED', 3, 30_000),
      title: 'Distinct updated headline',
    };
    const bLowerQuality = mkEnv('b-evt', 'ACLED', 1, 10_000);
    const staleARev2 = mkEnv('a-evt', 'ACLED', 2, 20_000);
    const mergedNoOverwrite = mergeEvents([aRev3, bLowerQuality], [staleARev2]);
    expect(mergedNoOverwrite.find((e) => e.id === 'a-evt')?.revisionSeq).toBe(3);
    expect(mergedNoOverwrite.find((e) => e.id === 'a-evt')?.title).toBe('Distinct updated headline');
    expect(mergedNoOverwrite.some((e) => e.id === 'b-evt')).toBe(true);

    // Case 2: Holding A rev1 (distinct title) and B (same source, preferred over A rev2 on signature collision).
    // Newer A rev2 arrives matching B's signature and loses to B; stale A rev1 must be dropped so only B stays.
    const aRev1 = {
      ...mkEnv('a-low', 'ACLED', 1, 10_000),
      title: 'Initial distinct headline',
    };
    const bHigherQuality = mkEnv('b-new', 'ACLED', 1, 35_000);
    const newerARev2 = mkEnv('a-low', 'ACLED', 2, 25_000);
    const mergedDroppedStale = mergeEvents([aRev1, bHigherQuality], [newerARev2]);
    expect(mergedDroppedStale.map((e) => e.id)).toEqual(['b-new']);
  });

  it('does not restore an out-of-scope revision when a delayed stale SSE event arrives', async () => {
    const nowMs = Date.now();
    const v1InScope = makeOngoingEvent(
      'delayed-sse-move',
      {
        revisionSeq: 1,
        metadata: { ongoing: true, endDate: null },
        provenance: {
          sourceTier: 'tier-2',
          observationType: 'sensor',
          observedAt: new Date(nowMs - 3_600_000).toISOString(),
          ingestedAt: new Date(nowMs - 60_000).toISOString(),
          degradedMode: false,
        },
      },
      'eu-delayed-sse',
    );
    const v2OutOfScope = {
      ...v1InScope,
      revisionSeq: 2,
      location: { ...v1InScope.location, region: 'asia' },
      provenance: {
        ...v1InScope.provenance!,
        ingestedAt: new Date(nowMs).toISOString(),
      },
    };

    jest
      .spyOn(api, 'fetchRecentEventsApi')
      .mockResolvedValueOnce([v1InScope])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    jest.spyOn(api, 'fetchEventByIdApi').mockImplementation(async (id: string) => {
      if (id === 'delayed-sse-move') return v2OutOfScope;
      return null;
    });

    let captured: ReturnType<typeof useEventStream> | undefined;
    function Harness() {
      captured = useEventStream({ categories: ['network'], regions: ['eu-delayed-sse'] });
      return null;
    }

    const first = render(<Harness />);
    const es = MockEventSource.instances[0]!;

    await waitFor(() => {
      expect(captured?.events.map((e) => e.id)).toEqual(['delayed-sse-move']);
    });

    // Reconnect probe discovers rev 2 moved out of scope to asia and evicts it.
    await act(async () => {
      es.emitError();
    });
    await act(async () => {
      es.emitOpen();
    });

    await waitFor(() => {
      expect(captured?.events).toEqual([]);
      expect(captured?.knownRevisions.find((e) => e.id === 'delayed-sse-move')?.location.region).toBe(
        'asia',
      );
    });

    // Delayed SSE delivers stale in-scope rev 1; reconciliation must not restore out-of-scope rev 2.
    await act(async () => {
      es.emitEvent(v1InScope);
    });
    expect(captured?.events).toEqual([]);

    // Remounting from cache must also stay empty.
    first.unmount();
    let remounted: ReturnType<typeof useEventStream> | undefined;
    function RemountHarness() {
      remounted = useEventStream({ categories: ['network'], regions: ['eu-delayed-sse'] });
      return null;
    }
    render(<RemountHarness />);
    expect(remounted?.events).toEqual([]);
  });

  it('evicts non-ongoing point events moved out of scope during scoped refresh without needing by-ID probes', async () => {
    const nowMs = Date.now();
    for (const category of ['network', 'political'] as const) {
      const scopeRegion = `eu-point-move-${category}`;
      const pointV1InScope: GlobalEvent = {
        id: `point-move-${category}`,
        source: category === 'network' ? 'Cloudflare Radar' : 'ACLED',
        category,
        severity: 'high',
        title: `Point ${category} event`,
        description: 'Initial EU point event',
        timestamp: new Date(nowMs - 120_000).toISOString(),
        location: { lat: 48.85, lng: 2.35, label: 'Paris', countryCode: 'FR', region: scopeRegion },
        magnitude: 0.7,
        revisionSeq: 1,
        metadata: {},
        expiresAt: new Date(nowMs + 7 * 24 * 60 * 60 * 1000).toISOString(),
        provenance: {
          sourceTier: 'tier-2',
          observationType: 'sensor',
          observedAt: new Date(nowMs - 120_000).toISOString(),
          ingestedAt: new Date(nowMs - 60_000).toISOString(),
          degradedMode: false,
        },
      };
      const pointV2OutOfScope: GlobalEvent = {
        ...pointV1InScope,
        revisionSeq: 2,
        location: { ...pointV1InScope.location, region: 'asia' },
        provenance: {
          ...pointV1InScope.provenance!,
          ingestedAt: new Date(nowMs).toISOString(),
        },
      };

      const fetchByIdSpy = jest.spyOn(api, 'fetchEventByIdApi').mockResolvedValue(null);
      jest
        .spyOn(api, 'fetchRecentEventsApi')
        .mockResolvedValueOnce([pointV1InScope])
        .mockResolvedValueOnce([pointV2OutOfScope])
        .mockResolvedValueOnce([]);

      let captured: ReturnType<typeof useEventStream> | undefined;
      function Harness() {
        captured = useEventStream({ categories: [category], regions: [scopeRegion] });
        return null;
      }

      const first = render(<Harness />);
      const es = MockEventSource.instances[MockEventSource.instances.length - 1]!;

      await waitFor(() => {
        expect(captured?.events.map((e) => e.id)).toEqual([pointV1InScope.id]);
      });

      await act(async () => {
        es.emitError();
      });
      await act(async () => {
        es.emitOpen();
      });

      await waitFor(() => {
        expect(captured?.events).toEqual([]);
      });
      expect(fetchByIdSpy).not.toHaveBeenCalled();

      first.unmount();
      let remounted: ReturnType<typeof useEventStream> | undefined;
      function RemountHarness() {
        remounted = useEventStream({ categories: [category], regions: [scopeRegion] });
        return null;
      }
      render(<RemountHarness />);
      expect(remounted?.events).toEqual([]);
      jest.restoreAllMocks();
    }
  });
});
