import { act, render, waitFor } from '@testing-library/react';
import * as api from '../lib/api';
import type { GlobalEvent } from '../lib/global-event.types';
import { useEventStream } from '../lib/use-event-stream';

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
});
