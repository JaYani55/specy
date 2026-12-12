-- 202612140001_sub_workspace_lifecycle.sql
--
-- Sub-Workspace Lifecycle & Organization Onboarding (Chunk 1.6, Phase A) —
-- specs/plans/sub-workspace-lifecycle-and-organization-onboarding.md.
--
--   * sub_tenants gains `kind` ('explicit' | 'user_bound') and
--     `bound_user_id` — the explicit user↔sub-workspace binding (D28).
--     `created_by` records the INVITING ADMIN and cannot serve as the
--     binding; the 1:1 membership trigger (CI-23) keys on bound_user_id.
--   * tenant_users triggers: user_bound 1:1 enforcement, DB-level block for
--     bindings to non-active (archived) sub-workspaces, and orphaned
--     active_tenant_id hygiene on membership removal (CI-25).
--   * user_profile.allow_independent_workspace — per-user super-admin option
--     gating POST /api/tenants/self (D26).
--   * provision_user_bound_sub_tenant() — single shared provisioning path
--     (K20) with the <Username>-<Arbeitsbereichsname> naming convention (D23/D24).
--   * delete_sub_tenant() — the ONLY deletion implementation (D22): content
--     reassignment (default) vs explicit deletion, PAT revocation (never
--     re-scoping, CI-21), registration-link invalidation, entry-grant
--     cleanup, audit. service_role-only; authority keys on the explicit
--     p_actor_user_id parameter (current_user_id() is NULL under service_role).
--   * seed_builtin_tenant_role_definitions trigger — every new workspace is
--     born with the member/editor/tenant-admin built-ins (202612080001 seeded
--     only tenants existing at migration time; the only pre-existing
--     AFTER INSERT trigger on tenants bootstraps the owner membership, not
--     role definitions), plus an idempotent backfill for existing gaps.
--   * sub_tenants RLS select narrowed (CI-26): sub-tenant-scoped members see
--     only sub-workspaces they belong to; root members/admins keep full read.
--
-- Idempotent (IF NOT EXISTS / CREATE OR REPLACE / DROP POLICY IF EXISTS /
-- constraint existence guarded via pg_constraint).

-- ─── 1. sub_tenants: kind + bound_user_id ────────────────────────────────────

alter table public.sub_tenants
  add column if not exists kind text not null default 'explicit';

alter table public.sub_tenants
  add column if not exists bound_user_id uuid null references auth.users(id) on delete set null;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'sub_tenants_kind_check'
      and conrelid = 'public.sub_tenants'::regclass
  ) then
    alter table public.sub_tenants
      add constraint sub_tenants_kind_check
      check ((kind)::text = any (array['explicit'::text, 'user_bound'::text]));
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'sub_tenants_bound_user_consistency'
      and conrelid = 'public.sub_tenants'::regclass
  ) then
    alter table public.sub_tenants
      add constraint sub_tenants_bound_user_consistency
      check (
        (kind = 'user_bound' and bound_user_id is not null)
        or (kind = 'explicit' and bound_user_id is null)
      );
  end if;
end $$;

create index if not exists idx_sub_tenants_bound_user
  on public.sub_tenants (bound_user_id) tablespace pg_default;

-- ─── 2. user_profile: self-service workspace creation flag (D26) ─────────────

alter table public.user_profile
  add column if not exists allow_independent_workspace boolean not null default true;

-- ─── 3. tenant_users triggers ────────────────────────────────────────────────

-- 3a. Sub-workspace binding guard: a membership may only reference an ACTIVE
--     sub-workspace, and a `user_bound` sub-workspace accepts ONLY its bound
--     user (1:1, CI-23). Archival therefore blocks new bindings in the
--     database, not only in the API.
create or replace function public.validate_tenant_users_sub_tenant_binding()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_kind text;
  v_status text;
  v_bound_user uuid;
begin
  if new.sub_tenant_id is null then
    return new;
  end if;

  select kind, status, bound_user_id
    into v_kind, v_status, v_bound_user
    from public.sub_tenants
    where id = new.sub_tenant_id;

  if v_status is distinct from 'active' then
    raise exception
      'tenant_users: sub-workspace % is not active (status "%") — new bindings are blocked',
      new.sub_tenant_id, coalesce(v_status, 'unknown')
      using errcode = 'check_violation';
  end if;

  if v_kind = 'user_bound' and new.user_id is distinct from v_bound_user then
    raise exception
      'tenant_users: sub-workspace % is user-bound to % — only the bound user can hold this membership',
      new.sub_tenant_id, v_bound_user
      using errcode = 'check_violation';
  end if;

  return new;
