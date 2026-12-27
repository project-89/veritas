# Veritas Plugin Architecture

## Goal

Move Veritas to an open-core architecture where:

- the core investigation platform remains public
- optional capabilities can be packaged as first-party plugins
- sensitive capabilities such as `MAGI` can live in private packages outside the public repo
- the UI renders plugin contributions through explicit slots instead of hardcoded feature branches

This is not a marketplace design. It is an internal first-party plugin system for public and private Veritas modules.

## Design Principles

1. Core owns the investigation platform.
2. Plugins own optional intelligence capabilities.
3. A plugin can contribute backend behavior, UI surfaces, or both.
4. UI contributions must target explicit slots.
5. Sensitive features are kept private by keeping implementation code out of the public repo.
6. Entitlements still matter, but they are not the secrecy boundary for open source.

## What Stays Core

These should remain part of the public core:

- investigations, scans, and jobs
- evidence seeds and evidence persistence
- actors, entities, narratives, timelines, and dossiers
- base ingestion infrastructure
- base analysis orchestration
- world event infrastructure
- plugin manifest types
- plugin registry and loader
- frontend plugin slots and capability plumbing

If removing a feature makes Veritas stop functioning as an investigation platform, it likely belongs in core.

## What Becomes Plugins

A feature should become a plugin when it is:

- optional
- sensitive
- domain-specific
- independently evolvable
- expensive enough to justify modular ownership

Examples:

- Private plugins
  - MAGI Profiles
  - high-risk behavioral or social-engineering analysis
  - private operator workflows
- Public first-party plugins
  - ATLAS Lenses
  - advanced on-chain correlation
  - domain-specific claim packs
  - specialized connector packs
  - specialized visualizations

## Plugin Contract

Each plugin should declare a manifest with:

- `id`
- `name`
- `version`
- `kind`
  - `core`
  - `public-plugin`
  - `private-plugin`
- `status`
  - `installed`
  - `not-installed`
  - `disabled`
- `capabilities`
- backend contribution metadata
- frontend contribution metadata
- extension slots it uses

The manifest is metadata only. It does not itself load code. The runtime loader uses the manifest to decide what to wire.

## UI Slot Model

Plugins do not inject arbitrary UI. They contribute to named slots.

Supported slot set:

- `top-nav`
- `page-route` (props typed via `VeritasPluginContext<TApi>`)
- `results-tab` (`client.resultsTabs`)
- `investigation-panel` (`client.investigationPanels`)
- `identity-panel` (`client.identityPanels`)
- `dossier-panel`
- `investigation-action`
- `monitor-card-action`
- `globe-layer` (`client.globeLayers`)
- `evidence-renderer` (`client.evidenceRenderers`)
- `sitrep-section` (`client.sitrepSections`)

Examples:

- `ATLAS`
  - `top-nav`
  - `page-route`
  - `investigation-panel`
- `MAGI`
  - `identity-panel`

This keeps the UI stable and predictable while still making it extensible.

## Backend Slot Model

Plugins attach through compile-time generated arrays wired to NestJS DI multi-provider tokens (`Symbol.for(...)` in `@veritas/shared/types`):

- `controllersSymbol` → `GENERATED_PLUGIN_CONTROLLERS`
- `providersSymbol` → `GENERATED_PLUGIN_APP_PROVIDERS`
- `signalAdaptersSymbol` → `PLUGIN_SIGNAL_ADAPTERS` (`GlobalEventAggregationService`)
- `evidenceAdaptersSymbol` → `PLUGIN_EVIDENCE_ADAPTERS`
- `connectorsSymbol` → `PLUGIN_CONNECTORS`
- `mcpToolsSymbol` → `PLUGIN_MCP_TOOLS`
- `capabilityProviderSymbol` → `PLUGIN_CAPABILITY_PROVIDERS` (single provider or array, merged dynamically into `GET /capabilities` under `plugins` and reflected in `signals`)

The core should not special-case plugin features once they are extracted.

### Example `plugin.json`

```json
{
  "id": "veritas.plugin.example-int",
  "manifest": {
    "entry": "src/manifest.ts",
    "symbol": "exampleIntManifest"
  },
  "client": {
    "routes": [{ "path": "/example", "entry": "src/index.ts", "symbol": "ExamplePage" }],
    "globeLayers": [{ "id": "example-layer", "entry": "src/index.ts", "symbol": "ExampleGlobeLayer" }],
    "resultsTabs": [{ "id": "example-tab", "entry": "src/index.ts", "symbol": "ExampleResultsTab" }],
    "evidenceRenderers": [{ "id": "example-seed", "entry": "src/index.ts", "symbol": "ExampleEvidenceRenderer" }],
    "sitrepSections": [{ "id": "example-sitrep", "entry": "src/index.ts", "symbol": "ExampleSitRepSection" }]
  },
  "backend": {
    "entry": "src/backend/index.ts",
    "controllersSymbol": "EXAMPLE_CONTROLLERS",
    "providersSymbol": "EXAMPLE_PROVIDERS",
    "signalAdaptersSymbol": "EXAMPLE_SIGNAL_ADAPTERS",
    "evidenceAdaptersSymbol": "EXAMPLE_EVIDENCE_ADAPTERS",
    "connectorsSymbol": "EXAMPLE_CONNECTORS",
    "mcpToolsSymbol": "EXAMPLE_MCP_TOOLS",
    "capabilityProviderSymbol": "EXAMPLE_CAPABILITY_PROVIDER"
  }
}
```

Run `pnpm plugins:sync` after adding or updating a plugin manifest to regenerate:
- `libs/shared/src/lib/plugins/generated-plugin-manifests.ts`
- `apps/veritas-client/lib/generated-plugin-components.ts`
- `apps/api/src/app/generated-plugin-backend.ts`

## Packaging Model

### Phase 1

Use compile-time package plugins:

- public plugins can live in this monorepo
- private plugins live in separate private repos or private packages
- the app imports installed plugin packages during build/bootstrap

This is simpler and safer than remote runtime code loading.

### Phase 2

If needed later, add plugin discovery from installed packages or a plugin directory. Do not start there.

## Proposed Repo Boundary

### Public core repo

- plugin types
- plugin registry interfaces
- plugin loader
- core UI slot system
- core investigation platform
- public plugins like `ATLAS`

### Private MAGI plugin repo

- MAGI routes
- MAGI services
- MAGI UI panel
- MAGI-specific actions
- any private prompts, heuristics, or policy logic

The public repo may reference the `magi` slot, but it must not include the implementation if the feature is meant to stay private.

## Extraction Order

### Step 1

Introduce:

- typed manifest contract
- shared registry
- backend manifest endpoint
- frontend slot consumption

### Step 2

Convert `ATLAS` into the first public plugin-style module:

- contributes nav item
- contributes route
- contributes investigation actions

### Step 3

Extract `MAGI` from core:

- remove hardwired MAGI UI from identity dossier
- move MAGI controller/service into a private plugin package
- keep only core extension points in public repo

### Step 4

Evaluate additional candidates:

- on-chain correlation
- specialized source packs
- region/domain packs

## Why This Is Better Than Feature Flags

For an open-source repo, feature flags do not protect sensitive code. A self-hoster can turn them back on.

A private plugin boundary works because:

- the public repo contains extension points, not the sensitive implementation
- private functionality only exists where the private package is installed

## Near-Term Deliverables

The first scaffold in core should include:

1. plugin manifest types
2. shared plugin registry
3. backend endpoint exposing installed manifests
4. frontend consumption of plugin nav contributions
5. explicit slot names for future panel/action extraction

That is enough to begin extracting `ATLAS` publicly and `MAGI` privately.
