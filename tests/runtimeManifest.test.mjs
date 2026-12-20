import assert from 'node:assert/strict';
import test from 'node:test';

import { filterRuntimeManifest, buildBuilderDiscovery } from '../api/lib/runtimeManifest.ts';

const hook = (overrides = {}) => ({
  target: 'pluradash.organization.overview.slot',
  scope: 'ui',
  kind: 'slot',
  status: 'wired',
  description: 'Org overview slot',
  provider: 'pluradash',
  runtime_tiers: ['tier1_slot', 'tier2_bridge'],
  contract_version: '1.0.0',
  contract_schema: { type: 'object' },
  required_entitlement: null,
  deprecated_since: null,
  ...overrides,
});

const installation = (overrides = {}) => ({
  id: 'inst-1',
  plugin_slug: 'org-dashboard',
  enabled: true,
  allowed_roles: [],
  manifest: { declared_slots: ['pluradash.organization.overview.slot'], declared_actions: ['pluradash.wallet.summary'] },
  daily_action_quota: null,
  ...overrides,
});

const input = (overrides = {}) => ({
  hookRows: [hook()],
  installations: [installation()],
  callerTenantRoles: ['tenant-admin'],
  enabledProviders: ['pluradash'],
  ...overrides,
});

// ─── Execution view (GET /api/runtime-hooks/manifest, <RuntimeSlot />) ─────

test('execution view: providers without enabled build-time visibility vanish', () => {
  const manifest = filterRuntimeManifest(input({ enabledProviders: [] }));
  assert.deepEqual(manifest.hooks, []);
});

test('execution view: disabled installations are ignored', () => {
  const manifest = filterRuntimeManifest(input({ installations: [installation({ enabled: false })] }));
  assert.deepEqual(manifest.hooks, []);
});

test('execution view: role-gated installations are hidden from callers without the role', () => {
  const hidden = filterRuntimeManifest(input({ installations: [installation({ allowed_roles: ['super-admin'] })] }));
  assert.deepEqual(hidden.hooks, []);
  const visible = filterRuntimeManifest(input({ installations: [installation({ allowed_roles: ['super-admin'] })], callerTenantRoles: ['super-admin'] }));
  assert.equal(visible.hooks.length, 1);
});

test('execution view: only installation-DECLARED targets are mountable', () => {
  const manifest = filterRuntimeManifest(input({
    hookRows: [
      hook(),
      hook({ target: 'pluradash.secret.slot', kind: 'slot', runtime_tiers: ['tier1_slot'] }),
    ],
  }));
  assert.deepEqual(manifest.hooks.map((h) => h.target), ['pluradash.organization.overview.slot']);
});

test('execution view: build_time-only and unwired targets are never exposed', () => {
  const manifest = filterRuntimeManifest(input({
    hookRows: [
      hook(),
      hook({ target: 'mcp.tools', kind: 'transform', runtime_tiers: ['build_time'] }),
      hook({ target: 'pluradash.wallet.summary', kind: 'action', runtime_tiers: ['tier1_action'] }),
      hook({ target: 'unwired.slot', status: 'unwired' }),
    ],
  }));
  assert.deepEqual(manifest.hooks.map((h) => h.target).sort(), [
    'pluradash.organization.overview.slot',
    'pluradash.wallet.summary',
  ]);
});

// One installation may mix providers: a declared CORE target is mountable.
test('execution view: installations may declare cross-provider (core) targets', () => {
  const manifest = filterRuntimeManifest(input({
    hookRows: [
      hook(),
      hook({ target: 'core.dashboard.widget', provider: 'core', kind: 'slot', runtime_tiers: ['tier1_slot'] }),
    ],
    installations: [installation({
      manifest: { declared_slots: ['pluradash.organization.overview.slot', 'core.dashboard.widget'], declared_actions: [] },
    })],
  }));
  assert.deepEqual(manifest.hooks.map((h) => h.target).sort(), [
    'core.dashboard.widget',
    'pluradash.organization.overview.slot',
  ]);
});

// ─── Builder discovery view (MCP get_runtime_plugin_schema) ────────────────

// THE chicken-and-egg fix: discovery must NOT require an existing
// installation or declaration — otherwise the coding agent can never author
// its first runtime plugin.
test('discovery works WITHOUT any tenant_runtime_plugins row', () => {
  const discovery = buildBuilderDiscovery(input({ installations: [] }));
  assert.deepEqual(discovery.hooks.map((h) => h.target), ['pluradash.organization.overview.slot']);
  assert.deepEqual(discovery.installations, []);
});

test('discovery includes undeclared targets of visible providers', () => {
  const discovery = buildBuilderDiscovery(input({
    hookRows: [
      hook(),
      hook({ target: 'pluradash.secret.slot', kind: 'slot', runtime_tiers: ['tier1_slot'] }),
      hook({ target: 'mcp.tools', kind: 'transform', runtime_tiers: ['build_time'] }),
      hook({ target: 'hidden.slot', kind: 'slot', runtime_tiers: ['tier1_slot'], provider: 'other-plugin' }),
    ],
  }));
  assert.deepEqual(discovery.hooks.map((h) => h.target).sort(), [
    'pluradash.organization.overview.slot',
    'pluradash.secret.slot',
  ]);
});

test('discovery respects provider visibility and role gates on installations', () => {
  const discovery = buildBuilderDiscovery(input({
    enabledProviders: [],
    installations: [installation({ allowed_roles: ['super-admin'] })],
  }));
  assert.deepEqual(discovery.hooks, []);
  assert.deepEqual(discovery.installations, []);
});

// Core Tier 1 block primitives with their props schemas — required so the
// coding agent can author valid slot_config block shapes.
test('discovery surfaces the core Tier 1 block registry schemas', () => {
  const discovery = buildBuilderDiscovery(input());
  const types = discovery.blocks.map((block) => block.type);
  for (const expected of ['kpi_card', 'data_table', 'chart', 'schema_form']) {
    assert.ok(types.includes(expected), `missing block primitive in discovery: ${expected}`);
  }
  const kpi = discovery.blocks.find((block) => block.type === 'kpi_card');
  assert.ok(kpi.propsSchema.properties.label);
});

// Sanitization: neither view may ever carry internal source paths.
test('both views strip internal source paths', () => {
  for (const view of [filterRuntimeManifest(input()), buildBuilderDiscovery(input())]) {
    const serialized = JSON.stringify(view);
    assert.ok(!serialized.includes('source_file'));
    assert.ok(!serialized.includes('dispatch_point'));
    assert.ok(!serialized.includes('dispatchPoint'));
    assert.ok(!serialized.includes('sourceFile'));
  }
});
