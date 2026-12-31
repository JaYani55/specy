import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const routes = await readFile('api/routes/schemas.ts', 'utf8');

test('public specs share the pages resolver and exclude secret columns', () => {
  // Wiring contract: tenant-owned registered schemas must not disagree between
  // /spec and /pages, and public specs must never serialize auth secrets.
  assert.match(routes, /async function resolveRegisteredSpec/);
  assert.equal(routes.split('resolveRegisteredSpec(c, slug)').length - 1, 2);
  assert.match(routes, /createSupabaseAdminClient\(c\.env\)/);
  assert.match(routes, /schema\.registration_status !== 'registered'/);
  assert.match(routes, /enforcePublishTokenGate/);
  assert.match(routes, /publicOnly: true/);
  assert.match(routes, /publicRead: true/);
  const columns = routes.match(/const PUBLIC_SPEC_COLUMNS = '([^']+)'/)?.[1] ?? '';
  assert.equal(columns.includes('revalidation_secret'), false);
  assert.equal(columns.includes('registration_code'), false);
});
