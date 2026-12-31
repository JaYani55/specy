import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';

import { cfD1BindingProvider } from '../plugins/pluradash/api/bindings/cfD1Provider.ts';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

const edgeDb = {
  id: 'db-row',
  tenant_id: 'tenant-1',
  project_id: 'project-1',
  name: 'specy-acme',
  cf_account_id: 'account-1',
  cf_database_id: 'db-1',
  status: 'active',
  schema_version: 7,
  sync_entities: ['page', 'object'],
  enabled_features: ['pluradash.pages', 'pluradash.objects'],
  last_synced_at: '2026-12-26T09:00:00.000Z',
  last_reconciled_at: null,
  last_error: null,
  sync_generation: 5,
  ready_generation: 5,
};

const target = {
  tenantId: 'tenant-1',
  projectKey: 'project-1',
  projectId: 'project-1',
  handle: 'APP_DB',
  kind: 'sql',
  providerKey: 'pluradash.cf_d1',
  providerResourceId: 'db-row',
  config: {},
};

const bindingRow = {
  id: 'binding-1',
  tenant_id: 'tenant-1',
  project_key: 'project-1',
  project_id: 'project-1',
  handle: 'APP_DB',
  kind: 'sql',
  provider_key: 'pluradash.cf_d1',
  provider_resource_id: 'db-row',
  resource_sharing: 'exclusive',
  provider_evidence_generation: 5,
  config_json: {},
  secret_ref: null,
  status: 'ready',
  status_message: null,
  last_checked_at: null,
  last_verified_at: null,
  created_by: null,
  created_at: '2026-12-26T09:00:00.000Z',
  updated_at: '2026-12-26T09:00:00.000Z',
};

function env() {
  return {
    SUPABASE_URL: 'https://supabase.test',
    SUPABASE_PUBLISHABLE_KEY: 'pub',
    SUPABASE_SECRET_KEY: 'service-key',
    CF_ACCOUNT_ID: 'account-1',
    PUBLIC_WORKER_URL: 'https://specy.test',
    SS_PLURADASH_D1_API_TOKEN: { get: async () => 'cf-token' },
  };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

function mockBoundary(options = {}) {
  const calls = [];
  let linkedCount = options.linkedCount ?? 1;
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({ url, method: init?.method ?? 'GET' });
    if (url.includes('/rest/v1/rpc/begin_edge_db_verification')) return json(6);
    if (url.includes('/rest/v1/rpc/count_project_binding_resources')) return json(linkedCount);
    if (url.includes('/rest/v1/edge_databases')) {
      if (url.includes('tenant-2')) return json(null);
      if (url.includes('id=in.')) return json([edgeDb]);
      if (url.includes('id=eq.')) return json(edgeDb);
      return json([edgeDb]);
    }
    if (url.includes('/user/tokens/verify')) return json({ success: true });
    if (url.includes('/d1/database?per_page=1')) return json({ success: true, result: [] });
    if (url.includes('/d1/database/db-1/query')) {
      if (options.probeStatus) return json({ success: false, errors: [{ message: 'probe failed' }] }, options.probeStatus);
      return json({ success: true, result: [{ results: [{ ok: 1 }] }] });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };
  return { calls, setLinkedCount: (value) => { linkedCount = value; } };
}

const ctx = { env: env(), signal: new AbortController().signal, actor: { kind: 'system', providerKey: 'pluradash.cf_d1', reason: 'test' } };

test('verification ticket and pure probe return ready without completing a background operation', async () => {
  const { calls } = mockBoundary();
  const ticket = await cfD1BindingProvider.beginVerification(ctx, target);
  assert.deepEqual(ticket, { generation: 6 });
  const verification = await cfD1BindingProvider.verifyBinding(ctx, target);
  assert.equal(verification.status, 'ready');
  assert.equal(verification.revision, 'v2.0.0:project-1:db-1:7');
  assert.equal(calls.some((call) => call.url.includes('complete_edge_db_operation')), false);
});

test('cross-tenant verification and auth/not-found probe failures fail closed', async () => {
  mockBoundary();
  const foreign = await cfD1BindingProvider.verifyBinding(ctx, { ...target, tenantId: 'tenant-2' });
  assert.equal(foreign.status, 'error');
  assert.match(foreign.statusMessage, /Tenant-Zuordnung/);

  mockBoundary({ probeStatus: 401 });
  const auth = await cfD1BindingProvider.verifyBinding(ctx, target);
  assert.equal(auth.status, 'auth_error');

  mockBoundary({ probeStatus: 404 });
  const missing = await cfD1BindingProvider.verifyBinding(ctx, target);
  assert.equal(missing.status, 'error');
});

test('health returns safe account and secret-binding metadata', async () => {
  mockBoundary();
  const health = await cfD1BindingProvider.checkHealth(ctx);
  assert.equal(health.status, 'active');
  assert.equal(health.details.accountId, 'account-1');
  assert.equal(health.details.secretBinding, 'SS_PLURADASH_D1_API_TOKEN');
  assert.equal(JSON.stringify(health).includes('cf-token'), false);
});

test('batch descriptions enforce tenant ownership per row', async () => {
  mockBoundary();
  const described = await cfD1BindingProvider.describeBindings(ctx, [
    bindingRow,
    { ...bindingRow, id: 'binding-2', tenant_id: 'tenant-2' },
  ]);
  assert.match(described['binding-1'].resourceLabel, /specy-acme/);
  assert.match(described['binding-2'].resourceLabel, /nicht gefunden/);
});

test('inventory reports unbound and degraded resources', async () => {
  const boundary = mockBoundary({ linkedCount: 0 });
  const summary = await cfD1BindingProvider.getInventorySummary(ctx);
  assert.equal(summary.unboundResources, 1);
  assert.equal(summary.degradedResources, 0);
  boundary.setLinkedCount(1);
  const linked = await cfD1BindingProvider.getInventorySummary(ctx);
  assert.equal(linked.unboundResources, 0);
});

test('deploy resolution and artifacts contain native configuration but never the platform token', async () => {
  mockBoundary();
  const resolved = await cfD1BindingProvider.resolveForDeploy({
    ...ctx,
    tenantId: 'tenant-1',
    projectKey: 'project-1',
    projectId: 'project-1',
    target: {},
  }, bindingRow);
  assert.equal(resolved.config.cfDatabaseId, 'db-1');
  assert.equal(resolved.config.expectedTenantId, 'tenant-1');
  assert.equal(resolved.config.expectedProjectId, 'project-1');
  assert.equal(resolved.config.expectedIssuer, 'https://supabase.test/auth/v1');
  assert.equal(resolved.config.jwksUrl, 'https://supabase.test/auth/v1/.well-known/jwks.json');
  assert.equal(JSON.stringify(resolved).includes('cf-token'), false);

  const artifacts = await cfD1BindingProvider.compileArtifacts(resolved, {
    target: {}, baseline: {}, baselineHash: '', packageBaseline: {}, packageBaselineHash: '', compilerOwnedPaths: [],
  });
  assert.equal(artifacts.wranglerPatch.d1_databases[0].database_id, 'db-1');
  assert.equal(artifacts.packageJsonPatch.dependencies['@specy/edge-runtime'], '0.4.0');
  const adapter = artifacts.generatedFiles['.specy/generated/bindings/APP_DB.ts'];
  assert.match(adapter, /createBinding/);
  assert.match(adapter, /env\.APP_DB/);
  assert.match(adapter, /@specy\/edge-runtime/);
  assert.match(adapter, /expectedProjectId/);
  assert.match(adapter, /expectedIssuer/);
  assert.equal(adapter.includes('cf-token'), false);
});
