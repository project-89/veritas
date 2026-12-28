/* eslint-disable @nx/enforce-module-boundaries */
import { atlasPluginManifest as pluginManifest0 } from "../../../../../packages/atlas-plugin/src/manifest";
import { netopsPluginManifest as pluginManifest1 } from "../../../../../packages/netops-plugin/src/manifest";

import type { VeritasPluginManifest } from '@veritas/shared/types';

export const INSTALLED_PLUGIN_MANIFESTS: VeritasPluginManifest[] = [pluginManifest0, pluginManifest1];
