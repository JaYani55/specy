-- 202612280004_project_content_assignment_registration.sql
-- Fix standard form assignment, add atomic registration link/form project scope,
-- and preserve that scope during project deletion. Idempotent.

ALTER TABLE public.tenant_registration_links ADD COLUMN IF NOT EXISTS project_id uuid NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tenant_registration_links_project_tenant_fkey') THEN
    ALTER TABLE public.tenant_registration_links ADD CONSTRAINT tenant_registration_links_project_tenant_fkey
      FOREIGN KEY (project_id, tenant_id) REFERENCES public.projects(id, tenant_id) ON DELETE RESTRICT;
  END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS ix_tenant_registration_links_project
  ON public.tenant_registration_links (tenant_id, project_id);

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.tenant_registration_links link
    JOIN public.forms form ON form.id = link.registration_form_id
    WHERE link.tenant_id <> form.tenant_id OR link.project_id IS DISTINCT FROM form.project_id
  ) THEN
    RAISE EXCEPTION 'existing registration pairs require manual tenant/project reconciliation'
      USING ERRCODE = 'foreign_key_violation';
  END IF;
END;
$$;

-- Registration forms are project-assignable. A linked form and its link must
-- always have the same scope; only the atomic RPC/deletion workflow may set the
-- synchronization flag while it updates both rows in one transaction.
CREATE OR REPLACE FUNCTION public.validate_core_content_project_scope()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_project_tenant uuid;
  v_schema_tenant uuid;
  v_schema_project uuid;
  v_source_project uuid;
  v_link_tenant uuid;
  v_link_project uuid;
BEGIN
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
    OR (TG_OP = 'UPDATE' AND NEW.project_id IS DISTINCT FROM OLD.project_id)
  ) AND public.current_user_id() IS NOT NULL
     AND NOT public.has_tenant_permission(NEW.tenant_id, public.current_user_id(), 'projects.write') THEN
    RAISE EXCEPTION 'projects.write is required to change content scope' USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF TG_TABLE_NAME = 'forms' AND NEW.type::text = 'registration'
     AND coalesce(current_setting('specy.registration_scope_sync', true), '') <> 'on' THEN
    SELECT tenant_id, project_id INTO v_link_tenant, v_link_project
    FROM public.tenant_registration_links WHERE registration_form_id = NEW.id;
    IF FOUND AND (v_link_tenant <> NEW.tenant_id OR NEW.project_id IS DISTINCT FROM v_link_project) THEN
      RAISE EXCEPTION 'registration link and form project scopes must match; use the batch assignment'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF TG_TABLE_NAME = 'objects' AND NEW.source_product_id IS NOT NULL
     AND coalesce(current_setting('specy.product_object_sync', true), '') = 'on' THEN
    SELECT page.project_id INTO v_source_project
    FROM public.mentorbooking_products product
    JOIN public.pages page ON page.id = product.product_page_id
    WHERE product.id = NEW.source_product_id;
    NEW.project_id := v_source_project;
  END IF;

  IF TG_TABLE_NAME = 'pages' AND NEW.schema_id IS NOT NULL
     AND coalesce(current_setting('specy.project_delete_approved', true), '') <> 'on' THEN
    SELECT tenant_id, project_id INTO v_schema_tenant, v_schema_project
    FROM public.page_schemas WHERE id = NEW.schema_id;
    IF NOT FOUND OR NOT public.core_project_schema_reference_allowed(
      NEW.tenant_id, NEW.project_id, v_schema_tenant, v_schema_project
    ) THEN
      RAISE EXCEPTION 'page and schema project scopes are incompatible' USING ERRCODE = 'foreign_key_violation';
    END IF;
  END IF;

  IF TG_TABLE_NAME = 'page_schemas' AND TG_OP = 'UPDATE'
     AND NEW.project_id IS DISTINCT FROM OLD.project_id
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

