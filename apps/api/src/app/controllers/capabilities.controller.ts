import { Controller, Get, Inject, Logger, Optional } from '@nestjs/common';
import {
  geminiChatModel,
  geminiReasoningModel,
  GLOBAL_EVENT_SIGNAL_SOURCES,
  GlobalEventAggregationService,
} from '@veritas/analysis';
import {
  getAllFeeds,
  IngestionService,
  SidecarIngestService,
  WebSearchService,
} from '@veritas/ingestion';
import {
  PLUGIN_CAPABILITY_PROVIDERS,
  type VeritasPluginCapabilityEntry,
  type VeritasPluginCapabilityProvider,
} from '@veritas/shared/types';

export const CAPABILITY_PROVIDER_TIMEOUT_MS = Symbol.for('veritas.capabilities.providerTimeoutMs');
export const DEFAULT_CAPABILITY_PROVIDER_TIMEOUT_MS = 1_500;
const VALID_CAPABILITY_STATUSES = new Set(['live', 'degraded', 'unavailable']);

function formatUnknownError(err: unknown): string {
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
    @Optional()
    private readonly sidecarIngest?: SidecarIngestService,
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

    const providerTasks: Array<
      Promise<
        | { kind: 'ok'; pluginId: string; raw: VeritasPluginCapabilityEntry | VeritasPluginCapabilityEntry[] }
        | { kind: 'error'; pluginId: string; detail: string }
      >
    > = [];
    for (let index = 0; index < providers.length; index++) {
      let provider: VeritasPluginCapabilityProvider;
      try {
        provider = providers[index] as VeritasPluginCapabilityProvider;
      } catch (err) {
        const pluginId = `unknown-plugin-${index}`;
        this.logger.warn(
          `Capability provider "${pluginId}" failed during array access: ${formatUnknownError(err)}`,
        );
        providerTasks.push(
          Promise.resolve({ kind: 'error' as const, pluginId, detail: 'Capability check failed' }),
        );
        continue;
      }
      providerTasks.push(
        (async () => {
          let pluginId = `unknown-plugin-${index}`;
          let getCapabilitiesFn: VeritasPluginCapabilityProvider['getCapabilities'];
          try {
            if (!provider || typeof provider !== 'object') {
              this.logger.warn(
                `Capability provider "${pluginId}" is invalid (expected object with getCapabilities())`,
              );
              return { kind: 'error' as const, pluginId, detail: 'Capability check failed' };
            }
            const rawPluginId: unknown = provider.pluginId;
            if (typeof rawPluginId === 'string' && rawPluginId.trim()) {
              pluginId = rawPluginId.trim();
            }
            const rawGetCapabilities: unknown = provider.getCapabilities;
            if (typeof rawGetCapabilities !== 'function') {
              this.logger.warn(
                `Capability provider "${pluginId}" is invalid (expected object with getCapabilities())`,
              );
              return { kind: 'error' as const, pluginId, detail: 'Capability check failed' };
            }
            getCapabilitiesFn = (
              rawGetCapabilities as VeritasPluginCapabilityProvider['getCapabilities']
            ).bind(provider);
          } catch (err) {
            this.logger.warn(
              `Capability provider "${pluginId}" failed during inspection: ${formatUnknownError(err)}`,
            );
            return { kind: 'error' as const, pluginId, detail: 'Capability check failed' };
          }

          const invoke = Promise.resolve().then(() => getCapabilitiesFn());
          invoke.catch(() => undefined);
          const timeoutSentinel = new CapabilityTimeoutError();
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const timeoutPromise = new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(timeoutSentinel), timeoutMs);
              timer.unref?.();
            });
            const raw = await Promise.race([invoke, timeoutPromise]);
            return { kind: 'ok' as const, pluginId, raw };
          } catch (err) {
            if (err === timeoutSentinel) {
              this.logger.warn(
                `Capability provider "${pluginId}" timed out after ${timeoutMs}ms`,
              );
              return {
                kind: 'error' as const,
                pluginId,
                detail: 'Capability check timed out',
              };
            }
            this.logger.warn(
              `Capability provider "${pluginId}" failed: ${formatUnknownError(err)}`,
            );
            return {
              kind: 'error' as const,
              pluginId,
              detail: 'Capability check failed',
            };
          } finally {
            if (timer) clearTimeout(timer);
          }
        })(),
      );
    }
    const results = await Promise.all(providerTasks);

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
      try {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          return 'invalid';
        }
        const rawKey = entry.key;
        const rawAvailable = entry.available;
        const rawStatus = entry.status;
        if (typeof rawKey !== 'string' || !rawKey.trim()) {
          return 'invalid';
        }
        if (typeof rawAvailable !== 'boolean') {
          return 'invalid';
        }
        if (
          rawStatus !== undefined &&
          (typeof rawStatus !== 'string' || !VALID_CAPABILITY_STATUSES.has(rawStatus))
        ) {
          return 'invalid';
        }
        const entryKey = rawKey.trim();
        const normalized: VeritasPluginCapabilityEntry = {
          ...entry,
          key: entryKey,
          pluginId,
          available: rawAvailable,
        };
        const parsed: unknown = JSON.parse(JSON.stringify(normalized));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return 'invalid';
        }
        const parsedRecord = parsed as Record<string, unknown>;
        const parsedAvailable = parsedRecord['available'];
        const parsedStatus = parsedRecord['status'];
        if (typeof parsedAvailable !== 'boolean') {
          return 'invalid';
        }
        if (
          parsedStatus !== undefined &&
          (typeof parsedStatus !== 'string' || !VALID_CAPABILITY_STATUSES.has(parsedStatus))
        ) {
          return 'invalid';
        }
        const serialized: VeritasPluginCapabilityEntry = {
          ...parsedRecord,
          key: entryKey,
          pluginId,
          available: parsedAvailable,
        } as VeritasPluginCapabilityEntry;
        const mapKey = allocateUniqueKey(pluginMap, entryKey, `${pluginId}:${entryKey}`);
        pluginMap.set(mapKey, serialized);
        return 'ok';
      } catch (err) {
        this.logger.warn(
          `Capability entry for "${pluginId}" is not JSON-serializable: ${formatUnknownError(err)}`,
        );
        recordError(pluginId, 'Capability payload not JSON-serializable');
        return 'unserializable';
      }
    };

    for (const result of results) {
      if (result.kind === 'error') {
        recordError(result.pluginId, result.detail);
        continue;
      }

      let isArrayResult: boolean;
      try {
        isArrayResult = Array.isArray(result.raw);
      } catch (err) {
        this.logger.warn(
          `Capability result for "${result.pluginId}" failed during inspection: ${formatUnknownError(err)}`,
        );
        recordError(result.pluginId, 'Capability payload not JSON-serializable');
        continue;
      }

      if (isArrayResult) {
        const rawEntries = result.raw as VeritasPluginCapabilityEntry[];
        let rawLength: number;
        try {
          const candidateLength: unknown = rawEntries.length;
          if (
            typeof candidateLength !== 'number' ||
            !Number.isSafeInteger(candidateLength) ||
            candidateLength < 0
          ) {
            this.logger.warn(
              `Capability entry array for "${result.pluginId}" has an invalid length`,
            );
            recordError(result.pluginId, 'Capability payload not JSON-serializable');
            continue;
          }
          rawLength = candidateLength;
        } catch (err) {
          this.logger.warn(
            `Capability entry array for "${result.pluginId}" failed during inspection: ${formatUnknownError(err)}`,
          );
          recordError(result.pluginId, 'Capability payload not JSON-serializable');
          continue;
        }
        if (rawLength === 0) continue;
        let validCount = 0;
        let errorCount = 0;
        let invalidCount = 0;
        for (let i = 0; i < rawLength; i++) {
          let entry: VeritasPluginCapabilityEntry;
          try {
            entry = rawEntries[i] as VeritasPluginCapabilityEntry;
          } catch (err) {
            this.logger.warn(
              `Capability entry [${i}] for "${result.pluginId}" threw during access: ${formatUnknownError(err)}`,
            );
            recordError(result.pluginId, 'Capability payload not JSON-serializable');
            errorCount += 1;
            continue;
          }
          const outcome = serializeAndStore(result.pluginId, entry);
          if (outcome === 'ok') validCount += 1;
          else if (outcome === 'unserializable') errorCount += 1;
          else invalidCount += 1;
        }
        if (invalidCount > 0) {
          this.logger.warn(
            `Capability provider "${result.pluginId}" returned ${invalidCount} invalid capability entr${invalidCount === 1 ? 'y' : 'ies'}`,
          );
        }
        if (validCount === 0 && errorCount === 0) {
          recordError(result.pluginId, 'Capability check returned invalid entries');
        }
        continue;
      }

      const outcome = serializeAndStore(result.pluginId, result.raw as VeritasPluginCapabilityEntry);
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
    const sidecarNodes = this.sidecarIngest ? this.sidecarIngest.getNodeStatuses() : [];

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
      sidecarIngest: {
        available: sidecarNodes.length > 0,
        totalNodes: sidecarNodes.length,
        onlineNodes: sidecarNodes.filter((n) => n.status === 'online').length,
        nodes: sidecarNodes,
      },
      searchModes: ['topic', 'claim', 'person'],
      timeRangeFormats: ['<n>h', '<n>d', '<n>m', 'YYYY-MM-DD_YYYY-MM-DD'],
    };
  }
}
