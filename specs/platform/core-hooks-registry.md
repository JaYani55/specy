# Core Hooks Registry

Central, dynamically updated registry of **all core hook targets** — the "empty
slots" the CMS core provides for plugins under the EUPL provider/implementer
model ([`../plugins/eupl-compliance.md`](../plugins/eupl-compliance.md)).

Implemented per plan [`../plans/core-hooks-registry.md`](../plans/core-hooks-registry.md);
change record [`../changes/2026-12-20-core-hooks-registry.md`](../changes/2026-12-20-core-hooks-registry.md).
The human-readable dispatch table lives in
[`../agents/plugin-hooks.md`](../agents/plugin-hooks.md) §2 and must stay
consistent with this registry.

> **Scope boundary:** this registry covers **imperative, build-time** hook
> targets only. Declarative UI mount slots and block primitives for Tier 1
> runtime plugins (coding agent / MCP) are tracked separately in the planned
> runtime UI catalog — see [`../plans/runtime-ui-catalog.md`](../plans/runtime-ui-catalog.md).
> The two registries are intentionally separate tables with separate access
> levels (`core_hooks` is super-admin-only and exposes internal source paths;
> the runtime catalog is tenant-safe via MCP).

---

## 1. Source of truth: annotated constants in code

Every core hook target is declared **exactly once** as an exported constant
preceded by a structured comment block:

```ts
/**
 * Core hook target: `queue.message`
 * Scope: api · Kind: observer · Status: wired
 * Dispatch: api/index.ts → queue() handler (one dispatch per message, error-isolated)
 * Context: QueueMessageHookContext — { message: unknown, env, ctx: ExecutionContext }
 *
 * Processes a Cloudflare Queues message. ...
 */
export const QUEUE_MESSAGE_HOOK = 'queue.message';
```

Protocol lines (parsed by `scripts/lib/core-hooks.mjs`; both spellings `Core hook target:` in core and `Hook target:` in plugin workspaces are accepted):

| Line | Required | Meaning |
|---|---|---|
| `Core hook target: \`<target>\`` / `Hook target: \`<target>\`` | ✅ | unique target identifier |
| `Scope: ui\|api · Kind: transform\|observer\|slot\|action · Status: wired\|unwired\|declared` | ✅ | classification (`Status` defaults to `wired`) |
| `Dispatch: <file(s)/collector>` | ✅ | where the provider invokes the hook — `—` for not-yet-wired targets |
| `Context: <Type> — <shape>` | optional | context type handed to handlers |
| `Provider: <id>` | optional | `core` (default for `src/`/`api/`) or the build-time plugin ID (default for `plugins/<dir>/`) |
| `Tiers: build_time, tier1_slot, tier1_action, tier2_bridge` | optional | runtime tiers (default `build_time`); runtime tiers require a `Schema:` line and a declarative `kind` |
| `Version: <semver>` | optional | `contract_version` (default `1.0.0`) — must be bumped on contract changes |
| `Schema: <path>` | optional | JSON Schema file (relative to the declaring file) → `contract_schema` jsonb; **required** for runtime-exposed targets |
| `Entitlement: <id>` | optional | `required_entitlement` (K10 gate, e.g. `paid_seat`) |
| `Deprecated: <marker>` | optional | `deprecated_since` |
| free text | recommended | description, rendered in the admin page |

Rules:

- The annotation block must be immediately followed by
  `export const <NAME> = '<target>';` with matching values.
- A target must be annotated **once** — duplicated constants carrying an
  already-registered value (e.g. UI-target mirrors in `api/lib/`) stay
  unannotated and are tolerated by the lint.
- Dispatch call sites **reference the constant, never a raw string literal**.

Constant homes: colocated with the dispatch module when one exists
(`defaultLandingService.ts`, `mcpHooks.ts`, …); targets dispatched from
several unrelated modules live in `src/lib/coreHookTargets.ts`.

`Status` mirrors the ✅/❌/⚠️ legend of plugin-hooks.md §2:

| Status | Meaning |
|---|---|
| `wired` | dispatched by core call sites |
| `unwired` | core collector exists, no call site |
| `declared` | declared by plugins (`hook_metadata`), no core definition/dispatch yet |

