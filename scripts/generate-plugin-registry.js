const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_ROOT = process.cwd();
const VALID_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function getDefaultPaths(rootDir = DEFAULT_ROOT) {
  return {
    pluginRoots: [path.join(rootDir, 'packages'), path.join(rootDir, 'private-plugins', 'packages')],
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
  if (!packageJson.name || typeof packageJson.name !== 'string') {
    throw new Error(`Plugin package at ${pluginRoot} is missing a valid package name`);
  }

  return packageJson.name;
}

function resolvePluginImport(plugin, entry) {
  if (entry === 'src/backend/index.ts') {
    return `${plugin.packageName}/backend`;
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
        return {
          name: entry.name,
          root: pluginRoot,
          packageName: readPackageName(pluginRoot),
          ...config,
        };
      })
      .filter(Boolean);

    discovered.push(...pluginEntries);
  }

  const dedupedById = new Map();
  for (const plugin of discovered) {
    if (!plugin.id || typeof plugin.id !== 'string') {
      throw new Error(`Plugin at ${plugin.root} is missing a valid string id`);
    }
    dedupedById.set(plugin.id, plugin);
  }

  return Array.from(dedupedById.values()).sort((a, b) => a.id.localeCompare(b.id));
}

function buildSharedOutput(plugins, sharedOutput = getDefaultPaths().sharedOutput) {
  const imports = [];
  const symbols = [];

  plugins.forEach((plugin, index) => {
    const manifestSymbol = assertValidIdentifier(
      plugin.manifest?.symbol,
      `${plugin.id}.manifest.symbol`,
    );
    const alias = `pluginManifest${index}`;
    imports.push(
      `import { ${manifestSymbol} as ${alias} } from '${relativeImport(
        sharedOutput,
        path.join(plugin.root, plugin.manifest.entry),
      )}';`,
    );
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
  const investigationPanelEntries = [];
  const identityPanelEntries = [];
  const globeLayerEntries = [];
  const resultsTabEntries = [];
  const evidenceRendererEntries = [];
  const sitrepSectionEntries = [];

  const registerSlot = (items, prefix, targetEntries, slotName, keyFn, typeName, plugin, pluginIndex) => {
    (items ?? []).forEach((item, itemIndex) => {
      const symbol = assertValidIdentifier(item.symbol, `${plugin.id}.client.${slotName}[${itemIndex}].symbol`);
      const rawKey = keyFn(item);
      if (!rawKey || typeof rawKey !== 'string') {
        throw new Error(`Missing slot key for ${plugin.id}.client.${slotName}[${itemIndex}]`);
      }
      const alias = `${prefix}${pluginIndex}_${itemIndex}`;
      imports.push(
        `import { ${symbol} as ${alias} } from '${resolvePluginImport(plugin, item.entry)}';`,
      );
      targetEntries.push(`  ${JSON.stringify(rawKey)}: ${alias} as ComponentType<${typeName}>,`);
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

  return `/* eslint-disable @nx/enforce-module-boundaries -- generated plugin imports are intentionally resolved from installed plugin packages */
${imports.join('\n')}

import type { ComponentType } from 'react';
import type {
  VeritasPluginContext,
  VeritasPluginEvidenceRendererSlotProps,
  VeritasPluginGlobeLayerSlotProps,
  VeritasPluginResultsTabSlotProps,
  VeritasPluginSitRepSectionSlotProps,
} from '@veritas/shared/types';
import type { IdentityRecord, Investigation, InvestigationEvidenceSeed, MagiProfileMode, MentalModel } from './api';

export type VeritasPluginPageProps = VeritasPluginContext<Partial<typeof import('./api')>>;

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

export const GENERATED_PAGE_ROUTE_COMPONENTS: Record<string, ComponentType<VeritasPluginPageProps>> = {
${routeEntries.join('\n')}
};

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
  const providerSymbols = [];
  const controllerSymbols = [];
  const signalAdapterSymbols = [];
  const evidenceAdapterSymbols = [];
  const connectorSymbols = [];
  const mcpToolSymbols = [];
  const capabilityProviderSymbols = [];

  plugins.forEach((plugin, index) => {
    if (!plugin.backend) return;
    const importNames = [];
    const registerBackendSymbol = (field, aliasPrefix, targetList, wrapArray = false) => {
      const symbolName = plugin.backend[field];
      if (!symbolName) return;
      assertValidIdentifier(symbolName, `${plugin.id}.backend.${field}`);
      const alias = `${aliasPrefix}${index}`;
      importNames.push(`${symbolName} as ${alias}`);
      targetList.push(wrapArray ? `...(Array.isArray(${alias}) ? ${alias} : [${alias}])` : `...${alias}`);
    };

    registerBackendSymbol('controllersSymbol', 'pluginControllers', controllerSymbols);
    registerBackendSymbol('providersSymbol', 'pluginProviders', providerSymbols);
    registerBackendSymbol('signalAdaptersSymbol', 'pluginSignalAdapters', signalAdapterSymbols);
    registerBackendSymbol('evidenceAdaptersSymbol', 'pluginEvidenceAdapters', evidenceAdapterSymbols);
    registerBackendSymbol('connectorsSymbol', 'pluginConnectors', connectorSymbols);
    registerBackendSymbol('mcpToolsSymbol', 'pluginMcpTools', mcpToolSymbols);
    registerBackendSymbol(
      'capabilityProviderSymbol',
      'pluginCapabilityProvider',
      capabilityProviderSymbols,
      true,
    );

    if (importNames.length === 0) return;
    imports.push(
      `import { ${importNames.join(', ')} } from '${resolvePluginImport(plugin, plugin.backend.entry)}';`,
    );
  });

  return `${imports.join('\n')}
import type { EvidenceAdapter, PluginSignalAdapterRegistration } from '@veritas/analysis';
import type {
  VeritasPluginCapabilityProvider,
  VeritasPluginConnectorDescriptor,
  VeritasPluginMcpToolDescriptor,
} from '@veritas/shared/types';

export const GENERATED_PLUGIN_APP_PROVIDERS = [${providerSymbols.join(', ')}];

export const GENERATED_PLUGIN_CONTROLLERS = [${controllerSymbols.join(', ')}];

export const GENERATED_PLUGIN_SIGNAL_ADAPTERS: PluginSignalAdapterRegistration[] = [${signalAdapterSymbols.join(', ')}];

export const GENERATED_PLUGIN_EVIDENCE_ADAPTERS: EvidenceAdapter[] = [${evidenceAdapterSymbols.join(', ')}];

export const GENERATED_PLUGIN_CONNECTORS: VeritasPluginConnectorDescriptor[] = [${connectorSymbols.join(', ')}];

export const GENERATED_PLUGIN_MCP_TOOLS: VeritasPluginMcpToolDescriptor[] = [${mcpToolSymbols.join(', ')}];

export const GENERATED_PLUGIN_CAPABILITY_PROVIDERS: VeritasPluginCapabilityProvider[] = [${capabilityProviderSymbols.join(', ')}];
`;
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${content.trim()}\n`, 'utf8');
}

function generatePluginRegistries(options = {}) {
  const defaults = getDefaultPaths(options.rootDir);
  const pluginRoots = options.pluginRoots ?? defaults.pluginRoots;
  const sharedOutput = options.sharedOutput ?? defaults.sharedOutput;
  const clientOutput = options.clientOutput ?? defaults.clientOutput;
  const apiOutput = options.apiOutput ?? defaults.apiOutput;

  const plugins = readPluginConfigs(pluginRoots);
  writeFile(sharedOutput, buildSharedOutput(plugins, sharedOutput));
  writeFile(clientOutput, buildClientOutput(plugins));
  writeFile(apiOutput, buildApiOutput(plugins));

  return plugins;
}

if (require.main === module) {
  const plugins = generatePluginRegistries();
  console.log(`Generated plugin registries for ${plugins.length} plugin(s).`);
}

module.exports = {
  readPluginConfigs,
  buildSharedOutput,
  buildClientOutput,
  buildApiOutput,
  generatePluginRegistries,
};
