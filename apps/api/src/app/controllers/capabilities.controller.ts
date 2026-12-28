import { Controller, Get, Inject, Logger, Optional } from '@nestjs/common';
import {
  geminiChatModel,
  geminiReasoningModel,
  GLOBAL_EVENT_SIGNAL_SOURCES,
  GlobalEventAggregationService,
} from '@veritas/analysis';
import { getAllFeeds, IngestionService, WebSearchService } from '@veritas/ingestion';
import {
  PLUGIN_CAPABILITY_PROVIDERS,
  type VeritasPluginCapabilityEntry,
  type VeritasPluginCapabilityProvider,
} from '@veritas/shared/types';

export const CAPABILITY_PROVIDER_TIMEOUT_MS = Symbol.for('veritas.capabilities.providerTimeoutMs');
export const DEFAULT_CAPABILITY_PROVIDER_TIMEOUT_MS = 1_500;

class CapabilityTimeoutError extends Error {
  constructor() {
    super('Capability check timed out');
    this.name = 'CapabilityTimeoutError';
  }
}

function allocateUniqueKey(
  map: Map<string, VeritasPluginCapabilityEntry>,
  preferredKey: string,
  secondaryKey: string,
): string {
  if (!map.has(preferredKey)) return preferredKey;
  if (!map.has(secondaryKey)) return secondaryKey;
  let suffix = 2;
  while (map.has(`${secondaryKey}#${suffix}`)) {
    suffix += 1;
  }
  return `${secondaryKey}#${suffix}`;
}

/**
 * Runtime capability report — what THIS deployment can actually do.
 *
 * The UI must build its pickers, labels, and status displays from this
 * endpoint instead of hardcoded lists. Every hardcoded capability list the
 * client has carried eventually drifted from reality (offered a disabled
 * Reddit, hid four live connectors, claimed 177 feeds after the catalog
 * changed); this endpoint makes that class of bug structurally impossible.
 */
@Controller('capabilities')
export class CapabilitiesController {
  private readonly logger = new Logger(CapabilitiesController.name);

  constructor(
    private readonly ingestionService: IngestionService,
    private readonly webSearch: WebSearchService,
    @Optional()
    @Inject(PLUGIN_CAPABILITY_PROVIDERS)
    private readonly pluginCapabilityProviders: VeritasPluginCapabilityProvider[] = [],
    @Optional()
    private readonly globalEvents?: GlobalEventAggregationService,
    @Optional()
    @Inject(CAPABILITY_PROVIDER_TIMEOUT_MS)
    private readonly providerTimeoutMs: number = DEFAULT_CAPABILITY_PROVIDER_TIMEOUT_MS,
  ) {}

