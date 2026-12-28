-- 202612280001_project_resource_deletion_guards.sql
-- Global live-binding deletion guards and standalone resource operations.
-- Idempotent. Registered after the Core project edge-sync scope migration.

CREATE INDEX IF NOT EXISTS ix_project_lifecycle_resource_status
  ON public.project_lifecycle_operations (provider_key, provider_resource_id, status);

ALTER TABLE public.project_lifecycle_operations
  ADD COLUMN IF NOT EXISTS generation bigint NOT NULL DEFAULT 0;
ALTER TABLE public.project_lifecycle_operations
  ALTER COLUMN project_id DROP NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS ux_project_lifecycle_standalone_resource
  ON public.project_lifecycle_operations (operation, provider_key, provider_resource_id)
  WHERE project_id IS NULL;

CREATE OR REPLACE FUNCTION public.lock_project_resource(
  p_provider_key text,
  p_provider_resource_id text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_provider_resource_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(p_provider_key || ':' || p_provider_resource_id, 0));
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.count_live_project_bindings_for_resource(
  p_provider_key text,
  p_provider_resource_id text
) RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT count(*)::integer
  FROM public.project_bindings
  WHERE provider_key = p_provider_key
    AND provider_resource_id = p_provider_resource_id
    AND status <> 'detached';
$$;

CREATE OR REPLACE FUNCTION public.assert_project_resource_unbound(
  p_provider_key text,
  p_provider_resource_id text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF public.count_live_project_bindings_for_resource(p_provider_key, p_provider_resource_id) > 0 THEN
    RAISE EXCEPTION 'live bindings remain for this resource'
      USING ERRCODE = 'foreign_key_violation';
  END IF;
END;
$$;

-- Binding creation shares the resource lock with deletion and refuses resources
-- whose deletion was requested or confirmed, including standalone operations.
CREATE OR REPLACE FUNCTION public.create_project_binding(
  p_tenant_id uuid,
  p_project_key text,
  p_handle text,
  p_kind text,
  p_provider_key text,
  p_provider_resource_id text,
  p_resource_sharing text,
  p_config_json jsonb,
  p_secret_ref text,
  p_status text,
  p_status_message text,
  p_generation bigint,
  p_checked_at timestamptz,
  p_verified_at timestamptz,
  p_created_by uuid,
  p_action text,
  p_reason text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF p_status NOT IN ('pending','ready','degraded','auth_error','error') THEN
    RAISE EXCEPTION 'invalid initial binding status: %', p_status USING ERRCODE = 'check_violation';
  END IF;
  IF p_action IS NULL OR btrim(p_action) = '' OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'action and reason are required' USING ERRCODE = 'check_violation';
  END IF;

  PERFORM public.lock_project_resource(p_provider_key, p_provider_resource_id);
  IF p_provider_resource_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.project_lifecycle_operations
    WHERE provider_key = p_provider_key
      AND provider_resource_id = p_provider_resource_id
      AND operation = 'external_delete'
      AND status IN ('requested','confirmed')
  ) THEN
    RAISE EXCEPTION 'resource is pending or confirmed for external deletion'
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  INSERT INTO public.project_bindings (
    tenant_id, project_key, handle, kind, provider_key, provider_resource_id,
    resource_sharing, provider_evidence_generation, config_json, secret_ref,
    status, status_message, last_checked_at, last_verified_at, created_by
  ) VALUES (
    p_tenant_id, p_project_key, p_handle, p_kind, p_provider_key, p_provider_resource_id,
    p_resource_sharing, GREATEST(p_generation, 0), COALESCE(p_config_json, '{}'::jsonb), p_secret_ref,
    p_status, left(btrim(p_status_message), 500), p_checked_at, p_verified_at, p_created_by
  ) RETURNING id INTO v_id;

  INSERT INTO public.project_binding_audit_log (
    tenant_id, binding_id, project_key, handle, provider_key, action,
    actor_kind, actor_user_id, from_status, to_status, reason, evidence_generation
  ) VALUES (
    p_tenant_id, v_id, p_project_key, p_handle, p_provider_key, left(btrim(p_action), 80),
    'user', p_created_by, NULL, p_status, left(btrim(p_reason), 500), GREATEST(p_generation, 0)
  );

  RETURN v_id;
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
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_result jsonb;
  v_created integer;
BEGIN
  IF p_operation NOT IN ('detach','external_delete')
     OR NOT public.is_project_tenant_admin(p_tenant_id, p_actor_user_id) THEN
    RAISE EXCEPTION 'invalid lifecycle operation or actor' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_project_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.projects WHERE id = p_project_id AND tenant_id = p_tenant_id
  ) THEN
    RAISE EXCEPTION 'project not found or workspace mismatch' USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF p_project_id IS NULL AND p_operation <> 'external_delete' THEN
    RAISE EXCEPTION 'standalone operations support external_delete only' USING ERRCODE = 'check_violation';
  END IF;

  PERFORM public.lock_project_resource(p_provider_key, p_provider_resource_id);
  IF p_operation = 'external_delete' THEN
    PERFORM public.assert_project_resource_unbound(p_provider_key, p_provider_resource_id);
  END IF;

  IF p_project_id IS NULL THEN
    INSERT INTO public.project_lifecycle_operations (
      project_id, tenant_id, operation, provider_key, provider_resource_id, reason, generation
    ) VALUES (
      NULL, p_tenant_id, p_operation, p_provider_key,
      left(p_provider_resource_id, 256), left(btrim(p_reason), 500), 1
    ) ON CONFLICT (operation, provider_key, provider_resource_id)
      WHERE project_id IS NULL DO NOTHING;
  ELSE
    INSERT INTO public.project_lifecycle_operations (
      project_id, tenant_id, operation, provider_key, provider_resource_id, reason, generation
    ) VALUES (
      p_project_id, p_tenant_id, p_operation, p_provider_key,
      left(p_provider_resource_id, 256), left(btrim(p_reason), 500), 1
    ) ON CONFLICT (project_id, operation, provider_key, provider_resource_id) DO NOTHING;
  END IF;
  GET DIAGNOSTICS v_created = ROW_COUNT;

  SELECT jsonb_build_object(
    'status', status,
    'evidenceRef', evidence_ref,
    'operationId', id,
    'generation', generation,
    'created', v_created = 1
  ) INTO v_result
  FROM public.project_lifecycle_operations
  WHERE operation = p_operation
    AND provider_key = p_provider_key
    AND provider_resource_id = left(p_provider_resource_id, 256)
    AND project_id IS NOT DISTINCT FROM p_project_id;
  RETURN v_result;
