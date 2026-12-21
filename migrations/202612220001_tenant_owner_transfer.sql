-- 202612220001_tenant_owner_transfer.sql
-- Tenant ownership pointer + audited ownership transfer.
--
-- Problem: workspace "ownership" in this codebase is purely the
-- tenant_users membership row (is_tenant_admin = true, status = 'active');
-- tenants.created_by is informational only. There is no explicit, auditable
-- ownership-transfer operation — recovery (e.g. an owner losing access) means
-- hand-editing membership rows.
--
-- Design (decision: pointer + materialization, NEVER a second claim source):
--   * tenants.owner_user_id is METADATA: an explicit pointer to the primary
--     owner. The custom access token hook and every RLS helper keep deriving
--     claims/access SOLELY from active tenant_users memberships (invariant
--     CI-6). owner_user_id is deliberately NOT referenced by the hook or any
--     access helper — reading it there would reintroduce the v1 bug class
--     (implicit reach from a non-membership source).
--   * The pointer is STRUCTURALLY enforced to match reality:
--       - BEFORE INSERT on tenants: owner_user_id defaults to created_by
--         (the AFTER INSERT bootstrap trigger creates the matching admin
--         membership — 202605240001).
--       - A DEFERRED constraint trigger validates at COMMIT that a non-null
--         owner holds an ACTIVE root-scope membership. Deferred so the
--         bootstrap ordering (tenant insert → membership insert) can never
--         false-reject, regardless of trigger firing order.
--       - An AFTER trigger on tenant_users repairs the pointer when the
--         owner's membership dies (row deleted or deactivated) — including
--         user deletion cascades and support-grant revocation flows —
--         releasing ownership with an audit row instead of blocking the
--         removal (blocking would break cascade deletes).
--   * Transfer happens ONLY through the audited RPC
--     transfer_tenant_ownership(): atomically moves the pointer AND
--     materializes the new owner's root-scope admin membership. The RPC is
--     revoked from anon/authenticated (service-key / operator runbook only —
--     same governance class as the support-grant ledger). Raw SQL edits of
--     owner_user_id are structurally rejected unless the invariant holds.
--
-- Backfill: owner_user_id ← created_by (when the creator still holds an
-- active root membership), else ← earliest active root admin member;
-- unresolvable tenants stay ownerless (NULL is a valid state) and are logged
-- via RAISE WARNING for the operator.
--
-- Idempotent.

-- ─── 1. Column + lookup index ────────────────────────────────────────────────

alter table public.tenants
  add column if not exists owner_user_id uuid null references public.user_profile(user_id) on delete set null;

create index if not exists idx_tenants_owner_user_id
  on public.tenants (owner_user_id) tablespace pg_default
  where owner_user_id is not null;

-- ─── 2. Audit table (mirrors tenant_support_grants_audit) ────────────────────

create table if not exists public.tenant_ownership_transfers (
  id uuid not null default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  old_owner_user_id uuid null,
  new_owner_user_id uuid null,
  actor_user_id uuid null references public.user_profile(user_id) on delete set null,
  action text not null default 'transfer',
  reason text not null,
  created_at timestamptz not null default now(),
  constraint tenant_ownership_transfers_pkey primary key (id),
  constraint tenant_ownership_transfers_reason_check check (length(trim(reason)) > 0),
  constraint tenant_ownership_transfers_action_check check (action in ('transfer', 'auto-release'))
) tablespace pg_default;

create index if not exists idx_tenant_ownership_transfers_tenant
  on public.tenant_ownership_transfers (tenant_id, created_at desc) tablespace pg_default;

alter table public.tenant_ownership_transfers enable row level security;

-- Read: super-admin only. Writes happen exclusively via the transfer RPC and
-- the pointer-repair trigger (both security definer) — no direct policies.
drop policy if exists "super_admin_select_tenant_ownership_transfers" on public.tenant_ownership_transfers;
create policy "super_admin_select_tenant_ownership_transfers"
  on public.tenant_ownership_transfers
  for select
  to authenticated
  using (public.is_super_admin());

-- ─── 3. New-tenant sync: owner pointer defaults to the creator ───────────────

