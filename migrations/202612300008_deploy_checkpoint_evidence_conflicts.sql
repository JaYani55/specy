-- Preserve append-only deployment evidence when Workflow restarts reuse a
-- step attempt. Identical retries are no-ops; conflicting evidence receives a
-- new attempt instead of being silently discarded.
CREATE OR REPLACE FUNCTION public.record_deploy_checkpoint(p_checkpoint jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  execution public.project_deploy_executions%ROWTYPE;
  checkpoint_row public.project_execution_checkpoints%ROWTYPE;
  new_status text := p_checkpoint->>'status';
  effective_attempt integer := COALESCE((p_checkpoint->>'stepAttempt')::integer, 0);
  inserted boolean := false;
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
  IF p_checkpoint->>'stepKey' !~ '^[a-z][a-z0-9-]{0,79}$' OR effective_attempt < 1 THEN
    PERFORM public.deploy_fail('invalid_checkpoint', 'Invalid checkpoint step or attempt.');
  END IF;

  INSERT INTO public.project_execution_checkpoints (
    execution_id, generation, step_key, step_attempt, status,
    provider_version_id, provider_operation_id, runtime_policy_hash,
    evidence_ref, confirmation_level, safe_reason
  ) VALUES (
    execution.id, execution.generation, p_checkpoint->>'stepKey', effective_attempt, new_status,
    p_checkpoint->>'providerVersionId', p_checkpoint->>'providerOperationId',
    p_checkpoint->>'runtimePolicyHash', p_checkpoint->>'evidenceRef',
    p_checkpoint->>'confirmationLevel', p_checkpoint->>'safeReason'
  ) ON CONFLICT (execution_id, generation, step_key, step_attempt) DO NOTHING;
  inserted := FOUND;

  IF NOT inserted THEN
    SELECT * INTO checkpoint_row FROM public.project_execution_checkpoints
    WHERE execution_id = execution.id AND generation = execution.generation
      AND step_key = p_checkpoint->>'stepKey' AND step_attempt = effective_attempt;
    IF checkpoint_row.status = new_status
       AND checkpoint_row.provider_version_id IS NOT DISTINCT FROM p_checkpoint->>'providerVersionId'
       AND checkpoint_row.provider_operation_id IS NOT DISTINCT FROM p_checkpoint->>'providerOperationId'
       AND checkpoint_row.runtime_policy_hash IS NOT DISTINCT FROM p_checkpoint->>'runtimePolicyHash'
       AND checkpoint_row.evidence_ref IS NOT DISTINCT FROM p_checkpoint->>'evidenceRef'
       AND checkpoint_row.confirmation_level IS NOT DISTINCT FROM p_checkpoint->>'confirmationLevel'
       AND checkpoint_row.safe_reason IS NOT DISTINCT FROM p_checkpoint->>'safeReason' THEN
      RETURN jsonb_build_object('accepted', true);
    END IF;

    SELECT COALESCE(MAX(step_attempt), 0) + 1 INTO effective_attempt
    FROM public.project_execution_checkpoints
    WHERE execution_id = execution.id AND generation = execution.generation
      AND step_key = p_checkpoint->>'stepKey';
    INSERT INTO public.project_execution_checkpoints (
      execution_id, generation, step_key, step_attempt, status,
      provider_version_id, provider_operation_id, runtime_policy_hash,
      evidence_ref, confirmation_level, safe_reason
    ) VALUES (
      execution.id, execution.generation, p_checkpoint->>'stepKey', effective_attempt, new_status,
      p_checkpoint->>'providerVersionId', p_checkpoint->>'providerOperationId',
      p_checkpoint->>'runtimePolicyHash', p_checkpoint->>'evidenceRef',
      p_checkpoint->>'confirmationLevel', p_checkpoint->>'safeReason'
    );
    inserted := FOUND;
  END IF;

  IF NOT inserted THEN
    RETURN jsonb_build_object('accepted', false, 'safe_reason', 'checkpoint_conflict');
  END IF;
  IF new_status = 'awaiting_reconciliation' THEN
    UPDATE public.project_deploy_executions SET status = 'reconciliation_required', updated_at = now() WHERE id = execution.id;
  ELSIF new_status = 'failed' THEN
    UPDATE public.project_deploy_executions SET status = 'failed', reason = p_checkpoint->>'safeReason', finished_at = now(), updated_at = now() WHERE id = execution.id;
  ELSIF execution.status = 'reconciliation_required' AND new_status IN ('started','succeeded') THEN
    UPDATE public.project_deploy_executions
    SET status = 'deploying', reason = NULL, finished_at = NULL, updated_at = now()
    WHERE id = execution.id;
  END IF;
  RETURN jsonb_build_object('accepted', true);
END;
$$;
