import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assertHandle,
  assertNoSensitiveData,
  assertProjectKey,
  assertProviderResourceId,
  assertSafeText,
  assertStableRevision,
  canonicalJson,
  hasRootConsoleSession,
  mergeWranglerPatch,
  normalizeArtifactPath,
  parseBindingsManifest,
  scrubBaseline,
  sha256Hex,
  withBindingTimeout,
} from '../api/lib/bindingValidation.ts';
import {
  compileProjectBindings,
  verifyCompilationReceipt,
} from '../api/lib/bindingCompiler.ts';
import { validateBindingProvider } from '../api/lib/bindingProviderValidation.ts';

const systemContext = {
  env: {},
  actor: { kind: 'system', providerKey: 'core.fake', reason: 'unit test' },
  signal: new AbortController().signal,
};

function fakeProvider(overrides = {}) {
  return {
    providerKey: 'core.fake',
    displayName: 'Fake SQL',
    pluginId: 'core',
    ownership: 'core',
    supportedKinds: ['sql'],
    resourceSharing: 'exclusive',
    configSchema: { parse: (value) => value },
    resourceIdSchema: { parse: (value) => value },
    checkHealth: async () => ({
      providerKey: 'core.fake', displayName: 'Fake SQL', pluginId: 'core', ownership: 'core',
      supportedKinds: ['sql'], status: 'active', summary: 'OK', checkedAt: new Date().toISOString(),
    }),
    describeBindings: async () => ({}),
    beginVerification: async () => ({ generation: 1 }),
    verifyBinding: async () => ({ status: 'ready', revision: 'v1:db-1:1' }),
    resolveForDeploy: async (_ctx, row) => ({
      projectId: row.project_id ?? _ctx.projectId,
      handle: row.handle,
      kind: row.kind,
      providerKey: row.provider_key,
      providerResourceId: row.provider_resource_id,
      config: { databaseId: 'db-1' },
      revision: 'v1:db-1:1',
      resolvedAt: new Date().toISOString(),
    }),
    compileArtifacts: async (resolved) => ({
      generatedFiles: { '.specy/generated/bindings/APP_DB.ts': `export const databaseId = ${JSON.stringify(resolved.config.databaseId)};\n` },
      wranglerPatch: { d1_databases: [{ binding: resolved.handle, database_name: 'app', database_id: resolved.config.databaseId }] },
      ciEnvVars: { APP_DB: resolved.config.databaseId },
    }),
    ...overrides,
  };
}

function fakeTargetProvider(overrides = {}) {
  return {
    targetKey: 'core.git',
    displayName: 'Fake Git',
    pluginId: 'core',
    ownership: 'core',
    supportedBindingProviders: ['core.fake'],
    targetConfigSchema: { parse: (value) => value },
    describeTargets: async () => ({}),
    ...overrides,
  };
}

const target = {
  id: 'target-1',
  tenant_id: 'tenant-1',
  project_key: 'project-1',
  project_id: 'project-1',
  deploy_target_key: 'core.git',
  target_config: {
    baseline: { name: 'app', d1_databases: [] },
    managedArrays: ['d1_databases'],
    compilerOwnedPaths: ['wrangler.jsonc', '.specy/generated/compilation-receipt.json'],
  },
  is_default: true,
  status: 'ready',
  last_deployed_at: null,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
};

const row = {
  id: 'binding-1',
  tenant_id: 'tenant-1',
  project_key: 'project-1',
  project_id: 'project-1',
  handle: 'APP_DB',
  kind: 'sql',
  provider_key: 'core.fake',
  provider_resource_id: 'db-1',
  resource_sharing: 'exclusive',
  provider_evidence_generation: 1,
  config_json: {},
  secret_ref: null,
  status: 'ready',
  status_message: null,
  last_checked_at: null,
  last_verified_at: null,
  created_by: null,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
};

const manifest = {
  version: 1,
  bindings: { APP_DB: { kind: 'sql', providerKey: 'core.fake' } },
};

function deps(provider = fakeProvider(), targetProvider = fakeTargetProvider(), rows = [row]) {
  return {
    listRows: async () => rows,
    reconcile: async () => ({
      missingHandles: [], orphanedHandles: [], providerOrKindMismatch: [], notReady: [], invalidProviders: [], ready: true,
    }),
    bindingProvider: async () => provider,
    deployTargetProvider: async () => targetProvider,
  };
}

