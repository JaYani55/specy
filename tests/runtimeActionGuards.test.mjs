import assert from 'node:assert/strict';
import test from 'node:test';

import {
  evaluateRuntimeActionGuards,
  isRootScope,
  passesAllowedRoles,
  isDeclaredAction,
  isProviderVisibleForTenant,
  isInvokableActionContract,
  hasEntitlement,
  isWithinDailyQuota,
  validateAgainstSchema,
} from '../api/lib/runtimeActionGuards.ts';

const caller = (overrides = {}) => ({
  userId: 'user-1',
  tenantId: 'tenant-1',
  subTenantId: null,
  tenantRoles: ['tenant-admin'],
  entitlements: [],
  ...overrides,
});

const installation = (overrides = {}) => ({
  id: 'inst-1',
  tenant_id: 'tenant-1',
  plugin_slug: 'org-dashboard',
  enabled: true,
  allowed_roles: [],
  manifest: { declared_slots: [], declared_actions: ['pluradash.wallet.summary'] },
  daily_action_quota: null,
  ...overrides,
});

const contract = (overrides = {}) => ({
  target: 'pluradash.wallet.summary',
  provider: 'pluradash',
  status: 'wired',
  runtime_tiers: ['tier1_action'],
  contract_schema: { type: 'object', properties: { period: { type: 'string', enum: ['7d', '30d', '90d'] } }, additionalProperties: false },
  required_entitlement: null,
  ...overrides,
});

const baseGuard = (overrides = {}) => ({
  caller: caller(),
  installation: installation(),
  contract: contract(),
  target: 'pluradash.wallet.summary',
  input: {},
  actionsLoggedToday: 0,
  providerEnabledForTenant: true,
  ...overrides,
});

// Boundary chain — happy path passes every gate.
test('a fully authorized runtime action passes all guards', () => {
  assert.equal(evaluateRuntimeActionGuards(baseGuard()), null);
});

// 1. Root scope (K9): sub-workspace identities can never invoke runtime actions.
test('sub-tenant scope is rejected with 403 (K9)', () => {
  const failure = evaluateRuntimeActionGuards(baseGuard({ caller: caller({ subTenantId: 'sub-1' }) }));
  assert.equal(failure.code, 'sub_scope_forbidden');
  assert.equal(failure.status, 403);
});

// 2. Fail-closed installation checks — missing/disabled/foreign tenant → 404.
test('missing, disabled or foreign installations return 404 (fail-closed)', () => {
  assert.equal(evaluateRuntimeActionGuards(baseGuard({ installation: null })).code, 'installation_not_found');
  assert.equal(evaluateRuntimeActionGuards(baseGuard({ installation: installation({ enabled: false }) })).code, 'installation_not_found');
  const foreign = evaluateRuntimeActionGuards(baseGuard({ caller: caller({ tenantId: 'tenant-2' }) }));
  assert.equal(foreign.code, 'installation_not_found');
  assert.equal(foreign.status, 404);
});

// 3. Role gate.
test('role gate admits every member on empty allowlist, filters otherwise', () => {
  assert.ok(passesAllowedRoles(['member'], []));
  assert.ok(passesAllowedRoles(['tenant-admin'], ['tenant-admin']));
  assert.ok(!passesAllowedRoles(['member'], ['tenant-admin']));
  const failure = evaluateRuntimeActionGuards(baseGuard({ installation: installation({ allowed_roles: ['super-admin'] }) }));
  assert.equal(failure.code, 'role_denied');
  assert.equal(failure.status, 403);
});

// 4. Manifest allowlist (least privilege) — installations may mix providers,
//    so namespace ownership is per-TARGET via the hook contract + provider
//    visibility, not bound to the installation row.
test('undeclared targets return 404; cross-provider declarations are allowed', () => {
  assert.ok(!isDeclaredAction(installation(), 'pluradash.other.action'));
  const undeclared = evaluateRuntimeActionGuards(baseGuard({ target: 'pluradash.other.action' }));
  assert.equal(undeclared.code, 'target_not_declared');
  assert.equal(undeclared.status, 404);

  // A core target declared by the installation passes namespace checks —
  // provider visibility is evaluated separately.
  const coreTarget = evaluateRuntimeActionGuards(baseGuard({
    target: 'core.dashboard.action',
    contract: contract({ target: 'core.dashboard.action', provider: 'core' }),
    installation: installation({ manifest: { declared_slots: [], declared_actions: ['core.dashboard.action'] } }),
  }));
  assert.equal(coreTarget, null);
});