create or replace function public.sync_tenant_owner_on_insert()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  new.owner_user_id := coalesce(new.owner_user_id, new.created_by);
  return new;
end;
$$;

drop trigger if exists trg_tenants_sync_owner_on_insert on public.tenants;
create trigger trg_tenants_sync_owner_on_insert
  before insert on public.tenants
  for each row
  execute function public.sync_tenant_owner_on_insert();

-- ─── 4. Invariant: non-null owner ⇒ active root-scope membership ─────────────
-- Validated at COMMIT (deferred) so the membership bootstrap trigger and the
-- transfer RPC always run before the check. Fires on INSERT and UPDATE; tenant
-- DELETE never schedules it (no cascade hazard).

create or replace function public.validate_tenant_owner_membership()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.owner_user_id is not null and not exists (
    select 1 from public.tenant_users tu
    where tu.tenant_id = new.id
      and tu.user_id = new.owner_user_id
      and tu.status = 'active'
      and tu.sub_tenant_id is null
  ) then
    raise exception 'tenant %: owner_user_id % does not hold an active root-scope membership — transfer ownership via transfer_tenant_ownership()',
      new.id, new.owner_user_id
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_tenants_owner_membership_invariant on public.tenants;
create constraint trigger trg_tenants_owner_membership_invariant
  after insert or update on public.tenants
  deferrable initially deferred
  for each row
  execute function public.validate_tenant_owner_membership();

-- ─── 5. Repair: owner membership dies ⇒ release the pointer (audited) ────────
-- Nulls (never blocks): blocking would break user-deletion cascades and
-- support-grant revocation flows. The release itself is audited.

create or replace function public.release_orphaned_tenant_owner()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tenant uuid;
  v_user uuid;
  v_released integer;
begin
  if tg_op = 'DELETE' then
    v_tenant := old.tenant_id;
    v_user := old.user_id;
  else
    -- Only act when the membership actually leaves the active state.
    if new.status = 'active' then
      return null;
    end if;
    v_tenant := old.tenant_id;
    v_user := old.user_id;
  end if;

  -- Only relevant when the dying row belonged to the tenant's owner.
  if not exists (
    select 1 from public.tenants t
    where t.id = v_tenant
      and t.owner_user_id = v_user
  ) then
    return null;
  end if;

  -- A different active root-scope membership of the same user (e.g. the row
  -- was re-scoped) keeps the ownership alive.
  if exists (
    select 1 from public.tenant_users tu
    where tu.tenant_id = v_tenant
      and tu.user_id = v_user
      and tu.status = 'active'
      and tu.sub_tenant_id is null
  ) then
    return null;
  end if;

  update public.tenants t
    set owner_user_id = null
    where t.id = v_tenant
      and t.owner_user_id = v_user;
  get diagnostics v_released = row_count;

  if v_released > 0 then
    insert into public.tenant_ownership_transfers (tenant_id, old_owner_user_id, new_owner_user_id, actor_user_id, action, reason)
    values (v_tenant, v_user, null, null, 'auto-release',
            'owner membership left the active state (row deleted or deactivated) — ownership released automatically');
  end if;

  return null; -- AFTER trigger
end;
$$;

drop trigger if exists trg_tenant_users_release_orphaned_owner_delete on public.tenant_users;
create trigger trg_tenant_users_release_orphaned_owner_delete
  after delete on public.tenant_users
  for each row
  execute function public.release_orphaned_tenant_owner();

drop trigger if exists trg_tenant_users_release_orphaned_owner_status on public.tenant_users;
create trigger trg_tenant_users_release_orphaned_owner_status
  after update of status on public.tenant_users
  for each row
  when (old.status = 'active' and new.status <> 'active')
  execute function public.release_orphaned_tenant_owner();

-- ─── 6. Backfill ─────────────────────────────────────────────────────────────
-- Priority: created_by (with surviving active root membership) → earliest
-- active root admin member. Unresolvable tenants stay NULL and are logged.

do $$
declare
  v_fallback uuid;
  v_unresolved int := 0;
  -- NOT named "t": a PL/pgSQL variable would shadow the SQL table alias "t"
  -- in statement (a) and fail with "record \"t\" is not assigned yet".
  v_row record;