test('root console predicate rejects legacy, wrong-audience and sub-tenant sessions', () => {
  const base = { legacyClaims: false, audiences: ['specy-console'], subTenantId: null };
  assert.equal(hasRootConsoleSession(base), true);
  assert.equal(hasRootConsoleSession({ ...base, legacyClaims: true }), false);
  assert.equal(hasRootConsoleSession({ ...base, audiences: ['specy-mcp'] }), false);
  assert.equal(hasRootConsoleSession({ ...base, subTenantId: 'sub-1' }), false);
});

test('handle and artifact path boundaries are enforced', () => {
  assert.equal(assertHandle('A'), 'A');
  assert.equal(assertHandle('APP_DB'), 'APP_DB');
  assert.throws(() => assertHandle(''), /Handle/);
  assert.throws(() => assertHandle('a'), /Handle/);
  assert.throws(() => assertHandle('A'.repeat(65)), /Handle/);
  assert.equal(normalizeArtifactPath('.specy/generated/runtime.ts'), '.specy/generated/runtime.ts');
  assert.throws(() => normalizeArtifactPath('../secret'), /Unsicherer/);
  assert.throws(() => normalizeArtifactPath('/absolute'), /Unsicherer/);
});

test('control-character validation preserves key, text and artifact-path boundaries', () => {
  assert.equal(assertProjectKey('project-1'), 'project-1');
  assert.equal(assertProviderResourceId('db-1'), 'db-1');
  assert.equal(assertSafeText('line 1\t\n\rline 2'), 'line 1\t\n\rline 2');
  for (const control of ['\u0000', '\u001f', '\u007f']) {
    assert.throws(() => assertProjectKey(`project${control}`), /Steuerzeichen/);
    assert.throws(() => assertProviderResourceId(`db${control}`), /Steuerzeichen/);
    assert.throws(() => normalizeArtifactPath(`.specy/${control}/runtime.ts`), /Unsicherer/);
    assert.throws(() => assertSafeText(`bad${control}text`), /Steuerzeichen/);
  }
  for (const control of ['\u0008', '\u000b', '\u000c', '\u000e']) {
    assert.throws(() => assertSafeText(`bad${control}text`), /Steuerzeichen/);
  }
});

test('recursive secret screening catches nested credentials and credentialed URLs', () => {
  assert.throws(() => assertNoSensitiveData({ outer: [{ api_token: 'canary' }] }), /Sensibler Schlüssel/);
  assert.throws(() => assertNoSensitiveData({ url: 'postgres://user:password@example.test/db' }), /Geheimnis/);
  assert.throws(() => assertNoSensitiveData({ pem: '-----BEGIN PRIVATE KEY-----abc' }), /Sensibler Schlüssel/);
  assert.doesNotThrow(() => assertNoSensitiveData({ databaseId: 'db-1', nested: { enabled: true } }));
});

test('manifest parsing validates version, handles and provider keys', () => {
  assert.deepEqual(parseBindingsManifest(manifest), manifest);
  assert.throws(() => parseBindingsManifest({ version: 2, bindings: {} }), /ungültig/);
  assert.throws(() => parseBindingsManifest({ version: 1, bindings: { low: { kind: 'sql', providerKey: 'core.fake' } } }), /Handle/);
  assert.throws(() => parseBindingsManifest({ version: 1, bindings: { APP_DB: { kind: 'sql', providerKey: 'bad key' } } }), /ungültig/);
});

test('baseline scrubber rejects unmanaged D1 entries and secret vars', () => {
  assert.throws(() => scrubBaseline({ d1_databases: [{ binding: 'OTHER' }] }), /leer/);
  assert.throws(() => scrubBaseline({ vars: { API_TOKEN: 'canary' } }), /Sensibler Schlüssel/);
  assert.deepEqual(scrubBaseline({ name: 'app', d1_databases: [] }), { name: 'app', d1_databases: [] });
});

