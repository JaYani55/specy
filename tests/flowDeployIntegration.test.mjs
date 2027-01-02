import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

// Integration tests for flow compilation wiring in the deploy pipeline.
// These test the compileFlows → deployCompilation integration at the module level,
// verifying that flow artifacts are correctly merged into the compile output.

import { compileFlows, FLOWS_REGISTRY_PATH, FLOWS_WORKFLOW_MODULE_PATH, FLOWS_TOPOLOGY_PATH } from '../api/lib/flowCompiler.ts';

const sampleFlow = {
  id: 'order-fulfillment',
  title: 'Bestellung abschließen',
  trigger: { kind: 'webhook', topic: 'order.paid' },
  steps: [
    { id: 'load-order', kind: 'specy.objects.read', config: { objectType: 'order', objectId: '${params.orderId}' } },
    { id: 'await-release', kind: 'specy.confirm', config: { title: 'Freigeben?', roles: ['support'], timeout: '72 hours', onTimeout: 'fail' } },
  ],
};

describe('flow deploy integration', () => {
  test('compileFlows produces artifacts at expected paths', async () => {
    const artifacts = await compileFlows({
      projectId: 'proj-1',
      tenantId: 'tenant-1',
      flows: [sampleFlow],
    });

    // Verify the compiler-owned paths match what deployCompilation expects
    assert.ok(artifacts.compilerOwnedPaths.includes(FLOWS_REGISTRY_PATH));
    assert.ok(artifacts.compilerOwnedPaths.includes(FLOWS_WORKFLOW_MODULE_PATH));
    assert.ok(artifacts.compilerOwnedPaths.includes(FLOWS_TOPOLOGY_PATH));

    // Verify the artifacts have content
    assert.ok(artifacts.registryJson.length > 0);
    assert.ok(artifacts.workflowModule.length > 0);
    assert.ok(artifacts.topologyJson.length > 0);
  });

  test('flow artifacts can be merged into a generatedFiles record', async () => {
    const artifacts = await compileFlows({
      projectId: 'proj-1',
      tenantId: 'tenant-1',
      flows: [sampleFlow],
    });

    // Simulate what deployCompilation.ts does
    const generatedFiles = {
      '.specy/generated/runtime-config.json': '{}',
      '.specy/generated/runtime.ts': '// runtime',
    };

    generatedFiles[FLOWS_REGISTRY_PATH] = artifacts.registryJson;
    generatedFiles[FLOWS_WORKFLOW_MODULE_PATH] = artifacts.workflowModule;
    generatedFiles[FLOWS_TOPOLOGY_PATH] = artifacts.topologyJson;

    assert.ok(generatedFiles[FLOWS_REGISTRY_PATH]);
    assert.ok(generatedFiles[FLOWS_WORKFLOW_MODULE_PATH]);
    assert.ok(generatedFiles[FLOWS_TOPOLOGY_PATH]);
    assert.equal(Object.keys(generatedFiles).length, 5);
  });

  test('package.json patch merges @specy/flows dependency', async () => {
    const artifacts = await compileFlows({
      projectId: 'proj-1',
      tenantId: 'tenant-1',
      flows: [sampleFlow],
    });

    // Simulate what deployCompilation.ts does
    const existingPackageJson = {
      name: 'my-project',
      dependencies: {
        '@specy/edge-runtime': '0.4.0',
        'astro': '^7.0.0',
      },
    };

    const merged = {
      ...existingPackageJson,
      dependencies: {
        ...existingPackageJson.dependencies,
        ...artifacts.packageJsonPatch.dependencies,
      },
    };

    assert.equal(merged.dependencies['@specy/edge-runtime'], '0.4.0');
    assert.equal(merged.dependencies['@specy/flows'], '0.1.0');
    assert.equal(merged.dependencies['astro'], '^7.0.0');
  });

  test('flow digests are deterministic across compiles', async () => {
    const a1 = await compileFlows({
      projectId: 'proj-1',
      tenantId: 'tenant-1',
      flows: [sampleFlow],
    });
    const a2 = await compileFlows({
      projectId: 'proj-1',
      tenantId: 'tenant-1',
      flows: [sampleFlow],
    });

    assert.equal(a1.combinedDigest, a2.combinedDigest);
    assert.equal(a1.digests['order-fulfillment'], a2.digests['order-fulfillment']);
  });

  test('flow digest changes when flow definition changes', async () => {
    const a1 = await compileFlows({
      projectId: 'proj-1',
      tenantId: 'tenant-1',
      flows: [sampleFlow],
    });
    const a2 = await compileFlows({
      projectId: 'proj-1',
      tenantId: 'tenant-1',
      flows: [{ ...sampleFlow, title: 'Geänderter Titel' }],
    });

    assert.notEqual(a1.combinedDigest, a2.combinedDigest);
    assert.notEqual(a1.digests['order-fulfillment'], a2.digests['order-fulfillment']);
  });

  test('empty flows array produces no flow artifacts', async () => {
    const artifacts = await compileFlows({
      projectId: 'proj-1',
      tenantId: 'tenant-1',
      flows: [],
    });

    const registry = JSON.parse(artifacts.registryJson);
    assert.deepEqual(registry.flows, {});
    assert.deepEqual(registry.digests, {});
  });

  test('multiple flows produce combined digest covering all', async () => {
    const flow2 = {
      id: 'send-mail',
      title: 'Mail senden',
      trigger: { kind: 'manual' },
      steps: [
        { id: 'send', kind: 'specy.http', config: { method: 'POST', url: '${params.mailUrl}' } },
      ],
    };

    const artifacts = await compileFlows({
      projectId: 'proj-1',
      tenantId: 'tenant-1',
      flows: [sampleFlow, flow2],
    });

    assert.equal(Object.keys(artifacts.digests).length, 2);
    assert.ok(artifacts.digests['order-fulfillment']);
    assert.ok(artifacts.digests['send-mail']);

    const registry = JSON.parse(artifacts.registryJson);
    assert.ok(registry.flows['order-fulfillment']);
    assert.ok(registry.flows['send-mail']);
  });

  test('workflow module contains all flow IDs', async () => {
    const flow2 = {
      id: 'send-mail',
      title: 'Mail senden',
      trigger: { kind: 'manual' },
      steps: [
        { id: 'send', kind: 'specy.http', config: { method: 'POST', url: '${params.mailUrl}' } },
      ],
    };

    const artifacts = await compileFlows({
      projectId: 'proj-1',
      tenantId: 'tenant-1',
      flows: [sampleFlow, flow2],
    });

    assert.ok(artifacts.workflowModule.includes('order-fulfillment'));
    assert.ok(artifacts.workflowModule.includes('send-mail'));
  });

  test('topology covers all flows', async () => {
    const flow2 = {
      id: 'send-mail',
      title: 'Mail senden',
      trigger: { kind: 'manual' },
      steps: [
        { id: 'send', kind: 'specy.http', config: { method: 'POST', url: '${params.mailUrl}' } },
      ],
    };

    const artifacts = await compileFlows({
      projectId: 'proj-1',
      tenantId: 'tenant-1',
      flows: [sampleFlow, flow2],
    });

    const topology = JSON.parse(artifacts.topologyJson);
    assert.ok(topology.flows['order-fulfillment']);
    assert.ok(topology.flows['send-mail']);
  });
});
