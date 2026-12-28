import type { PrivacyScope, TelemetryProvenance } from './telemetry-types';

export const SIDECAR_INGEST_SCOPES = ['events', 'evidence-seeds', 'heartbeat'] as const;
export type SidecarIngestScope = (typeof SIDECAR_INGEST_SCOPES)[number];

export interface SidecarCollectorGeo {
  lat: number;
  lng: number;
  label?: string;
  altitudeM?: number;
}

export interface SidecarNodeConfig {
  nodeId: string;
  token: string;
  collectorType: string;
  name?: string;
  enabled?: boolean;
  allowedScopes?: SidecarIngestScope[];
  defaultPrivacyScope?: PrivacyScope;
  collectorGeo?: SidecarCollectorGeo;
  rateLimitPerMinute?: number;
}

export interface SidecarNodeStatus {
  nodeId: string;
  name: string;
  collectorType: string;
  enabled: boolean;
  status: 'online' | 'stale' | 'offline' | 'disabled';
  allowedScopes: SidecarIngestScope[];
  defaultPrivacyScope: PrivacyScope;
  collectorGeo?: SidecarCollectorGeo;
  lastSeenAt: string | null;
  lastHeartbeatAt: string | null;
  eventsIngested: number;
  seedsIngested: number;
  duplicatesSkipped: number;
  rateLimitedCount: number;
  detail?: string;
}

export interface SidecarCollectorProvenance {
  collectorNodeId: string;
  collectorType: string;
  collectorGeo?: SidecarCollectorGeo;
  privacyScope: PrivacyScope;
}

export interface PrivacyScopedRecord {
  provenance?: Pick<TelemetryProvenance, 'privacyScope'>;
  metadata?: Record<string, unknown>;
}

/**
 * Returns true when a record is tagged `local-only` in its provenance envelope,
 * top-level metadata, or nested `metadata.sidecar` stamp. Downstream LLM and
 * export guards use this to avoid transmitting edge-local captures externally.
 */
export function isLocalOnlyRecord(record: PrivacyScopedRecord): boolean {
  if (record.provenance?.privacyScope === 'local-only') return true;
  if (record.metadata?.['privacyScope'] === 'local-only') return true;
  const sidecarMeta = record.metadata?.['sidecar'];
  if (
    sidecarMeta &&
    typeof sidecarMeta === 'object' &&
    !Array.isArray(sidecarMeta) &&
    (sidecarMeta as Record<string, unknown>)['privacyScope'] === 'local-only'
  ) {
    return true;
  }
  return false;
}

/**
 * Filters a record list down to items not marked `local-only`.
 */
export function filterShareableRecords<T extends PrivacyScopedRecord>(
  records: readonly T[],
): T[] {
  return records.filter((record) => !isLocalOnlyRecord(record));
}
