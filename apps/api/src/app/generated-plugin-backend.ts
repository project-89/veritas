import { NETOPS_SIGNAL_ADAPTERS as pluginSignalAdapters1, NETOPS_EVIDENCE_ADAPTERS as pluginEvidenceAdapters1, NETOPS_CAPABILITY_PROVIDER as pluginCapabilityProvider1 } from "@veritas/plugin-netops/backend";
import type { Provider, Type } from '@nestjs/common';
import type { EvidenceAdapter, PluginSignalAdapterRegistration } from '@veritas/analysis';
import type {
  VeritasPluginCapabilityProvider,
  VeritasPluginConnectorDescriptor,
  VeritasPluginMcpToolDescriptor,
} from '@veritas/shared/types';

interface PluginExportSource<TValue> {
  pluginId: string;
  getValue: () => TValue;
}

interface CollectPluginExportsOptions<T> {
  allowSingle?: boolean;
  validateItem?: (pluginId: string, item: unknown) => { ok: true; value: T } | { ok: false };
  fallbackOnError?: (pluginId: string) => T;
}

function formatPluginLoadError(err: unknown): string {
  let isError = false;
  try {
    isError = err instanceof Error;
  } catch {
    return 'Unknown error';
  }
  if (isError) {
    try {
      const msg: unknown = (err as Error).message;
      return typeof msg === 'string' && msg ? msg : 'Error';
    } catch {
      return 'Error';
    }
  }
  try {
    return String(err);
  } catch {
    try {
      const json = JSON.stringify(err);
      return typeof json === 'string' ? json : 'Unknown error';
    } catch {
      return 'Unknown error';
    }
  }
}

function collectPluginExports<T>(
  slot: string,
  sources: ReadonlyArray<PluginExportSource<readonly T[]>>,
  options?: Omit<CollectPluginExportsOptions<T>, 'allowSingle'> & { allowSingle?: false },
): T[];
function collectPluginExports<T>(
  slot: string,
  sources: ReadonlyArray<PluginExportSource<T | readonly T[]>>,
  options: Omit<CollectPluginExportsOptions<T>, 'allowSingle'> & { allowSingle: true },
): T[];
function collectPluginExports<T>(
  slot: string,
  sources: ReadonlyArray<PluginExportSource<unknown>>,
  options?: CollectPluginExportsOptions<T>,
): T[] {
  const out: T[] = [];
  const pushValidated = (pluginId: string, raw: unknown) => {
    if (!options?.validateItem) {
      out.push(raw as T);
      return;
    }
    let result: { ok: true; value: T } | { ok: false };
    try {
      result = options.validateItem(pluginId, raw);
    } catch (err) {
      console.warn(`[veritas-plugins] Failed validating ${slot} item from "${pluginId}": ${formatPluginLoadError(err)}`);
      if (options.fallbackOnError) out.push(options.fallbackOnError(pluginId));
      return;
    }
    if (result.ok) {
      out.push(result.value);
    } else if (options.fallbackOnError) {
      out.push(options.fallbackOnError(pluginId));
    }
  };

  for (const source of sources) {
    let value: unknown;
    try {
      value = source.getValue();
    } catch (err) {
      console.warn(`[veritas-plugins] Failed reading ${slot} export from "${source.pluginId}": ${formatPluginLoadError(err)}`);
      if (options?.fallbackOnError) out.push(options.fallbackOnError(source.pluginId));
      continue;
    }
    let isArr: boolean;
    try {
      isArr = Array.isArray(value);
    } catch (err) {
      console.warn(`[veritas-plugins] Failed inspecting ${slot} export from "${source.pluginId}": ${formatPluginLoadError(err)}`);
      if (options?.fallbackOnError) out.push(options.fallbackOnError(source.pluginId));
      continue;
    }
    if (!isArr) {
      if (options?.allowSingle && value !== null && value !== undefined) {
        pushValidated(source.pluginId, value);
      } else {
        console.warn(`[veritas-plugins] Ignoring invalid ${slot} export from "${source.pluginId}" (expected ${options?.allowSingle ? 'object or array' : 'array'})`);
        if (options?.fallbackOnError) out.push(options.fallbackOnError(source.pluginId));
      }
      continue;
    }
    const items = value as readonly unknown[];
    let length: number;
    try {
      const candidateLength: unknown = items.length;
      if (
        typeof candidateLength !== 'number' ||
        !Number.isSafeInteger(candidateLength) ||
        candidateLength < 0
      ) {
        console.warn(`[veritas-plugins] Ignoring invalid ${slot}.length from "${source.pluginId}"`);
        if (options?.fallbackOnError) out.push(options.fallbackOnError(source.pluginId));
        continue;
      }
      length = candidateLength;
    } catch (err) {
      console.warn(`[veritas-plugins] Failed reading ${slot}.length from "${source.pluginId}": ${formatPluginLoadError(err)}`);
      if (options?.fallbackOnError) out.push(options.fallbackOnError(source.pluginId));
      continue;
    }
    for (let i = 0; i < length; i++) {
      let item: unknown;
      try {
        item = items[i];
      } catch (err) {
        console.warn(`[veritas-plugins] Failed reading ${slot}[${i}] from "${source.pluginId}": ${formatPluginLoadError(err)}`);
        if (options?.fallbackOnError) out.push(options.fallbackOnError(source.pluginId));
        continue;
      }
      pushValidated(source.pluginId, item);
    }
  }
  return out;
}

