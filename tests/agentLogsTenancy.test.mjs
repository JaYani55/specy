/**
 * Static contract tests for agent-logs tenancy (specs/changes/
 * 2026-12-20-agent-logs-tenancy.md, migration
 * 202612200004_agent_logs_tenancy.sql).
 *
 * Wiring contracts that no runtime harness covers without a live database:
 * the migration's tenant attribution + workspace-scoped RLS, the middleware's
 * attribution chain (schema tenant → caller's current_tenant_id), and the
 * route/UI role gates. The live-DB RLS matrix (super-admin / tenant member /
 * support / unattributed) remains a manual fixture.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MIGRATION_ORDER_CORE } from '../scripts/lib/migration-order.mjs';

const ROOT = join(import.meta.dirname, '..');
const MIGRATION = '202612200004_agent_logs_tenancy.sql';

const readMigration = () => readFile(join(ROOT, 'migrations', MIGRATION), 'utf8');
const readFileAt = (path) => readFile(join(ROOT, path), 'utf8');

test('tenancy migration is registered above the repair-RPC tail', async () => {
  const index = MIGRATION_ORDER_CORE.indexOf(MIGRATION);
  assert.ok(index > 0, 'tenancy migration must be registered in MIGRATION_ORDER_CORE');
  assert.equal(
    MIGRATION_ORDER_CORE[MIGRATION_ORDER_CORE.length - 1],
    '202610120001_repair_catalogue_product_aggregate_rpcs.sql',
    'repair-RPC tail must stay last',
  );
  assert.ok(
    index < MIGRATION_ORDER_CORE.indexOf('202610120001_repair_catalogue_product_aggregate_rpcs.sql'),
    'tenancy migration must run before the repair-RPC tail',
  );
});

test('migration attributes tenant_id and gates reads behind the support claim', async () => {
  const sql = await readMigration();

  // Column + index exist and are idempotent.
  assert.match(sql, /add column if not exists tenant_id uuid null references public\.tenants\(id\)/);
  assert.match(sql, /create index if not exists idx_agent_logs_tenant_created_at/);

  // Backfill priority: schema_id → api_slug → slug → user default workspace.
  assert.match(sql, /where al\.tenant_id is null\s+and al\.schema_id = ps\.id/);
  assert.match(sql, /and ps\.api_slug = al\.schema_slug/);
  assert.match(sql, /where ps\.slug = al\.schema_slug/);
  assert.match(sql, /public\.default_tenant_for_user\(al\.user_id\)/);

  // Old read policies are dropped, replaced by one union policy that requires
  // the support claim (paid tier) — workspace membership alone never grants
  // log visibility.
  assert.match(sql, /drop policy if exists "super_admin_select_agent_logs"/);
  assert.match(sql, /drop policy if exists "support_select_agent_logs"/);
  assert.match(sql, /create policy "support_claim_select_agent_logs"/);
  const policyMatch = sql.match(/create policy "support_claim_select_agent_logs"[\s\S]*?using \(([\s\S]*?)\n  \);/);
  assert.ok(policyMatch, 'select policy body must be parseable');
  const policyBody = policyMatch[1];
  assert.match(policyBody, /public\.is_super_admin\(\)/);
  assert.match(policyBody, /public\.is_support\(\)\s+and user_id = auth\.uid\(\)/);
  assert.doesNotMatch(policyBody, /is_tenant_member/, 'tenant membership must not grant log visibility');

  // Delete policies (super-admin any, support own) stay in place — the
  // migration must not weaken them.
  assert.doesNotMatch(sql, /drop policy if exists "super_admin_delete_agent_logs"/);
  assert.doesNotMatch(sql, /drop policy if exists "support_delete_agent_logs"/);
  assert.doesNotMatch(sql, /create policy "[a-z_]*delete/);
});

test('agentLogger middleware writes tenant attribution per row', async () => {
  const source = await readFileAt('api/middleware/agentLogger.ts');

  // Schema lookup fetches the owning tenant alongside the id.
  assert.match(source, /\.select\('id, tenant_id'\)/);
  assert.match(source, /resolveSchemaAttribution/);

  // Non-schema requests fall back to the verified caller's workspace via the
  // same DB helper the content tables use for their tenant_id defaults.
  assert.match(source, /client\.rpc\('current_tenant_id'\)/);
  assert.match(
    source,
    /if \(!tenantId && userId && verifiedToken\) \{\s+tenantId = await resolveUserTenantId/,
    'user-tenant fallback must run after schema attribution',
  );

  // The buffered row carries tenant_id.
  assert.match(source, /tenant_id: string \| null;/);
  assert.match(source, /tenant_id: tenantId,/);
});

test('log routes: every endpoint requires the support or super-admin claim', async () => {
  const source = await readFileAt('api/routes/logs.ts');

  // Logging is a paid-tier feature — list/stats/download reject other roles
  // with a clean 403 instead of an empty RLS result.
  const statsIndex = source.indexOf("logs.get('/stats'");
  const downloadIndex = source.indexOf("logs.get('/download'");
  const listIndex = source.indexOf("logs.get('/',");
  assert.ok(listIndex > 0 && statsIndex > 0 && downloadIndex > 0);
  for (const index of [listIndex, statsIndex, downloadIndex]) {
    const gate = source.slice(index, index + 200);
    assert.match(gate, /requireAnyJwtRole\(c, \['support', 'super-admin'\]\)/);
    assert.doesNotMatch(gate, /requireAuthSession\(c\)/, 'read endpoint must not be open to any session');
  }

  // Destructive endpoints keep the same gate.
  const deleteMatches = [...source.matchAll(/logs\.delete\(/g)];
  assert.equal(deleteMatches.length, 2, 'both delete endpoints must remain');
  for (const match of deleteMatches) {
    const gate = source.slice(match.index, match.index + 200);
    assert.match(gate, /requireAnyJwtRole\(c, \['support', 'super-admin'\]\)/);
  }
});

test('AgentLogs UI: panel and destructive actions are gated behind canManageLogging', async () => {
  const source = await readFileAt('src/components/pagebuilder/AgentLogs.tsx');

  assert.match(source, /const \{ canManageLogging \} = usePermissions\(\);/);
  assert.match(
    source,
    /if \(!canManageLogging\) return null;/,
    'the whole panel must be hidden for accounts without the paid-tier logging claim',
  );
  assert.match(
    source,
    /logs\.map\(\(log\) => \(\s*<LogRow[^>]*canDelete=\{canManageLogging\}/,
    'per-row delete must follow the logging-management permission',
  );
  assert.match(
    source,
    /\{canManageLogging && \(\s*<Dialog open=\{deleteDialogOpen\}/,
    '"clear all" must be hidden without the logging-management permission',
  );
});

test('verbosity settings only list endpoints the caller can actually reach', async () => {
  const source = await readFileAt('src/lib/apiCatalog.ts');

  // Role-restricted entries carry an exact requiredRoles set...
  assert.match(source, /requiredRoles\?: string\[\];/);
  assert.match(source, /id: 'page-domains-admin-list',[\s\S]{0,200}?requiredRoles: \['super-admin'\]/);
  assert.match(source, /id: 'config-mail-get',[\s\S]{0,300}?requiredRoles: \['super-admin'\]/);
  assert.match(source, /id: 'config-logging-put',[\s\S]{0,300}?requiredRoles: \['support', 'super-admin'\]/);

  // ...and the agentLogger verbosity list filters on it.
  const fn = source.match(/export function getAgentLoggerEndpoints[\s\S]*?\n\}/);
  assert.ok(fn, 'getAgentLoggerEndpoints must be parseable');
  assert.match(fn[0], /requiredRoles\.some\(\(role\) => userRoles\?\.includes\(role\)\)/);
});
