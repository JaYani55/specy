-- Align the deployment execution RPC with the TypeScript DeployExecutionRecord
-- DTO. The review window is requestValidUntil; authorization_valid_until is
-- the database column, not a JSON key. This migration is idempotent.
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
  IF (p_execution->>'requestValidUntil')::timestamptz <= now() THEN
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
    (p_execution->>'requestValidUntil')::timestamptz,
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
