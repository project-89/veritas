import type { VeritasPluginManifest } from '@veritas/shared/types';

export const netopsPluginManifest: VeritasPluginManifest = {
  id: 'veritas.plugin.netops',
  name: 'CYBINT / NetOps Pack',
  version: '0.1.0',
  kind: 'public-plugin',
  status: 'installed',
  capabilities: [
    'netops-ioda',
    'netops-cloudflare-radar',
    'netops-ripestat',
    'netops-infra-pivot',
  ],
  description:
    'Open network, outage, and BGP routing telemetry from IODA, Cloudflare Radar (optional token), RIPEstat, crt.sh, and RDAP.',
  ui: {
    slots: ['globe-layer'],
  },
  backend: {
    signalAdapters: ['IODA Outages', 'Cloudflare Radar', 'RIPEstat Country Routing'],
    evidenceAdapters: ['RIPEstat BGP Health', 'NetOps Infrastructure Pivot (RIPEstat + crt.sh + RDAP)'],
    capabilityProviders: ['netops-capabilities'],
  },
};
