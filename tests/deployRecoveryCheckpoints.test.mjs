import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { MIGRATION_ORDER_CORE } from '../scripts/lib/migration-order.mjs';

// Cross-file wiring contract: recovery must remain generation-fenced in SQL,
// while the dispatcher/provider behavior tests cover the runtime state machine.
test('recovery checkpoint migration preserves evidence and resumes deploying', async () => {
  const sql = await readFile(new URL('../migrations/202612300007_deploy_recovery_checkpoints.sql', import.meta.url), 'utf8');
  assert.equal((sql.match(/execution\.status NOT IN \('deploying','reconciliation_required'\)/g) ?? []).length, 2);
  assert.match(sql, /execution\.generation <>/);
  assert.match(sql, /new_status IN \('started','succeeded'\)/);
  assert.match(sql, /SET status = 'deploying', reason = NULL, finished_at = NULL/);
  assert.match(sql, /Checkpoint evidence does not match the confirmation/);
  const migration = MIGRATION_ORDER_CORE.indexOf('202612300007_deploy_recovery_checkpoints.sql');
  assert.ok(migration > MIGRATION_ORDER_CORE.indexOf('202612300006_deploy_bundle_artifact_identity.sql'));
  assert.ok(migration < MIGRATION_ORDER_CORE.indexOf('202610120001_repair_catalogue_product_aggregate_rpcs.sql'));
});

test('checkpoint conflict migration preserves new evidence with a fresh attempt', async () => {
  const sql = await readFile(new URL('../migrations/202612300008_deploy_checkpoint_evidence_conflicts.sql', import.meta.url), 'utf8');
  assert.match(sql, /ON CONFLICT \(execution_id, generation, step_key, step_attempt\) DO NOTHING/);
  assert.match(sql, /checkpoint_row\.provider_operation_id IS NOT DISTINCT FROM/);
  assert.match(sql, /COALESCE\(MAX\(step_attempt\), 0\) \+ 1/);
  assert.match(sql, /checkpoint_conflict/);
  const migration = MIGRATION_ORDER_CORE.indexOf('202612300008_deploy_checkpoint_evidence_conflicts.sql');
  assert.ok(migration > MIGRATION_ORDER_CORE.indexOf('202612300007_deploy_recovery_checkpoints.sql'));
  assert.ok(migration < MIGRATION_ORDER_CORE.indexOf('202610120001_repair_catalogue_product_aggregate_rpcs.sql'));
});
