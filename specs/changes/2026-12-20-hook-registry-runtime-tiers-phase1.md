# 2026-12-20 — Hook Registry: Provider Ownership & Runtime Tiers (Phase 1)

Plan: [`specs/plans/hook-registry-runtime-tiers.md`](../plans/hook-registry-runtime-tiers.md)
(supersedes [`runtime-ui-catalog.md`](../plans/runtime-ui-catalog.md)) ·
Builds on: [`../platform/core-hooks-registry.md`](../platform/core-hooks-registry.md)

## Summary

Phase 1 of the runtime-tier rollout — **Registry & Linter Upgrade** — turns
`public.core_hooks` into the single authoritative registry across providers
and tiers, and teaches the build pipeline to discover and police
plugin-provided hooks:

1. **Additive migration** `202612200002_hook_registry_providers.sql`:
   `provider` (default `'core'`), `runtime_tiers text[]` (default
   `['build_time']`, CHECK against the four valid tiers), `contract_version`,
   `contract_schema jsonb` (CHECK: required JSON object whenever tiers go
   beyond `build_time`), `required_entitlement`, `deprecated_since`; `kind`
   CHECK extended with `slot`/`action`; partial index
   `idx_core_hooks_provider_runtime` for the runtime-manifest query path.
2. **Plugin discovery without imports** — `scripts/lib/core-hooks.mjs` now
   scans every `plugins/<dir>/{src,api}` tree (files read, never imported;
   provider slug from `plugin.json`). The plugin annotation protocol accepts
   `Hook target:` with `Provider:`/`Tiers:`/`Version:`/`Schema:`/
   `Entitlement:`/`Deprecated:` lines, including multiple fields per line
   separated by `·`; the `Schema:` JSON file is loaded into the registry row.
3. **New build-aborting lint gates** in `ensure-registry.mjs` (predev/
   prebuild):
   - *namespace-prefix-violation* — plugin targets must be `<plugin>.*`-prefixed; core must never declare a `<plugin>.*` target;
   - *wired-target-never-dispatched* (now provider-scoped) — a wired plugin target must be dispatched inside its own provider tree, not another provider's;
   - *runtime-contract-violation* — `tier1_*`/`tier2_*` targets must be declarative `slot`/`action` kinds AND carry a JSON Schema;
   - *unsafe-schema* — forbidden executable-content keys (`rawHtml`, `script`, `jwt`, `authorization`, `innerHTML`, `eval`) and a nesting-depth cap (12) in contract schemas.
4. **Per-provider sync pruning** — the `hooks:sync` backfill transaction now
   prunes with `provider = ANY(<active providers>) AND target <> ALL(<parsed
   targets>)`; syncing one plugin can never wipe another provider's rows.
5. **Breaking-change guard** — `hooks:sync --check` fails when a
   `contract_schema` changes while `contract_version` stays equal
   (key-order-insensitive semantic JSON comparison) — protects existing
   tenant Tier 1/2 plugins.
6. **Registry surface** — `GET /api/core-hooks` and `/admin/ui-hooks` expose
   provider, runtime tiers, contract version/schema/entitlement/deprecation
   (super-admin platform view; the sanitized tenant/MCP manifest is Phase 3).

## Files Added

| File | Purpose |
|---|---|
| `migrations/202612200002_hook_registry_providers.sql` | additive provider/tier/contract columns + CHECKs + partial index |
| `specs/plans/hook-registry-runtime-tiers.md` | full plan (supersedes `runtime-ui-catalog.md`) |
| `specs/changes/2026-12-20-hook-registry-runtime-tiers-phase1.md` | this record |

## Files Changed

| File | Change |
|---|---|
| `scripts/lib/core-hooks.mjs` | plugin workspace scanner; annotation protocol (Provider/Tiers/Version/Schema/Entitlement/Deprecated, `·`-separated segments, `slot`/`action` kinds); namespace/runtime-contract/safe-schema lint rules; provider-scoped dispatch verification; provider-aware upsert + per-provider pruning SQL; semantic diff incl. new columns; `detectBreakingContractChanges()` |
| `scripts/sync-core-hooks.mjs` | scans `src/ + api/ + plugins/*`; check mode reads new columns and enforces the breaking-change guard; provider-aware backfill |
| `scripts/ensure-registry.mjs` | predev/prebuild lint now covers the plugin workspace and the new gates |
| `scripts/lib/migration-order.mjs` | `202612200002_hook_registry_providers.sql` registered |
| `api/routes/coreHooks.ts` | projects `provider`, `runtimeTiers`, `contractVersion`, `contractSchema`, `requiredEntitlement`, `deprecatedSince` |
| `src/services/coreHooksService.ts` | record type extended (`slot`/`action` kinds, tier/contract fields) |
| `src/pages/VerwaltungUiHooks.tsx` | provider badge, runtime-tier badges, contract details (version/schema/entitlement/deprecation) |
| `AGENTS.md` | "Hook Registry — Provider Ownership & Runtime Tiers" rule block |
| `specs/platform/core-hooks-registry.md` | protocol table (new annotation lines), lint rules 4–6, provider/pruning section, scope boundary |
| `specs/plans/README.md`, `specs/plans/runtime-ui-catalog.md` | supersession markers |
| `tests/coreHooksRegistry.test.mjs`, `tests/ui/verwaltungUiHooks.test.tsx` | updated + new coverage (see below) |

## Impact Analysis

**Database:** additive only — new nullable/defaulted columns, constraint
re-creations wrapped in `IF NOT EXISTS`/`DROP CONSTRAINT IF EXISTS` +
re-`ADD` (idempotent), one partial index. Existing rows keep
`provider='core'`, `runtime_tiers=['build_time']`, `contract_version='1.0.0'`
and satisfy all new CHECKs. No existing table or policy touched.

**Runtime:** none on the hot path. Hook dispatch semantics unchanged; the new
columns are metadata only until Phases 2–3 ship dispatch primitives. The
registry read endpoint gains fields (super-admin only).

**API surface:** `GET /api/core-hooks` response extended (additive). No
existing endpoint changed; the tenant builder manifest
(`GET /api/runtime-hooks/manifest`, `get_runtime_plugin_schema`) is Phase 3.

**Build/CI:** predev/prebuild lint now also scans `plugins/*/` — plugin-repo
annotation violations (bad namespace, ghost wired targets, runtime tiers
without schema, unsafe schemas) abort core builds. A plugin workspace without
annotations parses to zero plugin definitions and passes.

**Behavior contracts locked by tests:** namespace ownership (both
directions), provider-scoped dispatch verification (core dispatch does not
satisfy a plugin's wired claim), runtime contract requirements, safe-schema
(forbidden keys + depth cap), breaking-change guard, per-provider pruning
scope (an uninstalled plugin's rows are never pruned by core sync), and the
`·`-separated plugin annotation protocol.

## Open (Phases 2–4, per plan §6)

`<RuntimeSlot />` + `registerRuntimeAction()` + runtime action router
(Phase 2); tenant-filtered manifest + `get_runtime_plugin_schema` MCP tool
(Phase 3); PluraDash pilot annotations (Phase 4 — plugin repository).

**Update (same day):** Phases 2–4 landed — see
[`2026-12-20-runtime-dispatch-primitives.md`](2026-12-20-runtime-dispatch-primitives.md).
