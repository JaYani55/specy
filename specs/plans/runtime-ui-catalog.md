# Plan: Runtime UI Catalog — declarative mount slots & block primitives for Tier 1 runtime plugins

**Status:** **superseded** by [`hook-registry-runtime-tiers.md`](hook-registry-runtime-tiers.md) —
the sibling-table approach was replaced by extending `public.core_hooks` with
`provider` / `runtime_tiers` / `contract_schema` columns (one authoritative
registry table, two sanitized projections). The tenant-safe MCP tool idea
(`get_runtime_plugin_schema`) lives on in the superseding plan (§5).
**Builds on:** [`core-hooks-registry.md`](core-hooks-registry.md) — **implemented (dev) 2026-12-20** —
whose sync/lint/setup pipeline this plan reuses 1:1 for a second, declarative registry layer.

---

## 1. Problem

The Core Hooks Registry (`public.core_hooks`) registers **imperative** hook
targets: TypeScript callbacks (`transform` / `observer`) that receive live,
typed context objects and are dispatched through the build-time plugin
registries. That contract fundamentally requires compiled plugin code — a
declarative JSON plugin **cannot** run a handler inside
`getPluginHooks('settings.defaultLanding.options')`.

For the Specy coding agent (MCP) to build **Tier 1 runtime plugins** —
tenant-scoped, declaratively mounted UI without a build step — a second
registry surface is needed:

| Aspect | `public.core_hooks` (shipped) | Runtime UI catalog (this plan) |
|---|---|---|
| Consumer | Build-time plugins & core developers | Coding agent (via MCP) + tenant-scoped declarative renderer |
| Hook nature | Imperative JS/TS callbacks receiving live TS objects | Declarative UI mount slots (`slot.sidebar.route`, `dashboard.widget`, `entry.detail.tab`, …) + UI block primitives (`kpi_card`, `data_table`, `chart`, `schema_form`, …) |
| Contract format | Human-readable prose (`Context: DefaultLandingOptionsHookContext — { … }`) | Machine-validatable **JSON Schema (`jsonb`)** for slot inputs and block props |
| Access level | `GET /api/core-hooks` (super-admin only; exposes internal `source_file` / `dispatch_point`) | **Read-only MCP tool callable by tenant-scoped agents** — no internal source paths leaked |

## 2. Design

### 2.1 Sibling table, not an overload of `core_hooks`

`public.core_hooks` stays strictly for build-time code hooks (internal
`source_file` / `dispatch_point`, super-admin visibility). The runtime surface
gets its own table:

```sql
CREATE TABLE IF NOT EXISTS public.runtime_ui_catalog (
  key            VARCHAR(150) PRIMARY KEY,   -- 'slot.sidebar.route', 'block.data_table', …
  kind           VARCHAR(10)  NOT NULL CHECK (kind IN ('slot', 'block')),
  schema_version VARCHAR(20)  NOT NULL,      -- semver of the contract
  props_schema   JSONB        NOT NULL,      -- strict JSON Schema, validated at runtime AND by MCP
  status         VARCHAR(20)  NOT NULL DEFAULT 'active'
                   CHECK (status IN ('active', 'deprecated')),
  title          TEXT         NOT NULL,
  description    TEXT         NOT NULL,
  updated_at     TIMESTAMPTZ  NOT NULL DEFAULT now()
);
```

- RLS enabled without policies (service-role only), same as `core_hooks`.
- Consumption: read-only — via the declarative renderer (runtime validation
  against `props_schema`) and via the new MCP tool (§2.4).

### 2.2 Code annotations: same discipline as core hooks

Slots and blocks are declared in the React block/slot registry as annotated
constants — same comment protocol shape, adapted fields
(`Runtime catalog entry:`, `Kind: slot|block · Version: <semver> ·
Status: active|deprecated`, `Props:` → JSON Schema reference, description).
`scripts/lib/core-hooks.mjs` gains a sibling parser module
(`scripts/lib/runtime-ui-catalog.mjs`) and the sync script grows a
`runtime` mode — same `BEGIN; upsert; DELETE stale; COMMIT;` transaction
semantics, same predev/prebuild lint integration, same setup backfill step.

### 2.3 Runtime validation

The declarative renderer validates every mounted slot's inputs and every
block's props against `props_schema` (fail-closed: invalid payloads render an
explicit error card, never silently). `schema_version` allows coexisting
contract revisions during migration windows.

### 2.4 Tenant-safe MCP exposure

New MCP tool **`get_runtime_plugin_schema`** (read-only, tenant-scoped):

- Returns the runtime catalog (`kind`, `key`, `schema_version`, `props_schema`,
  `status`, human description) **plus** the tenant's live surface metadata the
  agent needs to bind content: available objects/forms
  (`exposed_schemas` semantics), `tenant_role_definitions` for gating.
- **Never exposes** `core_hooks` internals (`source_file`, `dispatch_point`)
  or build-time-only targets — the two registries are served by separate
  queries and the MCP tool only touches the runtime catalog.
- RLS/claims follow the established MCP exposition contract
  ([`../agents/mcp-exposition.md`](../agents/mcp-exposition.md)).

## 3. Deliverables (when implemented)

| # | Deliverable |
|---|---|
| 1 | Migration: `runtime_ui_catalog` (+ order registration, downmigration N/A — core) |
| 2 | Annotated slot/block declarations in the React block/slot registry |
| 3 | `scripts/lib/runtime-ui-catalog.mjs` parser + `runtime` mode in the sync script + predev/prebuild lint |
| 4 | Declarative renderer with fail-closed `props_schema` validation |
| 5 | MCP tool `get_runtime_plugin_schema` (tenant-safe, read-only) |
| 6 | Contract doc in `specs/agents/` + change record |

## 4. Explicitly out of scope

- Declarative plugins running imperative handlers — the imperative
  `core_hooks` contract stays build-time-only.
- Write access from MCP agents — the tool is strictly read-only.
- Overloading `public.core_hooks` with tenant-facing schemas or internal-path
  filtering — separation is by table, not by query-time masking.