test('structured wrangler merge is deterministic and merges by binding handle', () => {
  const merged = mergeWranglerPatch(
    { name: 'app', d1_databases: [{ binding: 'OLD', database_id: 'old' }] },
    { d1_databases: [{ binding: 'APP_DB', database_id: 'new' }, { binding: 'OLD', database_id: 'replacement' }] },
  );
  assert.equal(merged.name, 'app');
  assert.deepEqual(merged.d1_databases.map((entry) => entry.binding), ['APP_DB', 'OLD']);
  assert.equal(merged.d1_databases[1].database_id, 'replacement');
  assert.throws(() => mergeWranglerPatch({}, { d1_databases: [{ binding: 'APP_DB' }, { binding: 'APP_DB' }] }), /Doppelter/);
});

test('stable revisions reject volatile timestamps and generation fields', () => {
  assert.equal(assertStableRevision('v1:db-1:5'), 'v1:db-1:5');
  assert.throws(() => assertStableRevision('2026-12-26T10:00:00.000Z'), /volatile/);
  assert.throws(() => assertStableRevision('v1:last_synced_at:5'), /volatile/);
  assert.throws(() => assertStableRevision('v1:sync_generation:5'), /volatile/);
});

test('canonical JSON and SHA-256 are deterministic', async () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');
  assert.equal(await sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('timeout helper succeeds for fast work and aborts slow work', async () => {
  assert.equal(await withBindingTimeout(undefined, 100, async () => 'ok'), 'ok');
  await assert.rejects(
    withBindingTimeout(undefined, 5, () => new Promise((resolve) => setTimeout(() => resolve('late'), 50))),
    (error) => error.code === 'binding_timeout',
  );
});

test('provider validation accepts valid core providers and rejects namespace violations', () => {
  const valid = validateBindingProvider(fakeProvider({ providerKey: 'core.test' }), 'core');
  assert.deepEqual(valid.errors, []);
  assert.equal(valid.provider?.providerKey, 'core.test');
  const invalid = validateBindingProvider(fakeProvider({ providerKey: 'pluradash.test' }), 'core');
  assert.ok(invalid.errors.some((error) => error.includes('namespaced')));
});

test('compiler produces deterministic native artifacts and stable receipts across resolvedAt changes', async () => {
  const provider = fakeProvider();
  const first = await compileProjectBindings(systemContext, 'tenant-1', 'project-1', target, manifest, { deps: deps(provider) });
  const second = await compileProjectBindings(systemContext, 'tenant-1', 'project-1', target, manifest, { deps: deps(provider) });
  assert.equal(first.receipt.receiptHash, second.receipt.receiptHash);
  assert.deepEqual(first.generatedFiles, second.generatedFiles);
  assert.equal(first.receipt.compilerVersion, 2);
  assert.equal(first.receipt.projectId, 'project-1');
  assert.equal(first.wranglerConfig.d1_databases[0].database_id, 'db-1');
  assert.ok(first.generatedFiles['.specy/generated/compilation-receipt.json'].includes('"compilerVersion": 2'));
  assert.deepEqual(await verifyCompilationReceipt(systemContext, 'tenant-1', 'project-1', target, manifest, first.receipt, { deps: deps(provider) }), first.receipt);
});

test('compiler emits the central runtime index and deterministic package dependency patch', async () => {
  const provider = fakeProvider();
  const compile = provider.compileArtifacts;
  provider.compileArtifacts = async (resolved) => ({
    ...await compile(resolved),
    packageJsonPatch: { dependencies: { '@specy/edge-runtime': '0.4.0' } },
  });
  const compiled = await compileProjectBindings(systemContext, 'tenant-1', 'project-1', target, manifest, { deps: deps(provider) });
  assert.ok(compiled.generatedFiles['.specy/generated/runtime.ts'].includes('export { createBinding as APP_DB }'));
  assert.ok(compiled.generatedFiles['package.json'].includes('"@specy/edge-runtime": "0.4.0"'));
  assert.equal(compiled.receipt.packageBaselineHash.length, 64);
});

test('artifact-affecting revision drift is rejected as stale-bindings', async () => {
  const provider = fakeProvider();
  const first = await compileProjectBindings(systemContext, 'tenant-1', 'project-1', target, manifest, { deps: deps(provider) });
  provider.resolveForDeploy = async (_ctx, row) => ({
    projectId: row.project_id ?? _ctx.projectId,
    handle: row.handle,
    kind: row.kind,
    providerKey: row.provider_key,
    providerResourceId: row.provider_resource_id,
    config: { databaseId: 'db-2' },
    revision: 'v1:db-2:1',
    resolvedAt: new Date().toISOString(),
  });
  await assert.rejects(
    verifyCompilationReceipt(systemContext, 'tenant-1', 'project-1', target, manifest, first.receipt, { deps: deps(provider) }),
    (error) => error.code === 'stale-bindings',
  );
});

test('manifest drift aborts before provider compilation', async () => {
  const provider = fakeProvider();
  let called = false;
  provider.compileArtifacts = async () => { called = true; return {}; };
  const custom = deps(provider);
  custom.reconcile = async () => ({
    missingHandles: ['APP_DB'], orphanedHandles: [], providerOrKindMismatch: [], notReady: [], invalidProviders: [], ready: false,
  });
  await assert.rejects(
    compileProjectBindings(systemContext, 'tenant-1', 'project-1', target, manifest, { deps: custom }),
    (error) => error.code === 'manifest_drift',
  );
  assert.equal(called, false);
});

test('secret channel delivers values only to the target and never to files or receipts', async () => {
  let delivered = null;
  const provider = fakeProvider({
    resolveSecretsForDeploy: async () => ({ API_TOKEN: 'canary-secret' }),
  });
  const targetProvider = fakeTargetProvider({
    syncSecrets: async (_ctx, _target, secrets) => { delivered = secrets; },
  });
  const compiled = await compileProjectBindings(systemContext, 'tenant-1', 'project-1', target, manifest, {
    deps: deps(provider, targetProvider),
  });
  assert.deepEqual(delivered, { API_TOKEN: 'canary-secret' });
  const serialized = JSON.stringify(compiled.generatedFiles) + JSON.stringify(compiled.receipt);
  assert.ok(!serialized.includes('canary-secret'));

  const unsupported = fakeTargetProvider();
  await assert.rejects(
    compileProjectBindings(systemContext, 'tenant-1', 'project-1', target, manifest, {
      deps: deps(provider, unsupported),
    }),
    (error) => error.code === 'secret_target_unsupported',
  );
});

test('production receipt verification does not resolve or deliver secrets again', async () => {
  let secretCalls = 0;
  const provider = fakeProvider({
    resolveSecretsForDeploy: async () => { secretCalls += 1; return { API_TOKEN: 'canary-secret' }; },
  });
  const targetProvider = fakeTargetProvider({ syncSecrets: async () => {} });
  const compiled = await compileProjectBindings(systemContext, 'tenant-1', 'project-1', target, manifest, {
    deps: deps(provider, targetProvider),
  });
  assert.equal(secretCalls, 1);
  await verifyCompilationReceipt(systemContext, 'tenant-1', 'project-1', target, manifest, compiled.receipt, {
    deps: deps(provider, targetProvider),
  });
  assert.equal(secretCalls, 1);
});

test('volatile artifacts and duplicate generated paths are rejected', async () => {
  const volatile = fakeProvider({
    compileArtifacts: async () => ({ generatedFiles: { '.specy/generated/time.ts': 'export const at = "2026-12-26T10:00:00.000Z";' } }),
  });
  await assert.rejects(
    compileProjectBindings(systemContext, 'tenant-1', 'project-1', target, manifest, { deps: deps(volatile) }),
    /nicht deterministisch/,
  );

  const secondRow = { ...row, id: 'binding-2', handle: 'SECOND_DB' };
  const duplicateManifest = {
    version: 1,
    bindings: {
      APP_DB: { kind: 'sql', providerKey: 'core.fake' },
      SECOND_DB: { kind: 'sql', providerKey: 'core.fake' },
    },
  };
  await assert.rejects(
    compileProjectBindings(systemContext, 'tenant-1', 'project-1', target, duplicateManifest, {
      deps: deps(fakeProvider(), fakeTargetProvider(), [row, secondRow]),
    }),
    (error) => error.code === 'artifact_path_conflict',
  );
});
