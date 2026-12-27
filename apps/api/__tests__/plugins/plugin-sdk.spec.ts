import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModuleRef } from '@nestjs/core';
import {
  GlobalEventAggregationService,
  type GlobalEvent,
  type PluginSignalAdapterRegistration,
} from '@veritas/analysis';
import type { IngestionService, WebSearchService } from '@veritas/ingestion';
import type { VeritasPluginCapabilityProvider } from '@veritas/shared/types';
import { CapabilitiesController } from '../../src/app/controllers/capabilities.controller';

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
  }

  it('generates sorted shared, client (7 slots + VeritasPluginContext), and backend (7 arrays) registries', () => {
    const { tmp, packagesDir } = makeTempPluginWorkspace();

    // Register out of alphabetical order to verify deterministic sorting by id.
    writePluginFixture(packagesDir, 'zeta-plugin', '@veritas/plugin-zeta', {
      id: 'veritas.plugin.zeta',
      manifest: { entry: 'src/manifest.ts', symbol: 'zetaManifest' },
      client: {
        routes: [{ path: '/zeta', entry: 'src/index.ts', symbol: 'ZetaPage' }],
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
        entry: 'src/backend/index.ts',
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
    expect(clientCode).toContain('export type VeritasPluginPageProps = VeritasPluginContext');
    expect(clientCode).toContain('"/alpha": pluginRoute0_0');
    expect(clientCode).toContain('"/zeta": pluginRoute1_0');
    expect(clientCode).toContain('"zeta-inv": pluginInvestigationPanel1_0');
    expect(clientCode).toContain('"zeta-id": pluginIdentityPanel1_0');
    expect(clientCode).toContain('"zeta-layer": pluginGlobeLayer1_0');
    expect(clientCode).toContain('"zeta-tab": pluginResultsTab1_0');
    expect(clientCode).toContain('"zeta-seed": pluginEvidenceRenderer1_0');
    expect(clientCode).toContain('"zeta-sitrep": pluginSitRepSection1_0');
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
  });

  it('rejects invalid export identifier symbols in plugin.json', () => {
    const { tmp, packagesDir } = makeTempPluginWorkspace();
    writePluginFixture(packagesDir, 'bad-plugin', '@veritas/plugin-bad', {
      id: 'veritas.plugin.bad',
      manifest: { entry: 'src/manifest.ts', symbol: 'bad; evil()' },
    });

    expect(() =>
      registry.generatePluginRegistries({
        pluginRoots: [packagesDir],
        sharedOutput: path.join(tmp, 's.ts'),
        clientOutput: path.join(tmp, 'c.ts'),
        apiOutput: path.join(tmp, 'a.ts'),
      }),
    ).toThrow(/Invalid export symbol/);
  });

  it('polls plugin signal adapters, isolates errors, skips unavailable, reports sources, and cleans up intervals', async () => {
    jest.useFakeTimers();
    const emitted: GlobalEvent[] = [];
    const customFetch = jest.fn().mockResolvedValue([
      {
        id: 'plug-1',
        domain: 'economic',
        source: 'TestCustom',
        title: 'Custom Plugin Signal',
        description: 'Custom desc',
        timestamp: new Date().toISOString(),
        magnitude: 0.8,
        metadata: { coordinates: { latitude: 10, longitude: 20 }, place: 'Test Port' },
      },
    ]);
    const genericFetch = jest.fn().mockResolvedValue([
      {
        id: 'plug-2',
        domain: 'political',
        source: 'TestGeneric',
        title: 'Generic Plugin Signal',
        description: 'Generic desc',
        timestamp: new Date().toISOString(),
        magnitude: 0.5,
        metadata: { coordinates: { latitude: 30, longitude: 40 }, category: 'media' },
      },
    ]);
    const disabledFetch = jest.fn().mockResolvedValue([]);
    const failingFetch = jest.fn().mockRejectedValue(new Error('plugin boom'));

    const registrations: PluginSignalAdapterRegistration[] = [
      {
        pluginId: 'veritas.plugin.custom',
        name: 'Custom Feed',
        kind: 'network',
        intervalMinutes: 1,
        initialDelayMs: 100,
        adapter: {
          domain: 'economic',
          name: 'Custom',
          scope: 'global',
          maxAgeMs: 60_000,
          fetchSignals: customFetch,
        },
        normalize: (s) => ({
          id: s.id,
          source: s.source,
          category: 'economic',
          severity: 'high',
          title: s.title,
          description: s.description,
          timestamp: s.timestamp,
          location: { lat: 10, lng: 20, label: 'Test Port' },
          magnitude: s.magnitude,
          metadata: s.metadata,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }),
      },
      {
        pluginId: 'veritas.plugin.generic',
        name: 'Generic Feed',
        kind: 'geoint',
        intervalMinutes: 1,
        initialDelayMs: 100,
        adapter: {
          domain: 'political',
          name: 'Generic',
          scope: 'global',
          maxAgeMs: 60_000,
          fetchSignals: genericFetch,
        },
      },
      {
        pluginId: 'veritas.plugin.disabled',
        name: 'Disabled Feed',
        kind: 'orbital',
        intervalMinutes: 1,
        initialDelayMs: 100,
        available: () => false,
        adapter: {
          domain: 'political',
          name: 'Disabled',
          scope: 'global',
          maxAgeMs: 60_000,
          fetchSignals: disabledFetch,
        },
      },
      {
        pluginId: 'veritas.plugin.failing',
        name: 'Failing Feed',
        kind: 'rf-comms',
        intervalMinutes: 1,
        initialDelayMs: 100,
        adapter: {
          domain: 'political',
          name: 'Failing',
          scope: 'global',
          maxAgeMs: 60_000,
          fetchSignals: failingFetch,
        },
      },
    ];

    const fakeModuleRef = { get: jest.fn() } as unknown as ModuleRef;
    const svc = new GlobalEventAggregationService(
      fakeModuleRef,
      undefined,
      undefined,
      [],
      undefined,
      registrations,
    );
    const sub = svc.events$.subscribe((e) => emitted.push(e));

    // Stub core network polls so only plugin adapters execute in unit test.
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

    svc.onModuleInit();

    await jest.advanceTimersByTimeAsync(150);
    expect(customFetch).toHaveBeenCalledTimes(1);
    expect(genericFetch).toHaveBeenCalledTimes(1);
    expect(failingFetch).toHaveBeenCalledTimes(1);
    expect(disabledFetch).not.toHaveBeenCalled();
    expect(emitted.map((e) => e.id).sort()).toEqual(['plug-1', 'plug-2']);
    expect(emitted.find((e) => e.id === 'plug-2')?.metadata['pluginId']).toBe(
      'veritas.plugin.generic',
    );
    expect(emitted.find((e) => e.id === 'plug-2')?.category).toBe('media');

    const sources = svc.getRegisteredSignalSources();
    expect(sources.some((s) => s.pluginId === 'veritas.plugin.custom' && s.available)).toBe(true);
    expect(sources.some((s) => s.pluginId === 'veritas.plugin.disabled' && !s.available)).toBe(
      true,
    );

    svc.onModuleDestroy();
    sub.unsubscribe();

    await jest.advanceTimersByTimeAsync(120_000);
    expect(customFetch).toHaveBeenCalledTimes(1);
    expect(genericFetch).toHaveBeenCalledTimes(1);
  });

  it('merges dynamic plugin capabilities (sync/async, single/array, collision, error isolation) and signal sources', async () => {
    const ingestion = {
      getConnectorCapability: () => [{ platform: 'rss', status: 'live' }],
    } as unknown as IngestionService;
    const webSearch = { providers: [] } as unknown as WebSearchService;

    // Backwards-compatible 2-arg construction still works.
    const legacyCtrl = new CapabilitiesController(ingestion, webSearch);
    const legacyCaps = await legacyCtrl.getCapabilities();
    expect(legacyCaps.plugins).toEqual({});
    expect(legacyCaps.signals.length).toBeGreaterThan(0);

    const providers: VeritasPluginCapabilityProvider[] = [
      {
        pluginId: 'veritas.plugin.one',
        getCapabilities: () => ({
          pluginId: 'veritas.plugin.one',
          key: 'shared-cap',
          available: true,
          status: 'live',
        }),
      },
      {
        pluginId: 'veritas.plugin.two',
        getCapabilities: async () => [
          {
            pluginId: 'veritas.plugin.two',
            key: 'shared-cap',
            available: true,
            status: 'degraded',
            detail: 'Rate limited',
          },
          {
            pluginId: 'veritas.plugin.two',
            key: 'two-only',
            available: false,
            missingEnv: ['TWO_KEY'],
          },
        ],
      },
      {
        pluginId: 'veritas.plugin.broken',
        getCapabilities: async () => {
          throw new Error('boom');
        },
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

    const ctrl = new CapabilitiesController(ingestion, webSearch, providers, fakeEvents);
    const caps = await ctrl.getCapabilities();

    expect(caps.plugins['shared-cap']?.pluginId).toBe('veritas.plugin.one');
    expect(caps.plugins['veritas.plugin.two:shared-cap']?.status).toBe('degraded');
    expect(caps.plugins['two-only']?.missingEnv).toEqual(['TWO_KEY']);
    expect(caps.plugins['veritas.plugin.broken']).toMatchObject({
      pluginId: 'veritas.plugin.broken',
      available: false,
      status: 'unavailable',
      detail: 'Capability check failed',
    });
    expect(caps.signals.some((s) => s.name === 'Plugin Feed')).toBe(true);
  });
});
