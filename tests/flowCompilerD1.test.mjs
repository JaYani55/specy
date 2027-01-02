import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { compileFlows, generateWorkflowModule } from '../api/lib/flowCompiler.ts';

const sampleFlow = {
  id: 'order-fulfillment',
  title: 'Bestellung abschließen',
  trigger: { kind: 'manual' },
  steps: [
    { id: 'load-order', kind: 'specy.objects.read', config: { objectType: 'order', objectId: '${params.orderId}' } },
    { id: 'list-orders', kind: 'specy.objects.list', config: { objectType: 'order' } },
    { id: 'list-schemas', kind: 'specy.schemas.list', config: {} },
    { id: 'get-schema', kind: 'specy.schemas.get', config: { schemaId: '${params.schemaId}' } },
    { id: 'read-form', kind: 'specy.forms.read', config: { formId: '${params.formId}' } },
    { id: 'read-product', kind: 'specy.products.read', config: { productId: '${params.productId}' } },
    { id: 'list-products', kind: 'specy.products.list', config: {} },
  ],
};

const runtimeConfig = {
  expectedIssuer: 'https://test.supabase.co/auth/v1',
  jwksUrl: 'https://test.supabase.co/auth/v1/.well-known/jwks.json',
  specyApiOrigin: 'https://api.example.com',
};

describe('D1-enabled code generation', () => {
  test('includes edge-runtime imports when runtime config is present', async () => {
    const artifacts = await compileFlows({
      projectId: 'proj-1',
      tenantId: 'tenant-1',
      flows: [sampleFlow],
      runtimeConfig,
    });

    assert.ok(artifacts.workflowModule.includes("from '@specy/edge-runtime'"));
    assert.ok(artifacts.workflowModule.includes('createSpecyD1Binding'));
    assert.ok(artifacts.workflowModule.includes('SpecyAuthenticator'));
  });

  test('embeds runtime config in the registry', async () => {
    const artifacts = await compileFlows({
      projectId: 'proj-1',
      tenantId: 'tenant-1',
      flows: [sampleFlow],
      runtimeConfig,
    });

    const registry = JSON.parse(artifacts.registryJson);
    assert.ok(registry.runtimeConfig);
    assert.equal(registry.runtimeConfig.tenantId, 'tenant-1');
    assert.equal(registry.runtimeConfig.projectId, 'proj-1');
    assert.equal(registry.runtimeConfig.expectedIssuer, runtimeConfig.expectedIssuer);
    assert.equal(registry.runtimeConfig.jwksUrl, runtimeConfig.jwksUrl);
  });

  test('generates getD1Binding helper method', async () => {
    const artifacts = await compileFlows({
      projectId: 'proj-1',
      tenantId: 'tenant-1',
      flows: [sampleFlow],
      runtimeConfig,
    });

    assert.ok(artifacts.workflowModule.includes('private getD1Binding()'));
    assert.ok(artifacts.workflowModule.includes('createSpecyD1Binding(this.env.APP_DB'));
    assert.ok(artifacts.workflowModule.includes('expectedTenantId: rc.tenantId'));
    assert.ok(artifacts.workflowModule.includes('expectedProjectId: rc.projectId'));
  });

  test('generates getIdentity helper method', async () => {
    const artifacts = await compileFlows({
      projectId: 'proj-1',
      tenantId: 'tenant-1',
      flows: [sampleFlow],
      runtimeConfig,
    });

    assert.ok(artifacts.workflowModule.includes('private async getIdentity('));
    assert.ok(artifacts.workflowModule.includes('__customerToken'));
    assert.ok(artifacts.workflowModule.includes('new SpecyAuthenticator'));
    assert.ok(artifacts.workflowModule.includes('authenticator.authenticate'));
  });

  test('generates D1 access code for objects.read', async () => {
    const artifacts = await compileFlows({
      projectId: 'proj-1',
      tenantId: 'tenant-1',
      flows: [sampleFlow],
      runtimeConfig,
    });

    assert.ok(artifacts.workflowModule.includes("case 'specy.objects.read':"));
    assert.ok(artifacts.workflowModule.includes('binding.getObject(identity, objectType, objectId)'));
    assert.ok(!artifacts.workflowModule.includes('runtime_adapter_required'));
  });

  test('generates D1 access code for all D1 step kinds', async () => {
    const artifacts = await compileFlows({
      projectId: 'proj-1',
      tenantId: 'tenant-1',
      flows: [sampleFlow],
      runtimeConfig,
    });

    // objects.list
    assert.ok(artifacts.workflowModule.includes('binding.listObjects(identity, objectType'));
    // schemas.list
    assert.ok(artifacts.workflowModule.includes('binding.listPages(identity'));
    // schemas.get
    assert.ok(artifacts.workflowModule.includes('binding.getPage(identity, schemaId)'));
    // forms.read
    assert.ok(artifacts.workflowModule.includes("binding.getObject(identity, 'form', formId)"));
    // products.read
    assert.ok(artifacts.workflowModule.includes("binding.getObject(identity, 'product', productId)"));
    // products.list
    assert.ok(artifacts.workflowModule.includes("binding.listObjects(identity, 'product'"));
  });

  test('falls back to error when runtime config is absent', async () => {
    const artifacts = await compileFlows({
      projectId: 'proj-1',
      tenantId: 'tenant-1',
      flows: [sampleFlow],
      // No runtimeConfig
    });

    assert.ok(!artifacts.workflowModule.includes("from '@specy/edge-runtime'"));
    assert.ok(artifacts.workflowModule.includes('runtime_config_missing'));
    assert.ok(artifacts.workflowModule.includes('D1-Zugriff benötigt Runtime-Konfiguration'));
  });

  test('registry without runtime config has no runtimeConfig field', async () => {
    const artifacts = await compileFlows({
      projectId: 'proj-1',
      tenantId: 'tenant-1',
      flows: [sampleFlow],
    });

    const registry = JSON.parse(artifacts.registryJson);
    assert.equal(registry.runtimeConfig, undefined);
  });

  test('HTTP-only flows work without runtime config', async () => {
    const httpOnlyFlow = {
      id: 'http-only',
      title: 'HTTP Only',
      trigger: { kind: 'manual' },
      steps: [
        { id: 'call-api', kind: 'specy.http', config: { method: 'GET', url: 'https://example.com' } },
      ],
    };

    const artifacts = await compileFlows({
      projectId: 'proj-1',
      tenantId: 'tenant-1',
      flows: [httpOnlyFlow],
    });

    // Should compile without errors
    assert.ok(artifacts.workflowModule.includes("case 'specy.http':"));
    assert.ok(artifacts.workflowModule.includes('fetchFn(url'));
  });

  test('generated code is deterministic with runtime config', async () => {
    const a1 = await compileFlows({
      projectId: 'proj-1',
      tenantId: 'tenant-1',
      flows: [sampleFlow],
      runtimeConfig,
    });
    const a2 = await compileFlows({
      projectId: 'proj-1',
      tenantId: 'tenant-1',
      flows: [sampleFlow],
      runtimeConfig,
    });

    assert.equal(a1.workflowModule, a2.workflowModule);
    assert.equal(a1.registryJson, a2.registryJson);
  });
});
