import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { InMemoryDeployExecutionStore } from '../api/lib/deployExecutionStore.ts';
import { MIGRATION_ORDER_CORE } from '../scripts/lib/migration-order.mjs';

const receipt = {
  id: 'receipt-1',
  tenantId: '22222222-2222-4222-8222-222222222222',
  projectId: '33333333-3333-4333-8333-333333333333',
  targetId: 'target-1',
  targetKey: 'pluracon-workers',
  receiptHash: 'a'.repeat(64),
  manifestHash: 'b'.repeat(64),
  scopeHash: 'c'.repeat(64),
  targetBaselineHash: 'a'.repeat(64),
  packagePlanHash: 'b'.repeat(64),
  receiptJson: { version: 3, runtimeConfig: { apiUrl: 'https://specy.example.com' } },
  createdBy: '44444444-4444-4444-8444-444444444444',
};

test('identical compilation retries return the original receipt', async () => {
  const store = new InMemoryDeployExecutionStore();
  await store.insertReceipt(receipt);
  const retry = await store.insertReceipt({ ...receipt, id: 'receipt-2' });
  assert.equal(retry.id, 'receipt-1');
  await assert.rejects(
    () => store.insertReceipt({ ...receipt, id: 'receipt-3', receiptJson: { version: 4 } }),
    (error) => error.code === 'receipt_conflict',
  );
  await assert.rejects(
    () => store.insertReceipt({ ...receipt, id: 'receipt-4', tenantId: '55555555-5555-4555-8555-555555555555' }),
    (error) => error.code === 'receipt_conflict',
  );
});

// Cross-file wiring contract for the live RPC; the in-memory test above covers
// identical retries and ownership/content conflicts.
test('receipt RPC serializes and verifies deterministic retries', async () => {
  const sql = await readFile(new URL('../migrations/202612300009_compilation_receipt_idempotency.sql', import.meta.url), 'utf8');
  assert.match(sql, /pg_advisory_xact_lock\(hashtext\(p_receipt->>'receiptHash'\)\)/);
  assert.match(sql, /WHERE receipt_hash = p_receipt->>'receiptHash'/);
  assert.match(sql, /existing\.receipt_json <> COALESCE\(p_receipt->'receiptJson'/);
  assert.match(sql, /existing\.tenant_id <> \(p_receipt->>'tenantId'\)::uuid/);
  const migration = MIGRATION_ORDER_CORE.indexOf('202612300009_compilation_receipt_idempotency.sql');
  assert.ok(migration > MIGRATION_ORDER_CORE.indexOf('202612300008_deploy_checkpoint_evidence_conflicts.sql'));
  assert.ok(migration < MIGRATION_ORDER_CORE.indexOf('202610120001_repair_catalogue_product_aggregate_rpcs.sql'));
});
