-- 202612300004_aggregate_project_scope.sql
-- Aggregate pages inherit their schema's project only inside the existing
-- aggregate write guard. This keeps shared schemas shared and leaves the
-- catalogue repair tail and direct ordinary-write behavior unchanged.

CREATE OR REPLACE FUNCTION public.validate_core_content_project_scope()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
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

  -- Product/event aggregate RPCs set this guard immediately before inserting
  -- their canonical page. Inherit the already-authorized schema scope before
  -- tenant and permission validation; NULL-schema/shared behavior is unchanged.
  IF TG_TABLE_NAME = 'pages'
     AND NEW.project_id IS NULL
     AND (v_new->>'schema_id') IS NOT NULL
     AND coalesce(current_setting('specy.event_page_write', true), '') = 'on' THEN
    SELECT project_id INTO NEW.project_id
    FROM public.page_schemas
    WHERE id = (v_new->>'schema_id')::uuid;
  END IF;

  IF NEW.project_id IS NOT NULL THEN
    SELECT tenant_id INTO v_project_tenant FROM public.projects WHERE id = NEW.project_id;
    IF v_project_tenant IS NULL OR v_project_tenant <> NEW.tenant_id THEN
      RAISE EXCEPTION 'project and content tenant do not match' USING ERRCODE = 'foreign_key_violation';
    END IF;
  END IF;

  IF (
    (TG_OP = 'INSERT' AND NEW.project_id IS NOT NULL)
    OR (TG_OP = 'UPDATE' AND (v_new->>'project_id')::uuid IS DISTINCT FROM (v_old->>'project_id')::uuid)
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

  IF TG_TABLE_NAME = 'pages' AND (v_new->>'schema_id') IS NOT NULL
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
