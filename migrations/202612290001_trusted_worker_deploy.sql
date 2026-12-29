-- 202612290001_trusted_worker_deploy.sql
-- Generic deploy-target aliases, compilation receipts, bundles, executions,
-- checkpoints, engine receipts and durable outbox. Provider-agnostic and idempotent.
-- No `requested` state and no provider-specific policy constants are defined here.

-- ─── Generic public alias registry ──────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.deploy_target_aliases (
  public_alias             text PRIMARY KEY CHECK (public_alias ~ '^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$'),
  provider_key             text NOT NULL UNIQUE CHECK (provider_key ~ '^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9_.-]*$'),
  owner_plugin_id          text NOT NULL CHECK (char_length(owner_plugin_id) BETWEEN 1 AND 80),
  display_name             text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 160),
  contract_version         integer NOT NULL CHECK (contract_version > 0),
  cli_protocol_version     integer NOT NULL CHECK (cli_protocol_version > 0),
  target_baseline_hash     text NOT NULL CHECK (target_baseline_hash ~ '^[0-9a-f]{64}$'),
  authorization_policy_key text NOT NULL CHECK (char_length(authorization_policy_key) BETWEEN 1 AND 100),
  approval_policy_key      text NOT NULL CHECK (char_length(approval_policy_key) BETWEEN 1 AND 100),
  execution_engine         jsonb NOT NULL CHECK (jsonb_typeof(execution_engine) = 'object'),
  capabilities             jsonb NOT NULL CHECK (jsonb_typeof(capabilities) = 'object'),
  active                   boolean NOT NULL DEFAULT true,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION public.register_deploy_target_alias(p_alias jsonb)
RETURNS public.deploy_target_aliases
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  existing public.deploy_target_aliases%ROWTYPE;
  result public.deploy_target_aliases%ROWTYPE;
BEGIN
  SELECT * INTO existing FROM public.deploy_target_aliases WHERE public_alias = p_alias->>'publicAlias';
  IF FOUND THEN
    IF existing.owner_plugin_id <> p_alias->>'ownerPluginId' OR existing.provider_key <> p_alias->>'providerKey' THEN
      PERFORM public.deploy_fail('alias_collision', 'Public alias is already owned by another provider.');
    END IF;
    IF existing.target_baseline_hash <> p_alias->>'targetBaselineHash' THEN
      PERFORM public.deploy_fail('target_drift', 'Alias baseline changed; register a new version explicitly.');
    END IF;
    UPDATE public.deploy_target_aliases SET
      display_name = p_alias->>'displayName',
      contract_version = (p_alias->>'contractVersion')::integer,
      cli_protocol_version = (p_alias->>'cliProtocolVersion')::integer,
      authorization_policy_key = p_alias->>'authorizationPolicyKey',
      approval_policy_key = p_alias->>'approvalPolicyKey',
      execution_engine = p_alias->'executionEngine',
      capabilities = p_alias->'capabilities',
      active = COALESCE((p_alias->>'active')::boolean, true),
      updated_at = now()
    WHERE public_alias = existing.public_alias
    RETURNING * INTO result;
    RETURN result;
  END IF;
  IF EXISTS (SELECT 1 FROM public.deploy_target_aliases WHERE provider_key = p_alias->>'providerKey' AND owner_plugin_id <> p_alias->>'ownerPluginId') THEN
    PERFORM public.deploy_fail('provider_collision', 'Implementation provider is already registered by another plugin.');
  END IF;
  INSERT INTO public.deploy_target_aliases (
    public_alias, provider_key, owner_plugin_id, display_name, contract_version,
    cli_protocol_version, target_baseline_hash, authorization_policy_key,
    approval_policy_key, execution_engine, capabilities, active
  ) VALUES (
    p_alias->>'publicAlias', p_alias->>'providerKey', p_alias->>'ownerPluginId',
    p_alias->>'displayName', (p_alias->>'contractVersion')::integer,
    (p_alias->>'cliProtocolVersion')::integer, p_alias->>'targetBaselineHash',
    p_alias->>'authorizationPolicyKey', p_alias->>'approvalPolicyKey',
    p_alias->'executionEngine', p_alias->'capabilities',
    COALESCE((p_alias->>'active')::boolean, true)
  ) RETURNING * INTO result;
  RETURN result;
END;
$$;

