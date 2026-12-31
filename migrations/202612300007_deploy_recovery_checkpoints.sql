-- Allow generation-fenced recovery checkpoints and confirmation while an
-- execution is reconciliation_required. A started/succeeded recovery checkpoint
-- moves the execution back to deploying; evidence requirements are unchanged.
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
  IF execution.status NOT IN ('deploying','reconciliation_required') THEN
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
    ELSIF execution.status = 'reconciliation_required' AND new_status IN ('started','succeeded') THEN
      UPDATE public.project_deploy_executions
      SET status = 'deploying', reason = NULL, finished_at = NULL, updated_at = now()
      WHERE id = execution.id;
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
  IF execution.status NOT IN ('deploying','reconciliation_required') THEN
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
