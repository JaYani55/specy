-- 202612010001_tenant_scope_foundation.sql
-- RBAC Rework Phase A (specs/plans/rbac-rework.md §4 Phase A item 1).
--
-- Two-tier tenancy foundation:
--   * public.sub_tenants — concrete sub-tenant rows. `sub_tenant_id IS NULL`
--     stays the staff/root wildcard (full-workspace scope); NO `root` backfill
--     row is inserted (a backfilled root row would invite accidental
--     assignment of its UUID, isolating rows away from NULL-scoped staff).
--   * tenant_users gains `sub_tenant_id` + `tenant_roles` (workspace-scoped
--     roles; platform roles stay in user_roles).
--   * Active-tenant switching per D4 (corrected): active workspace state lives
--     on user_profile.active_tenant_id (per-user, no row collision —
--     tenants.default_for_user_id is one column per workspace and can never
--     represent two members' active state; it is also NOT read by
--     default_tenant_for_user()). current_tenant_id() prefers an
--     active_tenant_id backed by an ACTIVE membership, else falls back to the
--     existing membership-ordering resolution — insert DEFAULTs on the ~15
--     tenant tables behave identically for users who never switch.
--   * Guard trigger: direct `UPDATE user_profile SET active_tenant_id = …`
--     must not bypass switch_active_tenant() — the BEFORE UPDATE trigger
--     requires an active tenant_users row for the new value.
--
-- Idempotent (IF NOT EXISTS / CREATE OR REPLACE / DROP POLICY IF EXISTS).

-- ─── 1. sub_tenants ──────────────────────────────────────────────────────────

create table if not exists public.sub_tenants (
  id uuid not null default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  slug text not null,
  name text not null,
  status text not null default 'active'
    constraint sub_tenants_status_check check ((status)::text = any (array['active'::text, 'archived'::text])),
  created_by uuid null references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint sub_tenants_pkey primary key (id),
  constraint sub_tenants_tenant_slug_key unique (tenant_id, slug)
) tablespace pg_default;

create index if not exists idx_sub_tenants_tenant
  on public.sub_tenants (tenant_id) tablespace pg_default;

alter table public.sub_tenants enable row level security;

-- Tenant members read their workspace's sub-tenants; only tenant admins write.
-- Super-admin gains write access ONLY via a self-granted tenant-admin
-- membership (Phase C) — no implicit platform-role arm here.
drop policy if exists "tenant_member_select_sub_tenants" on public.sub_tenants;
create policy "tenant_member_select_sub_tenants"
  on public.sub_tenants
  for select
  to authenticated
  using (public.is_tenant_member(tenant_id));

drop policy if exists "tenant_admin_insert_sub_tenants" on public.sub_tenants;
create policy "tenant_admin_insert_sub_tenants"
  on public.sub_tenants
  for insert
  to authenticated
  with check (public.is_tenant_admin(tenant_id));

drop policy if exists "tenant_admin_update_sub_tenants" on public.sub_tenants;
create policy "tenant_admin_update_sub_tenants"
  on public.sub_tenants
  for update
  to authenticated
  using (public.is_tenant_admin(tenant_id))
  with check (public.is_tenant_admin(tenant_id));

drop policy if exists "tenant_admin_delete_sub_tenants" on public.sub_tenants;
create policy "tenant_admin_delete_sub_tenants"
  on public.sub_tenants
  for delete
  to authenticated
  using (public.is_tenant_admin(tenant_id));

-- Keep updated_at fresh (same helper as objects/pages).
drop trigger if exists set_sub_tenants_updated_at on public.sub_tenants;
create trigger set_sub_tenants_updated_at
  before update on public.sub_tenants
  for each row
  execute function set_current_timestamp_updated_at();

-- ─── 2. tenant_users: sub-tenant scope + workspace roles ─────────────────────

alter table public.tenant_users
  add column if not exists sub_tenant_id uuid null references public.sub_tenants(id) on delete cascade;

-- tenant_roles: roles WITHIN the active membership ('editor', 'viewer', …).
-- Empty array = plain member (no scoped roles).
alter table public.tenant_users
  add column if not exists tenant_roles text[] not null default '{}'::text[];

create index if not exists idx_tenant_users_scope_lookup
  on public.tenant_users (tenant_id, sub_tenant_id, status) tablespace pg_default;

