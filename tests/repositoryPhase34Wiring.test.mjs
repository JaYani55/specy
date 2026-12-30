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

test('snapshot creation and download use project read rather than deploy authorization', async () => {
  // Wiring contract: repository export is decoupled from compile/deploy and
  // never imports the deployment compiler or mints a receipt.
  const [service, routes] = await Promise.all([read('api/lib/repositorySnapshots.ts'), read('api/routes/repositorySnapshots.ts')]);
  assert.match(service, /authorizeCoreProject\(env, auth, projectId, 'read'\)/);
  assert.doesNotMatch(service, /compileManagedDeployment|compileProjectBindings|projects\.deploy|support/);
  assert.match(routes, /repository-snapshots\/:snapshotId\/content/);
});
