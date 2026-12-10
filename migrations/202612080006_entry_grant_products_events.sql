-- 202612080006_entry_grant_products_events.sql
--
-- Phase D slice 3: PRODUCTS/EVENTS grant arms + projection copy-on-sync
-- (plan §5.3).
--
-- * Substrate extension: entry_type gains 'product' (serial-keyed
--   mentorbooking_products — addressed via the new entry_external_id bigint
--   column; entry_id stays uuid-only for uuid-keyed entities) and 'event'
--   (uuid-keyed mentorbooking_events).
-- * RLS read arms on the aggregate tables: existing ownership/membership model
--   OR live grant (K15).
-- * Projected objects INHERIT product grants via the projection pipeline
--   (CI-18): public.sync_object_grants_from_product() replaces the projected
--   object's grant rows with copies of the product's live grants on every
--   product change AND on every product-grant change (trigger) — manual grant
--   edits on projected objects are already refused (202612080003).
-- * has_entry_grant is unchanged; products are addressed by the new
--   has_product_grant(p_product_id, p_permission).
--
-- Idempotent: CREATE OR REPLACE / DROP TRIGGER IF EXISTS / guarded ALTERs.

-- ─── 1. Substrate extension ──────────────────────────────────────────────────

alter table public.entry_access_grants alter column entry_id drop not null;
alter table public.entry_access_grants add column if not exists entry_external_id bigint null;

-- Widen the entry-type check to the full plan §5.1 list.
alter table public.entry_access_grants drop constraint if exists entry_access_grants_type_check;
alter table public.entry_access_grants
  add constraint entry_access_grants_type_check check (
    (entry_type)::text = any (array[
      'object'::text, 'page'::text, 'form'::text, 'page_schema'::text,
      'llm_spec'::text, 'product'::text, 'event'::text
    ])
  );

-- Key-shape integrity: product grants address entry_external_id (bigint),
-- every other type addresses the uuid entry_id.
alter table public.entry_access_grants drop constraint if exists entry_access_grants_key_shape_check;
alter table public.entry_access_grants
  add constraint entry_access_grants_key_shape_check check (
    (entry_type = 'product' and entry_external_id is not null and entry_id is null)
    or (entry_type <> 'product' and entry_external_id is null and entry_id is not null)
  );

-- Rebuild the uniqueness index over both key columns.
drop index if exists entry_access_grants_unique_grantee;
create unique index if not exists entry_access_grants_unique_grantee
  on public.entry_access_grants (
    entry_type, coalesce(entry_id, '00000000-0000-0000-0000-000000000000'::uuid),
    coalesce(entry_external_id, 0), grantee_kind, permission,
    coalesce(grantee_tenant_id, '00000000-0000-0000-0000-000000000000'::uuid),
    coalesce(grantee_tenant_role, ''),
    coalesce(grantee_user_id, '00000000-0000-0000-0000-000000000000'::uuid),
    coalesce(grantee_sub_tenant_id, '00000000-0000-0000-0000-000000000000'::uuid)
  );

create index if not exists idx_entry_access_grants_product
  on public.entry_access_grants (entry_external_id) where entry_type = 'product';

-- Entry validation: cover the two new types.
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
    when 'event' then
      select tenant_id into v_tenant from public.mentorbooking_events where id = new.entry_id;
    when 'product' then
      select tenant_id into v_tenant from public.mentorbooking_products where id = new.entry_external_id;
    else
      raise exception 'entry_access_grants: unsupported entry_type "%"', new.entry_type
        using errcode = '22023';
  end case;

  if v_tenant is null then
    raise exception 'entry_access_grants: entry % not found (or not tenant-owned)', coalesce(new.entry_id::text, new.entry_external_id::text)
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
  before insert or update of entry_type, entry_id, entry_external_id, tenant_id, grantee_kind, permission, object_policy_id
    on public.entry_access_grants
  for each row
  execute function public.validate_entry_access_grant_entry();

-- ─── 2. Product helpers ──────────────────────────────────────────────────────

