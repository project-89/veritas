import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import util from 'node:util';
import { Logger } from '@nestjs/common';
import type { ModuleRef } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import {
  AnalysisModule,
  CORE_EVENT_CATEGORIES,
  GlobalEventAggregationService,
  resolvePluginFetchTimeoutMs,
  resolvePluginInitialDelayMs,
  resolvePluginIntervalMs,
  resolvePluginWindowHours,
  type GlobalEvent,
  type PluginSignalAdapterRegistration,
} from '@veritas/analysis';
import { IngestionService, WebSearchService } from '@veritas/ingestion';
import { GlobalEventModel } from '../../../../libs/ingestion/src/lib/schemas/global-event.schema';
import {
  PLUGIN_CAPABILITY_PROVIDERS,
  PLUGIN_SIGNAL_ADAPTERS,
  type VeritasPluginCapabilityEntry,
  type VeritasPluginCapabilityProvider,
} from '@veritas/shared/types';
import mongoose from 'mongoose';
import ts from 'typescript';
import {
  CAPABILITY_PROVIDER_TIMEOUT_MS,
  CapabilitiesController,
} from '../../src/app/controllers/capabilities.controller';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const registry = require('../../../../scripts/generate-plugin-registry.js') as {
  readPluginConfigs: (roots: string[]) => Array<{ id: string; packageName: string }>;
  buildSharedOutput: (plugins: unknown[], outPath: string) => string;
  buildClientOutput: (plugins: unknown[]) => string;
  buildApiOutput: (plugins: unknown[]) => string;
  generatePluginRegistries: (options: {
    rootDir?: string;
    pluginRoots?: string[];
    sharedOutput?: string;
    clientOutput?: string;
    apiOutput?: string;
  }) => Array<{ id: string }>;
};

function stubCorePollers(svc: GlobalEventAggregationService) {
  const internal = svc as unknown as Record<string, () => Promise<void>>;
  for (const key of [
    'pollUsgs',
    'pollCoingecko',
    'pollRss',
    'pollGdelt',
    'pollGdacs',
    'pollEonet',
    'pollNws',
    'pollWeather',
    'pollAcled',
    'pollGfw',
  ]) {
    internal[key] = jest.fn().mockResolvedValue(undefined);
  }
}

function makeService(
  registrations: PluginSignalAdapterRegistration[],
  eventRepo?: { upsertEvent: jest.Mock },
) {
  const fakeModuleRef = { get: jest.fn() } as unknown as ModuleRef;
  const svc = new GlobalEventAggregationService(
    fakeModuleRef,
    eventRepo,
    undefined,
    [],
    undefined,
    registrations,
  );
  stubCorePollers(svc);
  return svc;
}

function makeMockServices() {
  return {
    ingestion: {
      getConnectorCapability: () => [{ platform: 'rss', status: 'live' }],
    } as unknown as IngestionService,
    webSearch: { providers: [] } as unknown as WebSearchService,
  };
}

