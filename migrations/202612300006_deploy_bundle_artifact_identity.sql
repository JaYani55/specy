-- A producer may resubmit the same Worker bundle with a corrected review
-- source or a new compile receipt. Each immutable attestation is identified by
-- the complete artifact tuple; the idempotency-key uniqueness remains unchanged.
ALTER TABLE public.project_bundles
  DROP CONSTRAINT IF EXISTS project_bundles_target_id_bundle_hash_key;

CREATE UNIQUE INDEX IF NOT EXISTS project_bundles_artifact_identity_key
  ON public.project_bundles (target_id, bundle_hash, source_hash, receipt_hash);