CREATE OR REPLACE FUNCTION public.validate_registration_link_project_scope()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_project_tenant uuid;
  v_form_tenant uuid;
  v_form_project uuid;
BEGIN
  IF NEW.project_id IS NOT NULL THEN
    SELECT tenant_id INTO v_project_tenant FROM public.projects WHERE id = NEW.project_id;
    IF v_project_tenant IS NULL OR v_project_tenant <> NEW.tenant_id THEN
      RAISE EXCEPTION 'project and registration link tenant do not match' USING ERRCODE = 'foreign_key_violation';
    END IF;
  END IF;
  IF (
    (TG_OP = 'INSERT' AND NEW.project_id IS NOT NULL)
    OR (TG_OP = 'UPDATE' AND NEW.project_id IS DISTINCT FROM OLD.project_id)
  ) AND public.current_user_id() IS NOT NULL
     AND NOT public.has_tenant_permission(NEW.tenant_id, public.current_user_id(), 'projects.write') THEN
    RAISE EXCEPTION 'projects.write is required to change registration link scope'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NEW.registration_form_id IS NOT NULL
     AND coalesce(current_setting('specy.registration_scope_sync', true), '') <> 'on' THEN
    SELECT tenant_id, project_id INTO v_form_tenant, v_form_project
    FROM public.forms WHERE id = NEW.registration_form_id;
    IF NOT FOUND OR v_form_tenant <> NEW.tenant_id
       OR v_form_project IS DISTINCT FROM NEW.project_id THEN
      RAISE EXCEPTION 'registration link and form project scopes must match; use the batch assignment'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_registration_link_project_scope ON public.tenant_registration_links;
CREATE TRIGGER trg_registration_link_project_scope
BEFORE INSERT OR UPDATE ON public.tenant_registration_links
FOR EACH ROW EXECUTE FUNCTION public.validate_registration_link_project_scope();
DROP TRIGGER IF EXISTS trg_registration_link_project_scope_audit ON public.tenant_registration_links;
CREATE TRIGGER trg_registration_link_project_scope_audit
AFTER UPDATE OF project_id ON public.tenant_registration_links
FOR EACH ROW WHEN (OLD.project_id IS DISTINCT FROM NEW.project_id)
EXECUTE FUNCTION public.audit_core_content_scope_change();