create or replace function public.has_product_grant(p_product_id integer, p_permission text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.entry_access_grants g
    where g.entry_type = 'product'
      and g.entry_external_id = p_product_id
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

create or replace function public.my_product_grant_policy(p_product_id integer)
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select case when bool_or(g.object_policy_id is null) then null
              else (array_agg(distinct g.object_policy_id))[1] end
  from public.entry_access_grants g
  where g.entry_type = 'product'
    and g.entry_external_id = p_product_id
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

revoke execute on function public.has_product_grant(integer, text) from anon;
grant execute on function public.has_product_grant(integer, text) to authenticated;
revoke execute on function public.my_product_grant_policy(integer) from anon;
grant execute on function public.my_product_grant_policy(integer) to authenticated;

-- ─── 3. RLS read arms on the aggregate tables ────────────────────────────────

drop policy if exists "owned_select_mentorbooking_products" on public.mentorbooking_products;
create policy "owned_select_mentorbooking_products"
  on public.mentorbooking_products
  for select
  to authenticated
  using (
    public.can_access_owned_row(tenant_id, owner_user_id)
    or public.has_product_grant(id, 'read')
  );

drop policy if exists "owned_select_mentorbooking_events" on public.mentorbooking_events;
create policy "owned_select_mentorbooking_events"
  on public.mentorbooking_events
  for select
  to authenticated
  using (
    public.can_access_owned_row(tenant_id, owner_user_id)
    or public.has_entry_grant('event', id, 'read')
  );

-- ─── 4. Projection copy-on-sync (CI-18) ──────────────────────────────────────

-- Replaces the projected object's grant rows with copies of the product's
-- LIVE grants (grantee + permission + object_policy_id + expires_at copied;
-- granted_by cleared — the pipeline is the author). Stale rows (revoked or
-- expired source grants) disappear because only live grants are re-inserted.
-- Called from sync_product_object (after the upsert) and from the grants
-- trigger below (product-grant changes never touch the product row itself).
create or replace function public.sync_object_grants_from_product(target_product_id integer)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_projected_id uuid;
  v_has_product_grants boolean;
  v_has_object_grants boolean;
begin
  select id into v_projected_id from public.objects where source_product_id = target_product_id;
  if v_projected_id is null then
    return;
  end if;

  select exists (
    select 1 from public.entry_access_grants
    where entry_type = 'product' and entry_external_id = target_product_id
  ) into v_has_product_grants;
  select exists (
    select 1 from public.entry_access_grants
    where entry_type = 'object' and entry_id = v_projected_id
  ) into v_has_object_grants;

  if not v_has_product_grants and not v_has_object_grants then
    return; -- nothing to mirror (keeps the audit trail clean on product saves)
  end if;

  delete from public.entry_access_grants where entry_type = 'object' and entry_id = v_projected_id;

  insert into public.entry_access_grants (
    entry_type, entry_id, tenant_id, grantee_kind, grantee_tenant_id,
    grantee_tenant_role, grantee_user_id, grantee_sub_tenant_id, permission,
    object_policy_id, granted_by, expires_at
  )
  select
    'object', v_projected_id, g.tenant_id, g.grantee_kind, g.grantee_tenant_id,
    g.grantee_tenant_role, g.grantee_user_id, g.grantee_sub_tenant_id, g.permission,
    g.object_policy_id, null, g.expires_at
  from public.entry_access_grants g
  where g.entry_type = 'product'
    and g.entry_external_id = target_product_id
    and g.revoked_at is null
    and (g.expires_at is null or g.expires_at > now())
    -- Skip dead-role grants so the copy cannot fail the grantee-role trigger.
    and (
      g.grantee_kind <> 'tenant_role'
      or exists (
        select 1 from public.tenant_role_definitions d
        where d.tenant_id = coalesce(g.grantee_tenant_id, g.tenant_id)
          and lower(d.name) = lower(g.grantee_tenant_role)
      )
    );
end;
$$;

revoke execute on function public.sync_object_grants_from_product(integer) from public, anon, authenticated;
grant execute on function public.sync_object_grants_from_product(integer) to service_role;

-- Product-grant changes re-sync the projected object's copies (revocation on
-- the grants table never touches the product row, so the trigger is the only
-- propagation path). Object-grant rows written here do NOT re-trigger
-- (the trigger acts on 'product' rows only — no recursion).
create or replace function public.entry_grant_product_change_trigger()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_product_id bigint;
begin
  v_product_id := case
    when tg_op = 'DELETE' then old.entry_external_id
    else new.entry_external_id
  end;
  if v_product_id is null then
    return coalesce(new, old);
  end if;
  perform public.sync_object_grants_from_product(v_product_id);
  return coalesce(new, old);
