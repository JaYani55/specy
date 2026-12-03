-- 202612010006_tenant_support_grants.sql
-- RBAC Rework Phase C (specs/plans/rbac-rework.md §4 Phase C item 7).
--
-- Semantics: a super-admin holds NO implicit tenant content access and NO
-- viewing rights per se. To work in a workspace, a super-admin becomes a
-- member like any other user — rights come from the ordinary tenant_users
-- membership + tenant_roles, evaluated by the same RLS helpers as everyone
-- else.
--
-- public.tenant_support_grants is a SELF-GRANT ledger + expiry mechanism:
--   * creating a grant creates the matching tenant_users membership
--     (done by the operator script in one transaction — the ledger row is the
--     authority, the membership the vehicle),
--   * revocation (an UPDATE setting revoked_at) flips the membership to
--     'suspended' via trigger,
--   * wall-clock expiry has NO trigger — Postgres fires nothing when
--     expires_at passes — so expiry is enforced DIRECTLY INSIDE the access
--     helpers (is_tenant_member, is_tenant_admin,
--     can_administer_user_in_tenant, can_access_tenant_scope): any membership
--     carrying support_grant_id requires a live ledger row
--     (revoked_at IS NULL AND expires_at > now()). Including the admin helpers
--     closes the escalation path where an expired grant could still perform
--     tenant-admin mutations (tenant_users, object_role_policies,
--     frontend_publish_tokens). Revocation and expiry therefore cut RLS off
--     instantaneously with zero cron dependency.
--
-- Self-grant is NOT exposed via API or UI: no route, no console surface, no
-- MCP tool. Only invocation path: scripts/support-access.mjs with service
-- credentials. There is deliberately NO RPC for self-grant (nothing to
-- REVOKE from authenticated — the table's RLS only permits super-admin).
--
-- public.has_active_support_grant(p_tenant_id) exists ONLY as a consistency
-- guard — never an access path.
--
-- Idempotent.

-- ─── 1. Ledger + audit ───────────────────────────────────────────────────────

create table if not exists public.tenant_support_grants (
  id uuid not null default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  support_user_id uuid not null references auth.users(id) on delete cascade,
  granted_by uuid not null references auth.users(id) on delete cascade,
  reason text not null,
  expires_at timestamptz not null,
  revoked_at timestamptz null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint tenant_support_grants_pkey primary key (id),
  constraint tenant_support_grants_reason_check check (length(trim(reason)) > 0),
  constraint tenant_support_grants_expiry_check check (expires_at > created_at)
) tablespace pg_default;

create index if not exists idx_tenant_support_grants_tenant
  on public.tenant_support_grants (tenant_id) tablespace pg_default;
create index if not exists idx_tenant_support_grants_support_user
  on public.tenant_support_grants (support_user_id) tablespace pg_default;

create table if not exists public.tenant_support_grants_audit (
  id uuid not null default gen_random_uuid(),
  grant_id uuid not null,
  action text not null,
  actor_user_id uuid null,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint tenant_support_grants_audit_pkey primary key (id)
) tablespace pg_default;

alter table public.tenant_support_grants enable row level security;
alter table public.tenant_support_grants_audit enable row level security;

-- Ledger: super-admin only (platform table; ordinary memberships see nothing).
drop policy if exists "super_admin_select_tenant_support_grants" on public.tenant_support_grants;
create policy "super_admin_select_tenant_support_grants"
  on public.tenant_support_grants
  for select
  to authenticated
  using (public.is_super_admin());

drop policy if exists "super_admin_insert_tenant_support_grants" on public.tenant_support_grants;
create policy "super_admin_insert_tenant_support_grants"
  on public.tenant_support_grants
  for insert
  to authenticated
  with check (public.is_super_admin());

drop policy if exists "super_admin_update_tenant_support_grants" on public.tenant_support_grants;
create policy "super_admin_update_tenant_support_grants"
  on public.tenant_support_grants
  for update
  to authenticated
  using (public.is_super_admin())
  with check (public.is_super_admin());

-- Audit: super-admin read-only; writes happen via the audit trigger (definer).
drop policy if exists "super_admin_select_tenant_support_grants_audit" on public.tenant_support_grants_audit;
create policy "super_admin_select_tenant_support_grants_audit"
  on public.tenant_support_grants_audit
  for select
  to authenticated
  using (public.is_super_admin());

-- ─── 2. Audit trigger ────────────────────────────────────────────────────────

create or replace function public.tenant_support_grants_audit_trigger()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    insert into public.tenant_support_grants_audit (grant_id, action, actor_user_id, details)
    values (new.id, 'create', new.granted_by,
            jsonb_build_object('tenant_id', new.tenant_id, 'support_user_id', new.support_user_id,
                               'expires_at', new.expires_at, 'reason', new.reason));
    return new;
  elsif tg_op = 'UPDATE' then
    if new.revoked_at is not null and old.revoked_at is null then
      insert into public.tenant_support_grants_audit (grant_id, action, actor_user_id, details)
      values (new.id, 'revoke', public.current_user_id(),
              jsonb_build_object('revoked_at', new.revoked_at));
    end if;
    return new;
  end if;
  return coalesce(new, old);
end;
$$;

drop trigger if exists trg_tenant_support_grants_audit on public.tenant_support_grants;
create trigger trg_tenant_support_grants_audit
  after insert or update on public.tenant_support_grants
  for each row
  execute function public.tenant_support_grants_audit_trigger();

-- ─── 3. Membership linkage + revocation flip ─────────────────────────────────

alter table public.tenant_users
  add column if not exists support_grant_id uuid null references public.tenant_support_grants(id) on delete set null;

create index if not exists idx_tenant_users_support_grant
  on public.tenant_users (support_grant_id) tablespace pg_default
  where support_grant_id is not null;

-- Revocation flips the linked membership to 'suspended' (immediate RLS cutoff).
create or replace function public.tenant_support_grant_revoke_membership()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.revoked_at is not null and old.revoked_at is null then
    update public.tenant_users
    set status = 'suspended'
    where support_grant_id = new.id
      and status = 'active';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_tenant_support_grant_revoke on public.tenant_support_grants;
create trigger trg_tenant_support_grant_revoke
  after update on public.tenant_support_grants
  for each row
  execute function public.tenant_support_grant_revoke_membership();

-- ─── 4. Expiry-enforcing helper redefinitions ────────────────────────────────
-- Every membership-based helper now requires, when support_grant_id IS NOT
-- NULL, a ledger row with revoked_at IS NULL AND expires_at > now().

create or replace function public.is_tenant_member(target_tenant_id uuid, target_user_id uuid default public.current_user_id())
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
      and (tu.support_grant_id is null or (tsg.revoked_at is null and tsg.expires_at > now()))
  )
