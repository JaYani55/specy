-- 202612270001_core_projects_foundation.sql
-- Core Projects Phase 1/5 substrate: stable application identity, workspace RBAC,
-- safe audit evidence and guarded metadata writes. Provider-agnostic; no plugin SQL.
-- Idempotent. Registered above the catalogue repair tail.

CREATE TABLE IF NOT EXISTS public.projects (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  slug        text NOT NULL,
  name        text NOT NULL,
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  legacy_key  text NULL CHECK (legacy_key IS NULL OR char_length(legacy_key) <= 128),
  created_by  uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT projects_slug_check CHECK (
    char_length(slug) BETWEEN 1 AND 80
    AND slug = lower(slug)
    AND slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'
  ),
  CONSTRAINT projects_name_check CHECK (
    name = btrim(name) AND char_length(name) BETWEEN 1 AND 120
  ),
  CONSTRAINT projects_id_tenant_unique UNIQUE (id, tenant_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_projects_tenant_slug
  ON public.projects (tenant_id, lower(slug));
CREATE UNIQUE INDEX IF NOT EXISTS ux_projects_tenant_legacy_key
  ON public.projects (tenant_id, legacy_key)
  WHERE legacy_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_projects_tenant_status_name
  ON public.projects (tenant_id, status, name);

DROP TRIGGER IF EXISTS set_projects_updated_at ON public.projects;
CREATE TRIGGER set_projects_updated_at
  BEFORE UPDATE ON public.projects
  FOR EACH ROW EXECUTE FUNCTION public.set_current_timestamp_updated_at();

-- Audit history survives project deletion; project_key is a safe historical snapshot.
CREATE TABLE IF NOT EXISTS public.project_audit_log (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id    uuid NULL REFERENCES public.projects(id) ON DELETE SET NULL,
  tenant_id     uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  project_key   text NOT NULL CHECK (char_length(project_key) BETWEEN 1 AND 128),
  action        text NOT NULL CHECK (char_length(btrim(action)) BETWEEN 1 AND 80),
  actor_kind    text NOT NULL CHECK (actor_kind IN ('user','system')),
  actor_user_id uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  from_status   text NULL,
  to_status     text NULL,
  reason        text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 500),
  metadata      jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_project_audit_project
  ON public.project_audit_log (project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_project_audit_tenant
  ON public.project_audit_log (tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.project_lifecycle_operations (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id            uuid NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  tenant_id             uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  operation             text NOT NULL CHECK (operation IN ('detach','external_delete')),
  provider_key          text NOT NULL,
  provider_resource_id  text NOT NULL CHECK (char_length(provider_resource_id) BETWEEN 1 AND 256),
  status                text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested','confirmed','failed')),
  evidence_ref          text NULL CHECK (evidence_ref IS NULL OR char_length(evidence_ref) <= 256),
  reason                text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 500),
  created_at            timestamptz NOT NULL DEFAULT now(),
  confirmed_at          timestamptz NULL,
  CONSTRAINT ux_project_lifecycle_operation UNIQUE (
    project_id, operation, provider_key, provider_resource_id
  ),
  CONSTRAINT ux_project_lifecycle_tenant UNIQUE (id, tenant_id)
);

CREATE INDEX IF NOT EXISTS ix_project_lifecycle_project_status
  ON public.project_lifecycle_operations (project_id, status);

-- Root membership + exact assignable permission tag + support-grant liveness.
CREATE OR REPLACE FUNCTION public.is_project_tenant_admin(
  target_tenant_id uuid,
  target_user_id uuid DEFAULT public.current_user_id()
) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.tenant_users tu
    LEFT JOIN public.tenant_support_grants tsg ON tsg.id = tu.support_grant_id
    WHERE tu.tenant_id = target_tenant_id
      AND tu.user_id = target_user_id
      AND tu.status = 'active'
      AND tu.sub_tenant_id IS NULL
      AND tu.is_tenant_admin
      AND (tu.support_grant_id IS NULL OR (tsg.revoked_at IS NULL AND tsg.expires_at > now()))
  );
$$;

CREATE OR REPLACE FUNCTION public.has_tenant_permission(
  target_tenant_id uuid,
  target_user_id uuid,
  permission text
) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT CASE
    WHEN permission IS NULL OR permission NOT IN (
      'projects.read','projects.write','projects.resources.read',
      'projects.resources.manage','projects.deploy'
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

CREATE OR REPLACE FUNCTION public.get_core_project_capabilities(
  p_tenant_id uuid,
  p_user_id uuid
) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT jsonb_build_object(
    'projects.read', public.has_tenant_permission(p_tenant_id, p_user_id, 'projects.read'),
    'projects.write', public.has_tenant_permission(p_tenant_id, p_user_id, 'projects.write'),
    'projects.resources.read', public.has_tenant_permission(p_tenant_id, p_user_id, 'projects.resources.read'),
    'projects.resources.manage', public.has_tenant_permission(p_tenant_id, p_user_id, 'projects.resources.manage'),
    'projects.deploy', public.has_tenant_permission(p_tenant_id, p_user_id, 'projects.deploy'),
    'projects.admin', public.is_project_tenant_admin(p_tenant_id, p_user_id)
  );
$$;

CREATE OR REPLACE FUNCTION public.jsonb_has_sensitive_key(value jsonb)
RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT CASE
    WHEN jsonb_typeof(value) = 'object' THEN EXISTS (
      SELECT 1 FROM jsonb_object_keys(value) AS key
      WHERE lower(key) ~ '(config|secret|token|password|authorization|credential|privatekey|jwt|baseline)'
         OR public.jsonb_has_sensitive_key(value -> key)
    )
    WHEN jsonb_typeof(value) = 'array' THEN EXISTS (
      SELECT 1 FROM jsonb_array_elements(value) AS element
      WHERE public.jsonb_has_sensitive_key(element.value)
    )
    ELSE false
  END;
$$;

CREATE OR REPLACE FUNCTION public.append_core_project_audit(
  p_project_id uuid,
  p_tenant_id uuid,
  p_project_key text,
  p_action text,
  p_actor_kind text,
  p_actor_user_id uuid,
  p_from_status text,
  p_to_status text,
  p_reason text,
  p_metadata jsonb DEFAULT '{}'::jsonb
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF p_actor_kind NOT IN ('user','system')
     OR (p_actor_kind = 'user' AND p_actor_user_id IS NULL)
     OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'valid actor and safe reason are required' USING ERRCODE = 'check_violation';
  END IF;
  IF public.jsonb_has_sensitive_key(COALESCE(p_metadata, '{}'::jsonb)) THEN
    RAISE EXCEPTION 'sensitive audit metadata is forbidden' USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO public.project_audit_log (
    project_id, tenant_id, project_key, action, actor_kind, actor_user_id,
    from_status, to_status, reason, metadata
  ) VALUES (
    p_project_id, p_tenant_id, left(p_project_key, 128), left(btrim(p_action), 80),
    p_actor_kind, p_actor_user_id, p_from_status, p_to_status,
    left(btrim(p_reason), 500), COALESCE(p_metadata, '{}'::jsonb)
  ) RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.create_core_project(
  p_tenant_id uuid,
  p_slug text,
  p_name text,
  p_legacy_key text DEFAULT NULL,
  p_created_by uuid DEFAULT NULL
) RETURNS public.projects
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_project public.projects%ROWTYPE;
BEGIN
  IF p_created_by IS NULL OR NOT public.has_tenant_permission(p_tenant_id, p_created_by, 'projects.write') THEN
    RAISE EXCEPTION 'projects.write is required' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_legacy_key IS NOT NULL THEN
    SELECT * INTO v_project FROM public.projects
    WHERE tenant_id = p_tenant_id AND legacy_key = p_legacy_key
    FOR UPDATE;
    IF FOUND THEN RETURN v_project; END IF;
  END IF;

  INSERT INTO public.projects (tenant_id, slug, name, legacy_key, created_by)
  VALUES (p_tenant_id, lower(btrim(p_slug)), btrim(p_name), p_legacy_key, p_created_by)
  RETURNING * INTO v_project;

  PERFORM public.append_core_project_audit(
    v_project.id, v_project.tenant_id, COALESCE(v_project.legacy_key, v_project.id::text),
    'create', 'user', p_created_by, NULL, v_project.status,
    'Projekt erstellt.', jsonb_build_object('slug', v_project.slug)
  );
  RETURN v_project;
END;
$$;

CREATE OR REPLACE FUNCTION public.update_core_project(
  p_project_id uuid,
  p_expected_updated_at timestamptz,
  p_slug text,
  p_name text,
  p_actor_user_id uuid
) RETURNS public.projects
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_project public.projects%ROWTYPE;
BEGIN
  SELECT * INTO v_project FROM public.projects WHERE id = p_project_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'project not found' USING ERRCODE = 'no_data_found'; END IF;
  IF NOT public.has_tenant_permission(v_project.tenant_id, p_actor_user_id, 'projects.write') THEN
    RAISE EXCEPTION 'projects.write is required' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_expected_updated_at IS NULL OR v_project.updated_at <> p_expected_updated_at THEN
    RAISE EXCEPTION 'project changed concurrently' USING ERRCODE = 'lock_not_available';
  END IF;

  UPDATE public.projects
  SET slug = lower(btrim(p_slug)), name = btrim(p_name), updated_at = now()
  WHERE id = v_project.id
  RETURNING * INTO v_project;

  PERFORM public.append_core_project_audit(
    v_project.id, v_project.tenant_id, COALESCE(v_project.legacy_key, v_project.id::text),
    'rename', 'user', p_actor_user_id, NULL, NULL,
    'Projektmetadaten aktualisiert.', jsonb_build_object('slug', v_project.slug)
  );
  RETURN v_project;
END;
$$;

-- Delegated projects.write must not archive/restore; direct browser deletes are blocked.
CREATE OR REPLACE FUNCTION public.guard_core_project_write()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF public.current_user_id() IS NOT NULL THEN
      RAISE EXCEPTION 'use the guarded project deletion workflow' USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN OLD;
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status
     AND public.current_user_id() IS NOT NULL
     AND NOT public.is_project_tenant_admin(OLD.tenant_id) THEN
    RAISE EXCEPTION 'project archive/restore requires a workspace admin' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id THEN
    RAISE EXCEPTION 'project tenant identity is immutable' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_core_project_write ON public.projects;
CREATE TRIGGER trg_guard_core_project_write
  BEFORE UPDATE OR DELETE ON public.projects
  FOR EACH ROW EXECUTE FUNCTION public.guard_core_project_write();

ALTER TABLE public.projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.project_audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.project_lifecycle_operations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS projects_read ON public.projects;
CREATE POLICY projects_read ON public.projects FOR SELECT TO authenticated
  USING (public.has_tenant_permission(tenant_id, public.current_user_id(), 'projects.read'));
DROP POLICY IF EXISTS projects_create ON public.projects;
CREATE POLICY projects_create ON public.projects FOR INSERT TO authenticated
  WITH CHECK (public.has_tenant_permission(tenant_id, public.current_user_id(), 'projects.write'));
DROP POLICY IF EXISTS projects_update ON public.projects;
CREATE POLICY projects_update ON public.projects FOR UPDATE TO authenticated
  USING (public.has_tenant_permission(tenant_id, public.current_user_id(), 'projects.write'))
  WITH CHECK (public.has_tenant_permission(tenant_id, public.current_user_id(), 'projects.write'));

DROP POLICY IF EXISTS project_audit_read ON public.project_audit_log;
CREATE POLICY project_audit_read ON public.project_audit_log FOR SELECT TO authenticated
  USING (public.has_tenant_permission(tenant_id, public.current_user_id(), 'projects.read'));

REVOKE DELETE ON public.projects FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.project_audit_log FROM anon, authenticated;
REVOKE ALL ON public.project_lifecycle_operations FROM anon, authenticated;

REVOKE EXECUTE ON FUNCTION public.is_project_tenant_admin(uuid,uuid) FROM anon, public;
REVOKE EXECUTE ON FUNCTION public.has_tenant_permission(uuid,uuid,text) FROM anon, public;
REVOKE EXECUTE ON FUNCTION public.get_core_project_capabilities(uuid,uuid) FROM anon, public;
GRANT EXECUTE ON FUNCTION public.is_project_tenant_admin(uuid,uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.has_tenant_permission(uuid,uuid,text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_core_project_capabilities(uuid,uuid) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.append_core_project_audit(uuid,uuid,text,text,text,uuid,text,text,text,jsonb) FROM anon, authenticated, public;
REVOKE EXECUTE ON FUNCTION public.create_core_project(uuid,text,text,text,uuid) FROM anon, authenticated, public;
REVOKE EXECUTE ON FUNCTION public.update_core_project(uuid,timestamptz,text,text,uuid) FROM anon, authenticated, public;
GRANT EXECUTE ON FUNCTION public.append_core_project_audit(uuid,uuid,text,text,text,uuid,text,text,text,jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.create_core_project(uuid,text,text,text,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.update_core_project(uuid,timestamptz,text,text,uuid) TO service_role;
