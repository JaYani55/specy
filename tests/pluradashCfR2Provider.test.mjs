import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';

import {
  cfR2BindingProvider,
  createRegisteredR2Bucket,
} from '../plugins/pluradash/api/bindings/cfR2Provider.ts';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

const registryRow = {
  id: 'r2-row',
  tenant_id: 'tenant-1',
  project_id: 'project-1',
  account_id: 'account-1',
  bucket_name: 'assets-prod',
  jurisdiction: 'default',
  status: 'active',
  verification_generation: 1,
};

const target = {
  tenantId: 'tenant-1',
  projectKey: 'project-1',
  projectId: 'project-1',
  handle: 'PROJECT_FILES',
  kind: 'blob',
  providerKey: 'pluradash.cf_r2',
  providerResourceId: 'r2-row',
  config: {
    bucketName: 'assets-prod',
    accountId: 'account-1',
    allowedOperations: ['read', 'list'],
  },
};

const bindingRow = {
  id: 'binding-r2',
  tenant_id: 'tenant-1',
  project_key: 'project-1',
  project_id: 'project-1',
  handle: 'PROJECT_FILES',
  kind: 'blob',
  provider_key: 'pluradash.cf_r2',
  provider_resource_id: 'r2-row',
  resource_sharing: 'exclusive',
  provider_evidence_generation: 1,
  config_json: target.config,
  secret_ref: null,
  status: 'ready',
  status_message: null,
  last_checked_at: null,
  last_verified_at: null,
  created_by: null,
  created_at: '2026-12-27T09:00:00.000Z',
  updated_at: '2026-12-27T09:00:00.000Z',
};

function env() {
  return {
    SUPABASE_URL: 'https://supabase.test',
    SUPABASE_PUBLISHABLE_KEY: 'pub',
    SUPABASE_SECRET_KEY: 'service-key',
    CF_ACCOUNT_ID: 'account-1',
    SS_PLURADASH_R2_API_TOKEN: { get: async () => 'r2-token' },
  };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

function mockBoundary(options = {}) {
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init.method ?? 'GET';
    calls.push({ url, method, body: init.body });
    if (url.includes('/rest/v1/rpc/begin_r2_verification')) return json(2);
    if (url.includes('/rest/v1/rpc/confirm_edge_cloud_deletion')) return json(null);
    if (url.includes('/rest/v1/rpc/fail_edge_cloud_deletion')) return json(null);
    if (url.includes('/rest/v1/project_r2_buckets')) {
      if (method === 'POST') return json(registryRow, 201);
      if (url.includes('select=id')) return json([]);
      if (url.includes('tenant-2')) return json(null);
      if (url.includes('id=in.')) return json([registryRow]);
      if (url.includes('id=eq.')) return json(registryRow);
      return json([registryRow]);
    }
    if (url.includes('/accounts/account-1/r2/buckets/assets-prod')) {
      if (method === 'PUT') return json({ success: true, result: registryRow });
      if (method === 'DELETE') return options.deleteStatus
        ? json({ success: false, errors: [{ message: 'delete failed' }] }, options.deleteStatus)
        : json({ success: true, result: null });
      if (options.probeStatus) return json({ success: false, errors: [{ message: 'probe failed' }] }, options.probeStatus);
      if (options.bucketExists === false) return json({ success: false, errors: [{ message: 'not found' }] }, 404);
      return json({ success: true, result: registryRow });
    }
    if (url.includes('/accounts/account-1/r2/buckets?per_page=1')) return json({ success: true, result: [] });
    throw new Error(`Unexpected URL: ${method} ${url}`);
  };
  return calls;
}

const ctx = { env: env(), signal: new AbortController().signal, actor: { kind: 'system', providerKey: 'pluradash.cf_r2', reason: 'test' } };

test('R2 verification is generation-fenced, deterministic and tenant/project scoped', async () => {
  const calls = mockBoundary();
  const ticket = await cfR2BindingProvider.beginVerification(ctx, target);
  assert.deepEqual(ticket, { generation: 2 });
  const first = await cfR2BindingProvider.verifyBinding(ctx, target);
  const second = await cfR2BindingProvider.verifyBinding(ctx, target);
  assert.equal(first.status, 'ready');
  assert.equal(first.revision, second.revision);
  assert.equal(calls.some((call) => call.url.includes('complete_edge_db_operation')), false);
  assert.equal(JSON.stringify(first).includes('r2-token'), false);
});