$$;

create or replace function public.is_tenant_admin(target_tenant_id uuid, target_user_id uuid default public.current_user_id())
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
      and tu.is_tenant_admin
      and (tu.support_grant_id is null or (tsg.revoked_at is null and tsg.expires_at > now()))
  )
$$;

create or replace function public.can_administer_user_in_tenant(target_tenant_id uuid, target_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.is_tenant_admin(target_tenant_id)
    or (
      target_user_id = public.current_user_id()
      and public.is_tenant_member(target_tenant_id)
    )
$$;

-- can_access_tenant_scope: strip nothing here (is_content_admin arm is
-- removed by 202612010007) but the membership arm now enforces grant liveness
-- transitively via is_tenant_root_member → is_tenant_member-family checks.
-- Re-asserted with the live-grant root check for direct clarity.
create or replace function public.is_tenant_root_member(p_tenant_id uuid)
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
    where tu.tenant_id = p_tenant_id
      and tu.user_id = public.current_user_id()
      and tu.status = 'active'
      and (tu.sub_tenant_id is null or tu.is_tenant_admin)
      and (tu.support_grant_id is null or (tsg.revoked_at is null and tsg.expires_at > now()))
  )
$$;

-- ─── 5. Consistency guard (NOT an access path) ───────────────────────────────

create or replace function public.has_active_support_grant(p_tenant_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.tenant_support_grants tsg
    where tsg.tenant_id = p_tenant_id
      and tsg.support_user_id = public.current_user_id()
      and tsg.revoked_at is null
      and tsg.expires_at > now()
  )
$$;

revoke execute on function public.has_active_support_grant(uuid) from anon, public;
