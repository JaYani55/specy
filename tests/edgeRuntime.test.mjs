import assert from 'node:assert/strict';
import test from 'node:test';

import {
  canAccessEntity,
  createSpecyD1Binding,
  projectByReadPaths,
} from '../packages/edge-runtime/index.ts';

const NOW = 1_000_000;

function base64url(value) {
  return Buffer.from(value).toString('base64url');
}

async function identityProvider() {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  jwk.kid = 'test-key';
  jwk.alg = 'RS256';
  jwk.use = 'sig';

  return {
    jwk,
    async token(overrides = {}) {
      const nowSeconds = Math.floor(NOW / 1000);
      const header = base64url(JSON.stringify({ alg: 'RS256', kid: 'test-key', typ: 'JWT' }));
      const payload = base64url(JSON.stringify({
        sub: 'user-1',
        tenant_id: 'tenant-1',
        sub_tenant_id: null,
        tenant_roles: ['reader'],
        is_tenant_admin: false,
        token_audiences: ['specy-customer-app', 'authenticated'],
        aud: 'authenticated',
        iat: nowSeconds,
        exp: nowSeconds + 600,
        ...overrides,
      }));
      const data = new TextEncoder().encode(`${header}.${payload}`);
      const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, data);
      return `${header}.${payload}.${base64url(signature)}`;
    },
  };
}

class FakeStatement {
  constructor(db, query) {
    this.db = db;
    this.query = query;
    this.params = [];
  }
  bind(...params) {
    this.params = params;
    return this;
  }
  async all() {
    return { results: this.db.handler(this.query, this.params) };
  }
  async first() {
    const { results } = await this.all();
    return results[0] ?? null;
  }
}

class FakeDb {
  constructor(handler) {
    this.handler = handler;
  }
  prepare(query) {
    return new FakeStatement(this, query);
  }
}

const pages = [
  { id: 'page-1', tenant_id: 'tenant-1', sub_tenant_id: null, visibility: 'public', status: 'published', name: 'Public' },
  { id: 'page-2', tenant_id: 'tenant-2', sub_tenant_id: null, visibility: 'public', status: 'published', name: 'Other tenant' },
  { id: 'page-3', tenant_id: 'tenant-1', sub_tenant_id: 'sub-1', visibility: 'sub_tenant', status: 'published', name: 'Own sub' },
  { id: 'page-4', tenant_id: 'tenant-1', sub_tenant_id: 'sub-2', visibility: 'sub_tenant', status: 'published', name: 'Other sub' },
];

const objects = [
  { id: 'obj-1', tenant_id: 'tenant-1', sub_tenant_id: null, visibility: 'public', requires_auth: false, api_enabled: 1, status: 'published', data: JSON.stringify({ title: 'Public', secret: 'hidden' }) },
  { id: 'obj-2', tenant_id: 'tenant-1', sub_tenant_id: null, visibility: 'granted', requires_auth: true, api_enabled: 1, status: 'published', data: JSON.stringify({ title: 'Granted', secret: 'hidden', nested: { publicField: 'yes', privateField: 'no' } }) },
  { id: 'obj-3', tenant_id: 'tenant-1', sub_tenant_id: null, visibility: 'granted', requires_auth: true, api_enabled: 1, status: 'published', data: JSON.stringify({ secret: 'hidden' }) },
  { id: 'obj-4', tenant_id: 'tenant-1', sub_tenant_id: 'sub-1', visibility: 'sub_tenant', requires_auth: true, api_enabled: 1, status: 'published', data: JSON.stringify({ title: 'Own sub' }) },
  { id: 'obj-5', tenant_id: 'tenant-1', sub_tenant_id: 'sub-2', visibility: 'sub_tenant', requires_auth: true, api_enabled: 1, status: 'published', data: JSON.stringify({ title: 'Other sub' }) },
];

const grants = [
  { entity_type: 'object', entity_id: 'obj-2', grantee_kind: 'tenant_role', grantee_id: 'reader' },
];

const policies = [
  { scope_key: '', role_name: 'reader', read_paths_json: JSON.stringify(['/title', '/nested/publicField']) },
];

function fakeDb() {
  return new FakeDb((query, params) => {
    if (query.includes('FROM _specy_entry_grants')) return grants;
    if (query.includes('FROM _specy_role_policies')) return policies;
    if (query.includes('FROM pages')) {
      return pages.filter((row) => row.tenant_id === params[0] && (params.length < 2 || row.id === params[1]));
    }
    if (query.includes('FROM objects')) {
      return objects.filter((row) => row.tenant_id === params[0] && (params.length < 2 || row.id === params[1]));
    }
    throw new Error(`Unexpected query: ${query}`);
  });
}

