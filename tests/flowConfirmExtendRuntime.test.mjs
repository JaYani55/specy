import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { generateWorkflowModule, computeFlowDigest } from '../api/lib/flowCompiler.ts';
import { SpecyFlowTimeoutError, SpecyFlowDeniedError } from '../packages/flows/index.ts';

// Runtime simulation for the compiled confirm step's onTimeout='extend'
// re-arm loop. The generated workflow module is written to disk with the
// 'cloudflare:workers' import stubbed out, imported via Node's native type
// stripping, and executeConfirmStep is driven with a mock WorkflowStep.

// ─────────────────────────────────────────────────────────────────────────────
// Test scaffolding
// ─────────────────────────────────────────────────────────────────────────────

const CF_WORKFLOWS_IMPORT = /import\s*\{[^}]*\}\s*from\s*['"]cloudflare:workers['"];?/;

const WORKERS_STUB = `
class WorkflowEntrypoint {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }
}
`;

/**
 * Loads the generated workflow module with the CF entrypoint import stubbed.
 * Returns the SpecyFlowWorkflow class.
 */
async function loadGeneratedModule(registry) {
  const source = generateWorkflowModule(registry).replace(CF_WORKFLOWS_IMPORT, WORKERS_STUB);
  // Write at the repo root (not under node_modules — Node refuses to strip
  // types there) so '@specy/flows' resolves from the root node_modules.
  const tempPath = join(process.cwd(), `.flow-extend-test-${Date.now()}-${Math.random().toString(36).slice(2)}.mts`);
  writeFileSync(tempPath, source);
  try {
    const mod = await import(pathToFileURL(tempPath).href);
    return mod.SpecyFlowWorkflow;
  } finally {
    rmSync(tempPath, { force: true });
  }
}

function makeExtendFlow(maxExtensions) {
  const flow = {
    id: 'order-fulfillment',
    title: 'Bestellung abschließen',
    trigger: { kind: 'manual' },
    steps: [
      {
        id: 'await-release',
        kind: 'specy.confirm',
        config: {
          title: 'Bestellung freigeben?',
          roles: ['support'],
          timeout: '7 days',
          onTimeout: 'extend',
          maxExtensions,
        },
      },
    ],
  };
  const digest = computeFlowDigest(flow);
  return { flow, digest };
}

function makeRegistry(flow, digest) {
  return { digests: { [flow.id]: digest }, flows: { [flow.id]: flow }, topologies: {} };
}

/**
 * Mock WorkflowStep. `waitPlan` is a list of actions consumed per
 * waitForEvent call: 'timeout' → throws (simulating CF's timeout error),
 * { decision } → resolves with a decision event payload.
 */
function makeStepMock(waitPlan) {
  const doCalls = [];
  const waitCalls = [];
  const step = {
    do: async (name, fn) => {
      doCalls.push(name);
      return await fn();
    },
    waitForEvent: async (name, opts) => {
      waitCalls.push({ name, opts });
      const action = waitPlan.shift();
      if (action === 'timeout' || action === undefined) {
        throw new Error('Workflow waiting period exceeded (mock timeout)');
      }
      return { payload: { decision: action, userId: 'user-1', decidedAt: new Date().toISOString(), confirmationId: name } };
    },
  };
  return { step, doCalls, waitCalls };
}

async function runConfirmStep(WorkflowClass, stepMock, flow) {
  const fetchCalls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    fetchCalls.push(JSON.parse(init.body));
    return { ok: true, status: 201, json: async () => ({ ok: true }) };
  };
  try {
    // WorkflowEntrypoint constructor signature: (ctx, env)
    const instance = new WorkflowClass({}, { SPECY_CONFIRMATION_API_ORIGIN: 'https://api.test' });
    const stepDef = flow.steps.find((s) => s.kind === 'specy.confirm');
    await instance['executeConfirmStep'](
      stepMock.step,
      'order-fulfillment--await-release',
      stepDef,
      { flowId: flow.id, definitionDigest: 'digest', __customerToken: 'token' },
      flow,
      'cf-instance-uuid',
    );
    return { fetchCalls };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Tests
// ─────────────────────────────────────────────────────────────────────────────

describe('compiled confirm step onTimeout=extend re-arm loop', () => {
  test('re-arms until a decision arrives, refreshing the confirmation each cycle', async () => {
    const { flow, digest } = makeExtendFlow(3);
    const WorkflowClass = await loadGeneratedModule(makeRegistry(flow, digest));

    // Wait 1 and 2 time out, wait 3 gets a confirm decision.
    const mock = makeStepMock(['timeout', 'timeout', 'confirm']);
    const { fetchCalls } = await runConfirmStep(WorkflowClass, mock, flow);

    // Initial registration + one re-registration per re-arm
    assert.deepEqual(mock.doCalls, [
      'order-fulfillment--await-release--register',
      'order-fulfillment--await-release--register--ext-1',
      'order-fulfillment--await-release--register--ext-2',
    ]);
    // Unique, deterministic event step names per re-arm
    assert.deepEqual(mock.waitCalls.map((w) => w.name), [
      'order-fulfillment--await-release--wait',
      'order-fulfillment--await-release--wait--ext-1',
      'order-fulfillment--await-release--wait--ext-2',
    ]);
    assert.ok(mock.waitCalls.every((w) => w.opts.type === 'specy-flow-decision'));
    assert.ok(mock.waitCalls.every((w) => w.opts.timeout === '7 days'));
    assert.equal(fetchCalls.length, 3);
  });

  test('throws SpecyFlowTimeoutError when extensions are exhausted', async () => {
    const { flow, digest } = makeExtendFlow(2);
    const WorkflowClass = await loadGeneratedModule(makeRegistry(flow, digest));

    const mock = makeStepMock(['timeout', 'timeout', 'timeout']);
    await assert.rejects(
      () => runConfirmStep(WorkflowClass, mock, flow),
      (err) => err instanceof SpecyFlowTimeoutError && /Verlängerungen erschöpft/.test(err.message),
    );
    // All waits consumed (initial + maxExtensions re-arms), every cycle re-registered
    assert.equal(mock.waitCalls.length, 3);
    assert.equal(mock.doCalls.length, 3);
  });

  test('propagates a deny decision from within the re-arm loop', async () => {
    const { flow, digest } = makeExtendFlow(2);
    const WorkflowClass = await loadGeneratedModule(makeRegistry(flow, digest));

    const mock = makeStepMock(['timeout', 'deny']);
    await assert.rejects(
      () => runConfirmStep(WorkflowClass, mock, flow),
      (err) => err instanceof SpecyFlowDeniedError,
    );
    assert.deepEqual(mock.waitCalls.map((w) => w.name), [
      'order-fulfillment--await-release--wait',
      'order-fulfillment--await-release--wait--ext-1',
    ]);
  });

  test('fail/deny confirm steps keep the single bounded wait', async () => {
    const flow = {
      id: 'order-fulfillment',
      title: 'Bestellung abschließen',
      trigger: { kind: 'manual' },
      steps: [
        { id: 'await-release', kind: 'specy.confirm', config: { title: 'T', roles: ['support'], timeout: '72 hours', onTimeout: 'deny' } },
      ],
    };
    const digest = computeFlowDigest(flow);
    const WorkflowClass = await loadGeneratedModule(makeRegistry(flow, digest));

    const mock = makeStepMock(['timeout']);
    await assert.rejects(
      () => runConfirmStep(WorkflowClass, mock, flow),
      (err) => err instanceof SpecyFlowDeniedError && /als Deny gewertet/.test(err.message),
    );
    assert.equal(mock.waitCalls.length, 1);
    assert.equal(mock.waitCalls[0].name, 'order-fulfillment--await-release--wait');
    assert.deepEqual(mock.doCalls, ['order-fulfillment--await-release--register']);
  });
});
