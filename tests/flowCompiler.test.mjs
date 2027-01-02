import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  compileFlows,
  validateFlowsInput,
  computeFlowDigest,
  computeCombinedDigest,
  buildFlowTopology,
  generateWorkflowModule,
  FLOWS_REGISTRY_PATH,
  FLOWS_WORKFLOW_MODULE_PATH,
  FLOWS_TOPOLOGY_PATH,
  FLOWS_PACKAGE_NAME,
  FLOWS_PACKAGE_VERSION,
} from '../api/lib/flowCompiler.ts';
import { BindingValidationError } from '../api/lib/bindingValidation.ts';

// ─────────────────────────────────────────────────────────────────────────────
// Test fixtures
// ─────────────────────────────────────────────────────────────────────────────

const validFlow = {
  id: 'order-fulfillment',
  title: 'Bestellung abschließen',
  description: 'Verarbeitet eine bezahlte Bestellung.',
  trigger: { kind: 'webhook', topic: 'order.paid' },
  steps: [
    {
      id: 'load-order',
      kind: 'specy.objects.read',
      title: 'Bestellung laden',
      config: { objectType: 'order', objectId: '${params.orderId}' },
    },
    {
      id: 'reserve-stock',
      kind: 'specy.http',
      title: 'Lager reservieren',
      config: { method: 'POST', url: '${params.erpUrl}/reserve', body: { orderId: '${params.orderId}' } },
    },
    {
      id: 'await-release',
      kind: 'specy.confirm',
      title: 'Freigabe abwarten',
      config: {
        title: 'Bestellung freigeben?',
        description: 'Vom Prüfrobot erstellter Entwurf.',
        roles: ['support'],
        timeout: '72 hours',
        onTimeout: 'fail',
      },
    },
  ],
};

const secondFlow = {
  id: 'send-confirmation',
  title: 'Bestätigungsmail senden',
  trigger: { kind: 'manual' },
  steps: [
    {
      id: 'send-mail',
      kind: 'specy.http',
      config: { method: 'POST', url: '${params.mailUrl}/send' },
    },
  ],
};

const baseInput = {
  projectId: 'proj-123',
  tenantId: 'tenant-456',
  flows: [validFlow],
};

// ─────────────────────────────────────────────────────────────────────────────
// Input validation
// ─────────────────────────────────────────────────────────────────────────────

