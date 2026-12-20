# 2026-12-20 — Agent Logs Tenancy

## Summary

`agent_logs` rows are now workspace-attributed and workspace-scoped. Previously,
log visibility was all-or-nothing: `super-admin` saw every row, `support` saw
only its own entries (`202610200001_agent_logs_support_rls.sql`), and ordinary
users had no log access at all — even though the log viewer is rendered on the
Pages console for everyone. This was the follow-up explicitly deferred in
`202610200001_agent_logs_support_rls.sql` ("Tenancy for logging is a deliberate
follow-up — agent_logs has no tenant attribution yet").

New model:

- **Attribution at write time** — `agent_logs` gains a `tenant_id`. Schema-scoped
  requests (`/api/schemas/:slug`, MCP tools with a schema identifier) inherit the
  touched `page_schemas.tenant_id`; all other requests fall back to the verified
  caller's workspace via the same `current_tenant_id()` helper the content tables
  use for their `tenant_id` insert defaults (active workspace switch, else the
  user's default workspace). Attribution aids super-admin cross-tenant filtering
  (optional `tenant_id` query filter on the list endpoint); it does **not** widen
  read access.
- **Reads require the support claim (paid tier)** — consistent with the
  `/admin/api` note that detailed logging control is part of a paid tier, log
  visibility requires the `support` or `super-admin` role. One RLS select policy
  unions super-admin (all rows) and support (own rows, `user_id = auth.uid()`);
  other roles have no select policy at all — workspace membership alone never
  grants log visibility.
- **Endpoints** — list, stats and download keep the support/super-admin gate
  (clean 403 instead of an empty RLS result for other roles); row visibility is
  RLS-scoped within that. Deletes stay support (own rows) / super-admin (any).
- **UI cleanup** — the AgentLogs panel on the Pages console renders only for
  support/super-admin (`canManageLogging`); per-row delete and "Alle löschen"
  follow the same permission.
- **Verbosity settings relevance** — `ApiEndpointDefinition` gains an optional
  `requiredRoles` set (mirroring the route-level role gate); the `/admin/api`
  verbosity list (`getAgentLoggerEndpoints(userRoles)`) hides entries the caller
  could never invoke — e.g. a support account no longer sees toggles for
  super-admin-only routes (`/api/schemas/admin/domains*`, `DELETE
  /api/schemas/:slug`, `/api/config/storage*`, `/api/config/mail*`), while
  `PUT /api/config/logging` is annotated `['support', 'super-admin']`. Plugin
  routes were already role-filtered via `getPluginApiRoutes(userRoles)`.

## Files Added

- `migrations/202612200004_agent_logs_tenancy.sql` — `tenant_id` column
  (FK → `tenants`, `ON DELETE SET NULL`) + `(tenant_id, created_at desc)` index,
  priority-ordered backfill (schema_id → api_slug → slug → user default
  workspace), replacement of the two read policies with
  `tenant_scoped_select_agent_logs`.
- `tests/agentLogsTenancy.test.mjs` — static wiring contracts: migration
  registration/backfill/RLS policy shape, middleware attribution chain,
  read/delete role gates, UI delete gating.

## Files Changed

- `scripts/lib/migration-order.mjs` — registered the new migration above the
  repair-RPC tail.
- `api/middleware/agentLogger.ts` — `resolveSchemaId` →
  `resolveSchemaAttribution` (returns `{ schemaId, tenantId }` from
  `page_schemas.id, tenant_id`); new cached `resolveUserTenantId` (calls the
  `current_tenant_id()` RPC with the verified session token, 5-minute
  per-user cache, best-effort); the buffered row carries `tenant_id`.
- `api/routes/logs.ts` — list/stats/download keep the support/super-admin gate
  (`requireAnyJwtRole`); optional super-admin `tenant_id` query filter on the
  list endpoint; delete endpoints drop the now-redundant route-level `user_id`
  filters (RLS enforces support-own deletion).
- `src/lib/apiCatalog.ts` — `ApiEndpointDefinition.requiredRoles?: string[]`
  plus annotations for the role-gated agentLogger endpoints
  (`page-domains-admin-list/update`, `schema-delete`, `config-storage-*`,
  `config-mail-*`, `config-logging-put`); `getAgentLoggerEndpoints(userRoles)`
  filters entries the caller's roles cannot reach.
- `src/types/pagebuilder.ts` — `AgentLog.tenant_id`.
- `src/components/pagebuilder/AgentLogs.tsx` — whole panel rendered only for
  `canManageLogging` (after all hooks, to keep hook order stable); destructive
  actions follow the same permission; description updated.
- `specs/platform/logging-and-retention.md` — tenancy section added.

## Impact Analysis

- **Database:** one idempotent migration, registered in `MIGRATION_ORDER_CORE`.
  New column + index on `agent_logs`; backfill is a one-time set of UPDATEs
  (safe to re-run, only touches rows with `tenant_id IS NULL`). RLS read
  policies replaced; insert (anon) and delete policies unchanged. Depends on
  `tenants` (202605240001), `page_schemas.tenant_id` (202605240002),
  `default_tenant_for_user`, `is_tenant_member` (202612010006) and
  `is_support` (202609090002) — all ordered earlier. DB snapshot recommended
  before applying (same discipline as other RLS cutover migrations).
- **Runtime:** the logger performs at most one extra cached REST call per
  user per 5 minutes (`current_tenant_id()` RPC) for non-schema traffic;
  schema-scoped traffic reuses the existing cached lookup (one round-trip,
  now returning `tenant_id` as well). Attribution failures leave the row
  unattributed — never break the request.
- **API surface:** unchanged authorization posture for the log endpoints
  (support/super-admin), plus an optional `tenant_id` filter on the list
  endpoint. The `/admin/api` verbosity list becomes role-filtered — a purely
  presentational change driven by the new `requiredRoles` metadata.
- **Privacy:** no cross-workspace exposure — support sees only its own rows,
  super-admin sees everything (unchanged from the pre-tenancy model).
- **Tests:** 19 assertions across 5 contracts in the new test file pass;
  `coreMigrations` dependency-ordering test passes with the new entry.
