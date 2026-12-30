'use client';

import {
  type GlobeLayerDefinition,
  type GlobeObjectInspection,
  type GlobeObjectSelection,
  type GlobePointObject,
  isOngoingEventActive,
  type TelemetryProvenance,
  type VeritasPluginGlobeLayerSlotProps,
} from '@veritas/shared/types';
import { useEffect, useRef, useState } from 'react';

const NETOPS_LAYER_ID = 'netops-outages';
const NETOPS_POLL_MS = 60_000;
const NETOPS_REQUEST_TIMEOUT_MS = 15_000;
const NETOPS_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const NETOPS_SINCE_BUCKET_MS = 5 * 60 * 1000;
const NETOPS_EVENTS_ENDPOINT = '/api/events/recent';
const DEFAULT_ACCENT = '#B388FF';
const CRITICAL_COLOR = '#FF1744';
const CLOUDFLARE_COLOR = '#FF9100';
const RIPESTAT_COLOR = '#00E5FF';

export interface NetOpsGlobeEvent {
  id: string;
  source: string;
  category: string;
  severity: string;
  title: string;
  description?: string;
  timestamp: string;
  location: {
    lat: number;
    lng: number;
    label: string;
    countryCode?: string;
  };
  magnitude?: number;
  metadata?: Record<string, unknown>;
  provenance?: TelemetryProvenance;
}

function pickMarkerColor(event: NetOpsGlobeEvent): string {
  if (event.severity === 'critical') return CRITICAL_COLOR;
  const sourceLower = typeof event.source === 'string' ? event.source.toLowerCase() : '';
  if (sourceLower.includes('cloudflare')) return CLOUDFLARE_COLOR;
  if (sourceLower.includes('ripestat')) return RIPESTAT_COLOR;
  return DEFAULT_ACCENT;
}

export function mapNetworkEventsToGlobePoints(
  events: ReadonlyArray<NetOpsGlobeEvent>,
): GlobePointObject[] {
  return events
    .filter(
      (ev) =>
        ev &&
        typeof ev.id === 'string' &&
        ev.id.trim().length > 0 &&
        ev.category === 'network' &&
        ev.location &&
        typeof ev.location.lat === 'number' &&
        Number.isFinite(ev.location.lat) &&
        typeof ev.location.lng === 'number' &&
        Number.isFinite(ev.location.lng),
    )
    .map((ev) => ({
      id: ev.id,
      lat: ev.location.lat,
      lng: ev.location.lng,
      altitude: 0.015,
      color: pickMarkerColor(ev),
      size: ev.severity === 'critical' ? 1.4 : ev.severity === 'high' ? 1.1 : 0.85,
      label: typeof ev.title === 'string' && ev.title.trim() ? ev.title : ev.id,
      data: ev,
    }));
}

export function formatNetOpsObjectInspection(
  selection: GlobeObjectSelection<NetOpsGlobeEvent>,
  nowMs = Date.now(),
): GlobeObjectInspection {
  const ev = selection.data;
  const meta = ev?.metadata && typeof ev.metadata === 'object' ? ev.metadata : {};
  const prov = ev?.provenance;
  const sourceLabel = typeof ev?.source === 'string' && ev.source.trim() ? ev.source : 'NetOps';
  const severityLabel =
    typeof ev?.severity === 'string' && ev.severity.trim() ? ev.severity.toUpperCase() : 'UNKNOWN';
  const timestamp = typeof ev?.timestamp === 'string' && ev.timestamp.trim() ? ev.timestamp : null;
  const locationLabel =
    typeof ev?.location?.label === 'string' && ev.location.label.trim()
      ? ev.location.label
      : selection.layerName;
  const notice = typeof ev?.description === 'string' ? ev.description : null;
  const fields: Array<{ label: string; value: string }> = [
    { label: 'Source', value: sourceLabel },
    { label: 'Severity', value: severityLabel },
  ];
  if (typeof meta['countryCode'] === 'string' && meta['countryCode']) {
    fields.push({ label: 'Country', value: meta['countryCode'] });
  }
  if (typeof meta['asn'] === 'string' && meta['asn']) {
    fields.push({ label: 'ASN', value: `AS${meta['asn'].replace(/^AS/i, '')}` });
  }
  if (typeof meta['iodaDatasource'] === 'string' && meta['iodaDatasource']) {
    fields.push({ label: 'Datasource', value: meta['iodaDatasource'] });
  }
  if (typeof meta['dropPct'] === 'number' && Number.isFinite(meta['dropPct'])) {
    fields.push({ label: 'Drop %', value: `${meta['dropPct']}%` });
  }
  if (timestamp) {
    fields.push({ label: 'Observed', value: timestamp });
  }
  if (meta['ongoing'] === true && (meta['endDate'] === null || meta['endDate'] === undefined)) {
    fields.push({
      label: 'Status',
      value: isOngoingEventActive(ev ?? {}, nowMs) ? 'Ongoing' : 'Stale (unconfirmed >24h)',
    });
  } else if (meta['ongoingStale'] === true) {
    fields.push({ label: 'Status', value: 'Stale (unconfirmed >24h)' });
  } else if (typeof meta['endDate'] === 'string' && meta['endDate']) {
    fields.push({ label: 'Ended', value: meta['endDate'] });
  }
  if (prov && typeof prov === 'object') {
    if (typeof prov.sourceTier === 'string' && prov.sourceTier.trim()) {
      fields.push({ label: 'Source Tier', value: prov.sourceTier });
    }
    if (typeof prov.observationType === 'string' && prov.observationType.trim()) {
      fields.push({ label: 'Observation', value: prov.observationType });
    }
    if (typeof prov.rawRef === 'string' && prov.rawRef.trim()) {
      fields.push({ label: 'Raw Ref', value: prov.rawRef });
    }
  }
  return {
    title: selection.label,
    subtitle: locationLabel,
    categoryLabel: 'NETWORK',
    accentColor: selection.accentColor,
    coordinates: { lat: selection.lat, lng: selection.lng },
    updatedAt: timestamp ? Date.parse(timestamp) || null : null,
    notice,
    fields,
  };
}

