// ---------------------------------------------------------------------------
// GlobalEvent — real-time events from external signal sources (USGS, GDELT, ACLED)
// ---------------------------------------------------------------------------

import {
  BASE_RATE_ARCHIVE_CATEGORIES,
  CORE_EVENT_CATEGORIES,
  OBSERVATION_TYPES,
  PLUGIN_INT_EVENT_CATEGORIES,
  PRIVACY_SCOPES,
  SOURCE_TIERS,
  type BaseRateArchiveCategory,
  type CoreEventCategory,
  type ObservationType,
  type PluginIntEventCategory,
  type PrivacyScope,
  type SourceTier,
  type TelemetryProvenance,
} from '@veritas/shared/types';

export {
  BASE_RATE_ARCHIVE_CATEGORIES,
  CORE_EVENT_CATEGORIES,
  OBSERVATION_TYPES,
  PLUGIN_INT_EVENT_CATEGORIES,
  PRIVACY_SCOPES,
  SOURCE_TIERS,
};
export type {
  BaseRateArchiveCategory,
  ObservationType,
  PluginIntEventCategory,
  PrivacyScope,
  SourceTier,
  TelemetryProvenance,
};
export type EventCategory = CoreEventCategory;
export type EventSeverity = 'low' | 'medium' | 'high' | 'critical';

export interface GeoLocation {
  lat: number;
  lng: number;
  label: string;
  countryCode?: string;
  region?: string;
}

export interface GlobalEvent {
  id: string;
  source: string;
  category: EventCategory;
  severity: EventSeverity;
  title: string;
  description: string;
  timestamp: string;
  location: GeoLocation;
  magnitude: number;
  metadata: Record<string, unknown>;
  expiresAt: string;
  revisionSeq?: number;
  provenance?: TelemetryProvenance;
}
