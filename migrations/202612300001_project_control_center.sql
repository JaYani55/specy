-- 202612300001_project_control_center.sql
-- Shared Project Control Center: per-project access modes/grants, effective
-- capabilities, accessible-project filtering, and integer page concurrency.
-- Additive and idempotent. Existing workspace mode remains the default.

ALTER TABLE public.projects
  ADD COLUMN IF NOT EXISTS access_mode text NOT NULL DEFAULT 'workspace';
ALTER TABLE public.projects
  DROP CONSTRAINT IF EXISTS projects_access_mode_check;
ALTER TABLE public.projects
  ADD CONSTRAINT projects_access_mode_check
  CHECK (access_mode IN ('workspace', 'restricted'));

ALTER TABLE public.pages
  ADD COLUMN IF NOT EXISTS content_version bigint NOT NULL DEFAULT 1;
ALTER TABLE public.pages
  DROP CONSTRAINT IF EXISTS pages_content_version_check;
ALTER TABLE public.pages
  ADD CONSTRAINT pages_content_version_check CHECK (content_version > 0);

CREATE TABLE IF NOT EXISTS public.project_access_grants (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id        uuid NOT NULL,
  tenant_id         uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  grantee_user_id   uuid NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  grantee_role_id   uuid NULL REFERENCES public.tenant_role_definitions(id) ON DELETE CASCADE,
  capabilities      jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(capabilities) = 'array'),
  created_by        uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT project_access_grants_project_tenant_fkey
    FOREIGN KEY (project_id, tenant_id)
    REFERENCES public.projects(id, tenant_id) ON DELETE CASCADE,
  CONSTRAINT project_access_grants_one_grantee CHECK (
    (grantee_user_id IS NULL) <> (grantee_role_id IS NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_project_access_grants_user
  ON public.project_access_grants (project_id, grantee_user_id)
  WHERE grantee_user_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_project_access_grants_role
  ON public.project_access_grants (project_id, grantee_role_id)
  WHERE grantee_role_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_project_access_grants_tenant
  ON public.project_access_grants (tenant_id, project_id);

ALTER TABLE public.project_access_grants ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.project_access_grants FROM anon, authenticated, public;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.project_access_grants TO service_role;

DROP TRIGGER IF EXISTS set_project_access_grants_updated_at ON public.project_access_grants;
CREATE TRIGGER set_project_access_grants_updated_at
  BEFORE UPDATE ON public.project_access_grants
  FOR EACH ROW EXECUTE FUNCTION public.set_current_timestamp_updated_at();

CREATE OR REPLACE FUNCTION public.validate_project_access_grant()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_project_tenant uuid;
  v_role_tenant uuid;
  v_capability text;
BEGIN
  SELECT tenant_id INTO v_project_tenant
  FROM public.projects WHERE id = NEW.project_id;
  IF v_project_tenant IS NULL OR v_project_tenant <> NEW.tenant_id THEN
    RAISE EXCEPTION 'project_access_grants: project/tenant mismatch'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.grantee_role_id IS NOT NULL THEN
    SELECT tenant_id INTO v_role_tenant
    FROM public.tenant_role_definitions WHERE id = NEW.grantee_role_id;
    IF v_role_tenant IS NULL OR v_role_tenant <> NEW.tenant_id THEN
      RAISE EXCEPTION 'project_access_grants: role/tenant mismatch'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF jsonb_array_length(NEW.capabilities) = 0 THEN
    RAISE EXCEPTION 'project_access_grants: at least one capability is required'
      USING ERRCODE = '23514';
  END IF;

  FOR v_capability IN
    SELECT value FROM jsonb_array_elements_text(NEW.capabilities)
  LOOP
    IF v_capability NOT IN (
      'projects.read', 'projects.content.manage',
      'projects.resources.manage', 'projects.deploy'
    ) THEN
      RAISE EXCEPTION 'project_access_grants: unsupported capability %', v_capability
        USING ERRCODE = '23514';
    END IF;
  END LOOP;

  IF (SELECT count(*) FROM jsonb_array_elements_text(NEW.capabilities))
     <> (SELECT count(DISTINCT value) FROM jsonb_array_elements_text(NEW.capabilities)) THEN
    RAISE EXCEPTION 'project_access_grants: duplicate capabilities are not allowed'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validate_project_access_grant ON public.project_access_grants;
CREATE TRIGGER trg_validate_project_access_grant
  BEFORE INSERT OR UPDATE ON public.project_access_grants
  FOR EACH ROW EXECUTE FUNCTION public.validate_project_access_grant();

-- Active root membership with the same support-grant liveness used by Projects.
CREATE OR REPLACE FUNCTION public.is_project_root_member(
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
      AND (tu.support_grant_id IS NULL OR (tsg.revoked_at IS NULL AND tsg.expires_at > now()))
  );
$$;

-- Expand workspace permission evaluation with the Control Center content tag.
-- Existing tags and behaviour remain unchanged; content.manage also accepts
-- the legacy projects.write grant during the compatibility window.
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
      'projects.read','projects.write','projects.content.manage',
      'projects.resources.read','projects.resources.manage','projects.deploy',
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
       AND (
         d.permissions ? permission
         OR (permission = 'projects.content.manage' AND d.permissions ? 'projects.write')
       )
      WHERE tu.tenant_id = target_tenant_id
        AND tu.user_id = target_user_id
        AND tu.status = 'active'
        AND tu.sub_tenant_id IS NULL
        AND (tu.support_grant_id IS NULL OR (tsg.revoked_at IS NULL AND tsg.expires_at > now()))
    )
  END;
$$;

-- Evaluate one capability in the context of a specific project. Restricted
-- mode maps legacy write/resources.read tags onto the new Control Center tags.
CREATE OR REPLACE FUNCTION public.has_project_permission(
  target_project_id uuid,
  target_user_id uuid,
  permission text
) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_tenant_id uuid;
  v_access_mode text;
  v_permission text := permission;
BEGIN
  IF target_user_id IS NULL OR permission IS NULL OR permission NOT IN (
    'projects.read','projects.write','projects.content.manage',
    'projects.resources.read','projects.resources.manage','projects.deploy',
    'pages.write','forms.write','objects.write','products.write'
  ) THEN
    RETURN false;
  END IF;

  SELECT tenant_id, access_mode INTO v_tenant_id, v_access_mode
  FROM public.projects WHERE id = target_project_id;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF NOT public.is_project_root_member(v_tenant_id, target_user_id) THEN
    RETURN false;
  END IF;
  IF public.is_project_tenant_admin(v_tenant_id, target_user_id) THEN
    RETURN true;
  END IF;

  IF v_access_mode = 'workspace' THEN
    RETURN public.has_tenant_permission(v_tenant_id, target_user_id, permission);
  END IF;

  IF v_permission = 'projects.write' THEN
    v_permission := 'projects.content.manage';
  ELSIF v_permission = 'projects.resources.read' THEN
    v_permission := 'projects.read';
  END IF;

  IF v_permission NOT IN (
    'projects.read', 'projects.content.manage',
    'projects.resources.manage', 'projects.deploy'
  ) THEN
    RETURN false;
  END IF;

  RETURN EXISTS (
    SELECT 1
    FROM public.project_access_grants g
    WHERE g.project_id = target_project_id
      AND g.tenant_id = v_tenant_id
      AND g.capabilities ? v_permission
      AND (
        g.grantee_user_id = target_user_id
        OR EXISTS (
          SELECT 1
          FROM public.tenant_users tu
          JOIN public.tenant_role_definitions d
            ON d.id = g.grantee_role_id AND d.tenant_id = v_tenant_id
          LEFT JOIN public.tenant_support_grants tsg ON tsg.id = tu.support_grant_id
          WHERE tu.tenant_id = v_tenant_id
            AND tu.user_id = target_user_id
            AND tu.status = 'active'
            AND tu.sub_tenant_id IS NULL
            AND lower(d.name) IN (
              SELECT lower(role_name) FROM unnest(tu.tenant_roles) AS role_name
            )
            AND (tu.support_grant_id IS NULL OR (tsg.revoked_at IS NULL AND tsg.expires_at > now()))
        )
      )
  );
END;
$$;

-- Three-argument overload used by every project-scoped route. The existing
-- two-argument workspace function remains available for workspace-level acts.
CREATE OR REPLACE FUNCTION public.get_core_project_capabilities(
  p_tenant_id uuid,
  p_user_id uuid,
  p_project_id uuid
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_access_mode text;
  v_project_tenant_id uuid;
BEGIN
  SELECT tenant_id, access_mode INTO v_project_tenant_id, v_access_mode
  FROM public.projects WHERE id = p_project_id;
  IF NOT FOUND OR v_project_tenant_id IS DISTINCT FROM p_tenant_id THEN
    RETURN '{}'::jsonb;
  END IF;

  RETURN jsonb_build_object(
    'projects.read', public.has_project_permission(p_project_id, p_user_id, 'projects.read'),
    'projects.write', public.has_project_permission(p_project_id, p_user_id, 'projects.write'),
    'projects.content.manage', public.has_project_permission(p_project_id, p_user_id, 'projects.content.manage'),
    'projects.resources.read', public.has_project_permission(p_project_id, p_user_id, 'projects.resources.read'),
    'projects.resources.manage', public.has_project_permission(p_project_id, p_user_id, 'projects.resources.manage'),
    'projects.deploy', public.has_project_permission(p_project_id, p_user_id, 'projects.deploy'),
    'projects.admin', public.is_project_tenant_admin(p_tenant_id, p_user_id),
    'projects.access_mode', v_access_mode
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.list_accessible_project_ids(
  p_tenant_id uuid,
  p_user_id uuid
) RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT p.id
  FROM public.projects p
  WHERE p.tenant_id = p_tenant_id
    AND public.has_project_permission(p.id, p_user_id, 'projects.read')
  ORDER BY p.name, p.id;
$$;

-- Ordinary pages gain an integer optimistic-lock counter. Objects already
-- have public.objects.version and keep their existing patch_object contract.
CREATE OR REPLACE FUNCTION public.bump_pages_content_version()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  NEW.content_version := OLD.content_version + 1;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_pages_bump_content_version ON public.pages;
CREATE TRIGGER trg_pages_bump_content_version
  BEFORE UPDATE ON public.pages
  FOR EACH ROW EXECUTE FUNCTION public.bump_pages_content_version();

REVOKE EXECUTE ON FUNCTION public.is_project_root_member(uuid, uuid) FROM anon, public;
REVOKE EXECUTE ON FUNCTION public.has_project_permission(uuid, uuid, text) FROM anon, public;
REVOKE EXECUTE ON FUNCTION public.get_core_project_capabilities(uuid, uuid, uuid) FROM anon, public;
REVOKE EXECUTE ON FUNCTION public.list_accessible_project_ids(uuid, uuid) FROM anon, public;
GRANT EXECUTE ON FUNCTION public.is_project_root_member(uuid, uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.has_project_permission(uuid, uuid, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_core_project_capabilities(uuid, uuid, uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.list_accessible_project_ids(uuid, uuid) TO authenticated, service_role;
