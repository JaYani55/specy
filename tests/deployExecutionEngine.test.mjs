import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DeployExecutionDispatcher,
  DeployExecutionError,
  DeployCheckpointService,
  DeployTargetAliasRegistry,
  InMemoryEngineReceiptStore,
  WorkflowExecutionEngineAdapter,
} from '../api/lib/deployExecutionEngine.ts';
import { InMemoryDeployExecutionStore } from '../api/lib/deployExecutionStore.ts';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);

function engineRegistration(overrides = {}) {
  return {
    binding: 'DURABLE_EXECUTION_RUNNER',
    purpose: 'durable-execution-runner',
    kind: 'workflow',
    contractVersion: 1,
    capabilities: { start: true, get: true, cancel: true, reconcile: true },
    ...overrides,
  };
}

function alias(overrides = {}) {
  return {
    publicAlias: 'example-workers',
    providerKey: 'pluradash.example_workers',
    displayName: 'Example Workers',
    contractVersion: 2,
    cliProtocolVersion: 1,
    targetBaselineHash: HASH_A,
    authorizationPolicyKey: 'example-authorization-v1',
    approvalPolicyKey: 'example-approval-v1',
    executionEngine: engineRegistration(),
    capabilities: { compile: true, producerBuild: true, deploy: true },
    ownerPluginId: 'pluradash',
    ...overrides,
  };
}

function execution(overrides = {}) {
  return {
    executionId: '11111111-1111-4111-8111-111111111111',
    tenantId: '22222222-2222-4222-8222-222222222222',
    projectId: '33333333-3333-4333-8333-333333333333',
    customerSubject: '44444444-4444-4444-8444-444444444444',
    generation: 1,
    publicTargetKey: 'example-workers',
    bundleRef: '55555555-5555-4555-8555-555555555555',
    bundleHash: HASH_A,
    sourceHash: HASH_B,
    receiptHash: HASH_C,
    targetBaselineHash: HASH_A,
    idempotencyKey: 'deploy-1',
    requestValidUntil: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    status: 'deploying',
    authorizationPolicyKey: 'example-authorization-v1',
    authorizationEvidenceHash: HASH_B,
    approvalPolicyKey: 'example-approval-v1',
    providerKey: 'pluradash.example_workers',
    attempt: 1,
    kind: 'deploy',
    ...overrides,
  };
}

function approval(overrides = {}) {
  return {
    approvedBy: '66666666-6666-4666-8666-666666666666',
    approvalNote: 'Reviewed',
    approvalChecklistVersion: '1',
    reviewedSourceHash: HASH_B,
    reviewedBundleHash: HASH_A,
    reviewedReceiptHash: HASH_C,
    ...overrides,
  };
}

class FakeEngine {
  contractVersion = 1;
  starts = [];
  reconcileCalls = 0;
  async startExecution(input) {
    this.starts.push(input);
    return { engineExecutionId: `${input.executionId}:${input.generation}`, status: 'accepted' };
  }
  async getExecution(input) {
    return { engineExecutionId: `${input.executionId}:${input.generation}`, status: 'running' };
  }
  async cancelExecution(input) {
    return { engineExecutionId: `${input.executionId}:${input.generation}`, status: 'failed', safeReason: input.reason };
  }
  async reconcileExecution(input) {
    this.reconcileCalls += 1;
    return { engineExecutionId: `${input.executionId}:${input.generation}`, status: 'succeeded' };
  }
}

function dispatcher(store, engine = new FakeEngine(), policy = { authorizeExecution: async () => 'deploy' }) {
  const aliases = new DeployTargetAliasRegistry();
  aliases.register(alias());
  return new DeployExecutionDispatcher({
    aliases,
    executions: store,
    receipts: store,
    engines: new Map([['DURABLE_EXECUTION_RUNNER', engine]]),
    policy,
  });
}

test('alias registry enforces ownership, namespaces, and explicit baseline versions', () => {
  const registry = new DeployTargetAliasRegistry();
  registry.register(alias());
  assert.equal(registry.resolve('example-workers').providerKey, 'pluradash.example_workers');
  assert.throws(() => registry.register(alias({ ownerPluginId: 'other-plugin' })), /already owned/);
  assert.throws(() => registry.register(alias({ targetBaselineHash: HASH_B })), /baseline changed/);
  assert.throws(() => registry.register(alias({ publicAlias: 'Invalid Alias' })), DeployExecutionError);
  assert.throws(() => registry.register(alias({ providerKey: 'un_namespaced' })), /namespaced/);
});

