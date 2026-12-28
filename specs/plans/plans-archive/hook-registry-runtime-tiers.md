# Plan: Hook Registry — Provider Ownership, Runtime Tiers & Safe Dispatch

**Status:** **implemented (dev) 2026-12-20** — Phases 1–3 in core, Phase 4 pilot in the PluraDash plugin workspace (gitignored, separate repository)
**Supersedes:** [`runtime-ui-catalog.md`](runtime-ui-catalog.md) (sibling-table
approach replaced by extending `public.core_hooks` with provider + tier +
contract columns — one authoritative registry table)
**Builds on:** [`core-hooks-registry.md`](../platform/core-hooks-registry.md) —
**implemented 2026-12-20** — annotated constants, `public.core_hooks`,
`npm run hooks:sync`, predev/prebuild dispatch lint.

---

## 1. Core Architectural Principles

1. **Strict namespace ownership.** Core owns unprefixed / `core.*` targets. A
   build-time plugin with ID `<plugin>` (e.g. `pluradash`) may only declare
   targets prefixed `<plugin>.*` (e.g. `pluradash.organization.overview.slot`,
   `pluradash.wallet.summary`). No plugin can register, shadow or overwrite
   another provider's targets. Enforced by the build lint (§3) — violations
   abort `predev`/`prebuild`.
2. **Explicit tier separation.** Imperative TypeScript hooks
   (`transform` / `observer`) stay **build-time only**. Only targets explicitly
   marked `tier1_slot`, `tier1_action` or `tier2_bridge` — and backed by a
   strict JSON Schema — are exposed to runtime builders and the MCP coding
   agent.
3. **Fail-closed tenant filtering.** If a tenant disables (or lacks access to)
   a build-time plugin, all runtime hooks owned by that provider vanish from
   its MCP manifest and return 404 / no-op at runtime — even if a Tier 1/2
   plugin still references them.
4. **Zero authority elevation (K9 / K10).** A runtime-exposed build-time hook
   can never broaden permissions beyond the calling user's active
   (`tenant_id`, `tenant_roles`) and paid-seat entitlements.

## 2. Database Registry Schema (extending `public.core_hooks`)

`202612200001_core_hooks.sql` stays intact; additive migration
`202612200002_hook_registry_providers.sql`:

- `provider text NOT NULL DEFAULT 'core'` — `core` or the plugin ID.
- `runtime_tiers text[] NOT NULL DEFAULT ARRAY['build_time']` — subset of
  `{ build_time, tier1_slot, tier1_action, tier2_bridge }` (CHECK).
- `contract_version text NOT NULL DEFAULT '1.0.0'`.
- `contract_schema jsonb NULL` — required (and must be a JSON object) whenever
  the target is exposed beyond `build_time` (CHECK).
- `required_entitlement text NULL` — e.g. `'paid_seat'`.
- `deprecated_since text NULL`.
- `kind` CHECK extended with `slot` and `action` (declarative kinds).
- Partial index `idx_core_hooks_provider_runtime ON (provider, status) WHERE
  NOT (runtime_tiers = ARRAY['build_time'])` for the runtime-manifest query.

Idempotency: `ADD COLUMN IF NOT EXISTS`; constraint additions wrapped in
`DO $$ … EXCEPTION WHEN duplicate_object THEN NULL $$` blocks (Postgres has no
`ADD CONSTRAINT IF NOT EXISTS`).

**Per-provider sync isolation:** during `hooks:sync`, pruning runs strictly
scoped to the providers present in the current build —
`DELETE … WHERE provider = ANY(<active providers>) AND target <> ALL(<parsed targets>)`
inside the same transaction — so syncing one plugin can never wipe another
provider's rows. RLS stays locked (service-role only).

## 3. Build-Time Discovery & Safety Linting

