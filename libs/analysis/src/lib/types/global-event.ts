// ---------------------------------------------------------------------------
// GlobalEvent — real-time events from external signal sources (USGS, GDELT, ACLED)
// ---------------------------------------------------------------------------

import { CORE_EVENT_CATEGORIES, type CoreEventCategory } from '@veritas/shared/types';

export { CORE_EVENT_CATEGORIES };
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
}
