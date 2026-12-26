-- 202612260001_project_resource_bindings.sql
-- Provider-agnostic Project Resource Bindings (plan: specs/plans/project-resource-bindings.md).
--
-- Security posture: all four tables have RLS enabled without policies. Browser
-- and direct PostgREST access is denied; only service-role server routes and the
-- restricted RPCs below may read/write them. No plugin-specific table or provider
-- key is referenced here.
--
-- Idempotent. Register in scripts/lib/migration-order.mjs above the repair tail.

-- ─── 1. Project bindings ────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.project_bindings (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  project_key         text NOT NULL CHECK (char_length(project_key) BETWEEN 1 AND 128),
  handle              text NOT NULL CHECK (handle ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  kind                text NOT NULL CHECK (kind IN ('sql','kv','blob','secret','http_service','domain')),
  provider_key        text NOT NULL,
  provider_resource_id text NULL CHECK (provider_resource_id IS NULL OR char_length(provider_resource_id) BETWEEN 1 AND 256),
  resource_sharing    text NOT NULL DEFAULT 'shared' CHECK (resource_sharing IN ('shared','exclusive')),
  provider_evidence_generation bigint NOT NULL DEFAULT 0,
  config_json         jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(config_json) = 'object'),
  secret_ref          text NULL,
  status              text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','ready','degraded','auth_error','detached','error')),
  status_message      text NULL,
  last_checked_at     timestamptz NULL,
  last_verified_at    timestamptz NULL,
  created_by          uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CHECK (resource_sharing <> 'exclusive' OR provider_resource_id IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS ix_project_bindings_tenant
  ON public.project_bindings (tenant_id, project_key);
CREATE INDEX IF NOT EXISTS ix_project_bindings_provider
  ON public.project_bindings (provider_key, status);
CREATE INDEX IF NOT EXISTS ix_project_bindings_resource
  ON public.project_bindings (provider_key, tenant_id, provider_resource_id);

-- Live handles are unique; detached rows remain immutable history.
CREATE UNIQUE INDEX IF NOT EXISTS ux_project_bindings_active_handle
  ON public.project_bindings (tenant_id, project_key, handle)
  WHERE status <> 'detached';

-- One live project binding per exclusive external resource per tenant.
CREATE UNIQUE INDEX IF NOT EXISTS ux_project_bindings_exclusive_resource
  ON public.project_bindings (provider_key, tenant_id, provider_resource_id)
  WHERE provider_resource_id IS NOT NULL
    AND resource_sharing = 'exclusive'
    AND status <> 'detached';

-- ─── 2. Project deploy targets ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.project_deploy_targets (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  project_key       text NOT NULL CHECK (char_length(project_key) BETWEEN 1 AND 128),
  deploy_target_key text NOT NULL,
  target_config     jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(target_config) = 'object'),
  is_default        boolean NOT NULL DEFAULT false,
  status            text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','ready','error','disabled')),
  last_deployed_at  timestamptz NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, project_key, deploy_target_key)
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_project_deploy_targets_default
  ON public.project_deploy_targets (tenant_id, project_key)
  WHERE is_default = true;
CREATE INDEX IF NOT EXISTS ix_project_deploy_targets_tenant
  ON public.project_deploy_targets (tenant_id, project_key, status);

-- ─── 3. Cached provider health ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.binding_provider_health (
  provider_key text PRIMARY KEY,
  status       text NOT NULL CHECK (status IN ('unknown','active','unconfigured','auth_error','degraded')),
  summary      text NOT NULL DEFAULT '',
  details      jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  checked_at   timestamptz NOT NULL,
  checked_by   uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL
);

-- ─── 4. Append-only audit ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.project_binding_audit_log (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  binding_id    uuid NULL REFERENCES public.project_bindings(id) ON DELETE SET NULL,
  project_key   text NOT NULL,
  handle        text NOT NULL,
  provider_key  text NOT NULL,
  action        text NOT NULL,
  actor_kind    text NOT NULL CHECK (actor_kind IN ('user','system')),
  actor_user_id uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  from_status   text NULL,
  to_status     text NULL,
  reason        text NOT NULL,
  evidence_generation bigint NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_project_binding_audit_binding
  ON public.project_binding_audit_log (binding_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_project_binding_audit_tenant
  ON public.project_binding_audit_log (tenant_id, created_at DESC);

-- ─── 5. Updated-at triggers ─────────────────────────────────────────────────
DROP TRIGGER IF EXISTS set_project_bindings_updated_at ON public.project_bindings;
CREATE TRIGGER set_project_bindings_updated_at
  BEFORE UPDATE ON public.project_bindings
  FOR EACH ROW EXECUTE FUNCTION public.set_current_timestamp_updated_at();

DROP TRIGGER IF EXISTS set_project_deploy_targets_updated_at ON public.project_deploy_targets;
CREATE TRIGGER set_project_deploy_targets_updated_at
  BEFORE UPDATE ON public.project_deploy_targets
  FOR EACH ROW EXECUTE FUNCTION public.set_current_timestamp_updated_at();

-- ─── 6. Atomic create + audit ───────────────────────────────────────────────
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
SET search_path = public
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

REVOKE EXECUTE ON FUNCTION public.create_project_binding(uuid,text,text,text,text,text,text,jsonb,text,text,text,bigint,timestamptz,timestamptz,uuid,text,text) FROM anon, authenticated, public;
GRANT EXECUTE ON FUNCTION public.create_project_binding(uuid,text,text,text,text,text,text,jsonb,text,text,text,bigint,timestamptz,timestamptz,uuid,text,text) TO service_role;

-- ─── 7. Generation-fenced status transitions + audit ────────────────────────
CREATE OR REPLACE FUNCTION public.sync_project_binding_provider_status(
  p_provider_key text,
  p_tenant_id uuid,
  p_resource_id text,
  p_mode text,
  p_status text,
  p_reason text,
  p_generation bigint,
  p_checked_at timestamptz,
  p_verified_at timestamptz DEFAULT NULL,
  p_actor_kind text DEFAULT 'system',
  p_actor_user_id uuid DEFAULT NULL
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.project_bindings%ROWTYPE;
  v_generation bigint;
  v_result text := 'updated';
BEGIN
  IF p_mode NOT IN ('provider_sync','explicit_verify') THEN
    RAISE EXCEPTION 'invalid binding status mode: %', p_mode USING ERRCODE = 'check_violation';
  END IF;
  IF p_actor_kind NOT IN ('user','system') OR (p_actor_kind = 'user' AND p_actor_user_id IS NULL) THEN
    RAISE EXCEPTION 'invalid audit actor' USING ERRCODE = 'check_violation';
  END IF;
  IF p_status NOT IN ('pending','ready','degraded','auth_error','detached','error') THEN
    RAISE EXCEPTION 'invalid binding status: %', p_status USING ERRCODE = 'check_violation';
  END IF;
  IF p_mode = 'explicit_verify' AND p_status = 'detached' THEN
    RAISE EXCEPTION 'explicit_verify cannot detach; use the dedicated detach path' USING ERRCODE = 'check_violation';
  END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'a non-empty safe reason is required' USING ERRCODE = 'check_violation';
  END IF;
  IF p_generation < 0 THEN
    RAISE EXCEPTION 'generation must be non-negative' USING ERRCODE = 'check_violation';
  END IF;

  -- Detached rows are deliberately not selected: they are terminal history.
  SELECT * INTO v_row
  FROM public.project_bindings
  WHERE provider_key = p_provider_key
    AND tenant_id = p_tenant_id
    AND provider_resource_id = p_resource_id
    AND status <> 'detached'
  ORDER BY created_at DESC
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'unchanged';
  END IF;

  IF p_generation < v_row.provider_evidence_generation THEN
    RETURN 'stale';
  END IF;

  IF p_mode = 'provider_sync' AND p_status <> 'detached' THEN
    IF p_generation = v_row.provider_evidence_generation AND p_status = v_row.status THEN
      RETURN 'unchanged';
    END IF;

    IF p_generation = v_row.provider_evidence_generation THEN
      -- Only forward transitions within one background operation are valid.
      IF NOT (
        (v_row.status = 'pending' AND p_status IN ('degraded','auth_error','ready'))
        OR (v_row.status = 'degraded' AND p_status IN ('auth_error','ready'))
        OR (v_row.status = 'auth_error' AND p_status IN ('degraded','ready'))
      ) THEN
        RETURN 'conflict';
      END IF;
    END IF;
    v_generation := p_generation;
  ELSIF p_mode = 'provider_sync' AND p_status = 'detached' THEN
    -- Teardown/operator detach always wins and fences in-flight completions.
    v_generation := GREATEST(v_row.provider_evidence_generation, p_generation) + 1;
  ELSE
    -- Explicit verification always records accepted observations, including
    -- unchanged healthy results and live drift in either direction.
    v_generation := p_generation;
    v_result := 'updated';
  END IF;

  UPDATE public.project_bindings
  SET status = p_status,
      status_message = left(btrim(p_reason), 500),
      provider_evidence_generation = v_generation,
      last_checked_at = p_checked_at,
      last_verified_at = CASE
        WHEN p_status = 'ready' AND p_verified_at IS NOT NULL THEN p_verified_at
        ELSE last_verified_at
      END,
      updated_at = now()
  WHERE id = v_row.id;

  INSERT INTO public.project_binding_audit_log (
    tenant_id, binding_id, project_key, handle, provider_key, action,
    actor_kind, actor_user_id, from_status, to_status, reason, evidence_generation
  ) VALUES (
    v_row.tenant_id, v_row.id, v_row.project_key, v_row.handle, v_row.provider_key,
    CASE WHEN p_mode = 'explicit_verify' THEN 'verify' ELSE 'provider_sync' END,
    p_actor_kind, p_actor_user_id, v_row.status, p_status, left(btrim(p_reason), 500), v_generation
  );

  RETURN v_result;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.sync_project_binding_provider_status(text,uuid,text,text,text,text,bigint,timestamptz,timestamptz,text,uuid) FROM anon, authenticated, public;
GRANT EXECUTE ON FUNCTION public.sync_project_binding_provider_status(text,uuid,text,text,text,text,bigint,timestamptz,timestamptz,text,uuid) TO service_role;

-- ─── 8. Provider-wide uninstall detach ──────────────────────────────────────
CREATE OR REPLACE FUNCTION public.detach_project_bindings_by_provider(
  p_provider_key text,
  p_reason text
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row RECORD;
  v_count integer := 0;
  v_result text;
BEGIN
  IF p_provider_key IS NULL OR btrim(p_provider_key) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'provider key and reason are required' USING ERRCODE = 'check_violation';
  END IF;

  FOR v_row IN
    SELECT id, tenant_id, provider_resource_id, provider_evidence_generation
    FROM public.project_bindings
    WHERE provider_key = p_provider_key AND status <> 'detached'
    ORDER BY created_at
    FOR UPDATE
  LOOP
    v_result := public.sync_project_binding_provider_status(
      p_provider_key,
      v_row.tenant_id,
      v_row.provider_resource_id,
      'provider_sync',
      'detached',
      p_reason,
      v_row.provider_evidence_generation + 1,
      now(),
      NULL
    );
    IF v_result = 'updated' THEN
      v_count := v_count + 1;
    END IF;
  END LOOP;
  RETURN v_count;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.detach_project_bindings_by_provider(text,text) FROM anon, authenticated, public;
GRANT EXECUTE ON FUNCTION public.detach_project_bindings_by_provider(text,text) TO service_role;

-- ─── 9. Deploy-target reconciliation (default handling is atomic) ───────────
CREATE OR REPLACE FUNCTION public.reconcile_project_deploy_target(
  p_tenant_id uuid,
  p_project_key text,
  p_deploy_target_key text,
  p_target_config jsonb,
  p_is_default boolean,
  p_status text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF p_status NOT IN ('pending','ready','error','disabled') THEN
    RAISE EXCEPTION 'invalid deploy target status: %', p_status USING ERRCODE = 'check_violation';
  END IF;

  IF p_is_default THEN
    UPDATE public.project_deploy_targets
    SET is_default = false, updated_at = now()
    WHERE tenant_id = p_tenant_id AND project_key = p_project_key AND is_default;
  END IF;

  INSERT INTO public.project_deploy_targets (
    tenant_id, project_key, deploy_target_key, target_config, is_default, status
  ) VALUES (
    p_tenant_id, p_project_key, p_deploy_target_key,
    COALESCE(p_target_config, '{}'::jsonb), p_is_default, p_status
  )
  ON CONFLICT (tenant_id, project_key, deploy_target_key) DO UPDATE
  SET target_config = EXCLUDED.target_config,
      is_default = EXCLUDED.is_default,
      status = EXCLUDED.status,
      updated_at = now()
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.reconcile_project_deploy_target(uuid,text,text,jsonb,boolean,text) FROM anon, authenticated, public;
GRANT EXECUTE ON FUNCTION public.reconcile_project_deploy_target(uuid,text,text,jsonb,boolean,text) TO service_role;

-- ─── 10. Provider inventory counter (service-role only) ─────────────────────
CREATE OR REPLACE FUNCTION public.count_project_binding_resources(
  p_provider_key text
) RETURNS integer
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT count(DISTINCT provider_resource_id)::integer
  FROM public.project_bindings
  WHERE provider_key = p_provider_key
    AND status <> 'detached'
    AND provider_resource_id IS NOT NULL;
$$;

REVOKE EXECUTE ON FUNCTION public.count_project_binding_resources(text) FROM anon, authenticated, public;
GRANT EXECUTE ON FUNCTION public.count_project_binding_resources(text) TO service_role;

-- ─── 11. RLS: no direct browser/PostgREST policies ──────────────────────────
ALTER TABLE public.project_bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.project_deploy_targets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.binding_provider_health ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.project_binding_audit_log ENABLE ROW LEVEL SECURITY;
