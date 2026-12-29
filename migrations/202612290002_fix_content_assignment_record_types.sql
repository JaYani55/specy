-- 202612290002_fix_content_assignment_record_types.sql
-- Fix the two remaining cross-table record/type errors in content assignment.
-- objects.source_product_id and mentorbooking_products.id are integers, not UUIDs.
-- Generic record rows must be read through jsonb before table-specific access.
-- Confirmed schema assignments can include dependent product aggregates/pages
-- atomically through includeDependencies; scope rules remain enforced.
-- Idempotent: canonically replaces only the affected function definitions.

CREATE OR REPLACE FUNCTION public.validate_core_content_project_scope()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_new jsonb;
  v_old jsonb;
  v_project_tenant uuid;
  v_schema_tenant uuid;
  v_schema_project uuid;
  v_source_project uuid;
  v_link_tenant uuid;
  v_link_project uuid;
BEGIN
  v_new := to_jsonb(NEW);
  IF TG_OP = 'UPDATE' THEN
    v_old := to_jsonb(OLD);
  END IF;

  IF NEW.tenant_id IS NULL AND NEW.project_id IS NOT NULL THEN
    RAISE EXCEPTION 'global/system rows cannot be project-owned' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.project_id IS NOT NULL THEN
    SELECT tenant_id INTO v_project_tenant FROM public.projects WHERE id = NEW.project_id;
    IF v_project_tenant IS NULL OR v_project_tenant <> NEW.tenant_id THEN
      RAISE EXCEPTION 'project and content tenant do not match' USING ERRCODE = 'foreign_key_violation';
    END IF;
  END IF;

  IF (
    (TG_OP = 'INSERT' AND NEW.project_id IS NOT NULL)
    OR (
      TG_OP = 'UPDATE'
      AND (v_new->>'project_id')::uuid IS DISTINCT FROM (v_old->>'project_id')::uuid
    )
  ) AND public.current_user_id() IS NOT NULL
     AND NOT public.has_tenant_permission(NEW.tenant_id, public.current_user_id(), 'projects.write') THEN
    RAISE EXCEPTION 'projects.write is required to change content scope' USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF TG_TABLE_NAME = 'forms' AND v_new->>'type' = 'registration'
     AND coalesce(current_setting('specy.registration_scope_sync', true), '') <> 'on' THEN
    SELECT tenant_id, project_id INTO v_link_tenant, v_link_project
    FROM public.tenant_registration_links WHERE registration_form_id = NEW.id;
    IF FOUND AND (v_link_tenant <> NEW.tenant_id OR NEW.project_id IS DISTINCT FROM v_link_project) THEN
      RAISE EXCEPTION 'registration link and form project scopes must match; use the batch assignment'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF TG_TABLE_NAME = 'objects' AND (v_new->>'source_product_id') IS NOT NULL
     AND coalesce(current_setting('specy.product_object_sync', true), '') = 'on' THEN
    SELECT page.project_id INTO v_source_project
    FROM public.mentorbooking_products product
    JOIN public.pages page ON page.id = product.product_page_id
    WHERE product.id = (v_new->>'source_product_id')::integer;
    NEW.project_id := v_source_project;
  END IF;

  IF TG_TABLE_NAME = 'pages' AND (v_new->>'schema_id')::uuid IS NOT NULL
     AND coalesce(current_setting('specy.project_delete_approved', true), '') <> 'on' THEN
    SELECT tenant_id, project_id INTO v_schema_tenant, v_schema_project
    FROM public.page_schemas WHERE id = (v_new->>'schema_id')::uuid;
    IF NOT FOUND OR NOT public.core_project_schema_reference_allowed(
      NEW.tenant_id, NEW.project_id, v_schema_tenant, v_schema_project
    ) THEN
      RAISE EXCEPTION 'page and schema project scopes are incompatible' USING ERRCODE = 'foreign_key_violation';
    END IF;
  END IF;

  IF TG_TABLE_NAME = 'page_schemas' AND TG_OP = 'UPDATE'
     AND (v_new->>'project_id')::uuid IS DISTINCT FROM (v_old->>'project_id')::uuid
     AND coalesce(current_setting('specy.project_delete_approved', true), '') <> 'on' THEN
    IF EXISTS (
      SELECT 1 FROM public.pages page
      WHERE page.schema_id = NEW.id
        AND NOT public.core_project_schema_reference_allowed(
          page.tenant_id, page.project_id, NEW.tenant_id, NEW.project_id
        )
    ) THEN
      RAISE EXCEPTION 'schema scope change would orphan an existing page reference'
        USING ERRCODE = 'foreign_key_violation';
    END IF;
  END IF;
  RETURN NEW;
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
    IF current_setting('specy.content_dependency_expansion', true) = 'on'
       AND v_schema_id = NULLIF(current_setting('specy.content_dependency_schema_id', true), '')::uuid THEN
      -- The outer schema assignment moves this row after every dependent page.
      CONTINUE;
    END IF;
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

  IF current_setting('specy.content_dependency_expansion', true) <> 'on' AND EXISTS (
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
LANGUAGE plpgsql SECURITY DEFINER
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
  v_form public.forms%ROWTYPE;
  v_form_type text;
  v_product_result jsonb;
  v_registration_key text;
  v_registration_keys text[] := '{}'::text[];
  v_updated integer := 0;
  v_products integer := 0;
  v_event_pages integer := 0;
  v_schemas integer := 0;
  v_registrations integer := 0;
  v_dependency_product_page uuid;
  v_dependency_updated timestamptz;
  v_dependency_page public.pages%ROWTYPE;
  v_dependency_total integer;
  v_processed_products uuid[] := '{}'::uuid[];
  v_dependent_pages integer := 0;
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
    IF v_item ? 'includeDependencies'
       AND jsonb_typeof(v_item -> 'includeDependencies') <> 'boolean' THEN
      RAISE EXCEPTION 'includeDependencies must be boolean' USING ERRCODE = 'check_violation';
    END IF;
    IF coalesce((v_item ->> 'includeDependencies')::boolean, false) AND v_type <> 'page_schemas' THEN
      RAISE EXCEPTION 'includeDependencies is supported only for page_schemas' USING ERRCODE = 'check_violation';
    END IF;

    IF v_type = 'products' THEN
      IF v_id = ANY(v_processed_products) THEN CONTINUE; END IF;
      v_product_result := public.assign_product_aggregate_project(
        v_id, p_project_id, p_target_project_id, v_source.tenant_id, v_expected, p_actor_user_id
      );
      v_processed_products := array_append(v_processed_products, v_id);
      v_products := v_products + 1;
      v_event_pages := v_event_pages + COALESCE((v_product_result ->> 'eventPages')::integer, 0);
      v_schemas := v_schemas + COALESCE((v_product_result ->> 'schemas')::integer, 0);
      v_dependent_pages := v_dependent_pages + 1 + COALESCE((v_product_result ->> 'eventPages')::integer, 0);
      CONTINUE;
    END IF;

    IF v_type = 'registration_links' THEN
      IF NOT public.has_tenant_permission(v_source.tenant_id, p_actor_user_id, 'forms.write') THEN
        RAISE EXCEPTION 'forms.write is required' USING ERRCODE = 'insufficient_privilege';
      END IF;
      v_registration_key := public.assign_registration_project_scope(
        v_type, v_id, v_expected, p_project_id, p_target_project_id, v_source.tenant_id
      );
      IF v_registration_key = ANY(v_registration_keys) THEN
        RAISE EXCEPTION 'registration link and form must not be selected together' USING ERRCODE = 'check_violation';
      END IF;
      v_registration_keys := array_append(v_registration_keys, v_registration_key);
      v_registrations := v_registrations + 1;
      v_updated := v_updated + 1;
      CONTINUE;
    END IF;

    IF v_type = 'forms' THEN
      IF NOT public.has_tenant_permission(v_source.tenant_id, p_actor_user_id, 'forms.write') THEN
        RAISE EXCEPTION 'forms.write is required' USING ERRCODE = 'insufficient_privilege';
      END IF;
      SELECT type::text INTO v_form_type FROM public.forms
      WHERE id = v_id AND tenant_id = v_source.tenant_id;
      IF v_form_type = 'registration' THEN
        v_registration_key := public.assign_registration_project_scope(
          v_type, v_id, v_expected, p_project_id, p_target_project_id, v_source.tenant_id
        );
        IF v_registration_key = ANY(v_registration_keys) THEN
          RAISE EXCEPTION 'registration link and form must not be selected together' USING ERRCODE = 'check_violation';
        END IF;
        v_registration_keys := array_append(v_registration_keys, v_registration_key);
        v_registrations := v_registrations + 1;
        v_updated := v_updated + 1;
        CONTINUE;
      END IF;

      -- Standard forms use a typed row rather than the former dynamic record.
      SELECT * INTO v_form FROM public.forms WHERE id = v_id FOR UPDATE;
      IF NOT FOUND OR v_form.tenant_id <> v_source.tenant_id OR v_form.type::text = 'registration'
         OR (v_form.project_id IS NOT NULL AND v_form.project_id <> p_project_id) THEN
        RAISE EXCEPTION 'content row is not available for this assignment' USING ERRCODE = 'foreign_key_violation';
      END IF;
      IF v_form.updated_at IS DISTINCT FROM v_expected THEN
        RAISE EXCEPTION 'content changed concurrently' USING ERRCODE = 'lock_not_available';
      END IF;
      UPDATE public.forms SET project_id = p_target_project_id WHERE id = v_id;
      v_updated := v_updated + 1;
      CONTINUE;
    END IF;

    v_table := CASE v_type
      WHEN 'pages' THEN 'pages'
      WHEN 'page_schemas' THEN 'page_schemas'
      WHEN 'objects' THEN 'objects'
      ELSE NULL
    END;
    v_permission := CASE v_type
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

    IF v_table = 'page_schemas' AND coalesce((v_item ->> 'includeDependencies')::boolean, false) THEN
      SELECT count(*) INTO v_dependency_total
      FROM public.pages page
      WHERE page.schema_id = v_id AND page.tenant_id = v_source.tenant_id;
      IF v_dependency_total > 250 THEN
        RAISE EXCEPTION 'schema dependency budget exceeded' USING ERRCODE = 'check_violation';
      END IF;
      IF EXISTS (
        SELECT 1 FROM public.pages page
        WHERE page.schema_id = v_id AND page.tenant_id = v_source.tenant_id
          AND page.project_id IS NOT NULL AND page.project_id <> p_project_id
          AND page.project_id IS DISTINCT FROM p_target_project_id
      ) THEN
        RAISE EXCEPTION 'schema has pages owned by another project' USING ERRCODE = 'foreign_key_violation';
      END IF;

      -- Move each owning product aggregate before the schema. Product RPCs
      -- recheck permission, aggregate scope and the current product version.
      -- The selected schema and final reference check are deferred to this batch.
      PERFORM set_config('specy.content_dependency_expansion', 'on', true);
      PERFORM set_config('specy.content_dependency_schema_id', v_id::text, true);
      FOR v_dependency_product_page, v_dependency_updated IN
        SELECT DISTINCT product.product_page_id, product.updated_at
        FROM public.pages page
        JOIN public.mentorbooking_products product
          ON product.tenant_id = page.tenant_id
         AND (
           product.product_page_id = page.id
           OR EXISTS (
             SELECT 1 FROM public.mentorbooking_events e
             WHERE e.page_id = page.id AND e.product_id = product.id
           )
         )
        WHERE page.schema_id = v_id AND page.tenant_id = v_source.tenant_id
          AND (
            page.project_id IS NULL OR page.project_id = p_project_id
            OR page.project_id = p_target_project_id
          )
        ORDER BY product.product_page_id
      LOOP
        IF v_dependency_product_page = ANY(v_processed_products) THEN CONTINUE; END IF;
        v_product_result := public.assign_product_aggregate_project(
          v_dependency_product_page, p_project_id, p_target_project_id,
          v_source.tenant_id, v_dependency_updated, p_actor_user_id
        );
        v_processed_products := array_append(v_processed_products, v_dependency_product_page);
        v_products := v_products + 1;
        v_event_pages := v_event_pages + COALESCE((v_product_result ->> 'eventPages')::integer, 0);
        v_schemas := v_schemas + COALESCE((v_product_result ->> 'schemas')::integer, 0);
        v_dependent_pages := v_dependent_pages + 1 + COALESCE((v_product_result ->> 'eventPages')::integer, 0);
      END LOOP;
      PERFORM set_config('specy.content_dependency_expansion', 'off', true);
      PERFORM set_config('specy.content_dependency_schema_id', '', true);

      -- Plain pages have no product aggregate. Lock their current rows and
      -- move only unassigned/source-owned pages; other-project pages abort above.
      FOR v_dependency_page IN
        SELECT page.* FROM public.pages page
        WHERE page.schema_id = v_id AND page.tenant_id = v_source.tenant_id
          AND (page.project_id IS NULL OR page.project_id = p_project_id)
          AND NOT EXISTS (
            SELECT 1 FROM public.mentorbooking_products product
            WHERE product.tenant_id = page.tenant_id
              AND (
                product.product_page_id = page.id
                OR EXISTS (
                  SELECT 1 FROM public.mentorbooking_events e
                  WHERE e.page_id = page.id AND e.product_id = product.id
                )
              )
          )
        ORDER BY page.id
        FOR UPDATE
      LOOP
        UPDATE public.pages SET project_id = p_target_project_id WHERE id = v_dependency_page.id;
        v_dependent_pages := v_dependent_pages + 1;
      END LOOP;
    END IF;

    IF v_table = 'objects' AND (to_jsonb(v_row)->>'source_product_id') IS NOT NULL THEN
      RAISE EXCEPTION 'system-projected objects must be assigned through their source pipeline'
        USING ERRCODE = 'check_violation';
    END IF;

    EXECUTE format('UPDATE public.%I SET project_id = $1 WHERE id = $2', v_table)
      USING p_target_project_id, v_id;
    v_updated := v_updated + 1;
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM public.pages page
    JOIN public.page_schemas schema ON schema.id = page.schema_id
    WHERE page.tenant_id = v_source.tenant_id
      AND NOT public.core_project_schema_reference_allowed(
        page.tenant_id, page.project_id, schema.tenant_id, schema.project_id
      )
  ) THEN
    RAISE EXCEPTION 'content assignment produced incompatible page/schema references'
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.tenant_registration_links link
    JOIN public.forms form ON form.id = link.registration_form_id
    WHERE link.tenant_id = v_source.tenant_id AND link.project_id IS DISTINCT FROM form.project_id
  ) THEN
    RAISE EXCEPTION 'content assignment produced divergent registration scopes'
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
      'registrationAggregates', v_registrations,
      'dependentPages', v_dependent_pages,
      'targetProjectId', p_target_project_id
    )
  );
  RETURN jsonb_build_object(
    'updatedItems', v_updated,
    'productAggregates', v_products,
    'eventPages', v_event_pages,
    'schemas', v_schemas,
    'registrationAggregates', v_registrations,
    'dependentPages', v_dependent_pages
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.assign_product_aggregate_project(uuid,uuid,uuid,uuid,timestamptz,uuid) FROM anon, authenticated, public;
GRANT EXECUTE ON FUNCTION public.assign_product_aggregate_project(uuid,uuid,uuid,uuid,timestamptz,uuid) TO service_role;
REVOKE EXECUTE ON FUNCTION public.assign_project_content_batch(uuid,uuid,uuid,jsonb,text) FROM anon, authenticated, public;
GRANT EXECUTE ON FUNCTION public.assign_project_content_batch(uuid,uuid,uuid,jsonb,text) TO service_role;