end;
$$;

drop trigger if exists trg_tenant_users_sub_tenant_binding on public.tenant_users;
create trigger trg_tenant_users_sub_tenant_binding
  before insert or update of sub_tenant_id, user_id, status on public.tenant_users
  for each row
  execute function public.validate_tenant_users_sub_tenant_binding();

-- 3b. Orphaned active_tenant_id hygiene (CI-25): when a membership is removed
--     or deactivated and it was the user's active workspace (with no other
--     active membership in that tenant left), clear the stale pointer.
--     current_tenant_id() already ignores a non-backed pointer via its
--     exists-check, but the stale UUID must not survive.
create or replace function public.clear_orphaned_active_tenant()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tenant uuid;
  v_user uuid;
begin
  if tg_op = 'DELETE' then
    v_tenant := old.tenant_id;
    v_user := old.user_id;
  else
    if old.status = 'active' and new.status = 'active' then
      return null; -- status unchanged in substance
    end if;
    v_tenant := old.tenant_id;
    v_user := old.user_id;
  end if;

  if not exists (
    select 1 from public.tenant_users tu
    where tu.tenant_id = v_tenant
      and tu.user_id = v_user
      and tu.status = 'active'
  ) then
    update public.user_profile
      set active_tenant_id = null
      where user_id = v_user
        and active_tenant_id = v_tenant;
  end if;

  return null; -- AFTER trigger
end;
$$;

drop trigger if exists trg_tenant_users_clear_orphaned_active_delete on public.tenant_users;
create trigger trg_tenant_users_clear_orphaned_active_delete
  after delete on public.tenant_users
  for each row
  execute function public.clear_orphaned_active_tenant();

drop trigger if exists trg_tenant_users_clear_orphaned_active_status on public.tenant_users;
create trigger trg_tenant_users_clear_orphaned_active_status
  after update of status on public.tenant_users
  for each row
  when (old.status = 'active' and new.status <> 'active')
  execute function public.clear_orphaned_active_tenant();

-- ─── 4. Shared provisioning RPC (K20) ────────────────────────────────────────