test('R2 rejects cross-tenant, cross-project and failed live probes', async () => {
  mockBoundary();
  const foreignTenant = await cfR2BindingProvider.verifyBinding(ctx, { ...target, tenantId: 'tenant-2' });
  assert.equal(foreignTenant.status, 'error');
  const foreignProject = await cfR2BindingProvider.verifyBinding(ctx, { ...target, projectId: 'project-2' });
  assert.equal(foreignProject.status, 'error');

  mockBoundary({ probeStatus: 401 });
  assert.equal((await cfR2BindingProvider.verifyBinding(ctx, target)).status, 'auth_error');
  mockBoundary({ probeStatus: 404 });
  assert.equal((await cfR2BindingProvider.verifyBinding(ctx, target)).status, 'error');
});

test('R2 deploy artifacts are deterministic, least-privilege and secret-free', async () => {
  mockBoundary();
  const resolved = await cfR2BindingProvider.resolveForDeploy({
    ...ctx,
    tenantId: 'tenant-1',
    projectKey: 'project-1',
    projectId: 'project-1',
    target: {},
  }, bindingRow);
  assert.equal(resolved.projectId, 'project-1');
  assert.equal(resolved.config.expectedProjectId, 'project-1');
  assert.equal(resolved.config.expectedIssuer, 'https://supabase.test/auth/v1');
  assert.deepEqual(resolved.config.allowedOperations, ['list', 'read']);
  assert.deepEqual(resolved.config.allowedPrefixes, ['tenants/tenant-1/projects/project-1/']);

  const targetContext = { target: {}, baseline: {}, baselineHash: '', packageBaseline: {}, packageBaselineHash: '', compilerOwnedPaths: [] };
  const first = await cfR2BindingProvider.compileArtifacts(resolved, targetContext);
  const second = await cfR2BindingProvider.compileArtifacts({ ...resolved, resolvedAt: '2027-01-01T00:00:00.000Z' }, targetContext);
  assert.deepEqual(first, second);
  assert.equal(first.wranglerPatch.r2_buckets[0].bucket_name, 'assets-prod');
  assert.equal(first.packageJsonPatch.dependencies['@specy/edge-runtime'], '0.4.0');
  const adapter = first.generatedFiles['.specy/generated/bindings/PROJECT_FILES.ts'];
  assert.match(adapter, /createSpecyR2Binding/);
  assert.match(adapter, /expectedProjectId/);
  assert.match(adapter, /expectedIssuer/);
  assert.match(adapter, /allowedOperations/);
  assert.match(adapter, /const catalog = undefined/);
  assert.equal(JSON.stringify(first).includes('r2-token'), false);
});

test('R2 external deletion requires an operation and confirms Core plus registry state', async () => {
  await assert.rejects(
    cfR2BindingProvider.deleteExternalResource(ctx, target),
    (error) => error.code === 'r2_operation_required',
  );

  const calls = mockBoundary();
  const deleteCtx = {
    ...ctx,
    actor: { kind: 'user', auth: { userId: 'user-1' } },
    lifecycleOperation: { operationId: 'operation-1', generation: 1 },
  };
  const result = await cfR2BindingProvider.deleteExternalResource(deleteCtx, target);
  assert.match(result.evidenceRef, /^edge-cloud:[a-f0-9]{64}$/);
  assert.equal(result.evidenceRef.includes('account-1'), false);
  assert.equal(calls.some((call) => call.method === 'DELETE' && call.url.includes('/r2/buckets/assets-prod')), true);
  assert.equal(calls.some((call) => call.url.includes('confirm_edge_cloud_deletion')), true);

  mockBoundary({ probeStatus: 404 });
  const retry = await cfR2BindingProvider.deleteExternalResource(deleteCtx, target);
  assert.match(retry.evidenceRef, /^edge-cloud:[a-f0-9]{64}$/);
});

test('R2 registration never claims an unknown existing bucket', async () => {
  const calls = mockBoundary();
  await assert.rejects(
    createRegisteredR2Bucket(env(), {
      tenantId: 'tenant-1',
      projectId: 'project-1',
      bucketName: 'assets-prod',
    }),
    (error) => error.code === 'r2_ownership_unknown',
  );
  assert.equal(calls.some((call) => call.method === 'PUT'), false);
  assert.equal(calls.some((call) => call.method === 'POST' && call.url.includes('/rest/v1/project_r2_buckets')), false);
});

test('R2 registration writes plugin ownership only after Cloudflare creation confirms', async () => {
  const calls = mockBoundary({ bucketExists: false });
  const row = await createRegisteredR2Bucket(env(), {
    tenantId: 'tenant-1',
    projectId: 'project-1',
    bucketName: 'assets-prod',
  });
  assert.equal(row.project_id, 'project-1');
  assert.equal(calls.some((call) => call.method === 'PUT' && call.url.includes('/r2/buckets/assets-prod')), true);
  const insert = calls.find((call) => call.method === 'POST' && call.url.includes('/rest/v1/project_r2_buckets'));
  assert.ok(insert);
  assert.equal(JSON.stringify(insert.body).includes('r2-token'), false);
});
