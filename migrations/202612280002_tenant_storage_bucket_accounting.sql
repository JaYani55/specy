-- 202612280002_tenant_storage_bucket_accounting.sql
-- Bucket-aware object identity and atomic shared-quota reservations.
-- Idempotent. Registered after the project resource deletion guards.

ALTER TABLE public.tenant_storage_allocations
  ADD COLUMN IF NOT EXISTS is_unlimited boolean NOT NULL DEFAULT false;

ALTER TABLE public.tenant_storage_objects
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active';
ALTER TABLE public.tenant_storage_objects
  ADD COLUMN IF NOT EXISTS reservation_generation bigint NOT NULL DEFAULT 0;
ALTER TABLE public.tenant_storage_objects
  ADD COLUMN IF NOT EXISTS reservation_key text NULL;
ALTER TABLE public.tenant_storage_objects
  ADD COLUMN IF NOT EXISTS previous_size_bytes bigint NULL;
ALTER TABLE public.tenant_storage_objects
  ADD COLUMN IF NOT EXISTS previous_status text NULL;

ALTER TABLE public.tenant_storage_objects
  DROP CONSTRAINT IF EXISTS tenant_storage_objects_status_check;
ALTER TABLE public.tenant_storage_objects
  ADD CONSTRAINT tenant_storage_objects_status_check
  CHECK (status IN ('pending','active'));
ALTER TABLE public.tenant_storage_objects
  DROP CONSTRAINT IF EXISTS tenant_storage_objects_previous_status_check;
ALTER TABLE public.tenant_storage_objects
  ADD CONSTRAINT tenant_storage_objects_previous_status_check
  CHECK (previous_status IS NULL OR previous_status IN ('pending','active'));

DO $$
BEGIN
  IF EXISTS (
    SELECT source_mount_id, object_key
    FROM public.tenant_storage_objects
    GROUP BY source_mount_id, object_key
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'duplicate (source_mount_id, object_key) catalog rows require reconciliation'
      USING ERRCODE = 'unique_violation';
  END IF;
END;
$$;

ALTER TABLE public.tenant_storage_objects
  DROP CONSTRAINT IF EXISTS tenant_storage_objects_object_key_key;
CREATE UNIQUE INDEX IF NOT EXISTS ux_tenant_storage_objects_mount_key
  ON public.tenant_storage_objects (source_mount_id, object_key);
CREATE UNIQUE INDEX IF NOT EXISTS ux_tenant_storage_objects_reservation_key
  ON public.tenant_storage_objects (reservation_key)
  WHERE reservation_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_tenant_storage_objects_mount_usage
  ON public.tenant_storage_objects (tenant_id, source_mount_id, status);

-- Reconcile cached usage before the new guard starts enforcing it.
UPDATE public.tenant_storage_allocations a
SET used_bytes_cached = COALESCE((
  SELECT sum(o.size_bytes) FROM public.tenant_storage_objects o
  WHERE o.tenant_id = a.tenant_id AND o.user_id = a.user_id
), 0), updated_at = now();

CREATE OR REPLACE FUNCTION public.enforce_tenant_storage_quota()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_allocation public.tenant_storage_allocations%ROWTYPE;
  v_owner_delta bigint;
  v_workspace_delta bigint;
  v_workspace_quota numeric;
  v_workspace_used numeric;
BEGIN
  IF NEW.status NOT IN ('pending','active') THEN
    RAISE EXCEPTION 'invalid storage object status' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.size_bytes < 0 THEN
    RAISE EXCEPTION 'invalid storage object size' USING ERRCODE = 'check_violation';
  END IF;

  v_owner_delta := CASE
    WHEN TG_OP = 'UPDATE' AND NEW.tenant_id = OLD.tenant_id AND NEW.user_id = OLD.user_id
      THEN NEW.size_bytes - OLD.size_bytes
    ELSE NEW.size_bytes
  END;
  v_workspace_delta := CASE
    WHEN TG_OP = 'UPDATE' AND NEW.tenant_id = OLD.tenant_id
      THEN NEW.size_bytes - OLD.size_bytes
    ELSE NEW.size_bytes
  END;
  IF v_owner_delta <= 0 AND v_workspace_delta <= 0 THEN
    RETURN NEW;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.tenant_id::text, 0));
  SELECT * INTO v_allocation
  FROM public.tenant_storage_allocations
  WHERE tenant_id = NEW.tenant_id AND user_id = NEW.user_id
  FOR UPDATE;
  IF NOT FOUND OR v_allocation.status <> 'active' THEN
    RAISE EXCEPTION 'Storage allocation is missing or suspended.' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_allocation.is_unlimited THEN
    RETURN NEW;
  END IF;

  IF v_owner_delta > 0 AND v_allocation.used_bytes_cached + v_owner_delta > v_allocation.quota_bytes THEN
    RAISE EXCEPTION 'Storage quota exceeded.' USING ERRCODE = 'check_violation';
  END IF;

  SELECT COALESCE(sum(a.quota_bytes), 0) INTO v_workspace_quota
  FROM public.tenant_storage_allocations a
  JOIN public.tenant_users tu ON tu.tenant_id = a.tenant_id AND tu.user_id = a.user_id
  WHERE a.tenant_id = NEW.tenant_id
    AND a.status = 'active'
    AND tu.status = 'active'
    AND tu.sub_tenant_id IS NULL;
  SELECT COALESCE(sum(o.size_bytes), 0) INTO v_workspace_used
  FROM public.tenant_storage_objects o
  WHERE o.tenant_id = NEW.tenant_id;

  IF v_workspace_delta > 0 AND v_workspace_used + v_workspace_delta > v_workspace_quota THEN
    RAISE EXCEPTION 'Storage quota exceeded.' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_tenant_storage_objects_quota_guard ON public.tenant_storage_objects;
