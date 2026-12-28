import type { GlobeLayerDefinition } from './globe-layer-types';
import {
  BASE_RATE_ARCHIVE_CATEGORIES,
  CORE_EVENT_CATEGORIES,
  PLUGIN_INT_EVENT_CATEGORIES,
  type BaseRateArchiveCategory,
  type CoreEventCategory,
  type PluginIntEventCategory,
  type TelemetryProvenance,
} from './telemetry-types';

export {
  BASE_RATE_ARCHIVE_CATEGORIES,
  CORE_EVENT_CATEGORIES,
  PLUGIN_INT_EVENT_CATEGORIES,
};
export type { BaseRateArchiveCategory, CoreEventCategory, PluginIntEventCategory };

export type VeritasPluginKind = 'core' | 'public-plugin' | 'private-plugin';

export type VeritasPluginStatus = 'installed' | 'not-installed' | 'disabled';

export type VeritasPluginUiSlot =
  | 'top-nav'
  | 'page-route'
  | 'results-tab'
  | 'investigation-panel'
  | 'identity-panel'
  | 'dossier-panel'
  | 'investigation-action'
  | 'monitor-card-action'
  | 'globe-layer'
  | 'evidence-renderer'
  | 'sitrep-section';

export interface VeritasPluginNavItem {
  slot: 'top-nav';
  href: string;
  label: string;
  order?: number;
}

export interface VeritasPluginRoute {
  slot: 'page-route';
  path: string;
  label: string;
}

export interface VeritasPluginUiContribution {
  navItems?: VeritasPluginNavItem[];
  routes?: VeritasPluginRoute[];
  slots?: VeritasPluginUiSlot[];
}

export interface VeritasPluginBackendContribution {
  moduleName?: string;
  controllers?: string[];
  services?: string[];
  queueProcessors?: string[];
  signalAdapters?: string[];
  evidenceAdapters?: string[];
  connectors?: string[];
  mcpTools?: string[];
  capabilityProviders?: string[];
}

export interface VeritasPluginManifest {
  id: string;
  name: string;
  version: string;
  kind: VeritasPluginKind;
  status: VeritasPluginStatus;
  capabilities: string[];
  description?: string;
  ui?: VeritasPluginUiContribution;
  backend?: VeritasPluginBackendContribution;
}

// Cross-bundle DI tokens (Symbol.for ensures identity across symlinked/bundled packages).
export const PLUGIN_SIGNAL_ADAPTERS = Symbol.for('veritas.plugin.signalAdapters');
export const PLUGIN_EVIDENCE_ADAPTERS = Symbol.for('veritas.plugin.evidenceAdapters');
export const PLUGIN_CONNECTORS = Symbol.for('veritas.plugin.connectors');
export const PLUGIN_MCP_TOOLS = Symbol.for('veritas.plugin.mcpTools');
export const PLUGIN_CAPABILITY_PROVIDERS = Symbol.for('veritas.plugin.capabilityProviders');

export interface VeritasPluginCapabilityEntry {
  pluginId: string;
  key: string;
  available: boolean;
  source?: string;
  status?: 'live' | 'degraded' | 'unavailable';
  detail?: string;
  missingEnv?: string[];
  metadata?: Record<string, unknown>;
}

export interface VeritasPluginCapabilityProvider {
  pluginId: string;
  getCapabilities():
    | VeritasPluginCapabilityEntry
    | VeritasPluginCapabilityEntry[]
    | Promise<VeritasPluginCapabilityEntry | VeritasPluginCapabilityEntry[]>;
}

export interface VeritasPluginMcpToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (args: Record<string, unknown>) => Promise<unknown>;
}

export interface VeritasPluginConnectorDescriptor {
  platform: string;
  name?: string;
  available: () => boolean;
  [key: string]: unknown;
}

export interface VeritasPluginContext<TApi = Record<string, unknown>> {
  api: TApi;
  pluginId?: string;
  capabilities?: Record<string, unknown>;
}

export interface VeritasPluginGlobeLayerSlotProps {
  capabilities?: Record<string, unknown>;
  active?: boolean;
  onSelectObject?: (item: unknown) => void;
  onRegisterLayer?: (layer: GlobeLayerDefinition | null) => void;
  fetchEvents?: (params: {
    category?: string;
    limit?: number;
    since?: string;
    signal?: AbortSignal;
  }) => Promise<unknown[]>;
}

export interface VeritasPluginResultsTabSlotProps {
  query?: string;
  investigationId?: string;
  capabilities?: Record<string, unknown>;
}

export interface VeritasPluginEvidenceRendererSlotProps {
  seed: {
    id: string;
    kind: string;
    value: string;
    label?: string;
    metadata?: Record<string, unknown>;
    provenance?: TelemetryProvenance;
  };
  capabilities?: Record<string, unknown>;
}

export interface VeritasPluginSitRepSectionSlotProps {
  investigationId?: string;
  aoi?: Record<string, unknown>;
  capabilities?: Record<string, unknown>;
}
