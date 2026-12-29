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

function makeOngoingEvent(id: string, overrides: Partial<GlobalEvent> = {}): GlobalEvent {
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
    location: { lat: 51.17, lng: 10.45, label: 'Germany', region: 'eu' },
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
});
