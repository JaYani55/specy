-- 202612270004_project_edge_sync_scope.sql
-- Project-aware outbox envelopes for dedicated project Edge-DBs.
-- NULL projectId = workspace-shared event (fan out); UUID = one project route.
-- Scope moves emit old + new events so source mirrors are pruned immediately.

CREATE OR REPLACE FUNCTION public.edge_sync_entity_event()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_entity_type text := TG_ARGV[0];
  v_row record;
  v_version bigint;
BEGIN
  v_row := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  v_version := CASE
    WHEN TG_OP = 'DELETE' THEN 0
    WHEN v_entity_type = 'object' THEN coalesce((to_jsonb(v_row)->>'version')::bigint, 0)
    ELSE coalesce(extract(epoch FROM v_row.updated_at)::bigint, 0)
  END;

  IF TG_OP = 'UPDATE' AND OLD.project_id IS DISTINCT FROM NEW.project_id AND OLD.project_id IS NOT NULL THEN
    INSERT INTO public.edge_sync_outbox (message) VALUES (jsonb_build_object(
      'type', 'edge.sync.entity',
      'tenantId', coalesce(OLD.tenant_id::text, ''),
      'projectId', OLD.project_id::text,
      'entityType', v_entity_type,
      'entityId', OLD.id::text,
      'version', v_version
    ));
  END IF;

  INSERT INTO public.edge_sync_outbox (message) VALUES (jsonb_build_object(
    'type', 'edge.sync.entity',
    'tenantId', coalesce(v_row.tenant_id::text, ''),
    'projectId', v_row.project_id::text,
    'entityType', v_entity_type,
    'entityId', v_row.id::text,
    'version', v_version
  ));
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.edge_sync_grant_event()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_row record;
  v_entry_type text;
  v_entity_id text;
  v_tenant_id text;
  v_project_id uuid;
  v_version bigint;
BEGIN
  v_row := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  v_entry_type := v_row.entry_type;
  IF v_entry_type NOT IN ('page','object') THEN RETURN NULL; END IF;
  v_entity_id := v_row.entry_id::text;
  v_tenant_id := coalesce(v_row.tenant_id::text, '');

  IF v_entry_type = 'page' THEN
    SELECT project_id INTO v_project_id FROM public.pages WHERE id = v_row.entry_id;
  ELSE
    SELECT project_id INTO v_project_id FROM public.objects WHERE id = v_row.entry_id;
  END IF;

  SELECT coalesce(extract(epoch FROM max(updated_at))::bigint, 0)
    INTO v_version
  FROM public.entry_access_grants
  WHERE entry_type = v_entry_type AND entry_id = v_row.entry_id;

  INSERT INTO public.edge_sync_outbox (message) VALUES (jsonb_build_object(
    'type', 'edge.sync.grant',
    'tenantId', v_tenant_id,
    'projectId', v_project_id::text,
    'entityType', v_entry_type,
    'entityId', v_entity_id,
    'version', coalesce(v_version, 0)
  ));
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.edge_sync_schema_event()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_row record;
BEGIN
  v_row := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  IF v_row.tenant_id IS NULL THEN RETURN NULL; END IF;

  IF TG_OP = 'UPDATE' AND OLD.project_id IS DISTINCT FROM NEW.project_id AND OLD.project_id IS NOT NULL THEN
    INSERT INTO public.edge_sync_outbox (message) VALUES (jsonb_build_object(
      'type', 'edge.sync.schema',
      'tenantId', OLD.tenant_id::text,
      'projectId', OLD.project_id::text,
      'schemaId', OLD.id::text
    ));
  END IF;

  INSERT INTO public.edge_sync_outbox (message) VALUES (jsonb_build_object(
    'type', 'edge.sync.schema',
    'tenantId', v_row.tenant_id::text,
    'projectId', v_row.project_id::text,
    'schemaId', v_row.id::text
  ));
  RETURN NULL;
END;
$$;