test('dispatcher starts once, deduplicates receipts, and enforces target baseline', async () => {
  const store = new InMemoryDeployExecutionStore();
  const record = execution();
  await store.insertExecution(record);
  const engine = new FakeEngine();
  const runner = dispatcher(store, engine);
  const first = await runner.dispatch(record.executionId);
  const second = await runner.dispatch(record.executionId);
  assert.equal(first.engineExecutionId, second.engineExecutionId);
  assert.equal(engine.starts.length, 1);
  assert.equal(engine.starts[0].bundleRef, record.bundleRef);

  await store.record({
    executionId: record.executionId,
    generation: record.generation,
    stepKey: 'readback',
    stepAttempt: 1,
    status: 'succeeded',
    providerVersionId: 'version-1',
    providerOperationId: 'operation-1',
    runtimePolicyHash: HASH_A,
    evidenceRef: 'evidence-1',
    confirmationLevel: 'readback-verified',
  }, record);
  await store.confirm({
    executionId: record.executionId,
    generation: record.generation,
    providerVersionId: 'version-1',
    providerOperationId: 'operation-1',
    runtimePolicyHash: HASH_A,
    evidenceRef: 'evidence-1',
    confirmationLevel: 'readback-verified',
  }, record);
  await store.insertExecution(execution({ executionId: '77777777-7777-4777-8777-777777777777', targetBaselineHash: HASH_B, idempotencyKey: 'deploy-2' }));
  await assert.rejects(() => runner.dispatch('77777777-7777-4777-8777-777777777777'), /baseline changed/);
});

test('dispatcher separates policy decision from engine execution and honors request deadline', async () => {
  const store = new InMemoryDeployExecutionStore();
  const record = execution({ requestValidUntil: new Date(Date.now() - 1000).toISOString() });
  await store.insertExecution(record);
  const runner = dispatcher(store);
  await assert.rejects(() => runner.dispatch(record.executionId), /review window expired/);

  const denyStore = new InMemoryDeployExecutionStore();
  const denied = execution({ executionId: '88888888-8888-4888-8888-888888888888' });
  await denyStore.insertExecution(denied);
  const denyRunner = dispatcher(denyStore, new FakeEngine(), { authorizeExecution: async () => 'deny' });
  await assert.rejects(() => denyRunner.dispatch(denied.executionId), /denied by target policy/);
});

test('dispatcher reconcile recovers only dispatches without provider IDs', async () => {
  const store = new InMemoryDeployExecutionStore();
  const record = execution();
  await store.insertExecution(record);
  const engine = new FakeEngine();
  const runner = dispatcher(store, engine);
  const recovered = await runner.reconcile(record.executionId);
  assert.equal(recovered.status, 'accepted');
  assert.equal(engine.starts.length, 1);
  assert.equal(engine.reconcileCalls, 0);

  const recoveryStore = new InMemoryDeployExecutionStore();
  const recoveryRecord = execution({
    executionId: '88888888-8888-4888-8888-888888888888',
    status: 'reconciliation_required',
  });
  await recoveryStore.insertExecution(recoveryRecord);
  const recoveryEngine = new FakeEngine();
  const recoveryRunner = dispatcher(recoveryStore, recoveryEngine);
  const restarted = await recoveryRunner.reconcile(recoveryRecord.executionId);
  assert.equal(restarted.status, 'accepted');
  assert.equal(recoveryEngine.starts.length, 1);
  assert.equal(recoveryEngine.reconcileCalls, 0);

  const providerStore = new InMemoryDeployExecutionStore();
  const providerRecord = execution({
    executionId: '77777777-7777-4777-8777-777777777777',
    providerVersionId: 'version-1',
  });
  await providerStore.insertExecution(providerRecord);
  const providerEngine = new FakeEngine();
  const providerRunner = dispatcher(providerStore, providerEngine);
  const reconciled = await providerRunner.reconcile(providerRecord.executionId);
  assert.equal(reconciled.status, 'succeeded');
  assert.equal(providerEngine.starts.length, 0);
  assert.equal(providerEngine.reconcileCalls, 1);
});

test('checkpoint service rejects stale generations and requires active readback evidence', async () => {
  const service = new DeployCheckpointService();
  const record = execution();
  const stale = await service.record({ executionId: record.executionId, generation: 99, stepKey: 'version', stepAttempt: 1, status: 'succeeded' }, record);
  assert.equal(stale.accepted, false);
  assert.equal(stale.safeReason, 'stale_generation');

  await assert.rejects(() => service.confirm({
    executionId: record.executionId,
    generation: record.generation,
    providerVersionId: 'version-1',
    providerOperationId: 'operation-1',
    runtimePolicyHash: HASH_A,
    evidenceRef: 'evidence-1',
    confirmationLevel: 'upload-accepted',
  }, record), /readback is required/);

  const confirmed = await service.confirm({
    executionId: record.executionId,
    generation: record.generation,
    providerVersionId: 'version-1',
    providerOperationId: 'operation-1',
    runtimePolicyHash: HASH_A,
    evidenceRef: 'evidence-1',
    confirmationLevel: 'readback-verified',
  }, record);
  assert.equal(confirmed.accepted, true);
});

test('in-memory store inserts final state directly and protects approval hashes and active targets', async () => {
  const store = new InMemoryDeployExecutionStore();
  const pending = execution({ status: 'awaiting_approval' });
  await store.insertExecution(pending);
  assert.equal((await store.listOutbox()).length, 0);
  await assert.rejects(() => store.approveExecution(pending.executionId, 1, approval({ reviewedBundleHash: HASH_B })), /hashes no longer match/);

  const approved = await store.approveExecution(pending.executionId, 1, approval());
  assert.equal(approved.status, 'deploying');
  assert.equal(approved.generation, 2);
  assert.equal((await store.listOutbox()).length, 1);
  await assert.rejects(() => store.insertExecution(execution({ executionId: '99999999-9999-4999-8999-999999999999', idempotencyKey: 'other' })), /active execution/);
});

