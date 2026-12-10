-- 202612080004_entry_grant_object_enforcement.sql
--
-- Phase D slice 1: OBJECTS grant enforcement (plan §5.2/§5.3).
--
-- Objects are the CI-17 exception: adding grant arms to table RLS SELECT
-- policies would let grantees read objects.data directly via PostgREST and
-- bypass read_paths projection (RLS filters rows, not JSONB keys). Therefore:
--   * direct SELECT on objects stays staff-tier only (202612010004 policies
--     untouched),
--   * 'read' grants are checked inside get_object / list_objects_for_caller
--     (with the same projection pipeline),
--   * 'write' grants inside patch_object.
--
-- Grant semantics (K15/D19):
--   * grant-based reads require status='published' — grants extend reach to
--     explicitly granted tenants, they never leak drafts; api_enabled (the
--     public-API flag) is NOT required for an explicit share.
--   * a bound object_policy_id (owning-tenant policy) projects the response
--     data through the policy's read_paths; an unbound grant receives full
--     data (field-level restriction is opt-in).
--   * patch_object grant path: write authorization through the bound policy's
--     write_paths (or full when unbound); read-projection on the response
--     mirrors the read rules.
--
-- This migration re-issues the 202612010005 function bodies with the grant
-- arms added (CREATE OR REPLACE; pointer helpers and role-policy resolution
-- are reused unchanged).

-- ─── 1. patch_object (write grants) ─────────────────────────────────────────

