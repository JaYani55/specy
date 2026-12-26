import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

import { MIGRATION_ORDER_CORE } from '../scripts/lib/migration-order.mjs';

const coreSql = readFileSync('migrations/202612260001_project_resource_bindings.sql', 'utf8');
const pluginSql = readFileSync('plugins/pluradash/migrations/040_project_bindings.sql', 'utf8');
const pluginDownSql = readFileSync('plugins/pluradash/migrations/down/040_project_bindings.sql', 'utf8');

// Cross-file wiring contracts for SQL behavior that requires a live Postgres
// harness. These complement (not replace) the PAT-gated postgres-tests.
test('core migration is registered above the catalogue repair tail', () => {
  const index = MIGRATION_ORDER_CORE.indexOf('202612260001_project_resource_bindings.sql');
  const repair = MIGRATION_ORDER_CORE.indexOf('202610120001_repair_catalogue_product_aggregate_rpcs.sql');
  assert.ok(index >= 0 && repair >= 0 && index < repair);
});

test('live handle and exclusive-resource uniqueness are partial and detach-aware', () => {
  assert.match(coreSql, /ux_project_bindings_active_handle[\s\S]*?WHERE status <> 'detached'/);
  assert.match(coreSql, /ux_project_bindings_exclusive_resource[\s\S]*?WHERE provider_resource_id IS NOT NULL[\s\S]*?status <> 'detached'/);
  assert.doesNotMatch(coreSql, /UNIQUE \(tenant_id, project_key, handle\)/);
});

test('status RPC enforces detached terminality, generations, modes and service-role only execution', () => {
  assert.match(coreSql, /CREATE OR REPLACE FUNCTION public\.sync_project_binding_provider_status/);
  assert.match(coreSql, /AND status <> 'detached'/);
  assert.match(coreSql, /IF p_generation < v_row\.provider_evidence_generation THEN[\s\S]*?RETURN 'stale'/);
  assert.match(coreSql, /p_mode = 'explicit_verify' AND p_status = 'detached'/);
  assert.match(coreSql, /p_actor_kind, p_actor_user_id/);
  assert.match(coreSql, /REVOKE EXECUTE ON FUNCTION public\.sync_project_binding_provider_status[\s\S]*?FROM anon, authenticated, public/);
  assert.match(coreSql, /GRANT EXECUTE ON FUNCTION public\.sync_project_binding_provider_status[\s\S]*?TO service_role/);
  assert.match(coreSql, /CASE WHEN p_mode = 'explicit_verify' THEN 'verify' ELSE 'provider_sync' END/);
});

test('all four binding tables enable RLS without adding direct policies', () => {
  for (const table of ['project_bindings', 'project_deploy_targets', 'binding_provider_health', 'project_binding_audit_log']) {
    assert.match(coreSql, new RegExp(`ALTER TABLE public\\.${table} ENABLE ROW LEVEL SECURITY`));
  }
  assert.doesNotMatch(coreSql, /CREATE POLICY/);
});

test('plugin lifecycle uses generation columns and Core RPCs rather than direct Core DML', () => {
  assert.match(pluginSql, /ADD COLUMN IF NOT EXISTS sync_generation/);
  assert.match(pluginSql, /ADD COLUMN IF NOT EXISTS ready_generation/);
  assert.match(pluginSql, /public\.sync_project_binding_provider_status/);
  assert.match(pluginSql, /pluradash\.begin_edge_db_verification/);
  assert.doesNotMatch(pluginSql, /(?:INSERT INTO|UPDATE|DELETE FROM)\s+public\.(?:project_bindings|project_binding_audit_log)/i);
  assert.doesNotMatch(pluginSql, /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+public\./i);
});

test('new Core binding modules contain no vendor implementation or PluraDash keys', () => {
  const files = [
    'api/lib/bindingCompiler.ts',
    'api/lib/bindingHooks.ts',
    'api/lib/bindingProviderValidation.ts',
    'api/lib/bindingService.ts',
    'api/lib/bindingTypes.ts',
    'api/lib/bindingValidation.ts',
    'api/lib/deployTargetHooks.ts',
    'api/routes/adminBindings.ts',
  ];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    assert.doesNotMatch(source, /pluradash\./i, file);
    assert.doesNotMatch(source, /https:\/\/api\.cloudflare\.com/i, file);
    assert.doesNotMatch(source, /@octokit\//i, file);
  }
});

test('plugin downmigration guards live teardown before detach and removes its own objects', () => {
  const guard = pluginDownSql.indexOf('PluraDash uninstall requires explicit Edge-DB teardown');
  const detach = pluginDownSql.indexOf('public.detach_project_bindings_by_provider');
  assert.ok(guard >= 0 && detach >= 0 && guard < detach);
  assert.match(pluginDownSql, /DROP FUNCTION IF EXISTS pluradash\.begin_edge_db_operation/);
  assert.match(pluginDownSql, /DROP COLUMN IF EXISTS ready_generation/);
  assert.match(pluginDownSql, /DROP COLUMN IF EXISTS sync_generation/);
  assert.doesNotMatch(pluginDownSql, /(?:INSERT INTO|UPDATE|DELETE FROM)\s+public\.(?:project_bindings|project_binding_audit_log)/i);
});
