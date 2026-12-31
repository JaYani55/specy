import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { MIGRATION_ORDER_CORE } from '../scripts/lib/migration-order.mjs';

const migrationPath = new URL('../migrations/202612300005_deploy_execution_review_window.sql', import.meta.url);

test('deployment execution RPC reads the DTO review-window key', async () => {
  const sql = await readFile(migrationPath, 'utf8');
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.create_deploy_execution/);
  assert.equal((sql.match(/p_execution->>'requestValidUntil'/g) ?? []).length, 2);
  assert.equal(sql.includes("p_execution->>'authorization_valid_until'"), false);
  assert.match(sql, /target_baseline_hash, idempotency_key, authorization_valid_until/);
});

test('review-window repair is ordered before the catalogue repair tail', () => {
  const repair = MIGRATION_ORDER_CORE.indexOf('202612300005_deploy_execution_review_window.sql');
  assert.ok(repair > MIGRATION_ORDER_CORE.indexOf('202612290001_trusted_worker_deploy.sql'));
  assert.ok(repair < MIGRATION_ORDER_CORE.indexOf('202610120001_repair_catalogue_product_aggregate_rpcs.sql'));
});
