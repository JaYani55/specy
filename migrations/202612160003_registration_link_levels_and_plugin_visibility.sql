-- 202612160003_registration_link_levels_and_plugin_visibility.sql
--
-- Sub-Tenancy Rework 2 (Chunk 1.7) — Phase A items 4/5/7.
--
--   1. tenant_registration_links.member_level: the link creator decides at
--      creation time what an accepted account becomes (§2.2 / D37):
--        'benutzer' (default) → membership scoped to a newly provisioned
--                               user_bound sub-workspace (SSO identity),
--        'team'               → workspace ROOT membership (staff tier).
--      The level answers WHERE the membership lives; the existing
--      tenant_roles array answers WHAT the identity may do.
--      Fixed-mode links (sub_tenant_id set) are forced to 'benutzer'.
--   2. list_my_sub_tenant_memberships(): SECURITY DEFINER RPC for the
--      /onboarding overview cards (§2.4 / D41 / CI-40). The Chunk 1.6
--      sub_tenants RLS narrowing (own scope / own bound user) cannot express
--      cross-tenant explicit sub-workspaces; this RPC resolves by
--      current_user_id() against tenant_users instead — read-only, no table
--      policy change.
--   3. plugins.required_roles: super-admin-managed visibility override
--      (§2.7 / D43). NULL = plugin-declared access.anyRole baseline; {}
--      (empty array) = visible to every authenticated account; non-empty =
--      any-of match against the JWT user_roles. Write enforcement is
--      claim-based at the API route (the existing admin_update_plugins RLS
--      admits 'admin' too, and column grants cannot distinguish super-admin
--      sessions under the `authenticated` PostgREST role).
--
-- Idempotent: guarded ALTERs / CREATE OR REPLACE / conditional constraints.

-- ─── 1. Registration-link permission levels ──────────────────────────────────

alter table public.tenant_registration_links
  add column if not exists member_level text not null default 'benutzer';

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'tenant_registration_links_member_level_check'
  ) then
    alter table public.tenant_registration_links
      add constraint tenant_registration_links_member_level_check
      check (member_level in ('benutzer', 'team'));
  end if;

  -- A fixed sub-tenant link can never confer workspace access (CI-43).
  if not exists (
    select 1 from pg_constraint where conname = 'tenant_registration_links_fixed_mode_level_check'
  ) then
    alter table public.tenant_registration_links
      add constraint tenant_registration_links_fixed_mode_level_check
      check (sub_tenant_id is null or member_level = 'benutzer');
  end if;
end $$;

-- ─── 2. Cross-tenant sub-tenant membership list (overview cards) ─────────────

create or replace function public.list_my_sub_tenant_memberships()
returns table (
  tenant_id uuid,
  tenant_name text,
  sub_tenant_id uuid,
  sub_tenant_name text,
  created_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  select
    t.id,
    t.name,
    st.id,
    st.name,
    tu.created_at
  from public.tenant_users tu
  join public.tenants t on t.id = tu.tenant_id
  join public.sub_tenants st on st.id = tu.sub_tenant_id
  where tu.user_id = public.current_user_id()
    and tu.status = 'active'
    and tu.sub_tenant_id is not null
    and st.status = 'active'
  order by t.name asc, st.name asc
$$;

revoke execute on function public.list_my_sub_tenant_memberships() from anon, public;
grant execute on function public.list_my_sub_tenant_memberships() to authenticated;

-- ─── 3. Plugin visibility override (super-admin-managed) ─────────────────────

alter table public.plugins
  add column if not exists required_roles text[] null;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'plugins_required_roles_check'
  ) then
    alter table public.plugins
      add constraint plugins_required_roles_check
      check (required_roles is null or required_roles = '{}'::text[] or (
        jsonb_typeof(to_jsonb(required_roles)) = 'array'
        and (select bool_and(length(btrim(role)) between 1 and 64) from unnest(required_roles) as u(role))
      ));
  end if;
end $$;