  @Get()
  async getCapabilities() {
    const feeds = getAllFeeds();
    const tier1 = feeds.filter((f) => f.tier === 1);
    const llmAvailable = Boolean(process.env['GEMINI_API_KEY']);

    const timeoutMs =
      typeof this.providerTimeoutMs === 'number' &&
      Number.isFinite(this.providerTimeoutMs) &&
      this.providerTimeoutMs > 0
        ? this.providerTimeoutMs
        : DEFAULT_CAPABILITY_PROVIDER_TIMEOUT_MS;
    const providers = Array.isArray(this.pluginCapabilityProviders)
      ? this.pluginCapabilityProviders
      : [];

    const results = await Promise.all(
      providers.map(async (provider, index) => {
        const pluginId =
          provider &&
          typeof provider === 'object' &&
          typeof provider.pluginId === 'string' &&
          provider.pluginId.trim()
            ? provider.pluginId.trim()
            : `unknown-plugin-${index}`;

        if (
          !provider ||
          typeof provider !== 'object' ||
          typeof provider.getCapabilities !== 'function'
        ) {
          this.logger.warn(
            `Capability provider "${pluginId}" is invalid (expected object with getCapabilities())`,
          );
          return { kind: 'error' as const, pluginId, detail: 'Capability check failed' };
        }

        const invoke = Promise.resolve().then(() => provider.getCapabilities());
        invoke.catch(() => undefined);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const timeoutPromise = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new CapabilityTimeoutError()), timeoutMs);
            timer.unref?.();
          });
          const raw = await Promise.race([invoke, timeoutPromise]);
          return { kind: 'ok' as const, pluginId, raw };
        } catch (err) {
          if (err instanceof CapabilityTimeoutError) {
            this.logger.warn(
              `Capability provider "${pluginId}" timed out after ${timeoutMs}ms`,
            );
            return {
              kind: 'error' as const,
              pluginId,
              detail: 'Capability check timed out',
            };
          }
          this.logger.warn(`Capability provider "${pluginId}" failed: ${err}`);
          return {
            kind: 'error' as const,
            pluginId,
            detail: 'Capability check failed',
          };
        } finally {
          if (timer) clearTimeout(timer);
        }
      }),
    );

    const pluginMap = new Map<string, VeritasPluginCapabilityEntry>();
    const recordError = (pluginId: string, detail: string) => {
      const fallbackKey = allocateUniqueKey(pluginMap, pluginId, `${pluginId}:error`);
      pluginMap.set(fallbackKey, {
        pluginId,
        key: pluginId,
        available: false,
        status: 'unavailable',
        detail,
      });
    };

    const serializeAndStore = (
      pluginId: string,
      entry: VeritasPluginCapabilityEntry,
    ): 'ok' | 'unserializable' | 'invalid' => {
      if (
        !entry ||
        typeof entry !== 'object' ||
        typeof entry.key !== 'string' ||
        !entry.key.trim()
      ) {
        return 'invalid';
      }
      const entryKey = entry.key.trim();
      const normalized: VeritasPluginCapabilityEntry = {
        ...entry,
        key: entryKey,
        pluginId,
      };
      let serialized: VeritasPluginCapabilityEntry;
      try {
        serialized = JSON.parse(JSON.stringify(normalized)) as VeritasPluginCapabilityEntry;
      } catch (err) {
        this.logger.warn(
          `Capability entry "${pluginId}:${entryKey}" is not JSON-serializable: ${err}`,
        );
        recordError(pluginId, 'Capability payload not JSON-serializable');
        return 'unserializable';
      }
      const mapKey = allocateUniqueKey(pluginMap, entryKey, `${pluginId}:${entryKey}`);
      pluginMap.set(mapKey, serialized);
      return 'ok';
    };

    for (const result of results) {
      if (result.kind === 'error') {
        recordError(result.pluginId, result.detail);
        continue;
      }

      if (Array.isArray(result.raw)) {
        if (result.raw.length === 0) continue;
        let validCount = 0;
        let errorCount = 0;
        for (const entry of result.raw) {
          const outcome = serializeAndStore(result.pluginId, entry);
          if (outcome === 'ok') validCount += 1;
          else if (outcome === 'unserializable') errorCount += 1;
        }
        if (validCount === 0 && errorCount === 0) {
          this.logger.warn(
            `Capability provider "${result.pluginId}" returned no valid capability entries`,
          );
          recordError(result.pluginId, 'Capability check returned invalid entries');
        }
        continue;
      }

      const outcome = serializeAndStore(result.pluginId, result.raw);
      if (outcome === 'invalid') {
        this.logger.warn(
          `Capability provider "${result.pluginId}" returned an invalid capability entry`,
        );
        recordError(result.pluginId, 'Capability check returned invalid entry');
      }
    }
    const plugins: Record<string, VeritasPluginCapabilityEntry> = Object.fromEntries(pluginMap);

    const signals = this.globalEvents
      ? this.globalEvents.getRegisteredSignalSources()
      : GLOBAL_EVENT_SIGNAL_SOURCES;

    return {
      connectors: this.ingestionService.getConnectorCapability(),
      feeds: {
        total: feeds.length,
        tier1: tier1.length,
        stateMedia: feeds.filter((f) => f.ownership === 'state-media').length,
        publicBroadcaster: feeds.filter((f) => f.ownership === 'public-broadcaster').length,
        domesticAudience: feeds.filter((f) => f.audience === 'domestic').length,
        languages: [...new Set(feeds.map((f) => f.language))].sort(),
      },
      signals,
      analysis: {
        llm: {
          available: llmAvailable,
          chatModel: llmAvailable ? geminiChatModel() : null,
          reasoningModel: llmAvailable ? geminiReasoningModel() : null,
        },
        // LLM-backed stages degrade to heuristics/abstention without a key —
        // 'semantic' vs 'fallback' tells the UI which mode users will get.
        features: {
          narrativeClustering: llmAvailable ? 'semantic' : 'fallback',
          claimVerification: llmAvailable ? 'llm-grounded' : 'heuristic',
          translation: llmAvailable,
          failureExamples: llmAvailable,
          propagandaDetection: llmAvailable,
          deepInvestigation: llmAvailable,
        },
      },
      conflict: {
        // ACLED georeferenced conflict events — free myACLED account
        // (non-commercial), OAuth-gated.
        available: Boolean(process.env['ACLED_USERNAME'] && process.env['ACLED_PASSWORD']),
        source: 'ACLED',
      },
      webSearch: { providers: this.webSearch.providers },
      // Maritime intelligence (Global Fishing Watch) is token-gated: dark
      // vessels, ship-to-ship encounters, loitering. Inert without a token.
      maritime: {
        // Intelligence events (GFW) + live cargo/tanker positions (AISStream),
        // each free and independently key-gated.
        events: {
          available: Boolean(process.env['GFW_API_TOKEN']),
          source: 'Global Fishing Watch',
          eventTypes: ['encounter', 'loitering', 'gap'],
        },
        vessels: {
          available: Boolean(process.env['AISSTREAM_API_KEY']),
          source: 'AISStream (chokepoint cargo + tankers)',
        },
      },
      plugins,
      searchModes: ['topic', 'claim', 'person'],
      timeRangeFormats: ['<n>h', '<n>d', '<n>m', 'YYYY-MM-DD_YYYY-MM-DD'],
    };
  }
}