export function NetOpsGlobeLayer({
  active = false,
  onRegisterLayer,
  fetchEvents,
}: VeritasPluginGlobeLayerSlotProps) {
  const onRegisterLayerRef = useRef(onRegisterLayer);
  onRegisterLayerRef.current = onRegisterLayer;
  const fetchEventsRef = useRef(fetchEvents);
  fetchEventsRef.current = fetchEvents;

  const [events, setEvents] = useState<NetOpsGlobeEvent[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);

  useEffect(() => {
    if (!active) {
      setLoading(false);
      setError(null);
      return undefined;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let controller: AbortController | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const poll = async () => {
      if (cancelled) return;
      const reqController = new AbortController();
      controller = reqController;
      let timedOut = false;
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        reqController.abort();
      }, NETOPS_REQUEST_TIMEOUT_MS);
      setLoading(true);
      try {
        const sinceMs =
          Math.floor((Date.now() - NETOPS_LOOKBACK_MS) / NETOPS_SINCE_BUCKET_MS) *
          NETOPS_SINCE_BUCKET_MS;
        const since = new Date(sinceMs).toISOString();
        let payload: unknown;
        if (fetchEventsRef.current) {
          payload = await fetchEventsRef.current({
            category: 'network',
            limit: 200,
            since,
            signal: reqController.signal,
          });
        } else {
          const url = `${NETOPS_EVENTS_ENDPOINT}?category=network&limit=200&since=${encodeURIComponent(since)}`;
          const res = await fetch(url, { signal: reqController.signal });
          if (cancelled || reqController.signal.aborted) return;
          if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
          }
          payload = (await res.json()) as unknown;
        }
        if (cancelled || reqController.signal.aborted) return;
        if (!Array.isArray(payload)) {
          throw new Error('Unexpected non-array response');
        }
        setEvents(
          payload.filter(
            (item): item is NetOpsGlobeEvent =>
              Boolean(item) &&
              typeof item === 'object' &&
              typeof (item as NetOpsGlobeEvent).id === 'string' &&
              (item as NetOpsGlobeEvent).id.trim().length > 0 &&
              (item as NetOpsGlobeEvent).category === 'network',
          ),
        );
        setUpdatedAt(Date.now());
        setError(null);
      } catch (err) {
        if (cancelled) return;
        if (reqController.signal.aborted && !timedOut) return;
        const msg = timedOut
          ? 'Request timed out'
          : err instanceof Error
            ? err.message
            : 'Failed to load network outages';
        setError(`NetOps: ${msg}`);
      } finally {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (!cancelled) {
          setLoading(false);
          timer = setTimeout(poll, NETOPS_POLL_MS);
        }
      }
    };

    void poll();

    return () => {
      cancelled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (timer) clearTimeout(timer);
      controller?.abort();
    };
  }, [active]);

  useEffect(() => {
    const points = mapNetworkEventsToGlobePoints(events);
    const layer: GlobeLayerDefinition<NetOpsGlobeEvent> = {
      id: NETOPS_LAYER_ID,
      name: 'Network Outages (24h)',
      shortLabel: 'NETOPS',
      description:
        'Recent 24h internet outage alerts and BGP routing anomalies (IODA, RIPEstat, Cloudflare Radar).',
      kind: 'points',
      accentColor: DEFAULT_ACCENT,
      enabled: Boolean(active),
      loading,
      error,
      updatedAt,
      legend: [
        { label: 'IODA', color: DEFAULT_ACCENT },
        { label: 'RIPEstat', color: RIPESTAT_COLOR },
        { label: 'Cloudflare', color: CLOUDFLARE_COLOR },
        { label: 'Critical', color: CRITICAL_COLOR },
      ],
      budget: { maxObjects: 300, minFps: 30 },
      capability: {
        status: 'available',
        source: 'IODA + RIPEstat',
        pluginId: 'veritas.plugin.netops',
      },
      points,
      itemCount: points.length,
      formatInspection: formatNetOpsObjectInspection,
    };
    onRegisterLayerRef.current?.(layer as unknown as GlobeLayerDefinition);
  }, [active, error, events, loading, updatedAt]);

  useEffect(() => {
    return () => {
      onRegisterLayerRef.current?.(null);
    };
  }, []);

  return null;
}
