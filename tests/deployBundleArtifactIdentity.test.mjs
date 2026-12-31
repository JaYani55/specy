import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { MIGRATION_ORDER_CORE } from '../scripts/lib/migration-order.mjs';

test('bundle uniqueness covers the complete reviewed artifact identity', async () => {
  const sql = await readFile(new URL('../migrations/202612300006_deploy_bundle_artifact_identity.sql', import.meta.url), 'utf8');
  assert.match(sql, /DROP CONSTRAINT IF EXISTS project_bundles_target_id_bundle_hash_key/);
  assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS project_bundles_artifact_identity_key/);
  assert.match(sql, /\(target_id, bundle_hash, source_hash, receipt_hash\)/);
  const migration = MIGRATION_ORDER_CORE.indexOf('202612300006_deploy_bundle_artifact_identity.sql');
  assert.ok(migration > MIGRATION_ORDER_CORE.indexOf('202612290001_trusted_worker_deploy.sql'));
  assert.ok(migration < MIGRATION_ORDER_CORE.indexOf('202610120001_repair_catalogue_product_aggregate_rpcs.sql'));
});
