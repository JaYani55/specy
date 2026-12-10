-- 202612080003_entry_access_grants.sql
--
-- Atomic per-entry access control (Phase D of
-- specs/plans/tenant-roles-and-self-service-registration.md) — substrate.
--
-- This slice ships the grants table + helpers and the OBJECTS enforcement
-- (RPC-level only, CI-17 — see 202612080004). pages/forms/page_schemas/
-- llm_specs RLS arms and the products/events projection slice follow in their
-- own migrations per the plan's entity-by-entity rollout.
--
-- Model (plan §5.1):
--   * grant = (entry_type, entry_id) × grantee (tenant | tenant_role | user |
--     sub_tenant) × permission (read | write | manage). Additive to the
--     existing visibility model (K15): grants only EXTEND reach within the
--     tenant boundary or to explicitly granted tenants — never to anonymous.
--   * 'write' implies 'read' (helper-level); 'manage' is never grantable
--     cross-tenant (check constraint — grants are leashes, not transfers).
--   * entry_id is validated per type by trigger (no polymorphic FK);
--     tenant_id is denormalized from the entry, trigger-kept.
--   * object_policy_id binds field-level projection EXPLICITLY to a policy of
--     the OWNING tenant (D19 — role names collide across tenants, never
--     resolved by name). Unbound read grants receive full data.
--   * CI-18: grants on system-projected objects (source_product_id set) are
--     refused — the projection trigger will own them (copy-on-sync slice).
--   * Revocation/expiry enforced inside the access helper (no cron).
--
-- Idempotent: IF NOT EXISTS / CREATE OR REPLACE / DROP TRIGGER IF EXISTS.

-- ─── 1. Table ────────────────────────────────────────────────────────────────

create table if not exists public.entry_access_grants (
  id uuid not null default gen_random_uuid(),
  entry_type text not null,
  entry_id uuid not null,
  tenant_id uuid null,               -- denormalized from the entry (trigger-stamped)
  grantee_kind text not null,
  grantee_tenant_id uuid null,
  grantee_tenant_role text null,
  grantee_user_id uuid null,
  grantee_sub_tenant_id uuid null,
  permission text not null,
  object_policy_id uuid null references public.object_role_policies(id) on delete set null,
  granted_by uuid null references auth.users(id) on delete set null,
  expires_at timestamptz null,
  revoked_at timestamptz null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  constraint entry_access_grants_pkey primary key (id),
  -- First slice: the five entities with clean tenant_id ownership. The
  -- products/events slice (different ownership model, serial ids) extends this
  -- constraint when it lands.
  constraint entry_access_grants_type_check check (
    (entry_type)::text = any (array['object'::text, 'page'::text, 'form'::text, 'page_schema'::text, 'llm_spec'::text])
  ),
  constraint entry_access_grants_grantee_kind_check check (
    (grantee_kind)::text = any (array['tenant'::text, 'tenant_role'::text, 'user'::text, 'sub_tenant'::text])
  ),
  constraint entry_access_grants_permission_check check (
    (permission)::text = any (array['read'::text, 'write'::text, 'manage'::text])
  ),
  -- 'manage' is tenant-admin-only and never grantable cross-tenant.
  constraint entry_access_grants_manage_own_tenant_check check (
    permission <> 'manage' or grantee_tenant_id is null or grantee_tenant_id = tenant_id
  ),
  -- Policy binding only ever makes sense for object grants.
  constraint entry_access_grants_policy_object_check check (
    object_policy_id is null or entry_type = 'object'
  ),
  constraint entry_access_grants_grantee_shape_check check (
    (grantee_kind = 'tenant' and grantee_tenant_id is not null)
    or (grantee_kind = 'tenant_role' and grantee_tenant_role is not null)
    or (grantee_kind = 'user' and grantee_user_id is not null)
    or (grantee_kind = 'sub_tenant' and grantee_sub_tenant_id is not null)
  )
);

