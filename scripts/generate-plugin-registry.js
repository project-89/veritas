const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_ROOT = process.cwd();
const VALID_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const VALID_PACKAGE_NAME = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const ALLOWED_TOP_LEVEL_KEYS = new Set(['id', 'manifest', 'client', 'backend']);
const ALLOWED_MANIFEST_KEYS = new Set(['entry', 'symbol']);
const ALLOWED_CLIENT_KEYS = new Set([
  'routes',
  'investigationPanels',
  'identityPanels',
  'globeLayers',
  'resultsTabs',
  'evidenceRenderers',
  'sitrepSections',
]);
const ALLOWED_ROUTE_ITEM_KEYS = new Set(['path', 'entry', 'symbol']);
const ALLOWED_SLOT_ITEM_KEYS = new Set(['id', 'capability', 'key', 'entry', 'symbol']);
const ALLOWED_BACKEND_KEYS = new Set([
  'entry',
  'controllersSymbol',
  'providersSymbol',
  'signalAdaptersSymbol',
  'evidenceAdaptersSymbol',
  'connectorsSymbol',
  'mcpToolsSymbol',
  'capabilityProviderSymbol',
]);
const RESERVED_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertAllowedKeys(obj, allowed, context) {
  if (!isPlainObject(obj)) {
    throw new Error(`Expected object for ${context}`);
  }
  const unknown = Object.keys(obj).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    throw new Error(`Unknown key(s) in ${context}: ${unknown.join(', ')}`);
  }
}