-- Locks are always form first, then link. The selected row's optimistic version
-- is checked after both locks. Legacy formless links and orphan forms remain
-- assignable; linked pairs move or share atomically.
CREATE OR REPLACE FUNCTION public.assign_registration_project_scope(
  p_item_type text,
  p_item_id uuid,
  p_expected_updated_at timestamptz,
  p_source_project_id uuid,
  p_target_project_id uuid,
  p_tenant_id uuid
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_form_id uuid;
  v_form public.forms%ROWTYPE;
  v_link public.tenant_registration_links%ROWTYPE;
  v_form_found boolean := false;
  v_link_found boolean := false;
BEGIN
  IF p_item_type NOT IN ('forms','registration_links') THEN
    RAISE EXCEPTION 'unsupported registration item type' USING ERRCODE = 'check_violation';
  END IF;

  IF p_item_type = 'forms' THEN
    v_form_id := p_item_id;
  ELSE
    SELECT registration_form_id INTO v_form_id
    FROM public.tenant_registration_links WHERE id = p_item_id AND tenant_id = p_tenant_id;
  END IF;

  IF v_form_id IS NOT NULL THEN
    SELECT * INTO v_form FROM public.forms WHERE id = v_form_id FOR UPDATE;
    v_form_found := FOUND;
    IF NOT v_form_found OR v_form.tenant_id <> p_tenant_id OR v_form.type::text <> 'registration'
       OR (v_form.project_id IS NOT NULL AND v_form.project_id <> p_source_project_id) THEN
      RAISE EXCEPTION 'registration form is not available for this assignment' USING ERRCODE = 'foreign_key_violation';
    END IF;
  END IF;

  IF p_item_type = 'forms' THEN
    SELECT * INTO v_link FROM public.tenant_registration_links
    WHERE registration_form_id = p_item_id AND tenant_id = p_tenant_id
    FOR UPDATE;
  ELSE
    SELECT * INTO v_link FROM public.tenant_registration_links
    WHERE id = p_item_id AND tenant_id = p_tenant_id
    FOR UPDATE;
  END IF;
  v_link_found := FOUND;

  IF p_item_type = 'registration_links' THEN
    IF NOT v_link_found OR (v_link.project_id IS NOT NULL AND v_link.project_id <> p_source_project_id) THEN
      RAISE EXCEPTION 'registration link is not available for this assignment' USING ERRCODE = 'foreign_key_violation';
    END IF;
    IF v_link.registration_form_id IS DISTINCT FROM v_form_id THEN
      RAISE EXCEPTION 'registration link changed concurrently' USING ERRCODE = 'lock_not_available';
    END IF;
    IF v_link.updated_at IS DISTINCT FROM p_expected_updated_at THEN
      RAISE EXCEPTION 'registration link changed concurrently' USING ERRCODE = 'lock_not_available';
    END IF;
  ELSIF v_form.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RAISE EXCEPTION 'registration form changed concurrently' USING ERRCODE = 'lock_not_available';
  END IF;

  IF v_link_found AND v_form_found
     AND v_link.project_id IS DISTINCT FROM v_form.project_id THEN
    RAISE EXCEPTION 'registration pair has divergent project scopes' USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF NOT v_link_found AND NOT v_form_found THEN
    RAISE EXCEPTION 'registration content not found' USING ERRCODE = 'no_data_found';
  END IF;

  PERFORM set_config('specy.registration_scope_sync', 'on', true);
  IF v_form_found THEN
    UPDATE public.forms SET project_id = p_target_project_id WHERE id = v_form.id;
  END IF;
  IF v_link_found THEN
    UPDATE public.tenant_registration_links SET project_id = p_target_project_id WHERE id = v_link.id;
  END IF;

  IF v_link_found AND v_form_found AND EXISTS (
    SELECT 1 FROM public.tenant_registration_links link
    JOIN public.forms form ON form.id = link.registration_form_id
    WHERE link.id = v_link.id AND link.project_id IS DISTINCT FROM form.project_id
  ) THEN
    RAISE EXCEPTION 'registration pair assignment produced divergent scopes' USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN COALESCE(v_link.id, v_form.id)::text;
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
    IF v_table = 'objects' AND v_row.source_product_id IS NOT NULL THEN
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
      'targetProjectId', p_target_project_id
    )
  );
  RETURN jsonb_build_object(
    'updatedItems', v_updated,
    'productAggregates', v_products,
    'eventPages', v_event_pages,
    'schemas', v_schemas,
    'registrationAggregates', v_registrations
  );
END;
$$;

