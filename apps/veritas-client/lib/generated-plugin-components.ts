/* eslint-disable @nx/enforce-module-boundaries -- generated plugin imports are intentionally resolved from installed plugin packages */
import { AtlasPage as pluginRoute0_0 } from "@veritas/plugin-atlas";
import { AtlasInvestigationPanel as pluginInvestigationPanel0_0 } from "@veritas/plugin-atlas";
import { NetOpsGlobeLayer as pluginGlobeLayer1_0 } from "@veritas/plugin-netops";

import type { ComponentProps, ComponentType } from 'react';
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

export const GENERATED_PAGE_ROUTE_COMPONENTS = {
  ["/atlas"]: pluginRoute0_0,
} as {
  readonly ["/atlas"]?: ComponentType<ComponentProps<typeof pluginRoute0_0>>;
} & {
  readonly [route: string]: ComponentType<VeritasPluginFallbackPageProps> | undefined;
};

export const GENERATED_INVESTIGATION_PANEL_COMPONENTS: Record<string, ComponentType<GeneratedInvestigationPanelProps>> = {
  ["atlas-lenses"]: pluginInvestigationPanel0_0 as ComponentType<GeneratedInvestigationPanelProps>,
};

export const GENERATED_IDENTITY_PANEL_COMPONENTS: Record<string, ComponentType<GeneratedIdentityPanelProps>> = {

};

export const GENERATED_GLOBE_LAYER_COMPONENTS: Record<string, ComponentType<VeritasPluginGlobeLayerSlotProps>> = {
  ["netops-outages"]: pluginGlobeLayer1_0 as ComponentType<VeritasPluginGlobeLayerSlotProps>,
};

export const GENERATED_RESULTS_TAB_COMPONENTS: Record<string, ComponentType<VeritasPluginResultsTabSlotProps>> = {

};

export const GENERATED_EVIDENCE_RENDERER_COMPONENTS: Record<string, ComponentType<VeritasPluginEvidenceRendererSlotProps>> = {

};

export const GENERATED_SITREP_SECTION_COMPONENTS: Record<string, ComponentType<VeritasPluginSitRepSectionSlotProps>> = {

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
