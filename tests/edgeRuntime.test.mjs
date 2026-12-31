import assert from 'node:assert/strict';
import test from 'node:test';

import {
  canAccessEntity,
  createHttpSpecyR2Catalog,
  createSpecyD1Binding,
  createSpecyR2Binding,
  projectByReadPaths,
} from '../packages/edge-runtime/index.ts';

const NOW = 1_000_000;
const ISSUER = 'https://identity.test/auth/v1';

function base64url(value) {
  return Buffer.from(value).toString('base64url');
}

async function identityProvider() {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  );
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  jwk.kid = 'test-key';
  jwk.alg = 'ES256';
  jwk.use = 'sig';

  return {
    jwk,
    async token(overrides = {}, headerOverrides = {}) {
      const nowSeconds = Math.floor(NOW / 1000);
      const header = base64url(JSON.stringify({ alg: 'ES256', kid: 'test-key', typ: 'JWT', ...headerOverrides }));
      const payload = base64url(JSON.stringify({
        sub: 'user-1',
        iss: ISSUER,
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
      const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, data);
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
  { id: 'page-5', tenant_id: 'tenant-1', project_id: 'project-1', sub_tenant_id: null, visibility: 'public', status: 'published', name: 'Project one' },
  { id: 'page-6', tenant_id: 'tenant-1', project_id: 'project-2', sub_tenant_id: null, visibility: 'public', status: 'published', name: 'Project two' },
];

const objects = [
  { id: 'obj-1', tenant_id: 'tenant-1', sub_tenant_id: null, visibility: 'public', requires_auth: false, api_enabled: 1, status: 'published', data: JSON.stringify({ title: 'Public', secret: 'hidden' }) },
  { id: 'obj-2', tenant_id: 'tenant-1', sub_tenant_id: null, visibility: 'granted', requires_auth: true, api_enabled: 1, status: 'published', data: JSON.stringify({ title: 'Granted', secret: 'hidden', nested: { publicField: 'yes', privateField: 'no' } }) },
  { id: 'obj-3', tenant_id: 'tenant-1', sub_tenant_id: null, visibility: 'granted', requires_auth: true, api_enabled: 1, status: 'published', data: JSON.stringify({ secret: 'hidden' }) },
  { id: 'obj-4', tenant_id: 'tenant-1', sub_tenant_id: 'sub-1', visibility: 'sub_tenant', requires_auth: true, api_enabled: 1, status: 'published', data: JSON.stringify({ title: 'Own sub' }) },
  { id: 'obj-5', tenant_id: 'tenant-1', sub_tenant_id: 'sub-2', visibility: 'sub_tenant', requires_auth: true, api_enabled: 1, status: 'published', data: JSON.stringify({ title: 'Other sub' }) },
  { id: 'obj-6', tenant_id: 'tenant-1', project_id: 'project-1', sub_tenant_id: null, visibility: 'public', requires_auth: false, api_enabled: 1, status: 'published', data: JSON.stringify({ title: 'Project one' }) },
  { id: 'obj-7', tenant_id: 'tenant-1', project_id: 'project-2', sub_tenant_id: null, visibility: 'public', requires_auth: false, api_enabled: 1, status: 'published', data: JSON.stringify({ title: 'Project two' }) },
];

const grants = [
  { entity_type: 'object', entity_id: 'obj-2', grantee_kind: 'tenant_role', grantee_id: 'reader' },
];

const policies = [
  { scope_key: '', role_name: 'reader', read_paths_json: JSON.stringify(['/title', '/nested/publicField']) },
];

function fakeDb() {
  return new FakeDb((query, params) => {
    if (query.includes('FROM _specy_project_config')) {
      return [{ value: params[0] === 'expected_tenant_id' ? 'tenant-1' : 'project-1' }];
    }
    if (query.includes('FROM _specy_entry_grants')) return grants;
    if (query.includes('FROM _specy_role_policies')) return policies;
    if (query.includes('FROM pages')) {
      return pages.filter((row) => row.tenant_id === params[0]
        && ((row.project_id ?? null) === null || row.project_id === params[1])
        && (params.length < 3 || row.id === params[2]));
    }
    if (query.includes('FROM objects')) {
      return objects.filter((row) => row.tenant_id === params[0]
        && ((row.project_id ?? null) === null || row.project_id === params[1])
        && (params.length < 3 || row.id === params[2]));
    }
    throw new Error(`Unexpected query: ${query}`);
  });
}

async function runtime(identity, tokenOverrides = {}) {
  const idp = await identityProvider();
  const token = await idp.token(tokenOverrides);
  const binding = createSpecyD1Binding(fakeDb(), {
    expectedTenantId: 'tenant-1',
    expectedProjectId: 'project-1',
    expectedIssuer: ISSUER,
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
  assert.equal(identity.projectId, 'project-1');
  assert.deepEqual(identity.tenantRoles, ['reader']);
});

test('rejects wrong tenant, wrong audience, expired and tampered tokens', async () => {
  await assert.rejects(runtime(null, { tenant_id: 'tenant-2' }), (error) => error.code === 'tenant_mismatch');
  await assert.rejects(runtime(null, { token_audiences: ['specy-mcp', 'authenticated'] }), (error) => error.code === 'audience_denied');
  await assert.rejects(runtime(null, { exp: Math.floor(NOW / 1000) - 60 }), (error) => error.code === 'token_expired');

  const idp = await identityProvider();
  const token = await idp.token();
  const parts = token.split('.');
  parts[2] = `${parts[2][0] === 'A' ? 'B' : 'A'}${parts[2].slice(1)}`;
  const tampered = parts.join('.');
  const binding = createSpecyD1Binding(fakeDb(), {
    expectedTenantId: 'tenant-1',
    expectedProjectId: 'project-1',
    expectedIssuer: ISSUER,
    jwksUrl: 'https://identity.test/jwks',
    fetchFn: async () => new Response(JSON.stringify({ keys: [idp.jwk] }), { status: 200 }),
    now: () => NOW,
  });
  await assert.rejects(
    binding.authenticate(new Request('https://app.test', { headers: { Authorization: `Bearer ${tampered}` } })),
    (error) => error.code === 'invalid_signature',
  );
});

test('requires ES256, a matching issuer and strict EC P-256 key metadata', async () => {
  await assert.rejects(runtime(null, { iss: 'https://wrong.example/auth/v1' }), (error) => error.code === 'issuer_mismatch');
  await assert.rejects(runtime(null, { iss: null }), (error) => error.code === 'issuer_mismatch');
  assert.throws(() => createSpecyD1Binding(fakeDb(), {
    expectedTenantId: 'tenant-1',
    expectedProjectId: 'project-1',
    jwksUrl: 'https://identity.test/jwks',
  }), /expectedIssuer/);

  const idp = await identityProvider();
  const rs256Token = await idp.token({}, { alg: 'RS256' });
  const binding = createSpecyD1Binding(fakeDb(), {
    expectedTenantId: 'tenant-1',
    expectedProjectId: 'project-1',
    expectedIssuer: ISSUER,
    jwksUrl: 'https://identity.test/jwks',
    fetchFn: async () => new Response(JSON.stringify({ keys: [idp.jwk] }), { status: 200 }),
    now: () => NOW,
  });
  await assert.rejects(
    binding.authenticate(new Request('https://app.test', { headers: { Authorization: `Bearer ${rs256Token}` } })),
    (error) => error.code === 'invalid_jwt_algorithm',
  );

  for (const override of [{ kty: 'RSA' }, { crv: 'P-384' }, { alg: 'RS256' }, { use: 'enc' }]) {
    const invalidKeyBinding = createSpecyD1Binding(fakeDb(), {
      expectedTenantId: 'tenant-1',
      expectedProjectId: 'project-1',
      expectedIssuer: ISSUER,
      jwksUrl: 'https://identity.test/jwks',
      fetchFn: async () => new Response(JSON.stringify({ keys: [{ ...idp.jwk, ...override }] }), { status: 200 }),
      now: () => NOW,
    });
    const token = await idp.token();
    await assert.rejects(
      invalidKeyBinding.authenticate(new Request('https://app.test', { headers: { Authorization: `Bearer ${token}` } })),
      (error) => error.code === 'jwks_key_not_found',
    );
  }
});

test('refreshes JWKS for key rotation and rejects malformed ES256 signature lengths', async () => {
  const idp = await identityProvider();
  const token = await idp.token();
  let calls = 0;
  const binding = createSpecyD1Binding(fakeDb(), {
    expectedTenantId: 'tenant-1',
    expectedProjectId: 'project-1',
    expectedIssuer: ISSUER,
    jwksUrl: 'https://identity.test/rotation-jwks',
    fetchFn: async () => {
      calls += 1;
      return new Response(JSON.stringify({ keys: calls === 1 ? [] : [idp.jwk] }), { status: 200 });
    },
    now: () => NOW,
  });
  const identity = await binding.authenticate(new Request('https://app.test', { headers: { Authorization: `Bearer ${token}` } }));
  assert.equal(identity.userId, 'user-1');
  assert.equal(calls, 2);

  const parts = token.split('.');
  parts[2] = base64url(new Uint8Array(63));
  await assert.rejects(
    binding.authenticate(new Request('https://app.test', { headers: { Authorization: `Bearer ${parts.join('.')}` } })),
    (error) => error.code === 'invalid_signature',
  );
});

test('enforces page visibility, grants and sub-workspace isolation', async () => {
  const { binding, identity } = await runtime(null, { sub_tenant_id: 'sub-1' });
  const visible = await binding.listPages(identity);
  assert.deepEqual(visible.map((row) => row.id).sort(), ['page-1', 'page-3', 'page-5']);
  assert.equal(visible.some((row) => row.id === 'page-6'), false);
  assert.equal(await binding.getPage(identity, 'page-4'), null);
  assert.equal(await binding.getPage(identity, 'page-2'), null);
});

test('root granted objects require grants and restricted roles receive only read paths', async () => {
  const { binding, identity } = await runtime(null, { sub_tenant_id: 'sub-1' });
  const visible = await binding.listObjects(identity);
  const ids = visible.map((row) => row.id).sort();
  assert.deepEqual(ids, ['obj-1', 'obj-2', 'obj-4', 'obj-6']);
  assert.equal(ids.includes('obj-7'), false);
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

test('rejects a mismatched D1 project config pin', async () => {
  const idp = await identityProvider();
  const token = await idp.token();
  const binding = createSpecyD1Binding(fakeDb(), {
    expectedTenantId: 'tenant-1',
    expectedProjectId: 'project-2',
    expectedIssuer: ISSUER,
    jwksUrl: 'https://identity.test/jwks',
    fetchFn: async () => new Response(JSON.stringify({ keys: [idp.jwk] }), { status: 200 }),
    now: () => NOW,
  });
  await assert.rejects(
    binding.authenticate(new Request('https://app.test', { headers: { Authorization: `Bearer ${token}` } })),
    (error) => error.code === 'project_config_mismatch',
  );
});

test('R2 enforces project prefixes and explicit operation allowlists', async () => {
  const idp = await identityProvider();
  const token = await idp.token();
  const calls = [];
  const bucket = {
    async get(key) {
      calls.push(['get', key]);
      return {
        key,
        size: 1,
        uploaded: new Date(0),
        arrayBuffer: async () => new ArrayBuffer(0),
        text: async () => 'ok',
        blob: async () => new Blob(['ok']),
      };
    },
    async put(key) { calls.push(['put', key]); return { key }; },
    async delete(keys) { calls.push(['delete', keys]); },
    async list(options) { calls.push(['list', options.prefix]); return { objects: [], truncated: false }; },
  };
  const options = {
    expectedTenantId: 'tenant-1',
    expectedProjectId: 'project-1',
    expectedIssuer: ISSUER,
    jwksUrl: 'https://identity.test/jwks',
    fetchFn: async () => new Response(JSON.stringify({ keys: [idp.jwk] }), { status: 200 }),
    now: () => NOW,
  };
  const binding = createSpecyR2Binding(bucket, options);
  const request = () => new Request('https://app.test', { headers: { Authorization: `Bearer ${token}` } });
  const ownKey = 'tenants/tenant-1/projects/project-1/file.txt';
  const otherKey = 'tenants/tenant-1/projects/project-2/file.txt';

  assert.equal((await binding.get(request(), ownKey)).key, ownKey);
  assert.deepEqual(await binding.list(request()), { objects: [], truncated: false });
  await assert.rejects(binding.get(request(), otherKey), (error) => error.code === 'prefix_denied');
  await assert.rejects(binding.put(request(), ownKey, 'x'), (error) => error.code === 'operation_denied');
  await assert.rejects(binding.delete(request(), ownKey), (error) => error.code === 'operation_denied');
  assert.equal(calls.some(([operation]) => operation === 'put' || operation === 'delete'), false);

  const writer = createSpecyR2Binding(bucket, { ...options, allowedOperations: ['write', 'delete'] });
  await writer.put(request(), ownKey, 'x');
  await writer.delete(request(), ownKey);
  await assert.rejects(writer.get(request(), ownKey), (error) => error.code === 'operation_denied');
  assert.throws(
    () => createSpecyR2Binding(bucket, { ...options, allowedPrefixes: ['../'] }),
    (error) => error.code === 'invalid_r2_prefix',
  );
});

test('R2 catalog reserves, finalizes, releases and reconciles delete operations', async () => {
  const idp = await identityProvider();
  const token = await idp.token();
  const events = [];
  const catalog = {
    async reserve(input) {
      events.push(['reserve', input.key, input.sizeBytes]);
      return { id: 'reservation-1', generation: 1, reservationKey: input.reservationKey };
    },
    async finalize(input) { events.push(['finalize', input.reservation.id]); },
    async release(input) { events.push(['release', input.reservation.id]); },
    async onDelete(input) { events.push(['delete', input.key]); },
  };
  const options = {
    expectedTenantId: 'tenant-1',
    expectedProjectId: 'project-1',
    expectedIssuer: ISSUER,
    jwksUrl: 'https://identity.test/jwks',
    fetchFn: async () => new Response(JSON.stringify({ keys: [idp.jwk] }), { status: 200 }),
    now: () => NOW,
    allowedOperations: ['write', 'delete'],
    catalog,
  };
  const key = 'tenants/tenant-1/projects/project-1/file.txt';
  const request = () => new Request('https://app.test', { headers: { Authorization: `Bearer ${token}` } });
  const bucket = {
    async put() { return { ok: true }; },
    async delete() {},
  };
  const writer = createSpecyR2Binding(bucket, options);
  await writer.put(request(), key, 'abc');
  await writer.delete(request(), key);
  assert.deepEqual(events, [
    ['reserve', key, 3],
    ['finalize', 'reservation-1'],
    ['delete', key],
  ]);

  events.length = 0;
  const failing = createSpecyR2Binding({
    async put() { throw new Error('write failed'); },
    async delete() {},
  }, options);
  await assert.rejects(failing.put(request(), key, 'abc'), /write failed/);
  assert.deepEqual(events, [
    ['reserve', key, 3],
    ['release', 'reservation-1'],
  ]);
});

test('HTTP R2 catalog forwards customer authorization and reservation identity', async () => {
  const calls = [];
  const catalog = createHttpSpecyR2Catalog({
    apiOrigin: 'https://cms.test/',
    registryId: 'bucket-1',
    projectId: 'project-1',
    fetchFn: async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ id: 'reservation-1', generation: 2, reservationKey: 'reserved-1' }), { status: 201 });
    },
  });
  const request = new Request('https://app.test', { headers: { Authorization: 'Bearer customer-token' } });
  const reservation = await catalog.reserve({
    request,
    key: 'tenants/tenant-1/projects/project-1/file.txt',
    sizeBytes: 3,
    reservationKey: 'reserved-1',
  });
  assert.deepEqual(reservation, { id: 'reservation-1', generation: 2, reservationKey: 'reserved-1' });
  assert.equal(calls[0].url, 'https://cms.test/api/plugin/pluradash/r2/storage/reservations');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer customer-token');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.registryId, 'bucket-1');
  assert.equal(body.projectId, 'project-1');
  assert.equal(body.sizeBytes, 3);
});
