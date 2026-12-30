import type { EvidenceAdapter, PluginSignalAdapterRegistration } from '@veritas/analysis';
import type {
  VeritasPluginCapabilityEntry,
  VeritasPluginCapabilityProvider,
} from '@veritas/shared/types';
import { CloudflareRadarSignalAdapter } from './cloudflare-radar.adapter';
import { InfraPivotEvidenceAdapter } from './infra-pivot.adapter';
import { IodaSignalAdapter } from './ioda.adapter';
import { NetOpsHttpClient } from './netops-http';
import { RipeStatEvidenceAdapter, RipeStatSignalAdapter } from './ripestat.adapter';

const PLUGIN_ID = 'veritas.plugin.netops';

const sharedHttp = new NetOpsHttpClient();

export const iodaSignalAdapter = new IodaSignalAdapter({
  http: sharedHttp,
  backgroundBackfill: true,
});
export const cloudflareRadarSignalAdapter = new CloudflareRadarSignalAdapter({ http: sharedHttp });
export const ripeStatSignalAdapter = new RipeStatSignalAdapter({ http: sharedHttp });
export const ripeStatEvidenceAdapter = new RipeStatEvidenceAdapter({ http: sharedHttp });
export const infraPivotEvidenceAdapter = new InfraPivotEvidenceAdapter({ http: sharedHttp });

export const NETOPS_SIGNAL_ADAPTERS: PluginSignalAdapterRegistration[] = [
  {
    pluginId: PLUGIN_ID,
    name: 'IODA Outages',
    kind: 'network',
    intervalMinutes: 15,
    initialDelayMs: 10_000,
    fetchTimeoutMs: 25_000,
    windowHours: 6,
    available: () => true,
    adapter: iodaSignalAdapter,
  },
  {
    pluginId: PLUGIN_ID,
    name: 'Cloudflare Radar',
    kind: 'network',
    intervalMinutes: 15,
    initialDelayMs: 20_000,
    fetchTimeoutMs: 25_000,
    windowHours: 24,
    available: () => cloudflareRadarSignalAdapter.isAvailable(),
    adapter: cloudflareRadarSignalAdapter,
  },
  {
    pluginId: PLUGIN_ID,
    name: 'RIPEstat Country Routing',
    kind: 'network',
    intervalMinutes: 30,
    initialDelayMs: 30_000,
    fetchTimeoutMs: 45_000,
    windowHours: 504,
    available: () => true,
    adapter: ripeStatSignalAdapter,
  },
];

export const NETOPS_EVIDENCE_ADAPTERS: EvidenceAdapter[] = [
  ripeStatEvidenceAdapter,
  infraPivotEvidenceAdapter,
];

function sanitizeCapabilityError(rawError: string | null | undefined, fallback: string): string {
  if (!rawError) return fallback;
  const lower = rawError.toLowerCase();
  if (lower.includes('cooldown') || lower.includes('429') || lower.includes('rate limit')) {
    return 'upstream rate-limited (cooldown active)';
  }
  if (lower.includes('timeout') || lower.includes('timed out') || lower.includes('aborted')) {
    return 'upstream request timed out';
  }
  if (/\b5\d\d\b/.test(lower)) {
    return 'upstream server error';
  }
  if (/\b4\d\d\b/.test(lower)) {
    return 'upstream request error';
  }
  if (
    lower.includes('validation') ||
    lower.includes('mismatch') ||
    lower.includes('invalid') ||
    lower.includes('unrecognized') ||
    lower.includes('empty') ||
    lower.includes('errorcode')
  ) {
    return 'upstream response validation error';
  }
  if (
    lower.includes('fetch') ||
    lower.includes('network') ||
    lower.includes('econn') ||
    lower.includes('enotfound')
  ) {
    return 'upstream network error';
  }
  return fallback;
}

