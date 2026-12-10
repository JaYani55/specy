-- 202612080001_tenant_role_definitions.sql
--
-- Tenant-role system (Phase C of specs/plans/tenant-roles-and-self-service-registration.md).
--
-- per-tenant named roles, defined and assigned by tenant admins, validated at
-- every write site (free-form roles end here):
--   * public.tenant_role_definitions — unique (tenant_id, lower(name));
--     built-ins (member / editor / tenant-admin) seeded for ALL existing tenants
--     so the validation triggers can apply from the moment they land.
--   * Validation trigger on public.tenant_users.tenant_roles: every element must
--     be an existing definition name of that tenant; the reserved built-in
--     'tenant-admin' is NEVER assignable as a mere role (K9/K10 — admin authority
--     stays in tenant_users.is_tenant_admin).
--   * Validation trigger on public.object_role_policies.role_name (v3 left it
--     free text): same definition existence requirement.
--   * Built-ins immutable (name/is_builtin/permissions/deletes rejected by
--     trigger; description edits allowed).
--   * Helpers: public.has_tenant_role (DB truth, cross-tenant safe, honours the
--     support-grant liveness rules from 202612010006), public.current_tenant_role
--     (claim + DB re-verification), public.list_my_tenant_permissions (the
--     app-referencable permission-tag contract).
--
-- Integrity backfill: role names already in use (tenant_users.tenant_roles,
-- object_role_policies.role_name) are seeded as non-builtin definitions BEFORE
-- the validation triggers apply, so existing memberships/policies never become
-- invalid by this migration.
--
-- Idempotent: CREATE TABLE IF NOT EXISTS / CREATE OR REPLACE FUNCTION /
-- DROP TRIGGER IF EXISTS / ON CONFLICT DO NOTHING.

-- ─── 1. Definitions table ────────────────────────────────────────────────────

create table if not exists public.tenant_role_definitions (
  id uuid not null default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  name text not null,
  description text null,
  is_builtin boolean not null default false,
  permissions jsonb not null default '[]'::jsonb,
  created_by uuid null references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  constraint tenant_role_definitions_pkey primary key (id),
  constraint tenant_role_definitions_name_check check (name ~ '^[a-zA-Z0-9_-]{1,64}$'),
  constraint tenant_role_definitions_permissions_array_check check (jsonb_typeof(permissions) = 'array')
);

create unique index if not exists tenant_role_definitions_tenant_name_key
  on public.tenant_role_definitions (tenant_id, lower(name));

create index if not exists idx_tenant_role_definitions_tenant
  on public.tenant_role_definitions (tenant_id);

drop trigger if exists set_tenant_role_definitions_updated_at on public.tenant_role_definitions;
create trigger set_tenant_role_definitions_updated_at
  before update on public.tenant_role_definitions
  for each row
  execute function public.set_current_timestamp_updated_at();

alter table public.tenant_role_definitions enable row level security;

-- Tenant admins manage; members read own-tenant definitions.
drop policy if exists "tenant_admin_manage_tenant_role_definitions" on public.tenant_role_definitions;
create policy "tenant_admin_manage_tenant_role_definitions"
  on public.tenant_role_definitions
  for all
  to authenticated
  using (public.is_tenant_admin(tenant_id))
  with check (public.is_tenant_admin(tenant_id));

drop policy if exists "tenant_member_select_tenant_role_definitions" on public.tenant_role_definitions;
create policy "tenant_member_select_tenant_role_definitions"
  on public.tenant_role_definitions
  for select
  to authenticated
  using (public.is_tenant_member(tenant_id));

-- ─── 2. Integrity backfill (BEFORE the validation triggers apply) ───────────

-- Built-ins for every existing tenant.
insert into public.tenant_role_definitions (tenant_id, name, is_builtin, permissions)
select t.id, b.name, true, '[]'::jsonb
from public.tenants t
cross join (values ('member'), ('editor'), ('tenant-admin')) as b(name)
on conflict (tenant_id, lower(name)) do nothing;

-- Preserve role names already in use as non-builtin definitions so existing
-- memberships and object_role_policies stay valid under the new triggers.
insert into public.tenant_role_definitions (tenant_id, name, is_builtin, permissions)
select distinct tu.tenant_id, r.role_name, false, '[]'::jsonb
from public.tenant_users tu
cross join lateral unnest(tu.tenant_roles) as r(role_name)
where r.role_name <> ''
on conflict (tenant_id, lower(name)) do nothing;

insert into public.tenant_role_definitions (tenant_id, name, is_builtin, permissions)
select distinct orp.tenant_id, orp.role_name, false, '[]'::jsonb
from public.object_role_policies orp
where orp.role_name <> ''
on conflict (tenant_id, lower(name)) do nothing;

-- ─── 3. Validation triggers ─────────────────────────────────────────────────

-- 3a. tenant_users.tenant_roles: every element must be an existing definition
--     name of that tenant; the reserved 'tenant-admin' built-in is never
--     assignable as a mere role (admin authority lives in is_tenant_admin).
create or replace function public.validate_tenant_roles_write()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_role text;
begin
  if new.tenant_roles is null then
    new.tenant_roles := '{}'::text[];
  end if;
  foreach v_role in array new.tenant_roles loop
    if v_role = 'tenant-admin' then
      raise exception 'tenant_roles: the built-in "tenant-admin" is reserved and cannot be assigned as a role'
        using errcode = 'check_violation';
    end if;
    if v_role <> '' and not exists (
      select 1 from public.tenant_role_definitions d
      where d.tenant_id = new.tenant_id and lower(d.name) = lower(v_role)
    ) then
      raise exception 'tenant_roles: unknown role "%" for this workspace (define it first)', v_role
        using errcode = 'foreign_key_violation';
    end if;
  end loop;
  return new;
