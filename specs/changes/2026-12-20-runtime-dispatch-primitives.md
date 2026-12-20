# 2026-12-20 — Runtime Dispatch Primitives (Phases 2–4)

Plan: [`specs/plans/hook-registry-runtime-tiers.md`](../plans/hook-registry-runtime-tiers.md) ·
Builds on: [`2026-12-20-hook-registry-runtime-tiers-phase1.md`](2026-12-20-hook-registry-runtime-tiers-phase1.md)

## Summary

Phases 2–4 of the runtime-tier rollout: core-owned runtime execution
primitives, the tenant/MCP discovery surface, and the end-to-end PluraDash
pilot.

**Phase 2 — Core dispatch primitives**

- Migration `202612200003_tenant_runtime_plugins.sql`:
  `tenant_runtime_plugins` (per-tenant runtime plugin INSTALLATIONS keyed on
  `(tenant_id, plugin_slug)` — see Design fixes below — with enablement,
  least-privilege manifest `declared_slots` / `declared_actions` /
  `slot_config`, `allowed_roles`, `daily_action_quota`) and `runtime_action_log`
  (audit + quota ledger). RLS enabled, no policies — service-role only.
- New core hook target **`runtime.action.invoke`** (api, transform, chain
  breaks on `handled`) in `api/lib/runtimeActionHooks.ts` with a hard 5s
  dispatch timeout — the single imperative entry point through which a
  build-time plugin executes a tenant-invokable runtime action.
- **`POST /api/runtime-plugins/:installationId/hook-action`**
  (`api/routes/runtimeActions.ts`) — the Core Runtime Action Router with the
  full fail-closed boundary chain (pure logic in
  `api/lib/runtimeActionGuards.ts`): root scope (K9) → installation
  enabled/tenant-owned (else 404) → role gate → namespace ownership +
  manifest allowlist (least privilege, else 404) → wired runtime-action
  contract (else 404) → entitlement gate (K10) → JSON-Schema input
  validation → daily quota → dispatch with user-scoped RLS client + timeout →
  audited in `runtime_action_log`.
- **`<RuntimeSlot />`** (`src/components/runtime/RuntimeSlot.tsx`) — the only
  way build-time plugins mount runtime content: fail-closed manifest gating,
  recursive context whitelisting against the slot's `contract_schema`
  (`src/lib/runtimeSchema.ts`), Tier 1 block rendering validated against the
  core block registry (`src/lib/runtimeBlocks.ts`: `kpi_card`, `data_table`,
  `chart`, `schema_form` — forms submit through the action router), Tier 2
  sandboxed iframe bridge receiving only the whitelisted context, and an
  ErrorBoundary + per-slot render budget.

**Phase 3 — Tenant-filtered manifest & MCP tool**

- `GET /api/runtime-hooks/manifest` (`api/routes/runtimeHooks.ts`) and the
  authenticated MCP tool **`get_runtime_plugin_schema`**
  (`api/routes/mcp.ts`, added to `AUTHENTICATED_MCP_TOOLS`) share one
  builder — `api/lib/runtimeManifest.ts` (`filterRuntimeManifest`): only
  wired runtime-tier targets, only core or tenant-enabled providers,
  role-gated per installation, only manifest-declared targets, internal
  `source_file`/`dispatch_point` stripped. Fail-closed: root scope required;
  without enabled installations the manifest is empty.

**Phase 4 — PluraDash pilot** (plugin workspace, gitignored — plugin-repo
ownership per AGENTS.md §4)

- `plugins/pluradash/src/hooks/organizationSlots.ts`: annotated
  `pluradash.organization.overview.slot` (tier1_slot + tier2_bridge) and
  `pluradash.wallet.summary` (tier1_action) with JSON Schema contracts under
  `src/hooks/schemas/`.
- `<RuntimeSlot />` mounted in `OrganizationPage.tsx` (context:
  `organizationId`, `memberCount` — contract-whitelisted).
- `runtime.action.invoke` handler in `plugins/pluradash/api/storageHooks.ts`:
  read-only AI credit wallet summary via the caller's user-scoped RLS client.

## Files Added

| File | Purpose |
|---|---|
| `migrations/202612200003_tenant_runtime_plugins.sql` | tenant enablement + manifest + action audit ledger |
| `api/lib/runtimeActionGuards.ts` | pure guard chain + schema/entitlement/quota logic |
| `api/lib/runtimeActionHooks.ts` | `runtime.action.invoke` target + timeout dispatcher |
| `api/lib/runtimeManifest.ts` | shared tenant-safe manifest builder |
| `api/routes/runtimeActions.ts` | runtime action router |
| `api/routes/runtimeHooks.ts` | `GET /api/runtime-hooks/manifest` |
| `src/lib/jsonSchemaValidate.ts` | shared JSON-Schema-subset validator (API + UI) |
| `src/lib/runtimeSchema.ts` | recursive context whitelister |
| `src/lib/runtimeBlocks.ts` | core Tier 1 block registry with props schemas |
| `src/services/runtimeManifestService.ts` | manifest + action-call service (60s cache) |
| `src/components/runtime/RuntimeSlot.tsx` | guardrail engine component |
| `tests/runtimeActionGuards.test.mjs`, `tests/runtimeManifest.test.mjs`, `tests/runtimeSlotGuards.test.mjs`, `tests/ui/runtimeSlot.test.tsx` | boundary + renderer contracts |
| `specs/changes/2026-12-20-runtime-dispatch-primitives.md` | this record |

## Files Changed