END;
$$;

DROP FUNCTION IF EXISTS public.confirm_project_lifecycle_operation(uuid,uuid,text,text);
CREATE OR REPLACE FUNCTION public.confirm_project_lifecycle_operation(
  p_operation_id uuid,
  p_actor_user_id uuid,
  p_evidence_ref text,
  p_reason text,
  p_generation bigint DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_row public.project_lifecycle_operations%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM public.project_lifecycle_operations WHERE id = p_operation_id FOR UPDATE;
  IF NOT FOUND OR NOT public.is_project_tenant_admin(v_row.tenant_id, p_actor_user_id) THEN
    RAISE EXCEPTION 'lifecycle operation not found or actor denied' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_generation IS NOT NULL AND v_row.generation <> p_generation THEN
    RAISE EXCEPTION 'stale lifecycle operation generation' USING ERRCODE = 'lock_not_available';
  END IF;

  PERFORM public.lock_project_resource(v_row.provider_key, v_row.provider_resource_id);
  IF v_row.operation = 'external_delete' THEN
    PERFORM public.assert_project_resource_unbound(v_row.provider_key, v_row.provider_resource_id);
  END IF;

  IF v_row.status = 'requested' THEN
    UPDATE public.project_lifecycle_operations
    SET status = 'confirmed', evidence_ref = left(btrim(p_evidence_ref), 256), confirmed_at = now()
    WHERE id = v_row.id;
    PERFORM public.append_core_project_audit(
      v_row.project_id, v_row.tenant_id,
      COALESCE(v_row.project_id::text, v_row.provider_resource_id),
      'external_cleanup_confirmed', 'user', p_actor_user_id, NULL, NULL,
      left(btrim(p_reason), 500),
      jsonb_build_object('operation', v_row.operation, 'providerKey', v_row.provider_key, 'evidenceRef', left(btrim(p_evidence_ref), 256))
    );
  END IF;
  RETURN jsonb_build_object('status', 'confirmed', 'operationId', v_row.id, 'generation', v_row.generation);
END;
$$;

CREATE OR REPLACE FUNCTION public.fail_project_lifecycle_operation(
  p_operation_id uuid,
  p_actor_user_id uuid,
  p_reason text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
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
      v_row.project_id, v_row.tenant_id,
      COALESCE(v_row.project_id::text, v_row.provider_resource_id),
      'external_cleanup_failed', 'user', p_actor_user_id, NULL, NULL,
      left(btrim(p_reason), 500),
      jsonb_build_object('operation', v_row.operation, 'providerKey', v_row.provider_key)
    );
  END IF;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.lock_project_resource(text,text) FROM anon, authenticated, public;
REVOKE EXECUTE ON FUNCTION public.count_live_project_bindings_for_resource(text,text) FROM anon, authenticated, public;
REVOKE EXECUTE ON FUNCTION public.assert_project_resource_unbound(text,text) FROM anon, authenticated, public;
GRANT EXECUTE ON FUNCTION public.lock_project_resource(text,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.count_live_project_bindings_for_resource(text,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.assert_project_resource_unbound(text,text) TO service_role;

REVOKE EXECUTE ON FUNCTION public.create_project_binding(uuid,text,text,text,text,text,text,jsonb,text,text,text,bigint,timestamptz,timestamptz,uuid,text,text) FROM anon, authenticated, public;
GRANT EXECUTE ON FUNCTION public.create_project_binding(uuid,text,text,text,text,text,text,jsonb,text,text,text,bigint,timestamptz,timestamptz,uuid,text,text) TO service_role;
REVOKE EXECUTE ON FUNCTION public.begin_project_lifecycle_operation(uuid,uuid,text,text,text,text,uuid) FROM anon, authenticated, public;
GRANT EXECUTE ON FUNCTION public.begin_project_lifecycle_operation(uuid,uuid,text,text,text,text,uuid) TO service_role;
REVOKE EXECUTE ON FUNCTION public.confirm_project_lifecycle_operation(uuid,uuid,text,text,bigint) FROM anon, authenticated, public;
GRANT EXECUTE ON FUNCTION public.confirm_project_lifecycle_operation(uuid,uuid,text,text,bigint) TO service_role;
REVOKE EXECUTE ON FUNCTION public.fail_project_lifecycle_operation(uuid,uuid,text) FROM anon, authenticated, public;
GRANT EXECUTE ON FUNCTION public.fail_project_lifecycle_operation(uuid,uuid,text) TO service_role;
