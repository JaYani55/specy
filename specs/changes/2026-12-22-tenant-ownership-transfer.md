# 2026-12-22 — Tenant Ownership Pointer & Audited Ownership Transfer

## Summary

Workspace "ownership" was purely implicit: the `tenant_users` membership row
(`is_tenant_admin = true`, `status = 'active'`) with `tenants.created_by` as
informational metadata. There was no explicit ownership-transfer operation —
recovery (e.g. an owner losing access) meant hand-editing membership rows.

This change adds an **explicit ownership pointer plus an audited transfer
path**, deliberately scoped as *pointer + materialization, never a second
claim source* (the RBAC rework's CI-6 boundary is preserved: the auth hook and
every RLS helper keep deriving claims/access solely from active
`tenant_users` memberships).

Mechanics:

- `tenants.owner_user_id` — nullable pointer (`ON DELETE SET NULL`); `NULL`
  (ownerless) is a valid state.
- `BEFORE INSERT` on `tenants` defaults the pointer to `created_by` (the
  existing `AFTER INSERT` bootstrap trigger materializes the matching admin
  membership — `202605240001`).
- **Deferred constraint trigger** validates at COMMIT: non-null owner ⇒
  active root-scope (`sub_tenant_id is null`) membership. Deferred so the
  membership bootstrap ordering can never false-reject, independent of
  trigger firing order.
- **Repair over blocking**: when the owner's membership dies (row deleted —
  including user-deletion cascades — or deactivated, e.g. support-grant
  revocation → suspension), an `AFTER` trigger on `tenant_users` releases the
  pointer with an `auto-release` audit row. Blocking was rejected: it would
  break cascade deletes and revocation flows.
- **`transfer_tenant_ownership(p_tenant_id, p_new_owner_user_id, p_reason)`**
  — security-definer RPC: atomically moves the pointer AND materializes the
  new owner's root-scope admin membership (expression-index
  `ON CONFLICT` upsert, same pattern as the sub-workspace lifecycle),
  writes a `tenant_ownership_transfers` audit row. Revoked from
  `anon`/`authenticated`/`public`, granted to `service_role` — service-key /
  operator-runbook only (same governance class as the support-grant ledger).
- **Backfill**: `owner_user_id ← created_by` (creator still holds an active
  root membership), else ← earliest active root admin member; unresolvable
  tenants stay `NULL` and are logged via `RAISE WARNING` for the operator.

Full contract: [`specs/platform/multi-tenancy.md`](../platform/multi-tenancy.md)
§"Tenant Ownership Pointer & Transfer".

## Files Added

- `migrations/202612220001_tenant_owner_transfer.sql`
  (registered in `scripts/lib/migration-order.mjs` above the repair-RPC tail)
- `tests/tenantOwnershipTransfer.test.mjs` — static wiring contracts

## Files Changed

- `scripts/lib/migration-order.mjs` — registered the new migration.
- `scripts/support-access.mjs` — new `transfer-owner` command calling the
  audited RPC (no raw `owner_user_id` writes in the runbook).
- `specs/platform/multi-tenancy.md` — §"Tenant Ownership Pointer & Transfer".

## Impact Analysis

- **Database**: one idempotent core migration: new column + partial index, new
  audit table (`tenant_ownership_transfers`, RLS: super-admin read-only,
  writes only via definer RPC/trigger), three triggers (`BEFORE INSERT` sync,
  deferred constraint invariant, `AFTER` repair on `tenant_users`), one RPC.
  The deferred invariant fires on every `tenants` INSERT/UPDATE at COMMIT
  (one indexed membership lookup — negligible).
- **Runtime**: none — the Worker, hook and RLS helpers are untouched; the
  pointer is deliberately not read by any claim/access surface (guarded by
  `tests/tenantOwnershipTransfer.test.mjs` CI-6 boundary test).
- **API surface**: none — no route, no console surface, no MCP tool. Operator
  path only (`scripts/support-access.mjs transfer-owner`).
- **Core vs. plugin boundary**: core-only change; no hook targets added, no
  registry/lint impact.
- **Prod note**: this change does NOT replace the CI-6 membership integrity
  audit required before deploying the RBAC cutover
  (`202612010002`/`202612010007`) — the backfill only repairs *owners*;
  members and agent accounts still need the pre-deploy audit.