| File | Change |
|---|---|
| `api/index.ts` | mount `/api/runtime-hooks` + `/api/runtime-plugins` |
| `api/routes/mcp.ts` | `get_runtime_plugin_schema` tool + AUTHENTICATED_MCP_TOOLS entry |
| `scripts/lib/core-hooks.mjs` | type-name literals excluded from the dispatch-literal lint (`typeof x.target === 'string'` false positive) |
| `scripts/lib/migration-order.mjs` | `202612200003` registered |
| `specs/plans/hook-registry-runtime-tiers.md` | rollout table + as-built notes |
| `specs/plans/README.md` | status refresh |
| `specs/agents/plugin-hooks.md` | `runtime.action.invoke` row + runtime-tier pointer |
| `AGENTS.md` | "Runtime execution is core-owned" rule |
| `plugins/pluradash/*` (gitignored) | pilot annotations, schemas, handler, slot mount |
| `scripts/cf-update.mjs`, `scripts/setup.mjs` | hooks-registry backfill wired into the update flow + "Hook management" TUI menu entry |

## Impact Analysis

**Database:** additive — two new service-role-only tables FK'd to
`public.tenants` (created in `202605240001`), indexes, `updated_at` trigger.
No existing table touched.

**Runtime:** new routes are isolated; no existing endpoint or hook dispatch
changed. `runtime.action.invoke` adds one entry to the build-time hook
registry — inert until the router dispatches it. `<RuntimeSlot />` renders
nothing (no-op) for every tenant without an enabled installation — zero
visual or behavioral change until an admin enables one.

**API surface:** + `POST /api/runtime-plugins/:installationId/hook-action`
(authenticated, root scope), + `GET /api/runtime-hooks/manifest`
(authenticated, root scope), + `get_runtime_plugin_schema` MCP tool
(authenticated, root scope — the handler rejects `sub_tenant_id != null`
with `sub_scope_forbidden`). All fail-closed.

**Build/CI:** lint now covers the pilot annotations (27 targets, 2
runtime-exposed, providers core + pluradash); a `typeof x.target ===
'string'` false positive was fixed via type-name literal exclusion.

**Security notes:** boundary chain is pure and unit-tested; handlers run with
the caller's RLS client (admin-client use remains governed by the documented
`service_role` rule); Tier 2 iframes are sandboxed and receive only
whitelisted context; entitlements gate denies when the claim is absent.

**⚠️ Entitlements claim is not minted yet (K10 follow-up):** Hook v2 does not
emit an `entitlements` JWT claim. Until the auth hook (or a DB entitlement
lookup) mints it, ANY runtime action declaring `required_entitlement`
fail-closes for ALL users — including paid seats. The pilot action
(`pluradash.wallet.summary`) deliberately declares no entitlement. Wire the
claim before shipping a paid runtime action.

## Design fixes (same-day review, 2026-12-20)

1. **Discovery chicken-and-egg fixed — the two manifest views are split.**
   `GET /api/runtime-hooks/manifest` stays the EXECUTION view (only
   installation-declared targets; what `<RuntimeSlot />` mounts now), while
   the MCP tool `get_runtime_plugin_schema` now returns the BUILDER DISCOVERY
   view (`buildBuilderDiscovery`): ALL wired tier1/tier2 targets of core +
   the tenant's enabled build-time providers (from `public.plugins`
   status/required_roles) — regardless of existing `tenant_runtime_plugins`
   rows — plus the core Tier 1 block registry schemas (`kpi_card`,
   `data_table`, `chart`, `schema_form` with their props schemas), so the
   coding agent can author a first manifest from scratch.
2. **Installation identity fixed — `UNIQUE (tenant_id, provider)` conflated
   build-time provider enablement with runtime installations.** Migration
   `202612200003` (unshipped; corrected in place) keys installations on
   `(tenant_id, plugin_slug)` — the runtime plugin's own identity — and
   drops the provider column. One installation may now mix targets across
   providers (a core slot + a pluradash action); each target's provider is
   checked at runtime against the tenant's build-time plugin visibility
   (`isProviderVisibleForTenant` in the guard chain, fail-closed → 404).
   `runtime_action_log.provider` records the TARGET's provider.

## Registry automation wiring (same-day follow-ups)

- **`npm run update` / `update:core` (`scripts/cf-update.mjs`)** now runs the
  Core Hooks Registry backfill (`npm run hooks:sync`) after the migration
  step — unconditionally, not only when migrations were applied, so pure
  annotation changes are synced too. Best-effort: failures are reported, the
  update never aborts.
- **Setup TUI**: the former "Diagnose auth hook" menu entry is now
  **"Hook management"** and runs, in sequence: 1) auth hook diagnostics
  (`auth-diagnostics.mjs`), 2) Core Hooks Registry backfill
  (`sync-core-hooks.mjs`), 3) registry consistency check (`--check`).
  `scripts/setup.mjs`'s migration step still auto-backfills as before.
  Documented in `specs/platform/unified-setup-tui.md`.

## Open / Follow-up

- **Admin CRUD + activation UI for `tenant_runtime_plugins`** — the table is
  service-role-only and currently has no management routes or console UI; the
  pilot can only be activated via manual DB inserts. A follow-up slice should
  add toggle/manifest CRUD routes (super-admin or tenant-admin scoped) and an
  "Erweiterungen" admin surface.
- **`entitlements` JWT claim** — see the K10 follow-up note above.
- **Declarative block content authoring** — `slot_config` blocks are
  admin-configured data today; a block editor / marketplace-style authoring
  flow is a separate workstream.