Core discovers plugin-provided hooks automatically by scanning `plugins/*/`
(without importing plugin internals into core's source tree). Plugins declare
runtime-exposed slots/actions with the same colocated JSDoc protocol plus a
companion JSON Schema file:

```ts
// plugins/pluradash/src/hooks/organizationSlots.ts
/**
 * Hook target: `pluradash.organization.overview.slot`
 * Provider: pluradash · Scope: ui · Kind: slot · Status: wired
 * Tiers: tier1_slot, tier2_bridge · Version: 1.0.0
 * Dispatch: plugins/pluradash/src/pages/OrganizationPage.tsx → <RuntimeSlot />
 * Schema: ./schemas/organizationOverviewSlot.schema.json
 *
 * Renders tenant-configured dashboard blocks inside the Organization overview page.
 */
export const PLURADASH_ORG_OVERVIEW_SLOT = 'pluradash.organization.overview.slot';
```

Mandatory lint gates in `ensure-registry.mjs` (build aborts on failure):

| # | Check | What it prevents |
|---|---|---|
| 1 | **Namespace prefix** | Plugin `<slug>` declaring a target without the `<slug>.` prefix (blocks core/cross-plugin hijacking); conversely core declaring a `<plugin>.*` target |
| 2 | **Dispatch-site verification** | Target marked `wired` has no dispatch site inside its own provider directory (dead/ghost hooks) |
| 3 | **Runtime contract** | A `tier1_*`/`tier2_*` target lacks a valid JSON Schema, or exposes an imperative `transform`/`observer` callback to runtime builders |
| 4 | **Safe-schema** | JSON Schema containing forbidden keys (`rawHtml`, `script`, `jwt`, `authorization`, …) or unbounded nesting (depth cap) |
| 5 | **Breaking-change guard** | Modifying required fields in `contract_schema` without bumping `contract_version` fails CI (protects existing tenant Tier 1/2 plugins) — checked in `hooks:sync --check` against the DB row |

## 4. Runtime Enforcement Architecture (Phases 2–3, planned)

Build-time plugins never roll their own runtime execution loop. Core provides
two shared dispatch primitives:

- **`<RuntimeSlot target context />` (React guardrail engine)** —
  1. verify active session is root scope (`sub_tenant_id == null`);
  2. filter tenant runtime-plugin enablement + role membership;
  3. **strip context to only the fields declared in the target's
     `contract_schema`** (explicit whitelisting — a developer passing a broad
     React state object leaks nothing);
  4. render Tier 1 declarative blocks or the Tier 2 sandboxed iframe bridge;
  5. isolate every mount in a React ErrorBoundary with render budget
     (e.g. max 6 widgets per slot).
- **`POST /api/runtime-plugins/:installationId/hook-action` (action router)** —
  1. require `specy-console` + root scope;
  2. verify `installation.enabled` + caller passes `allowed_roles`;
  3. verify the provider plugin is enabled for the caller's tenant
     (fail-closed tenant filtering);
  4. **manifest allowlisting** — target must be in
     `installation.manifest.declared_actions` (least privilege; admin sees the
     requested capabilities before activating);
  5. validate `input` against `contract_schema`;
  6. enforce entitlement gate (K10) + per-tenant quota;
  7. invoke the registered handler with a **user-scoped RLS client** +
     timeout (5 s); admin-client use must follow the documented
     `service_role` rule (explicit `tenantId`/`actorUserId`, audited).

## 5. Dual-Surface Discovery

| Surface | Route / Tool | Who | Returns |
|---|---|---|---|
| Platform registry (existing) | `GET /api/core-hooks` → `/admin/ui-hooks` | super-admin | All providers, all tiers, status, `source_file`, `dispatch_point` |
| Tenant builder manifest (new) | `GET /api/runtime-hooks/manifest` & MCP `get_runtime_plugin_schema` | tenant admin / pinned workspace coding agent (root scope) | Only `status = 'wired'`, only `tier1_*`/`tier2_*` tiers, only `provider = 'core'` **or** providers enabled for the tenant; `source_file`/`dispatch_point` stripped |

Because the MCP response is computed dynamically from `public.core_hooks`
joined against the tenant's enabled build-time plugins, the Specy coding agent
adapts its available UI slots and actions per customer workspace with zero
manual prompt maintenance. (Replaces the separate `runtime_ui_catalog` table
idea — one authoritative table, two sanitized projections.)

## 6. Rollout Sequence

| Phase | Scope | Status |
|---|---|---|
| **1. Registry & linter upgrade** | Additive migration; extend `scripts/lib/core-hooks.mjs` to scan `plugins/*/` with namespace + contract + safe-schema linting; per-provider pruning in `hooks:sync`; breaking-change guard in `--check` | **implemented (dev) 2026-12-20** |
| **2. Core dispatch primitives** | `<RuntimeSlot />` (React) + `registerRuntimeAction()` + `POST /api/runtime-plugins/:id/hook-action` (Hono) with full guard/boundary tests | **implemented (dev) 2026-12-20** — `src/components/runtime/RuntimeSlot.tsx`, `api/lib/runtimeActionHooks.ts` (`runtime.action.invoke` target + `invokeRuntimeActionWithTimeout`), `api/routes/runtimeActions.ts`, guards in `api/lib/runtimeActionGuards.ts`, tenant enablement + audit ledger migration `202612200003_tenant_runtime_plugins.sql` |
| **3. Tenant-filtered manifest & MCP tool** | `GET /api/runtime-hooks/manifest` + `get_runtime_plugin_schema` MCP tool (joined with tenant plugin visibility) | **implemented (dev) 2026-12-20** — shared builder `api/lib/runtimeManifest.ts` (`filterRuntimeManifest`), route `api/routes/runtimeHooks.ts`, MCP tool registered + added to `AUTHENTICATED_MCP_TOOLS` |
| **4. Pilot in PluraDash** | Annotate 1 UI slot (`pluradash.organization.overview.slot`) + 1 read-only action (`pluradash.wallet.summary`) in the PluraDash repo (separate repository) to verify end-to-end linting, tenant toggle isolation, agent discovery | **implemented (dev) 2026-12-20** in the local plugin workspace (gitignored — plugin-repo ownership per AGENTS.md §4): `plugins/pluradash/src/hooks/organizationSlots.ts` + schemas, `<RuntimeSlot />` mount in `OrganizationPage.tsx`, `runtime.action.invoke` handler in `plugins/pluradash/api/storageHooks.ts` |
| **2. Core dispatch primitives** | `<RuntimeSlot />` (React) + `registerRuntimeAction()` + `POST /api/runtime-plugins/:id/hook-action` (Hono) with full guard/boundary tests | planned |
| **3. Tenant-filtered manifest & MCP tool** | `GET /api/runtime-hooks/manifest` + `get_runtime_plugin_schema` MCP tool (joined with tenant plugin visibility) | planned |
| **4. Pilot in PluraDash** | Annotate 1 UI slot (`pluradash.organization.overview.slot`) + 1 read-only action (`pluradash.wallet.summary`) in the PluraDash repo (separate repository) to verify end-to-end linting, tenant toggle isolation, agent discovery | planned — plugin-repo work, out of this repository |

## 7. Implementation notes (as-built)

- The core block primitives for Tier 1 rendering (`kpi_card`, `data_table`,
  `chart`, `schema_form`) live in `src/lib/runtimeBlocks.ts` with strict
  props schemas validated by the shared JSON-Schema-subset validator
  (`src/lib/jsonSchemaValidate.ts` — one implementation used by BOTH the
  action router and the block registry, no drift).
- `schema_form` submits through the runtime action router — Tier 1 forms are
  therefore bound to declared Tier 1 actions, never free-form writes.
- Tier 2 rendering is a sandboxed iframe (`sandbox="allow-scripts"`) receiving
  ONLY the whitelisted context via postMessage.
- Entitlement gate: `required_entitlement` is checked against the verified
  session's `entitlements` JWT claim; sessions without the claim are denied
  (fail-closed). The pilot action deliberately declares no entitlement.
- Quota: `daily_action_quota` per installation, enforced against the
  `runtime_action_log` ledger (UTC day), which doubles as the audit trail.
- Plugin-side docs for the pilot belong to the PluraDash repository.