export function buildNetOpsCapabilities(): VeritasPluginCapabilityEntry[] {
  const cfTokenSet = Boolean(process.env['CLOUDFLARE_RADAR_API_TOKEN']?.trim());
  const iodaHealth = iodaSignalAdapter.getHealth();
  const cfHealth = cloudflareRadarSignalAdapter.getHealth();
  const ripeSigHealth = ripeStatSignalAdapter.getHealth();
  const ripeEvHealth = ripeStatEvidenceAdapter.getHealth();
  const ripeDegraded = ripeSigHealth.degraded || ripeEvHealth.degraded;
  const ripeError = ripeSigHealth.lastError ?? ripeEvHealth.lastError;
  const pivotHealth = infraPivotEvidenceAdapter.getHealth();

  return [
    {
      pluginId: PLUGIN_ID,
      key: 'netops-ioda',
      available: true,
      source: 'IODA (Georgia Tech)',
      status: iodaHealth.degraded ? 'degraded' : 'live',
      detail: iodaHealth.degraded
        ? `IODA degraded: ${sanitizeCapabilityError(iodaHealth.lastError, 'recent fetch failed')}`
        : iodaHealth.unlocatedCount && iodaHealth.unlocatedCount > 0
          ? `Keyless regional and ASN outage alerts (${iodaHealth.unlocatedCount} unlocated active alert(s) omitted${iodaHealth.backfillPending ? ', ASN backfill in progress' : ''}).`
          : iodaHealth.backfillPending
            ? 'Keyless regional and ASN internet outage alerts (ASN backfill in progress).'
            : 'Keyless regional and ASN internet outage alerts.',
      ...(iodaHealth.unlocatedCount !== undefined || iodaHealth.backfillPending !== undefined
        ? {
            metadata: {
              ...(iodaHealth.unlocatedCount !== undefined
                ? { unlocatedCount: iodaHealth.unlocatedCount }
                : {}),
              ...(iodaHealth.backfillPending !== undefined
                ? { backfillPending: iodaHealth.backfillPending }
                : {}),
            },
          }
        : {}),
    },
    {
      pluginId: PLUGIN_ID,
      key: 'netops-cloudflare-radar',
      available: cfTokenSet,
      source: 'Cloudflare Radar',
      status: !cfTokenSet ? 'unavailable' : cfHealth.degraded ? 'degraded' : 'live',
      detail: !cfTokenSet
        ? 'Configure CLOUDFLARE_RADAR_API_TOKEN to enable Cloudflare Radar telemetry.'
        : cfHealth.degraded
          ? `Cloudflare Radar degraded: ${sanitizeCapabilityError(cfHealth.lastError, 'recent fetch failed')}`
          : 'Verified traffic anomalies and outage annotations enabled.',
      ...(cfTokenSet
        ? {}
        : {
            missingEnv: ['CLOUDFLARE_RADAR_API_TOKEN'],
            metadata: {
              globeLayer: {
                id: 'netops-cloudflare-radar',
                name: 'Cloudflare Radar Outages',
                kind: 'points',
                accentColor: '#FF9100',
                description: 'Cloudflare Radar verified traffic & outage annotations.',
              },
            },
          }),
    },
    {
      pluginId: PLUGIN_ID,
      key: 'netops-ripestat',
      available: true,
      source: 'RIPEstat (RIPE NCC)',
      status: ripeDegraded ? 'degraded' : 'live',
      detail: ripeDegraded
        ? `RIPEstat degraded: ${sanitizeCapabilityError(ripeError, 'recent fetch failed')}`
        : 'Keyless BGP routing visibility, prefixes, and country routing health.',
    },
    {
      pluginId: PLUGIN_ID,
      key: 'netops-infra-pivot',
      available: true,
      source: 'RIPEstat + crt.sh + RDAP',
      status: pivotHealth.degraded ? 'degraded' : 'live',
      detail: pivotHealth.degraded
        ? `InfraPivot degraded: ${sanitizeCapabilityError(pivotHealth.lastError, 'recent lookup degraded')}`
        : 'Keyless domain, IP, and ASN infrastructure pivot evidence.',
    },
  ];
}

export const NETOPS_CAPABILITY_PROVIDER: VeritasPluginCapabilityProvider = {
  pluginId: PLUGIN_ID,
  getCapabilities: () => buildNetOpsCapabilities(),
};

export * from '../manifest';
export * from './cloudflare-radar.adapter';
export * from './country-centroids';
export * from './infra-pivot.adapter';
export * from './ioda.adapter';
export * from './netops-http';
export * from './netops-validation';
export * from './ripestat.adapter';
