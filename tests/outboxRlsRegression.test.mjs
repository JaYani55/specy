import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

// Wiring contract: outbox has SELECT-only RLS policies, so every producer must
// run as its owner. Direct user writes/drains stay revoked; ALTER FUNCTION
// preserves the latest project-aware bodies instead of replacing them.
test('outbox and storage trigger RLS correction preserves latest bodies and least privilege', async () => {
  const [fix, order, projectScope, sharedStorage, notify] = await Promise.all([
    read('migrations/202612300003_outbox_trigger_rls_fix.sql'),
    read('scripts/lib/migration-order.mjs'),
    read('migrations/202612270004_project_edge_sync_scope.sql'),
    read('migrations/202609030001_tenant_storage_shared_apps_scope.sql'),
    read('migrations/202612230001_edge_sync_webhook_dispatch.sql'),
  ]);

  for (const name of [
    'edge_sync_entity_event',
    'edge_sync_grant_event',
    'edge_sync_schema_event',
    'edge_sync_policy_event',
    'edge_sync_sub_tenant_purge_event',
    'sync_tenant_storage_allocation_usage',
  ]) {
    assert.match(fix, new RegExp(`ALTER FUNCTION public\\.${name}\\([^)]*\\) SECURITY DEFINER;`), name);
    assert.match(fix, new RegExp(`ALTER FUNCTION public\\.${name}\\([^)]*\\) SET search_path = public, pg_temp;`), name);
  }

  for (const name of ['claim_edge_sync_outbox', 'mark_edge_sync_outbox_sent']) {
    assert.match(fix, new RegExp(`ALTER FUNCTION public\\.${name}\\([^)]*\\) SECURITY INVOKER;`), name);
    assert.match(fix, new RegExp(`REVOKE ALL ON FUNCTION public\\.${name}\\([^)]*\\) FROM PUBLIC, anon, authenticated;`), name);
    assert.match(fix, new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${name}\\([^)]*\\) TO service_role;`), name);
  }

  assert.match(fix, /REVOKE INSERT, UPDATE, DELETE ON TABLE public\.edge_sync_outbox FROM anon, authenticated;/);
  assert.doesNotMatch(fix, /create\s+policy[\s\S]*?for\s+insert/i);
  assert.doesNotMatch(fix, /CREATE OR REPLACE FUNCTION public\.edge_sync_entity_event/i);
  assert.match(projectScope, /OLD\.project_id IS DISTINCT FROM NEW\.project_id/);
  assert.match(projectScope, /to_jsonb\(v_row\)->>'version'/);
  assert.match(projectScope, /'projectId', OLD\.project_id::text/);
  assert.match(projectScope, /'projectId', v_row\.project_id::text/);
  assert.match(sharedStorage, /CREATE OR REPLACE FUNCTION public\.sync_tenant_storage_allocation_usage\(\)[\s\S]*?RETURN NEW;[\s\S]*?END;\s*\$\$;/);
  assert.match(notify, /create or replace function public\.edge_sync_outbox_notify\(\)[\s\S]*?security definer/i);
  assert.doesNotMatch(fix, /ALTER FUNCTION public\.edge_sync_outbox_notify/);
  assert.doesNotMatch(fix, /ALTER FUNCTION public\.bump_product_version_after_page_update/);
  assert.doesNotMatch(fix, /ALTER FUNCTION public\.delete_event_page_after_event_delete/);

  const correction = order.indexOf('202612300003_outbox_trigger_rls_fix.sql');
  assert.ok(correction > order.indexOf('202612300001_project_control_center.sql'));
  assert.ok(correction < order.indexOf('202610120001_repair_catalogue_product_aggregate_rpcs.sql'));
});

test('intentionally caller-scoped product functions are not broadened by the RLS fix', async () => {
  const fix = await read('migrations/202612300003_outbox_trigger_rls_fix.sql');
  // These functions deliberately enforce the caller's product/page permissions.
  // The correction must not turn them into definer-security write primitives.
  assert.doesNotMatch(fix, /ALTER FUNCTION public\.(?:bump_product_version_after_page_update|delete_event_page_after_event_delete)/);
  assert.match(fix, /Product\/event functions marked SECURITY INVOKER are[\s\S]*?intentionally unchanged/);
});
