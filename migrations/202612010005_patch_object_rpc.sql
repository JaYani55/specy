-- 202612010005_patch_object_rpc.sql
-- RBAC Rework Phase B (specs/plans/rbac-rework.md §4 Phase B item 5).
--
-- public.patch_object(p_object_id, p_patch_ops, p_expected_version):
--   1. Row FOR UPDATE; requires can_access_tenant_scope; refuses
--      system-projected rows (source_product_id IS NOT NULL — owned by the
--      product/event pipeline; a manual patch would be silently overwritten
--      by the next sync).
--   2. Optimistic lock (version equality; current_version in the error detail).
--   3. RFC 6902 ops (add/remove/replace/move/copy/test) with pointer security:
--        - segment-boundary matching: write_path p matches touched target t
--          only when t = p OR t LIKE p || '/%' ('/item' never matches
--          '/items/0'); policy wildcards ''/'/' match everything.
--        - move/copy dual validation: both 'from' (removal) and 'path'
--          (insertion) pass write_paths; 'from' additionally passes
--          read_paths (move and copy read the source).
--        - plpgsql pointer helpers only — no dynamic SQL; embedded NUL,
--          invalid escapes, non-integer indices and '-' outside `add` are
--          rejected.
--   4. Read projection: the returned data is filtered to the caller's merged
--      read_paths (restricted end-users never receive unread fields).
--   5. Atomic apply, version + 1, returns {version, data}.
--
-- Direct reads for end-users: public.get_object / public.list_objects_for_caller
-- (SECURITY DEFINER, scope + entitlement + read-path projection via the shared
-- public.project_object_data helper). Direct SELECT on objects stays
-- staff-tier (RLS in 202612010004).
--
-- Idempotent. No dynamic SQL anywhere.

-- ─── 1. Pointer helpers ──────────────────────────────────────────────────────

-- Decode a JSON pointer (RFC 6901) into segments ('' → root, empty array).
create or replace function public._json_pointer_segments(p_pointer text)
returns text[]
language plpgsql
immutable
as $$
declare
  v_parts text[];
  v_segs text[];
  i int;
begin
  if p_pointer is null then
    raise exception 'JSON pointer must not be null' using errcode = '22023';
  end if;
  -- Embedded-NUL rejection: Postgres text cannot carry NUL bytes — a JSON
  -- pointer containing \u0000 already fails at jsonb ->> text extraction
  -- ("unsupported Unicode escape sequence"), so no chr(0) probe is possible
  -- here (chr(0) itself raises "null character not permitted" and would reject
  -- every pointer). Fail-closed upstream, no dynamic SQL anywhere.
  if p_pointer = '' then
    return ARRAY[]::text[];
  end if;
  if left(p_pointer, 1) <> '/' then
    raise exception 'JSON pointer must start with ''/'' or be empty: %', p_pointer using errcode = '22023';
  end if;
  -- Escape validation: '~' must be followed by '0' or '1'.
  if substring(p_pointer from '~[^01]') is not null or right(p_pointer, 1) = '~' then
    raise exception 'Invalid JSON pointer escape sequence in %', p_pointer using errcode = '22023';
  end if;
  -- Drop only the leading empty element (the slash before the first segment).
  v_parts := (string_to_array(p_pointer, '/'))[2:array_length(string_to_array(p_pointer, '/'), 1)];
  v_segs := ARRAY[]::text[];
  for i in 1 .. coalesce(array_length(v_parts, 1), 0) loop
    v_segs := v_segs || replace(replace(v_parts[i], '~0', '~'), '~1', '/');
  end loop;
  return v_segs;
end;
$$;

-- Authorization: touched pointer t is covered by policy path p when
-- t = p OR t LIKE p || '/%' (segment boundary — '/item' must never match
-- '/items/0'). Wildcards: '' and '/' match everything.
create or replace function public._pointer_authorized(p_target text, p_paths text[])
returns boolean
language sql
immutable
as $$
  select exists (
    select 1
    from unnest(coalesce(p_paths, ARRAY[]::text[])) p
    where p is not null
      and (
        p in ('', '/')
        or p_target = p
        or p_target like p || '/%'
      )
  )
$$;

