-- 202612160001_events_archive_tenant_rls.sql
--
-- Closes the Supabase linter warning "table public.mentorbooking_events_archive
-- is public, but RLS has not been enabled".
--
-- Background: `mentorbooking_events_archive` is the legacy archived-Event
-- history table (created by mentorbooking_events_archive.sql). It mirrors the
-- historical shape of `mentorbooking_events` (company_id, coach_id,
-- pillar_id → mentorbooking_products) but was MISSED by the multi-tenant
-- pass (202605240002/003): no owner_user_id/tenant_id columns, no RLS, no
-- policies. PostgREST therefore exposed the full legacy archive to any
-- authenticated session.
--
-- What this migration does (idempotent):
--   1. Adds owner_user_id / tenant_id columns + FKs (same shape as
--      mentorbooking_events) and the usual tenant/owner indexes.
--   2. Adds the same insert DEFAULTs as mentorbooking_events
--      (owner_user_id → current_user_id(), tenant_id → current_tenant_id()).
--   3. Backfills tenancy from the same sources the events backfill used,
--      with archive-specific fallbacks:
--        company_id → companies (owner + tenant)
--        pillar_id  → mentorbooking_products (owner + tenant)
--        coach_id   → user_profile owner + default_tenant_for_user
--      Rows that still end up owner-less are safe-by-default: they are not
--      matched by any policy (invisible to console/API callers), and the
--      product-delete cascade (mentorbooking_events_archive_pillar_id_fkey,
--      ON DELETE CASCADE per 202610050002) still removes them as the table
--      owner, bypassing RLS.
--   4. Enables RLS and applies the post-cutover (202612010007) hard-tenancy
--      policy template — ownership + membership only, NO is_content_admin()
--      arm (the base events table's literal admin arm predates the cutover;
--      new tables must not reintroduce implicit platform-role reach):
--        select : can_access_owned_row(tenant_id, owner_user_id)
--        insert : can_insert_owned_row(tenant_id, owner_user_id)
--        update : can_access_owned_row (using + with check)
--        delete : can_access_owned_row
--      This keeps the security-invoker product-deletion RPC
--      (delete_mentorbooking_product_aggregate) working for tenant admins:
--      archive rows of the target tenant are visible for delete under the
--      same helper the RPC's mentorbooking_products checks use.
--
-- No core or plugin code reads/writes the archive table (only the product
-- aggregate RPCs touch it), so enabling RLS is behavior-neutral for the
-- running product while closing the anonymous-tenant exposure.
--
-- Idempotent: guarded ALTERs / DROP POLICY IF EXISTS / IF NOT EXISTS indexes.

-- ─── 1. Tenancy columns + FKs ────────────────────────────────────────────────

alter table public.mentorbooking_events_archive
  add column if not exists owner_user_id uuid null,
  add column if not exists tenant_id uuid null;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'mentorbooking_events_archive_owner_user_id_fkey'
  ) then
    alter table public.mentorbooking_events_archive
      add constraint mentorbooking_events_archive_owner_user_id_fkey
      foreign key (owner_user_id)
      references public.user_profile(user_id)
      on delete set null;
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'mentorbooking_events_archive_tenant_id_fkey'
  ) then
    alter table public.mentorbooking_events_archive
      add constraint mentorbooking_events_archive_tenant_id_fkey
      foreign key (tenant_id)
      references public.tenants(id)
      on delete set null;
  end if;
end $$;

create index if not exists idx_events_archive_tenant_id
  on public.mentorbooking_events_archive using btree (tenant_id) tablespace pg_default;
create index if not exists idx_events_archive_owner_user_id
  on public.mentorbooking_events_archive using btree (owner_user_id) tablespace pg_default;

-- ─── 2. Insert DEFAULTs (parity with mentorbooking_events) ───────────────────

alter table public.mentorbooking_events_archive alter column owner_user_id set default public.current_user_id();
alter table public.mentorbooking_events_archive alter column tenant_id set default public.current_tenant_id();

-- ─── 3. Backfill ─────────────────────────────────────────────────────────────
-- a) Company path — identical to the mentorbooking_events backfill in
--    202605240002_multi_tenant_backfill_and_ownership.sql.

update public.mentorbooking_events_archive a
set owner_user_id = coalesce(a.owner_user_id, c.owner_user_id, c.created_by),
    tenant_id = coalesce(a.tenant_id, c.tenant_id, public.default_tenant_for_user(coalesce(a.owner_user_id, c.owner_user_id, c.created_by)))
from public.companies c
where a.company_id = c.id;

-- b) Product path — archived rows are keyed to the legacy Product ID
--    (pillar_id); the product's workspace is authoritative for its history.

update public.mentorbooking_events_archive a
set owner_user_id = coalesce(a.owner_user_id, p.owner_user_id),
    tenant_id = coalesce(a.tenant_id, p.tenant_id, public.default_tenant_for_user(p.owner_user_id))
from public.mentorbooking_products p
where a.pillar_id = p.id
  and (a.owner_user_id is null or a.tenant_id is null);

-- c) Coach path — last resort for legacy rows without company/product links.
--    owner_user_id is only taken when the coach actually has a profile row
--    (FK → user_profile); tenant is derived from the coach's default
--    workspace. A coach without profile/tenant leaves the row owner-less,
--    which stays invisible under RLS (safe-by-default).

update public.mentorbooking_events_archive a
set owner_user_id = a.coach_id
from public.user_profile up
where up.user_id = a.coach_id
  and a.owner_user_id is null;

update public.mentorbooking_events_archive
set tenant_id = coalesce(tenant_id, public.default_tenant_for_user(owner_user_id), public.default_tenant_for_user(coach_id))
where tenant_id is null;

-- ─── 4. RLS ──────────────────────────────────────────────────────────────────

alter table public.mentorbooking_events_archive enable row level security;

drop policy if exists "owned_select_mentorbooking_events_archive" on public.mentorbooking_events_archive;
drop policy if exists "owned_insert_mentorbooking_events_archive" on public.mentorbooking_events_archive;
drop policy if exists "owned_update_mentorbooking_events_archive" on public.mentorbooking_events_archive;
drop policy if exists "owned_delete_mentorbooking_events_archive" on public.mentorbooking_events_archive;

create policy "owned_select_mentorbooking_events_archive"
  on public.mentorbooking_events_archive
  for select
  to authenticated
  using (public.can_access_owned_row(tenant_id, owner_user_id));

create policy "owned_insert_mentorbooking_events_archive"
  on public.mentorbooking_events_archive
  for insert
  to authenticated
  with check (public.can_insert_owned_row(tenant_id, owner_user_id));

create policy "owned_update_mentorbooking_events_archive"
  on public.mentorbooking_events_archive
  for update
  to authenticated
  using (public.can_access_owned_row(tenant_id, owner_user_id))
  with check (public.can_access_owned_row(tenant_id, owner_user_id));

create policy "owned_delete_mentorbooking_events_archive"
  on public.mentorbooking_events_archive
  for delete
  to authenticated
  using (public.can_access_owned_row(tenant_id, owner_user_id));
