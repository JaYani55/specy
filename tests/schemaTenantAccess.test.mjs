/**
 * Unit tests for the schema/page tenant-match rule
 * (src/utils/schemaTenantAccess.ts) that guards opening and saving schema
 * pages in the PageBuilder.
 *
 * Regression guard: the seeded default schemas ('blog', 'service-product')
 * are global (tenant_id null, owner_user_id null) and visible to every
 * authenticated user, while pages created under them via the API are stamped
 * with the creator's workspace (DB default current_tenant_id). The old strict
 * equality check (page.tenant_id ?? null) !== (schema.tenant_id ?? null) made
 * such pages unopenable ("PageBuilder could not open this content") — even for
 * their own creator. Global schemas must be tenant-agnostic containers;
 * tenant-bound schemas still require an exact match.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pageMatchesSchemaTenant } from '../src/utils/schemaTenantAccess.ts';

const TENANT_A = '11111111-1111-1111-1111-111111111111';
const TENANT_B = '22222222-2222-2222-2222-222222222222';

test('tenant-bound schemas require an exact tenant match', () => {
  assert.equal(pageMatchesSchemaTenant(TENANT_A, TENANT_A), true);
  assert.equal(pageMatchesSchemaTenant(TENANT_A, TENANT_B), false);
  assert.equal(pageMatchesSchemaTenant(TENANT_A, null), false);
  assert.equal(pageMatchesSchemaTenant(TENANT_A, undefined), false);
});

test('global default schemas (tenant_id null) accept any page tenant', () => {
  // Global schema + workspace-stamped page (API path) — the regression case.
  assert.equal(pageMatchesSchemaTenant(null, TENANT_A), true);
  // Global schema + console-created page (tenant_id null).
  assert.equal(pageMatchesSchemaTenant(null, null), true);
  assert.equal(pageMatchesSchemaTenant(null, undefined), true);
  assert.equal(pageMatchesSchemaTenant(undefined, TENANT_A), true);
});
