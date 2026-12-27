import { MAGI_PLUGIN_CONTROLLERS as pluginControllers1, MAGI_PLUGIN_APP_PROVIDERS as pluginProviders1 } from '@veritas/plugin-magi/backend';
import type { EvidenceAdapter, PluginSignalAdapterRegistration } from '@veritas/analysis';
import type {
  VeritasPluginCapabilityProvider,
  VeritasPluginConnectorDescriptor,
  VeritasPluginMcpToolDescriptor,
} from '@veritas/shared/types';

export const GENERATED_PLUGIN_APP_PROVIDERS = [...pluginProviders1];

export const GENERATED_PLUGIN_CONTROLLERS = [...pluginControllers1];

export const GENERATED_PLUGIN_SIGNAL_ADAPTERS: PluginSignalAdapterRegistration[] = [];

export const GENERATED_PLUGIN_EVIDENCE_ADAPTERS: EvidenceAdapter[] = [];

export const GENERATED_PLUGIN_CONNECTORS: VeritasPluginConnectorDescriptor[] = [];

export const GENERATED_PLUGIN_MCP_TOOLS: VeritasPluginMcpToolDescriptor[] = [];

export const GENERATED_PLUGIN_CAPABILITY_PROVIDERS: VeritasPluginCapabilityProvider[] = [];