begin
  -- a) Creator still holds an active root-scope membership.
  update public.tenants t
    set owner_user_id = t.created_by
    where t.owner_user_id is null
      and t.created_by is not null
      and exists (
        select 1 from public.tenant_users tu
        where tu.tenant_id = t.id
          and tu.user_id = t.created_by
          and tu.status = 'active'
          and tu.sub_tenant_id is null
      );

  -- b) Fallback: earliest active root-scope admin member.
  for v_row in
    select tn.id, tn.slug from public.tenants tn where tn.owner_user_id is null
  loop
    select tu.user_id into v_fallback
    from public.tenant_users tu
    where tu.tenant_id = v_row.id
      and tu.status = 'active'
      and tu.is_tenant_admin
      and tu.sub_tenant_id is null
    order by tu.created_at asc, tu.user_id asc
    limit 1;

    if v_fallback is not null then
      update public.tenants
        set owner_user_id = v_fallback
        where id = v_row.id;
    else
      v_unresolved := v_unresolved + 1;
      raise warning 'tenant % (%) has no resolvable owner — owner_user_id stays null; assign via transfer_tenant_ownership()',
        v_row.id, v_row.slug;
    end if;
  end loop;

  raise notice 'tenant owner backfill complete — % tenant(s) left ownerless', v_unresolved;
end $$;

-- ─── 7. Audited transfer RPC (service-key / operator runbook only) ───────────

create or replace function public.transfer_tenant_ownership(
  p_tenant_id uuid,
  p_new_owner_user_id uuid,
  p_reason text
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_old_owner uuid;
  v_actor uuid;
begin
  if p_reason is null or length(btrim(p_reason)) = 0 then
    raise exception 'transfer_tenant_ownership: a non-empty reason is required'
      using errcode = 'check_violation';
  end if;

  if not exists (select 1 from public.tenants t where t.id = p_tenant_id) then
    raise exception 'transfer_tenant_ownership: tenant % not found', p_tenant_id
      using errcode = 'foreign_key_violation';
  end if;

  if not exists (
    select 1 from public.user_profile up where up.user_id = p_new_owner_user_id
  ) then
    raise exception 'transfer_tenant_ownership: target user % not found', p_new_owner_user_id
      using errcode = 'foreign_key_violation';
  end if;

  select t.owner_user_id into v_old_owner
  from public.tenants t
  where t.id = p_tenant_id;

  if v_old_owner is not null and v_old_owner = p_new_owner_user_id then
    raise exception 'transfer_tenant_ownership: user % is already the owner of tenant %',
      p_new_owner_user_id, p_tenant_id
      using errcode = 'check_violation';
  end if;

  -- Move the pointer. The deferred invariant trigger validates at COMMIT —
  -- after the membership materialization below.
  update public.tenants
    set owner_user_id = p_new_owner_user_id
    where id = p_tenant_id;

  -- Materialize the new owner's root-scope admin membership (CI-6: claims
  -- derive from the membership row, never from the pointer).
  insert into public.tenant_users (tenant_id, user_id, is_tenant_admin, status, invited_by)
  values (p_tenant_id, p_new_owner_user_id, true, 'active', p_new_owner_user_id)
  on conflict (tenant_id, user_id, coalesce(sub_tenant_id, '00000000-0000-0000-0000-000000000000'::uuid)) do update
    set is_tenant_admin = true,
        status = 'active',
        updated_at = now();

  -- Actor is recorded only when the caller carries a resolvable user JWT
  -- (service-key callers are platform infrastructure, not a person).
  v_actor := public.current_user_id();
  if v_actor is not null and not exists (
    select 1 from public.user_profile up where up.user_id = v_actor
  ) then
    v_actor := null;
  end if;

  insert into public.tenant_ownership_transfers (tenant_id, old_owner_user_id, new_owner_user_id, actor_user_id, action, reason)
  values (p_tenant_id, v_old_owner, p_new_owner_user_id, v_actor, 'transfer', btrim(p_reason));

  return p_new_owner_user_id;
end;
$$;

revoke execute on function public.transfer_tenant_ownership(uuid, uuid, text) from anon, authenticated, public;
grant execute on function public.transfer_tenant_ownership(uuid, uuid, text) to service_role;