-- Partial overlap (used by the recursive read filter to decide recursion):
-- target equals a path, sits inside one, or contains one.
create or replace function public._pointer_overlaps(p_target text, p_paths text[])
returns boolean
language sql
immutable
as $$
  select exists (
    select 1
    from unnest(coalesce(p_paths, ARRAY[]::text[])) p
    where p is not null
      and (
        p in ('', '/')
        or p_target = p
        or p_target like p || '/%'
        or p like p_target || '/%'
      )
  )
$$;

-- Fully covered: everything under the target is readable.
create or replace function public._pointer_fully_covered(p_target text, p_paths text[])
returns boolean
language sql
immutable
as $$
  select exists (
    select 1
    from unnest(coalesce(p_paths, ARRAY[]::text[])) p
    where p is not null
      and (
        p in ('', '/')
        or p_target = p
        or p_target like p || '/%'
      )
  )
$$;

-- Read a JSON pointer from a document.
create or replace function public._jsonb_get(p_data jsonb, p_pointer text)
returns jsonb
language plpgsql
immutable
as $$
declare
  v_segs text[];
  v_cur jsonb;
  v_seg text;
  i int;
begin
  v_segs := public._json_pointer_segments(p_pointer);
  if coalesce(array_length(v_segs, 1), 0) = 0 then
    return p_data;
  end if;
  v_cur := p_data;
  for i in 1 .. array_length(v_segs, 1) loop
    v_seg := v_segs[i];
    if v_cur is null then
      return null;
    end if;
    if jsonb_typeof(v_cur) = 'object' then
      v_cur := v_cur -> v_seg;
    elsif jsonb_typeof(v_cur) = 'array' then
      if v_seg !~ '^[0-9]+$' then
        return null;
      end if;
      v_cur := v_cur -> v_seg::int;
    else
      return null;
    end if;
  end loop;
  return v_cur;
end;
$$;

-- Remove the value at a pointer (parent must be object or array).
create or replace function public._jsonb_remove_pointer(p_data jsonb, p_pointer text)
returns jsonb
language plpgsql
immutable
as $$
declare
  v_segs text[];
  v_parent_ptr text;
  v_parent jsonb;
  v_last text;
  i int;
  v_parts jsonb;
begin
  v_segs := public._json_pointer_segments(p_pointer);
  if coalesce(array_length(v_segs, 1), 0) = 0 then
    raise exception 'Cannot remove the document root' using errcode = '22023';
  end if;
  v_last := v_segs[array_length(v_segs, 1)];
  if array_length(v_segs, 1) = 1 then
    v_parent_ptr := '';
    v_parent := p_data;
  else
    v_parent_ptr := '/' || array_to_string(
      v_segs[1:array_length(v_segs, 1) - 1], '/'
    );
    v_parent := public._jsonb_get(p_data, v_parent_ptr);
  end if;

  if v_parent is null then
    raise exception 'Parent of % does not exist', p_pointer using errcode = '22023';
  end if;

  if jsonb_typeof(v_parent) = 'object' then
    return public._jsonb_set_path(p_data, v_segs[1:array_length(v_segs, 1) - 1], v_parent - v_last);
  elsif jsonb_typeof(v_parent) = 'array' then
    if v_last !~ '^[0-9]+$' then
      raise exception 'Array index expected in %', p_pointer using errcode = '22023';
    end if;
    v_parts := (
      select coalesce(jsonb_agg(value order by ord), '[]'::jsonb)
      from (
        select value, (ordinality - 1) as ord
        from jsonb_array_elements(v_parent) with ordinality
      ) elems
      where ord <> v_last::int
    );
    return public._jsonb_set_path(p_data, v_segs[1:array_length(v_segs, 1) - 1], v_parts);
  else
    raise exception 'Parent of % is not a container', p_pointer using errcode = '22023';
  end if;
end;
$$;

-- Structural set: replaces the container at the given segment prefix with
-- p_container (works for objects and arrays uniformly).
create or replace function public._jsonb_set_path(p_data jsonb, p_segs text[], p_container jsonb)
returns jsonb
language plpgsql
immutable
as $$
begin
  if coalesce(array_length(p_segs, 1), 0) = 0 then
    return p_container;
  end if;
  -- All parents are objects or arrays reached by concrete segments; jsonb_set
  -- handles both (text keys for objects, integer-text for array indices).
  return jsonb_set(p_data, p_segs, p_container, false);
end;
$$;

