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

### Operational today

- `top-nav` (manifest `ui.navItems`)
- `page-route` (`client.routes` → `GENERATED_PAGE_ROUTE_COMPONENTS`; each route retains exact per-route `ComponentProps` checking alongside `VeritasPluginContext<typeof import('./api')>` and requires a Next.js App Router wrapper page at `apps/veritas-client/app/<route>/page.tsx` — today only `/atlas` has one)
- `investigation-panel` (`client.investigationPanels` → `GENERATED_INVESTIGATION_PANEL_COMPONENTS`)
- `identity-panel` (`client.identityPanels` → `GENERATED_IDENTITY_PANEL_COMPONENTS`)

### Registration infrastructure (reserved for upcoming waves)

The codegen pipeline generates typed registries for these slots, but core UI components do not yet render them:

- `globe-layer` (`client.globeLayers` → `GENERATED_GLOBE_LAYER_COMPONENTS`)
- `results-tab` (`client.resultsTabs` → `GENERATED_RESULTS_TAB_COMPONENTS`)
- `evidence-renderer` (`client.evidenceRenderers` → `GENERATED_EVIDENCE_RENDERER_COMPONENTS`)
- `sitrep-section` (`client.sitrepSections` → `GENERATED_SITREP_SECTION_COMPONENTS`)
- `dossier-panel` (manifest slot name only)
- `investigation-action` (manifest slot name only)
- `monitor-card-action` (manifest slot name only)

Examples:

- `ATLAS`
  - `top-nav`
  - `page-route`
  - `investigation-panel`
- `MAGI`
  - `identity-panel`

This keeps the UI stable and predictable while still making it extensible.

## Backend Slot Model

Plugins attach through compile-time generated arrays bound via NestJS `useValue` providers keyed by cross-bundle `Symbol.for(...)` tokens exported from `@veritas/shared/types`.

> **Important:** NestJS does not automatically merge duplicate token bindings. `useValue` expects constructed objects/arrays exported from `src/backend/index.ts`, and plugins must **not** re-bind any `PLUGIN_*` token inside `providersSymbol` (doing so overwrites the generated array for every other plugin).

### Operational today

- `controllersSymbol` → `GENERATED_PLUGIN_CONTROLLERS` (mounted in `AppModule.controllers`)
- `providersSymbol` → `GENERATED_PLUGIN_APP_PROVIDERS` (mounted in `AppModule.providers`)
- `signalAdaptersSymbol` → `PLUGIN_SIGNAL_ADAPTERS` (passed to `AnalysisModule.forRoot({ pluginSignalAdapters })` and polled by `GlobalEventAggregationService`):
  - Every registered adapter is scheduled unconditionally via recursive timeouts; `available()` is checked on each tick so adapters that come online after boot recover automatically without restarting the API. Malformed registrations (for example non-string names, lone surrogates, or missing `fetchSignals`) are logged and skipped at startup without blocking healthy adapters.
  - Each `fetchSignals()` call receives an `AbortSignal` (`params.signal`) and is bounded by `fetchTimeoutMs` (default `30000 ms`). On timeout, the signal is aborted, a warning is logged, any late result is discarded, and the next poll reschedules cleanly. On shutdown (`onModuleDestroy()`), active signals are aborted, pending timers are cleared, late results and shutdown errors are suppressed silently, and no further polls are scheduled. Adapters should honor `params.signal` or bound their own I/O so underlying requests do not stay open past `fetchTimeoutMs`.
  - Polling intervals are clamped to `[1, 35791]` minutes (default `30` when non-finite) to stay within Node.js's 32-bit timer ceiling, `initialDelayMs` is clamped to `[0, 2_147_483_647]` ms, and `windowHours` is clamped to `(0, 87600]` hours (default `6` when non-finite or non-positive). The effective cadence from the startup snapshot is reported in `GET /capabilities` under `signals`.
  - Event IDs from both the default normalizer and custom `normalize` hooks are unconditionally namespaced as `<encodeURIComponent(pluginId)>:<encodeURIComponent(registrationName)>:<rawId>` (with `#N` disambiguation if duplicate `(pluginId, registrationName)` registrations exist). Non-blank `rawId` values are preserved verbatim without trimming, and `metadata.pluginId` and `metadata.sourceEventId` are stamped authoritatively so independent plugins cannot collide or spoof identifiers (any conflicting defined incoming `metadata.sourceEventId`, string or non-string, is preserved under `metadata.pluginSourceEventId`).
  - The default normalizer requires finite numeric `metadata.coordinates.latitude` (`[-90, 90]`) and `metadata.coordinates.longitude` (`[-180, 180]`), maps `signal.domain` (`economic`/`market` → `economic`, `media` → `media`, else `political`) when `metadata.category` is absent, and clamps non-finite `magnitude` to `0` (`[0, 1]`). Signal and capability `metadata` must be JSON-serializable (`BigInt` / circular references are isolated per item and dropped or turned into `unavailable` entries). Signals failing validation or normalization are isolated per signal, dropped, and logged with a dropped count.
- `capabilityProviderSymbol` → `PLUGIN_CAPABILITY_PROVIDERS` (single provider or array, evaluated in parallel by `CapabilitiesController` with a `1500 ms` timeout per provider and merged into `GET /capabilities` under `plugins`). `plugins` and `signals` are populated independently: capability providers populate `plugins`, while signal adapter registrations populate `signals`.

### Registration infrastructure (reserved for upcoming waves)

These tokens are generated and bound in `AppModule`, but no core runtime service consumes them yet:

- `evidenceAdaptersSymbol` → `PLUGIN_EVIDENCE_ADAPTERS` (`ClaimVerificationService` still uses its built-in adapter list)
- `connectorsSymbol` → `PLUGIN_CONNECTORS`
- `mcpToolsSymbol` → `PLUGIN_MCP_TOOLS`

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

### New Plugin Package Checklist

1. Keep `client.*.entry` at `src/index.ts` and `backend.entry` at `src/backend/index.ts` (codegen rejects unsupported paths, duplicate plugin IDs, duplicate per-slot keys, reserved keys like `__proto__`, and unknown `plugin.json` keys).
2. Add package path aliases in:
   - `tsconfig.base.json`
   - `apps/api/tsconfig.json`
   - `apps/api/webpack.config.js`
3. For client UI routes, `apps/veritas-client/project.json` runs `next dev --webpack` and `next build --webpack` directly (resolving workspace aliases from `tsconfig.base.json`; no `next.config.ts` exists by default, and one is only needed if a plugin requires custom Next/webpack options). Add a Next.js App Router wrapper page (`apps/veritas-client/app/<route>/page.tsx`) for any `client.routes` entry (for example `/example` would 404 until its wrapper page exists).
4. Regenerate registries:
   - Run `pnpm plugins:sync` to include locally mounted `private-plugins/` alongside public `packages/`.
   - Run `node scripts/generate-plugin-registry.js --public-only` to reproduce the tracked public-repo baseline from `packages/` only.
   - Generated outputs:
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