function validateSignalAdapterIdentity(
  declaredPluginId: string,
  raw: unknown,
): { ok: true; value: PluginSignalAdapterRegistration } | { ok: false } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    console.warn(`[veritas-plugins] Ignoring invalid signalAdapters item from "${declaredPluginId}" (expected object)`);
    return { ok: false };
  }
  const claimed = (raw as { pluginId?: unknown }).pluginId;
  if (typeof claimed !== 'string' || claimed.trim() !== declaredPluginId) {
    console.warn(`[veritas-plugins] Rejecting signalAdapters item from "${declaredPluginId}" with mismatched pluginId`);
    return { ok: false };
  }
  const target = raw as PluginSignalAdapterRegistration;
  const wrapper: PluginSignalAdapterRegistration = Object.freeze({
    pluginId: declaredPluginId,
    get name() {
      return target.name;
    },
    get kind() {
      return target.kind;
    },
    get intervalMinutes() {
      return target.intervalMinutes;
    },
    get initialDelayMs() {
      return target.initialDelayMs;
    },
    get fetchTimeoutMs() {
      return target.fetchTimeoutMs;
    },
    get windowHours() {
      return target.windowHours;
    },
    get keywords() {
      return target.keywords;
    },
    get adapter() {
      return target.adapter;
    },
    get available() {
      const fn = target.available;
      return typeof fn === 'function' ? () => fn.call(target) : fn;
    },
    get normalize() {
      const fn = target.normalize;
      return typeof fn === 'function'
        ? (signal: Parameters<NonNullable<PluginSignalAdapterRegistration['normalize']>>[0]) =>
            fn.call(target, signal)
        : fn;
    },
  });
  return { ok: true, value: wrapper };
}

function validateCapabilityProviderIdentity(
  declaredPluginId: string,
  raw: unknown,
): { ok: true; value: VeritasPluginCapabilityProvider } | { ok: false } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    console.warn(`[veritas-plugins] Ignoring invalid capabilityProviders item from "${declaredPluginId}" (expected object)`);
    return { ok: false };
  }
  const claimed = (raw as { pluginId?: unknown }).pluginId;
  if (typeof claimed !== 'string' || claimed.trim() !== declaredPluginId) {
    console.warn(`[veritas-plugins] Rejecting capabilityProviders item from "${declaredPluginId}" with mismatched pluginId`);
    return { ok: false };
  }
  const target = raw as VeritasPluginCapabilityProvider;
  const wrapper: VeritasPluginCapabilityProvider = Object.freeze({
    pluginId: declaredPluginId,
    getCapabilities() {
      const fn = target.getCapabilities;
      if (typeof fn !== 'function') {
        throw new TypeError('Capability provider is missing getCapabilities()');
      }
      return fn.call(target);
    },
  });
  return { ok: true, value: wrapper };
}

function makeUnavailableCapabilityProvider(pluginId: string): VeritasPluginCapabilityProvider {
  return {
    pluginId,
    getCapabilities: () => ({
      pluginId,
      key: pluginId,
      available: false,
      status: 'unavailable',
      detail: 'Capability provider export failed during load',
    }),
  };
}

export const GENERATED_PLUGIN_APP_PROVIDERS: Provider[] = [];

export const GENERATED_PLUGIN_CONTROLLERS: Type<unknown>[] = [];

export const GENERATED_PLUGIN_SIGNAL_ADAPTERS: PluginSignalAdapterRegistration[] = collectPluginExports<PluginSignalAdapterRegistration>("signalAdapters", [
  { pluginId: "veritas.plugin.netops", getValue: () => pluginSignalAdapters1 },
], { validateItem: validateSignalAdapterIdentity });

export const GENERATED_PLUGIN_EVIDENCE_ADAPTERS: EvidenceAdapter[] = collectPluginExports<EvidenceAdapter>("evidenceAdapters", [
  { pluginId: "veritas.plugin.netops", getValue: () => pluginEvidenceAdapters1 },
]);

export const GENERATED_PLUGIN_CONNECTORS: VeritasPluginConnectorDescriptor[] = [];

export const GENERATED_PLUGIN_MCP_TOOLS: VeritasPluginMcpToolDescriptor[] = [];

export const GENERATED_PLUGIN_CAPABILITY_PROVIDERS: VeritasPluginCapabilityProvider[] = collectPluginExports<VeritasPluginCapabilityProvider>("capabilityProviders", [
  { pluginId: "veritas.plugin.netops", getValue: () => pluginCapabilityProvider1 },
], { allowSingle: true, validateItem: validateCapabilityProviderIdentity, fallbackOnError: makeUnavailableCapabilityProvider });