## 2. Database projection: `public.core_hooks`

Migration `202612200001_core_hooks.sql` (registered in
`scripts/lib/migration-order.mjs` before the repair-RPC tail entry):

| Column | Type | Notes |
|---|---|---|
| `target` | `VARCHAR(150) PK` | target identifier |
| `scope` | `ui` / `api` | CHECK-constrained |
| `kind` | `transform` / `observer` | CHECK-constrained |
| `status` | `wired` / `unwired` / `declared` | CHECK-constrained |
| `description` | `TEXT` | free text from the annotation |
| `dispatch_point` | `TEXT` | `Dispatch:` line |
| `context_type` | `TEXT` nullable | `Context:` line |
| `source_file` | `TEXT` | repo-relative file of the constant |
| `updated_at` | `TIMESTAMPTZ` | `set_current_timestamp_updated_at()` trigger |

RLS is **enabled without policies** — only the service role (Worker admin
client / PAT SQL channel) reads or writes. Consumption is read-only through
`GET /api/core-hooks` (`api/routes/coreHooks.ts`, super-admin only, mounted in
`api/index.ts`).

## 3. Tooling: `npm run hooks:sync`

`scripts/sync-core-hooks.mjs` over the parser in `scripts/lib/core-hooks.mjs`:

| Mode | Effect |
|---|---|
| *(default)* | **Backfill** — parse all annotated constants across the whole `src/` + `api/` trees and sync them into `public.core_hooks` **in one transaction**: idempotent upsert (`ON CONFLICT (target) DO UPDATE`) + `DELETE` of stale rows whose target no longer exists in code (renamed/retired hooks), so the registry tracks code exactly |
| `--check` | **Consistency check** — code ↔ database diff (missing rows, stale rows, field drift); exit 1 on drift, read-only |
| `--lint` | **Dispatch lint** — no database: rule violations exit 1 |

Lint rules (enforced over `src/` + `api/` **and** every `plugins/<dir>/{src,api}` tree — plugin files are read, never imported):

1. **dispatch-literal-unregistered** — every dispatched string literal
   (`getPluginHooks('…')`, `.target === '…'`) must be a registered target.
2. **wired-target-never-dispatched** — every `wired` target must be referenced
   at a dispatch site (constant or literal) outside its own declaration;
   comments don't count.
3. **hook-constant-unannotated** — every hook-shaped constant
   (`*_HOOK = 'dotted.target'`) must be annotated or carry an
   already-registered value.
4. **namespace-prefix-violation** — a plugin provider declaring a target
   without its `<slug>.` prefix, or core declaring a `<plugin>.*` target
   (strict namespace ownership; see
   [`../plans/hook-registry-runtime-tiers.md`](../plans/hook-registry-runtime-tiers.md)).
5. **runtime-contract-violation** — a runtime-tier target (`tier1_*` /
   `tier2_*`) that is not a declarative `slot`/`action` kind, or carries no
   JSON Schema contract.
6. **unsafe-schema** — a contract schema containing forbidden keys
   (`rawHtml`, `script`, `jwt`, `authorization`, `innerHTML`, `eval`) or
   exceeding the nesting-depth cap (12).

`--check` additionally enforces the **breaking-change guard**: a modified
`contract_schema` without a `contract_version` bump exits non-zero (existing
tenant Tier 1/2 plugins depend on stable contracts).

### Provider ownership & pruning

- `public.core_hooks.provider` (`'core'` or the plugin ID from
  `plugins/<dir>/plugin.json`) partitions the registry; plugin targets MUST be
  `<plugin>.*`-prefixed, core owns unprefixed / `core.*` targets.
- `runtime_tiers` (`text[]`), `contract_version`, `contract_schema` (jsonb),
  `required_entitlement`, `deprecated_since` extend the table additively
  (migration `202612200002_hook_registry_providers.sql`); a CHECK requires a
  JSON-object schema whenever tiers go beyond `build_time`.
- The backfill prunes stale rows **per provider** (`provider = ANY(<active
  providers>) AND target <> ALL(<parsed targets>)`) inside the sync
  transaction — syncing one plugin can never wipe another provider's rows.
  Uninstalled plugins must clean up their own rows (same discipline as
  migration claims).
