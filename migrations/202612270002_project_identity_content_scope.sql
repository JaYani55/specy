-- 202612270002_project_identity_content_scope.sql
-- Core Projects Phases 3/4: additive binding/target identity expansion and
-- nullable content scope. Legacy project_key columns remain for compatibility.
-- Core-only backfill: this migration never reads or writes plugin-owned tables.

-- ─── 1. Expand binding/target/audit identity ─────────────────────────────────
ALTER TABLE public.project_bindings ADD COLUMN IF NOT EXISTS project_id uuid NULL;
ALTER TABLE public.project_deploy_targets ADD COLUMN IF NOT EXISTS project_id uuid NULL;
ALTER TABLE public.project_binding_audit_log ADD COLUMN IF NOT EXISTS project_id uuid NULL;

-- Deterministic safe fallback identity from Core-owned keys only. The hash avoids
-- slug collisions when two opaque keys sanitize to the same human-readable text.
INSERT INTO public.projects (tenant_id, slug, name, legacy_key)
SELECT
  keys.tenant_id,
  'project-' || substr(md5(keys.tenant_id::text || ':' || keys.project_key), 1, 16),
  left(btrim('Project ' || keys.project_key), 120),
  keys.project_key
FROM (
  SELECT tenant_id, project_key FROM public.project_bindings
  UNION
  SELECT tenant_id, project_key FROM public.project_deploy_targets
) AS keys
ON CONFLICT (tenant_id, legacy_key) WHERE legacy_key IS NOT NULL DO NOTHING;

UPDATE public.project_bindings b
SET project_id = p.id
FROM public.projects p
WHERE p.tenant_id = b.tenant_id AND p.legacy_key = b.project_key
  AND b.project_id IS NULL;
UPDATE public.project_deploy_targets t
SET project_id = p.id
FROM public.projects p
WHERE p.tenant_id = t.tenant_id AND p.legacy_key = t.project_key
  AND t.project_id IS NULL;
UPDATE public.project_binding_audit_log a
SET project_id = p.id
FROM public.projects p
WHERE p.tenant_id = a.tenant_id AND p.legacy_key = a.project_key
  AND a.project_id IS NULL;

