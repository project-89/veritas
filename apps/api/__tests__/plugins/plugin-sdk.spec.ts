import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModuleRef } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import {
  AnalysisModule,
  GlobalEventAggregationService,
  resolvePluginInitialDelayMs,
  resolvePluginIntervalMs,
  type GlobalEvent,
  type PluginSignalAdapterRegistration,
} from '@veritas/analysis';
import { IngestionService, WebSearchService } from '@veritas/ingestion';
import {
  PLUGIN_CAPABILITY_PROVIDERS,
  PLUGIN_SIGNAL_ADAPTERS,
  type VeritasPluginCapabilityEntry,
  type VeritasPluginCapabilityProvider,
} from '@veritas/shared/types';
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
    expect(clientCode).not.toContain('Partial<typeof import');
    expect(clientCode).toContain(
      "export type VeritasPluginPageProps = VeritasPluginContext<typeof import('./api')>;",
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
    expect(apiCode).toContain('Array.isArray(pluginCapabilityProvider1)');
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
        name: 'invalid package name injection',
        pattern: /invalid package name/,
        setup: (packagesDir) =>
          writePluginFixture(packagesDir, 'bad-pkg', "@veritas/pkg'; console.log(1)//", {
            id: 'veritas.plugin.bad-pkg',
            manifest: { entry: 'src/manifest.ts', symbol: 'm' },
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

  it('keeps checked-in generated plugin registries in sync with plugin.json files', () => {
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

    const plugins = registry.readPluginConfigs([
      path.join(repoRoot, 'packages'),
      path.join(repoRoot, 'private-plugins', 'packages'),
    ]);

    expect(fs.readFileSync(sharedPath, 'utf8')).toBe(
      `${registry.buildSharedOutput(plugins, sharedPath).trim()}\n`,
    );
    expect(fs.readFileSync(clientPath, 'utf8')).toBe(
      `${registry.buildClientOutput(plugins).trim()}\n`,
    );
    expect(fs.readFileSync(apiPath, 'utf8')).toBe(
      `${registry.buildApiOutput(plugins).trim()}\n`,
    );
  });

  it('namespaces cross-plugin event IDs and stamps authoritative pluginId/sourceEventId', async () => {
    jest.useFakeTimers();
    const emitted: GlobalEvent[] = [];
    const upsertEvent = jest.fn().mockResolvedValue(undefined);
    const nowIso = new Date().toISOString();

    const makeAdapter = (
      pluginId: string,
      adapterName: string,
      title: string,
      custom: boolean,
    ): PluginSignalAdapterRegistration => ({
      pluginId,
      name: `${adapterName} Feed`,
      kind: 'network',
      intervalMinutes: 5,
      initialDelayMs: 100,
      adapter: {
        domain: 'economic',
        name: adapterName,
        scope: 'global',
        maxAgeMs: 60_000,
        fetchSignals: jest.fn().mockResolvedValue([
          {
            id: '1',
            domain: 'economic',
            source: adapterName,
            title,
            description: `${title} desc`,
            timestamp: nowIso,
            magnitude: 0.7,
            metadata: {
              coordinates: { latitude: 10, longitude: 20 },
              place: `${adapterName} Place`,
              pluginId: 'spoofed.plugin',
            },
          },
        ]),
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
        makeAdapter('veritas.plugin.alpha', 'Shared', 'Alpha Distinct Event', false),
        makeAdapter('veritas.plugin.beta', 'Shared', 'Beta Unrelated Signal', true),
      ],
      { upsertEvent },
    );
    const sub = svc.events$.subscribe((e) => emitted.push(e));
    svc.onModuleInit();

    await jest.advanceTimersByTimeAsync(150);
    expect(emitted).toHaveLength(2);
    expect(upsertEvent).toHaveBeenCalledTimes(2);

    const alpha = emitted.find((e) => e.metadata['pluginId'] === 'veritas.plugin.alpha');
    const beta = emitted.find((e) => e.metadata['pluginId'] === 'veritas.plugin.beta');
    expect(alpha?.id).toBe('veritas.plugin.alpha:Shared:1');
    expect(alpha?.metadata['sourceEventId']).toBe('1');
    expect(beta?.id).toBe('veritas.plugin.beta:Shared:1');
    expect(beta?.metadata['sourceEventId']).toBe('1');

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
});