-- Hard deletion uses the same pair synchronization and removes links before
-- forms so ON DELETE SET NULL cannot silently detach a registration form.
CREATE OR REPLACE FUNCTION public.finalize_core_project_delete(
  p_project_id uuid,
  p_actor_user_id uuid,
  p_content_disposition text,
  p_target_project_id uuid,
  p_reason text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_project public.projects%ROWTYPE;
  v_counts jsonb;
BEGIN
  SELECT * INTO v_project FROM public.projects WHERE id = p_project_id FOR UPDATE;
  IF NOT FOUND OR NOT public.is_project_tenant_admin(v_project.tenant_id, p_actor_user_id) THEN
    RAISE EXCEPTION 'project not found or actor denied' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF EXISTS (SELECT 1 FROM public.project_bindings WHERE project_id = p_project_id AND status <> 'detached') THEN
    RAISE EXCEPTION 'live bindings remain' USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM public.project_deploy_targets WHERE project_id = p_project_id AND status <> 'disabled') THEN
    RAISE EXCEPTION 'active deploy targets remain' USING ERRCODE = 'foreign_key_violation';
  END IF;
  v_counts := public.preflight_core_project_delete(
    p_project_id, p_actor_user_id, p_content_disposition, p_target_project_id
  );

  PERFORM set_config('specy.project_delete_approved', 'on', true);
  PERFORM set_config('specy.registration_scope_sync', 'on', true);
  IF p_content_disposition IN ('reassign','share') THEN
    UPDATE public.pages SET project_id = CASE WHEN p_content_disposition = 'share' THEN NULL ELSE p_target_project_id END
    WHERE project_id = p_project_id;
    UPDATE public.page_schemas SET project_id = CASE WHEN p_content_disposition = 'share' THEN NULL ELSE p_target_project_id END
    WHERE project_id = p_project_id;
    UPDATE public.tenant_registration_links
    SET project_id = CASE WHEN p_content_disposition = 'share' THEN NULL ELSE p_target_project_id END
    WHERE project_id = p_project_id;
    UPDATE public.forms SET project_id = CASE WHEN p_content_disposition = 'share' THEN NULL ELSE p_target_project_id END
    WHERE project_id = p_project_id;
    UPDATE public.objects SET project_id = CASE WHEN p_content_disposition = 'share' THEN NULL ELSE p_target_project_id END
    WHERE project_id = p_project_id;
  ELSE
    DELETE FROM public.tenant_registration_links WHERE project_id = p_project_id;
    DELETE FROM public.pages WHERE project_id = p_project_id;
    DELETE FROM public.forms WHERE project_id = p_project_id;
    DELETE FROM public.objects WHERE project_id = p_project_id;
    DELETE FROM public.page_schemas WHERE project_id = p_project_id;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.pages page
    JOIN public.page_schemas schema ON schema.id = page.schema_id
    WHERE page.tenant_id = v_project.tenant_id
      AND NOT public.core_project_schema_reference_allowed(
        page.tenant_id, page.project_id, schema.tenant_id, schema.project_id
      )
  ) THEN RAISE EXCEPTION 'content disposition produced incompatible references' USING ERRCODE = 'foreign_key_violation'; END IF;
  IF EXISTS (
    SELECT 1 FROM public.tenant_registration_links link
    JOIN public.forms form ON form.id = link.registration_form_id
    WHERE link.tenant_id = v_project.tenant_id AND link.project_id IS DISTINCT FROM form.project_id
  ) THEN RAISE EXCEPTION 'content disposition produced divergent registration scopes' USING ERRCODE = 'foreign_key_violation'; END IF;

  DELETE FROM public.project_deploy_targets WHERE project_id = p_project_id;
  UPDATE public.project_binding_audit_log SET project_id = NULL WHERE project_id = p_project_id;
  PERFORM public.append_core_project_audit(
    p_project_id, v_project.tenant_id, COALESCE(v_project.legacy_key, v_project.id::text),
    'delete', 'user', p_actor_user_id, 'archived', NULL, left(btrim(p_reason), 500),
    jsonb_build_object('contentDisposition', p_content_disposition, 'targetProjectId', p_target_project_id, 'counts', v_counts)
  );
  DELETE FROM public.projects WHERE id = p_project_id;
  RETURN jsonb_build_object('deleted', true, 'projectId', p_project_id);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.assign_registration_project_scope(text,uuid,timestamptz,uuid,uuid,uuid) FROM anon, authenticated, public;
REVOKE EXECUTE ON FUNCTION public.assign_project_content_batch(uuid,uuid,uuid,jsonb,text) FROM anon, authenticated, public;
GRANT EXECUTE ON FUNCTION public.assign_registration_project_scope(text,uuid,timestamptz,uuid,uuid,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.assign_project_content_batch(uuid,uuid,uuid,jsonb,text) TO service_role;