-- Ambiguous/orphaned current binding/target rows abort rather than disappearing.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.project_bindings WHERE project_id IS NULL)
     OR EXISTS (SELECT 1 FROM public.project_deploy_targets WHERE project_id IS NULL) THEN
    RAISE EXCEPTION 'Core project identity backfill left unmatched binding/target rows'
      USING ERRCODE = 'foreign_key_violation';
  END IF;
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'project_bindings_project_tenant_fkey') THEN
    ALTER TABLE public.project_bindings ADD CONSTRAINT project_bindings_project_tenant_fkey
      FOREIGN KEY (project_id, tenant_id) REFERENCES public.projects(id, tenant_id) ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'project_deploy_targets_project_tenant_fkey') THEN
    ALTER TABLE public.project_deploy_targets ADD CONSTRAINT project_deploy_targets_project_tenant_fkey
      FOREIGN KEY (project_id, tenant_id) REFERENCES public.projects(id, tenant_id) ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'project_binding_audit_project_fkey') THEN
    ALTER TABLE public.project_binding_audit_log ADD CONSTRAINT project_binding_audit_project_fkey
      FOREIGN KEY (project_id, tenant_id) REFERENCES public.projects(id, tenant_id) ON DELETE RESTRICT;
  END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS ix_project_bindings_project
  ON public.project_bindings (tenant_id, project_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS ux_project_bindings_project_handle
  ON public.project_bindings (tenant_id, project_id, handle)
  WHERE project_id IS NOT NULL AND status <> 'detached';
CREATE INDEX IF NOT EXISTS ix_project_deploy_targets_project
  ON public.project_deploy_targets (tenant_id, project_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS ux_project_deploy_targets_project_key
  ON public.project_deploy_targets (tenant_id, project_id, deploy_target_key)
  WHERE project_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_project_deploy_targets_project_default
  ON public.project_deploy_targets (tenant_id, project_id)
  WHERE project_id IS NOT NULL AND is_default = true;
CREATE INDEX IF NOT EXISTS ix_project_binding_audit_project
  ON public.project_binding_audit_log (project_id, created_at DESC);

-- Old and new writers resolve either legacy_key or projects.id::text. The old
-- text column is kept synchronized until the separately reviewed contract removal.
CREATE OR REPLACE FUNCTION public.map_core_project_identity()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_project public.projects%ROWTYPE;
BEGIN
  IF TG_TABLE_NAME = 'project_binding_audit_log' AND NEW.project_id IS NULL
     AND coalesce(current_setting('specy.project_delete_approved', true), '') = 'on' THEN
    RETURN NEW;
  END IF;
  IF NEW.project_id IS NOT NULL THEN
    SELECT * INTO v_project FROM public.projects
    WHERE id = NEW.project_id AND tenant_id = NEW.tenant_id;
  ELSE
    SELECT * INTO v_project FROM public.projects
    WHERE tenant_id = NEW.tenant_id
      AND (legacy_key = NEW.project_key OR id::text = NEW.project_key)
    ORDER BY CASE WHEN legacy_key = NEW.project_key THEN 0 ELSE 1 END
    LIMIT 1;
  END IF;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'project identity could not be resolved for this tenant'
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  NEW.project_id := v_project.id;
  NEW.project_key := COALESCE(v_project.legacy_key, v_project.id::text);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_map_project_binding_identity ON public.project_bindings;
CREATE TRIGGER trg_map_project_binding_identity
  BEFORE INSERT OR UPDATE OF tenant_id, project_key, project_id ON public.project_bindings
  FOR EACH ROW EXECUTE FUNCTION public.map_core_project_identity();
DROP TRIGGER IF EXISTS trg_map_project_target_identity ON public.project_deploy_targets;
CREATE TRIGGER trg_map_project_target_identity
  BEFORE INSERT OR UPDATE OF tenant_id, project_key, project_id ON public.project_deploy_targets
  FOR EACH ROW EXECUTE FUNCTION public.map_core_project_identity();
DROP TRIGGER IF EXISTS trg_map_project_binding_audit_identity ON public.project_binding_audit_log;
CREATE TRIGGER trg_map_project_binding_audit_identity
  BEFORE INSERT OR UPDATE OF tenant_id, project_key, project_id ON public.project_binding_audit_log
  FOR EACH ROW EXECUTE FUNCTION public.map_core_project_identity();

-- Project-ID-aware service RPCs; old RPCs remain temporary compatibility wrappers.
CREATE OR REPLACE FUNCTION public.create_core_project_binding(
  p_project_id uuid,
  p_tenant_id uuid,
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
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_key text;
BEGIN
  SELECT COALESCE(legacy_key, id::text) INTO v_key FROM public.projects
  WHERE id = p_project_id AND tenant_id = p_tenant_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'project not found' USING ERRCODE = 'no_data_found'; END IF;
  RETURN public.create_project_binding(
    p_tenant_id, v_key, p_handle, p_kind, p_provider_key, p_provider_resource_id,
    p_resource_sharing, p_config_json, p_secret_ref, p_status, p_status_message,
    p_generation, p_checked_at, p_verified_at, p_created_by, p_action, p_reason
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.reconcile_core_project_deploy_target(
  p_project_id uuid,
  p_tenant_id uuid,
  p_deploy_target_key text,
  p_target_config jsonb,
  p_is_default boolean,
  p_status text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_key text;
BEGIN
  SELECT COALESCE(legacy_key, id::text) INTO v_key FROM public.projects
  WHERE id = p_project_id AND tenant_id = p_tenant_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'project not found' USING ERRCODE = 'no_data_found'; END IF;
  RETURN public.reconcile_project_deploy_target(
    p_tenant_id, v_key, p_deploy_target_key, p_target_config, p_is_default, p_status
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.create_core_project_binding(uuid,uuid,text,text,text,text,text,jsonb,text,text,text,bigint,timestamptz,timestamptz,uuid,text,text) FROM anon, authenticated, public;
REVOKE EXECUTE ON FUNCTION public.reconcile_core_project_deploy_target(uuid,uuid,text,jsonb,boolean,text) FROM anon, authenticated, public;
GRANT EXECUTE ON FUNCTION public.create_core_project_binding(uuid,uuid,text,text,text,text,text,jsonb,text,text,text,bigint,timestamptz,timestamptz,uuid,text,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.reconcile_core_project_deploy_target(uuid,uuid,text,jsonb,boolean,text) TO service_role;

-- ─── 2. Nullable content scope ───────────────────────────────────────────────
ALTER TABLE public.pages ADD COLUMN IF NOT EXISTS project_id uuid NULL;
ALTER TABLE public.forms ADD COLUMN IF NOT EXISTS project_id uuid NULL;
ALTER TABLE public.page_schemas ADD COLUMN IF NOT EXISTS project_id uuid NULL;
ALTER TABLE public.objects ADD COLUMN IF NOT EXISTS project_id uuid NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pages_project_tenant_fkey') THEN
    ALTER TABLE public.pages ADD CONSTRAINT pages_project_tenant_fkey
      FOREIGN KEY (project_id, tenant_id) REFERENCES public.projects(id, tenant_id) ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'forms_project_tenant_fkey') THEN
    ALTER TABLE public.forms ADD CONSTRAINT forms_project_tenant_fkey
      FOREIGN KEY (project_id, tenant_id) REFERENCES public.projects(id, tenant_id) ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'page_schemas_project_tenant_fkey') THEN
    ALTER TABLE public.page_schemas ADD CONSTRAINT page_schemas_project_tenant_fkey
      FOREIGN KEY (project_id, tenant_id) REFERENCES public.projects(id, tenant_id) ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'objects_project_tenant_fkey') THEN
    ALTER TABLE public.objects ADD CONSTRAINT objects_project_tenant_fkey
      FOREIGN KEY (project_id, tenant_id) REFERENCES public.projects(id, tenant_id) ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pages_project_global_check') THEN
    ALTER TABLE public.pages ADD CONSTRAINT pages_project_global_check CHECK (tenant_id IS NOT NULL OR project_id IS NULL);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'forms_project_global_check') THEN
    ALTER TABLE public.forms ADD CONSTRAINT forms_project_global_check CHECK (tenant_id IS NOT NULL OR project_id IS NULL);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'page_schemas_project_global_check') THEN
    ALTER TABLE public.page_schemas ADD CONSTRAINT page_schemas_project_global_check CHECK (tenant_id IS NOT NULL OR project_id IS NULL);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'objects_project_global_check') THEN
    ALTER TABLE public.objects ADD CONSTRAINT objects_project_global_check CHECK (tenant_id IS NOT NULL OR project_id IS NULL);
  END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS ix_pages_project ON public.pages (tenant_id, project_id);
CREATE INDEX IF NOT EXISTS ix_forms_project ON public.forms (tenant_id, project_id);
CREATE INDEX IF NOT EXISTS ix_page_schemas_project ON public.page_schemas (tenant_id, project_id);
CREATE INDEX IF NOT EXISTS ix_objects_project ON public.objects (tenant_id, project_id);

CREATE OR REPLACE FUNCTION public.core_project_schema_reference_allowed(
  p_page_tenant uuid,
  p_page_project uuid,
  p_schema_tenant uuid,
  p_schema_project uuid
) RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT (p_schema_tenant IS NULL AND p_schema_project IS NULL)
      OR (p_schema_tenant = p_page_tenant AND p_schema_project IS NULL)
      OR (p_page_project IS NOT NULL AND p_schema_tenant = p_page_tenant AND p_schema_project = p_page_project);
$$;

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

  IF TG_TABLE_NAME = 'forms' AND NEW.type::text = 'registration' AND NEW.project_id IS NOT NULL THEN
    RAISE EXCEPTION 'registration forms remain workspace-shared' USING ERRCODE = 'check_violation';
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

DROP TRIGGER IF EXISTS trg_pages_project_scope ON public.pages;
CREATE TRIGGER trg_pages_project_scope BEFORE INSERT OR UPDATE ON public.pages
  FOR EACH ROW EXECUTE FUNCTION public.validate_core_content_project_scope();
DROP TRIGGER IF EXISTS trg_forms_project_scope ON public.forms;
CREATE TRIGGER trg_forms_project_scope BEFORE INSERT OR UPDATE ON public.forms
  FOR EACH ROW EXECUTE FUNCTION public.validate_core_content_project_scope();
DROP TRIGGER IF EXISTS trg_page_schemas_project_scope ON public.page_schemas;
CREATE TRIGGER trg_page_schemas_project_scope BEFORE INSERT OR UPDATE ON public.page_schemas
  FOR EACH ROW EXECUTE FUNCTION public.validate_core_content_project_scope();
DROP TRIGGER IF EXISTS trg_objects_project_scope ON public.objects;
CREATE TRIGGER trg_objects_project_scope BEFORE INSERT OR UPDATE ON public.objects
  FOR EACH ROW EXECUTE FUNCTION public.validate_core_content_project_scope();

CREATE OR REPLACE FUNCTION public.audit_core_content_scope_change()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM public.append_core_project_audit(
    COALESCE(NEW.project_id, OLD.project_id),
    NEW.tenant_id,
    COALESCE(NEW.project_id, OLD.project_id)::text,
    'content_scope',
    CASE WHEN public.current_user_id() IS NULL THEN 'system' ELSE 'user' END,
    public.current_user_id(),
    NULL,
    NULL,
    'Content-Projektbezug geändert.',
    jsonb_build_object(
      'entityTable', TG_TABLE_NAME,
      'entityId', NEW.id,
      'fromProjectId', OLD.project_id,
      'toProjectId', NEW.project_id
    )
  );
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_pages_project_scope_audit ON public.pages;
CREATE TRIGGER trg_pages_project_scope_audit AFTER UPDATE OF project_id ON public.pages
  FOR EACH ROW WHEN (OLD.project_id IS DISTINCT FROM NEW.project_id)
  EXECUTE FUNCTION public.audit_core_content_scope_change();
DROP TRIGGER IF EXISTS trg_forms_project_scope_audit ON public.forms;
CREATE TRIGGER trg_forms_project_scope_audit AFTER UPDATE OF project_id ON public.forms
  FOR EACH ROW WHEN (OLD.project_id IS DISTINCT FROM NEW.project_id)
  EXECUTE FUNCTION public.audit_core_content_scope_change();
DROP TRIGGER IF EXISTS trg_page_schemas_project_scope_audit ON public.page_schemas;
CREATE TRIGGER trg_page_schemas_project_scope_audit AFTER UPDATE OF project_id ON public.page_schemas
  FOR EACH ROW WHEN (OLD.project_id IS DISTINCT FROM NEW.project_id)
  EXECUTE FUNCTION public.audit_core_content_scope_change();
DROP TRIGGER IF EXISTS trg_objects_project_scope_audit ON public.objects;
CREATE TRIGGER trg_objects_project_scope_audit AFTER UPDATE OF project_id ON public.objects
  FOR EACH ROW WHEN (OLD.project_id IS DISTINCT FROM NEW.project_id)
  EXECUTE FUNCTION public.audit_core_content_scope_change();

-- Keep system-projected objects aligned when their source page moves scope.
CREATE OR REPLACE FUNCTION public.sync_product_object_project_scope()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM set_config('specy.product_object_sync', 'on', true);
  UPDATE public.objects o SET project_id = NEW.project_id
  FROM public.mentorbooking_products product
  WHERE product.product_page_id = NEW.id AND o.source_product_id = product.id;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_sync_product_object_project_scope ON public.pages;
CREATE TRIGGER trg_sync_product_object_project_scope
  AFTER UPDATE OF project_id ON public.pages
  FOR EACH ROW WHEN (OLD.project_id IS DISTINCT FROM NEW.project_id)
  EXECUTE FUNCTION public.sync_product_object_project_scope();

-- Service-role-only scope assignment used after Worker session/capability checks.
CREATE OR REPLACE FUNCTION public.assign_core_content_scope(
  p_table text,
  p_entry_id uuid,
  p_project_id uuid,
  p_actor_user_id uuid
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_tenant_id uuid;
BEGIN
  IF p_table NOT IN ('pages','forms','page_schemas','objects') THEN
    RAISE EXCEPTION 'unsupported content table' USING ERRCODE = 'check_violation';
  END IF;
  IF p_project_id IS NOT NULL THEN
    SELECT tenant_id INTO v_tenant_id FROM public.projects WHERE id = p_project_id;
    IF v_tenant_id IS NULL THEN RAISE EXCEPTION 'project not found' USING ERRCODE = 'no_data_found'; END IF;
  ELSE
    EXECUTE format('SELECT tenant_id FROM public.%I WHERE id = $1', p_table)
      INTO v_tenant_id USING p_entry_id;
  END IF;
  IF v_tenant_id IS NULL THEN
    RAISE EXCEPTION 'content row or owning workspace not found' USING ERRCODE = 'no_data_found';
  END IF;
  IF p_actor_user_id IS NULL OR NOT public.has_tenant_permission(
    v_tenant_id, p_actor_user_id, 'projects.write'
  ) THEN
    RAISE EXCEPTION 'projects.write is required' USING ERRCODE = 'insufficient_privilege';
  END IF;
  EXECUTE format('UPDATE public.%I SET project_id = $1 WHERE id = $2 AND tenant_id = $3', p_table)
    USING p_project_id, p_entry_id, v_tenant_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'content row not found in project workspace' USING ERRCODE = 'no_data_found'; END IF;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.assign_core_content_scope(text,uuid,uuid,uuid) FROM anon, authenticated, public;
GRANT EXECUTE ON FUNCTION public.assign_core_content_scope(text,uuid,uuid,uuid) TO service_role;

-- objects uses column-level privileges; add only the new scope column for root users.
GRANT SELECT (project_id), INSERT (project_id), UPDATE (project_id) ON public.objects TO authenticated;
REVOKE SELECT (project_id) ON public.objects FROM anon;
