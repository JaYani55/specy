-- 202612270003_project_lifecycle.sql
-- Guarded archive/restore and explicit hard-delete saga evidence.
-- External side effects are coordinated by the Worker with the idempotent ledger;
-- this migration never calls a vendor and never silently shares project content.

CREATE OR REPLACE FUNCTION public.archive_core_project(
  p_project_id uuid,
  p_actor_user_id uuid
) RETURNS public.projects
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_project public.projects%ROWTYPE;
  v_targets integer;
BEGIN
  SELECT * INTO v_project FROM public.projects WHERE id = p_project_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'project not found' USING ERRCODE = 'no_data_found'; END IF;
  IF NOT public.is_project_tenant_admin(v_project.tenant_id, p_actor_user_id) THEN
    RAISE EXCEPTION 'workspace admin is required' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_project.status = 'archived' THEN RETURN v_project; END IF;

  UPDATE public.project_deploy_targets SET status = 'disabled', updated_at = now()
  WHERE project_id = v_project.id AND tenant_id = v_project.tenant_id AND status <> 'disabled';
  GET DIAGNOSTICS v_targets = ROW_COUNT;
  UPDATE public.projects SET status = 'archived', updated_at = now()
  WHERE id = v_project.id RETURNING * INTO v_project;

  PERFORM public.append_core_project_audit(
    v_project.id, v_project.tenant_id, COALESCE(v_project.legacy_key, v_project.id::text),
    'archive', 'user', p_actor_user_id, 'active', 'archived', 'Projekt archiviert.',
    jsonb_build_object('disabledTargets', v_targets)
  );
  RETURN v_project;
END;
$$;

CREATE OR REPLACE FUNCTION public.restore_core_project(
  p_project_id uuid,
  p_actor_user_id uuid
) RETURNS public.projects
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_project public.projects%ROWTYPE;
  v_bindings integer;
BEGIN
  SELECT * INTO v_project FROM public.projects WHERE id = p_project_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'project not found' USING ERRCODE = 'no_data_found'; END IF;
  IF NOT public.is_project_tenant_admin(v_project.tenant_id, p_actor_user_id) THEN
    RAISE EXCEPTION 'workspace admin is required' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_project.status = 'active' THEN RETURN v_project; END IF;

  -- Targets remain disabled. Live bindings need fresh evidence; increasing the
  -- generation fences completions from operations that began before restore.
  UPDATE public.project_bindings
  SET status = 'pending',
      status_message = 'Erneute Prüfung nach Wiederherstellung erforderlich.',
      provider_evidence_generation = provider_evidence_generation + 1,
      last_verified_at = NULL,
      updated_at = now()
  WHERE project_id = v_project.id AND tenant_id = v_project.tenant_id AND status <> 'detached';
  GET DIAGNOSTICS v_bindings = ROW_COUNT;
  UPDATE public.projects SET status = 'active', updated_at = now()
  WHERE id = v_project.id RETURNING * INTO v_project;

  PERFORM public.append_core_project_audit(
    v_project.id, v_project.tenant_id, COALESCE(v_project.legacy_key, v_project.id::text),
    'restore', 'user', p_actor_user_id, 'archived', 'active',
    'Projekt wiederhergestellt; Ressourcen benötigen eine erneute Freigabe.',
    jsonb_build_object('pendingBindings', v_bindings)
  );
  RETURN v_project;
END;
$$;