async function runtime(identity, tokenOverrides = {}) {
  const idp = await identityProvider();
  const token = await idp.token(tokenOverrides);
  const binding = createSpecyD1Binding(fakeDb(), {
    expectedTenantId: 'tenant-1',
    jwksUrl: 'https://identity.test/jwks',
    fetchFn: async () => new Response(JSON.stringify({ keys: [idp.jwk] }), { status: 200 }),
    now: () => NOW,
  });
  return { binding, identity: await binding.authenticate(new Request('https://app.test', { headers: { Authorization: `Bearer ${token}` } })) };
}

test('authenticates a signed customer-app JWT with tenant and audience pinning', async () => {
  const { identity } = await runtime();
  assert.equal(identity.userId, 'user-1');
  assert.equal(identity.tenantId, 'tenant-1');
  assert.deepEqual(identity.tenantRoles, ['reader']);
});

test('rejects wrong tenant, wrong audience, expired and tampered tokens', async () => {
  await assert.rejects(runtime(null, { tenant_id: 'tenant-2' }), (error) => error.code === 'tenant_mismatch');
  await assert.rejects(runtime(null, { token_audiences: ['specy-mcp', 'authenticated'] }), (error) => error.code === 'audience_denied');
  await assert.rejects(runtime(null, { exp: Math.floor(NOW / 1000) - 60 }), (error) => error.code === 'token_expired');

  const idp = await identityProvider();
  const token = await idp.token();
  const tampered = `${token.slice(0, -2)}xx`;
  const binding = createSpecyD1Binding(fakeDb(), {
    expectedTenantId: 'tenant-1',
    jwksUrl: 'https://identity.test/jwks',
    fetchFn: async () => new Response(JSON.stringify({ keys: [idp.jwk] }), { status: 200 }),
    now: () => NOW,
  });
  await assert.rejects(
    binding.authenticate(new Request('https://app.test', { headers: { Authorization: `Bearer ${tampered}` } })),
    (error) => error.code === 'invalid_signature',
  );
});

test('enforces page visibility, grants and sub-workspace isolation', async () => {
  const { binding, identity } = await runtime(null, { sub_tenant_id: 'sub-1' });
  const visible = await binding.listPages(identity);
  assert.deepEqual(visible.map((row) => row.id).sort(), ['page-1', 'page-3']);
  assert.equal(await binding.getPage(identity, 'page-4'), null);
  assert.equal(await binding.getPage(identity, 'page-2'), null);
});

test('root granted objects require grants and restricted roles receive only read paths', async () => {
  const { binding, identity } = await runtime(null, { sub_tenant_id: 'sub-1' });
  const visible = await binding.listObjects(identity);
  const ids = visible.map((row) => row.id).sort();
  assert.deepEqual(ids, ['obj-1', 'obj-2', 'obj-4']);
  const granted = visible.find((row) => row.id === 'obj-2');
  assert.deepEqual(granted.data, { title: 'Granted', nested: { publicField: 'yes' } });
  assert.equal(visible.find((row) => row.id === 'obj-3'), undefined);
  assert.equal(visible.find((row) => row.id === 'obj-5'), undefined);
});

test('root members receive full object data after entity authorization', async () => {
  const { binding, identity } = await runtime();
  const visible = await binding.listObjects(identity);
  const granted = visible.find((row) => row.id === 'obj-2');
  assert.deepEqual(granted.data, { title: 'Granted', secret: 'hidden', nested: { publicField: 'yes', privateField: 'no' } });
  assert.equal(visible.find((row) => row.id === 'obj-3'), undefined);
});

test('read-path projection handles nested objects, arrays and pointer escaping', () => {
  const projected = projectByReadPaths(
    { title: 'Visible', secret: 'hidden', 'a/b': { '~key': 'shown', other: 'hidden' }, list: [{ value: 1, secret: 2 }] },
    ['/title', '/a~1b/~0key', '/list/0/value'],
  );
  assert.deepEqual(projected, { title: 'Visible', 'a/b': { '~key': 'shown' }, list: [{ value: 1 }] });
});

test('entity authorization fails closed for root granted rows without a grant', () => {
  const row = { id: 'obj-x', tenant_id: 'tenant-1', sub_tenant_id: null, visibility: 'granted', status: 'published', api_enabled: 1 };
  const identity = { userId: 'user-1', tenantId: 'tenant-1', subTenantId: null, tenantRoles: [], isTenantAdmin: false, audiences: [], expiresAt: 1, claims: {} };
  assert.equal(canAccessEntity(row, 'object', identity, []), false);
  assert.equal(canAccessEntity(row, 'object', identity, [{ entity_type: 'object', entity_id: 'obj-x', grantee_kind: 'user', grantee_id: 'user-1' }]), true);
});