function compareIds(a, b) {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function normalizeEntryPath(entry, context) {
  if (typeof entry !== 'string' || !entry.trim()) {
    throw new Error(`Missing or invalid entry path for ${context}`);
  }
  let normalized = entry.trim().replace(/\\/g, '/');
  if (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  if (
    !normalized ||
    normalized.startsWith('/') ||
    /^[A-Za-z]:\//.test(normalized) ||
    normalized.split('/').some((seg) => seg === '..' || seg === '')
  ) {
    throw new Error(`Invalid entry path ${JSON.stringify(entry)} for ${context}`);
  }
  return normalized;
}

function getDefaultPaths(rootDir = DEFAULT_ROOT, { publicOnly = false } = {}) {
  return {
    pluginRoots: publicOnly
      ? [path.join(rootDir, 'packages')]
      : [path.join(rootDir, 'packages'), path.join(rootDir, 'private-plugins', 'packages')],
    sharedOutput: path.join(rootDir, 'libs/shared/src/lib/plugins/generated-plugin-manifests.ts'),
    clientOutput: path.join(rootDir, 'apps/veritas-client/lib/generated-plugin-components.ts'),
    apiOutput: path.join(rootDir, 'apps/api/src/app/generated-plugin-backend.ts'),
  };
}

function toPosix(value) {
  return value.split(path.sep).join('/');
}

function relativeImport(fromFile, toFile) {
  const rel = path.relative(path.dirname(fromFile), toFile);
  const withoutExt = rel.replace(/\.[^.]+$/, '');
  return toPosix(withoutExt.startsWith('.') ? withoutExt : `./${withoutExt}`);
}

function assertValidIdentifier(symbol, context) {
  if (typeof symbol !== 'string' || !VALID_IDENTIFIER.test(symbol)) {
    throw new Error(`Invalid export symbol ${JSON.stringify(symbol)} for ${context}`);
  }
  return symbol;
}

function readPackageName(pluginRoot) {
  const packageJsonPath = path.join(pluginRoot, 'package.json');
  if (!fs.existsSync(packageJsonPath)) {
    throw new Error(`Missing package.json for plugin at ${pluginRoot}`);
  }

  const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
  if (
    !packageJson.name ||
    typeof packageJson.name !== 'string' ||
    !VALID_PACKAGE_NAME.test(packageJson.name)
  ) {
    throw new Error(
      `Plugin package at ${pluginRoot} has an invalid package name: ${JSON.stringify(packageJson.name)}`,
    );
  }

  return packageJson.name;
}

function resolvePluginImport(plugin, entry, context, scope) {
  const normalized = normalizeEntryPath(entry, context);
  if (scope === 'backend') {
    if (normalized !== 'src/backend/index.ts') {
      throw new Error(
        `Unsupported backend entry ${JSON.stringify(entry)} for ${context}; expected "src/backend/index.ts"`,
      );
    }
    return `${plugin.packageName}/backend`;
  }
  if (normalized !== 'src/index.ts') {
    throw new Error(
      `Unsupported client entry ${JSON.stringify(entry)} for ${context}; expected "src/index.ts"`,
    );
  }
  return plugin.packageName;
}

function readPluginConfigs(pluginRoots = getDefaultPaths().pluginRoots) {
  const discovered = [];

  for (const packagesDir of pluginRoots) {
    if (!fs.existsSync(packagesDir)) continue;

    const pluginEntries = fs
      .readdirSync(packagesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => {
        const pluginRoot = path.join(packagesDir, entry.name);
        const configPath = path.join(pluginRoot, 'plugin.json');
        if (!fs.existsSync(configPath)) return null;
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        assertAllowedKeys(config, ALLOWED_TOP_LEVEL_KEYS, configPath);
        if (!config.id || typeof config.id !== 'string' || !config.id.trim()) {
          throw new Error(`Plugin at ${pluginRoot} is missing a valid string id`);
        }
        assertAllowedKeys(config.manifest, ALLOWED_MANIFEST_KEYS, `${config.id}.manifest`);
        if (config.client !== undefined) {
          assertAllowedKeys(config.client, ALLOWED_CLIENT_KEYS, `${config.id}.client`);
        }
        if (config.backend !== undefined) {
          assertAllowedKeys(config.backend, ALLOWED_BACKEND_KEYS, `${config.id}.backend`);
        }
        return {
          ...config,
          id: config.id.trim(),
          name: entry.name,
          root: pluginRoot,
          packageName: readPackageName(pluginRoot),
        };
      })
      .filter(Boolean);

    discovered.push(...pluginEntries);
  }

  const byId = new Map();
  for (const plugin of discovered) {
    const existing = byId.get(plugin.id);
    if (existing) {
      throw new Error(
        `Duplicate plugin id ${JSON.stringify(plugin.id)} found in ${existing.root} and ${plugin.root}`,
      );
    }
    byId.set(plugin.id, plugin);
  }

  return Array.from(byId.values()).sort(compareIds);
}

function buildSharedOutput(plugins, sharedOutput = getDefaultPaths().sharedOutput) {
  const imports = [];
  const symbols = [];

  plugins.forEach((plugin, index) => {
    const manifestSymbol = assertValidIdentifier(
      plugin.manifest?.symbol,
      `${plugin.id}.manifest.symbol`,
    );
    const manifestEntry = normalizeEntryPath(plugin.manifest?.entry, `${plugin.id}.manifest.entry`);
    const resolvedRoot = path.resolve(plugin.root);
    const resolvedEntry = path.resolve(resolvedRoot, manifestEntry);
    if (!resolvedEntry.startsWith(resolvedRoot + path.sep)) {
      throw new Error(
        `Manifest entry ${JSON.stringify(plugin.manifest.entry)} escapes plugin root for ${plugin.id}`,
      );
    }
    const alias = `pluginManifest${index}`;
    const specifier = relativeImport(sharedOutput, resolvedEntry);
    imports.push(`import { ${manifestSymbol} as ${alias} } from ${JSON.stringify(specifier)};`);
    symbols.push(alias);
  });

  return `${imports.join('\n')}

import type { VeritasPluginManifest } from '@veritas/shared/types';

export const INSTALLED_PLUGIN_MANIFESTS: VeritasPluginManifest[] = [${symbols.join(', ')}];
`;
}

function buildClientOutput(plugins) {
  const imports = [];
  const routeEntries = [];
  const routeTypeEntries = [];
  const routeValueTypes = [];
  const investigationPanelEntries = [];
  const identityPanelEntries = [];
  const globeLayerEntries = [];
  const resultsTabEntries = [];
  const evidenceRendererEntries = [];
  const sitrepSectionEntries = [];

  const seenKeysBySlot = new Map();

  const registerSlot = (
    items,
    prefix,
    targetEntries,
    slotName,
    keyFn,
    typeName,
    plugin,
    pluginIndex,
    isRoute = false,
  ) => {
    if (items === undefined) return;
    if (!Array.isArray(items)) {
      throw new Error(`Expected array for ${plugin.id}.client.${slotName}`);
    }
    let seenKeys = seenKeysBySlot.get(slotName);
    if (!seenKeys) {
      seenKeys = new Map();
      seenKeysBySlot.set(slotName, seenKeys);
    }

    items.forEach((item, itemIndex) => {
      const ctx = `${plugin.id}.client.${slotName}[${itemIndex}]`;
      if (!isPlainObject(item)) {
        throw new Error(`Expected object for ${ctx}`);
      }
      assertAllowedKeys(
        item,
        isRoute ? ALLOWED_ROUTE_ITEM_KEYS : ALLOWED_SLOT_ITEM_KEYS,
        ctx,
      );
      const symbol = assertValidIdentifier(item.symbol, `${ctx}.symbol`);
      const rawKey = keyFn(item);
      if (!rawKey || typeof rawKey !== 'string' || !rawKey.trim()) {
        throw new Error(`Missing slot key for ${ctx}`);
      }
      if (RESERVED_OBJECT_KEYS.has(rawKey)) {
        throw new Error(`Reserved slot key ${JSON.stringify(rawKey)} is not allowed for ${ctx}`);
      }
      const priorPlugin = seenKeys.get(rawKey);
      if (priorPlugin) {
        throw new Error(
          `Duplicate client.${slotName} key ${JSON.stringify(rawKey)} declared by ${priorPlugin} and ${plugin.id}`,
        );
      }
      seenKeys.set(rawKey, plugin.id);

      const specifier = resolvePluginImport(plugin, item.entry, `${ctx}.entry`, 'client');
      const alias = `${prefix}${pluginIndex}_${itemIndex}`;
      imports.push(`import { ${symbol} as ${alias} } from ${JSON.stringify(specifier)};`);
      if (isRoute) {
        const componentType = `ComponentType<ComponentProps<typeof ${alias}>>`;
        routeTypeEntries.push(`  readonly [${JSON.stringify(rawKey)}]?: ${componentType};`);
        routeValueTypes.push(componentType);
        targetEntries.push(`  [${JSON.stringify(rawKey)}]: ${alias},`);
      } else {
        targetEntries.push(`  [${JSON.stringify(rawKey)}]: ${alias} as ComponentType<${typeName}>,`);
      }
    });
  };

  plugins.forEach((plugin, index) => {
    const client = plugin.client ?? {};
    registerSlot(
      client.routes,
      'pluginRoute',
      routeEntries,
      'routes',
      (r) => r.path,
      'VeritasPluginPageProps',
      plugin,
      index,
      true,
    );
    registerSlot(
      client.investigationPanels,
      'pluginInvestigationPanel',
      investigationPanelEntries,
      'investigationPanels',
      (p) => p.capability ?? p.id ?? p.key,
      'GeneratedInvestigationPanelProps',
      plugin,
      index,
    );
    registerSlot(
      client.identityPanels,
      'pluginIdentityPanel',
      identityPanelEntries,
      'identityPanels',
      (p) => p.capability ?? p.id ?? p.key,
      'GeneratedIdentityPanelProps',
      plugin,
      index,
    );
    registerSlot(
      client.globeLayers,
      'pluginGlobeLayer',
      globeLayerEntries,
      'globeLayers',
      (l) => l.id ?? l.capability ?? l.key,
      'VeritasPluginGlobeLayerSlotProps',
      plugin,
      index,
    );
    registerSlot(
      client.resultsTabs,
      'pluginResultsTab',
      resultsTabEntries,
      'resultsTabs',
      (t) => t.id ?? t.capability ?? t.key,
      'VeritasPluginResultsTabSlotProps',
      plugin,
      index,
    );
    registerSlot(
      client.evidenceRenderers,
      'pluginEvidenceRenderer',
      evidenceRendererEntries,
      'evidenceRenderers',
      (r) => r.id ?? r.capability ?? r.key,
      'VeritasPluginEvidenceRendererSlotProps',
      plugin,
      index,
    );
    registerSlot(
      client.sitrepSections,
      'pluginSitRepSection',
      sitrepSectionEntries,
      'sitrepSections',
      (s) => s.id ?? s.capability ?? s.key,
      'VeritasPluginSitRepSectionSlotProps',
      plugin,
      index,
    );
  });

  const reactTypeImport =
    routeEntries.length > 0
      ? "import type { ComponentProps, ComponentType } from 'react';"
      : "import type { ComponentType } from 'react';";
  const pageRouteDecl =
    routeEntries.length > 0
      ? `export const GENERATED_PAGE_ROUTE_COMPONENTS = {
${routeEntries.join('\n')}
} as {
${routeTypeEntries.join('\n')}
} & {
  readonly [route: string]: ComponentType<VeritasPluginFallbackPageProps> | undefined;
};`
      : `export const GENERATED_PAGE_ROUTE_COMPONENTS: Record<
  string,
  ComponentType<VeritasPluginFallbackPageProps> | undefined
> = {};`;

  return `/* eslint-disable @nx/enforce-module-boundaries -- generated plugin imports are intentionally resolved from installed plugin packages */
${imports.join('\n')}

${reactTypeImport}
import type {
  VeritasPluginContext,
  VeritasPluginEvidenceRendererSlotProps,
  VeritasPluginGlobeLayerSlotProps,
  VeritasPluginResultsTabSlotProps,
  VeritasPluginSitRepSectionSlotProps,
} from '@veritas/shared/types';
import type { IdentityRecord, Investigation, InvestigationEvidenceSeed, MagiProfileMode, MentalModel } from './api';

export type VeritasPluginPageProps = VeritasPluginContext<typeof import('./api')>;
export type VeritasPluginFallbackPageProps = VeritasPluginContext<Partial<typeof import('./api')>>;

type GeneratedInvestigationPanelProps = {
  investigationRecord?: Investigation | null;
  mentalModel?: MentalModel | null;
  mentalModelSaving?: boolean;
  onAddEvidenceSeed?: (seed: {
    kind: InvestigationEvidenceSeed['kind'];
    value: string;
    notes?: string | null;
  }) => Promise<void>;
  onBuildMentalModel?: () => Promise<void>;
  onRefreshMentalModel?: () => Promise<void>;
};

type GeneratedIdentityPanelProps = {
  identity: IdentityRecord;
  onGenerateProfile?: (id: string, mode: MagiProfileMode) => void;
};

${pageRouteDecl}

export const GENERATED_INVESTIGATION_PANEL_COMPONENTS: Record<string, ComponentType<GeneratedInvestigationPanelProps>> = {
${investigationPanelEntries.join('\n')}
};

export const GENERATED_IDENTITY_PANEL_COMPONENTS: Record<string, ComponentType<GeneratedIdentityPanelProps>> = {
${identityPanelEntries.join('\n')}
};

export const GENERATED_GLOBE_LAYER_COMPONENTS: Record<string, ComponentType<VeritasPluginGlobeLayerSlotProps>> = {
${globeLayerEntries.join('\n')}
};

export const GENERATED_RESULTS_TAB_COMPONENTS: Record<string, ComponentType<VeritasPluginResultsTabSlotProps>> = {
${resultsTabEntries.join('\n')}
};

export const GENERATED_EVIDENCE_RENDERER_COMPONENTS: Record<string, ComponentType<VeritasPluginEvidenceRendererSlotProps>> = {
${evidenceRendererEntries.join('\n')}
};

export const GENERATED_SITREP_SECTION_COMPONENTS: Record<string, ComponentType<VeritasPluginSitRepSectionSlotProps>> = {
${sitrepSectionEntries.join('\n')}
};

export const GENERATED_PLUGIN_SLOTS = {
  'page-route': GENERATED_PAGE_ROUTE_COMPONENTS,
  'investigation-panel': GENERATED_INVESTIGATION_PANEL_COMPONENTS,
  'identity-panel': GENERATED_IDENTITY_PANEL_COMPONENTS,
  'globe-layer': GENERATED_GLOBE_LAYER_COMPONENTS,
  'results-tab': GENERATED_RESULTS_TAB_COMPONENTS,
  'evidence-renderer': GENERATED_EVIDENCE_RENDERER_COMPONENTS,
  'sitrep-section': GENERATED_SITREP_SECTION_COMPONENTS,
};
`;
}

function buildApiOutput(plugins) {
  const imports = [];
  const providerSources = [];
  const controllerSources = [];
  const signalAdapterSources = [];
  const evidenceAdapterSources = [];
  const connectorSources = [];
  const mcpToolSources = [];
  const capabilityProviderSources = [];

  plugins.forEach((plugin, index) => {
    if (!plugin.backend) return;
    const specifier = resolvePluginImport(
      plugin,
      plugin.backend.entry,
      `${plugin.id}.backend.entry`,
      'backend',
    );
    const importNames = [];
    const registerBackendSymbol = (field, aliasPrefix, targetList) => {
      const symbolName = plugin.backend[field];
      if (symbolName === undefined) return;
      assertValidIdentifier(symbolName, `${plugin.id}.backend.${field}`);
      const alias = `${aliasPrefix}${index}`;
      importNames.push(`${symbolName} as ${alias}`);
      targetList.push(`  { pluginId: ${JSON.stringify(plugin.id)}, getValue: () => ${alias} },`);
    };

    registerBackendSymbol('controllersSymbol', 'pluginControllers', controllerSources);
    registerBackendSymbol('providersSymbol', 'pluginProviders', providerSources);
    registerBackendSymbol('signalAdaptersSymbol', 'pluginSignalAdapters', signalAdapterSources);
    registerBackendSymbol('evidenceAdaptersSymbol', 'pluginEvidenceAdapters', evidenceAdapterSources);
    registerBackendSymbol('connectorsSymbol', 'pluginConnectors', connectorSources);
    registerBackendSymbol('mcpToolsSymbol', 'pluginMcpTools', mcpToolSources);
    registerBackendSymbol(
      'capabilityProviderSymbol',
      'pluginCapabilityProvider',
      capabilityProviderSources,
    );

    if (importNames.length === 0) return;
    imports.push(`import { ${importNames.join(', ')} } from ${JSON.stringify(specifier)};`);
  });

  const hasAnyBackend =
    providerSources.length > 0 ||
    controllerSources.length > 0 ||
    signalAdapterSources.length > 0 ||
    evidenceAdapterSources.length > 0 ||
    connectorSources.length > 0 ||
    mcpToolSources.length > 0 ||
    capabilityProviderSources.length > 0;

  const hasSignals = signalAdapterSources.length > 0;
  const hasCapabilities = capabilityProviderSources.length > 0;
  const helpersBlock = hasAnyBackend
    ? `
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
      if (typeof msg === 'string' && msg) {
        return msg;
      }
      const name: unknown = (err as Error).name;
      return typeof name === 'string' && name ? name : 'Error';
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
      console.warn(\`[veritas-plugins] Failed validating \${slot} item from "\${pluginId}": \${formatPluginLoadError(err)}\`);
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
      console.warn(\`[veritas-plugins] Failed reading \${slot} export from "\${source.pluginId}": \${formatPluginLoadError(err)}\`);
      if (options?.fallbackOnError) out.push(options.fallbackOnError(source.pluginId));
      continue;
    }
    let isArr: boolean;
    try {
      isArr = Array.isArray(value);
    } catch (err) {
      console.warn(\`[veritas-plugins] Failed inspecting \${slot} export from "\${source.pluginId}": \${formatPluginLoadError(err)}\`);
      if (options?.fallbackOnError) out.push(options.fallbackOnError(source.pluginId));
      continue;
    }
    if (!isArr) {
      if (options?.allowSingle && value !== null && value !== undefined) {
        pushValidated(source.pluginId, value);
      } else {
        console.warn(\`[veritas-plugins] Ignoring invalid \${slot} export from "\${source.pluginId}" (expected \${options?.allowSingle ? 'object or array' : 'array'})\`);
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
        console.warn(\`[veritas-plugins] Ignoring invalid \${slot}.length from "\${source.pluginId}"\`);
        if (options?.fallbackOnError) out.push(options.fallbackOnError(source.pluginId));
        continue;
      }
      length = candidateLength;
    } catch (err) {
      console.warn(\`[veritas-plugins] Failed reading \${slot}.length from "\${source.pluginId}": \${formatPluginLoadError(err)}\`);
      if (options?.fallbackOnError) out.push(options.fallbackOnError(source.pluginId));
      continue;
    }
    for (let i = 0; i < length; i++) {
      let item: unknown;
      try {
        item = items[i];
      } catch (err) {
        console.warn(\`[veritas-plugins] Failed reading \${slot}[\${i}] from "\${source.pluginId}": \${formatPluginLoadError(err)}\`);
        if (options?.fallbackOnError) out.push(options.fallbackOnError(source.pluginId));
        continue;
      }
      pushValidated(source.pluginId, item);
    }
  }
  return out;
}
${
  hasSignals
    ? `
function validateSignalAdapterIdentity(
  declaredPluginId: string,
  raw: unknown,
): { ok: true; value: PluginSignalAdapterRegistration } | { ok: false } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    console.warn(\`[veritas-plugins] Ignoring invalid signalAdapters item from "\${declaredPluginId}" (expected object)\`);
    return { ok: false };
  }
  const claimed = (raw as { pluginId?: unknown }).pluginId;
  if (typeof claimed !== 'string' || claimed.trim() !== declaredPluginId) {
    console.warn(\`[veritas-plugins] Rejecting signalAdapters item from "\${declaredPluginId}" with mismatched pluginId\`);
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
`
    : ''
}${
  hasCapabilities
    ? `
function validateCapabilityProviderIdentity(
  declaredPluginId: string,
  raw: unknown,
): { ok: true; value: VeritasPluginCapabilityProvider } | { ok: false } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    console.warn(\`[veritas-plugins] Ignoring invalid capabilityProviders item from "\${declaredPluginId}" (expected object)\`);
    return { ok: false };
  }
  const claimed = (raw as { pluginId?: unknown }).pluginId;
  if (typeof claimed !== 'string' || claimed.trim() !== declaredPluginId) {
    console.warn(\`[veritas-plugins] Rejecting capabilityProviders item from "\${declaredPluginId}" with mismatched pluginId\`);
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
`
    : ''
}`
    : '';

  const formatArrayExport = (name, typeName, slot, sources, extraOptions) => {
    if (sources.length === 0) {
      return `export const ${name}: ${typeName}[] = [];`;
    }
    const optsArg = extraOptions ? `, ${extraOptions}` : '';
    return `export const ${name}: ${typeName}[] = collectPluginExports<${typeName}>(${JSON.stringify(slot)}, [\n${sources.join('\n')}\n]${optsArg});`;
  };

  return `${imports.join('\n')}
import type { Provider, Type } from '@nestjs/common';
import type { EvidenceAdapter, PluginSignalAdapterRegistration } from '@veritas/analysis';
import type {
  VeritasPluginCapabilityProvider,
  VeritasPluginConnectorDescriptor,
  VeritasPluginMcpToolDescriptor,
} from '@veritas/shared/types';
${helpersBlock}
${formatArrayExport('GENERATED_PLUGIN_APP_PROVIDERS', 'Provider', 'providers', providerSources)}

${formatArrayExport('GENERATED_PLUGIN_CONTROLLERS', 'Type<unknown>', 'controllers', controllerSources)}

${formatArrayExport(
  'GENERATED_PLUGIN_SIGNAL_ADAPTERS',
  'PluginSignalAdapterRegistration',
  'signalAdapters',
  signalAdapterSources,
  '{ validateItem: validateSignalAdapterIdentity }',
)}

${formatArrayExport('GENERATED_PLUGIN_EVIDENCE_ADAPTERS', 'EvidenceAdapter', 'evidenceAdapters', evidenceAdapterSources)}

${formatArrayExport('GENERATED_PLUGIN_CONNECTORS', 'VeritasPluginConnectorDescriptor', 'connectors', connectorSources)}

${formatArrayExport('GENERATED_PLUGIN_MCP_TOOLS', 'VeritasPluginMcpToolDescriptor', 'mcpTools', mcpToolSources)}

${formatArrayExport(
  'GENERATED_PLUGIN_CAPABILITY_PROVIDERS',
  'VeritasPluginCapabilityProvider',
  'capabilityProviders',
  capabilityProviderSources,
  '{ allowSingle: true, validateItem: validateCapabilityProviderIdentity, fallbackOnError: makeUnavailableCapabilityProvider }',
)}
`;
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${content.trim()}\n`, 'utf8');
}

function generatePluginRegistries(options = {}) {
  const defaults = getDefaultPaths(options.rootDir, { publicOnly: Boolean(options.publicOnly) });
  const pluginRoots = options.pluginRoots ?? defaults.pluginRoots;
  const sharedOutput = options.sharedOutput ?? defaults.sharedOutput;
  const clientOutput = options.clientOutput ?? defaults.clientOutput;
  const apiOutput = options.apiOutput ?? defaults.apiOutput;

  const plugins = readPluginConfigs(pluginRoots);
  const sharedContent = buildSharedOutput(plugins, sharedOutput);
  const clientContent = buildClientOutput(plugins);
  const apiContent = buildApiOutput(plugins);

  writeFile(sharedOutput, sharedContent);
  writeFile(clientOutput, clientContent);
  writeFile(apiOutput, apiContent);

  return plugins;
}

if (require.main === module) {
  const publicOnly = process.argv.includes('--public-only');
  const plugins = generatePluginRegistries({ publicOnly });
  console.log(
    `Generated plugin registries for ${plugins.length} plugin(s)${publicOnly ? ' (public only)' : ''}.`,
  );
}

module.exports = {
  readPluginConfigs,
  buildSharedOutput,
  buildClientOutput,
  buildApiOutput,
  generatePluginRegistries,
};
