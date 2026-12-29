import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { toSafeProviderLifecycleResource } from '../api/lib/projectTypes.ts';
import { appKindLabel } from '../plugins/pluradash/src/components/bindings-flow/types.ts';

const read = (path) => readFileSync(path, 'utf8');

test('workspace app kinds have an idempotent plugin migration and downmigration', () => {
  // Cross-file wiring contract: plugin installation must apply and be able to
  // remove the runtime-kind column without confusing it with a Core migration.
  const forward = read('plugins/pluradash/migrations/047_workspace_repo_app_kinds.sql');
  const down = read('plugins/pluradash/migrations/down/047_workspace_repo_app_kinds.sql');
  const manifest = read('plugins/pluradash/plugin.json');
  assert.match(forward, /ADD COLUMN IF NOT EXISTS app_kind text/);
  assert.match(forward, /ALTER COLUMN app_kind SET DEFAULT 'isolate'/);
  assert.match(forward, /ALTER COLUMN app_kind SET NOT NULL/);
  assert.match(forward, /CHECK \(app_kind IN \('isolate', 'container'\)\)/);
  assert.match(forward, /conrelid = 'pluradash\.workspace_repos'::regclass/);
  assert.match(down, /DROP COLUMN IF EXISTS app_kind/);
  assert.match(manifest, /migrations\/047_workspace_repo_app_kinds\.sql/);
});

test('app kind labels default legacy metadata to isolate and distinguish containers', () => {
  assert.equal(appKindLabel({}), 'Isolate');
  assert.equal(appKindLabel({ appKind: 'isolate' }), 'Isolate');
  assert.equal(appKindLabel({ appKind: 'container' }), 'Container');
});

test('safe lifecycle projection preserves generic app metadata without a new resource kind', () => {
  const resource = {
    providerKey: 'provider.app',
    pluginId: 'provider',
    providerResourceId: 'app-1',
    resourceKind: 'deploy_target',
    appKind: 'container',
    label: 'Container App',
    status: 'active',
    projectId: 'project-1',
    retainSupported: true,
    deleteSupported: false,
  };
  assert.deepEqual(toSafeProviderLifecycleResource(resource), {
    ...resource,
    projectId: 'project-1',
    retainSupported: true,
    deleteSupported: false,
  });
});

test('Core lifecycle and project UI remain provider-neutral', () => {
  // Cross-file EUPL boundary contract: runtime classification is optional
  // metadata, while Core resource identity remains binding/deploy_target.
  const lifecycle = read('api/lib/bindingHooks.ts');
  const projection = read('api/lib/projectTypes.ts');
  const detail = read('src/pages/ProjectDetail.tsx');
  assert.match(lifecycle, /resourceKind: 'binding' \| 'deploy_target';/);
  assert.match(lifecycle, /appKind\?: 'isolate' \| 'container';/);
  assert.match(projection, /appKind\?: 'isolate' \| 'container';/);
  assert.doesNotMatch(detail, /pluracon-workers|pluradash\.github_app/);
});