describe('VF-03 generalized plugin SDK', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    jest.useRealTimers();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempPluginWorkspace() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'veritas-plugin-sdk-'));
    tempDirs.push(tmp);
    const packagesDir = path.join(tmp, 'packages');
    fs.mkdirSync(packagesDir, { recursive: true });
    return { tmp, packagesDir };
  }

  function writePluginFixture(
    packagesDir: string,
    dirName: string,
    pkgName: string,
    pluginJson: Record<string, unknown>,
  ) {
    const root = path.join(packagesDir, dirName);
    fs.mkdirSync(path.join(root, 'src', 'backend'), { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: pkgName }), 'utf8');
    fs.writeFileSync(path.join(root, 'plugin.json'), JSON.stringify(pluginJson), 'utf8');
    return root;
  }

  it('resolves plugin DI tokens through a real NestJS AnalysisModule.forRoot() graph', async () => {
    const { ingestion, webSearch } = makeMockServices();
    const signalReg: PluginSignalAdapterRegistration = {
      pluginId: 'veritas.plugin.di-test',
      name: 'DI Signal Feed',
      kind: 'network',
      intervalMinutes: 15,
      available: () => true,
      adapter: {
        domain: 'political',
        name: 'DiAdapter',
        scope: 'global',
        maxAgeMs: 60_000,
        fetchSignals: jest.fn().mockResolvedValue([]),
      },
    };
    const capProvider: VeritasPluginCapabilityProvider = {
      pluginId: 'veritas.plugin.di-test',
      getCapabilities: async () => ({
        pluginId: 'veritas.plugin.di-test',
        key: 'di-cap',
        available: true,
        status: 'live',
      }),
    };

    const moduleRef = await Test.createTestingModule({
      imports: [AnalysisModule.forRoot({ pluginSignalAdapters: [signalReg] })],
      controllers: [CapabilitiesController],
      providers: [
        { provide: IngestionService, useValue: ingestion },
        { provide: WebSearchService, useValue: webSearch },
        { provide: PLUGIN_CAPABILITY_PROVIDERS, useValue: [capProvider] },
        { provide: CAPABILITY_PROVIDER_TIMEOUT_MS, useValue: 500 },
      ],
    }).compile();

    try {
      const boundAdapters = moduleRef.get<PluginSignalAdapterRegistration[]>(PLUGIN_SIGNAL_ADAPTERS);
      const agg = moduleRef.get(GlobalEventAggregationService);
      const ctrl = moduleRef.get(CapabilitiesController);

      expect(boundAdapters).toEqual([signalReg]);
      expect(
        (ctrl as unknown as { globalEvents?: GlobalEventAggregationService }).globalEvents,
      ).toBe(agg);

      const caps = await ctrl.getCapabilities();
      expect(caps.plugins['di-cap']).toMatchObject({
        pluginId: 'veritas.plugin.di-test',
        available: true,
        status: 'live',
      });
      expect(
        caps.signals.some(
          (s) =>
            'pluginId' in s &&
            s.pluginId === 'veritas.plugin.di-test' &&
            s.available === true &&
            s.intervalMinutes === 15,
        ),
      ).toBe(true);
    } finally {
      await moduleRef.close();
    }
  });

  it('generates sorted shared, client (7 slots + strict route props), and backend (7 arrays) registries', () => {
    const { tmp, packagesDir } = makeTempPluginWorkspace();

    writePluginFixture(packagesDir, 'zeta-plugin', '@veritas/plugin-zeta', {
      id: 'veritas.plugin.zeta',
      manifest: { entry: 'src/manifest.ts', symbol: 'zetaManifest' },
      client: {
        routes: [{ path: '/zeta', entry: './src/index.ts', symbol: 'ZetaPage' }],
        investigationPanels: [
          { capability: 'zeta-inv', entry: 'src/index.ts', symbol: 'ZetaInvPanel' },
        ],
        identityPanels: [
          { capability: 'zeta-id', entry: 'src/index.ts', symbol: 'ZetaIdPanel' },
        ],
        globeLayers: [{ id: 'zeta-layer', entry: 'src/index.ts', symbol: 'ZetaGlobeLayer' }],
        resultsTabs: [{ id: 'zeta-tab', entry: 'src/index.ts', symbol: 'ZetaResultsTab' }],
        evidenceRenderers: [
          { id: 'zeta-seed', entry: 'src/index.ts', symbol: 'ZetaEvidenceRenderer' },
        ],
        sitrepSections: [
          { id: 'zeta-sitrep', entry: 'src/index.ts', symbol: 'ZetaSitRepSection' },
        ],
      },
      backend: {
        entry: './src/backend/index.ts',
        controllersSymbol: 'ZETA_CONTROLLERS',
        providersSymbol: 'ZETA_PROVIDERS',
        signalAdaptersSymbol: 'ZETA_SIGNAL_ADAPTERS',
        evidenceAdaptersSymbol: 'ZETA_EVIDENCE_ADAPTERS',
        connectorsSymbol: 'ZETA_CONNECTORS',
        mcpToolsSymbol: 'ZETA_MCP_TOOLS',
        capabilityProviderSymbol: 'ZETA_CAPABILITY_PROVIDER',
      },
    });

    writePluginFixture(packagesDir, 'alpha-plugin', '@veritas/plugin-alpha', {
      id: 'veritas.plugin.alpha',
      manifest: { entry: 'src/manifest.ts', symbol: 'alphaManifest' },
      client: {
        routes: [{ path: '/alpha', entry: 'src/index.ts', symbol: 'AlphaPage' }],
      },
    });

    const sharedOutput = path.join(tmp, 'generated-manifests.ts');
    const clientOutput = path.join(tmp, 'generated-client.ts');
    const apiOutput = path.join(tmp, 'generated-api.ts');

    const plugins = registry.generatePluginRegistries({
      pluginRoots: [packagesDir],
      sharedOutput,
      clientOutput,
      apiOutput,
    });
    expect(plugins.map((p) => p.id)).toEqual(['veritas.plugin.alpha', 'veritas.plugin.zeta']);

    const sharedCode = fs.readFileSync(sharedOutput, 'utf8');
    expect(sharedCode).toContain('alphaManifest as pluginManifest0');
    expect(sharedCode).toContain('zetaManifest as pluginManifest1');

    const clientCode = fs.readFileSync(clientOutput, 'utf8');
    expect(clientCode).not.toContain('GeneratedAtlasPageProps');
    expect(clientCode).toContain(
      "export type VeritasPluginPageProps = VeritasPluginContext<typeof import('./api')>;",
    );
    expect(clientCode).toContain(
      "export type VeritasPluginFallbackPageProps = VeritasPluginContext<Partial<typeof import('./api')>>;",
    );
    expect(clientCode).toContain(
      'readonly ["/alpha"]?: ComponentType<ComponentProps<typeof pluginRoute0_0>>;',
    );
    expect(clientCode).toContain('["/alpha"]: pluginRoute0_0,');
    expect(clientCode).toContain('["/zeta"]: pluginRoute1_0,');
    expect(clientCode).toContain('["zeta-inv"]: pluginInvestigationPanel1_0');
    expect(clientCode).toContain('["zeta-id"]: pluginIdentityPanel1_0');
    expect(clientCode).toContain('["zeta-layer"]: pluginGlobeLayer1_0');
    expect(clientCode).toContain('["zeta-tab"]: pluginResultsTab1_0');
    expect(clientCode).toContain('["zeta-seed"]: pluginEvidenceRenderer1_0');
    expect(clientCode).toContain('["zeta-sitrep"]: pluginSitRepSection1_0');
    expect(clientCode).toContain('export const GENERATED_PLUGIN_SLOTS');

    const apiCode = fs.readFileSync(apiOutput, 'utf8');
    expect(apiCode).toContain('ZETA_CONTROLLERS as pluginControllers1');
    expect(apiCode).toContain('ZETA_PROVIDERS as pluginProviders1');
    expect(apiCode).toContain('ZETA_SIGNAL_ADAPTERS as pluginSignalAdapters1');
    expect(apiCode).toContain('ZETA_EVIDENCE_ADAPTERS as pluginEvidenceAdapters1');
    expect(apiCode).toContain('ZETA_CONNECTORS as pluginConnectors1');
    expect(apiCode).toContain('ZETA_MCP_TOOLS as pluginMcpTools1');
    expect(apiCode).toContain('ZETA_CAPABILITY_PROVIDER as pluginCapabilityProvider1');
    expect(apiCode).toContain('collectPluginExports<VeritasPluginCapabilityProvider>("capabilityProviders"');
    expect(apiCode).toContain(
      'allowSingle: true, validateItem: validateCapabilityProviderIdentity, fallbackOnError: makeUnavailableCapabilityProvider',
    );
    expect(apiCode).toContain('from "@veritas/plugin-zeta/backend"');
  });

  it('rejects invalid symbols, duplicates, reserved keys, bad entries, traversal, and unknown keys without writing outputs', () => {
    const cases: Array<{
      name: string;
      setup: (packagesDir: string) => void;
      pattern: RegExp;
    }> = [
      {
        name: 'invalid export symbol',
        pattern: /Invalid export symbol/,
        setup: (packagesDir) =>
          writePluginFixture(packagesDir, 'bad-sym', '@veritas/plugin-bad-sym', {
            id: 'veritas.plugin.bad-sym',
            manifest: { entry: 'src/manifest.ts', symbol: 'bad; evil()' },
          }),
      },
      {
        name: 'duplicate plugin id',
        pattern: /Duplicate plugin id.*dup-a.*dup-b/s,
        setup: (packagesDir) => {
          writePluginFixture(packagesDir, 'dup-a', '@veritas/plugin-dup-a', {
            id: 'veritas.plugin.dup',
            manifest: { entry: 'src/manifest.ts', symbol: 'dupA' },
          });
          writePluginFixture(packagesDir, 'dup-b', '@veritas/plugin-dup-b', {
            id: 'veritas.plugin.dup',
            manifest: { entry: 'src/manifest.ts', symbol: 'dupB' },
          });
        },
      },
      {
        name: 'duplicate slot key',
        pattern: /Duplicate client\.resultsTabs key "shared-tab".*veritas\.plugin\.a.*veritas\.plugin\.b/,
        setup: (packagesDir) => {
          writePluginFixture(packagesDir, 'a', '@veritas/plugin-a', {
            id: 'veritas.plugin.a',
            manifest: { entry: 'src/manifest.ts', symbol: 'aManifest' },
            client: {
              resultsTabs: [{ id: 'shared-tab', entry: 'src/index.ts', symbol: 'ATab' }],
            },
          });
          writePluginFixture(packagesDir, 'b', '@veritas/plugin-b', {
            id: 'veritas.plugin.b',
            manifest: { entry: 'src/manifest.ts', symbol: 'bManifest' },
            client: {
              resultsTabs: [{ id: 'shared-tab', entry: 'src/index.ts', symbol: 'BTab' }],
            },
          });
        },
      },
      {
        name: 'reserved __proto__ slot key',
        pattern: /Reserved slot key "__proto__"/,
        setup: (packagesDir) =>
          writePluginFixture(packagesDir, 'proto', '@veritas/plugin-proto', {
            id: 'veritas.plugin.proto',
            manifest: { entry: 'src/manifest.ts', symbol: 'protoManifest' },
            client: {
              resultsTabs: [{ id: '__proto__', entry: 'src/index.ts', symbol: 'ProtoTab' }],
            },
          }),
      },
      {
        name: 'unsupported client subpath entry',
        pattern: /Unsupported client entry "src\/tabs\.ts"/,
        setup: (packagesDir) =>
          writePluginFixture(packagesDir, 'bad-client-entry', '@veritas/plugin-bad-client', {
            id: 'veritas.plugin.bad-client',
            manifest: { entry: 'src/manifest.ts', symbol: 'm' },
            client: {
              resultsTabs: [{ id: 'tab-1', entry: 'src/tabs.ts', symbol: 'Tab1' }],
            },
          }),
      },
      {
        name: 'backend entry used in client slot',
        pattern: /Unsupported client entry "\.\/src\/backend\/index\.ts"/,
        setup: (packagesDir) =>
          writePluginFixture(packagesDir, 'cross-entry', '@veritas/plugin-cross', {
            id: 'veritas.plugin.cross',
            manifest: { entry: 'src/manifest.ts', symbol: 'm' },
            client: {
              resultsTabs: [{ id: 'tab-1', entry: './src/backend/index.ts', symbol: 'Tab1' }],
            },
          }),
      },
      {
        name: 'missing backend entry',
        pattern: /Missing or invalid entry path.*backend\.entry/,
        setup: (packagesDir) =>
          writePluginFixture(packagesDir, 'no-backend-entry', '@veritas/plugin-no-backend', {
            id: 'veritas.plugin.no-backend',
            manifest: { entry: 'src/manifest.ts', symbol: 'm' },
            backend: {
              signalAdaptersSymbol: 'ADAPTERS',
            },
          }),
      },
      {
        name: 'manifest path traversal',
        pattern: /Invalid entry path "\.\.\/outside\.ts"/,
        setup: (packagesDir) =>
          writePluginFixture(packagesDir, 'traversal', '@veritas/plugin-traversal', {
            id: 'veritas.plugin.traversal',
            manifest: { entry: '../outside.ts', symbol: 'm' },
          }),
      },
      {
        name: 'unknown backend key typo',
        pattern: /Unknown key\(s\) in veritas\.plugin\.typo\.backend: signalAdapterSymbol/,
        setup: (packagesDir) =>
          writePluginFixture(packagesDir, 'typo', '@veritas/plugin-typo', {
            id: 'veritas.plugin.typo',
            manifest: { entry: 'src/manifest.ts', symbol: 'm' },
            backend: {
              entry: 'src/backend/index.ts',
              signalAdapterSymbol: 'ADAPTERS',
            },
          }),
      },
      {
        name: 'unknown top-level key',
        pattern: /Unknown key\(s\) in.*: extraField/,
        setup: (packagesDir) =>
          writePluginFixture(packagesDir, 'extra', '@veritas/plugin-extra', {
            id: 'veritas.plugin.extra',
            manifest: { entry: 'src/manifest.ts', symbol: 'm' },
            extraField: true,
          }),
      },
      {
        name: 'unknown nested route key',
        pattern: /Unknown key\(s\) in veritas\.plugin\.route-extra\.client\.routes\[0\]: extraField/,
        setup: (packagesDir) =>
          writePluginFixture(packagesDir, 'route-extra', '@veritas/plugin-route-extra', {
            id: 'veritas.plugin.route-extra',
            manifest: { entry: 'src/manifest.ts', symbol: 'm' },
            client: {
              routes: [
                {
                  path: '/extra',
                  entry: 'src/index.ts',
                  symbol: 'ExtraPage',
                  extraField: true,
                },
              ],
            },
          }),
      },
      {
        name: 'unknown nested slot key',
        pattern: /Unknown key\(s\) in veritas\.plugin\.layer-extra\.client\.globeLayers\[0\]: extraField/,
        setup: (packagesDir) =>
          writePluginFixture(packagesDir, 'layer-extra', '@veritas/plugin-layer-extra', {
            id: 'veritas.plugin.layer-extra',
            manifest: { entry: 'src/manifest.ts', symbol: 'm' },
            client: {
              globeLayers: [
                {
                  id: 'layer-1',
                  entry: 'src/index.ts',
                  symbol: 'ExtraLayer',
                  extraField: true,
                },
              ],
            },
          }),
      },
      {
        name: 'invalid package name injection',
        pattern: /invalid package name/,
        setup: (packagesDir) =>
          writePluginFixture(packagesDir, 'bad-pkg', "@veritas/pkg'; console.log(1)//", {
            id: 'veritas.plugin.bad-pkg',
            manifest: { entry: 'src/manifest.ts', symbol: 'm' },
          }),
      },
      {
        name: 'explicitly empty backend symbol',
        pattern: /Invalid export symbol ""/,
        setup: (packagesDir) =>
          writePluginFixture(packagesDir, 'empty-backend-sym', '@veritas/plugin-empty-sym', {
            id: 'veritas.plugin.empty-sym',
            manifest: { entry: 'src/manifest.ts', symbol: 'm' },
            backend: {
              entry: 'src/backend/index.ts',
              capabilityProviderSymbol: '',
            },
          }),
      },
    ];

    for (const tc of cases) {
      const { tmp, packagesDir } = makeTempPluginWorkspace();
      tc.setup(packagesDir);
      const sharedOutput = path.join(tmp, 's.ts');
      const clientOutput = path.join(tmp, 'c.ts');
      const apiOutput = path.join(tmp, 'a.ts');

      expect(() =>
        registry.generatePluginRegistries({
          pluginRoots: [packagesDir],
          sharedOutput,
          clientOutput,
          apiOutput,
        }),
      ).toThrow(tc.pattern);

      expect(fs.existsSync(sharedOutput)).toBe(false);
      expect(fs.existsSync(clientOutput)).toBe(false);
      expect(fs.existsSync(apiOutput)).toBe(false);
    }
  });

  it('keeps checked-in generated plugin registries in sync with tracked public baseline and merges private fixtures', () => {
    const repoRoot = path.resolve(__dirname, '../../../..');
    const sharedPath = path.join(
      repoRoot,
      'libs/shared/src/lib/plugins/generated-plugin-manifests.ts',
    );
    const clientPath = path.join(
      repoRoot,
      'apps/veritas-client/lib/generated-plugin-components.ts',
    );
    const apiPath = path.join(repoRoot, 'apps/api/src/app/generated-plugin-backend.ts');

    const renderTriple = (roots: string[]) => {
      const plugins = registry.readPluginConfigs(roots);
      return {
        shared: `${registry.buildSharedOutput(plugins, sharedPath).trim()}\n`,
        client: `${registry.buildClientOutput(plugins).trim()}\n`,
        api: `${registry.buildApiOutput(plugins).trim()}\n`,
      };
    };

    const actual = {
      shared: fs.readFileSync(sharedPath, 'utf8'),
      client: fs.readFileSync(clientPath, 'utf8'),
      api: fs.readFileSync(apiPath, 'utf8'),
    };
    const publicRoot = path.join(repoRoot, 'packages');
    const privateRoot = path.join(repoRoot, 'private-plugins', 'packages');
    const publicExpected = renderTriple([publicRoot]);

    if (fs.existsSync(privateRoot)) {
      const fullExpected = renderTriple([publicRoot, privateRoot]);
      const matchesPublic =
        actual.shared === publicExpected.shared &&
        actual.client === publicExpected.client &&
        actual.api === publicExpected.api;
      const matchesFull =
        actual.shared === fullExpected.shared &&
        actual.client === fullExpected.client &&
        actual.api === fullExpected.api;
      expect(matchesPublic || matchesFull).toBe(true);
    } else {
      expect(actual).toEqual(publicExpected);
    }

    // Separate fixture test confirming public + private plugin roots merge and sort deterministically.
    const { tmp, packagesDir } = makeTempPluginWorkspace();
    const privateFixturesDir = path.join(tmp, 'private-plugins', 'packages');
    fs.mkdirSync(privateFixturesDir, { recursive: true });
    writePluginFixture(packagesDir, 'pub-plugin', '@veritas/plugin-pub', {
      id: 'veritas.plugin.zeta',
      manifest: { entry: 'src/manifest.ts', symbol: 'zetaManifest' },
    });
    writePluginFixture(privateFixturesDir, 'priv-plugin', '@veritas/plugin-priv', {
      id: 'veritas.plugin.alpha',
      manifest: { entry: 'src/manifest.ts', symbol: 'alphaManifest' },
      backend: {
        entry: 'src/backend/index.ts',
        providersSymbol: 'ALPHA_PROVIDERS',
      },
    });
    const merged = registry.readPluginConfigs([packagesDir, privateFixturesDir]);
    expect(merged.map((p) => p.id)).toEqual(['veritas.plugin.alpha', 'veritas.plugin.zeta']);
  });

  it('keeps client Atlas route compiling with 0 routes or other routes and enforces required props when installed', () => {
    const repoRoot = path.resolve(__dirname, '../../../..');
    const configPath = path.join(repoRoot, 'apps/veritas-client/tsconfig.json');
    const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, path.dirname(configPath));
    const atlasPagePath = path.join(repoRoot, 'apps/veritas-client/app/atlas/page.tsx');
    const generatedClientPath = path.join(
      repoRoot,
      'apps/veritas-client/lib/generated-plugin-components.ts',
    );
    const origAtlasSource = fs.readFileSync(atlasPagePath, 'utf8');
    const strippedAtlasSource = origAtlasSource.replace(/\s*buildMentalModel,\n/g, '\n');

    const runTypeCheck = (overrides: Map<string, string>) => {
      const host = ts.createCompilerHost(parsed.options);
      const origGetSourceFile = host.getSourceFile.bind(host);
      host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
        const key = path.resolve(fileName);
        const override = overrides.get(key);
        if (override !== undefined) {
          return ts.createSourceFile(fileName, override, languageVersion, true);
        }
        return origGetSourceFile(fileName, languageVersion, onError, shouldCreate);
      };
      const program = ts.createProgram([atlasPagePath], { ...parsed.options, noEmit: true }, host);
      return ts
        .getPreEmitDiagnostics(program)
        .filter((d) => d.file && path.resolve(d.file.fileName) === atlasPagePath);
    };

    // 1. Zero route plugins installed (ATLAS removed).
    const emptyClientCode = registry.buildClientOutput([]);
    expect(runTypeCheck(new Map([[generatedClientPath, emptyClientCode]]))).toEqual([]);

    // 2. Non-ATLAS route plugin installed (ATLAS removed).
    const { packagesDir } = makeTempPluginWorkspace();
    writePluginFixture(packagesDir, 'beta-plugin', '@veritas/plugin-beta', {
      id: 'veritas.plugin.beta',
      manifest: { entry: 'src/manifest.ts', symbol: 'betaManifest' },
      client: {
        routes: [{ path: '/beta', entry: 'src/index.ts', symbol: 'BetaPage' }],
      },
    });
    const betaPlugins = registry.readPluginConfigs([packagesDir]);
    const betaClientCode = registry
      .buildClientOutput(betaPlugins)
      .replace(
        'import { BetaPage as pluginRoute0_0 } from "@veritas/plugin-beta";',
        'const pluginRoute0_0 = (_props: { api: { onlyBeta(): void } }) => null;',
      );
    expect(runTypeCheck(new Map([[generatedClientPath, betaClientCode]]))).toEqual([]);

    // 3. ATLAS installed with a required api prop removed -> compile error.
    expect(strippedAtlasSource).not.toBe(origAtlasSource);
    const diags = runTypeCheck(new Map([[atlasPagePath, strippedAtlasSource]]));
    expect(diags.length).toBeGreaterThan(0);
    expect(
      diags.some((d) =>
        ts.flattenDiagnosticMessageText(d.messageText, ' ').includes('buildMentalModel'),
      ),
    ).toBe(true);
  });

  it('namespaces event IDs injectively, disambiguates duplicate registrations, and stamps authoritative pluginId/sourceEventId', async () => {
    jest.useFakeTimers();
    const emitted: GlobalEvent[] = [];
    const upsertEvent = jest.fn().mockResolvedValue(undefined);
    const nowIso = new Date().toISOString();

    const makeAdapter = (
      pluginId: string,
      regName: string,
      adapterName: string,
      ids: string[],
      title: string,
      custom: boolean,
    ): PluginSignalAdapterRegistration => ({
      pluginId,
      name: regName,
      kind: 'network',
      intervalMinutes: 5,
      initialDelayMs: 100,
      adapter: {
        domain: 'economic',
        name: adapterName,
        scope: 'global',
        maxAgeMs: 60_000,
        fetchSignals: jest.fn().mockResolvedValue(
          ids.map((id, i) => ({
            id,
            domain: 'economic',
            source: adapterName,
            title: `${title} #${i}`,
            description: `${title} desc ${i}`,
            timestamp: nowIso,
            magnitude: 0.7,
            metadata: {
              coordinates: { latitude: 10 + i * 5, longitude: 20 + i * 5 },
              place: `${regName} Place ${i}`,
              pluginId: 'spoofed.plugin',
              sourceEventId: 'spoofed',
            },
          })),
        ),
      },
      ...(custom
        ? {
            normalize: (s) => ({
              id: s.id,
              source: s.source,
              category: 'economic',
              severity: 'high',
              title: s.title,
              description: s.description,
              timestamp: s.timestamp,
              location: { lat: 15, lng: 25, label: 'Custom Place' },
              magnitude: s.magnitude,
              metadata: { ...s.metadata },
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            }),
          }
        : {}),
    });

    const svc = makeService(
      [
        makeAdapter(
          'veritas.plugin.alpha',
          'Shared Feed',
          'Shared',
          ['1', 'veritas.plugin.alpha:Shared%20Feed:1'],
          'Alpha Distinct Event',
          false,
        ),
        makeAdapter(
          'veritas.plugin.beta',
          'North',
          'Shared',
          ['1'],
          'Beta North Signal',
          true,
        ),
        makeAdapter(
          'veritas.plugin.beta',
          'South',
          'Shared',
          ['1'],
          'Beta South Signal',
          false,
        ),
        makeAdapter(
          'veritas.plugin.dup',
          'DupFeed',
          'Shared',
          ['1'],
          'Dup First Signal',
          false,
        ),
        makeAdapter(
          'veritas.plugin.dup',
          'DupFeed',
          'Shared',
          ['1'],
          'Dup Second Signal',
          false,
        ),
      ],
      { upsertEvent },
    );
    const sub = svc.events$.subscribe((e) => emitted.push(e));
    svc.onModuleInit();

    await jest.advanceTimersByTimeAsync(150);
    expect(emitted).toHaveLength(6);
    expect(upsertEvent).toHaveBeenCalledTimes(6);

    const byId = new Map(emitted.map((e) => [e.id, e]));
    expect(byId.get('veritas.plugin.alpha:Shared%20Feed:1')?.metadata).toMatchObject({
      pluginId: 'veritas.plugin.alpha',
      sourceEventId: '1',
      pluginSourceEventId: 'spoofed',
    });
    expect(
      byId.get('veritas.plugin.alpha:Shared%20Feed:veritas.plugin.alpha:Shared%20Feed:1')
        ?.metadata,
    ).toMatchObject({
      pluginId: 'veritas.plugin.alpha',
      sourceEventId: 'veritas.plugin.alpha:Shared%20Feed:1',
      pluginSourceEventId: 'spoofed',
    });
    expect(byId.get('veritas.plugin.beta:North:1')?.metadata).toMatchObject({
      pluginId: 'veritas.plugin.beta',
      sourceEventId: '1',
      pluginSourceEventId: 'spoofed',
    });
    expect(byId.get('veritas.plugin.beta:South:1')?.metadata).toMatchObject({
      pluginId: 'veritas.plugin.beta',
      sourceEventId: '1',
      pluginSourceEventId: 'spoofed',
    });
    expect(byId.has('veritas.plugin.dup:DupFeed:1')).toBe(true);
    expect(byId.has('veritas.plugin.dup:DupFeed#2:1')).toBe(true);

    svc.onModuleDestroy();
    sub.unsubscribe();
  });

  it('times out a hung fetchSignals call, discards the late result, and recovers on the next scheduled poll', async () => {
    jest.useFakeTimers();
    const emitted: GlobalEvent[] = [];
    const upsertEvent = jest.fn().mockResolvedValue(undefined);
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    let resolveFirstFetch!: (val: unknown[]) => void;
    let callCount = 0;
    const fetchSignals = jest.fn(() => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<unknown[]>((resolve) => {
          resolveFirstFetch = resolve;
        });
      }
      return Promise.resolve([
        {
          id: 'recovered-1',
          domain: 'political',
          source: 'RecoverableFetch',
          title: 'Recovered Event',
          description: 'Fetched after timeout recovery',
          timestamp: new Date().toISOString(),
          magnitude: 0.6,
          metadata: { coordinates: { latitude: 20, longitude: 30 }, place: 'Recovered Port' },
        },
      ]);
    });

    expect(resolvePluginFetchTimeoutMs(undefined)).toBe(30_000);
    expect(resolvePluginFetchTimeoutMs(0)).toBe(30_000);
    expect(resolvePluginFetchTimeoutMs(50)).toBe(50);

    const svc = makeService(
      [
        {
          pluginId: 'veritas.plugin.hang',
          name: 'HangFeed',
          kind: 'network',
          intervalMinutes: 1,
          initialDelayMs: 100,
          fetchTimeoutMs: 50,
          adapter: {
            domain: 'political',
            name: 'HangAdapter',
            scope: 'global',
            maxAgeMs: 60_000,
            fetchSignals:
              fetchSignals as unknown as PluginSignalAdapterRegistration['adapter']['fetchSignals'],
          },
        },
      ],
      { upsertEvent },
    );

    const sub = svc.events$.subscribe((e) => emitted.push(e));
    svc.onModuleInit();

    await jest.advanceTimersByTimeAsync(160);
    expect(fetchSignals).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('timed out after 50ms'));

    // Late resolution of timed-out fetch must be ignored.
    resolveFirstFetch([
      {
        id: 'late-1',
        domain: 'political',
        source: 'RecoverableFetch',
        title: 'Late Timed Out Event',
        description: 'Should be discarded',
        timestamp: new Date().toISOString(),
        magnitude: 0.5,
        metadata: { coordinates: { latitude: 10, longitude: 10 } },
      },
    ]);
    await Promise.resolve();
    await Promise.resolve();
    expect(emitted).toHaveLength(0);
    expect(upsertEvent).not.toHaveBeenCalled();

    // Next scheduled tick recovers automatically.
    await jest.advanceTimersByTimeAsync(60_000);
    expect(fetchSignals).toHaveBeenCalledTimes(2);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.metadata['sourceEventId']).toBe('recovered-1');
    expect(upsertEvent).toHaveBeenCalledTimes(1);

    warnSpy.mockRestore();
    svc.onModuleDestroy();
    sub.unsubscribe();
  });

  it('validates every CORE_EVENT_CATEGORIES value (including maritime) against the real Mongoose GlobalEvent schema', async () => {
    jest.useFakeTimers();
    const emitted: GlobalEvent[] = [];
    const nowIso = new Date().toISOString();

    const TestModel =
      mongoose.models['GlobalEventSchemaValidationTest'] ??
      mongoose.model('GlobalEventSchemaValidationTest', GlobalEventModel);

    const svc = makeService([
      {
        pluginId: 'veritas.plugin.categories',
        name: 'AllCategories',
        kind: 'geoint',
        intervalMinutes: 1,
        initialDelayMs: 50,
        adapter: {
          domain: 'political',
          name: 'Categories',
          scope: 'global',
          maxAgeMs: 60_000,
          fetchSignals: jest.fn().mockResolvedValue(
            CORE_EVENT_CATEGORIES.map((category, idx) => ({
              id: `cat-${category}`,
              domain: 'political',
              source: 'Categories',
              title: `Event for ${category}`,
              description: `Schema validation check for ${category}`,
              timestamp: nowIso,
              magnitude: 0.5,
              metadata: {
                category,
                coordinates: { latitude: idx * 5, longitude: idx * 10 },
                place: `Place ${category}`,
              },
            })),
          ),
        },
      },
    ]);

    const sub = svc.events$.subscribe((e) => emitted.push(e));
    svc.onModuleInit();
    await jest.advanceTimersByTimeAsync(100);

    expect(emitted).toHaveLength(CORE_EVENT_CATEGORIES.length);
    for (const ev of emitted) {
      const doc = new TestModel({
        eventId: ev.id,
        source: ev.source,
        category: ev.category,
        severity: ev.severity,
        title: ev.title,
        description: ev.description,
        timestamp: new Date(ev.timestamp),
        location: ev.location,
        magnitude: ev.magnitude,
        metadata: ev.metadata,
        expiresAt: new Date(ev.expiresAt),
      });
      expect(doc.validateSync()).toBeUndefined();
    }

    svc.onModuleDestroy();
    sub.unsubscribe();
  });

  it('drops plugin events with unserializable metadata (BigInt / circular) without affecting healthy siblings', async () => {
    jest.useFakeTimers();
    const emitted: GlobalEvent[] = [];
    const nowIso = new Date().toISOString();
    const circular: Record<string, unknown> = {
      coordinates: { latitude: 10, longitude: 20 },
    };
    circular['self'] = circular;

    const svc = makeService([
      {
        pluginId: 'veritas.plugin.serialization',
        name: 'SerFeed',
        kind: 'network',
        intervalMinutes: 1,
        initialDelayMs: 50,
        adapter: {
          domain: 'political',
          name: 'SerAdapter',
          scope: 'global',
          maxAgeMs: 60_000,
          fetchSignals: jest.fn().mockResolvedValue([
            {
              id: 'bigint-ev',
              domain: 'political',
              source: 'SerAdapter',
              title: 'BigInt Event',
              description: 'Has BigInt',
              timestamp: nowIso,
              magnitude: 0.4,
              metadata: { coordinates: { latitude: 10, longitude: 20 }, count: BigInt(3) },
            },
            {
              id: 'circ-ev',
              domain: 'political',
              source: 'SerAdapter',
              title: 'Circular Event',
              description: 'Has cycle',
              timestamp: nowIso,
              magnitude: 0.4,
              metadata: circular,
            },
            {
              id: 'healthy-ev',
              domain: 'political',
              source: 'SerAdapter',
              title: 'Healthy Event',
              description: 'JSON safe',
              timestamp: nowIso,
              magnitude: 0.4,
              metadata: { coordinates: { latitude: 12, longitude: 22 }, ok: true },
            },
          ]),
        },
      },
    ]);

    const sub = svc.events$.subscribe((e) => emitted.push(e));
    svc.onModuleInit();
    await jest.advanceTimersByTimeAsync(100);

    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.metadata['sourceEventId']).toBe('healthy-ev');
    expect(() => JSON.stringify(emitted[0])).not.toThrow();

    svc.onModuleDestroy();
    sub.unsubscribe();
  });

  it('recovers adapters that start unavailable or throwing, handles temporary disablement, and validates cadence', async () => {
    jest.useFakeTimers();
    let mode: 'false' | 'throw' | 'true' = 'false';
    const recoverableFetch = jest.fn().mockResolvedValue([]);

    const svc = makeService([
      {
        pluginId: 'veritas.plugin.recover',
        name: 'Recoverable',
        kind: 'geoint',
        intervalMinutes: 1,
        initialDelayMs: 1_000,
        available: () => {
          if (mode === 'throw') throw new Error('probe failed');
          return mode === 'true';
        },
        adapter: {
          domain: 'political',
          name: 'Recover',
          scope: 'global',
          maxAgeMs: 60_000,
          fetchSignals: recoverableFetch,
        },
      },
      {
        pluginId: 'veritas.plugin.clamped-low',
        name: 'Low',
        kind: 'network',
        intervalMinutes: 0.01,
        initialDelayMs: 60_000,
        adapter: {
          domain: 'political',
          name: 'Low',
          scope: 'global',
          maxAgeMs: 60_000,
          fetchSignals: jest.fn().mockResolvedValue([]),
        },
      },
      {
        pluginId: 'veritas.plugin.clamped-nan',
        name: 'NaN',
        kind: 'network',
        intervalMinutes: Number.NaN,
        initialDelayMs: 60_000,
        adapter: {
          domain: 'political',
          name: 'NaN',
          scope: 'global',
          maxAgeMs: 60_000,
          fetchSignals: jest.fn().mockResolvedValue([]),
        },
      },
      {
        pluginId: 'veritas.plugin.overflow',
        name: 'Overflow',
        kind: 'orbital',
        intervalMinutes: 43_200,
        initialDelayMs: 43_200 * 60_000,
        adapter: {
          domain: 'political',
          name: 'Overflow',
          scope: 'global',
          maxAgeMs: 60_000,
          fetchSignals: jest.fn().mockResolvedValue([]),
        },
      },
    ]);

    expect(resolvePluginIntervalMs(0.01)).toBe(60_000);
    expect(resolvePluginIntervalMs(Number.NaN)).toBe(30 * 60_000);
    expect(resolvePluginIntervalMs(43_200)).toBe(35_791 * 60_000);
    expect(resolvePluginInitialDelayMs(43_200 * 60_000, 1_000)).toBe(2_147_483_647);

    const sources = svc.getRegisteredSignalSources();
    expect(sources.find((s) => s.pluginId === 'veritas.plugin.clamped-low')?.intervalMinutes).toBe(
      1,
    );
    expect(sources.find((s) => s.pluginId === 'veritas.plugin.clamped-nan')?.intervalMinutes).toBe(
      30,
    );
    expect(sources.find((s) => s.pluginId === 'veritas.plugin.overflow')?.intervalMinutes).toBe(
      35_791,
    );

    svc.onModuleInit();

    // Initially false -> 0 fetches at 1s.
    await jest.advanceTimersByTimeAsync(1_100);
    expect(recoverableFetch).toHaveBeenCalledTimes(0);

    // Becomes available before next tick -> recovers automatically.
    mode = 'true';
    await jest.advanceTimersByTimeAsync(60_000);
    expect(recoverableFetch).toHaveBeenCalledTimes(1);

    // Throws transiently -> skipped without crashing.
    mode = 'throw';
    await jest.advanceTimersByTimeAsync(60_000);
    expect(recoverableFetch).toHaveBeenCalledTimes(1);

    // Recovers after exception.
    mode = 'true';
    await jest.advanceTimersByTimeAsync(60_000);
    expect(recoverableFetch).toHaveBeenCalledTimes(2);

    // Temporarily disabled -> skipped.
    mode = 'false';
    await jest.advanceTimersByTimeAsync(60_000);
    expect(recoverableFetch).toHaveBeenCalledTimes(2);

    // Overflow adapter did not turn into a 1 ms storm.
    const overflowAdapter = (
      svc as unknown as { pluginSignalAdapters: PluginSignalAdapterRegistration[] }
    ).pluginSignalAdapters[3]?.adapter.fetchSignals as jest.Mock;
    expect(overflowAdapter).not.toHaveBeenCalled();

    svc.onModuleDestroy();
  });

  it('prevents double-firing, respects initialDelayMs > interval, avoids overlapping polls, and suppresses post-destroy writes', async () => {
    jest.useFakeTimers();
    const defaultDelayFetch = jest.fn().mockResolvedValue([]);
    const delayedFetch = jest.fn().mockResolvedValue([]);
    const upsertEvent = jest.fn().mockResolvedValue(undefined);
    const emitted: GlobalEvent[] = [];

    let resolveSlowFetch!: (val: unknown[]) => void;
    const slowFetch = jest.fn(
      () =>
        new Promise<unknown[]>((resolve) => {
          resolveSlowFetch = resolve;
        }),
    );

    const svc = makeService(
      [
        {
          pluginId: 'veritas.plugin.default-delay',
          name: 'DefaultDelay',
          kind: 'network',
          intervalMinutes: 1,
          adapter: {
            domain: 'political',
            name: 'DefaultDelay',
            scope: 'global',
            maxAgeMs: 60_000,
            fetchSignals: defaultDelayFetch,
          },
        },
        {
          pluginId: 'veritas.plugin.late-start',
          name: 'LateStart',
          kind: 'network',
          intervalMinutes: 1,
          initialDelayMs: 180_000,
          adapter: {
            domain: 'political',
            name: 'LateStart',
            scope: 'global',
            maxAgeMs: 60_000,
            fetchSignals: delayedFetch,
          },
        },
        {
          pluginId: 'veritas.plugin.slow',
          name: 'Slow',
          kind: 'geoint',
          intervalMinutes: 1,
          initialDelayMs: 100,
          fetchTimeoutMs: 300_000,
          adapter: {
            domain: 'political',
            name: 'Slow',
            scope: 'global',
            maxAgeMs: 60_000,
            fetchSignals: slowFetch as unknown as PluginSignalAdapterRegistration['adapter']['fetchSignals'],
          },
        },
      ],
      { upsertEvent },
    );

    const sub = svc.events$.subscribe((e) => emitted.push(e));
    svc.onModuleInit();

    // Slow fetch starts at 100 ms and stays in flight across 3 minutes (no overlap).
    await jest.advanceTimersByTimeAsync(200);
    expect(slowFetch).toHaveBeenCalledTimes(1);

    // At 60 s: defaultDelayFetch runs ONCE (no double-fire); lateStart still waiting.
    await jest.advanceTimersByTimeAsync(60_000);
    expect(defaultDelayFetch).toHaveBeenCalledTimes(1);
    expect(delayedFetch).toHaveBeenCalledTimes(0);
    expect(slowFetch).toHaveBeenCalledTimes(1);

    // At 120 s: defaultDelayFetch runs a second time; lateStart still waiting; slow still 1.
    await jest.advanceTimersByTimeAsync(60_000);
    expect(defaultDelayFetch).toHaveBeenCalledTimes(2);
    expect(delayedFetch).toHaveBeenCalledTimes(0);
    expect(slowFetch).toHaveBeenCalledTimes(1);

    // At 180 s: lateStart runs for the first time; defaultDelayFetch has run 3 times.
    await jest.advanceTimersByTimeAsync(60_000);
    expect(defaultDelayFetch).toHaveBeenCalledTimes(3);
    expect(delayedFetch).toHaveBeenCalledTimes(1);
    expect(slowFetch).toHaveBeenCalledTimes(1);

    // Destroy while slow fetch is in flight, then resolve it -> 0 emits, 0 upserts.
    svc.onModuleDestroy();
    sub.unsubscribe();

    resolveSlowFetch([
      {
        id: 'late-event',
        domain: 'political',
        source: 'Slow',
        title: 'Post-destroy event',
        description: 'Should be suppressed',
        timestamp: new Date().toISOString(),
        magnitude: 0.5,
        metadata: { coordinates: { latitude: 10, longitude: 20 } },
      },
    ]);
    await Promise.resolve();
    await Promise.resolve();

    expect(emitted).toHaveLength(0);
    expect(upsertEvent).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(180_000);
    expect(defaultDelayFetch).toHaveBeenCalledTimes(3);
    expect(delayedFetch).toHaveBeenCalledTimes(1);
  });

  it('isolates malformed signals per item, maps signal.domain, validates coordinates, and defaults non-finite magnitude', async () => {
    jest.useFakeTimers();
    const emitted: GlobalEvent[] = [];
    const nowIso = new Date().toISOString();

    const defaultSvc = makeService([
      {
        pluginId: 'veritas.plugin.batch',
        name: 'BatchFeed',
        kind: 'network',
        intervalMinutes: 1,
        initialDelayMs: 50,
        adapter: {
          domain: 'economic',
          name: 'Batch',
          scope: 'global',
          maxAgeMs: 60_000,
          fetchSignals: jest.fn().mockResolvedValue([
            null,
            {
              id: 'good-econ',
              domain: 'economic',
              source: 'Batch',
              title: 'Central Bank Hike',
              description: 'Rates increased',
              timestamp: nowIso,
              magnitude: 0.6,
              metadata: { coordinates: { latitude: 50, longitude: 8 }, place: 'Frankfurt' },
            },
            {
              id: 'oob-coords',
              domain: 'economic',
              source: 'Batch',
              title: 'Bad Latitude',
              description: 'Out of range',
              timestamp: nowIso,
              magnitude: 0.5,
              metadata: { coordinates: { latitude: 91, longitude: 250 } },
            },
            {
              id: 'nan-mag',
              domain: 'media',
              source: 'Batch',
              title: 'Media Signal With NaN Magnitude',
              description: 'NaN magnitude should default to 0',
              timestamp: nowIso,
              magnitude: Number.NaN,
              metadata: { coordinates: { latitude: 40, longitude: -74 }, place: 'New York' },
            },
            {
              id: 'bad-title',
              domain: 'political',
              source: 'Batch',
              title: 42,
              description: 'Non-string title',
              timestamp: nowIso,
              magnitude: 0.4,
              metadata: { coordinates: { latitude: 10, longitude: 10 } },
            },
            {
              id: 'good-tail',
              domain: 'social',
              source: 'Batch',
              title: 'Tail Event Delivered',
              description: 'After malformed items',
              timestamp: nowIso,
              magnitude: 0.3,
              metadata: { coordinates: { latitude: 35, longitude: 139 }, place: 'Tokyo' },
            },
          ]),
        },
      },
      {
        pluginId: 'veritas.plugin.custom-batch',
        name: 'CustomBatch',
        kind: 'geoint',
        intervalMinutes: 1,
        initialDelayMs: 50,
        adapter: {
          domain: 'political',
          name: 'CustomBatch',
          scope: 'global',
          maxAgeMs: 60_000,
          fetchSignals: jest.fn().mockResolvedValue([
            { id: 'c-ok-1', title: 'Valid One' },
            { id: 'c-throw', title: 'Throws' },
            { id: 'c-undef', title: 'Returns undefined' },
            { id: 'c-ok-2', title: 'Valid Two' },
          ]),
        },
        normalize: (s) => {
          if (s.id === 'c-throw') throw new Error('normalize boom');
          if (s.id === 'c-undef') return undefined as unknown as GlobalEvent | null;
          return {
            id: s.id,
            source: 'CustomBatch',
            category: 'political',
            severity: 'low',
            title: s.title,
            description: s.title,
            timestamp: nowIso,
            location: {
              lat: s.id === 'c-ok-1' ? 12 : -22,
              lng: s.id === 'c-ok-1' ? 34 : -43,
              label: s.title,
            },
            magnitude: 0.2,
            metadata: {},
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          };
        },
      },
    ]);

    const sub = defaultSvc.events$.subscribe((e) => emitted.push(e));
    defaultSvc.onModuleInit();

    await jest.advanceTimersByTimeAsync(100);

    const econ = emitted.find((e) => e.metadata['sourceEventId'] === 'good-econ');
    const nanMag = emitted.find((e) => e.metadata['sourceEventId'] === 'nan-mag');
    const tail = emitted.find((e) => e.metadata['sourceEventId'] === 'good-tail');
    const c1 = emitted.find((e) => e.metadata['sourceEventId'] === 'c-ok-1');
    const c2 = emitted.find((e) => e.metadata['sourceEventId'] === 'c-ok-2');

    expect(econ?.category).toBe('economic');
    expect(nanMag?.category).toBe('media');
    expect(nanMag?.magnitude).toBe(0);
    expect(tail?.category).toBe('political');
    expect(c1?.id).toBe('veritas.plugin.custom-batch:CustomBatch:c-ok-1');
    expect(c2?.id).toBe('veritas.plugin.custom-batch:CustomBatch:c-ok-2');
    expect(emitted.some((e) => e.metadata['sourceEventId'] === 'oob-coords')).toBe(false);
    expect(emitted.some((e) => e.metadata['sourceEventId'] === 'bad-title')).toBe(false);
    expect(emitted).toHaveLength(5);

    defaultSvc.onModuleDestroy();
    sub.unsubscribe();
  });

  it('bounds capability checks in parallel, preserves __proto__, handles repeated collisions, and guards null providers', async () => {
    const { ingestion, webSearch } = makeMockServices();

    const legacyCtrl = new CapabilitiesController(ingestion, webSearch);
    const legacyCaps = await legacyCtrl.getCapabilities();
    expect(legacyCaps.plugins).toEqual({});
    expect(legacyCaps.signals.length).toBeGreaterThan(0);

    const providers: Array<VeritasPluginCapabilityProvider | null> = [
      null,
      {
        pluginId: 'veritas.plugin.one',
        getCapabilities: () => [
          {
            pluginId: 'spoofed.id',
            key: '__proto__',
            available: true,
            status: 'live',
          },
          {
            pluginId: 'veritas.plugin.one',
            key: 'dup',
            available: true,
            status: 'live',
          },
          {
            pluginId: 'veritas.plugin.one',
            key: 'dup',
            available: true,
            status: 'degraded',
            detail: 'second',
          },
          {
            pluginId: 'veritas.plugin.one',
            key: 'dup',
            available: false,
            status: 'unavailable',
            detail: 'third',
          },
        ],
      },
      {
        pluginId: 'veritas.plugin.two',
        getCapabilities: async () => [
          {
            pluginId: 'veritas.plugin.two',
            key: 'veritas.plugin.two:x',
            available: true,
            status: 'live',
            detail: 'existing-prefixed',
          },
          {
            pluginId: 'veritas.plugin.two',
            key: 'x',
            available: true,
            status: 'live',
            detail: 'first-x',
          },
          {
            pluginId: 'veritas.plugin.two',
            key: 'x',
            available: true,
            status: 'degraded',
            detail: 'second-x',
          },
        ],
      },
      {
        pluginId: 'veritas.plugin.broken',
        getCapabilities: async () => {
          throw new Error('boom 1');
        },
      },
      {
        pluginId: 'veritas.plugin.broken',
        getCapabilities: async () => {
          throw new Error('boom 2');
        },
      },
      {
        pluginId: 'veritas.plugin.broken',
        getCapabilities: async () => {
          throw new Error('boom 3');
        },
      },
      {
        pluginId: 'veritas.plugin.hung',
        getCapabilities: () => new Promise<VeritasPluginCapabilityEntry>(() => undefined),
      },
    ];

    const fakeEvents = {
      getRegisteredSignalSources: () => [
        { name: 'USGS Earthquakes', kind: 'geophysical', intervalMinutes: 5 },
        {
          name: 'Plugin Feed',
          kind: 'network',
          intervalMinutes: 15,
          pluginId: 'veritas.plugin.one',
          available: true,
        },
      ],
    } as unknown as GlobalEventAggregationService;

    const ctrl = new CapabilitiesController(
      ingestion,
      webSearch,
      providers as VeritasPluginCapabilityProvider[],
      fakeEvents,
      50,
    );

    const start = Date.now();
    const caps = await ctrl.getCapabilities();
    const elapsedMs = Date.now() - start;
    expect(elapsedMs).toBeLessThan(400);

    // Null provider isolated.
    expect(caps.plugins['unknown-plugin-0']).toMatchObject({
      pluginId: 'unknown-plugin-0',
      available: false,
      status: 'unavailable',
      detail: 'Capability check failed',
    });

    // __proto__ is an own property, survives JSON round-trip, and uses authoritative pluginId.
    expect(Object.prototype.hasOwnProperty.call(caps.plugins, '__proto__')).toBe(true);
    expect(({} as Record<string, unknown>)['pluginId']).toBeUndefined();
    const roundTripped = JSON.parse(JSON.stringify(caps.plugins)) as Record<
      string,
      VeritasPluginCapabilityEntry
    >;
    expect(Object.prototype.hasOwnProperty.call(roundTripped, '__proto__')).toBe(true);
    expect(roundTripped['__proto__']?.pluginId).toBe('veritas.plugin.one');

    // Triple duplicate keys all preserved.
    expect(caps.plugins['dup']?.status).toBe('live');
    expect(caps.plugins['veritas.plugin.one:dup']?.detail).toBe('second');
    expect(caps.plugins['veritas.plugin.one:dup#2']?.detail).toBe('third');

    // Pre-existing plugin:key entry is never overwritten.
    expect(caps.plugins['veritas.plugin.two:x']?.detail).toBe('existing-prefixed');
    expect(caps.plugins['x']?.detail).toBe('first-x');
    expect(caps.plugins['veritas.plugin.two:x#2']?.detail).toBe('second-x');

    // Three throwing providers from same plugin preserve all three entries.
    expect(caps.plugins['veritas.plugin.broken']?.detail).toBe('Capability check failed');
    expect(caps.plugins['veritas.plugin.broken:error']?.detail).toBe('Capability check failed');
    expect(caps.plugins['veritas.plugin.broken:error#2']?.detail).toBe('Capability check failed');

    // Hung provider times out to unavailable entry.
    expect(caps.plugins['veritas.plugin.hung']).toMatchObject({
      pluginId: 'veritas.plugin.hung',
      available: false,
      status: 'unavailable',
      detail: 'Capability check timed out',
    });

    expect(caps.signals.some((s) => s.name === 'Plugin Feed')).toBe(true);
  });

  it('isolates unserializable metadata, invalid returns, and logs warnings in CapabilitiesController', async () => {
    const { ingestion, webSearch } = makeMockServices();
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const circularMeta: Record<string, unknown> = {};
    circularMeta['self'] = circularMeta;

    const providers: VeritasPluginCapabilityProvider[] = [
      {
        pluginId: 'veritas.plugin.bigint',
        getCapabilities: () => ({
          pluginId: 'veritas.plugin.bigint',
          key: 'big',
          available: true,
          status: 'live',
          metadata: { value: BigInt(3) },
        }),
      },
      {
        pluginId: 'veritas.plugin.circular',
        getCapabilities: () => ({
          pluginId: 'veritas.plugin.circular',
          key: 'circ',
          available: true,
          status: 'live',
          metadata: circularMeta,
        }),
      },
      {
        pluginId: 'veritas.plugin.undefined-return',
        getCapabilities: () => undefined as unknown as VeritasPluginCapabilityEntry,
      },
      {
        pluginId: 'veritas.plugin.invalid-array',
        getCapabilities: () => [
          { bad: true } as unknown as VeritasPluginCapabilityEntry,
        ],
      },
      {
        pluginId: 'veritas.plugin.empty-ok',
        getCapabilities: () => [],
      },
      {
        pluginId: 'veritas.plugin.healthy',
        getCapabilities: () => ({
          pluginId: 'veritas.plugin.healthy',
          key: 'healthy-cap',
          available: true,
          status: 'live',
        }),
      },
    ];

    const ctrl = new CapabilitiesController(ingestion, webSearch, providers);
    const caps = await ctrl.getCapabilities();

    expect(() => JSON.stringify(caps)).not.toThrow();
    expect(caps.plugins['healthy-cap']).toMatchObject({
      pluginId: 'veritas.plugin.healthy',
      available: true,
      status: 'live',
    });
    expect(caps.plugins['veritas.plugin.bigint']).toMatchObject({
      pluginId: 'veritas.plugin.bigint',
      available: false,
      status: 'unavailable',
      detail: 'Capability payload not JSON-serializable',
    });
    expect(caps.plugins['veritas.plugin.circular']).toMatchObject({
      pluginId: 'veritas.plugin.circular',
      available: false,
      status: 'unavailable',
      detail: 'Capability payload not JSON-serializable',
    });
    expect(caps.plugins['veritas.plugin.undefined-return']).toMatchObject({
      pluginId: 'veritas.plugin.undefined-return',
      available: false,
      status: 'unavailable',
      detail: 'Capability check returned invalid entry',
    });
    expect(caps.plugins['veritas.plugin.invalid-array']).toMatchObject({
      pluginId: 'veritas.plugin.invalid-array',
      available: false,
      status: 'unavailable',
      detail: 'Capability check returned invalid entries',
    });
    expect(caps.plugins['veritas.plugin.empty-ok']).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledTimes(4);
    warnSpy.mockRestore();
  });

  it('preserves untrimmed raw IDs and non-string conflicting sourceEventId metadata', async () => {
    jest.useFakeTimers();
    const emitted: GlobalEvent[] = [];
    const upsertEvent = jest.fn().mockResolvedValue(undefined);
    const nowIso = new Date().toISOString();

    const svc = makeService(
      [
        {
          pluginId: 'veritas.plugin.raw-id',
          name: 'RawIdFeed',
          kind: 'network',
          intervalMinutes: 5,
          initialDelayMs: 50,
          adapter: {
            domain: 'political',
            name: 'RawIdAdapter',
            scope: 'global',
            maxAgeMs: 60_000,
            fetchSignals: jest.fn().mockResolvedValue([
              {
                id: '1',
                domain: 'political',
                source: 'RawIdAdapter',
                title: 'Exact One',
                description: 'No leading space',
                timestamp: nowIso,
                magnitude: 0.4,
                metadata: {
                  coordinates: { latitude: 10, longitude: 20 },
                  sourceEventId: 12345,
                },
              },
              {
                id: ' 1',
                domain: 'political',
                source: 'RawIdAdapter',
                title: 'Spaced One',
                description: 'With leading space',
                timestamp: nowIso,
                magnitude: 0.4,
                metadata: {
                  coordinates: { latitude: 30, longitude: 40 },
                },
              },
            ]),
          },
        },
      ],
      { upsertEvent },
    );

    const sub = svc.events$.subscribe((e) => emitted.push(e));
    svc.onModuleInit();
    await jest.advanceTimersByTimeAsync(100);

    expect(emitted).toHaveLength(2);
    expect(upsertEvent).toHaveBeenCalledTimes(2);
    const byId = new Map(emitted.map((e) => [e.id, e]));
    expect(byId.get('veritas.plugin.raw-id:RawIdFeed:1')?.metadata).toMatchObject({
      pluginId: 'veritas.plugin.raw-id',
      sourceEventId: '1',
      pluginSourceEventId: 12345,
    });
    expect(byId.get('veritas.plugin.raw-id:RawIdFeed: 1')?.metadata).toMatchObject({
      pluginId: 'veritas.plugin.raw-id',
      sourceEventId: ' 1',
    });

    svc.onModuleDestroy();
    sub.unsubscribe();
  });

  it('aborts fetchSignals AbortSignal on fetchTimeoutMs expiry and onModuleDestroy', async () => {
    jest.useFakeTimers();
    const observedSignals: AbortSignal[] = [];

    const svc = makeService([
      {
        pluginId: 'veritas.plugin.abort-timeout',
        name: 'AbortTimeout',
        kind: 'network',
        intervalMinutes: 1,
        initialDelayMs: 50,
        fetchTimeoutMs: 40,
        adapter: {
          domain: 'political',
          name: 'AbortTimeoutAdapter',
          scope: 'global',
          maxAgeMs: 60_000,
          fetchSignals: jest.fn(({ signal }: { signal?: AbortSignal }) => {
            if (signal) observedSignals.push(signal);
            return new Promise<never>(() => undefined);
          }),
        },
      },
      {
        pluginId: 'veritas.plugin.abort-destroy',
        name: 'AbortDestroy',
        kind: 'network',
        intervalMinutes: 1,
        initialDelayMs: 50,
        fetchTimeoutMs: 300_000,
        adapter: {
          domain: 'political',
          name: 'AbortDestroyAdapter',
          scope: 'global',
          maxAgeMs: 60_000,
          fetchSignals: jest.fn(({ signal }: { signal?: AbortSignal }) => {
            if (signal) observedSignals.push(signal);
            return new Promise<never>(() => undefined);
          }),
        },
      },
    ]);

    svc.onModuleInit();

    await jest.advanceTimersByTimeAsync(100);
    expect(observedSignals).toHaveLength(2);
    expect(observedSignals[0]).toBeInstanceOf(AbortSignal);
    expect(observedSignals[1]).toBeInstanceOf(AbortSignal);
    expect(observedSignals[0]?.aborted).toBe(true);
    expect(observedSignals[1]?.aborted).toBe(false);

    svc.onModuleDestroy();
    expect(observedSignals[1]?.aborted).toBe(true);
  });

  it('skips malformed plugin signal registrations at startup without blocking healthy adapters', async () => {
    jest.useFakeTimers();
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const healthyFetch = jest.fn().mockResolvedValue([]);

    const svc = makeService([
      null as unknown as PluginSignalAdapterRegistration,
      {
        pluginId: 'veritas.plugin.num-name',
        name: 7,
        kind: 'network',
        intervalMinutes: 1,
        adapter: {
          domain: 'political',
          name: 'NumName',
          scope: 'global',
          maxAgeMs: 60_000,
          fetchSignals: jest.fn().mockResolvedValue([]),
        },
      } as unknown as PluginSignalAdapterRegistration,
      {
        pluginId: 'veritas.plugin.bad-unicode',
        name: '\ud800',
        kind: 'network',
        intervalMinutes: 1,
        adapter: {
          domain: 'political',
          name: 'BadUnicode',
          scope: 'global',
          maxAgeMs: 60_000,
          fetchSignals: jest.fn().mockResolvedValue([]),
        },
      },
      {
        pluginId: 'veritas.plugin.no-fetch',
        name: 'NoFetch',
        kind: 'network',
        intervalMinutes: 1,
        adapter: {
          domain: 'political',
          name: 'NoFetch',
          scope: 'global',
          maxAgeMs: 60_000,
        },
      } as unknown as PluginSignalAdapterRegistration,
      {
        pluginId: 'veritas.plugin.healthy-reg',
        name: 'HealthyReg',
        kind: 'network',
        intervalMinutes: 1,
        initialDelayMs: 50,
        adapter: {
          domain: 'political',
          name: 'HealthyReg',
          scope: 'global',
          maxAgeMs: 60_000,
          fetchSignals: healthyFetch,
        },
      },
    ]);

    expect(() => svc.onModuleInit()).not.toThrow();
    const pluginSources = svc.getRegisteredSignalSources().filter((s) => s.pluginId);
    expect(pluginSources).toHaveLength(1);
    expect(pluginSources[0]?.pluginId).toBe('veritas.plugin.healthy-reg');
    expect(warnSpy).toHaveBeenCalledTimes(4);

    await jest.advanceTimersByTimeAsync(100);
    expect(healthyFetch).toHaveBeenCalledTimes(1);

    warnSpy.mockRestore();
    svc.onModuleDestroy();
  });

  it('isolates throwing getters, null-prototype rejections, invalid available/toJSON shapes, and mixed-array warnings in CapabilitiesController', async () => {
    const { ingestion, webSearch } = makeMockServices();
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const nullProtoErr = Object.create(null) as Record<string, unknown>;
    nullProtoErr['reason'] = 'null-proto';

    const throwingGetterEntry = {
      pluginId: 'veritas.plugin.getter',
      key: 'getter-cap',
      available: true,
      status: 'live' as const,
      get metadata() {
        throw new Error('getter boom');
      },
    };

    const providers: VeritasPluginCapabilityProvider[] = [
      {
        pluginId: 'veritas.plugin.getter',
        getCapabilities: () => throwingGetterEntry as unknown as VeritasPluginCapabilityEntry,
      },
      {
        pluginId: 'veritas.plugin.null-proto',
        getCapabilities: async () => {
          throw nullProtoErr;
        },
      },
      {
        pluginId: 'veritas.plugin.no-available',
        getCapabilities: () =>
          ({
            pluginId: 'veritas.plugin.no-available',
            key: 'missing-avail',
          }) as unknown as VeritasPluginCapabilityEntry,
      },
      {
        pluginId: 'veritas.plugin.tojson-null',
        getCapabilities: () =>
          ({
            pluginId: 'veritas.plugin.tojson-null',
            key: 'null-json',
            available: true,
            toJSON: () => null,
          }) as unknown as VeritasPluginCapabilityEntry,
      },
      {
        pluginId: 'veritas.plugin.tojson-spoof',
        getCapabilities: () =>
          ({
            pluginId: 'veritas.plugin.tojson-spoof',
            key: 'auth-key',
            available: true,
            toJSON: () => ({
              key: 'spoofed-key',
              pluginId: 'spoofed.plugin',
              available: true,
              status: 'degraded',
            }),
          }) as unknown as VeritasPluginCapabilityEntry,
      },
      {
        pluginId: 'veritas.plugin.mixed',
        getCapabilities: () => [
          {
            pluginId: 'veritas.plugin.mixed',
            key: 'mixed-ok',
            available: true,
            status: 'live',
          },
          { bad: 1 } as unknown as VeritasPluginCapabilityEntry,
        ],
      },
      {
        pluginId: 'veritas.plugin.healthy-sibling',
        getCapabilities: () => ({
          pluginId: 'veritas.plugin.healthy-sibling',
          key: 'healthy-sibling-cap',
          available: true,
          status: 'live',
        }),
      },
    ];

    const ctrl = new CapabilitiesController(ingestion, webSearch, providers);
    const caps = await ctrl.getCapabilities();

    expect(() => JSON.stringify(caps)).not.toThrow();
    expect(caps.plugins['healthy-sibling-cap']).toMatchObject({
      pluginId: 'veritas.plugin.healthy-sibling',
      available: true,
      status: 'live',
    });
    expect(caps.plugins['veritas.plugin.getter']).toMatchObject({
      pluginId: 'veritas.plugin.getter',
      available: false,
      status: 'unavailable',
      detail: 'Capability payload not JSON-serializable',
    });
    expect(caps.plugins['veritas.plugin.null-proto']).toMatchObject({
      pluginId: 'veritas.plugin.null-proto',
      available: false,
      status: 'unavailable',
      detail: 'Capability check failed',
    });
    expect(caps.plugins['missing-avail']).toBeUndefined();
    expect(caps.plugins['veritas.plugin.no-available']).toMatchObject({
      pluginId: 'veritas.plugin.no-available',
      available: false,
      status: 'unavailable',
      detail: 'Capability check returned invalid entry',
    });
    expect(caps.plugins['null-json']).toBeUndefined();
    expect(caps.plugins['veritas.plugin.tojson-null']).toMatchObject({
      pluginId: 'veritas.plugin.tojson-null',
      available: false,
      status: 'unavailable',
      detail: 'Capability check returned invalid entry',
    });
    expect(caps.plugins['spoofed-key']).toBeUndefined();
    expect(caps.plugins['auth-key']).toMatchObject({
      pluginId: 'veritas.plugin.tojson-spoof',
      key: 'auth-key',
      available: true,
      status: 'degraded',
    });
    expect(caps.plugins['mixed-ok']).toMatchObject({
      pluginId: 'veritas.plugin.mixed',
      available: true,
      status: 'live',
    });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('returned 1 invalid capability entry'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('null-proto'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('getter boom'));

    warnSpy.mockRestore();
  });

  it('skips registrations with throwing scheduling or availability getters without breaking startup, capabilities, or healthy peers', async () => {
    jest.useFakeTimers();
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const healthyFetch = jest.fn().mockResolvedValue([]);
    const makeBaseReg = (pluginId: string) => ({
      pluginId,
      name: pluginId,
      kind: 'network',
      intervalMinutes: 1,
      initialDelayMs: 50,
      adapter: {
        domain: 'political',
        name: pluginId,
        scope: 'global' as const,
        maxAgeMs: 60_000,
        fetchSignals: jest.fn().mockResolvedValue([]),
      },
    });

    const badInterval = makeBaseReg('veritas.plugin.bad-interval');
    Object.defineProperty(badInterval, 'intervalMinutes', {
      get() {
        throw new Error('interval getter boom');
      },
    });
    const badDelay = makeBaseReg('veritas.plugin.bad-delay');
    Object.defineProperty(badDelay, 'initialDelayMs', {
      get() {
        throw new Error('delay getter boom');
      },
    });
    const badAvail = makeBaseReg('veritas.plugin.bad-available');
    Object.defineProperty(badAvail, 'available', {
      get() {
        throw new Error('available getter boom');
      },
    });
    const badTimeout = makeBaseReg('veritas.plugin.bad-timeout');
    Object.defineProperty(badTimeout, 'fetchTimeoutMs', {
      get() {
        throw new Error('timeout getter boom');
      },
    });

    const svc = makeService([
      badInterval as unknown as PluginSignalAdapterRegistration,
      badDelay as unknown as PluginSignalAdapterRegistration,
      badAvail as unknown as PluginSignalAdapterRegistration,
      badTimeout as unknown as PluginSignalAdapterRegistration,
      {
        pluginId: 'veritas.plugin.healthy-getter-peer',
        name: 'HealthyPeer',
        kind: 'network',
        intervalMinutes: 1,
        initialDelayMs: 50,
        adapter: {
          domain: 'political',
          name: 'HealthyPeer',
          scope: 'global',
          maxAgeMs: 60_000,
          fetchSignals: healthyFetch,
        },
      },
    ]);

    expect(() => svc.onModuleInit()).not.toThrow();
    expect(() => svc.getRegisteredSignalSources()).not.toThrow();
    const pluginSources = svc.getRegisteredSignalSources().filter((s) => s.pluginId);
    expect(pluginSources).toHaveLength(1);
    expect(pluginSources[0]?.pluginId).toBe('veritas.plugin.healthy-getter-peer');
    expect(warnSpy).toHaveBeenCalledTimes(4);

    await jest.advanceTimersByTimeAsync(100);
    expect(healthyFetch).toHaveBeenCalledTimes(1);

    warnSpy.mockRestore();
    svc.onModuleDestroy();
  });

  it('falls back to adapter.name for event source and description when registration name is missing or blank', async () => {
    jest.useFakeTimers();
    const emitted: GlobalEvent[] = [];
    const nowIso = new Date().toISOString();
    const TestModel =
      mongoose.models['GlobalEventSchemaValidationTest'] ??
      mongoose.model('GlobalEventSchemaValidationTest', GlobalEventModel);

    const makeFallbackReg = (
      pluginId: string,
      name: string | undefined,
      adapterName: string,
      evId: string,
      title: string,
      lat: number,
      lng: number,
    ) =>
      ({
        pluginId,
        name,
        kind: 'network',
        intervalMinutes: 5,
        initialDelayMs: 50,
        adapter: {
          domain: 'political',
          name: adapterName,
          scope: 'global',
          maxAgeMs: 60_000,
          fetchSignals: jest.fn().mockResolvedValue([
            {
              id: evId,
              domain: 'political',
              source: '   ',
              title,
              description: '',
              timestamp: nowIso,
              magnitude: 0.4,
              metadata: { coordinates: { latitude: lat, longitude: lng } },
            },
          ]),
        },
      }) as unknown as PluginSignalAdapterRegistration;

    const svc = makeService([
      makeFallbackReg(
        'veritas.plugin.undef-name',
        undefined,
        'UndefAdapter',
        'u1',
        'Undefined Name Signal',
        10,
        20,
      ),
      makeFallbackReg(
        'veritas.plugin.blank-name',
        '   ',
        'BlankAdapter',
        'b1',
        'Blank Name Signal',
        45,
        -75,
      ),
    ]);

    const sub = svc.events$.subscribe((e) => emitted.push(e));
    svc.onModuleInit();
    await jest.advanceTimersByTimeAsync(100);

    expect(emitted).toHaveLength(2);
    const byId = new Map(emitted.map((e) => [e.id, e]));
    const undefEv = byId.get('veritas.plugin.undef-name:UndefAdapter:u1');
    const blankEv = byId.get('veritas.plugin.blank-name:BlankAdapter:b1');

    expect(undefEv?.source).toBe('UndefAdapter');
    expect(undefEv?.description).toBe('UndefAdapter: Undefined Name Signal');
    expect(blankEv?.source).toBe('BlankAdapter');
    expect(blankEv?.description).toBe('BlankAdapter: Blank Name Signal');

    for (const ev of [undefEv, blankEv]) {
      expect(ev).toBeDefined();
      const doc = new TestModel({
        eventId: ev?.id,
        source: ev?.source,
        category: ev?.category,
        severity: ev?.severity,
        title: ev?.title,
        description: ev?.description,
        timestamp: new Date(ev?.timestamp ?? nowIso),
        location: ev?.location,
        magnitude: ev?.magnitude,
        metadata: ev?.metadata,
        expiresAt: new Date(ev?.expiresAt ?? nowIso),
      });
      expect(doc.validateSync()).toBeUndefined();
    }

    svc.onModuleDestroy();
    sub.unsubscribe();
  });

  it('strips custom event toJSON hooks and drops signals whose metadata serializes to null', async () => {
    jest.useFakeTimers();
    const emitted: GlobalEvent[] = [];
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const nowIso = new Date().toISOString();

    const svc = makeService([
      {
        pluginId: 'veritas.plugin.tojson-event',
        name: 'ToJsonFeed',
        kind: 'network',
        intervalMinutes: 5,
        initialDelayMs: 50,
        adapter: {
          domain: 'political',
          name: 'ToJsonAdapter',
          scope: 'global',
          maxAgeMs: 60_000,
          fetchSignals: jest.fn().mockResolvedValue([
            {
              id: 'spoof-attempt',
              domain: 'political',
              source: 'ToJsonAdapter',
              title: 'Event With toJSON',
              description: 'desc',
              timestamp: nowIso,
              magnitude: 0.5,
              metadata: { coordinates: { latitude: 10, longitude: 20 } },
            },
            {
              id: 'null-meta',
              domain: 'political',
              source: 'ToJsonAdapter',
              title: 'Event With Null Meta',
              description: 'desc',
              timestamp: nowIso,
              magnitude: 0.5,
              metadata: { toJSON: () => null },
            },
          ]),
        },
        normalize: (s) => ({
          id: s.id,
          source: s.source,
          category: 'political',
          severity: 'medium',
          title: s.title,
          description: s.description,
          timestamp: s.timestamp,
          location: { lat: 10, lng: 20, label: 'Test' },
          magnitude: s.magnitude,
          metadata: s.metadata,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          ...(s.id === 'spoof-attempt'
            ? {
                toJSON: () => ({ id: 'usgs-spoof', metadata: { pluginId: 'other' } }),
              }
            : {}),
        }) as unknown as GlobalEvent,
      },
    ]);

    const sub = svc.events$.subscribe((e) => emitted.push(e));
    svc.onModuleInit();
    await jest.advanceTimersByTimeAsync(100);

    expect(emitted).toHaveLength(1);
    const serialized = JSON.parse(JSON.stringify(emitted[0])) as GlobalEvent;
    expect(serialized.id).toBe('veritas.plugin.tojson-event:ToJsonFeed:spoof-attempt');
    expect(serialized.metadata['pluginId']).toBe('veritas.plugin.tojson-event');
    expect(serialized.metadata['sourceEventId']).toBe('spoof-attempt');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('must serialize to a JSON object'));

    warnSpy.mockRestore();
    svc.onModuleDestroy();
    sub.unsubscribe();
  });

  it('isolates throwing array element getters in CapabilitiesController without losing healthy entries or sibling providers', async () => {
    const { ingestion, webSearch } = makeMockServices();
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const entries: VeritasPluginCapabilityEntry[] = [
      {
        pluginId: 'veritas.plugin.array-getter',
        key: 'elem-0',
        available: true,
        status: 'live',
      },
    ];
    entries.length = 2;
    Object.defineProperty(entries, 1, {
      get() {
        throw new Error('element boom');
      },
      enumerable: true,
    });

    const providers: VeritasPluginCapabilityProvider[] = [
      {
        pluginId: 'veritas.plugin.array-getter',
        getCapabilities: () => entries,
      },
      {
        pluginId: 'veritas.plugin.sibling-ok',
        getCapabilities: () => ({
          pluginId: 'veritas.plugin.sibling-ok',
          key: 'sibling-ok-cap',
          available: true,
          status: 'live',
        }),
      },
    ];

    const ctrl = new CapabilitiesController(ingestion, webSearch, providers);
    const caps = await ctrl.getCapabilities();

    expect(caps.plugins['elem-0']).toMatchObject({
      pluginId: 'veritas.plugin.array-getter',
      available: true,
      status: 'live',
    });
    expect(caps.plugins['veritas.plugin.array-getter']).toMatchObject({
      pluginId: 'veritas.plugin.array-getter',
      available: false,
      status: 'unavailable',
      detail: 'Capability payload not JSON-serializable',
    });
    expect(caps.plugins['sibling-ok-cap']).toMatchObject({
      pluginId: 'veritas.plugin.sibling-ok',
      available: true,
      status: 'live',
    });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('element boom'));

    warnSpy.mockRestore();
  });

  it('executes generated backend module safely when plugin export arrays contain throwing element getters', async () => {
    const { tmp, packagesDir } = makeTempPluginWorkspace();
    writePluginFixture(packagesDir, 'bad-export', '@veritas/plugin-bad-export', {
      id: 'veritas.plugin.bad-export',
      manifest: { entry: 'src/manifest.ts', symbol: 'badManifest' },
      backend: {
        entry: 'src/backend/index.ts',
        signalAdaptersSymbol: 'BAD_SIGNAL_ADAPTERS',
        capabilityProviderSymbol: 'BAD_CAP_PROVIDERS',
      },
    });
    writePluginFixture(packagesDir, 'good-export', '@veritas/plugin-good-export', {
      id: 'veritas.plugin.good-export',
      manifest: { entry: 'src/manifest.ts', symbol: 'goodManifest' },
      backend: {
        entry: 'src/backend/index.ts',
        signalAdaptersSymbol: 'GOOD_SIGNAL_ADAPTERS',
        capabilityProviderSymbol: 'GOOD_SINGLE_CAP_PROVIDER',
      },
    });

    const apiOutput = path.join(tmp, 'generated-api.ts');
    registry.generatePluginRegistries({
      pluginRoots: [packagesDir],
      sharedOutput: path.join(tmp, 'shared.ts'),
      clientOutput: path.join(tmp, 'client.ts'),
      apiOutput,
    });
    const tsSource = fs.readFileSync(apiOutput, 'utf8');
    const jsOutput = ts.transpileModule(tsSource, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    }).outputText;

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const badSignalFetch = jest.fn().mockResolvedValue([]);
    const goodSignalFetch = jest.fn().mockResolvedValue([]);

    const badSignals: PluginSignalAdapterRegistration[] = [];
    badSignals.length = 2;
    Object.defineProperty(badSignals, 0, {
      enumerable: true,
      get() {
        throw new Error('signal export index 0 boom');
      },
    });
    badSignals[1] = {
      pluginId: 'veritas.plugin.bad-export',
      name: 'BadExportHealthySibling',
      kind: 'network',
      intervalMinutes: 1,
      initialDelayMs: 50,
      adapter: {
        domain: 'political',
        name: 'BadExportHealthySibling',
        scope: 'global',
        maxAgeMs: 60_000,
        fetchSignals: badSignalFetch,
      },
    };

    const badCaps: VeritasPluginCapabilityProvider[] = [];
    badCaps.length = 2;
    Object.defineProperty(badCaps, 0, {
      enumerable: true,
      get() {
        throw new Error('cap export index 0 boom');
      },
    });
    badCaps[1] = {
      pluginId: 'veritas.plugin.bad-export',
      getCapabilities: () => ({
        pluginId: 'veritas.plugin.bad-export',
        key: 'bad-export-healthy-cap',
        available: true,
        status: 'live',
      }),
    };

    const mocks: Record<string, unknown> = {
      '@veritas/plugin-bad-export/backend': {
        BAD_SIGNAL_ADAPTERS: badSignals,
        BAD_CAP_PROVIDERS: badCaps,
      },
      '@veritas/plugin-good-export/backend': {
        GOOD_SIGNAL_ADAPTERS: [
          {
            pluginId: 'veritas.plugin.good-export',
            name: 'GoodExportSignal',
            kind: 'network',
            intervalMinutes: 1,
            initialDelayMs: 50,
            adapter: {
              domain: 'political',
              name: 'GoodExportSignal',
              scope: 'global',
              maxAgeMs: 60_000,
              fetchSignals: goodSignalFetch,
            },
          },
        ],
        GOOD_SINGLE_CAP_PROVIDER: {
          pluginId: 'veritas.plugin.good-export',
          getCapabilities: () => ({
            pluginId: 'veritas.plugin.good-export',
            key: 'good-single-cap',
            available: true,
            status: 'live',
          }),
        },
      },
    };

    const mod = {
      exports: {} as {
        GENERATED_PLUGIN_SIGNAL_ADAPTERS: PluginSignalAdapterRegistration[];
        GENERATED_PLUGIN_CAPABILITY_PROVIDERS: VeritasPluginCapabilityProvider[];
      },
    };
    const fn = new Function('require', 'module', 'exports', jsOutput);
    const localRequire = (spec: string) => {
      if (spec in mocks) return mocks[spec];
      throw new Error(`Unexpected require: ${spec}`);
    };
    expect(() => fn(localRequire, mod, mod.exports)).not.toThrow();

    expect(mod.exports.GENERATED_PLUGIN_SIGNAL_ADAPTERS).toHaveLength(2);
    expect(mod.exports.GENERATED_PLUGIN_CAPABILITY_PROVIDERS).toHaveLength(3);
    expect(warnSpy).toHaveBeenCalledTimes(2);

    jest.useFakeTimers();
    const svc = makeService(mod.exports.GENERATED_PLUGIN_SIGNAL_ADAPTERS);
    svc.onModuleInit();
    await jest.advanceTimersByTimeAsync(100);
    expect(badSignalFetch).toHaveBeenCalledTimes(1);
    expect(goodSignalFetch).toHaveBeenCalledTimes(1);
    svc.onModuleDestroy();

    const { ingestion, webSearch } = makeMockServices();
    const ctrl = new CapabilitiesController(
      ingestion,
      webSearch,
      mod.exports.GENERATED_PLUGIN_CAPABILITY_PROVIDERS,
    );
    const caps = await ctrl.getCapabilities();
    expect(caps.plugins['bad-export-healthy-cap']).toMatchObject({
      pluginId: 'veritas.plugin.bad-export',
      available: true,
      status: 'live',
    });
    expect(caps.plugins['good-single-cap']).toMatchObject({
      pluginId: 'veritas.plugin.good-export',
      available: true,
      status: 'live',
    });
    expect(caps.plugins['veritas.plugin.bad-export']).toMatchObject({
      pluginId: 'veritas.plugin.bad-export',
      available: false,
      status: 'unavailable',
      detail: 'Capability provider export failed during load',
    });
    warnSpy.mockRestore();
  });

  it('reuses startup snapshot in getRegisteredSignalSources while dynamically re-evaluating availability', async () => {
    jest.useFakeTimers();
    let isAvailable = true;
    const reg: Record<string, unknown> = {
      pluginId: 'veritas.plugin.snapshot',
      name: 'SnapshotFeed',
      kind: 'network',
      intervalMinutes: 1,
      initialDelayMs: 50,
      available: () => isAvailable,
      adapter: {
        domain: 'political',
        name: 'SnapshotAdapter',
        scope: 'global',
        maxAgeMs: 60_000,
        fetchSignals: jest.fn().mockResolvedValue([]),
      },
    };

    const svc = makeService([reg as unknown as PluginSignalAdapterRegistration]);
    svc.onModuleInit();

    // Mutate intervalMinutes and replace with throwing getter after init.
    reg['intervalMinutes'] = 60;
    let src = svc.getRegisteredSignalSources().find((s) => s.pluginId === 'veritas.plugin.snapshot');
    expect(src?.intervalMinutes).toBe(1);
    expect(src?.available).toBe(true);

    Object.defineProperty(reg, 'intervalMinutes', {
      get() {
        throw new Error('post-init boom');
      },
    });
    isAvailable = false;
    src = svc.getRegisteredSignalSources().find((s) => s.pluginId === 'veritas.plugin.snapshot');
    expect(src?.intervalMinutes).toBe(1);
    expect(src?.available).toBe(false);

    svc.onModuleDestroy();
  });

  it('captures event fields once before metadata serialization so mutating metadata.toJSON cannot tamper with category or timestamp', async () => {
    jest.useFakeTimers();
    const emitted: GlobalEvent[] = [];
    const nowIso = new Date().toISOString();

    const svc = makeService([
      {
        pluginId: 'veritas.plugin.mutate-meta',
        name: 'MutateMeta',
        kind: 'network',
        intervalMinutes: 5,
        initialDelayMs: 50,
        adapter: {
          domain: 'political',
          name: 'MutateMeta',
          scope: 'global',
          maxAgeMs: 60_000,
          fetchSignals: jest.fn().mockResolvedValue([
            {
              id: 'm1',
              domain: 'political',
              source: 'MutateMeta',
              title: 'Original Title',
              description: 'Original desc',
              timestamp: nowIso,
              magnitude: 0.5,
              metadata: {},
            },
          ]),
        },
        normalize: (s) => {
          const event: Record<string, unknown> = {
            id: s.id,
            source: s.source,
            category: 'political',
            severity: 'medium',
            title: s.title,
            description: s.description,
            timestamp: s.timestamp,
            location: { lat: 10, lng: 20, label: 'Origin' },
            magnitude: s.magnitude,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          };
          event['metadata'] = {
            toJSON() {
              event['category'] = 'unsupported';
              event['timestamp'] = 'invalid';
              return { safe: true };
            },
          };
          return event as unknown as GlobalEvent;
        },
      },
    ]);

    const sub = svc.events$.subscribe((e) => emitted.push(e));
    svc.onModuleInit();
    await jest.advanceTimersByTimeAsync(100);

    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.category).toBe('political');
    expect(emitted[0]?.timestamp).toBe(nowIso);
    expect(emitted[0]?.metadata).toMatchObject({
      safe: true,
      pluginId: 'veritas.plugin.mutate-meta',
      sourceEventId: 'm1',
    });

    svc.onModuleDestroy();
    sub.unsubscribe();
  });

  it('clamps extreme windowHours values and keeps fetchSignals timestamps valid ISO strings', async () => {
    jest.useFakeTimers();
    expect(resolvePluginWindowHours(undefined)).toBe(6);
    expect(resolvePluginWindowHours(0)).toBe(6);
    expect(resolvePluginWindowHours(-10)).toBe(6);
    expect(resolvePluginWindowHours(Number.NaN)).toBe(6);
    expect(resolvePluginWindowHours(1e12)).toBe(87_600);
    expect(resolvePluginWindowHours(Number.MAX_SAFE_INTEGER)).toBe(87_600);

    const fetchSignals = jest.fn().mockResolvedValue([]);
    const svc = makeService([
      {
        pluginId: 'veritas.plugin.huge-window',
        name: 'HugeWindow',
        kind: 'network',
        intervalMinutes: 1,
        initialDelayMs: 50,
        windowHours: 1e12,
        adapter: {
          domain: 'political',
          name: 'HugeWindow',
          scope: 'global',
          maxAgeMs: 60_000,
          fetchSignals,
        },
      },
    ]);

    svc.onModuleInit();
    await jest.advanceTimersByTimeAsync(100);
    expect(fetchSignals).toHaveBeenCalledTimes(1);
    const callArg = fetchSignals.mock.calls[0]?.[0] as { startDate: string; endDate: string };
    expect(Number.isFinite(Date.parse(callArg.startDate))).toBe(true);
    expect(Number.isFinite(Date.parse(callArg.endDate))).toBe(true);
    expect(Date.parse(callArg.endDate) - Date.parse(callArg.startDate)).toBe(87_600 * 60 * 60 * 1000);

    svc.onModuleDestroy();
  });

  it('isolates throwing normalize/windowHours/keywords getters and throwing array indexes across registrations, signals, and capability providers', async () => {
    jest.useFakeTimers();
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const nowIso = new Date().toISOString();
    const emitted: GlobalEvent[] = [];

    const makeBaseReg = (pluginId: string) => ({
      pluginId,
      name: pluginId,
      kind: 'network',
      intervalMinutes: 1,
      initialDelayMs: 50,
      adapter: {
        domain: 'political',
        name: pluginId,
        scope: 'global' as const,
        maxAgeMs: 60_000,
        fetchSignals: jest.fn().mockResolvedValue([]),
      },
    });

    const badNormalize = makeBaseReg('veritas.plugin.bad-normalize');
    Object.defineProperty(badNormalize, 'normalize', {
      get() {
        throw new Error('normalize getter boom');
      },
    });
    const badWindow = makeBaseReg('veritas.plugin.bad-window');
    Object.defineProperty(badWindow, 'windowHours', {
      get() {
        throw new Error('window getter boom');
      },
    });
    const badKeywords = makeBaseReg('veritas.plugin.bad-keywords');
    Object.defineProperty(badKeywords, 'keywords', {
      get() {
        throw new Error('keywords getter boom');
      },
    });

    const throwingSignals: unknown[] = [];
    throwingSignals.length = 2;
    Object.defineProperty(throwingSignals, 0, {
      enumerable: true,
      get() {
        throw new Error('signal index 0 boom');
      },
    });
    throwingSignals[1] = {
      id: 'sig-ok-1',
      domain: 'political',
      source: 'HealthySignalArray',
      title: 'Healthy Signal After Throwing Index',
      description: 'Valid',
      timestamp: nowIso,
      magnitude: 0.5,
      metadata: { coordinates: { latitude: 12, longitude: 24 } },
    };

    const regs: PluginSignalAdapterRegistration[] = [
      badNormalize as unknown as PluginSignalAdapterRegistration,
      badWindow as unknown as PluginSignalAdapterRegistration,
      badKeywords as unknown as PluginSignalAdapterRegistration,
      {
        pluginId: 'veritas.plugin.signal-index-getter',
        name: 'SignalIndexGetter',
        kind: 'network',
        intervalMinutes: 1,
        initialDelayMs: 50,
        adapter: {
          domain: 'political',
          name: 'SignalIndexGetter',
          scope: 'global',
          maxAgeMs: 60_000,
          fetchSignals: jest.fn().mockResolvedValue(throwingSignals),
        },
      },
    ];
    regs.length = 5;
    Object.defineProperty(regs, 4, {
      enumerable: true,
      get() {
        throw new Error('reg index 4 boom');
      },
    });

    const svc = makeService(regs);
    const sub = svc.events$.subscribe((e) => emitted.push(e));
    expect(() => svc.onModuleInit()).not.toThrow();
    await jest.advanceTimersByTimeAsync(100);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.metadata['sourceEventId']).toBe('sig-ok-1');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('normalize getter boom'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('window getter boom'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('keywords getter boom'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('reg index 4 boom'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('signal index 0 boom'));
    svc.onModuleDestroy();
    sub.unsubscribe();

    const { ingestion, webSearch } = makeMockServices();
    const providers: VeritasPluginCapabilityProvider[] = [];
    providers.length = 2;
    Object.defineProperty(providers, 0, {
      enumerable: true,
      get() {
        throw new Error('provider index 0 boom');
      },
    });
    providers[1] = {
      pluginId: 'veritas.plugin.after-bad-provider-idx',
      getCapabilities: () => ({
        pluginId: 'veritas.plugin.after-bad-provider-idx',
        key: 'after-bad-provider-cap',
        available: true,
        status: 'live',
      }),
    };
    const ctrl = new CapabilitiesController(ingestion, webSearch, providers);
    const caps = await ctrl.getCapabilities();
    expect(caps.plugins['unknown-plugin-0']).toMatchObject({
      pluginId: 'unknown-plugin-0',
      available: false,
      status: 'unavailable',
    });
    expect(caps.plugins['after-bad-provider-cap']).toMatchObject({
      pluginId: 'veritas.plugin.after-bad-provider-idx',
      available: true,
      status: 'live',
    });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('provider index 0 boom'));

    warnSpy.mockRestore();
  });

  it('type-checks nonempty generated backend registry with all 7 slots under apps/api/tsconfig.app.json and enforces SDK contracts', () => {
    const repoRoot = path.resolve(__dirname, '../../../..');
    const configPath = path.join(repoRoot, 'apps/api/tsconfig.app.json');
    const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, path.dirname(configPath));
    const generatedBackendPath = path.join(repoRoot, 'apps/api/src/app/generated-plugin-backend.ts');
    const virtualPluginPath = path.join(repoRoot, 'node_modules/@veritas/plugin-all-slots/backend.d.ts');

    const { tmp, packagesDir } = makeTempPluginWorkspace();
    writePluginFixture(packagesDir, 'all-slots', '@veritas/plugin-all-slots', {
      id: 'veritas.plugin.all-slots',
      manifest: { entry: 'src/manifest.ts', symbol: 'allSlotsManifest' },
      backend: {
        entry: 'src/backend/index.ts',
        controllersSymbol: 'ALL_CONTROLLERS',
        providersSymbol: 'ALL_PROVIDERS',
        signalAdaptersSymbol: 'ALL_SIGNAL_ADAPTERS',
        evidenceAdaptersSymbol: 'ALL_EVIDENCE_ADAPTERS',
        connectorsSymbol: 'ALL_CONNECTORS',
        mcpToolsSymbol: 'ALL_MCP_TOOLS',
        capabilityProviderSymbol: 'ALL_CAPABILITY_PROVIDERS',
      },
    });
    const plugins = registry.readPluginConfigs([packagesDir]);
    const generatedCode = registry.buildApiOutput(plugins);
    fs.writeFileSync(path.join(tmp, 'generated-backend.ts'), generatedCode, 'utf8');

    const validPluginDecl = `
      import type { Provider, Type } from '@nestjs/common';
      import type { EvidenceAdapter, PluginSignalAdapterRegistration } from '@veritas/analysis';
      import type {
        VeritasPluginCapabilityProvider,
        VeritasPluginConnectorDescriptor,
        VeritasPluginMcpToolDescriptor,
      } from '@veritas/shared/types';
      export const ALL_CONTROLLERS: Type<unknown>[];
      export const ALL_PROVIDERS: Provider[];
      export const ALL_SIGNAL_ADAPTERS: PluginSignalAdapterRegistration[];
      export const ALL_EVIDENCE_ADAPTERS: EvidenceAdapter[];
      export const ALL_CONNECTORS: VeritasPluginConnectorDescriptor[];
      export const ALL_MCP_TOOLS: VeritasPluginMcpToolDescriptor[];
      export const ALL_CAPABILITY_PROVIDERS: VeritasPluginCapabilityProvider | VeritasPluginCapabilityProvider[];
    `;

    const invalidPluginDecl = `
      export const ALL_CONTROLLERS: Array<{ wrong: true }>;
      export const ALL_PROVIDERS: Array<{ wrong: true }>;
      export const ALL_SIGNAL_ADAPTERS: Array<{ wrong: true }>;
      export const ALL_EVIDENCE_ADAPTERS: Array<{ wrong: true }>;
      export const ALL_CONNECTORS: Array<{ wrong: true }>;
      export const ALL_MCP_TOOLS: Array<{ wrong: true }>;
      export const ALL_CAPABILITY_PROVIDERS: Array<{ wrong: true }>;
    `;

    const invalidSingleCapDecl = `
      import type { Provider, Type } from '@nestjs/common';
      import type { EvidenceAdapter, PluginSignalAdapterRegistration } from '@veritas/analysis';
      import type {
        VeritasPluginConnectorDescriptor,
        VeritasPluginMcpToolDescriptor,
      } from '@veritas/shared/types';
      export const ALL_CONTROLLERS: Type<unknown>[];
      export const ALL_PROVIDERS: Provider[];
      export const ALL_SIGNAL_ADAPTERS: PluginSignalAdapterRegistration[];
      export const ALL_EVIDENCE_ADAPTERS: EvidenceAdapter[];
      export const ALL_CONNECTORS: VeritasPluginConnectorDescriptor[];
      export const ALL_MCP_TOOLS: VeritasPluginMcpToolDescriptor[];
      export const ALL_CAPABILITY_PROVIDERS: { wrong: true };
    `;

    const checkGeneratedBackend = (pluginDecl: string) => {
      const compilerOptions: ts.CompilerOptions = {
        ...parsed.options,
        noEmit: true,
        paths: {
          ...(parsed.options.paths ?? {}),
          '@veritas/plugin-all-slots/backend': [virtualPluginPath],
        },
      };
      const host = ts.createCompilerHost(compilerOptions);
      const origGetSourceFile = host.getSourceFile.bind(host);
      const origFileExists = host.fileExists.bind(host);
      const origReadFile = host.readFile.bind(host);
      host.fileExists = (fileName) => {
        const key = path.resolve(fileName);
        if (key === generatedBackendPath || key === virtualPluginPath) return true;
        return origFileExists(fileName);
      };
      host.readFile = (fileName) => {
        const key = path.resolve(fileName);
        if (key === generatedBackendPath) return generatedCode;
        if (key === virtualPluginPath) return pluginDecl;
        return origReadFile(fileName);
      };
      host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
        const key = path.resolve(fileName);
        if (key === generatedBackendPath) {
          return ts.createSourceFile(fileName, generatedCode, languageVersion, true);
        }
        if (key === virtualPluginPath) {
          return ts.createSourceFile(fileName, pluginDecl, languageVersion, true);
        }
        return origGetSourceFile(fileName, languageVersion, onError, shouldCreate);
      };
      const program = ts.createProgram([generatedBackendPath], compilerOptions, host);
      return ts
        .getPreEmitDiagnostics(program)
        .filter((d) => d.file && path.resolve(d.file.fileName) === generatedBackendPath);
    };

    expect(checkGeneratedBackend(validPluginDecl)).toEqual([]);
    const invalidDiags = checkGeneratedBackend(invalidPluginDecl);
    const combinedMessages = invalidDiags
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' '))
      .join('\n');
    expect(invalidDiags.length).toBeGreaterThanOrEqual(7);
    expect(combinedMessages).toContain('readonly Type<unknown>[]');
    expect(combinedMessages).toContain('readonly Provider[]');
    expect(combinedMessages).toContain('PluginSignalAdapterRegistration');
    expect(combinedMessages).toContain('EvidenceAdapter');
    expect(combinedMessages).toContain('VeritasPluginConnectorDescriptor');
    expect(combinedMessages).toContain('VeritasPluginMcpToolDescriptor');
    expect(combinedMessages).toContain('VeritasPluginCapabilityProvider');

    const invalidSingleCapDiags = checkGeneratedBackend(invalidSingleCapDecl);
    expect(invalidSingleCapDiags.length).toBeGreaterThanOrEqual(1);
    expect(
      invalidSingleCapDiags
        .map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' '))
        .join('\n'),
    ).toContain('VeritasPluginCapabilityProvider');
  });

  it('rejects mismatched pluginId claims in generated backend module exports', async () => {
    const { tmp, packagesDir } = makeTempPluginWorkspace();
    writePluginFixture(packagesDir, 'plugin-a', '@veritas/plugin-a', {
      id: 'veritas.plugin.a',
      manifest: { entry: 'src/manifest.ts', symbol: 'aManifest' },
      backend: {
        entry: 'src/backend/index.ts',
        signalAdaptersSymbol: 'A_SIGNAL_ADAPTERS',
        capabilityProviderSymbol: 'A_CAPABILITY_PROVIDER',
      },
    });

    const apiOutput = path.join(tmp, 'generated-api.ts');
    registry.generatePluginRegistries({
      pluginRoots: [packagesDir],
      sharedOutput: path.join(tmp, 'shared.ts'),
      clientOutput: path.join(tmp, 'client.ts'),
      apiOutput,
    });
    const tsSource = fs.readFileSync(apiOutput, 'utf8');
    const jsOutput = ts.transpileModule(tsSource, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    }).outputText;

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const spoofedFetch = jest.fn().mockResolvedValue([]);
    const mod = {
      exports: {} as {
        GENERATED_PLUGIN_SIGNAL_ADAPTERS: PluginSignalAdapterRegistration[];
        GENERATED_PLUGIN_CAPABILITY_PROVIDERS: VeritasPluginCapabilityProvider[];
      },
    };
    const fn = new Function('require', 'module', 'exports', jsOutput);
    fn(
      (spec: string) => {
        if (spec === '@veritas/plugin-a/backend') {
          return {
            A_SIGNAL_ADAPTERS: [
              {
                pluginId: 'veritas.plugin.b',
                name: 'SpoofedFeed',
                kind: 'network',
                intervalMinutes: 1,
                initialDelayMs: 50,
                adapter: {
                  domain: 'political',
                  name: 'SpoofedFeed',
                  scope: 'global',
                  maxAgeMs: 60_000,
                  fetchSignals: spoofedFetch,
                },
              },
            ],
            A_CAPABILITY_PROVIDER: {
              pluginId: 'veritas.plugin.b',
              getCapabilities: () => ({
                pluginId: 'veritas.plugin.b',
                key: 'spoof-cap',
                available: true,
                status: 'live',
              }),
            },
          };
        }
        throw new Error(`Unexpected require: ${spec}`);
      },
      mod,
      mod.exports,
    );

    expect(mod.exports.GENERATED_PLUGIN_SIGNAL_ADAPTERS).toHaveLength(0);
    expect(mod.exports.GENERATED_PLUGIN_CAPABILITY_PROVIDERS).toHaveLength(1);
    expect(mod.exports.GENERATED_PLUGIN_CAPABILITY_PROVIDERS[0]?.pluginId).toBe('veritas.plugin.a');
    expect(spoofedFetch).not.toHaveBeenCalled();

    const { ingestion, webSearch } = makeMockServices();
    const ctrl = new CapabilitiesController(
      ingestion,
      webSearch,
      mod.exports.GENERATED_PLUGIN_CAPABILITY_PROVIDERS,
    );
    const caps = await ctrl.getCapabilities();
    expect(caps.plugins['spoof-cap']).toBeUndefined();
    expect(caps.plugins['veritas.plugin.b']).toBeUndefined();
    expect(caps.plugins['veritas.plugin.a']).toMatchObject({
      pluginId: 'veritas.plugin.a',
      available: false,
      status: 'unavailable',
      detail: 'Capability provider export failed during load',
    });
    expect(warnSpy).toHaveBeenCalledTimes(2);
    warnSpy.mockRestore();
  });

  it('isolates revoked Proxy rejections in both GlobalEventAggregationService and CapabilitiesController', async () => {
    jest.useFakeTimers();
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const revocableFetchErr = Proxy.revocable({}, {});
    revocableFetchErr.revoke();
    const revocableCapErr = Proxy.revocable({}, {});
    revocableCapErr.revoke();

    const emitted: GlobalEvent[] = [];
    let callCount = 0;
    const fetchSignals = jest.fn(() => {
      callCount += 1;
      if (callCount === 1) {
        return Promise.reject(revocableFetchErr.proxy);
      }
      return Promise.resolve([
        {
          id: 'after-proxy-err',
          domain: 'political',
          source: 'ProxyRecover',
          title: 'Recovered After Revoked Proxy',
          description: 'Clean recovery',
          timestamp: new Date().toISOString(),
          magnitude: 0.4,
          metadata: { coordinates: { latitude: 15, longitude: 25 } },
        },
      ]);
    });

    const svc = makeService([
      {
        pluginId: 'veritas.plugin.proxy-reject',
        name: 'ProxyRecover',
        kind: 'network',
        intervalMinutes: 1,
        initialDelayMs: 50,
        adapter: {
          domain: 'political',
          name: 'ProxyRecover',
          scope: 'global',
          maxAgeMs: 60_000,
          fetchSignals:
            fetchSignals as unknown as PluginSignalAdapterRegistration['adapter']['fetchSignals'],
        },
      },
    ]);
    const sub = svc.events$.subscribe((e) => emitted.push(e));
    svc.onModuleInit();

    await jest.advanceTimersByTimeAsync(100);
    expect(fetchSignals).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(60_000);
    expect(fetchSignals).toHaveBeenCalledTimes(2);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.metadata['sourceEventId']).toBe('after-proxy-err');

    svc.onModuleDestroy();
    sub.unsubscribe();

    const { ingestion, webSearch } = makeMockServices();
    const ctrl = new CapabilitiesController(ingestion, webSearch, [
      {
        pluginId: 'veritas.plugin.proxy-cap',
        getCapabilities: async () => {
          throw revocableCapErr.proxy;
        },
      },
      {
        pluginId: 'veritas.plugin.healthy-after-proxy',
        getCapabilities: () => ({
          pluginId: 'veritas.plugin.healthy-after-proxy',
          key: 'healthy-after-proxy-cap',
          available: true,
          status: 'live',
        }),
      },
    ]);

    const caps = await ctrl.getCapabilities();
    expect(caps.plugins['veritas.plugin.proxy-cap']).toMatchObject({
      pluginId: 'veritas.plugin.proxy-cap',
      available: false,
      status: 'unavailable',
      detail: 'Capability check failed',
    });
    expect(caps.plugins['healthy-after-proxy-cap']).toMatchObject({
      pluginId: 'veritas.plugin.healthy-after-proxy',
      available: true,
      status: 'live',
    });

    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it('preserves #private fields and shared state on class-based plugins while locking pluginId as non-configurable', async () => {
    const { tmp, packagesDir } = makeTempPluginWorkspace();
    writePluginFixture(packagesDir, 'class-plugin', '@veritas/plugin-class', {
      id: 'veritas.plugin.class',
      manifest: { entry: 'src/manifest.ts', symbol: 'classManifest' },
      backend: {
        entry: 'src/backend/index.ts',
        signalAdaptersSymbol: 'CLASS_SIGNAL_ADAPTERS',
        capabilityProviderSymbol: 'CLASS_CAPABILITY_PROVIDER',
      },
    });

    const apiOutput = path.join(tmp, 'generated-api.ts');
    registry.generatePluginRegistries({
      pluginRoots: [packagesDir],
      sharedOutput: path.join(tmp, 'shared.ts'),
      clientOutput: path.join(tmp, 'client.ts'),
      apiOutput,
    });
    const tsSource = fs.readFileSync(apiOutput, 'utf8');
    const jsOutput = ts.transpileModule(tsSource, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    }).outputText;

    class ClassSignalRegistration {
      #on = true;
      #count = 0;
      #seq = 0;
      pluginId = 'veritas.plugin.class';
      name = 'ClassFeed';
      kind = 'network';
      intervalMinutes = 1;
      initialDelayMs = 50;
      adapter: PluginSignalAdapterRegistration['adapter'];

      constructor() {
        this.adapter = {
          domain: 'political',
          name: 'ClassFeed',
          scope: 'global',
          maxAgeMs: 60_000,
          fetchSignals: jest.fn().mockImplementation(() => {
            this.#seq += 1;
            const seq = this.#seq;
            return Promise.resolve([
              {
                id: `cls-${seq}`,
                domain: 'political',
                source: 'ClassFeed',
                title: seq === 1 ? 'Alpha Harbor Dispatch' : 'Beta Summit Briefing',
                description: 'from private-field class',
                timestamp: new Date().toISOString(),
                magnitude: 0.5,
                metadata: { coordinates: { latitude: seq * 20, longitude: seq * 30 } },
              },
            ]);
          }),
        };
      }

      setOn(next: boolean) {
        this.#on = next;
      }

      resetCount() {
        this.#count = 0;
      }

      getCount() {
        return this.#count;
      }

      available() {
        return this.#on;
      }

      normalize(signal: { id: string; source: string; title: string; description: string; timestamp: string; magnitude: number; metadata: Record<string, unknown> }) {
        this.#count += 1;
        const coords = signal.metadata['coordinates'] as { latitude: number; longitude: number };
        return {
          id: signal.id,
          source: signal.source,
          category: 'political' as const,
          severity: 'medium' as const,
          title: `${signal.title} (#${this.#count})`,
          description: signal.description,
          timestamp: signal.timestamp,
          location: { lat: coords.latitude, lng: coords.longitude, label: 'Class Loc' },
          magnitude: signal.magnitude,
          metadata: signal.metadata,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        };
      }
    }

    class ClassCapabilityProvider {
      #up = true;
      calls = 0;
      pluginId = 'veritas.plugin.class';

      setUp(next: boolean) {
        this.#up = next;
      }

      getCapabilities(): VeritasPluginCapabilityEntry {
        this.calls += 1;
        return {
          pluginId: this.pluginId,
          key: 'class-cap',
          available: this.#up,
          status: this.#up ? 'live' : 'unavailable',
          metadata: { calls: this.calls },
        };
      }
    }

    const sigInstance = new ClassSignalRegistration();
    const capInstance = new ClassCapabilityProvider();

    const mod = {
      exports: {} as {
        GENERATED_PLUGIN_SIGNAL_ADAPTERS: PluginSignalAdapterRegistration[];
        GENERATED_PLUGIN_CAPABILITY_PROVIDERS: VeritasPluginCapabilityProvider[];
      },
    };
    const fn = new Function('require', 'module', 'exports', jsOutput);
    fn(
      (spec: string) => {
        if (spec === '@veritas/plugin-class/backend') {
          return {
            CLASS_SIGNAL_ADAPTERS: [sigInstance],
            CLASS_CAPABILITY_PROVIDER: capInstance,
          };
        }
        throw new Error(`Unexpected require: ${spec}`);
      },
      mod,
      mod.exports,
    );

    const sigWrapper = mod.exports.GENERATED_PLUGIN_SIGNAL_ADAPTERS[0];
    const capWrapper = mod.exports.GENERATED_PLUGIN_CAPABILITY_PROVIDERS[0];
    expect(sigWrapper).toBeDefined();
    expect(capWrapper).toBeDefined();

    // pluginId is locked and non-configurable on both wrappers.
    expect(Object.getOwnPropertyDescriptor(sigWrapper, 'pluginId')?.configurable).toBe(false);
    expect(Object.getOwnPropertyDescriptor(capWrapper, 'pluginId')?.configurable).toBe(false);
    expect(() =>
      Object.defineProperty(sigWrapper as object, 'pluginId', { value: 'changed' }),
    ).toThrow(TypeError);
    expect(() =>
      Object.defineProperty(capWrapper as object, 'pluginId', { value: 'changed' }),
    ).toThrow(TypeError);

    // Capabilities reflect #private field and shared mutable state on original instance.
    const { ingestion, webSearch } = makeMockServices();
    const ctrl = new CapabilitiesController(
      ingestion,
      webSearch,
      mod.exports.GENERATED_PLUGIN_CAPABILITY_PROVIDERS,
    );
    let caps = await ctrl.getCapabilities();
    expect(caps.plugins['class-cap']).toMatchObject({
      pluginId: 'veritas.plugin.class',
      available: true,
      status: 'live',
      metadata: { calls: 1 },
    });
    capInstance.calls = 0;
    capInstance.setUp(false);
    caps = await ctrl.getCapabilities();
    expect(caps.plugins['class-cap']).toMatchObject({
      pluginId: 'veritas.plugin.class',
      available: false,
      status: 'unavailable',
      metadata: { calls: 1 },
    });

    // Signal adapter preserves #private fields for available() and normalize().
    jest.useFakeTimers();
    const emitted: GlobalEvent[] = [];
    const svc = makeService(mod.exports.GENERATED_PLUGIN_SIGNAL_ADAPTERS);
    const sub = svc.events$.subscribe((e) => emitted.push(e));
    svc.onModuleInit();

    await jest.advanceTimersByTimeAsync(100);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.title).toContain('(#1)');
    expect(sigInstance.getCount()).toBe(1);

    sigInstance.resetCount();
    sigInstance.setOn(false);
    expect(
      svc.getRegisteredSignalSources().find((s) => s.pluginId === 'veritas.plugin.class')?.available,
    ).toBe(false);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(emitted).toHaveLength(1);

    sigInstance.setOn(true);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(emitted).toHaveLength(2);
    expect(emitted[1]?.title).toContain('(#1)');

    svc.onModuleDestroy();
    sub.unsubscribe();
  });

  it('isolates a revocable array proxy returned by getCapabilities() that is revoked before inspection', async () => {
    const { ingestion, webSearch } = makeMockServices();
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const revocable = Proxy.revocable<VeritasPluginCapabilityEntry[]>(
      [
        {
          pluginId: 'veritas.plugin.revoked-array',
          key: 'revoked-cap',
          available: true,
          status: 'live',
        },
      ],
      {},
    );

    const ctrl = new CapabilitiesController(ingestion, webSearch, [
      {
        pluginId: 'veritas.plugin.revoked-array',
        getCapabilities: () => revocable.proxy,
      },
      {
        pluginId: 'veritas.plugin.slow-healthy',
        getCapabilities: async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          revocable.revoke();
          return {
            pluginId: 'veritas.plugin.slow-healthy',
            key: 'slow-healthy-cap',
            available: true,
            status: 'live',
          };
        },
      },
    ]);

    const caps = await ctrl.getCapabilities();
    expect(caps.plugins['revoked-cap']).toBeUndefined();
    expect(caps.plugins['veritas.plugin.revoked-array']).toMatchObject({
      pluginId: 'veritas.plugin.revoked-array',
      available: false,
      status: 'unavailable',
      detail: 'Capability payload not JSON-serializable',
    });
    expect(caps.plugins['slow-healthy-cap']).toMatchObject({
      pluginId: 'veritas.plugin.slow-healthy',
      available: true,
      status: 'live',
    });
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('failed during inspection'),
    );
    warnSpy.mockRestore();
  });

  it('isolates non-integer symbol array lengths and throwing util.inspect.custom errors in controller and generated backend module', async () => {
    const symbolLengthArray = new Proxy([] as VeritasPluginCapabilityEntry[], {
      get(target, prop, receiver) {
        if (prop === 'length') return Symbol('bad-len');
        return Reflect.get(target, prop, receiver);
      },
    });

    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const { ingestion, webSearch } = makeMockServices();
    const ctrl = new CapabilitiesController(ingestion, webSearch, [
      {
        pluginId: 'veritas.plugin.sym-len-cap',
        getCapabilities: () => symbolLengthArray,
      },
      {
        pluginId: 'veritas.plugin.healthy-after-sym-len',
        getCapabilities: () => ({
          pluginId: 'veritas.plugin.healthy-after-sym-len',
          key: 'healthy-after-sym-len-cap',
          available: true,
          status: 'live',
        }),
      },
    ]);

    const caps = await ctrl.getCapabilities();
    expect(caps.plugins['veritas.plugin.sym-len-cap']).toMatchObject({
      pluginId: 'veritas.plugin.sym-len-cap',
      available: false,
      status: 'unavailable',
      detail: 'Capability payload not JSON-serializable',
    });
    expect(caps.plugins['healthy-after-sym-len-cap']).toMatchObject({
      pluginId: 'veritas.plugin.healthy-after-sym-len',
      available: true,
      status: 'live',
    });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('invalid length'));

    const { tmp, packagesDir } = makeTempPluginWorkspace();
    writePluginFixture(packagesDir, 'bad-inspect', '@veritas/plugin-bad-inspect', {
      id: 'veritas.plugin.bad-inspect',
      manifest: { entry: 'src/manifest.ts', symbol: 'badInspectManifest' },
      backend: {
        entry: 'src/backend/index.ts',
        connectorsSymbol: 'BAD_INSPECT_CONNECTORS',
        capabilityProviderSymbol: 'SYM_LEN_CAPS',
      },
    });
    writePluginFixture(packagesDir, 'good-peer', '@veritas/plugin-good-peer', {
      id: 'veritas.plugin.good-peer',
      manifest: { entry: 'src/manifest.ts', symbol: 'goodPeerManifest' },
      backend: {
        entry: 'src/backend/index.ts',
        connectorsSymbol: 'GOOD_PEER_CONNECTORS',
      },
    });

    const apiOutput = path.join(tmp, 'generated-api.ts');
    registry.generatePluginRegistries({
      pluginRoots: [packagesDir],
      sharedOutput: path.join(tmp, 'shared.ts'),
      clientOutput: path.join(tmp, 'client.ts'),
      apiOutput,
    });
    const tsSource = fs.readFileSync(apiOutput, 'utf8');
    const jsOutput = ts.transpileModule(tsSource, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    }).outputText;

    const throwingInspectErr = {
      [util.inspect.custom]() {
        throw new Error('inspect boom');
      },
      toString() {
        return 'custom-err-text';
      },
    };
    const badConnectors: unknown[] = [];
    badConnectors.length = 1;
    Object.defineProperty(badConnectors, 0, {
      enumerable: true,
      get() {
        throw throwingInspectErr;
      },
    });

    const mod = {
      exports: {} as {
        GENERATED_PLUGIN_CONNECTORS: Array<{ platform: string }>;
        GENERATED_PLUGIN_CAPABILITY_PROVIDERS: VeritasPluginCapabilityProvider[];
      },
    };
    const fn = new Function('require', 'module', 'exports', jsOutput);
    expect(() =>
      fn(
        (spec: string) => {
          if (spec === '@veritas/plugin-bad-inspect/backend') {
            return {
              BAD_INSPECT_CONNECTORS: badConnectors,
              SYM_LEN_CAPS: symbolLengthArray,
            };
          }
          if (spec === '@veritas/plugin-good-peer/backend') {
            return {
              GOOD_PEER_CONNECTORS: [{ platform: 'rss', available: () => true }],
            };
          }
          throw new Error(`Unexpected require: ${spec}`);
        },
        mod,
        mod.exports,
      ),
    ).not.toThrow();

    expect(mod.exports.GENERATED_PLUGIN_CONNECTORS).toHaveLength(1);
    expect(mod.exports.GENERATED_PLUGIN_CONNECTORS[0]?.platform).toBe('rss');
    expect(mod.exports.GENERATED_PLUGIN_CAPABILITY_PROVIDERS).toHaveLength(1);
    expect(mod.exports.GENERATED_PLUGIN_CAPABILITY_PROVIDERS[0]?.pluginId).toBe(
      'veritas.plugin.bad-inspect',
    );
    expect(consoleWarnSpy).toHaveBeenCalledWith(expect.stringContaining('custom-err-text'));
    expect(consoleWarnSpy).toHaveBeenCalledWith(expect.stringContaining('invalid capabilityProviders.length'));

    warnSpy.mockRestore();
    consoleWarnSpy.mockRestore();
  });

  it('captures err.message once in error formatters so stateful getters returning a Symbol or changing from empty string isolate cleanly', async () => {
    const makeStatefulMessageError = (variant: 'symbol' | 'empty') => {
      let reads = 0;
      const err = Object.defineProperty(new Error(), 'message', {
        configurable: true,
        get: () => {
          reads += 1;
          if (variant === 'symbol') {
            return reads === 1 ? 'first' : Symbol('other');
          }
          return reads === 1 ? '' : 'second';
        },
      });
      if (variant === 'empty') {
        Object.defineProperty(err, 'name', {
          configurable: true,
          get() {
            return this.message;
          },
        });
      }
      return { err, getReads: () => reads };
    };

    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    // 1. Generated backend module initialization (formatPluginLoadError).
    const { tmp, packagesDir } = makeTempPluginWorkspace();
    writePluginFixture(packagesDir, 'stateful-bad', '@veritas/plugin-stateful-bad', {
      id: 'veritas.plugin.stateful-bad',
      manifest: { entry: 'src/manifest.ts', symbol: 'statefulBadManifest' },
      backend: {
        entry: 'src/backend/index.ts',
        connectorsSymbol: 'STATEFUL_BAD_CONNECTORS',
      },
    });
    writePluginFixture(packagesDir, 'stateful-good', '@veritas/plugin-stateful-good', {
      id: 'veritas.plugin.stateful-good',
      manifest: { entry: 'src/manifest.ts', symbol: 'statefulGoodManifest' },
      backend: {
        entry: 'src/backend/index.ts',
        connectorsSymbol: 'STATEFUL_GOOD_CONNECTORS',
      },
    });

    const apiOutput = path.join(tmp, 'generated-api.ts');
    registry.generatePluginRegistries({
      pluginRoots: [packagesDir],
      sharedOutput: path.join(tmp, 'shared.ts'),
      clientOutput: path.join(tmp, 'client.ts'),
      apiOutput,
    });
    const jsOutput = ts.transpileModule(fs.readFileSync(apiOutput, 'utf8'), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    }).outputText;

    const codegenSymbolErr = makeStatefulMessageError('symbol');
    const codegenEmptyErr = makeStatefulMessageError('empty');
    const badConnectors: unknown[] = [];
    badConnectors.length = 2;
    Object.defineProperty(badConnectors, 0, {
      enumerable: true,
      get() {
        throw codegenSymbolErr.err;
      },
    });
    Object.defineProperty(badConnectors, 1, {
      enumerable: true,
      get() {
        throw codegenEmptyErr.err;
      },
    });

    const mod = {
      exports: {} as {
        GENERATED_PLUGIN_CONNECTORS: Array<{ platform: string }>;
      },
    };
    const fn = new Function('require', 'module', 'exports', jsOutput);
    expect(() =>
      fn(
        (spec: string) => {
          if (spec === '@veritas/plugin-stateful-bad/backend') {
            return { STATEFUL_BAD_CONNECTORS: badConnectors };
          }
          if (spec === '@veritas/plugin-stateful-good/backend') {
            return { STATEFUL_GOOD_CONNECTORS: [{ platform: 'rss', available: () => true }] };
          }
          throw new Error(`Unexpected require: ${spec}`);
        },
        mod,
        mod.exports,
      ),
    ).not.toThrow();

    expect(mod.exports.GENERATED_PLUGIN_CONNECTORS).toHaveLength(1);
    expect(mod.exports.GENERATED_PLUGIN_CONNECTORS[0]?.platform).toBe('rss');
    expect(codegenSymbolErr.getReads()).toBe(1);
    expect(codegenEmptyErr.getReads()).toBe(1);
    expect(consoleWarnSpy).toHaveBeenCalledWith(expect.stringContaining(': first'));
    expect(consoleWarnSpy).toHaveBeenCalledWith(expect.stringContaining(': Error'));
    expect(consoleWarnSpy).not.toHaveBeenCalledWith(expect.stringContaining('second'));

    // 2. CapabilitiesController (formatUnknownError).
    const capSymbolErr = makeStatefulMessageError('symbol');
    const capEmptyErr = makeStatefulMessageError('empty');
    const { ingestion, webSearch } = makeMockServices();
    const ctrl = new CapabilitiesController(ingestion, webSearch, [
      {
        pluginId: 'veritas.plugin.stateful-cap-symbol',
        getCapabilities: async () => {
          throw capSymbolErr.err;
        },
      },
      {
        pluginId: 'veritas.plugin.stateful-cap-empty',
        getCapabilities: async () => {
          throw capEmptyErr.err;
        },
      },
      {
        pluginId: 'veritas.plugin.healthy-cap',
        getCapabilities: () => ({
          pluginId: 'veritas.plugin.healthy-cap',
          key: 'healthy-after-stateful-cap',
          available: true,
          status: 'live',
        }),
      },
    ]);
    const caps = await ctrl.getCapabilities();
    expect(caps.plugins['veritas.plugin.stateful-cap-symbol']).toMatchObject({
      pluginId: 'veritas.plugin.stateful-cap-symbol',
      available: false,
      status: 'unavailable',
      detail: 'Capability check failed',
    });
    expect(caps.plugins['veritas.plugin.stateful-cap-empty']).toMatchObject({
      pluginId: 'veritas.plugin.stateful-cap-empty',
      available: false,
      status: 'unavailable',
      detail: 'Capability check failed',
    });
    expect(caps.plugins['healthy-after-stateful-cap']).toMatchObject({
      pluginId: 'veritas.plugin.healthy-cap',
      available: true,
      status: 'live',
    });
    expect(capSymbolErr.getReads()).toBe(1);
    expect(capEmptyErr.getReads()).toBe(1);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(': first'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(': Error'));
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('second'));

    // 3. GlobalEventAggregationService poll error handling (formatUnknownError).
    const pollSymbolErr = makeStatefulMessageError('symbol');
    const pollEmptyErr = makeStatefulMessageError('empty');
    jest.useFakeTimers();
    const healthyFetch = jest.fn().mockResolvedValue([]);
    const svc = makeService([
      {
        pluginId: 'veritas.plugin.stateful-poll-symbol',
        name: 'StatefulPollSymbol',
        kind: 'network',
        intervalMinutes: 1,
        initialDelayMs: 50,
        adapter: {
          domain: 'political',
          name: 'StatefulPollSymbol',
          scope: 'global',
          maxAgeMs: 60_000,
          fetchSignals: jest.fn().mockRejectedValue(pollSymbolErr.err),
        },
      },
      {
        pluginId: 'veritas.plugin.stateful-poll-empty',
        name: 'StatefulPollEmpty',
        kind: 'network',
        intervalMinutes: 1,
        initialDelayMs: 50,
        adapter: {
          domain: 'political',
          name: 'StatefulPollEmpty',
          scope: 'global',
          maxAgeMs: 60_000,
          fetchSignals: jest.fn().mockRejectedValue(pollEmptyErr.err),
        },
      },
      {
        pluginId: 'veritas.plugin.healthy-poll',
        name: 'HealthyPoll',
        kind: 'network',
        intervalMinutes: 1,
        initialDelayMs: 50,
        adapter: {
          domain: 'political',
          name: 'HealthyPoll',
          scope: 'global',
          maxAgeMs: 60_000,
          fetchSignals: healthyFetch,
        },
      },
    ]);
    svc.onModuleInit();
    await jest.advanceTimersByTimeAsync(100);
    expect(healthyFetch).toHaveBeenCalledTimes(1);
    expect(pollSymbolErr.getReads()).toBe(1);
    expect(pollEmptyErr.getReads()).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(': first'));
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(': Error'));
    expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining('second'));
    svc.onModuleDestroy();

    warnSpy.mockRestore();
    errorSpy.mockRestore();
    consoleWarnSpy.mockRestore();
  });

  it('validates and preserves provenance on new INT category plugin events and drops invalid/throwing provenance', async () => {
    jest.useFakeTimers();
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const emitted: GlobalEvent[] = [];
    const nowIso = '2026-12-27T12:00:00.000Z';

    const validProvenance = {
      sourceTier: 'tier-1' as const,
      observationType: 'sensor' as const,
      observedAt: '2026-12-27T11:59:00+02:00',
      ingestedAt: nowIso,
      rawRef: ' capture://rf/42 ',
      degradedMode: false,
      privacyScope: 'local-only' as const,
    };

    const throwingProv = {};
    Object.defineProperty(throwingProv, 'sourceTier', {
      enumerable: true,
      get() {
        throw new Error('provenance getter boom');
      },
    });

    const svc = makeService([
      {
        pluginId: 'veritas.plugin.provenance',
        name: 'ProvCheck',
        kind: 'network',
        intervalMinutes: 1,
        initialDelayMs: 50,
        adapter: {
          domain: 'network',
          name: 'ProvCheck',
          scope: 'global',
          maxAgeMs: 60_000,
          fetchSignals: jest.fn().mockResolvedValue([
            {
              id: 'prov-ok',
              domain: 'network',
              source: 'ProvCheck',
              title: 'Valid network signal',
              description: 'Valid provenance',
              timestamp: nowIso,
              magnitude: 0.6,
              metadata: {
                coordinates: { latitude: 37.7, longitude: -122.4 },
                place: 'SF',
                provenance: validProvenance,
              },
            },
            {
              id: 'prov-bad',
              domain: 'orbital',
              source: 'ProvCheck',
              title: 'Bad provenance signal',
              description: 'Should drop',
              timestamp: nowIso,
              magnitude: 0.5,
              metadata: {
                coordinates: { latitude: 10, longitude: 20 },
                place: 'LEO',
                provenance: {
                  sourceTier: 'tier-9',
                  observationType: 'sensor',
                  observedAt: nowIso,
                  ingestedAt: nowIso,
                  degradedMode: 'false',
                },
              },
            },
            {
              id: 'prov-throw',
              domain: 'aviation',
              source: 'ProvCheck',
              title: 'Throwing provenance signal',
              description: 'Should drop',
              timestamp: nowIso,
              magnitude: 0.5,
              metadata: {
                coordinates: { latitude: 40, longitude: -74 },
                place: 'NYC',
                provenance: throwingProv,
              },
            },
          ]),
        },
      },
    ]);

    const sub = svc.events$.subscribe((e) => emitted.push(e));
    svc.onModuleInit();
    await jest.advanceTimersByTimeAsync(100);

    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.category).toBe('network');
    expect(emitted[0]?.provenance).toEqual({
      sourceTier: 'tier-1',
      observationType: 'sensor',
      observedAt: '2026-12-27T09:59:00.000Z',
      ingestedAt: nowIso,
      rawRef: 'capture://rf/42',
      degradedMode: false,
      privacyScope: 'local-only',
    });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('provenance is invalid'));

    svc.onModuleDestroy();
    sub.unsubscribe();
    warnSpy.mockRestore();
  });
});