describe('validateFlowsInput', () => {
  test('accepts valid input', () => {
    assert.doesNotThrow(() => validateFlowsInput(baseInput));
  });

  test('rejects missing projectId/tenantId', () => {
    assert.throws(
      () => validateFlowsInput({ ...baseInput, projectId: '' }),
      (err) => err instanceof BindingValidationError && err.code === 'missing_scope',
    );
  });

  test('rejects too many flows', () => {
    const manyFlows = Array.from({ length: 26 }, (_, i) => ({
      ...validFlow,
      id: `flow-${i}`,
    }));
    assert.throws(
      () => validateFlowsInput({ ...baseInput, flows: manyFlows }),
      (err) => err instanceof BindingValidationError && err.code === 'too_many_flows',
    );
  });

  test('rejects duplicate flow IDs', () => {
    assert.throws(
      () => validateFlowsInput({ ...baseInput, flows: [validFlow, validFlow] }),
      (err) => err instanceof BindingValidationError && err.code === 'duplicate_flow_id',
    );
  });

  test('rejects trigger cycles (D3)', () => {
    const flowA = {
      ...validFlow,
      id: 'flow-a',
      steps: [{ id: 'trigger-b', kind: 'specy.flows.trigger', config: { flowId: 'flow-b' } }],
    };
    const flowB = {
      ...validFlow,
      id: 'flow-b',
      steps: [{ id: 'trigger-a', kind: 'specy.flows.trigger', config: { flowId: 'flow-a' } }],
    };
    assert.throws(
      () => validateFlowsInput({ ...baseInput, flows: [flowA, flowB] }),
      (err) => err instanceof BindingValidationError && err.code === 'trigger_cycle',
    );
  });

  test('rejects unknown trigger targets', () => {
    const flow = {
      ...validFlow,
      steps: [{ id: 'trigger-x', kind: 'specy.flows.trigger', config: { flowId: 'nonexistent' } }],
    };
    assert.throws(
      () => validateFlowsInput({ ...baseInput, flows: [flow] }),
      (err) => err instanceof BindingValidationError && err.code === 'unknown_trigger_target',
    );
  });

  test('accepts valid cross-flow trigger', () => {
    const flowA = {
      ...validFlow,
      id: 'flow-a',
      steps: [{ id: 'trigger-b', kind: 'specy.flows.trigger', config: { flowId: 'flow-b' } }],
    };
    const flowB = { ...secondFlow, id: 'flow-b' };
    assert.doesNotThrow(() => validateFlowsInput({ ...baseInput, flows: [flowA, flowB] }));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Digest computation (D2)
// ─────────────────────────────────────────────────────────────────────────────

describe('digest computation (D2)', () => {
  test('computeFlowDigest returns a 64-char hex string', async () => {
    const digest = await computeFlowDigest(validFlow);
    assert.match(digest, /^[0-9a-f]{64}$/);
  });

  test('same flow produces same digest (deterministic)', async () => {
    const d1 = await computeFlowDigest(validFlow);
    const d2 = await computeFlowDigest(validFlow);
    assert.equal(d1, d2);
  });

  test('different flows produce different digests', async () => {
    const d1 = await computeFlowDigest(validFlow);
    const d2 = await computeFlowDigest(secondFlow);
    assert.notEqual(d1, d2);
  });

  test('changed flow produces different digest', async () => {
    const d1 = await computeFlowDigest(validFlow);
    const modified = { ...validFlow, title: 'Geänderter Titel' };
    const d2 = await computeFlowDigest(modified);
    assert.notEqual(d1, d2);
  });

  test('computeCombinedDigest is order-independent', async () => {
    const d1 = await computeCombinedDigest({ a: 'hash1', b: 'hash2' });
    const d2 = await computeCombinedDigest({ b: 'hash2', a: 'hash1' });
    assert.equal(d1, d2);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Topology generation
// ─────────────────────────────────────────────────────────────────────────────

describe('buildFlowTopology', () => {
  test('generates nodes and edges for a simple flow', () => {
    const topology = buildFlowTopology([secondFlow]);
    const flow = topology.flows['send-confirmation'];
    assert.ok(flow);
    // trigger + 1 step + terminal = 3 nodes
    assert.equal(flow.nodes.length, 3);
    // trigger→step, step→terminal = 2 edges
    assert.equal(flow.edges.length, 2);
  });

  test('confirm steps get deny branch nodes and edges', () => {
    const topology = buildFlowTopology([validFlow]);
    const flow = topology.flows['order-fulfillment'];
    const confirmNode = flow.nodes.find((n) => n.kind === 'confirm');
    assert.ok(confirmNode);
    const denyNode = flow.nodes.find((n) => n.kind === 'terminal' && n.label === 'Abgelehnt');
    assert.ok(denyNode);
    const denyEdge = flow.edges.find((e) => e.kind === 'deny');
    assert.ok(denyEdge);
    assert.equal(denyEdge.source, confirmNode.id);
  });

  test('nodes are laid out horizontally (increasing x)', () => {
    const topology = buildFlowTopology([validFlow]);
    const flow = topology.flows['order-fulfillment'];
    const mainNodes = flow.nodes.filter((n) => n.position.y === 0);
    for (let i = 1; i < mainNodes.length; i++) {
      assert.ok(mainNodes[i].position.x > mainNodes[i - 1].position.x);
    }
  });

  test('trigger node is leftmost', () => {
    const topology = buildFlowTopology([validFlow]);
    const flow = topology.flows['order-fulfillment'];
    const trigger = flow.nodes.find((n) => n.kind === 'trigger');
    assert.equal(trigger.position.x, 0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Workflow module generation
// ─────────────────────────────────────────────────────────────────────────────

describe('generateWorkflowModule', () => {
  test('generates valid TypeScript module source', async () => {
    const artifacts = await compileFlows(baseInput);
    const module = artifacts.workflowModule;
    assert.ok(module.includes('export class SpecyFlowWorkflow'));
    assert.ok(module.includes('WorkflowEntrypoint'));
    assert.ok(module.includes('AUTO-GENERATED'));
    assert.ok(module.includes("from 'cloudflare:workers'"));
    assert.ok(module.includes("from '@specy/flows'"));
  });

  test('embeds the flow registry as data', async () => {
    const artifacts = await compileFlows(baseInput);
    assert.ok(artifacts.workflowModule.includes('order-fulfillment'));
    assert.ok(artifacts.workflowModule.includes('REGISTRY'));
  });

  test('includes definition digest verification (D2)', async () => {
    const artifacts = await compileFlows(baseInput);
    assert.ok(artifacts.workflowModule.includes('stale_definition'));
    assert.ok(artifacts.workflowModule.includes('definitionDigest'));
  });

  test('includes confirm step handling with FLOW_DECISION_EVENT_TYPE', async () => {
    const artifacts = await compileFlows(baseInput);
    // The generated module imports FLOW_DECISION_EVENT_TYPE from @specy/flows
    // (the constant resolves to 'specy-flow-decision' at runtime)
    assert.ok(artifacts.workflowModule.includes('FLOW_DECISION_EVENT_TYPE'));
    assert.ok(artifacts.workflowModule.includes('waitForEvent'));
    assert.ok(artifacts.workflowModule.includes('onTimeout'));
    assert.ok(artifacts.workflowModule.includes('executeConfirmStep'));
  });

  test('compiles onTimeout extend confirm steps with a deterministic re-arm loop', async () => {
    const extendFlow = {
      ...validFlow,
      steps: [
        ...validFlow.steps,
        {
          id: 'await-extend',
          kind: 'specy.confirm',
          config: {
            title: 'Bestellung freigeben?',
            roles: ['support'],
            timeout: '7 days',
            onTimeout: 'extend',
            maxExtensions: 4,
          },
        },
      ],
    };
    const artifacts = await compileFlows({ ...baseInput, flows: [extendFlow, secondFlow] });
    // Re-arm loop: register helper + unique, deterministic per-extension step names
    assert.ok(artifacts.workflowModule.includes('registerConfirmation'));
    assert.ok(artifacts.workflowModule.includes("--register${suffix}"));
    assert.ok(artifacts.workflowModule.includes("--wait--ext-"));
    assert.ok(artifacts.workflowModule.includes('--ext-${extension + 1}'));
    // Exhausted extensions → SpecyFlowTimeoutError
    assert.ok(artifacts.workflowModule.includes('Verlängerungen erschöpft'));
  });

  test('rejects onTimeout extend without maxExtensions', async () => {
    const brokenFlow = {
      ...validFlow,
      steps: [
        ...validFlow.steps,
        {
          id: 'await-extend',
          kind: 'specy.confirm',
          config: {
            title: 'Bestellung freigeben?',
            roles: ['support'],
            timeout: '7 days',
            onTimeout: 'extend',
          },
        },
      ],
    };
    await assert.rejects(
      () => compileFlows({ ...baseInput, flows: [brokenFlow, secondFlow] }),
      (err) => err instanceof BindingValidationError && err.code === 'invalid_max_extensions',
    );
  });

  test('includes cross-flow trigger with deterministic child IDs (D3)', async () => {
    const flowA = {
      ...validFlow,
      id: 'flow-a',
      steps: [{ id: 'trigger-b', kind: 'specy.flows.trigger', config: { flowId: 'flow-b' } }],
    };
    const flowB = { ...secondFlow, id: 'flow-b' };
    const artifacts = await compileFlows({ ...baseInput, flows: [flowA, flowB] });
    assert.ok(artifacts.workflowModule.includes('buildChildInstanceId'));
  });

  test('includes template resolution for params', async () => {
    const artifacts = await compileFlows(baseInput);
    assert.ok(artifacts.workflowModule.includes('resolveTemplate'));
    assert.ok(artifacts.workflowModule.includes('${params.'));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Full compile
// ─────────────────────────────────────────────────────────────────────────────

describe('compileFlows', () => {
  test('returns all expected artifacts', async () => {
    const artifacts = await compileFlows(baseInput);
    assert.ok(artifacts.workflowModule);
    assert.ok(artifacts.registryJson);
    assert.ok(artifacts.topologyJson);
    assert.ok(artifacts.digests['order-fulfillment']);
    assert.ok(artifacts.combinedDigest);
    assert.ok(artifacts.compilerOwnedPaths.includes(FLOWS_REGISTRY_PATH));
    assert.ok(artifacts.compilerOwnedPaths.includes(FLOWS_WORKFLOW_MODULE_PATH));
    assert.ok(artifacts.compilerOwnedPaths.includes(FLOWS_TOPOLOGY_PATH));
    assert.equal(artifacts.packageJsonPatch.dependencies[FLOWS_PACKAGE_NAME], FLOWS_PACKAGE_VERSION);
  });

  test('registry JSON is valid and contains flows + digests', async () => {
    const artifacts = await compileFlows(baseInput);
    const registry = JSON.parse(artifacts.registryJson);
    assert.equal(registry.version, 1);
    assert.ok(registry.flows['order-fulfillment']);
    assert.ok(registry.digests['order-fulfillment']);
  });

  test('topology JSON is valid', async () => {
    const artifacts = await compileFlows(baseInput);
    const topology = JSON.parse(artifacts.topologyJson);
    assert.equal(topology.version, 1);
    assert.ok(topology.flows['order-fulfillment']);
    assert.ok(topology.flows['order-fulfillment'].nodes.length > 0);
    assert.ok(topology.flows['order-fulfillment'].edges.length > 0);
  });

  test('multiple flows compile together', async () => {
    const artifacts = await compileFlows({
      ...baseInput,
      flows: [validFlow, secondFlow],
    });
    const registry = JSON.parse(artifacts.registryJson);
    assert.ok(registry.flows['order-fulfillment']);
    assert.ok(registry.flows['send-confirmation']);
    assert.equal(Object.keys(artifacts.digests).length, 2);
  });

  test('empty flows array produces empty registry', async () => {
    const artifacts = await compileFlows({ ...baseInput, flows: [] });
    const registry = JSON.parse(artifacts.registryJson);
    assert.deepEqual(registry.flows, {});
    assert.deepEqual(registry.digests, {});
  });

  test('digest changes when flow definition changes', async () => {
    const a1 = await compileFlows(baseInput);
    const modified = { ...validFlow, title: 'Neuer Titel' };
    const a2 = await compileFlows({ ...baseInput, flows: [modified] });
    assert.notEqual(a1.combinedDigest, a2.combinedDigest);
    assert.notEqual(a1.digests['order-fulfillment'], a2.digests['order-fulfillment']);
  });

  test('same input produces identical output (deterministic)', async () => {
    const a1 = await compileFlows(baseInput);
    const a2 = await compileFlows(baseInput);
    assert.equal(a1.workflowModule, a2.workflowModule);
    assert.equal(a1.registryJson, a2.registryJson);
    assert.equal(a1.topologyJson, a2.topologyJson);
    assert.equal(a1.combinedDigest, a2.combinedDigest);
  });
});