CREATE OR REPLACE FUNCTION public.begin_project_lifecycle_operation(
  p_project_id uuid,
  p_tenant_id uuid,
  p_operation text,
  p_provider_key text,
  p_provider_resource_id text,
  p_reason text,
  p_actor_user_id uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_result jsonb;
  v_created integer;
BEGIN
  IF p_operation NOT IN ('detach','external_delete')
     OR NOT public.is_project_tenant_admin(p_tenant_id, p_actor_user_id)
     OR NOT EXISTS (SELECT 1 FROM public.projects WHERE id = p_project_id AND tenant_id = p_tenant_id) THEN
    RAISE EXCEPTION 'invalid lifecycle operation or actor' USING ERRCODE = 'insufficient_privilege';
  END IF;

  INSERT INTO public.project_lifecycle_operations (
    project_id, tenant_id, operation, provider_key, provider_resource_id, reason
  ) VALUES (
    p_project_id, p_tenant_id, p_operation, p_provider_key,
    left(p_provider_resource_id, 256), left(btrim(p_reason), 500)
  ) ON CONFLICT (project_id, operation, provider_key, provider_resource_id) DO NOTHING;
  GET DIAGNOSTICS v_created = ROW_COUNT;

  SELECT jsonb_build_object(
    'status', status,
    'evidenceRef', evidence_ref,
    'operationId', id,
    'created', v_created = 1
  ) INTO v_result
  FROM public.project_lifecycle_operations
  WHERE project_id = p_project_id AND operation = p_operation
    AND provider_key = p_provider_key AND provider_resource_id = p_provider_resource_id;
  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.confirm_project_lifecycle_operation(
  p_operation_id uuid,
  p_actor_user_id uuid,
  p_evidence_ref text,
  p_reason text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_row public.project_lifecycle_operations%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM public.project_lifecycle_operations WHERE id = p_operation_id FOR UPDATE;
  IF NOT FOUND OR NOT public.is_project_tenant_admin(v_row.tenant_id, p_actor_user_id) THEN
    RAISE EXCEPTION 'lifecycle operation not found or actor denied' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_row.status = 'requested' THEN
    UPDATE public.project_lifecycle_operations
    SET status = 'confirmed', evidence_ref = left(btrim(p_evidence_ref), 256), confirmed_at = now()
    WHERE id = v_row.id;
    PERFORM public.append_core_project_audit(
      v_row.project_id, v_row.tenant_id, v_row.project_id::text,
      'external_cleanup_confirmed', 'user', p_actor_user_id, NULL, NULL,
      left(btrim(p_reason), 500),
      jsonb_build_object('operation', v_row.operation, 'providerKey', v_row.provider_key, 'evidenceRef', left(btrim(p_evidence_ref), 256))
    );
  END IF;
  RETURN jsonb_build_object('status', 'confirmed', 'operationId', v_row.id);
END;
$$;

CREATE OR REPLACE FUNCTION public.fail_project_lifecycle_operation(
  p_operation_id uuid,
  p_actor_user_id uuid,
  p_reason text
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_row public.project_lifecycle_operations%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM public.project_lifecycle_operations WHERE id = p_operation_id FOR UPDATE;
  IF NOT FOUND OR NOT public.is_project_tenant_admin(v_row.tenant_id, p_actor_user_id) THEN
    RAISE EXCEPTION 'lifecycle operation not found or actor denied' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_row.status = 'requested' THEN
    UPDATE public.project_lifecycle_operations SET status = 'failed' WHERE id = v_row.id;
    PERFORM public.append_core_project_audit(
      v_row.project_id, v_row.tenant_id, v_row.project_id::text,
      'external_cleanup_failed', 'user', p_actor_user_id, NULL, NULL,
      left(btrim(p_reason), 500),
      jsonb_build_object('operation', v_row.operation, 'providerKey', v_row.provider_key)
    );
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.preflight_core_project_delete(
  p_project_id uuid,
  p_actor_user_id uuid,
  p_content_disposition text,
  p_target_project_id uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_project public.projects%ROWTYPE;
  v_counts jsonb;
BEGIN
  SELECT * INTO v_project FROM public.projects WHERE id = p_project_id FOR SHARE;
  IF NOT FOUND OR NOT public.is_project_tenant_admin(v_project.tenant_id, p_actor_user_id) THEN
    RAISE EXCEPTION 'project not found or actor denied' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_project.status <> 'archived' THEN
    RAISE EXCEPTION 'archive the project before hard deletion' USING ERRCODE = 'check_violation';
  END IF;
  IF p_content_disposition NOT IN ('reassign','share','delete') THEN
    RAISE EXCEPTION 'explicit content disposition is required' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.project_lifecycle_operations
    WHERE project_id = p_project_id AND status = 'failed'
  ) THEN
    RAISE EXCEPTION 'a failed lifecycle operation requires manual reconciliation' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.project_lifecycle_operations
    WHERE project_id = p_project_id AND status = 'requested' AND operation = 'external_delete'
  ) THEN
    RAISE EXCEPTION 'external deletion is not confirmed' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.project_lifecycle_operations o
    WHERE o.project_id = p_project_id AND o.status = 'requested' AND o.operation = 'detach'
      AND NOT EXISTS (
        SELECT 1 FROM public.project_bindings b
        WHERE b.project_id = o.project_id AND b.provider_key = o.provider_key
          AND b.provider_resource_id = o.provider_resource_id AND b.status = 'detached'
      )
  ) THEN
    RAISE EXCEPTION 'a detach operation is not confirmed' USING ERRCODE = 'check_violation';
  END IF;
  IF p_content_disposition = 'reassign' AND (
    p_target_project_id IS NULL OR p_target_project_id = p_project_id OR NOT EXISTS (
      SELECT 1 FROM public.projects WHERE id = p_target_project_id
        AND tenant_id = v_project.tenant_id AND status = 'active'
    )
  ) THEN
    RAISE EXCEPTION 'an active target project in the same workspace is required' USING ERRCODE = 'check_violation';
  END IF;
  IF p_content_disposition = 'delete' AND EXISTS (
    SELECT 1 FROM public.objects WHERE project_id = p_project_id AND source_product_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'system-projected objects must be removed through their source pipeline' USING ERRCODE = 'check_violation';
  END IF;

  -- Validate the effective post-disposition page/schema references before any
  -- external side effect or content mutation is attempted.
  IF p_content_disposition = 'delete' THEN
    IF EXISTS (
      SELECT 1 FROM public.pages page
      JOIN public.page_schemas schema ON schema.id = page.schema_id
      WHERE page.tenant_id = v_project.tenant_id
        AND page.project_id IS DISTINCT FROM p_project_id
        AND schema.project_id IS DISTINCT FROM p_project_id
        AND NOT public.core_project_schema_reference_allowed(
          page.tenant_id, page.project_id, schema.tenant_id, schema.project_id
        )
    ) THEN RAISE EXCEPTION 'remaining page/schema references are incompatible' USING ERRCODE = 'foreign_key_violation'; END IF;
  ELSE
    IF EXISTS (
      SELECT 1 FROM public.pages page
      JOIN public.page_schemas schema ON schema.id = page.schema_id
      WHERE page.tenant_id = v_project.tenant_id
        AND NOT public.core_project_schema_reference_allowed(
          page.tenant_id,
          CASE
            WHEN page.project_id = p_project_id AND p_content_disposition = 'share' THEN NULL
            WHEN page.project_id = p_project_id THEN p_target_project_id
            ELSE page.project_id
          END,
          schema.tenant_id,
          CASE
            WHEN schema.project_id = p_project_id AND p_content_disposition = 'share' THEN NULL
            WHEN schema.project_id = p_project_id THEN p_target_project_id
            ELSE schema.project_id
          END
        )
    ) THEN RAISE EXCEPTION 'post-disposition page/schema references are incompatible' USING ERRCODE = 'foreign_key_violation'; END IF;
  END IF;

  SELECT jsonb_build_object(
    'bindings', (SELECT count(*) FROM public.project_bindings WHERE project_id = p_project_id AND status <> 'detached'),
    'deployTargets', (SELECT count(*) FROM public.project_deploy_targets WHERE project_id = p_project_id),
    'pages', (SELECT count(*) FROM public.pages WHERE project_id = p_project_id),
    'forms', (SELECT count(*) FROM public.forms WHERE project_id = p_project_id),
    'pageSchemas', (SELECT count(*) FROM public.page_schemas WHERE project_id = p_project_id),
    'objects', (SELECT count(*) FROM public.objects WHERE project_id = p_project_id)
  ) INTO v_counts;
  RETURN v_counts;
END;
$$;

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
  IF p_content_disposition IN ('reassign','share') THEN
    UPDATE public.pages SET project_id = CASE WHEN p_content_disposition = 'share' THEN NULL ELSE p_target_project_id END
    WHERE project_id = p_project_id;
    UPDATE public.page_schemas SET project_id = CASE WHEN p_content_disposition = 'share' THEN NULL ELSE p_target_project_id END
    WHERE project_id = p_project_id;
    UPDATE public.forms SET project_id = CASE WHEN p_content_disposition = 'share' THEN NULL ELSE p_target_project_id END
    WHERE project_id = p_project_id;
    UPDATE public.objects SET project_id = CASE WHEN p_content_disposition = 'share' THEN NULL ELSE p_target_project_id END
    WHERE project_id = p_project_id;
  ELSE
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

REVOKE EXECUTE ON FUNCTION public.archive_core_project(uuid,uuid) FROM anon, authenticated, public;
REVOKE EXECUTE ON FUNCTION public.restore_core_project(uuid,uuid) FROM anon, authenticated, public;
REVOKE EXECUTE ON FUNCTION public.begin_project_lifecycle_operation(uuid,uuid,text,text,text,text,uuid) FROM anon, authenticated, public;
REVOKE EXECUTE ON FUNCTION public.confirm_project_lifecycle_operation(uuid,uuid,text,text) FROM anon, authenticated, public;
REVOKE EXECUTE ON FUNCTION public.fail_project_lifecycle_operation(uuid,uuid,text) FROM anon, authenticated, public;
REVOKE EXECUTE ON FUNCTION public.preflight_core_project_delete(uuid,uuid,text,uuid) FROM anon, authenticated, public;
REVOKE EXECUTE ON FUNCTION public.finalize_core_project_delete(uuid,uuid,text,uuid,text) FROM anon, authenticated, public;
GRANT EXECUTE ON FUNCTION public.archive_core_project(uuid,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.restore_core_project(uuid,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.begin_project_lifecycle_operation(uuid,uuid,text,text,text,text,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.confirm_project_lifecycle_operation(uuid,uuid,text,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.fail_project_lifecycle_operation(uuid,uuid,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.preflight_core_project_delete(uuid,uuid,text,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.finalize_core_project_delete(uuid,uuid,text,uuid,text) TO service_role;