CREATE TRIGGER trg_tenant_storage_objects_quota_guard
  BEFORE INSERT OR UPDATE ON public.tenant_storage_objects
  FOR EACH ROW EXECUTE FUNCTION public.enforce_tenant_storage_quota();

CREATE OR REPLACE FUNCTION public.reserve_tenant_storage_object(
  p_reservation_key text,
  p_tenant_id uuid,
  p_user_id uuid,
  p_scope text,
  p_source_mount_id text,
  p_folder_path text,
  p_object_key text,
  p_filename text,
  p_content_type text,
  p_size_bytes bigint,
  p_created_by uuid
) RETURNS public.tenant_storage_objects
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_row public.tenant_storage_objects%ROWTYPE;
BEGIN
  IF p_reservation_key IS NULL OR char_length(btrim(p_reservation_key)) NOT BETWEEN 1 AND 128
     OR p_source_mount_id IS NULL OR btrim(p_source_mount_id) = ''
     OR p_object_key IS NULL OR btrim(p_object_key) = ''
     OR p_scope NOT IN ('media','files','apps')
     OR p_size_bytes < 0 THEN
    RAISE EXCEPTION 'invalid storage reservation' USING ERRCODE = 'check_violation';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_tenant_id::text, 0));
  SELECT * INTO v_row FROM public.tenant_storage_objects
  WHERE reservation_key = p_reservation_key
  FOR UPDATE;
  IF FOUND THEN
    IF v_row.tenant_id <> p_tenant_id OR v_row.user_id <> p_user_id
       OR v_row.source_mount_id <> p_source_mount_id OR v_row.object_key <> p_object_key
       OR v_row.size_bytes <> p_size_bytes THEN
      RAISE EXCEPTION 'reservation key is already used for another object' USING ERRCODE = 'unique_violation';
    END IF;
    RETURN v_row;
  END IF;

  SELECT * INTO v_row FROM public.tenant_storage_objects
  WHERE source_mount_id = p_source_mount_id AND object_key = p_object_key
  FOR UPDATE;
  IF FOUND THEN
    IF v_row.tenant_id <> p_tenant_id OR v_row.user_id <> p_user_id THEN
      RAISE EXCEPTION 'object belongs to another storage owner' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_row.status = 'pending' AND v_row.reservation_key IS NOT NULL
       AND v_row.reservation_key <> p_reservation_key THEN
      RAISE EXCEPTION 'concurrent storage reservation' USING ERRCODE = 'lock_not_available';
    END IF;
    UPDATE public.tenant_storage_objects
    SET status = 'pending',
        reservation_generation = v_row.reservation_generation + 1,
        reservation_key = p_reservation_key,
        previous_size_bytes = v_row.size_bytes,
        previous_status = v_row.status,
        scope = p_scope,
        folder_path = COALESCE(p_folder_path, ''),
        filename = p_filename,
        content_type = p_content_type,
        size_bytes = p_size_bytes,
        created_by = p_created_by,
        updated_at = now()
    WHERE id = v_row.id
    RETURNING * INTO v_row;
    RETURN v_row;
  END IF;

  INSERT INTO public.tenant_storage_objects (
    tenant_id, user_id, scope, source_mount_id, folder_path, object_key,
    filename, content_type, size_bytes, created_by, status,
    reservation_generation, reservation_key
  ) VALUES (
    p_tenant_id, p_user_id, p_scope, p_source_mount_id, COALESCE(p_folder_path, ''), p_object_key,
    p_filename, p_content_type, p_size_bytes, p_created_by, 'pending', 1, p_reservation_key
  ) RETURNING * INTO v_row;
  RETURN v_row;