-- A membership is unique per (tenant, user, sub-tenant scope); the historical
-- PK on (tenant_id, user_id) is replaced so end-user memberships can coexist
-- with the staff/root membership of the same user in the same workspace.
-- Backfill-safe: existing rows all carry sub_tenant_id IS NULL.
do $$
begin
  if exists (
    select 1 from pg_constraint
    where conname = 'tenant_users_tenant_id_user_id_key'
      and conrelid = 'public.tenant_users'::regclass
  ) then
    alter table public.tenant_users drop constraint tenant_users_tenant_id_user_id_key;
  end if;
end $$;

create unique index if not exists ux_tenant_users_scope_member
  on public.tenant_users (tenant_id, user_id, coalesce(sub_tenant_id, '00000000-0000-0000-0000-000000000000'::uuid));

-- ─── 3. Active-tenant switching (D4 corrected) ───────────────────────────────

alter table public.user_profile
  add column if not exists active_tenant_id uuid null references public.tenants(id) on delete set null;

-- Redefinition of current_tenant_id(): prefer an active_tenant_id backed by an
-- ACTIVE membership; else fall back to the existing membership-ordering
-- resolution (default_tenant_for_user). SECURITY DEFINER so insert DEFAULTs
-- (K5: ~15 tables) keep working under RLS.
create or replace function public.current_tenant_id()
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (
      select up.active_tenant_id
      from public.user_profile up
      where up.user_id = public.current_user_id()
        and up.active_tenant_id is not null
        and exists (
          select 1
          from public.tenant_users tu
          where tu.tenant_id = up.active_tenant_id
            and tu.user_id = up.user_id
            and tu.status = 'active'
        )
    ),
    public.default_tenant_for_user(public.current_user_id())
  )
$$;

-- Guard: only switch_active_tenant() (or a service-key operation) may write
-- active_tenant_id. A client-side `UPDATE user_profile SET active_tenant_id`
-- under the self-update policy must not re-scope the session silently.
create or replace function public.enforce_active_tenant_membership()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.active_tenant_id is null then
    return new; -- clearing the switch is always allowed
  end if;

  if not exists (
    select 1
    from public.tenant_users tu
    where tu.tenant_id = new.active_tenant_id
      and tu.user_id = new.user_id
      and tu.status = 'active'
  ) then
    raise exception
      'active_tenant_id must reference a workspace with an active membership for this user'
      using errcode = 'check_violation';
  end if;

  return new;
end;
$$;

drop trigger if exists trg_user_profile_active_tenant_guard on public.user_profile;
create trigger trg_user_profile_active_tenant_guard
  before update of active_tenant_id on public.user_profile
  for each row
  execute function public.enforce_active_tenant_membership();

-- ─── 4. Active-tenant switch RPC ─────────────────────────────────────────────

-- The ONLY sanctioned write path for user_profile.active_tenant_id (the guard
-- trigger rejects direct client writes). Validates an ACTIVE membership,
-- records the switch, and returns the new scope. Claims change only at the
-- next mint/refresh — the console switcher must force
-- supabase.auth.refreshSession() after calling this RPC.
create or replace function public.switch_active_tenant(p_tenant_id uuid)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid;
begin
  v_user := public.current_user_id();
  if v_user is null or p_tenant_id is null then
    raise exception 'switch_active_tenant: user and tenant are required' using errcode = '22023';
  end if;

  if not exists (
    select 1
    from public.tenant_users tu
    where tu.tenant_id = p_tenant_id
      and tu.user_id = v_user
      and tu.status = 'active'
  ) then
    raise exception 'No active membership in the target workspace' using errcode = '42501';
  end if;

  update public.user_profile
  set active_tenant_id = p_tenant_id
  where user_id = v_user;

  return p_tenant_id;
end;
$$;

revoke execute on function public.switch_active_tenant(uuid) from anon, public;
grant execute on function public.switch_active_tenant(uuid) to authenticated;

-- ─── 5. Claim-reading helper ─────────────────────────────────────────────────

-- Reads the `sub_tenant_id` top-level JWT claim (hook v2). NULL = staff/root
-- wildcard scope. Never throws on malformed claims — RLS helpers fail closed
-- by returning NULL, which matches no concrete sub-tenant row.
create or replace function public.current_sub_tenant_id()
returns uuid
language plpgsql
stable
as $$
declare
  raw text;
begin
  raw := (current_setting('request.jwt.claims', true))::jsonb ->> 'sub_tenant_id';
  if raw is null or raw = '' or raw = 'null' then
    return null;
  end if;
  return raw::uuid;
exception
  when others then
    return null;
end;
$$;
