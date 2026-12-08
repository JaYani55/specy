/**
 * entityVisibility.test.mjs — unit tests for the "Wer kann das sehen?"
 * explainer logic (api/lib/entityVisibility.ts).
 *
 * Locks in the console-scope contract from
 * 202612070001_console_published_scope_fix.sql: tenant-owned rows are
 * membership-only in the console; published tenant content reaches the public
 * web only through the anon/public delivery surfaces; system-owned rows are
 * platform surface (all authenticated users), published variants also
 * anon-readable unless token-gated.
 */

import { test, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  computeEntityVisibility,
  isSystemOwned,
} from '../api/lib/entityVisibility.ts';

const TENANT_CTX = {
  tenantName: 'Bergsport Akademie',
  callerIsOwner: true,
  callerIsTenantMember: true,
};

const keys = (audiences) => audiences.map((a) => a.key);

describe('page visibility', () => {
  const row = {
    id: 'p1',
    name: 'Preisliste',
    tenant_id: 't1',
    owner_user_id: 'u1',
    status: 'draft',
    api_token_required: false,
  };

  it('draft, tenant-owned: owner + workspace only', () => {
    assert.deepEqual(keys(computeEntityVisibility('page', row, TENANT_CTX)), ['owner', 'workspace']);
  });

  it('published, tenant-owned: public web reachable via anon surfaces', () => {
    const audiences = computeEntityVisibility('page', { ...row, status: 'published' }, TENANT_CTX);
    assert.deepEqual(keys(audiences), ['owner', 'workspace', 'public_web']);
  });

  it('published + token-gated: token audience instead of open web', () => {
    const audiences = computeEntityVisibility(
      'page',
      { ...row, status: 'published', api_token_required: true },
      TENANT_CTX,
    );
    assert.deepEqual(keys(audiences), ['owner', 'workspace', 'public_token']);
  });

  it('system-owned published page: all authenticated + public web', () => {
    const audiences = computeEntityVisibility(
      'page',
      { ...row, owner_user_id: null, status: 'published' },
      TENANT_CTX,
    );
    assert.deepEqual(keys(audiences), ['system_users', 'public_web']);
  });
});

describe('form visibility', () => {
  const row = {
    id: 'f1',
    tenant_id: 't1',
    owner_user_id: 'u1',
    status: 'published',
    share_enabled: false,
    api_enabled: true,
    api_token_required: false,
  };

  it('published without share/api: members only', () => {
    const audiences = computeEntityVisibility('form', { ...row, api_enabled: false }, TENANT_CTX);
    assert.deepEqual(keys(audiences), ['owner', 'workspace']);
  });

  it('published + share enabled: public web', () => {
    const audiences = computeEntityVisibility('form', { ...row, share_enabled: true }, TENANT_CTX);
    assert.deepEqual(keys(audiences), ['owner', 'workspace', 'public_web']);
  });
});

describe('page_schema visibility', () => {
  it('tenant-owned registered schema: members + REST delivery audience', () => {
    const audiences = computeEntityVisibility(
      'page_schema',
      { id: 's1', tenant_id: 't1', owner_user_id: 'u1', registration_status: 'registered', is_default: false },
      TENANT_CTX,
    );
    assert.deepEqual(keys(audiences), ['owner', 'workspace', 'public_delivery']);
  });

  it('system-owned default schema: all authenticated + anon', () => {
    const audiences = computeEntityVisibility(
      'page_schema',
      { id: 's2', tenant_id: 't1', owner_user_id: null, registration_status: 'registered', is_default: true },
      TENANT_CTX,
    );
    assert.deepEqual(keys(audiences), ['system_users', 'public_web']);
  });
});

describe('llm_spec visibility', () => {
  it('global published+public spec: all authenticated + public API (CI-7)', () => {
    const audiences = computeEntityVisibility(
      'llm_spec',
      { id: 'l1', tenant_id: null, created_by: null, status: 'published', is_public: true },
      TENANT_CTX,
    );
    assert.deepEqual(keys(audiences), ['system_users', 'public_api']);
  });

  it('tenant-owned published+public spec: members only + spec endpoints, no system arm', () => {
    const audiences = computeEntityVisibility(
      'llm_spec',
      { id: 'l2', tenant_id: 't1', created_by: 'u1', status: 'published', is_public: true },
      TENANT_CTX,
    );
    assert.deepEqual(keys(audiences), ['owner', 'workspace', 'public_api']);
    assert.ok(!keys(audiences).includes('system_users'));
  });
});

describe('product/event visibility', () => {
  it('event with published delivery page: public web', () => {
    const audiences = computeEntityVisibility(
      'event',
      { id: 'e1', company: 'Klettern', tenant_id: 't1', page_id: 'p1' },
      { ...TENANT_CTX, linkedPageStatus: 'published' },
    );
    assert.deepEqual(keys(audiences), ['workspace', 'public_web']);
  });

  it('event with draft delivery page: members only', () => {
    const audiences = computeEntityVisibility(
      'event',
      { id: 'e1', company: 'Klettern', tenant_id: 't1', page_id: 'p1' },
      { ...TENANT_CTX, linkedPageStatus: 'draft' },
    );
    assert.deepEqual(keys(audiences), ['workspace']);
  });
});

describe('isSystemOwned', () => {
  it('owner_user_id IS NULL marks system-owned pages/forms/schemas/objects', () => {
    assert.equal(isSystemOwned('page', { owner_user_id: null }), true);
    assert.equal(isSystemOwned('form', { owner_user_id: 'u1' }), false);
    assert.equal(isSystemOwned('page_schema', {}), true);
    assert.equal(isSystemOwned('object', { owner_user_id: 'u1' }), false);
  });

  it('tenant_id IS NULL marks global llm_specs', () => {
    assert.equal(isSystemOwned('llm_spec', { tenant_id: null, created_by: 'u1' }), true);
    assert.equal(isSystemOwned('llm_spec', { tenant_id: 't1', created_by: 'u1' }), false);
  });
});
