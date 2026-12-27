import { Controller, Get, Inject, Optional } from '@nestjs/common';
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
  constructor(
    private readonly ingestionService: IngestionService,
    private readonly webSearch: WebSearchService,
    @Optional()
    @Inject(PLUGIN_CAPABILITY_PROVIDERS)
    private readonly pluginCapabilityProviders: VeritasPluginCapabilityProvider[] = [],
    @Optional()
    private readonly globalEvents?: GlobalEventAggregationService,
  ) {}

  @Get()
  async getCapabilities() {
    const feeds = getAllFeeds();
    const tier1 = feeds.filter((f) => f.tier === 1);
    const llmAvailable = Boolean(process.env['GEMINI_API_KEY']);

    const plugins: Record<string, VeritasPluginCapabilityEntry> = {};
    for (const provider of this.pluginCapabilityProviders) {
      try {
        const raw = await provider.getCapabilities();
        const entries = Array.isArray(raw) ? raw : [raw];
        for (const entry of entries) {
          if (!entry || typeof entry.key !== 'string') continue;
          const mapKey = Object.prototype.hasOwnProperty.call(plugins, entry.key)
            ? `${entry.pluginId}:${entry.key}`
            : entry.key;
          plugins[mapKey] = entry;
        }
      } catch {
        const fallbackKey = Object.prototype.hasOwnProperty.call(plugins, provider.pluginId)
          ? `${provider.pluginId}:error`
          : provider.pluginId;
        plugins[fallbackKey] = {
          pluginId: provider.pluginId,
          key: provider.pluginId,
          available: false,
          status: 'unavailable',
          detail: 'Capability check failed',
        };
      }
    }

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