-- One grant per (entry, grantee, permission) — nullables coalesced to zero
-- values so the unique predicate is total.
create unique index if not exists entry_access_grants_unique_grantee
  on public.entry_access_grants (
    entry_type, entry_id, grantee_kind, permission,
    coalesce(grantee_tenant_id, '00000000-0000-0000-0000-000000000000'::uuid),
    coalesce(grantee_tenant_role, ''),
    coalesce(grantee_user_id, '00000000-0000-0000-0000-000000000000'::uuid),
    coalesce(grantee_sub_tenant_id, '00000000-0000-0000-0000-000000000000'::uuid)
  );

create index if not exists idx_entry_access_grants_entry
  on public.entry_access_grants (entry_type, entry_id);
create index if not exists idx_entry_access_grants_tenant
  on public.entry_access_grants (tenant_id);

drop trigger if exists set_entry_access_grants_updated_at on public.entry_access_grants;
create trigger set_entry_access_grants_updated_at
  before update on public.entry_access_grants
  for each row
  execute function public.set_current_timestamp_updated_at();

-- ─── 2. Integrity triggers ───────────────────────────────────────────────────

-- Entry validation + tenant stamping. Also refuses grants on system-projected
-- objects (CI-18): the product projection trigger owns those rows.
create or replace function public.validate_entry_access_grant_entry()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tenant uuid;
begin
  if tg_op = 'DELETE' then
    -- Deletion is allowed for the projection slice and admin cleanups; the
    -- projected-row refusal below only guards manual grant creation/edits.
    return old;
  end if;

  case new.entry_type
    when 'object' then
      select tenant_id into v_tenant from public.objects where id = new.entry_id;
    when 'page' then
      select tenant_id into v_tenant from public.pages where id = new.entry_id;
    when 'form' then
      select tenant_id into v_tenant from public.forms where id = new.entry_id;
    when 'page_schema' then
      select tenant_id into v_tenant from public.page_schemas where id = new.entry_id;
    when 'llm_spec' then
      select tenant_id into v_tenant from public.llm_specs where id = new.entry_id;
    else
      raise exception 'entry_access_grants: unsupported entry_type "%"', new.entry_type
        using errcode = '22023';
  end case;

  if v_tenant is null then
    raise exception 'entry_access_grants: entry % not found (or not tenant-owned)', new.entry_id
      using errcode = 'foreign_key_violation';
  end if;

  -- CI-18: system-projected objects are owned by the product/event pipeline.
  if new.entry_type = 'object' then
    if exists (select 1 from public.objects o where o.id = new.entry_id and o.source_product_id is not null) then
      raise exception 'entry_access_grants: object % is system-projected; grants are managed by the projection pipeline', new.entry_id
        using errcode = 'P0003',
              detail = 'entry_id=' || new.entry_id::text;
    end if;
  end if;

  new.tenant_id := v_tenant;
  return new;
end;
$$;

drop trigger if exists trg_validate_entry_access_grant_entry on public.entry_access_grants;
create trigger trg_validate_entry_access_grant_entry
  before insert or update of entry_type, entry_id, tenant_id, grantee_kind, permission, object_policy_id
    on public.entry_access_grants
  for each row
  execute function public.validate_entry_access_grant_entry();

-- Policy-binding integrity (D19): a grant can never bind another tenant's
-- policy UUID (the FK alone does not prevent cross-tenant binding).
create or replace function public.validate_entry_access_grant_policy()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.object_policy_id is not null then
    if not exists (
      select 1 from public.object_role_policies orp
      where orp.id = new.object_policy_id and orp.tenant_id = new.tenant_id
    ) then
      raise exception 'entry_access_grants: object_policy_id must reference a policy of the owning tenant'
        using errcode = 'foreign_key_violation';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_validate_entry_access_grant_policy on public.entry_access_grants;
create trigger trg_validate_entry_access_grant_policy
  before insert or update of object_policy_id, tenant_id on public.entry_access_grants
  for each row
  execute function public.validate_entry_access_grant_policy();

-- Grantee-role integrity: a misspelled/renamed role cannot create a silent
-- dead grant (a grant row matching no future grantee).
create or replace function public.validate_entry_access_grant_grantee_role()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.grantee_kind = 'tenant_role' then
    if not exists (
      select 1 from public.tenant_role_definitions d
      where d.tenant_id = coalesce(new.grantee_tenant_id, new.tenant_id)
        and lower(d.name) = lower(new.grantee_tenant_role)
    ) then
      raise exception 'entry_access_grants: grantee role "%" is not defined for the grantee workspace', new.grantee_tenant_role
        using errcode = 'foreign_key_violation';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_validate_entry_access_grant_grantee_role on public.entry_access_grants;