// 5b. Provider visibility: the target's provider must be enabled for the tenant.
test('targets of providers invisible to the tenant return 404 (fail-closed)', () => {
  assert.ok(!isProviderVisibleForTenant('pluradash', []));
  assert.ok(isProviderVisibleForTenant('core', []));
  assert.ok(isProviderVisibleForTenant('pluradash', ['pluradash']));
  const failure = evaluateRuntimeActionGuards(baseGuard({ providerEnabledForTenant: false }));
  assert.equal(failure.code, 'target_not_found');
  assert.equal(failure.status, 404);
});

// 5. Hook contract: must exist, be wired, and be a runtime action tier.
test('unwired, missing or slot-only contracts are not invokable', () => {
  assert.ok(!isInvokableActionContract(null));
  assert.ok(!isInvokableActionContract(contract({ status: 'unwired' })));
  assert.ok(!isInvokableActionContract(contract({ runtime_tiers: ['build_time'] })));
  assert.ok(!isInvokableActionContract(contract({ runtime_tiers: ['tier1_slot'] })));
  assert.ok(isInvokableActionContract(contract({ runtime_tiers: ['tier1_action', 'tier2_bridge'] })));
  assert.equal(evaluateRuntimeActionGuards(baseGuard({ contract: null })).code, 'target_not_found');
});

// 6. Entitlement gate (K10) — fail-closed.
test('entitlement gate denies sessions without the claim', () => {
  assert.ok(hasEntitlement(caller(), null));
  assert.ok(!hasEntitlement(caller(), 'paid_seat'));
  assert.ok(hasEntitlement(caller({ entitlements: ['paid_seat'] }), 'paid_seat'));
  const failure = evaluateRuntimeActionGuards(baseGuard({ contract: contract({ required_entitlement: 'paid_seat' }) }));
  assert.equal(failure.code, 'entitlement_required');
  assert.equal(failure.status, 403);
});

// 7. Input contract validation.
test('input is validated against the hook contract schema', () => {
  assert.equal(evaluateRuntimeActionGuards(baseGuard({ input: { period: '30d' } })), null);
  const badEnum = evaluateRuntimeActionGuards(baseGuard({ input: { period: 'forever' } }));
  assert.equal(badEnum.code, 'invalid_input');
  assert.equal(badEnum.status, 400);
  const extra = evaluateRuntimeActionGuards(baseGuard({ input: { period: '30d', smuggled: 'x' } }));
  assert.equal(extra.code, 'invalid_input');
  // No schema on the contract → no input validation gate.
  assert.equal(evaluateRuntimeActionGuards(baseGuard({ contract: contract({ contract_schema: null }), input: { anything: 1 } })), null);
});

// 8. Daily quota.
test('quota gate allows unlimited when null and blocks at the limit', () => {
  assert.ok(isWithinDailyQuota(null, 9999));
  assert.ok(isWithinDailyQuota(5, 4));
  assert.ok(!isWithinDailyQuota(5, 5));
  const failure = evaluateRuntimeActionGuards(baseGuard({ installation: installation({ daily_action_quota: 3 }), actionsLoggedToday: 3 }));
  assert.equal(failure.code, 'quota_exhausted');
  assert.equal(failure.status, 429);
});

// JSON Schema subset details.
test('schema validator handles types, required, additionalProperties and bounds', () => {
  const schema = {
    type: 'object',
    properties: {
      name: { type: 'string', minLength: 2, maxLength: 5 },
      count: { type: 'integer', minimum: 0, maximum: 10 },
      tags: { type: 'array', maxItems: 2, items: { type: 'string' } },
      flag: { type: 'boolean' },
    },
    required: ['name'],
    additionalProperties: false,
  };
  assert.deepEqual(validateAgainstSchema({ name: 'ab', count: 3, tags: ['a'], flag: true }, schema), []);
  assert.ok(validateAgainstSchema({ count: 3 }, schema).some((i) => i.message.includes('required')));
  assert.ok(validateAgainstSchema({ name: 'abcdef' }, schema).some((i) => i.message.includes('maxLength')));
  assert.ok(validateAgainstSchema({ name: 'a', count: -1 }, schema).some((i) => i.message.includes('minimum')));
  assert.ok(validateAgainstSchema({ name: 'ab', tags: ['a', 'b', 'c'] }, schema).some((i) => i.message.includes('maxItems')));
  assert.ok(validateAgainstSchema({ name: 'ab', rogue: 1 }, schema).some((i) => i.message.includes('additional property')));

  // Union types (string | number) are supported.
  assert.deepEqual(validateAgainstSchema(42, { type: ['string', 'number'] }), []);
  assert.ok(validateAgainstSchema(true, { type: ['string', 'number'] }).length > 0);

  // Unknown types fail closed.
  assert.ok(validateAgainstSchema('x', { type: 'float128' }).some((i) => i.message.includes('unsupported')));

  // Missing schema fragment fails closed.
  assert.ok(validateAgainstSchema({ a: 1 }, null).length > 0);
});
