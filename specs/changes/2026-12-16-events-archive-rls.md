# 2026-12-16 — Events Archive: RLS + Tenant Tenancy Close-Out

## Summary

The Supabase linter reported `public.mentorbooking_events_archive` as a public
table in a PostgREST-exposed schema **without RLS**. The legacy archived-Event
history table was missed by the multi-tenant pass
(202605240002/202605240003): it had neither `owner_user_id`/`tenant_id`
columns nor any row-level security, so the full legacy archive was readable
(and writable) by any authenticated session via PostgREST.

`migrations/202612160001_events_archive_tenant_rls.sql` closes this gap:

1. **Tenancy columns** — `owner_user_id` / `tenant_id` added with FKs to
   `user_profile` / `tenants` (on delete set null) plus the standard tenant
   and owner indexes — same shape as `mentorbooking_events`.
2. **Insert DEFAULTs** — parity with `mentorbooking_events`:
   `owner_user_id` → `current_user_id()`, `tenant_id` → `current_tenant_id()`.
3. **Backfill** — resolves tenancy from the same sources the events backfill
   used, with archive-specific fallbacks:
   - `company_id` → `companies` (owner + tenant; identical SQL to the events
     backfill),
   - `pillar_id` → `mentorbooking_products` (owner + tenant; archived rows are
     keyed to the legacy Product ID, so the product's workspace is
     authoritative),
   - `coach_id` → `user_profile` owner + `default_tenant_for_user` (last
     resort for rows without company/product links; the owner fallback is
     guarded by an existing profile row).
   Rows that still end up owner-less are **safe-by-default**: no policy
   matches them (invisible to console/API callers), and the product-delete
   cascade (`mentorbooking_events_archive_pillar_id_fkey`, `ON DELETE
   CASCADE` per 202610050002) still removes them as the table owner,
   bypassing RLS.
4. **RLS enabled** with the post-cutover hard-tenancy policy template —
   ownership + membership only, **no `is_content_admin()` arm** (the base
   events table's literal admin arm predates the 202612010007 cutover; new
   policy arms must not reintroduce implicit platform-role reach):
   - `select`: `can_access_owned_row(tenant_id, owner_user_id)`
   - `insert`: `can_insert_owned_row(tenant_id, owner_user_id)`
   - `update`: `can_access_owned_row` (using + with check)
   - `delete`: `can_access_owned_row`

### Integration with the RBAC rework (2026-11-28)

- `can_access_owned_row` / `can_insert_owned_row` were stripped of implicit
  `super-admin`/`is_content_admin` reach in 202612010007; the new policies
  therefore inherit exactly the cutover semantics (tenant admins and row
  owners via membership, root memberships, no global-role shortcut).
- The security-invoker product-deletion RPC
  (`delete_mentorbooking_product_aggregate` → `delete from
  mentorbooking_events_archive where pillar_id = …`) keeps working for tenant
  admins: archive rows of the target tenant are visible for delete under the
  same helper the RPC's `mentorbooking_products` checks use. Orphaned legacy
  rows (owner-less) are cleaned by the FK cascade instead of the explicit
  delete, so the aggregate deletion result is unchanged.

### Behavior neutrality

No core or plugin code reads or writes `mentorbooking_events_archive`
(verified: only `apiCatalog.ts` mentions it descriptively and the product
aggregate RPCs delete from it). Enabling RLS is therefore behavior-neutral
for the running product while closing the exposure the linter flagged.

## Files Added

- `migrations/202612160001_events_archive_tenant_rls.sql`

## Files Changed

- `scripts/lib/migration-order.mjs` (new entry above the repair-RPC tail)
- `specs/platform/multi-tenancy.md` (table lists)
- `specs/architecture/system-overview.md` (migration index)

## Impact analysis

- **Database:** one idempotent core migration (guarded ALTERs, `DROP POLICY
  IF EXISTS`, `IF NOT EXISTS` indexes). Registered in `MIGRATION_ORDER_CORE`.
  Targets `public` schema (core table, not plugin-owned).
- **Runtime:** legacy archive rows become tenant-scoped. Authenticated
  sessions that previously read arbitrary tenants' archived events now only
  see their own workspace's rows. The Supabase linter warning resolves once
  RLS is enabled.
- **API surface:** no route changes; PostgREST exposure of the archive table
  narrows to ownership/membership-scoped rows.