create trigger trg_validate_entry_access_grant_grantee_role
  before insert or update of grantee_kind, grantee_tenant_role, grantee_tenant_id, tenant_id
    on public.entry_access_grants
  for each row
  execute function public.validate_entry_access_grant_grantee_role();

-- ─── 3. RLS ──────────────────────────────────────────────────────────────────

alter table public.entry_access_grants enable row level security;

-- Owning-tenant admin manages grants on own entries.
drop policy if exists "tenant_admin_manage_entry_access_grants" on public.entry_access_grants;
create policy "tenant_admin_manage_entry_access_grants"
  on public.entry_access_grants
  for all
  to authenticated
  using (tenant_id is not null and public.is_tenant_admin(tenant_id))
  with check (tenant_id is not null and public.is_tenant_admin(tenant_id));

-- Grantees read grants ABOUT themselves (why-do-I-have-access view).
drop policy if exists "grantee_select_own_entry_access_grants" on public.entry_access_grants;
create policy "grantee_select_own_entry_access_grants"
  on public.entry_access_grants
  for select
  to authenticated
  using (
    (grantee_kind = 'user' and grantee_user_id = public.current_user_id())
    or (grantee_kind = 'tenant' and grantee_tenant_id = public.current_tenant_id())
    or (
      grantee_kind = 'tenant_role'
      and grantee_tenant_id = public.current_tenant_id()
      and grantee_tenant_role = any (
        coalesce(array(
          select jsonb_array_elements_text(
            (current_setting('request.jwt.claims', true))::jsonb -> 'tenant_roles'
          )
        ), ARRAY[]::text[])
      )
    )
    or (
      grantee_kind = 'sub_tenant'
      and grantee_sub_tenant_id is not distinct from (public.current_sub_tenant_id())
      and grantee_tenant_id = public.current_tenant_id()
    )
  );

-- ─── 4. Audit ────────────────────────────────────────────────────────────────

create table if not exists public.entry_access_grants_audit (
  id uuid not null default gen_random_uuid(),
  grant_id uuid not null,
  action text not null,
  actor_user_id uuid null,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint entry_access_grants_audit_pkey primary key (id)
) tablespace pg_default;

alter table public.entry_access_grants_audit enable row level security;

drop policy if exists "tenant_admin_select_entry_access_grants_audit" on public.entry_access_grants_audit;
create policy "tenant_admin_select_entry_access_grants_audit"
  on public.entry_access_grants_audit
  for select
  to authenticated
  using (
    exists (
      select 1 from public.entry_access_grants g
      where g.id = entry_access_grants_audit.grant_id
        and public.is_tenant_admin(g.tenant_id)
    )
  );

create or replace function public.entry_access_grants_audit_trigger()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    insert into public.entry_access_grants_audit (grant_id, action, actor_user_id, details)
    values (new.id, 'create', new.granted_by,
            jsonb_build_object('entry_type', new.entry_type, 'entry_id', new.entry_id,
                               'grantee_kind', new.grantee_kind, 'permission', new.permission,
                               'object_policy_id', new.object_policy_id));
    return new;
  elsif tg_op = 'UPDATE' then
    if new.revoked_at is not null and old.revoked_at is null then
      insert into public.entry_access_grants_audit (grant_id, action, actor_user_id, details)
      values (new.id, 'revoke', public.current_user_id(), '{}'::jsonb);
    end if;
    return new;
  end if;
  insert into public.entry_access_grants_audit (grant_id, action, actor_user_id, details)
  values (old.id, 'delete', public.current_user_id(), '{}'::jsonb);
  return old;
end;
$$;

drop trigger if exists trg_entry_access_grants_audit on public.entry_access_grants;
create trigger trg_entry_access_grants_audit
  after insert or update or delete on public.entry_access_grants
  for each row
  execute function public.entry_access_grants_audit_trigger();

-- ─── 5. Access helper (the single predicate all enforcement points add) ─────

