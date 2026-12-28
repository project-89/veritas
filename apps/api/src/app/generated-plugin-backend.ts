import type { EvidenceAdapter, PluginSignalAdapterRegistration } from '@veritas/analysis';
import type {
  VeritasPluginCapabilityProvider,
  VeritasPluginConnectorDescriptor,
  VeritasPluginMcpToolDescriptor,
} from '@veritas/shared/types';

export const GENERATED_PLUGIN_APP_PROVIDERS = [];

export const GENERATED_PLUGIN_CONTROLLERS = [];

export const GENERATED_PLUGIN_SIGNAL_ADAPTERS: PluginSignalAdapterRegistration[] = [];

export const GENERATED_PLUGIN_EVIDENCE_ADAPTERS: EvidenceAdapter[] = [];

export const GENERATED_PLUGIN_CONNECTORS: VeritasPluginConnectorDescriptor[] = [];

export const GENERATED_PLUGIN_MCP_TOOLS: VeritasPluginMcpToolDescriptor[] = [];

export const GENERATED_PLUGIN_CAPABILITY_PROVIDERS: VeritasPluginCapabilityProvider[] = [];
