-- 202612280003_project_content_inventory.sql
-- Atomic, version-checked project content assignment and content permissions.
-- Idempotent. Registered after shared storage accounting.

CREATE OR REPLACE FUNCTION public.has_tenant_permission(
  target_tenant_id uuid,
  target_user_id uuid,
  permission text
) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT CASE
    WHEN permission IS NULL OR permission NOT IN (
      'projects.read','projects.write','projects.resources.read',
      'projects.resources.manage','projects.deploy',
      'pages.write','forms.write','objects.write','products.write'
    ) OR target_user_id IS NULL THEN false
    WHEN public.is_project_tenant_admin(target_tenant_id, target_user_id) THEN true
    ELSE EXISTS (
      SELECT 1
      FROM public.tenant_users tu
      LEFT JOIN public.tenant_support_grants tsg ON tsg.id = tu.support_grant_id
      JOIN public.tenant_role_definitions d
        ON d.tenant_id = tu.tenant_id
       AND lower(d.name) IN (SELECT lower(role_name) FROM unnest(tu.tenant_roles) AS role_name)
       AND d.permissions ? permission
      WHERE tu.tenant_id = target_tenant_id
        AND tu.user_id = target_user_id
        AND tu.status = 'active'
        AND tu.sub_tenant_id IS NULL
        AND (tu.support_grant_id IS NULL OR (tsg.revoked_at IS NULL AND tsg.expires_at > now()))
    )
  END;
$$;