-- ─── Immutable compilation receipts ────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.project_compilation_receipts (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES public.tenants(id) ON DELETE RESTRICT,
  project_id          uuid NOT NULL REFERENCES public.projects(id) ON DELETE RESTRICT,
  target_id           uuid NOT NULL REFERENCES public.project_deploy_targets(id) ON DELETE RESTRICT,
  target_key          text NOT NULL,
  receipt_hash        text NOT NULL UNIQUE CHECK (receipt_hash ~ '^[0-9a-f]{64}$'),
  manifest_hash       text NOT NULL CHECK (manifest_hash ~ '^[0-9a-f]{64}$'),
  scope_hash          text NOT NULL CHECK (scope_hash ~ '^[0-9a-f]{64}$'),
  target_baseline_hash text NOT NULL CHECK (target_baseline_hash ~ '^[0-9a-f]{64}$'),
  package_plan_hash   text NOT NULL CHECK (package_plan_hash ~ '^[0-9a-f]{64}$'),
  receipt_json        jsonb NOT NULL CHECK (jsonb_typeof(receipt_json) = 'object'),
  created_by          uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at          timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_compilation_receipts_project
  ON public.project_compilation_receipts (project_id, created_at DESC);

-- ─── Immutable compiled bundles and review sources ─────────────────────────
CREATE TABLE IF NOT EXISTS public.project_bundles (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL REFERENCES public.tenants(id) ON DELETE RESTRICT,
  project_id            uuid NOT NULL REFERENCES public.projects(id) ON DELETE RESTRICT,
  target_id             uuid NOT NULL REFERENCES public.project_deploy_targets(id) ON DELETE RESTRICT,
  receipt_id            uuid NOT NULL REFERENCES public.project_compilation_receipts(id) ON DELETE RESTRICT,
  storage_prefix        text NOT NULL,
  review_source_prefix  text NOT NULL,
  bundle_hash           text NOT NULL CHECK (bundle_hash ~ '^[0-9a-f]{64}$'),
  source_hash           text NOT NULL CHECK (source_hash ~ '^[0-9a-f]{64}$'),
  manifest_hash         text NOT NULL CHECK (manifest_hash ~ '^[0-9a-f]{64}$'),
  receipt_hash          text NOT NULL CHECK (receipt_hash ~ '^[0-9a-f]{64}$'),
  idempotency_key       text NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 160),
  build_manifest_hash   text NOT NULL CHECK (build_manifest_hash ~ '^[0-9a-f]{64}$'),
  build_manifest_jsonb  jsonb NOT NULL CHECK (jsonb_typeof(build_manifest_jsonb) = 'object'),
  worker_entry_path     text NOT NULL CHECK (char_length(worker_entry_path) BETWEEN 1 AND 512),
  worker_byte_size      bigint NOT NULL CHECK (worker_byte_size >= 0),
  asset_file_count      integer NOT NULL CHECK (asset_file_count >= 0),
  asset_byte_size       bigint NOT NULL CHECK (asset_byte_size >= 0),
  source_byte_size      bigint NOT NULL CHECK (source_byte_size >= 0),
  created_by            uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (target_id, bundle_hash),
  UNIQUE (target_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS ix_deploy_bundles_project
  ON public.project_bundles (project_id, created_at DESC);

-- ─── Deploy executions ─────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.project_deploy_executions (
  id                              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                       uuid NOT NULL REFERENCES public.tenants(id) ON DELETE RESTRICT,
  project_id                      uuid NOT NULL REFERENCES public.projects(id) ON DELETE RESTRICT,
  target_id                       uuid NOT NULL REFERENCES public.project_deploy_targets(id) ON DELETE RESTRICT,
  public_target_key               text NOT NULL,
  bundle_id                       uuid NOT NULL REFERENCES public.project_bundles(id) ON DELETE RESTRICT,
  receipt_id                      uuid NULL REFERENCES public.project_compilation_receipts(id) ON DELETE RESTRICT,
  customer_subject                uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  generation                      bigint NOT NULL CHECK (generation > 0),
  bundle_hash                     text NOT NULL CHECK (bundle_hash ~ '^[0-9a-f]{64}$'),
  source_hash                     text NOT NULL CHECK (source_hash ~ '^[0-9a-f]{64}$'),
  receipt_hash                    text NOT NULL CHECK (receipt_hash ~ '^[0-9a-f]{64}$'),
  target_baseline_hash            text NOT NULL CHECK (target_baseline_hash ~ '^[0-9a-f]{64}$'),
  idempotency_key                 text NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 160),
  authorization_valid_until       timestamptz NOT NULL,
  authorization_session_expires_at timestamptz NULL,
  status                          text NOT NULL CHECK (status IN ('awaiting_approval','deploying','succeeded','failed','rejected','cancelled','reconciliation_required')),
  authorization_policy_key        text NOT NULL,
  authorization_verified_at       timestamptz NOT NULL DEFAULT now(),
  authorization_evidence_hash     text NOT NULL CHECK (authorization_evidence_hash ~ '^[0-9a-f]{64}$'),
  approval_policy_key             text NOT NULL,
  provider_key                    text NOT NULL,
  provider_version_id             text NULL,
  provider_operation_id           text NULL UNIQUE,
  runtime_policy_hash             text NULL CHECK (runtime_policy_hash IS NULL OR runtime_policy_hash ~ '^[0-9a-f]{64}$'),
  confirmation_level              text NULL CHECK (confirmation_level IS NULL OR confirmation_level IN ('upload-accepted','readback-verified','live-verified')),
  evidence_ref                    text NULL,
  preview_url                     text NULL,
  execution_kind                  text NOT NULL CHECK (execution_kind IN ('deploy','retry','promote','rollback')),
  parent_execution_id             uuid NULL REFERENCES public.project_deploy_executions(id) ON DELETE RESTRICT,
  attempt                         integer NOT NULL CHECK (attempt > 0),
  approved_by                     uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  approved_at                     timestamptz NULL,
  approval_note                   text NULL,
  approval_checklist_version      text NULL,
  reviewed_source_hash            text NULL CHECK (reviewed_source_hash IS NULL OR reviewed_source_hash ~ '^[0-9a-f]{64}$'),
  reviewed_bundle_hash            text NULL CHECK (reviewed_bundle_hash IS NULL OR reviewed_bundle_hash ~ '^[0-9a-f]{64}$'),
  reviewed_receipt_hash           text NULL CHECK (reviewed_receipt_hash IS NULL OR reviewed_receipt_hash ~ '^[0-9a-f]{64}$'),
  reason                          text NULL,
  created_by                      uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at                      timestamptz NOT NULL DEFAULT now(),
  started_at                      timestamptz NULL,
  finished_at                     timestamptz NULL,
  updated_at                      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (target_id, idempotency_key),
  CHECK (parent_execution_id IS NULL OR parent_execution_id <> id)
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_deploy_executions_one_active
  ON public.project_deploy_executions (target_id)
  WHERE status IN ('awaiting_approval','deploying','reconciliation_required');
CREATE INDEX IF NOT EXISTS ix_deploy_executions_project
  ON public.project_deploy_executions (project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_deploy_executions_parent
  ON public.project_deploy_executions (parent_execution_id);

-- ─── Durable outbox ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.project_deploy_outbox (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  execution_id  uuid NOT NULL REFERENCES public.project_deploy_executions(id) ON DELETE RESTRICT,
  generation    bigint NOT NULL CHECK (generation > 0),
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','published','processing','completed','failed')),
  payload       jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  created_at    timestamptz NOT NULL DEFAULT now(),
  published_at  timestamptz NULL,
  lease_expires_at timestamptz NULL,
  completed_at  timestamptz NULL,
  UNIQUE (execution_id, generation)
);

CREATE INDEX IF NOT EXISTS ix_deploy_outbox_pending
  ON public.project_deploy_outbox (status, created_at);

-- ─── Ordered engine checkpoints ────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.project_execution_checkpoints (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  execution_id          uuid NOT NULL REFERENCES public.project_deploy_executions(id) ON DELETE RESTRICT,
  generation            bigint NOT NULL CHECK (generation > 0),
  step_key              text NOT NULL CHECK (step_key ~ '^[a-z][a-z0-9-]{0,79}$'),
  step_attempt          integer NOT NULL CHECK (step_attempt > 0),
  status                text NOT NULL CHECK (status IN ('started','succeeded','failed','awaiting_reconciliation')),
  provider_version_id   text NULL,
  provider_operation_id text NULL,
  runtime_policy_hash   text NULL CHECK (runtime_policy_hash IS NULL OR runtime_policy_hash ~ '^[0-9a-f]{64}$'),
  evidence_ref          text NULL,
  confirmation_level    text NULL CHECK (confirmation_level IS NULL OR confirmation_level IN ('upload-accepted','readback-verified','live-verified')),
  safe_reason           text NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (execution_id, generation, step_key, step_attempt)
);

CREATE INDEX IF NOT EXISTS ix_execution_checkpoints_execution
  ON public.project_execution_checkpoints (execution_id, generation, created_at);

-- ─── Engine receipts (coordination data, not audit history) ────────────────
CREATE TABLE IF NOT EXISTS public.project_engine_receipts (
  execution_id  uuid NOT NULL REFERENCES public.project_deploy_executions(id) ON DELETE RESTRICT,
  generation    bigint NOT NULL CHECK (generation > 0),
  receipt_json  jsonb NOT NULL CHECK (jsonb_typeof(receipt_json) = 'object'),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (execution_id, generation)
);

-- ─── Target expansion for public aliases and confirmed deployments ─────────
ALTER TABLE public.project_deploy_targets ADD COLUMN IF NOT EXISTS public_target_key text;
ALTER TABLE public.project_deploy_targets ADD COLUMN IF NOT EXISTS provider_key text;
ALTER TABLE public.project_deploy_targets ADD COLUMN IF NOT EXISTS target_baseline_hash text;
ALTER TABLE public.project_deploy_targets ADD COLUMN IF NOT EXISTS last_confirmed_deployed_at timestamptz NULL;

UPDATE public.project_deploy_targets
SET public_target_key = deploy_target_key
WHERE public_target_key IS NULL;
UPDATE public.project_deploy_targets
SET provider_key = deploy_target_key
WHERE provider_key IS NULL;
UPDATE public.project_deploy_targets
SET target_baseline_hash = encode(digest(deploy_target_key, 'sha256'), 'hex')
WHERE target_baseline_hash IS NULL;

-- ─── Shared helpers ────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.deploy_fail(p_code text, p_message text)
RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION '[%] %', p_code, p_message USING ERRCODE = 'P0001';
END;
$$;

CREATE OR REPLACE FUNCTION public.validate_deploy_execution_parent()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  parent public.project_deploy_executions%ROWTYPE;
BEGIN
  IF NEW.execution_kind = 'deploy' THEN
    IF NEW.parent_execution_id IS NOT NULL THEN
      PERFORM public.deploy_fail('invalid_parent', 'Deploy executions cannot have a parent.');
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.parent_execution_id IS NULL THEN
    PERFORM public.deploy_fail('invalid_parent', 'Retry, promotion and rollback require a parent execution.');
  END IF;
  SELECT * INTO parent FROM public.project_deploy_executions WHERE id = NEW.parent_execution_id;
  IF NOT FOUND THEN
    PERFORM public.deploy_fail('invalid_parent', 'Parent execution was not found.');
  END IF;
  IF parent.tenant_id <> NEW.tenant_id OR parent.project_id <> NEW.project_id THEN
    PERFORM public.deploy_fail('invalid_parent', 'Parent execution belongs to another tenant or project.');
  END IF;
  IF parent.status <> 'succeeded' AND NEW.execution_kind IN ('promote','rollback') THEN
    PERFORM public.deploy_fail('invalid_parent', 'Promotion and rollback require a confirmed parent execution.');
  END IF;
  IF NEW.execution_kind = 'retry' THEN
    IF parent.target_id <> NEW.target_id THEN
      PERFORM public.deploy_fail('invalid_parent', 'Retry must use the same target.');
    END IF;
    IF NEW.attempt <> parent.attempt + 1 THEN
      PERFORM public.deploy_fail('invalid_attempt', 'Retry attempt must increment the parent attempt.');
    END IF;
  ELSIF NEW.attempt <> 1 THEN
    PERFORM public.deploy_fail('invalid_attempt', 'Promotion and rollback start at attempt 1.');
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS validate_deploy_execution_parent ON public.project_deploy_executions;
CREATE TRIGGER validate_deploy_execution_parent
  BEFORE INSERT OR UPDATE
  ON public.project_deploy_executions
  FOR EACH ROW EXECUTE FUNCTION public.validate_deploy_execution_parent();

-- ─── Receipt and bundle writes ─────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.create_compilation_receipt(p_receipt jsonb)
RETURNS public.project_compilation_receipts
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  existing public.project_compilation_receipts%ROWTYPE;
  result public.project_compilation_receipts%ROWTYPE;
BEGIN
  SELECT * INTO existing FROM public.project_compilation_receipts WHERE id = COALESCE((p_receipt->>'id')::uuid, gen_random_uuid());
  IF FOUND THEN
    IF existing.receipt_hash <> p_receipt->>'receiptHash' THEN
      PERFORM public.deploy_fail('receipt_conflict', 'Compilation receipt ID already exists with a different hash.');
    END IF;
    RETURN existing;
  END IF;
  INSERT INTO public.project_compilation_receipts (
    id, tenant_id, project_id, target_id, target_key, receipt_hash, manifest_hash,
    scope_hash, target_baseline_hash, package_plan_hash, receipt_json, created_by
  ) VALUES (
    COALESCE((p_receipt->>'id')::uuid, gen_random_uuid()),
    (p_receipt->>'tenantId')::uuid,
    (p_receipt->>'projectId')::uuid,
    (p_receipt->>'targetId')::uuid,
    p_receipt->>'targetKey',
    p_receipt->>'receiptHash',
    p_receipt->>'manifestHash',
    p_receipt->>'scopeHash',
    p_receipt->>'targetBaselineHash',
    p_receipt->>'packagePlanHash',
    COALESCE(p_receipt->'receiptJson', '{}'::jsonb),
    NULLIF(p_receipt->>'createdBy', '')::uuid
  ) RETURNING * INTO result;
  RETURN result;
END;
$$;

CREATE OR REPLACE FUNCTION public.create_deploy_bundle(p_bundle jsonb)
RETURNS public.project_bundles
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  existing public.project_bundles%ROWTYPE;
  receipt public.project_compilation_receipts%ROWTYPE;
  result public.project_bundles%ROWTYPE;
BEGIN
  SELECT * INTO existing FROM public.project_bundles WHERE id = COALESCE((p_bundle->>'id')::uuid, gen_random_uuid());
  IF NOT FOUND THEN
    SELECT * INTO existing FROM public.project_bundles
    WHERE target_id = (p_bundle->>'targetId')::uuid AND idempotency_key = p_bundle->>'idempotencyKey';
  END IF;
  IF FOUND THEN
    IF existing.bundle_hash <> p_bundle->>'bundleHash' OR existing.source_hash <> p_bundle->>'sourceHash' THEN
      PERFORM public.deploy_fail('bundle_conflict', 'Bundle ID already exists with different content hashes.');
    END IF;
    RETURN existing;
  END IF;
  SELECT * INTO receipt FROM public.project_compilation_receipts WHERE id = (p_bundle->>'receiptId')::uuid;
  IF NOT FOUND THEN
    PERFORM public.deploy_fail('receipt_missing', 'Compilation receipt was not found.');
  END IF;
  IF receipt.tenant_id <> (p_bundle->>'tenantId')::uuid OR receipt.project_id <> (p_bundle->>'projectId')::uuid OR receipt.target_id <> (p_bundle->>'targetId')::uuid THEN
    PERFORM public.deploy_fail('receipt_mismatch', 'Bundle and receipt tenant, project, or target do not match.');
  END IF;
  IF receipt.receipt_hash <> p_bundle->>'receiptHash' OR receipt.manifest_hash <> p_bundle->>'manifestHash' THEN
    PERFORM public.deploy_fail('receipt_mismatch', 'Bundle and receipt hashes do not match.');
  END IF;
  INSERT INTO public.project_bundles (
    id, tenant_id, project_id, target_id, receipt_id, storage_prefix, review_source_prefix,
    bundle_hash, source_hash, manifest_hash, receipt_hash, idempotency_key, build_manifest_hash,
    build_manifest_jsonb, worker_entry_path, worker_byte_size, asset_file_count,
    asset_byte_size, source_byte_size, created_by
  ) VALUES (
    COALESCE((p_bundle->>'id')::uuid, gen_random_uuid()),
    (p_bundle->>'tenantId')::uuid,
    (p_bundle->>'projectId')::uuid,
    (p_bundle->>'targetId')::uuid,
    (p_bundle->>'receiptId')::uuid,
    p_bundle->>'storagePrefix',
    p_bundle->>'reviewSourcePrefix',
    p_bundle->>'bundleHash',
    p_bundle->>'sourceHash',
    p_bundle->>'manifestHash',
    p_bundle->>'receiptHash',
    p_bundle->>'idempotencyKey',
    p_bundle->>'buildManifestHash',
    COALESCE(p_bundle->'buildManifest', '{}'::jsonb),
    p_bundle->>'workerEntryPath',
    COALESCE((p_bundle->>'workerByteSize')::bigint, 0),
    COALESCE((p_bundle->>'assetFileCount')::integer, 0),
    COALESCE((p_bundle->>'assetByteSize')::bigint, 0),
    COALESCE((p_bundle->>'sourceByteSize')::bigint, 0),
    NULLIF(p_bundle->>'createdBy', '')::uuid
  ) RETURNING * INTO result;
  RETURN result;
END;
$$;

-- ─── Target configuration ──────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.configure_deploy_target(p_target jsonb)
RETURNS public.project_deploy_targets
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  alias public.deploy_target_aliases%ROWTYPE;
  project public.projects%ROWTYPE;
  existing public.project_deploy_targets%ROWTYPE;
  result public.project_deploy_targets%ROWTYPE;
  target_id uuid := COALESCE((p_target->>'id')::uuid, gen_random_uuid());
BEGIN
  SELECT * INTO alias FROM public.deploy_target_aliases WHERE public_alias = p_target->>'publicTargetKey' AND active = true;
  IF NOT FOUND THEN
    PERFORM public.deploy_fail('unknown_deploy_target', 'Public deploy-target alias is not registered or is inactive.');
  END IF;
  IF alias.provider_key <> p_target->>'providerKey' THEN
    PERFORM public.deploy_fail('provider_mismatch', 'Target provider does not match the public alias registration.');
  END IF;
  IF p_target->>'targetBaselineHash' IS NOT NULL AND p_target->>'targetBaselineHash' <> alias.target_baseline_hash THEN
    PERFORM public.deploy_fail('target_drift', 'Target baseline does not match the provider registration version.');
  END IF;
  SELECT * INTO project FROM public.projects WHERE id = (p_target->>'projectId')::uuid;
  IF NOT FOUND OR project.tenant_id <> (p_target->>'tenantId')::uuid THEN
    PERFORM public.deploy_fail('project_mismatch', 'Project and tenant do not match.');
  END IF;
  SELECT * INTO existing FROM public.project_deploy_targets
  WHERE tenant_id = project.tenant_id AND project_key = COALESCE(project.legacy_key, project.id::text) AND deploy_target_key = alias.provider_key;
  IF FOUND THEN
    target_id := existing.id;
    IF p_target->>'expectedBaselineHash' IS NULL THEN
      PERFORM public.deploy_fail('baseline_required', 'expectedBaselineHash is required when reconfiguring a target.');
    END IF;
    IF existing.target_baseline_hash <> p_target->>'expectedBaselineHash' THEN
      PERFORM public.deploy_fail('target_drift', 'Target baseline changed before configuration.');
    END IF;
  END IF;
  IF COALESCE((p_target->>'isDefault')::boolean, false) THEN
    UPDATE public.project_deploy_targets SET is_default = false, updated_at = now()
    WHERE tenant_id = project.tenant_id AND project_key = COALESCE(project.legacy_key, project.id::text) AND id <> target_id;
  END IF;
  INSERT INTO public.project_deploy_targets (
    id, tenant_id, project_key, project_id, deploy_target_key, public_target_key,
    provider_key, target_config, target_baseline_hash, is_default, status, created_at, updated_at
  ) VALUES (
    target_id, project.tenant_id, COALESCE(project.legacy_key, project.id::text), project.id,
    alias.provider_key, alias.public_alias, alias.provider_key,
    COALESCE(p_target->'targetConfig', '{}'::jsonb),
    alias.target_baseline_hash,
    COALESCE((p_target->>'isDefault')::boolean, false),
    COALESCE(p_target->>'status', 'pending'), now(), now()
  )
  ON CONFLICT (id) DO UPDATE SET
    public_target_key = EXCLUDED.public_target_key,
    provider_key = EXCLUDED.provider_key,
    target_config = EXCLUDED.target_config,
    target_baseline_hash = EXCLUDED.target_baseline_hash,
    is_default = EXCLUDED.is_default,
    status = EXCLUDED.status,
    updated_at = now()
  RETURNING * INTO result;
  RETURN result;
END;
$$;

-- ─── Atomic execution insertion (no `requested` state) ─────────────────────
CREATE OR REPLACE FUNCTION public.create_deploy_execution(p_execution jsonb)
RETURNS public.project_deploy_executions
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  alias public.deploy_target_aliases%ROWTYPE;
  bundle public.project_bundles%ROWTYPE;
  target public.project_deploy_targets%ROWTYPE;
  existing public.project_deploy_executions%ROWTYPE;
  result public.project_deploy_executions%ROWTYPE;
  new_status text := p_execution->>'status';
BEGIN
  IF new_status IS NULL OR new_status NOT IN ('awaiting_approval','deploying') THEN
    PERFORM public.deploy_fail('invalid_execution_state', 'Execution must be inserted directly into awaiting_approval or deploying.');
  END IF;
  IF COALESCE((p_execution->>'generation')::bigint, 0) < 1 OR COALESCE((p_execution->>'attempt')::integer, 0) < 1 THEN
    PERFORM public.deploy_fail('invalid_generation', 'Generation and attempt must be positive.');
  END IF;
  IF (p_execution->>'authorization_valid_until')::timestamptz <= now() THEN
    PERFORM public.deploy_fail('authorization_review_expired', 'The deployment request review window is already expired.');
  END IF;
  SELECT * INTO alias FROM public.deploy_target_aliases WHERE public_alias = p_execution->>'publicTargetKey' AND active = true;
  IF NOT FOUND OR alias.provider_key <> p_execution->>'providerKey' THEN
    PERFORM public.deploy_fail('target_drift', 'Execution provider does not match the active alias registration.');
  END IF;
  SELECT * INTO bundle FROM public.project_bundles WHERE id = (p_execution->>'bundleRef')::uuid;
  IF NOT FOUND THEN
    PERFORM public.deploy_fail('bundle_missing', 'Deployment bundle was not found.');
  END IF;
  SELECT * INTO target FROM public.project_deploy_targets WHERE id = bundle.target_id;
  IF target.public_target_key <> p_execution->>'publicTargetKey' OR target.provider_key <> p_execution->>'providerKey' THEN
    PERFORM public.deploy_fail('target_drift', 'Bundle target and execution target do not match.');
  END IF;
  IF bundle.tenant_id <> (p_execution->>'tenantId')::uuid OR bundle.project_id <> (p_execution->>'projectId')::uuid THEN
    PERFORM public.deploy_fail('tenant_mismatch', 'Execution and bundle tenant or project do not match.');
  END IF;
  IF bundle.bundle_hash <> p_execution->>'bundleHash' OR bundle.source_hash <> p_execution->>'sourceHash' OR bundle.receipt_hash <> p_execution->>'receiptHash' THEN
    PERFORM public.deploy_fail('receipt_mismatch', 'Execution and bundle hashes do not match.');
  END IF;
  IF target.target_baseline_hash <> p_execution->>'targetBaselineHash' OR alias.target_baseline_hash <> p_execution->>'targetBaselineHash' THEN
    PERFORM public.deploy_fail('target_drift', 'Execution target baseline is stale.');
  END IF;
  SELECT * INTO existing FROM public.project_deploy_executions
  WHERE target_id = bundle.target_id AND idempotency_key = p_execution->>'idempotencyKey';
  IF FOUND THEN
    IF existing.bundle_hash <> p_execution->>'bundleHash' OR existing.receipt_hash <> p_execution->>'receiptHash' THEN
      PERFORM public.deploy_fail('idempotency_conflict', 'Idempotency key was already used with different content.');
    END IF;
    RETURN existing;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.project_deploy_executions
    WHERE target_id = bundle.target_id AND status IN ('awaiting_approval','deploying','reconciliation_required')
  ) THEN
    PERFORM public.deploy_fail('execution_already_active', 'An active execution already exists for this target.');
  END IF;
  INSERT INTO public.project_deploy_executions (
    id, tenant_id, project_id, target_id, public_target_key, bundle_id, receipt_id,
    customer_subject, generation, bundle_hash, source_hash, receipt_hash,
    target_baseline_hash, idempotency_key, authorization_valid_until,
    authorization_session_expires_at, status, authorization_policy_key,
    authorization_verified_at, authorization_evidence_hash, approval_policy_key,
    provider_key, execution_kind, parent_execution_id, attempt, created_by
  ) VALUES (
    COALESCE((p_execution->>'executionId')::uuid, gen_random_uuid()),
    (p_execution->>'tenantId')::uuid,
    (p_execution->>'projectId')::uuid,
    bundle.target_id,
    p_execution->>'publicTargetKey',
    bundle.id,
    bundle.receipt_id,
    (p_execution->>'customerSubject')::uuid,
    (p_execution->>'generation')::bigint,
    p_execution->>'bundleHash',
    p_execution->>'sourceHash',
    p_execution->>'receiptHash',
    p_execution->>'targetBaselineHash',
    p_execution->>'idempotencyKey',
    (p_execution->>'authorization_valid_until')::timestamptz,
    NULLIF(p_execution->>'authorizationSessionExpiresAt', '')::timestamptz,
    new_status,
    p_execution->>'authorizationPolicyKey',
    COALESCE((p_execution->>'authorizationVerifiedAt')::timestamptz, now()),
    p_execution->>'authorizationEvidenceHash',
    p_execution->>'approvalPolicyKey',
    p_execution->>'providerKey',
    p_execution->>'kind',
    NULLIF(p_execution->>'parentExecutionId', '')::uuid,
    (p_execution->>'attempt')::integer,
    NULLIF(p_execution->>'createdBy', '')::uuid
  ) RETURNING * INTO result;
  IF new_status = 'deploying' THEN
    INSERT INTO public.project_deploy_outbox (execution_id, generation, payload)
    VALUES (result.id, result.generation, jsonb_build_object('executionId', result.id, 'generation', result.generation));
  END IF;
  RETURN result;
END;
$$;

-- ─── Atomic approval ───────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.approve_deploy_execution(p_execution_id uuid, p_generation bigint, p_approval jsonb)
RETURNS public.project_deploy_executions
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  execution public.project_deploy_executions%ROWTYPE;
  bundle public.project_bundles%ROWTYPE;
  result public.project_deploy_executions%ROWTYPE;
BEGIN
  SELECT * INTO execution FROM public.project_deploy_executions WHERE id = p_execution_id FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM public.deploy_fail('execution_not_found', 'Deployment execution was not found.');
  END IF;
  IF execution.generation <> p_generation THEN
    PERFORM public.deploy_fail('stale_generation', 'Approval generation is stale.');
  END IF;
  IF execution.status <> 'awaiting_approval' THEN
    PERFORM public.deploy_fail('invalid_execution_state', 'Only awaiting executions can be approved.');
  END IF;
  IF execution.authorization_valid_until <= now() THEN
    PERFORM public.deploy_fail('authorization_review_expired', 'The deployment request review window expired.');
  END IF;
  SELECT * INTO bundle FROM public.project_bundles WHERE id = execution.bundle_id;
  IF p_approval->>'reviewedSourceHash' <> bundle.source_hash
     OR p_approval->>'reviewedBundleHash' <> bundle.bundle_hash
     OR p_approval->>'reviewedReceiptHash' <> execution.receipt_hash THEN
    PERFORM public.deploy_fail('stale_review', 'Reviewed artifact hashes no longer match.');
  END IF;
  IF NULLIF(btrim(COALESCE(p_approval->>'approvalNote', '')), '') IS NULL
     OR NULLIF(btrim(COALESCE(p_approval->>'approvalChecklistVersion', '')), '') IS NULL
     OR NULLIF(p_approval->>'approvedBy', '') IS NULL THEN
    PERFORM public.deploy_fail('approval_evidence_required', 'Reviewer, note, and checklist version are required.');
  END IF;
  UPDATE public.project_deploy_executions SET
    status = 'deploying',
    generation = p_generation + 1,
    approved_by = (p_approval->>'approvedBy')::uuid,
    approved_at = now(),
    approval_note = p_approval->>'approvalNote',
    approval_checklist_version = p_approval->>'approvalChecklistVersion',
    reviewed_source_hash = p_approval->>'reviewedSourceHash',
    reviewed_bundle_hash = p_approval->>'reviewedBundleHash',
    reviewed_receipt_hash = p_approval->>'reviewedReceiptHash',
    started_at = now(),
    updated_at = now()
  WHERE id = p_execution_id RETURNING * INTO result;
  INSERT INTO public.project_deploy_outbox (execution_id, generation, payload)
  VALUES (result.id, result.generation, jsonb_build_object('executionId', result.id, 'generation', result.generation));
  RETURN result;
END;
$$;

-- ─── Ordered checkpoints and confirmation ──────────────────────────────────
CREATE OR REPLACE FUNCTION public.record_deploy_checkpoint(p_checkpoint jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  execution public.project_deploy_executions%ROWTYPE;
  new_status text := p_checkpoint->>'status';
BEGIN
  SELECT * INTO execution FROM public.project_deploy_executions WHERE id = (p_checkpoint->>'executionId')::uuid FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('accepted', false, 'safe_reason', 'execution_not_found');
  END IF;
  IF execution.generation <> (p_checkpoint->>'generation')::bigint THEN
    RETURN jsonb_build_object('accepted', false, 'safe_reason', 'stale_generation');
  END IF;
  IF execution.status <> 'deploying' THEN
    RETURN jsonb_build_object('accepted', false, 'safe_reason', 'invalid_execution_state');
  END IF;
  IF p_checkpoint->>'stepKey' !~ '^[a-z][a-z0-9-]{0,79}$' OR COALESCE((p_checkpoint->>'stepAttempt')::integer, 0) < 1 THEN
    PERFORM public.deploy_fail('invalid_checkpoint', 'Invalid checkpoint step or attempt.');
  END IF;
  INSERT INTO public.project_execution_checkpoints (
    execution_id, generation, step_key, step_attempt, status,
    provider_version_id, provider_operation_id, runtime_policy_hash,
    evidence_ref, confirmation_level, safe_reason
  ) VALUES (
    execution.id, execution.generation, p_checkpoint->>'stepKey',
    (p_checkpoint->>'stepAttempt')::integer, new_status,
    p_checkpoint->>'providerVersionId', p_checkpoint->>'providerOperationId',
    p_checkpoint->>'runtimePolicyHash', p_checkpoint->>'evidenceRef',
    p_checkpoint->>'confirmationLevel', p_checkpoint->>'safeReason'
  ) ON CONFLICT (execution_id, generation, step_key, step_attempt) DO NOTHING;
  IF FOUND THEN
    IF new_status = 'awaiting_reconciliation' THEN
      UPDATE public.project_deploy_executions SET status = 'reconciliation_required', updated_at = now() WHERE id = execution.id;
    ELSIF new_status = 'failed' THEN
      UPDATE public.project_deploy_executions SET status = 'failed', reason = p_checkpoint->>'safeReason', finished_at = now(), updated_at = now() WHERE id = execution.id;
    END IF;
  END IF;
  RETURN jsonb_build_object('accepted', true);
END;
$$;

CREATE OR REPLACE FUNCTION public.confirm_deploy_execution(p_confirmation jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  execution public.project_deploy_executions%ROWTYPE;
  result public.project_deploy_executions%ROWTYPE;
BEGIN
  SELECT * INTO execution FROM public.project_deploy_executions WHERE id = (p_confirmation->>'executionId')::uuid FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('accepted', false, 'safe_reason', 'execution_not_found');
  END IF;
  IF execution.generation <> (p_confirmation->>'generation')::bigint THEN
    RETURN jsonb_build_object('accepted', false, 'safe_reason', 'stale_generation');
  END IF;
  IF execution.status <> 'deploying' THEN
    RETURN jsonb_build_object('accepted', false, 'safe_reason', 'invalid_execution_state');
  END IF;
  IF NULLIF(p_confirmation->>'providerVersionId', '') IS NULL
     OR NULLIF(p_confirmation->>'providerOperationId', '') IS NULL
     OR NULLIF(p_confirmation->>'runtimePolicyHash', '') IS NULL
     OR NULLIF(p_confirmation->>'evidenceRef', '') IS NULL
     OR p_confirmation->>'confirmationLevel' IS NULL
     OR p_confirmation->>'confirmationLevel' NOT IN ('readback-verified','live-verified') THEN
    PERFORM public.deploy_fail('confirmation_required', 'Active-deployment readback evidence is required.');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.project_execution_checkpoints
    WHERE execution_id = execution.id
      AND generation = execution.generation
      AND provider_version_id = p_confirmation->>'providerVersionId'
      AND provider_operation_id = p_confirmation->>'providerOperationId'
      AND runtime_policy_hash = p_confirmation->>'runtimePolicyHash'
      AND confirmation_level = p_confirmation->>'confirmationLevel'
  ) THEN
    PERFORM public.deploy_fail('confirmation_required', 'Checkpoint evidence does not match the confirmation.');
  END IF;
  UPDATE public.project_deploy_executions SET
    status = 'succeeded',
    provider_version_id = p_confirmation->>'providerVersionId',
    provider_operation_id = p_confirmation->>'providerOperationId',
    runtime_policy_hash = p_confirmation->>'runtimePolicyHash',
    evidence_ref = p_confirmation->>'evidenceRef',
    confirmation_level = p_confirmation->>'confirmationLevel',
    preview_url = p_confirmation->>'previewUrl',
    finished_at = now(),
    updated_at = now()
  WHERE id = execution.id RETURNING * INTO result;
  UPDATE public.project_deploy_targets SET last_confirmed_deployed_at = now(), updated_at = now() WHERE id = result.target_id;
  UPDATE public.project_deploy_outbox SET status = 'completed', completed_at = now() WHERE execution_id = result.id AND generation = result.generation;
  RETURN jsonb_build_object('accepted', true);
END;
$$;

-- ─── Cancellation and rejection ────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.cancel_deploy_execution(p_execution_id uuid, p_generation bigint, p_reason text)
RETURNS public.project_deploy_executions
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  execution public.project_deploy_executions%ROWTYPE;
  result public.project_deploy_executions%ROWTYPE;
BEGIN
  SELECT * INTO execution FROM public.project_deploy_executions WHERE id = p_execution_id FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM public.deploy_fail('execution_not_found', 'Deployment execution was not found.');
  END IF;
  IF execution.generation <> p_generation THEN
    PERFORM public.deploy_fail('stale_generation', 'Cancellation generation is stale.');
  END IF;
  IF execution.status = 'awaiting_approval' THEN
    UPDATE public.project_deploy_executions SET status = 'cancelled', generation = generation + 1, reason = p_reason, finished_at = now(), updated_at = now()
    WHERE id = execution.id RETURNING * INTO result;
  ELSIF execution.status = 'deploying' THEN
    UPDATE public.project_deploy_executions SET status = 'reconciliation_required', generation = generation + 1, reason = p_reason, updated_at = now()
    WHERE id = execution.id RETURNING * INTO result;
  ELSE
    PERFORM public.deploy_fail('invalid_execution_state', 'Execution cannot be cancelled from its current state.');
  END IF;
  UPDATE public.project_deploy_outbox SET status = 'failed' WHERE execution_id = execution.id AND status IN ('pending','published','processing');
  RETURN result;
END;
$$;

CREATE OR REPLACE FUNCTION public.reject_deploy_execution(p_execution_id uuid, p_generation bigint, p_reason text, p_reviewer uuid)
RETURNS public.project_deploy_executions
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  result public.project_deploy_executions%ROWTYPE;
BEGIN
  UPDATE public.project_deploy_executions SET
    status = 'rejected', generation = generation + 1, reason = p_reason,
    approved_by = p_reviewer, approved_at = now(), finished_at = now(), updated_at = now()
  WHERE id = p_execution_id AND generation = p_generation AND status = 'awaiting_approval'
  RETURNING * INTO result;
  IF NOT FOUND THEN
    PERFORM public.deploy_fail('invalid_execution_state', 'Only the current awaiting execution can be rejected.');
  END IF;
  RETURN result;
END;
$$;

-- ─── Engine receipts and outbox recovery ───────────────────────────────────
CREATE OR REPLACE FUNCTION public.save_engine_receipt(p_execution_id uuid, p_generation bigint, p_receipt jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO public.project_engine_receipts (execution_id, generation, receipt_json, updated_at)
  VALUES (p_execution_id, p_generation, p_receipt, now())
  ON CONFLICT (execution_id, generation) DO UPDATE SET receipt_json = EXCLUDED.receipt_json, updated_at = now();
END;
$$;

CREATE OR REPLACE FUNCTION public.get_engine_receipt(p_execution_id uuid, p_generation bigint)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  receipt jsonb;
BEGIN
  SELECT receipt_json INTO receipt FROM public.project_engine_receipts WHERE execution_id = p_execution_id AND generation = p_generation;
  RETURN receipt;
END;
$$;

CREATE OR REPLACE FUNCTION public.list_pending_deploy_outbox()
RETURNS SETOF public.project_deploy_outbox
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  RETURN QUERY
    SELECT * FROM public.project_deploy_outbox
    WHERE status = 'pending'
       OR (status IN ('published','processing') AND lease_expires_at IS NOT NULL AND lease_expires_at <= now())
    ORDER BY created_at;
END;
$$;

CREATE OR REPLACE FUNCTION public.touch_deploy_outbox_lease(p_execution_id uuid, p_generation bigint)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.project_deploy_outbox
  SET status = 'processing', lease_expires_at = now() + interval '5 minutes'
  WHERE execution_id = p_execution_id AND generation = p_generation
    AND status IN ('pending','published','processing');
END;
$$;

CREATE OR REPLACE FUNCTION public.mark_deploy_outbox_published(p_outbox_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.project_deploy_outbox
  SET status = 'published', published_at = now(), lease_expires_at = now() + interval '5 minutes'
  WHERE id = p_outbox_id AND status IN ('pending','published','processing');
END;
$$;

CREATE OR REPLACE FUNCTION public.get_deploy_execution_context(p_execution_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  RETURN (
    SELECT jsonb_build_object(
      'execution', to_jsonb(e),
      'target', to_jsonb(t),
      'bundle', to_jsonb(b),
      'receipt', to_jsonb(r)
    )
    FROM public.project_deploy_executions e
    LEFT JOIN public.project_deploy_targets t ON t.id = e.target_id
    LEFT JOIN public.project_bundles b ON b.id = e.bundle_id
    LEFT JOIN public.project_compilation_receipts r ON r.id = b.receipt_id
    WHERE e.id = p_execution_id
  );
END;
$$;

-- ─── Updated-at triggers ───────────────────────────────────────────────────
DROP TRIGGER IF EXISTS set_deploy_target_aliases_updated_at ON public.deploy_target_aliases;
CREATE TRIGGER set_deploy_target_aliases_updated_at BEFORE UPDATE ON public.deploy_target_aliases
  FOR EACH ROW EXECUTE FUNCTION public.set_current_timestamp_updated_at();
DROP TRIGGER IF EXISTS set_deploy_executions_updated_at ON public.project_deploy_executions;
CREATE TRIGGER set_deploy_executions_updated_at BEFORE UPDATE ON public.project_deploy_executions
  FOR EACH ROW EXECUTE FUNCTION public.set_current_timestamp_updated_at();
DROP TRIGGER IF EXISTS set_engine_receipts_updated_at ON public.project_engine_receipts;
CREATE TRIGGER set_engine_receipts_updated_at BEFORE UPDATE ON public.project_engine_receipts
  FOR EACH ROW EXECUTE FUNCTION public.set_current_timestamp_updated_at();

-- ─── RLS and least-privilege RPC access ────────────────────────────────────
ALTER TABLE public.deploy_target_aliases ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.project_compilation_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.project_bundles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.project_deploy_executions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.project_deploy_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.project_execution_checkpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.project_engine_receipts ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.deploy_target_aliases FROM anon, authenticated, public;
REVOKE ALL ON TABLE public.project_compilation_receipts FROM anon, authenticated, public;
REVOKE ALL ON TABLE public.project_bundles FROM anon, authenticated, public;
REVOKE ALL ON TABLE public.project_deploy_executions FROM anon, authenticated, public;
REVOKE ALL ON TABLE public.project_deploy_outbox FROM anon, authenticated, public;
REVOKE ALL ON TABLE public.project_execution_checkpoints FROM anon, authenticated, public;
REVOKE ALL ON TABLE public.project_engine_receipts FROM anon, authenticated, public;

DO $$
DECLARE
  fn text;
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure::text
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN (
        'deploy_fail', 'validate_deploy_execution_parent', 'register_deploy_target_alias', 'create_compilation_receipt',
        'create_deploy_bundle', 'configure_deploy_target', 'create_deploy_execution',
        'approve_deploy_execution', 'record_deploy_checkpoint', 'confirm_deploy_execution',
        'cancel_deploy_execution', 'reject_deploy_execution', 'save_engine_receipt',
        'get_engine_receipt', 'list_pending_deploy_outbox', 'mark_deploy_outbox_published', 'touch_deploy_outbox_lease',
        'get_deploy_execution_context'
      )
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', fn);
  END LOOP;
END;
$$;
