import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

test('shared spec mutations check every enabled project attachment', async () => {
  // Wiring contract: a spec shared by multiple projects must not become a
  // cross-project write primitive through the older workspace-only routes.
  const [authz, routes] = await Promise.all([read('api/lib/projectAuthz.ts'), read('api/routes/specs.ts')]);
  assert.match(authz, /export async function authorizeSpecMutation/);
  assert.match(authz, /\.eq\('enabled', true\)/);
  assert.match(authz, /for \(const schema of schemas \?\? \[\]\)[\s\S]*authorizeContentRow/);
  assert.match(routes, /authorizeSpecMutation\(c\.env, auth, specId, 'contentManage', 'skip'\)/);
  assert.match(routes, /authorizeSpecMutation\(c\.env, auth, c\.req\.param\('id'\), 'contentManage'\)/);
});

test('Object creation enforces projectId and revalidation requires contentManage', async () => {
  // Wiring contract: repository creation cannot fall back to workspace-only
  // authorization, and a visible schema alone cannot trigger revalidation.
  const [objects, schemas] = await Promise.all([read('api/routes/objects.ts'), read('api/routes/schemas.ts')]);
  assert.match(objects, /authorizeCoreProject\(c\.env, auth, selectedProjectId, 'contentManage'\)/);
  assert.match(objects, /project_id: selectedProjectId/);
  assert.match(schemas, /if \(!auth\) return c\.json\(\{ error: 'Authentication required\.' \}, 401\);/);
  assert.match(schemas, /authorizeSchemaSlug\(c\.env, auth, slug, 'contentManage'\)/);
});

test('custom snapshot storage route, expiry worker, and migration stay removed', async () => {
  // Wiring contract: Phase 4B uses the existing PluraDash App sync/archive
  // API and its staging expiry, never a parallel Core bucket/table workflow.
  const [index, order] = await Promise.all([read('api/index.ts'), read('scripts/lib/migration-order.mjs')]);
  assert.doesNotMatch(index, /repositorySnapshots|repositorySnapshotExpiry|repository-snapshots/);
  assert.doesNotMatch(order, /202612300002_repository_snapshots|project_repository_snapshots/);
  assert.match(index, /pathname === '\/api' \|\| url\.pathname\.startsWith\('\/api\/'\)[\s\S]*?c\.json\(\{ error: 'Not found' \}, 404\)/);
});