end;
$$;

drop trigger if exists trg_entry_grant_product_change on public.entry_access_grants;
create trigger trg_entry_grant_product_change
  after insert or update or delete on public.entry_access_grants
  for each row
  execute function public.entry_grant_product_change_trigger();

-- ─── 5. Hook the copy into the projection writer ─────────────────────────────

-- Re-issue of sync_product_object (202610040005 body) with:
--   * grant cleanup on the product-deleted path,
--   * grant mirroring after the upsert.
create or replace function public.sync_product_object(target_product_id integer)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  product public.mentorbooking_products%rowtype;
  product_page public.pages%rowtype;
  product_schema public.page_schemas%rowtype;
  has_product_page boolean := false;
  product_field_schema jsonb;
  product_custom_values jsonb;
  event_values jsonb := '[]'::jsonb;
  object_schema jsonb;
  object_data jsonb;
  object_is_public boolean := false;
  object_label text;
  object_share_slug text;
  event_record record;
  previous_sync_setting text := current_setting('specy.product_object_sync', true);
begin
  perform set_config('specy.product_object_sync', 'on', true);
  select * into product from public.mentorbooking_products where id = target_product_id;
  if not found then
    -- Product deleted: clean up the projected object's grants BEFORE the
    -- object row disappears (no FK, but the ids are needed for the delete).
    delete from public.entry_access_grants g
    using public.objects o
    where g.entry_type = 'object'
      and g.entry_id = o.id
      and o.source_product_id = target_product_id;
    delete from public.objects where source_product_id = target_product_id;
    perform set_config('specy.product_object_sync', coalesce(previous_sync_setting, ''), true);
    return;
  end if;

  product_field_schema := coalesce(product.custom_field_schema, '{"product": {}, "event": {}}'::jsonb);
  product_custom_values := public.project_product_custom_fields(product_field_schema -> 'product', product.custom_fields);

  if product.product_page_id is not null then
    select * into product_page from public.pages
      where id = product.product_page_id and tenant_id = product.tenant_id;
    has_product_page := found;
  end if;
  if has_product_page then
    select * into product_schema from public.page_schemas where id = product_page.schema_id and tenant_id = product.tenant_id;
    object_is_public := found
      and product_page.status = 'published'
      and product.retired_at is null
      and product_schema.entity_kind = 'service-product'
      and product_schema.registration_status = 'registered';
  end if;

  for event_record in
    select e.id, e.date, e.time, e.end_time, e.duration_minutes, e.timezone, e.mode, e.custom_fields,
      p.name as page_name, p.slug as page_slug, p.content as page_content
    from public.mentorbooking_events e
    join public.pages p on p.id = e.page_id and p.tenant_id = e.tenant_id and p.status = 'published'
    join public.page_schemas s on s.id = p.schema_id and s.tenant_id = e.tenant_id
      and s.entity_kind = 'event' and s.registration_status = 'registered'
    where e.tenant_id = product.tenant_id
      and e.product_id = product.id
      and e.page_id is not null
      and e.timezone is not null
      and exists (select 1 from pg_catalog.pg_timezone_names tz where tz.name = e.timezone)
    order by e.date asc, e.time asc, e.id asc
  loop
    event_values := event_values || jsonb_build_array(jsonb_build_object(
      'id', event_record.id,
      'name', event_record.page_name,
      'slug', event_record.page_slug,
      'content', event_record.page_content,
      'date', event_record.date,
      'time', event_record.time,
      'end_time', event_record.end_time,
      'duration_minutes', event_record.duration_minutes,
      'timezone', event_record.timezone,
      'mode', event_record.mode,
      'custom_fields', public.project_product_custom_fields(product_field_schema -> 'event', event_record.custom_fields)
    ));
  end loop;

  object_schema := jsonb_build_object(
    'product', jsonb_build_object('type', 'object', 'required', true, 'properties', jsonb_build_object(
      'id', jsonb_build_object('type', 'string', 'required', true),
      'name', jsonb_build_object('type', 'string', 'required', true),
      'slug', jsonb_build_object('type', 'string'),
      'content', jsonb_build_object('type', 'object'),
      'description_de', jsonb_build_object('type', 'string'),
      'description_effort', jsonb_build_object('type', 'string'),
      'icon_name', jsonb_build_object('type', 'string'),
      'custom_fields', jsonb_build_object('type', 'object', 'properties', public.product_custom_object_schema(product_field_schema -> 'product'))
    )),
    'events', jsonb_build_object('type', 'array', 'items', jsonb_build_object('type', 'object', 'properties', jsonb_build_object(
      'id', jsonb_build_object('type', 'string'),
      'name', jsonb_build_object('type', 'string'),
      'slug', jsonb_build_object('type', 'string'),
      'content', jsonb_build_object('type', 'object'),
      'date', jsonb_build_object('type', 'date'),
      'time', jsonb_build_object('type', 'string'),
      'end_time', jsonb_build_object('type', 'string'),
      'duration_minutes', jsonb_build_object('type', 'number'),
      'timezone', jsonb_build_object('type', 'string'),
      'mode', jsonb_build_object('type', 'string'),
      'custom_fields', jsonb_build_object('type', 'object', 'properties', public.product_custom_object_schema(product_field_schema -> 'event'))
    )))
  );

  object_data := jsonb_build_object('product', jsonb_build_object(
    'id', product.integration_id,
    'name', product.name,
    'slug', product_page.slug,
    'content', coalesce(product_page.content, '{}'::jsonb),
    'description_de', product.description_de,
    'description_effort', product.description_effort,
    'icon_name', product.icon_name,
    'custom_fields', product_custom_values
  ), 'events', event_values);

  object_label := coalesce(product_page.name, product.name, 'Produkt');
  object_share_slug := case when product_page.slug is null then null
    else left('product-' || product_page.slug, 180) || '-' || left(replace(product.integration_id::text, '-', ''), 8) end;

  insert into public.objects (
    name, slug, description, agent_description, object_type, schema, data, status,
    requires_auth, api_enabled, share_enabled, share_slug, tenant_id, owner_user_id, source_product_id
  ) values (
    object_label,
    'product-' || product.integration_id::text,
    'Automatisch gepflegte Produktdaten',
    'Generiertes Produktobjekt mit veröffentlichten Veranstaltungen und freigegebenen Zusatzangaben.',
    'json', object_schema, object_data,
    case when product.retired_at is not null then 'archived' else 'published' end,
    false, object_is_public, object_is_public, case when object_is_public then object_share_slug else null end,
    product.tenant_id, product.owner_user_id, product.id
  )
  on conflict (source_product_id) where source_product_id is not null
  do update set
    name = excluded.name,
    description = excluded.description,
    agent_description = excluded.agent_description,
    object_type = excluded.object_type,
    schema = excluded.schema,
    data = excluded.data,
    status = excluded.status,
    requires_auth = excluded.requires_auth,
    api_enabled = excluded.api_enabled,
    share_enabled = excluded.share_enabled,
    share_slug = excluded.share_slug,
    tenant_id = excluded.tenant_id,
    owner_user_id = excluded.owner_user_id;

  -- CI-18: mirror the product's live grants onto the projected object.
  perform public.sync_object_grants_from_product(target_product_id);

  perform set_config('specy.product_object_sync', coalesce(previous_sync_setting, ''), true);
end;
$$;