CREATE OR REPLACE FUNCTION public.assign_product_aggregate_project(
  p_product_page_id uuid,
  p_source_project_id uuid,
  p_target_project_id uuid,
  p_tenant_id uuid,
  p_expected_updated_at timestamptz,
  p_actor_user_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_product record;
  v_page record;
  v_schema record;
  v_page_ids uuid[];
  v_schema_id uuid;
  v_event_pages integer := 0;
  v_schemas integer := 0;
BEGIN
  IF NOT public.has_tenant_permission(p_tenant_id, p_actor_user_id, 'products.write') THEN
    RAISE EXCEPTION 'products.write is required' USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT * INTO v_product FROM public.mentorbooking_products
  WHERE product_page_id = p_product_page_id AND tenant_id = p_tenant_id
  FOR UPDATE;
  IF NOT FOUND OR v_product.integration_id IS NULL THEN
    RAISE EXCEPTION 'product aggregate or public aggregate ID not found' USING ERRCODE = 'no_data_found';
  END IF;
  IF v_product.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RAISE EXCEPTION 'product changed concurrently' USING ERRCODE = 'lock_not_available';
  END IF;

  SELECT * INTO v_page FROM public.pages
  WHERE id = p_product_page_id AND tenant_id = p_tenant_id
  FOR UPDATE;
  IF NOT FOUND OR (v_page.project_id IS NOT NULL AND v_page.project_id <> p_source_project_id) THEN
    RAISE EXCEPTION 'canonical product page is not available for this assignment' USING ERRCODE = 'foreign_key_violation';
  END IF;
  v_page_ids := ARRAY[p_product_page_id];

  SELECT COALESCE(array_agg(e.page_id), '{}'::uuid[]) INTO v_page_ids
  FROM public.mentorbooking_events e
  WHERE e.product_id = v_product.id AND e.page_id IS NOT NULL;
  v_page_ids := array_cat(ARRAY[p_product_page_id], COALESCE(v_page_ids, '{}'::uuid[]));
  SELECT count(*) - 1 INTO v_event_pages FROM unnest(v_page_ids);

  -- Every aggregate page must currently share one scope; never split an
  -- already divergent aggregate silently.
  IF EXISTS (
    SELECT 1 FROM public.pages
    WHERE id = ANY(v_page_ids)
      AND project_id IS DISTINCT FROM v_page.project_id
  ) THEN
    RAISE EXCEPTION 'product aggregate pages have divergent project scopes' USING ERRCODE = 'foreign_key_violation';
  END IF;

  PERFORM set_config('specy.event_page_write', 'on', true);
  PERFORM set_config('specy.product_schema_reassignment', 'on', true);
  PERFORM set_config('specy.project_delete_approved', 'on', true);

  UPDATE public.pages SET project_id = p_target_project_id WHERE id = ANY(v_page_ids);

  -- Project-owned schemas move only when used exclusively by this aggregate.
  FOR v_schema_id IN
    SELECT DISTINCT schema_id FROM public.pages
    WHERE id = ANY(v_page_ids) AND schema_id IS NOT NULL
  LOOP
    SELECT * INTO v_schema FROM public.page_schemas WHERE id = v_schema_id FOR UPDATE;
    IF v_schema.project_id IS NOT NULL THEN
      IF v_schema.project_id <> p_source_project_id THEN
        RAISE EXCEPTION 'aggregate schema belongs to another project' USING ERRCODE = 'foreign_key_violation';
      END IF;
      IF EXISTS (
        SELECT 1 FROM public.pages
        WHERE schema_id = v_schema_id AND NOT (id = ANY(v_page_ids))
      ) THEN
        RAISE EXCEPTION 'aggregate schema is shared outside the product aggregate' USING ERRCODE = 'foreign_key_violation';
      END IF;
      UPDATE public.page_schemas SET project_id = p_target_project_id WHERE id = v_schema_id;
      v_schemas := v_schemas + 1;
    END IF;
  END LOOP;

  IF EXISTS (
    SELECT 1
    FROM public.pages page
    JOIN public.page_schemas schema ON schema.id = page.schema_id
    WHERE page.tenant_id = p_tenant_id
      AND NOT public.core_project_schema_reference_allowed(
        page.tenant_id, page.project_id, schema.tenant_id, schema.project_id
      )
  ) THEN
    RAISE EXCEPTION 'product assignment produced incompatible page/schema references'
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  RETURN jsonb_build_object(
    'productId', v_product.integration_id,
    'eventPages', v_event_pages,
    'schemas', v_schemas
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.assign_project_content_batch(
  p_project_id uuid,
  p_target_project_id uuid,
  p_actor_user_id uuid,
  p_items jsonb,
  p_reason text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_source public.projects%ROWTYPE;
  v_target public.projects%ROWTYPE;
  v_item jsonb;
  v_type text;
  v_id uuid;
  v_expected timestamptz;
  v_table text;
  v_permission text;
  v_row record;
  v_product_result jsonb;
  v_updated integer := 0;
  v_products integer := 0;
  v_event_pages integer := 0;
  v_schemas integer := 0;
BEGIN
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array'
     OR jsonb_array_length(p_items) NOT BETWEEN 1 AND 25 THEN
    RAISE EXCEPTION 'between 1 and 25 content items are required' USING ERRCODE = 'check_violation';
  END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'reason is required' USING ERRCODE = 'check_violation';
  END IF;

  SELECT * INTO v_source FROM public.projects WHERE id = p_project_id FOR UPDATE;
  IF NOT FOUND OR v_source.status <> 'active'
     OR NOT public.has_tenant_permission(v_source.tenant_id, p_actor_user_id, 'projects.write') THEN
    RAISE EXCEPTION 'active source project and projects.write are required' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_target_project_id IS NOT NULL THEN
    SELECT * INTO v_target FROM public.projects
    WHERE id = p_target_project_id AND tenant_id = v_source.tenant_id AND status = 'active'
    FOR UPDATE;
    IF NOT FOUND OR NOT public.has_tenant_permission(v_source.tenant_id, p_actor_user_id, 'projects.write') THEN
      RAISE EXCEPTION 'active target project and projects.write are required' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;

  PERFORM set_config('specy.project_delete_approved', 'on', true);
  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    v_type := v_item ->> 'type';
    v_id := (v_item ->> 'id')::uuid;
    v_expected := (v_item ->> 'expectedUpdatedAt')::timestamptz;
    IF v_id IS NULL OR v_expected IS NULL THEN
      RAISE EXCEPTION 'item ID and expectedUpdatedAt are required' USING ERRCODE = 'check_violation';
    END IF;

    IF v_type = 'products' THEN
      v_product_result := public.assign_product_aggregate_project(
        v_id, p_project_id, p_target_project_id, v_source.tenant_id, v_expected, p_actor_user_id
      );
      v_products := v_products + 1;
      v_event_pages := v_event_pages + COALESCE((v_product_result ->> 'eventPages')::integer, 0);
      v_schemas := v_schemas + COALESCE((v_product_result ->> 'schemas')::integer, 0);
      CONTINUE;
    END IF;

    v_table := CASE v_type
      WHEN 'forms' THEN 'forms'
      WHEN 'pages' THEN 'pages'
      WHEN 'page_schemas' THEN 'page_schemas'
      WHEN 'objects' THEN 'objects'
      ELSE NULL
    END;
    v_permission := CASE v_type
      WHEN 'forms' THEN 'forms.write'
      WHEN 'pages' THEN 'pages.write'
      WHEN 'page_schemas' THEN 'pages.write'
      WHEN 'objects' THEN 'objects.write'
      ELSE NULL
    END;
    IF v_table IS NULL THEN
      RAISE EXCEPTION 'unsupported content type: %', v_type USING ERRCODE = 'check_violation';
    END IF;
    IF NOT public.has_tenant_permission(v_source.tenant_id, p_actor_user_id, v_permission) THEN
      RAISE EXCEPTION '% is required', v_permission USING ERRCODE = 'insufficient_privilege';
    END IF;

    EXECUTE format('SELECT * FROM public.%I WHERE id = $1 FOR UPDATE', v_table) INTO v_row USING v_id;
    IF NOT FOUND OR v_row.tenant_id <> v_source.tenant_id
       OR (v_row.project_id IS NOT NULL AND v_row.project_id <> p_project_id) THEN
      RAISE EXCEPTION 'content row is not available for this assignment' USING ERRCODE = 'foreign_key_violation';
    END IF;
    IF v_row.updated_at IS DISTINCT FROM v_expected THEN
      RAISE EXCEPTION 'content changed concurrently' USING ERRCODE = 'lock_not_available';
    END IF;
    IF v_table = 'forms' AND v_row.type = 'registration' THEN
      RAISE EXCEPTION 'registration forms remain workspace-shared' USING ERRCODE = 'check_violation';
    END IF;
    IF v_table = 'objects' AND v_row.source_product_id IS NOT NULL THEN
      RAISE EXCEPTION 'system-projected objects must be assigned through their source pipeline'
        USING ERRCODE = 'check_violation';
    END IF;

    EXECUTE format('UPDATE public.%I SET project_id = $1 WHERE id = $2', v_table)
      USING p_target_project_id, v_id;
    v_updated := v_updated + 1;
  END LOOP;

  IF EXISTS (
    SELECT 1
    FROM public.pages page
    JOIN public.page_schemas schema ON schema.id = page.schema_id
    WHERE page.tenant_id = v_source.tenant_id
      AND NOT public.core_project_schema_reference_allowed(
        page.tenant_id, page.project_id, schema.tenant_id, schema.project_id
      )
  ) THEN
    RAISE EXCEPTION 'content assignment produced incompatible page/schema references'
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  PERFORM public.append_core_project_audit(
    p_project_id, v_source.tenant_id, p_project_id::text,
    'content_scope', 'user', p_actor_user_id, NULL, NULL,
    left(btrim(p_reason), 500),
    jsonb_build_object(
      'updatedItems', v_updated,
      'productAggregates', v_products,
      'eventPages', v_event_pages,
      'schemas', v_schemas,
      'targetProjectId', p_target_project_id
    )
  );
  RETURN jsonb_build_object(
    'updatedItems', v_updated,
    'productAggregates', v_products,
    'eventPages', v_event_pages,
    'schemas', v_schemas
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.assign_product_aggregate_project(uuid,uuid,uuid,uuid,timestamptz,uuid) FROM anon, authenticated, public;
REVOKE EXECUTE ON FUNCTION public.assign_project_content_batch(uuid,uuid,uuid,jsonb,text) FROM anon, authenticated, public;
GRANT EXECUTE ON FUNCTION public.assign_product_aggregate_project(uuid,uuid,uuid,uuid,timestamptz,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.assign_project_content_batch(uuid,uuid,uuid,jsonb,text) TO service_role;