- Dual-surface discovery (implemented): super-admins see everything on
  `/admin/ui-hooks`; tenant builders / the MCP coding agent get a sanitized
  manifest (`GET /api/runtime-hooks/manifest`, MCP tool
  `get_runtime_plugin_schema` — wired + runtime tiers only, tenant-enabled
  providers only, `source_file`/`dispatch_point` stripped). Runtime execution
  is core-owned: `<RuntimeSlot />` (frontend guardrail engine) and
  `POST /api/runtime-plugins/:installationId/hook-action` (action router,
  guards in `api/lib/runtimeActionGuards.ts`). See
  [`../plans/hook-registry-runtime-tiers.md`](../plans/hook-registry-runtime-tiers.md).

### Wiring

| Surface | Integration |
|---|---|
| `predev` / `prebuild` | `scripts/ensure-registry.mjs` runs the **lint** (no DB) and **aborts** on violations — same policy as binding-intent validation |
| `scripts/setup.mjs` | runs the **backfill** after the core-migration step (best-effort, non-fatal) |
| `npm run hooks:sync` | manual backfill / check / lint |

## 4. Adding a new core hook target

1. Declare the annotated constant (§1) in the dispatch module (or
   `src/lib/coreHookTargets.ts` for multi-site targets).
2. Dispatch it via `getPluginHooks(<CONST>, …)` / the API-scope filter using
   the constant — never a raw literal.
3. `npm run hooks:sync` (backfill) — or let the next setup run do it.
4. Update the §2 dispatch table in [`../agents/plugin-hooks.md`](../agents/plugin-hooks.md)
   (target, scope, kind, dispatch point, context shape, status).

The predev/prebuild lint rejects steps 1–2 violations before a commit can land.

## 5. Hook-driven plugin registries & backfill-script rules

Hook targets whose contributions materialize into a **database registry**
(currently `edgeDb.features` → `pluradash.edge_db_features`; the pattern is
open for future targets) follow the same maintenance discipline as
`public.core_hooks` itself:

1. **Declarative hook manifest.** The contributing plugin declares the target
   in `plugin.json → hook_metadata[]` with a structured payload for the
   registry (`edgeDbFeatures` for the Edge-DB registry: feature keys
   namespaced `<pluginId>.*`, category, German copy,
   default/locked/untick-warning, and the referenced bundled migration
   names). The runtime hook handler remains the **live source of truth** —
   the manifest is the build-time projection the backfill reads without
   executing plugin code.

2. **Backfill script wired into the hook management tool.** Every
   hook-driven registry must have a backfill integrated into
   `npm run hooks:sync` (see `scripts/lib/edge-db-feature-backfill.mjs`) —
   not just runtime-lazy materialization. Current implementation: on `sync`,
   after the `core_hooks` backfill, each plugin manifest's declarations are
   resolved (migration SQL read from the plugin's bundled migrations folder)
   and upserted into the registry with **per-provider pruning** (the whole
   provider's rows are rebuilt — same ownership discipline as the hook
   registry itself). Fail-closed on malformed declarations or missing
   referenced migration files (plugin-referenced errors).

3. **Graceful degradation (mandatory).** When the registry's table does not
   exist yet — the plugin migrations have not been applied — the backfill
   **skips with a warning** (`42P01` / `PGRST205` detection) and never fails
   the whole `hooks:sync` run or leaves partial rows behind. The warning
   tells the operator to apply the missing migrations first and re-run.

4. **Runtime surfaces degrade the same way.** Routes serving registry-backed
   data must detect missing tables and fail **gracefully** (503 + actionable
   German guidance, `missingMigrations` flag) instead of silently falling
   back to a misleading feature-unavailable state; the UI surfaces the same
   hint as a banner + tooltip ("apply missing migrations first").

5. **No dual-source drift.** The lint (predev/prebuild, `hooks:sync --lint`)
   covers hook-target consistency; registry payload changes (feature keys,
   referenced migration names) must be updated in BOTH the runtime handler
   and the manifest declaration in the same change — the change record must
   state so. `hooks:sync --check` reports registry drift.