-- Caller identity comes from claims (K15 lease semantics). Live = unrevoked
-- and unexpired; expiry/revocation cut access instantaneously inside this
-- helper — zero cron dependency (same pattern as support grants).
-- Permission mapping: 'write' implies 'read'; 'manage' implies everything
-- (but is never grantable, so only is_tenant_admin reaches 'manage' checks).
create or replace function public.has_entry_grant(p_entry_type text, p_entry_id uuid, p_permission text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.entry_access_grants g
    where g.entry_type = p_entry_type
      and g.entry_id = p_entry_id
      and g.revoked_at is null
      and (g.expires_at is null or g.expires_at > now())
      and (
        (p_permission = 'read' and g.permission in ('read', 'write', 'manage'))
        or (p_permission = 'write' and g.permission in ('write', 'manage'))
        or false
      )
      and (
        (g.grantee_kind = 'tenant' and g.grantee_tenant_id = public.current_tenant_id())
        or (
          g.grantee_kind = 'tenant_role'
          and g.grantee_tenant_id = public.current_tenant_id()
          and g.grantee_tenant_role = any (
            coalesce(array(
              select jsonb_array_elements_text(
                (current_setting('request.jwt.claims', true))::jsonb -> 'tenant_roles'
              )
            ), ARRAY[]::text[])
          )
        )
        or (g.grantee_kind = 'user' and g.grantee_user_id = public.current_user_id())
        or (
          g.grantee_kind = 'sub_tenant'
          and g.grantee_sub_tenant_id is not distinct from (public.current_sub_tenant_id())
          and g.grantee_tenant_id = public.current_tenant_id()
        )
      )
  )
$$;

-- Bound field-projection policy (D19) for the caller's best live grant on an
-- entry: null when no grant matches OR any matching grant is unbound
-- (unbound = full data; a bound grant restricts to the policy's read_paths).
create or replace function public.my_entry_grant_policy(p_entry_type text, p_entry_id uuid)
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select case when bool_or(g.object_policy_id is null) then null
              else (array_agg(distinct g.object_policy_id))[1] end
  from public.entry_access_grants g
  where g.entry_type = p_entry_type
    and g.entry_id = p_entry_id
    and g.revoked_at is null
    and (g.expires_at is null or g.expires_at > now())
    and g.permission in ('read', 'write', 'manage')
    and (
      (g.grantee_kind = 'tenant' and g.grantee_tenant_id = public.current_tenant_id())
      or (
        g.grantee_kind = 'tenant_role'
        and g.grantee_tenant_id = public.current_tenant_id()
        and g.grantee_tenant_role = any (
          coalesce(array(
            select jsonb_array_elements_text(
              (current_setting('request.jwt.claims', true))::jsonb -> 'tenant_roles'
            )
          ), ARRAY[]::text[])
        )
      )
      or (g.grantee_kind = 'user' and g.grantee_user_id = public.current_user_id())
      or (
        g.grantee_kind = 'sub_tenant'
        and g.grantee_sub_tenant_id is not distinct from (public.current_sub_tenant_id())
        and g.grantee_tenant_id = public.current_tenant_id()
      )
    )
$$;

-- Projection through a bound policy (D19): intersect data with the policy's
-- read_paths. Used by the object RPCs for grant-based reads/writes.
create or replace function public.project_object_data_by_policy(p_data jsonb, p_policy_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_read text[];
begin
  if p_policy_id is null then
    return p_data;
  end if;
  select coalesce(array_agg(distinct rp), ARRAY[]::text[]) into v_read
  from public.object_role_policies orp
  cross join unnest(orp.read_paths) rp
  where orp.id = p_policy_id;
  return public._jsonb_filter_by_paths(p_data, v_read, '');
end;
$$;

revoke execute on function public.has_entry_grant(text, uuid, text) from anon;
grant execute on function public.has_entry_grant(text, uuid, text) to authenticated;
revoke execute on function public.my_entry_grant_policy(text, uuid) from anon;
grant execute on function public.my_entry_grant_policy(text, uuid) to authenticated;
revoke execute on function public.project_object_data_by_policy(jsonb, uuid) from anon, public;
grant execute on function public.project_object_data_by_policy(jsonb, uuid) to authenticated;
