# 2026-12-20 — Agent Logs Tenancy

## Summary

`agent_logs` rows are now workspace-attributed and workspace-scoped. Previously,
log visibility was all-or-nothing: `super-admin` saw every row, `support` saw
only its own entries (`202610200001_agent_logs_support_rls.sql`), and ordinary
users had no log access at all — even though the log viewer is rendered on the
Pages console for everyone. This was the follow-up explicitly deferred in
`202610200001_agent_logs_support_rls.sql` ("Tenancy for logging is a deliberate
follow-up — agent_logs has no tenant attribution yet").

New model (aligns with `specs/platform/multi-tenancy.md`):

- **Attribution at write time** — `agent_logs` gains a `tenant_id`. Schema-scoped
  requests (`/api/schemas/:slug`, MCP tools with a schema identifier) inherit the
  touched `page_schemas.tenant_id`; all other requests fall back to the verified
  caller's workspace via the same `current_tenant_id()` helper the content tables
  use for their `tenant_id` insert defaults (active workspace switch, else the
  user's default workspace).
- **Reads scoped by RLS, not route code** — one select policy unions
  super-admin (all rows), active tenant members (rows of their workspace(s),
  via the expiry-enforcing `is_tenant_member()`), and support (own rows).
  Unattributed rows remain super-admin/support-own only.
- **Log endpoints open to any authenticated session** — list, stats and download
  rely on RLS for scoping, so each workspace sees exactly its own API/MCP
  traffic (stats and export are per-workspace aggregates now, no longer
  super-admin-only). Destructive endpoints (bulk delete, single delete) stay
  support/super-admin only.
- **UI cleanup** — the AgentLogs panel on the Pages console now works for
  regular users (tenant-scoped); per-row delete and "Alle löschen" are only
  rendered for support/super-admin (`canManageLogging`).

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
- `api/routes/logs.ts` — list/stats/download switched from role gates to
  `requireAuthSession` (RLS scopes rows); optional super-admin
  `tenant_id` query filter on the list endpoint; delete endpoints keep the
  support/super-admin gate but drop the now-redundant route-level `user_id`
  filters (RLS enforces support-own deletion).
- `src/types/pagebuilder.ts` — `AgentLog.tenant_id`.
- `src/components/pagebuilder/AgentLogs.tsx` — destructive actions gated behind
  `canManageLogging`; description updated to the workspace-scoped wording.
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
- **API surface:** `GET /api/schemas/logs`, `/stats` and `/download` now accept
  any authenticated session (previously support/super-admin only) and return
  RLS-scoped data; the list endpoint accepts an optional `tenant_id` filter.
  Delete endpoints unchanged in authorization posture.
- **Privacy:** rows are visible across a workspace (workspace members share
  their workspace's logs, including user emails of the callers within that
  workspace). Cross-workspace visibility remains super-admin-only.
- **Tests:** 19 assertions across 5 contracts in the new test file pass;
  `coreMigrations` dependency-ordering test passes with the new entry.