test('checkpoint attempts deduplicate retries and preserve conflicting evidence', async () => {
  const store = new InMemoryDeployExecutionStore();
  const record = execution();
  await store.insertExecution(record);
  const checkpoint = {
    executionId: record.executionId,
    generation: record.generation,
    stepKey: 'readback',
    stepAttempt: 1,
    status: 'succeeded',
    providerVersionId: 'version-1',
    providerOperationId: 'operation-1',
    runtimePolicyHash: HASH_A,
    evidenceRef: 'cloudflare-active-readback',
    confirmationLevel: 'readback-verified',
  };
  await store.record(checkpoint, record);
  await store.record({ ...checkpoint }, record);
  assert.equal(store.checkpoints.length, 1);
  await store.record({ ...checkpoint, providerOperationId: 'operation-2' }, record);
  assert.equal(store.checkpoints.length, 2);
  assert.equal(store.checkpoints[1].stepAttempt, 2);
  const confirmation = await store.confirm({
    executionId: record.executionId,
    generation: record.generation,
    providerVersionId: 'version-1',
    providerOperationId: 'operation-2',
    runtimePolicyHash: HASH_A,
    evidenceRef: 'cloudflare-active-readback',
    confirmationLevel: 'readback-verified',
  }, record);
  assert.equal(confirmation.accepted, true);
});

test('outbox leases recover published and processing rows after timeout', async () => {
  let now = Date.now();
  const store = new InMemoryDeployExecutionStore(() => new Date(now));
  const record = execution();
  await store.insertExecution(record);
  const [pending] = await store.listOutbox();
  assert.equal(pending.status, 'pending');
  await store.markOutboxPublished(pending.id);
  assert.equal((await store.listOutbox()).length, 0);
  await store.touchOutboxLease(record.executionId, record.generation);
  assert.equal((await store.listOutbox()).length, 0);
  now += 6 * 60 * 1000;
  const recovered = await store.listOutbox();
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].status, 'processing');
});

test('Workflow adapter maps duplicate instance responses to the existing receipt', async () => {
  const receipts = new InMemoryEngineReceiptStore();
  let creates = 0;
  let fetchedId = '';
  const binding = {
    async create({ id }) {
      creates += 1;
      if (creates === 1) return { id };
      const error = new Error('duplicate');
      error.code = 10405;
      throw error;
    },
    get(id) {
      fetchedId = id;
      return { status: async () => ({ status: 'running' }), terminate: async () => {} };
    },
  };
  const adapter = new WorkflowExecutionEngineAdapter({ binding, receipts });
  const input = execution();
  const first = await adapter.startExecution(input);
  const secondAdapter = new WorkflowExecutionEngineAdapter({ binding, receipts: new InMemoryEngineReceiptStore() });
  const second = await secondAdapter.startExecution(input);
  assert.equal(creates, 2);
  assert.equal(first.engineExecutionId, `${input.executionId}-${input.generation}`);
  assert.match(first.engineExecutionId, /^[A-Za-z0-9_-]+$/);
  assert.equal(fetchedId, first.engineExecutionId);
  assert.equal(second.status, 'running');
  await assert.rejects(() => adapter.startExecution({ ...input, executionId: 'invalid:id' }), /Workflow instance ID/);
});

test('compile-only aliases register without an engine and reject execution', async () => {
  const store = new InMemoryDeployExecutionStore();
  const record = execution();
  await store.insertExecution(record);
  const aliases = new DeployTargetAliasRegistry();
  aliases.register(alias({ capabilities: { compile: true, producerBuild: false, deploy: false }, executionEngine: undefined }));
  assert.equal(aliases.list()[0].executionEngine, undefined);
  const runner = new DeployExecutionDispatcher({
    aliases,
    executions: store,
    receipts: store,
    engines: new Map(),
    policy: { authorizeExecution: async () => 'deploy' },
  });
  await assert.rejects(() => runner.dispatch(record.executionId), /compile-only/);
});

test('alternate engine implementations satisfy the same dispatcher contract', async () => {
  const store = new InMemoryDeployExecutionStore();
  const record = execution();
  await store.insertExecution(record);
  const httpEngine = new FakeEngine();
  const aliases = new DeployTargetAliasRegistry();
  aliases.register(alias({ executionEngine: engineRegistration({ kind: 'http_service', binding: 'HTTP_RUNNER' }) }));
  const runner = new DeployExecutionDispatcher({
    aliases,
    executions: store,
    receipts: new InMemoryEngineReceiptStore(),
    engines: new Map([['HTTP_RUNNER', httpEngine]]),
    policy: { authorizeExecution: async () => 'deploy' },
  });
  const receipt = await runner.dispatch(record.executionId);
  assert.equal(receipt.status, 'accepted');
  assert.equal(httpEngine.starts.length, 1);
});