-- Single implementation of the user_bound sub-workspace provisioning:
-- display name `<Username>-<Arbeitsbereichsname>` (creation-time snapshot,
-- D23), slug derived with the same transliteration rules as schema slugs
-- (mirrors generateSubTenantSlug in api/routes/subTenants.ts) with uniqueness
-- suffixing. `created_by` records the inviting admin when one is supplied
-- (admin-side provisioning), else the user themselves (self-registration —
-- the previous tenantRegistration.ts behavior).
create or replace function public.provision_user_bound_sub_tenant(
  p_tenant_id uuid,
  p_user_id uuid,
  p_username text,
  p_actor_user_id uuid default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tenant_name text;
  v_display text;
  v_base text;
  v_candidate text;
  v_suffix int := 2;
  v_id uuid;
begin
  if p_tenant_id is null or p_user_id is null then
    raise exception 'provision_user_bound_sub_tenant: tenant and user are required'
      using errcode = '22023';
  end if;

  select name into v_tenant_name from public.tenants where id = p_tenant_id;
  if v_tenant_name is null then
    raise exception 'provision_user_bound_sub_tenant: workspace % not found', p_tenant_id
      using errcode = 'foreign_key_violation';
  end if;

  v_display := coalesce(nullif(btrim(p_username), ''), 'Mitglied')
    || '-' || coalesce(nullif(btrim(v_tenant_name), ''), 'Arbeitsbereich');

  -- Slugify the display name (same rules as api/routes/subTenants.ts).
  v_base := lower(v_display);
  v_base := replace(replace(replace(v_base, 'ä', 'ae'), 'ö', 'oe'), 'ü', 'ue');
  v_base := replace(v_base, 'ß', 'ss');
  v_base := regexp_replace(v_base, '[^a-z0-9\s-]', '', 'g');
  v_base := regexp_replace(v_base, '\s+', '-', 'g');
  v_base := regexp_replace(v_base, '-+', '-', 'g');
  v_base := regexp_replace(v_base, '^-|-$', '', 'g');
  if v_base = '' then
    v_base := 'sub-tenant';
  end if;

  v_candidate := v_base;
  while exists (
    select 1 from public.sub_tenants
    where tenant_id = p_tenant_id and slug = v_candidate
  ) loop
    v_candidate := v_base || '-' || v_suffix;
    v_suffix := v_suffix + 1;
  end loop;

  insert into public.sub_tenants (tenant_id, slug, name, kind, bound_user_id, created_by)
  values (p_tenant_id, v_candidate, v_display, 'user_bound', p_user_id,
          coalesce(p_actor_user_id, p_user_id))
  returning id into v_id;

  return v_id;
end;
$$;

revoke execute on function public.provision_user_bound_sub_tenant(uuid, uuid, text, uuid)
  from anon, authenticated, public;
grant execute on function public.provision_user_bound_sub_tenant(uuid, uuid, text, uuid)
  to service_role;

-- ─── 5. Audit table ──────────────────────────────────────────────────────────

-- Service-key only (same pattern as api_token_mint_intents): the deletion RPC
-- runs as service_role; no client-reachable surface.
create table if not exists public.sub_tenants_audit (
  id uuid not null default gen_random_uuid(),
  sub_tenant_id uuid null,
  tenant_id uuid null,
  action text not null,
  actor_user_id uuid null,
  content_mode text null,
  details jsonb null,
  created_at timestamptz not null default now(),
  constraint sub_tenants_audit_pkey primary key (id)
) tablespace pg_default;

revoke all on public.sub_tenants_audit from anon, authenticated;
grant all on public.sub_tenants_audit to service_role;

-- ─── 6. Deletion RPC (D22) ───────────────────────────────────────────────────

-- The ONLY deletion implementation. Atomic; FK cascades are the backstop,
-- never the mechanism. Content disposition (D25):
--   'reassign' (default) — scoped objects move to workspace root
--     (sub_tenant_id = NULL); non-destructive.
--   'delete' — scoped objects are hard-deleted (explicitly, audited).
-- Pinned PATs are REVOKED before the row delete: api_tokens.pinned_sub_tenant_id
-- is ON DELETE SET NULL — a plain delete would silently widen the pin to
-- root/staff scope (CI-21). Registration links referencing the sub-workspace
-- are set to status='revoked' ('expired' is not a writable status under the
-- 202612080002 check constraint); their sub_tenant_id is nulled by the FK.
-- Registration point for future content tables: extend both the 'reassign'
-- and 'delete' branches alongside objects.
create or replace function public.delete_sub_tenant(
  p_sub_tenant_id uuid,
  p_actor_user_id uuid,
  p_content_mode text default 'reassign'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.sub_tenants;
  rec record;
  v_objects int;
  v_grants int;
  v_pats int;
  v_links int;
begin
  if p_sub_tenant_id is null or p_actor_user_id is null then
    raise exception 'delete_sub_tenant: sub-workspace and actor are required'
      using errcode = '22023';
  end if;
  if p_content_mode is null or p_content_mode not in ('reassign', 'delete') then
    raise exception 'delete_sub_tenant: content mode must be "reassign" or "delete"'
      using errcode = '22023';
  end if;

  select * into v_row from public.sub_tenants where id = p_sub_tenant_id;
  if v_row.id is null then
    raise exception 'delete_sub_tenant: sub-workspace % not found', p_sub_tenant_id
      using errcode = 'foreign_key_violation';
  end if;

  -- Authority: the actor must hold an ACTIVE ROOT tenant-admin membership in
  -- the owning workspace (support-grant liveness included). The actor is an
  -- explicit parameter — current_user_id() is NULL under service_role.
  if not exists (
    select 1
    from public.tenant_users tu
    left join public.tenant_support_grants tsg on tsg.id = tu.support_grant_id
    where tu.tenant_id = v_row.tenant_id
      and tu.user_id = p_actor_user_id
      and tu.status = 'active'
      and tu.sub_tenant_id is null
      and tu.is_tenant_admin
      and (tu.support_grant_id is null or (tsg.revoked_at is null and tsg.expires_at > now()))
  ) then
    raise exception 'delete_sub_tenant: caller is not a tenant admin of this workspace'
      using errcode = '42501';
  end if;

  if p_content_mode = 'reassign' then
    -- Move scoped content to workspace root. Slug collisions with existing
    -- root-scoped objects are resolved with a --v2/--v3… suffix (same
    -- convention as the 202612010004 backfill).
    for rec in
      select id, slug from public.objects
      where sub_tenant_id = p_sub_tenant_id
      order by created_at asc
    loop
      declare
        v_candidate text := rec.slug;
        v_suffix int := 2;
      begin
        while exists (
          select 1 from public.objects o
          where o.tenant_id = v_row.tenant_id
            and o.sub_tenant_id is null
            and lower(o.slug) = lower(v_candidate)
            and o.id <> rec.id
        ) loop
          v_candidate := rec.slug || '--v' || v_suffix;
          v_suffix := v_suffix + 1;
        end loop;
        update public.objects
          set slug = v_candidate, sub_tenant_id = null
          where id = rec.id;
        v_objects := coalesce(v_objects, 0) + 1;
      end;
    end loop;
  else
    select count(*) into v_objects from public.objects where sub_tenant_id = p_sub_tenant_id;
    delete from public.objects where sub_tenant_id = p_sub_tenant_id;
  end if;

  select count(*) into v_grants from public.entry_access_grants
    where grantee_kind = 'sub_tenant' and grantee_sub_tenant_id = p_sub_tenant_id;
  delete from public.entry_access_grants
    where grantee_kind = 'sub_tenant' and grantee_sub_tenant_id = p_sub_tenant_id;

  select count(*) into v_pats from public.api_tokens
    where pinned_sub_tenant_id = p_sub_tenant_id and revoked_at is null;
  update public.api_tokens
    set revoked_at = now()
    where pinned_sub_tenant_id = p_sub_tenant_id and revoked_at is null;

  select count(*) into v_links from public.tenant_registration_links
    where sub_tenant_id = p_sub_tenant_id and status = 'active';
  update public.tenant_registration_links
    set status = 'revoked'
    where sub_tenant_id = p_sub_tenant_id and status = 'active';

  delete from public.sub_tenants where id = p_sub_tenant_id;

  insert into public.sub_tenants_audit
    (sub_tenant_id, tenant_id, action, actor_user_id, content_mode, details)
  values
    (p_sub_tenant_id, v_row.tenant_id, 'delete', p_actor_user_id, p_content_mode,
     jsonb_build_object(
       'name', v_row.name,
       'kind', v_row.kind,
       'objects_affected', coalesce(v_objects, 0),
       'entry_grants_removed', coalesce(v_grants, 0),
       'pats_revoked', coalesce(v_pats, 0),
       'links_revoked', coalesce(v_links, 0)
     ));

  return jsonb_build_object(
    'deleted', true,
    'content_mode', p_content_mode,
    'objects_affected', coalesce(v_objects, 0),
    'entry_grants_removed', coalesce(v_grants, 0),
    'pats_revoked', coalesce(v_pats, 0),
    'links_revoked', coalesce(v_links, 0)
  );
end;
$$;

revoke execute on function public.delete_sub_tenant(uuid, uuid, text)
  from anon, authenticated, public;
grant execute on function public.delete_sub_tenant(uuid, uuid, text) to service_role;

-- ─── 7. Built-in tenant-role seeding for new workspaces ──────────────────────

-- 202612080001 seeded the built-ins only for tenants existing at migration
-- time; no AFTER INSERT trigger exists on public.tenants for role definitions
-- (create_default_tenant_membership bootstraps the owner membership only).
-- Every workspace created afterwards — bootstrap of new signups included —
-- has no definitions. This trigger + backfill close that gap; POST
-- /api/tenants/self then needs no role-seeding logic of its own.
create or replace function public.seed_builtin_tenant_role_definitions()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.tenant_role_definitions (tenant_id, name, is_builtin, permissions)
  select new.id, b.name, true, '[]'::jsonb
  from (values ('member'), ('editor'), ('tenant-admin')) as b(name)
  where not exists (
    select 1 from public.tenant_role_definitions d
    where d.tenant_id = new.id and lower(d.name) = lower(b.name)
  );
  return new;
end;
$$;

drop trigger if exists trg_seed_builtin_tenant_role_definitions on public.tenants;
create trigger trg_seed_builtin_tenant_role_definitions
  after insert on public.tenants
  for each row
  execute function public.seed_builtin_tenant_role_definitions();

-- One-time idempotent backfill for existing tenants missing built-ins.
insert into public.tenant_role_definitions (tenant_id, name, is_builtin, permissions)
select t.id, b.name, true, '[]'::jsonb
from public.tenants t
cross join (values ('member'), ('editor'), ('tenant-admin')) as b(name)
where not exists (
  select 1 from public.tenant_role_definitions d
  where d.tenant_id = t.id and lower(d.name) = lower(b.name)
);

-- ─── 8. sub_tenants RLS: select narrowing (CI-26) ────────────────────────────

-- Sub-tenant-scoped members see only sub-workspaces they BELONG to (own
-- user_bound row via bound_user_id, or their own explicit sub-workspace
-- membership); root members and tenant admins keep the full workspace list.
-- This closes the leak where any member could enumerate all sub-workspaces
-- incl. other users' names.
drop policy if exists "tenant_member_select_sub_tenants" on public.sub_tenants;
create policy "tenant_member_select_sub_tenants"
  on public.sub_tenants
  for select
  to authenticated
  using (
    bound_user_id = public.current_user_id()
    or exists (
      select 1 from public.tenant_users tu
      where tu.tenant_id = sub_tenants.tenant_id
        and tu.sub_tenant_id = sub_tenants.id
        and tu.user_id = public.current_user_id()
        and tu.status = 'active'
    )
    or public.is_tenant_root_member(tenant_id)
  );

comment on policy "tenant_member_select_sub_tenants" on public.sub_tenants is
  'Own sub-workspaces only for sub-tenant-scoped members (bound_user_id or membership); root members/admins see all (Chunk 1.6 CI-26).';

-- ─── 9. Repair: bootstrap membership upserts target the scope-unique index ──

-- 202612010001 dropped the historical tenant_users PK (tenant_id, user_id) in
-- favor of the scope-unique expression index ux_tenant_users_scope_member
-- (tenant_id, user_id, coalesce(sub_tenant_id, '0000…')) — but the two
-- bootstrap upserts still carry `ON CONFLICT (tenant_id, user_id)`, which has
-- had no matching unique constraint since: every signup (user_profile insert
-- → ensure_default_tenant_for_user) and every tenants insert with created_by
-- (create_default_tenant_membership) raises 42P10. Re-issued with conflict
-- targets inferring the shipped expression index (root-scope row only —
-- sub-tenant-scoped memberships never conflict with the bootstrap).
create or replace function public.ensure_default_tenant_for_user(target_user_id uuid, target_username text default null)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  resolved_tenant_id uuid;
  resolved_slug text;
  resolved_name text;
begin
  if target_user_id is null then
    return null;
  end if;

  resolved_slug := 'workspace-' || replace(target_user_id::text, '-', '');
  resolved_name := coalesce(nullif(btrim(target_username), ''), 'Workspace ' || left(target_user_id::text, 8));

  insert into public.tenants (slug, name, created_by, default_for_user_id)
  values (resolved_slug, resolved_name, target_user_id, target_user_id)
  on conflict (slug) do update
  set name = excluded.name,
      default_for_user_id = excluded.default_for_user_id,
      updated_at = now()
  returning id into resolved_tenant_id;

  insert into public.tenant_users (tenant_id, user_id, is_tenant_admin, status, invited_by)
  values (resolved_tenant_id, target_user_id, true, 'active', target_user_id)
  on conflict (tenant_id, user_id, coalesce(sub_tenant_id, '00000000-0000-0000-0000-000000000000'::uuid)) do update
  set is_tenant_admin = excluded.is_tenant_admin,
      status = excluded.status,
      invited_by = excluded.invited_by,
      updated_at = now();

  return resolved_tenant_id;
end;
$$;

create or replace function public.create_default_tenant_membership()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.created_by is not null then
    insert into public.tenant_users (tenant_id, user_id, is_tenant_admin, status, invited_by)
    values (new.id, new.created_by, true, 'active', new.created_by)
    on conflict (tenant_id, user_id, coalesce(sub_tenant_id, '00000000-0000-0000-0000-000000000000'::uuid)) do update
    set is_tenant_admin = excluded.is_tenant_admin,
        status = excluded.status,
        invited_by = excluded.invited_by,
        updated_at = now();
  end if;

  return new;
end;
$$;