-- Insert/replace a value at a pointer (RFC 6902 `add` semantics; when
-- p_replace_ok the target must already exist for `replace`).
create or replace function public._jsonb_put_pointer(p_data jsonb, p_pointer text, p_value jsonb, p_allow_end boolean)
returns jsonb
language plpgsql
immutable
as $$
declare
  v_segs text[];
  v_last text;
  v_parent_ptr text;
  v_parent jsonb;
  v_idx int;
  v_len int;
  v_parts jsonb;
begin
  v_segs := public._json_pointer_segments(p_pointer);
  if coalesce(array_length(v_segs, 1), 0) = 0 then
    return p_value; -- `add` at root replaces the whole document
  end if;
  v_last := v_segs[array_length(v_segs, 1)];
  if array_length(v_segs, 1) = 1 then
    v_parent_ptr := '';
    v_parent := p_data;
  else
    v_parent_ptr := '/' || array_to_string(v_segs[1:array_length(v_segs, 1) - 1], '/');
    v_parent := public._jsonb_get(p_data, v_parent_ptr);
  end if;

  if v_parent is null then
    raise exception 'Parent of % does not exist', p_pointer using errcode = '22023';
  end if;

  if jsonb_typeof(v_parent) = 'object' then
    return public._jsonb_set_path(p_data, v_segs[1:array_length(v_segs, 1) - 1], jsonb_set(v_parent, ARRAY[v_last], p_value, true));
  elsif jsonb_typeof(v_parent) = 'array' then
    if v_last = '-' then
      if not p_allow_end then
        raise exception '''-'' array index is only valid for add operations (%)', p_pointer using errcode = '22023';
      end if;
      return public._jsonb_set_path(p_data, v_segs[1:array_length(v_segs, 1) - 1], v_parent || p_value);
    end if;
    if v_last !~ '^[0-9]+$' then
      raise exception 'Array index expected in %', p_pointer using errcode = '22023';
    end if;
    v_idx := v_last::int;
    v_len := jsonb_array_length(v_parent);
    if v_idx > v_len or v_idx < 0 then
      raise exception 'Array index % out of bounds in %', v_idx, p_pointer using errcode = '22023';
    end if;
    if v_idx = v_len then
      -- append at end
      return public._jsonb_set_path(p_data, v_segs[1:array_length(v_segs, 1) - 1], v_parent || p_value);
    end if;
    v_parts := (
      select coalesce(jsonb_agg(value order by ord), '[]'::jsonb)
      from (
        select value, (ordinality - 1) as ord
        from jsonb_array_elements(v_parent) with ordinality
      ) elems
      where ord < v_idx
    ) || p_value || (
      select coalesce(jsonb_agg(value order by ord), '[]'::jsonb)
      from (
        select value, (ordinality - 1) as ord
        from jsonb_array_elements(v_parent) with ordinality
      ) elems
      where ord >= v_idx
    );
    return public._jsonb_set_path(p_data, v_segs[1:array_length(v_segs, 1) - 1], v_parts);
  else
    raise exception 'Parent of % is not a container', p_pointer using errcode = '22023';
  end if;
end;
$$;

-- ─── 2. Read projection ──────────────────────────────────────────────────────

-- Recursive filter: keep only the parts of p_data covered by p_paths.
create or replace function public._jsonb_filter_by_paths(p_data jsonb, p_paths text[], p_base text default '')
returns jsonb
language plpgsql
immutable
as $$
declare
  v_key text;
  v_child text;
  v_child_val jsonb;
  v_result jsonb;
  v_idx int;
begin
  if p_data is null then
    return null;
  end if;
  if public._pointer_fully_covered(p_base, p_paths) then
    return p_data;
  end if;
  if jsonb_typeof(p_data) = 'object' then
    v_result := '{}'::jsonb;
    for v_key, v_child_val in select k, v from jsonb_each(p_data) loop
      v_child := p_base || '/' || replace(replace(v_key, '~', '~0'), '/', '~1');
      if public._pointer_fully_covered(v_child, p_paths) then
        v_result := jsonb_set(v_result, ARRAY[v_key], v_child_val);
      elsif public._pointer_overlaps(v_child, p_paths) then
        v_result := jsonb_set(v_result, ARRAY[v_key], public._jsonb_filter_by_paths(v_child_val, p_paths, v_child));
      end if;
    end loop;
    return v_result;
  elsif jsonb_typeof(p_data) = 'array' then
    v_result := '[]'::jsonb;
    for v_idx, v_child_val in select (ordinality - 1), value from jsonb_array_elements(p_data) with ordinality loop
      v_child := p_base || '/' || v_idx::text;
      if public._pointer_fully_covered(v_child, p_paths) then
        v_result := v_result || v_child_val;
      elsif public._pointer_overlaps(v_child, p_paths) then
        v_result := v_result || public._jsonb_filter_by_paths(v_child_val, p_paths, v_child);
      end if;
    end loop;
    return v_result;
  else
    -- Scalar outside any covered path → dropped.
    return null;
  end if;
end;
$$;

-- Merged role policy for the caller at a scope: (read_paths, write_paths,
-- full_access). Root staff / tenant admin → full access. Otherwise the union
-- of all object_role_policies rows whose role_name is in the caller's
-- tenant_roles claim for this exact scope.
create or replace function public.caller_object_role_policy(p_tenant_id uuid, p_sub_tenant_id uuid)
returns table (read_paths text[], write_paths text[], full_access boolean)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_roles text[];
  v_read text[] := ARRAY[]::text[];
  v_write text[] := ARRAY[]::text[];
begin
  if p_tenant_id is null then
    return;
  end if;

  if public.is_tenant_root_member(p_tenant_id) then
    return query select ARRAY['/'::text], ARRAY['/'::text], true;
    return;
  end if;

  v_roles := coalesce(
    array(
      select jsonb_array_elements_text(
        (current_setting('request.jwt.claims', true))::jsonb -> 'tenant_roles'
      )
    ),
    ARRAY[]::text[]
  );

  if p_sub_tenant_id is not null and public.current_sub_tenant_id() is not distinct from p_sub_tenant_id then
    select coalesce(array_agg(distinct rp), ARRAY[]::text[]),
           coalesce(array_agg(distinct wp), ARRAY[]::text[])
    into v_read, v_write
    from public.object_role_policies orp
    cross join unnest(orp.read_paths) rp
    cross join unnest(orp.write_paths) wp
    where orp.tenant_id = p_tenant_id
      and orp.sub_tenant_id = p_sub_tenant_id
      and orp.role_name = any (v_roles);
  end if;

  return query select v_read, v_write, false;
end;
$$;

-- Shared read projection (plan item 5): intersect data with the caller's
-- merged read_paths. Root staff / tenant admin / full-read roles receive the
-- full document.
create or replace function public.project_object_data(p_tenant_id uuid, p_sub_tenant_id uuid, p_data jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_read text[];
  v_full boolean;
begin
  select c.full_access, c.read_paths into v_full, v_read
  from caller_object_role_policy(p_tenant_id, p_sub_tenant_id) c;

  if v_full then
    return p_data;
  end if;
  return public._jsonb_filter_by_paths(p_data, v_read, '');
end;
$$;

-- ─── 3. patch_object ─────────────────────────────────────────────────────────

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

  -- Scope + system-projection guard.
  if not public.can_access_tenant_scope(v_row.tenant_id, v_row.sub_tenant_id) then
    raise exception 'No access to this object scope' using errcode = '42501';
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

  select c.full_access, c.read_paths, c.write_paths
  into v_full, v_read, v_write
  from caller_object_role_policy(v_row.tenant_id, v_row.sub_tenant_id) c;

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
    'data', public.project_object_data(v_row.tenant_id, v_row.sub_tenant_id, v_data)
  );
end;
$$;

revoke execute on function public.patch_object(uuid, jsonb, bigint) from anon, public;
grant execute on function public.patch_object(uuid, jsonb, bigint) to authenticated;

-- ─── 4. End-user reads (SECURITY DEFINER, projected) ─────────────────────────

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
begin
  select * into v_row from public.objects where id = p_object_id;
  if not found then
    return null;
  end if;

  if not public.can_access_tenant_scope(v_row.tenant_id, v_row.sub_tenant_id) then
    return null;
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
           public.project_object_data(o.tenant_id, o.sub_tenant_id, o.data),
           o.updated_at
  from public.objects o
  where o.tenant_id = v_tenant
    and (
      (v_is_staff and o.sub_tenant_id is not distinct from v_sub_tenant)
      or (
        not v_is_staff
        and o.sub_tenant_id is not distinct from v_sub_tenant
        and (o.status)::text = 'published'
        and o.api_enabled = true
      )
    )
  order by o.updated_at desc;
end;
$$;

revoke execute on function public.list_objects_for_caller() from anon, public;
grant execute on function public.list_objects_for_caller() to authenticated;
