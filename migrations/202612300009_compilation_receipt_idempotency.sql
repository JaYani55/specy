-- Make deterministic compilation retries idempotent by receipt hash. The
-- advisory lock serializes identical compiles; content and ownership must match
-- exactly before an existing receipt is returned.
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
  PERFORM pg_advisory_xact_lock(hashtext(p_receipt->>'receiptHash'));

  SELECT * INTO existing FROM public.project_compilation_receipts
  WHERE id = COALESCE((p_receipt->>'id')::uuid, gen_random_uuid());
  IF NOT FOUND THEN
    SELECT * INTO existing FROM public.project_compilation_receipts
    WHERE receipt_hash = p_receipt->>'receiptHash';
  END IF;

  IF FOUND THEN
    IF existing.receipt_hash <> p_receipt->>'receiptHash'
       OR existing.tenant_id <> (p_receipt->>'tenantId')::uuid
       OR existing.project_id <> (p_receipt->>'projectId')::uuid
       OR existing.target_id <> (p_receipt->>'targetId')::uuid
       OR existing.target_key <> p_receipt->>'targetKey'
       OR existing.manifest_hash <> p_receipt->>'manifestHash'
       OR existing.scope_hash <> p_receipt->>'scopeHash'
       OR existing.target_baseline_hash <> p_receipt->>'targetBaselineHash'
       OR existing.package_plan_hash <> p_receipt->>'packagePlanHash'
       OR existing.receipt_json <> COALESCE(p_receipt->'receiptJson', '{}'::jsonb) THEN
      PERFORM public.deploy_fail('receipt_conflict', 'Compilation receipt content or ownership conflict.');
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