create or replace function public.patch_object(
  p_object_id uuid,
  p_patch_ops jsonb,
  p_expected_version bigint
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.objects%rowtype;
  v_ops jsonb;
  v_op jsonb;
  v_data jsonb;
  v_op_type text;
  v_path text;
  v_from text;
  v_value jsonb;
  v_write text[];
  v_read text[];
  v_full boolean;
  v_grant_path boolean := false;
  v_policy uuid;
  i int;
begin
  if p_object_id is null or p_patch_ops is null or p_expected_version is null then
    raise exception 'patch_object: object id, patch ops and expected version are required'
      using errcode = '22023';
  end if;
  if jsonb_typeof(p_patch_ops) <> 'array' then
    raise exception 'patch_object: patch ops must be a JSON array' using errcode = '22023';
  end if;

  select * into v_row from public.objects where id = p_object_id for update;
  if not found then
    raise exception 'Object not found' using errcode = 'P0002';
  end if;

  -- Scope + system-projection guard. Grant arm: a live 'write' grant extends
  -- reach to explicitly granted principals (plan §5.2).
  if not public.can_access_tenant_scope(v_row.tenant_id, v_row.sub_tenant_id) then
    if not public.has_entry_grant('object', p_object_id, 'write') then
      raise exception 'No access to this object scope' using errcode = '42501';
    end if;
    v_grant_path := true;
  end if;
  if v_row.source_product_id is not null then
    raise exception
      'Object is system-projected from a product/event and cannot be patched manually'
      using errcode = 'P0003',
            detail = 'source_product_id=' || v_row.source_product_id::text;
  end if;

  -- Optimistic lock.
  if v_row.version <> p_expected_version then
    raise exception 'Version conflict' using errcode = 'P0004',
      detail = 'current_version=' || v_row.version::text;
  end if;

  if v_grant_path then
    -- Grant path (D19): a bound owning-tenant policy scopes the patch to its
    -- write/read paths; an unbound grant gets full access.
    v_policy := public.my_entry_grant_policy('object', p_object_id);
    if v_policy is not null then
      select orp.write_paths, orp.read_paths
      into v_write, v_read
      from public.object_role_policies orp
      where orp.id = v_policy;
      v_full := false;
    else
      v_full := true;
    end if;
  else
    select c.full_access, c.read_paths, c.write_paths
    into v_full, v_read, v_write
    from caller_object_role_policy(v_row.tenant_id, v_row.sub_tenant_id) c;
  end if;

  if not v_full and v_write is null then
    v_write := ARRAY[]::text[];
  end if;

  v_data := v_row.data;
  v_ops := p_patch_ops;

  for i in 1 .. jsonb_array_length(v_ops) loop
    v_op := v_ops -> (i - 1);
    v_op_type := v_op ->> 'op';

    if v_op_type not in ('add', 'remove', 'replace', 'move', 'copy', 'test') then
      raise exception 'Unknown patch op: %', coalesce(v_op_type, '<null>') using errcode = '22023';
    end if;

    v_path := v_op ->> 'path';
    if v_path is null then
      raise exception 'Patch op % is missing "path"', v_op_type using errcode = '22023';
    end if;
    -- Syntax validation (throws on NUL / bad escape / missing leading slash).
    perform public._json_pointer_segments(v_path);

    -- Write authorization on the target pointer.
    if not v_full and not public._pointer_authorized(v_path, v_write) then
      raise exception 'Write to % is not permitted for your role', v_path using errcode = '42501';
    end if;

    if v_op_type in ('move', 'copy') then
      v_from := v_op ->> 'from';
      if v_from is null then
        raise exception 'Patch op % is missing "from"', v_op_type using errcode = '22023';
      end if;
      perform public._json_pointer_segments(v_from);
      -- Dual validation: 'from' is mutated (removal) AND read.
      if not v_full and not public._pointer_authorized(v_from, v_write) then
        raise exception 'Write (removal) at % is not permitted for your role', v_from using errcode = '42501';
      end if;
      if not v_full and not public._pointer_authorized(v_from, v_read) then
        raise exception 'Read at % is not permitted for your role', v_from using errcode = '42501';
      end if;
    end if;

    if v_op_type in ('add', 'replace', 'test') then
      v_value := v_op -> 'value';
      if v_op_type <> 'test' and not (v_op ? 'value') then
        raise exception 'Patch op % is missing "value"', v_op_type using errcode = '22023';
      end if;
    end if;

    case v_op_type
      when 'add' then
        v_data := public._jsonb_put_pointer(v_data, v_path, v_value, true);
      when 'replace' then
        if public._jsonb_get(v_data, v_path) is null then
          raise exception 'replace target % does not exist', v_path using errcode = '22023';
        end if;
        v_data := public._jsonb_put_pointer(v_data, v_path, v_value, false);
      when 'remove' then
        if public._jsonb_get(v_data, v_path) is null then
          raise exception 'remove target % does not exist', v_path using errcode = '22023';
        end if;
        v_data := public._jsonb_remove_pointer(v_data, v_path);
      when 'move' then
        if public._jsonb_get(v_data, v_from) is null then
          raise exception 'move source % does not exist', v_from using errcode = '22023';
        end if;
        v_value := public._jsonb_get(v_data, v_from);
        v_data := public._jsonb_remove_pointer(v_data, v_from);
        v_data := public._jsonb_put_pointer(v_data, v_path, v_value, true);
      when 'copy' then
        v_value := public._jsonb_get(v_data, v_from);
        if v_value is null then
          raise exception 'copy source % does not exist', v_from using errcode = '22023';
        end if;
        v_data := public._jsonb_put_pointer(v_data, v_path, v_value, true);
      when 'test' then
        if public._jsonb_get(v_data, v_path) is distinct from v_value then
          raise exception 'test failed at %', v_path using errcode = '22023';
        end if;
    end case;
  end loop;

  update public.objects
  set data = v_data
  where id = p_object_id; -- version bumped by trg_objects_bump_version

  return jsonb_build_object(
    'version', (select version from public.objects where id = p_object_id),
    'data', case
      when v_grant_path then public.project_object_data_by_policy(v_data, v_policy)
      else public.project_object_data(v_row.tenant_id, v_row.sub_tenant_id, v_data)
    end
  );
end;
$$;

revoke execute on function public.patch_object(uuid, jsonb, bigint) from anon, public;
grant execute on function public.patch_object(uuid, jsonb, bigint) to authenticated;

-- ─── 2. get_object (read grants) ─────────────────────────────────────────────

create or replace function public.get_object(p_object_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_row public.objects%rowtype;
  v_data jsonb;
  v_policy uuid;
begin
  select * into v_row from public.objects where id = p_object_id;
  if not found then
    return null;
  end if;

  if not public.can_access_tenant_scope(v_row.tenant_id, v_row.sub_tenant_id) then
    -- Grant arm: a live 'read' grant on a PUBLISHED object extends reach to
    -- explicitly granted principals (never drafts, K15).
    if not public.has_entry_grant('object', p_object_id, 'read') then
      return null;
    end if;
    if (v_row.status)::text <> 'published' then
      return null;
    end if;
    v_policy := public.my_entry_grant_policy('object', p_object_id);
    return jsonb_build_object(
      'id', v_row.id,
      'name', v_row.name,
      'slug', v_row.slug,
      'version', v_row.version,
      'data', public.project_object_data_by_policy(v_row.data, v_policy),
      'updated_at', v_row.updated_at
    );
  end if;

  -- End-user tier: entitlement flags (published + api enabled) gate reads;
  -- staff tier sees everything in its workspace.
  if not public.is_tenant_root_member(v_row.tenant_id) then
    if (v_row.status)::text <> 'published' or v_row.api_enabled <> true then
      return null;
    end if;
  end if;

  v_data := public.project_object_data(v_row.tenant_id, v_row.sub_tenant_id, v_row.data);
  return jsonb_build_object(
    'id', v_row.id,
    'name', v_row.name,
    'slug', v_row.slug,
    'version', v_row.version,
    'data', v_data,
    'updated_at', v_row.updated_at
  );
end;
$$;

revoke execute on function public.get_object(uuid) from anon, public;
grant execute on function public.get_object(uuid) to authenticated;

-- ─── 3. list_objects_for_caller (read grants) ────────────────────────────────

create or replace function public.list_objects_for_caller()
returns table (
  id uuid,
  name character varying(255),
  slug character varying(255),
  version bigint,
  data jsonb,
  updated_at timestamptz
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_tenant uuid;
  v_sub_tenant uuid;
  v_is_staff boolean;
begin
  v_tenant := nullif(
    coalesce(
      (current_setting('request.jwt.claims', true))::jsonb ->> 'tenant_id', ''
    ), ''
  )::uuid;
  v_sub_tenant := public.current_sub_tenant_id();

  if v_tenant is null then
    return;
  end if;

  v_is_staff := public.is_tenant_root_member(v_tenant);

  return query
  select o.id, o.name, o.slug, o.version,
    case
      -- Membership/scope path first: a same-tenant caller with a coincidental
      -- bound grant keeps the ordinary projection (never narrowed by grants).
      when public.can_access_tenant_scope(o.tenant_id, o.sub_tenant_id) then
        public.project_object_data(o.tenant_id, o.sub_tenant_id, o.data)
      when gp.policy_id is not null then
        public.project_object_data_by_policy(o.data, gp.policy_id)
      else
        -- Grant-arm row with an unbound grant: full data (D19).
        o.data
    end,
    o.updated_at
  from public.objects o
  cross join lateral (select public.my_entry_grant_policy('object', o.id) as policy_id) gp
  where o.tenant_id = v_tenant
    and (
      (v_is_staff and o.sub_tenant_id is not distinct from v_sub_tenant)
      or (
        not v_is_staff
        and o.sub_tenant_id is not distinct from v_sub_tenant
        and (o.status)::text = 'published'
        and o.api_enabled = true
      )
      -- Grant arm: published rows shared to this caller (any sub-tenant scope —
      -- the grant row itself is scope-specific).
      or (
        (o.status)::text = 'published'
        and public.has_entry_grant('object', o.id, 'read')
      )
    )
  order by o.updated_at desc;
end;
$$;

revoke execute on function public.list_objects_for_caller() from anon, public;
grant execute on function public.list_objects_for_caller() to authenticated;