end;
$$;

drop trigger if exists trg_validate_tenant_roles_write on public.tenant_users;
create trigger trg_validate_tenant_roles_write
  before insert or update of tenant_roles on public.tenant_users
  for each row
  execute function public.validate_tenant_roles_write();

-- 3b. object_role_policies.role_name: same definition existence requirement
--     (v3 allowed free text; the by-name validation closes it).
create or replace function public.validate_object_role_policy_name()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.role_name is null or new.role_name = '' then
    raise exception 'object_role_policies.role_name must not be empty' using errcode = 'check_violation';
  end if;
  if not exists (
    select 1 from public.tenant_role_definitions d
    where d.tenant_id = new.tenant_id and lower(d.name) = lower(new.role_name)
  ) then
    raise exception 'object_role_policies: unknown role "%" for this workspace (define it first)', new.role_name
      using errcode = 'foreign_key_violation';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_validate_object_role_policy_name on public.object_role_policies;
create trigger trg_validate_object_role_policy_name
  before insert or update of role_name on public.object_role_policies
  for each row
  execute function public.validate_object_role_policy_name();

-- 3c. Built-in immutability: name/is_builtin/permissions changes and deletes
--     are rejected for built-ins; description edits remain allowed.
create or replace function public.protect_builtin_tenant_role_definitions()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'DELETE' then
    if old.is_builtin then
      raise exception 'built-in tenant roles cannot be deleted' using errcode = 'check_violation';
    end if;
    return old;
  end if;
  -- UPDATE
  if old.is_builtin then
    if lower(new.name) <> lower(old.name)
       or new.is_builtin <> old.is_builtin
       or new.permissions is distinct from old.permissions then
      raise exception 'built-in tenant roles are immutable (name/is_builtin/permissions)'
        using errcode = 'check_violation';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_protect_builtin_tenant_role_definitions on public.tenant_role_definitions;
create trigger trg_protect_builtin_tenant_role_definitions
  before update or delete on public.tenant_role_definitions
  for each row
  execute function public.protect_builtin_tenant_role_definitions();

-- ─── 4. Helpers ──────────────────────────────────────────────────────────────

-- DB truth, cross-tenant safe (explicit user id), support-grant liveness
-- honoured like is_tenant_member (202612010006). Used by RLS and guards.
create or replace function public.has_tenant_role(target_tenant_id uuid, target_user_id uuid, p_role text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.tenant_users tu
    left join public.tenant_support_grants tsg on tsg.id = tu.support_grant_id
    where tu.tenant_id = target_tenant_id
      and tu.user_id = target_user_id
      and tu.status = 'active'
      and p_role = any (tu.tenant_roles)
      and (tu.support_grant_id is null or (tsg.revoked_at is null and tsg.expires_at > now()))
  )
$$;

-- Claim check with DB re-verification: the JWT claim names the active
-- membership's roles (display), the DB row authorizes (lease semantics,
-- plan §4.3 item 4).
create or replace function public.current_tenant_role(p_role text)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_claims jsonb;
  v_tenant uuid;
begin
  v_claims := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
  if v_claims is null then
    return false;
  end if;
  v_tenant := nullif(v_claims ->> 'tenant_id', '')::uuid;
  if v_tenant is null then
    return false;
  end if;
  if not (v_claims -> 'tenant_roles') ? p_role then
    return false;
  end if;
  return public.has_tenant_role(v_tenant, public.current_user_id(), p_role);
end;
$$;

-- App-referencable permission tags (plan §4.3 item 3): union of the
-- definitions' permission tags for the caller's roles in a workspace.
create or replace function public.list_my_tenant_permissions(p_tenant_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_roles text[];
  v_user uuid;
begin
  v_user := public.current_user_id();
  if not public.is_tenant_member(p_tenant_id) then
    raise exception 'not a member of this workspace' using errcode = 'insufficient_privilege';
  end if;

  select tu.tenant_roles into v_roles
  from public.tenant_users tu
  where tu.tenant_id = p_tenant_id and tu.user_id = v_user and tu.status = 'active';

  return coalesce((
    select jsonb_agg(distinct perm) || '[]'::jsonb
    from public.tenant_role_definitions d
    cross join lateral jsonb_array_elements_text(d.permissions) as perm
    where d.tenant_id = p_tenant_id
      and lower(d.name) = any (select lower(r) from unnest(v_roles) r)
  ), '[]'::jsonb);
end;
$$;

revoke execute on function public.list_my_tenant_permissions(uuid) from anon;
grant execute on function public.list_my_tenant_permissions(uuid) to authenticated;
revoke execute on function public.has_tenant_role(uuid, uuid, text) from anon;
grant execute on function public.has_tenant_role(uuid, uuid, text) to authenticated;
revoke execute on function public.current_tenant_role(text) from anon;
grant execute on function public.current_tenant_role(text) to authenticated;