END;
$$;

CREATE OR REPLACE FUNCTION public.finalize_tenant_storage_reservation(
  p_object_id uuid,
  p_generation bigint,
  p_size_bytes bigint DEFAULT NULL
) RETURNS public.tenant_storage_objects
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_row public.tenant_storage_objects%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM public.tenant_storage_objects WHERE id = p_object_id FOR UPDATE;
  IF NOT FOUND OR v_row.reservation_generation <> p_generation THEN
    RAISE EXCEPTION 'stale storage reservation' USING ERRCODE = 'lock_not_available';
  END IF;
  IF p_size_bytes IS NOT NULL AND v_row.size_bytes <> p_size_bytes THEN
    RAISE EXCEPTION 'stored size differs from reservation' USING ERRCODE = 'check_violation';
  END IF;
  IF v_row.status = 'active' THEN
    RETURN v_row;
  END IF;
  IF v_row.status <> 'pending' THEN
    RAISE EXCEPTION 'storage reservation is not pending' USING ERRCODE = 'check_violation';
  END IF;
  UPDATE public.tenant_storage_objects
  SET status = 'active', previous_size_bytes = NULL, previous_status = NULL, updated_at = now()
  WHERE id = v_row.id
  RETURNING * INTO v_row;
  RETURN v_row;
END;
$$;

CREATE OR REPLACE FUNCTION public.release_tenant_storage_reservation(
  p_object_id uuid,
  p_generation bigint
) RETURNS public.tenant_storage_objects
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_row public.tenant_storage_objects%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM public.tenant_storage_objects WHERE id = p_object_id FOR UPDATE;
  IF NOT FOUND OR v_row.reservation_generation <> p_generation THEN
    RAISE EXCEPTION 'stale storage reservation' USING ERRCODE = 'lock_not_available';
  END IF;
  IF v_row.status = 'active' THEN
    RETURN v_row;
  END IF;
  IF v_row.status <> 'pending' THEN
    RAISE EXCEPTION 'storage reservation is not pending' USING ERRCODE = 'check_violation';
  END IF;

  IF v_row.previous_status IS NOT NULL AND v_row.previous_size_bytes IS NOT NULL THEN
    UPDATE public.tenant_storage_objects
    SET status = v_row.previous_status,
        size_bytes = v_row.previous_size_bytes,
        reservation_generation = v_row.reservation_generation + 1,
        reservation_key = NULL,
        previous_size_bytes = NULL,
        previous_status = NULL,
        updated_at = now()
    WHERE id = v_row.id
    RETURNING * INTO v_row;
    RETURN v_row;
  END IF;

  DELETE FROM public.tenant_storage_objects WHERE id = v_row.id;
  RETURN v_row;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.enforce_tenant_storage_quota() FROM anon, authenticated, public;
REVOKE EXECUTE ON FUNCTION public.reserve_tenant_storage_object(text,uuid,uuid,text,text,text,text,text,text,bigint,uuid) FROM anon, authenticated, public;
REVOKE EXECUTE ON FUNCTION public.finalize_tenant_storage_reservation(uuid,bigint,bigint) FROM anon, authenticated, public;
REVOKE EXECUTE ON FUNCTION public.release_tenant_storage_reservation(uuid,bigint) FROM anon, authenticated, public;
GRANT EXECUTE ON FUNCTION public.reserve_tenant_storage_object(text,uuid,uuid,text,text,text,text,text,text,bigint,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.finalize_tenant_storage_reservation(uuid,bigint,bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public.release_tenant_storage_reservation(uuid,bigint) TO service_role;
