import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

import { toSafeProviderLifecycleResource } from '../api/lib/projectTypes.ts';

test('provider lifecycle DTOs exclude targets, configs and tenant internals', () => {
  const dto = toSafeProviderLifecycleResource({
    providerKey: 'pluradash.cf_r2',
    pluginId: 'pluradash',
    tenantId: 'tenant-secret',
    providerResourceId: 'bucket-1',
    resourceKind: 'binding',
    label: 'assets',
    status: 'active',
    projectId: 'project-1',
    retainSupported: true,
    deleteSupported: true,
    target: {
      tenantId: 'tenant-secret',
      projectKey: 'project-1',
      handle: 'PROJECT_FILES',
      kind: 'blob',
      providerKey: 'pluradash.cf_r2',
      providerResourceId: 'bucket-1',
      config: { authorization: 'must-not-leak' },
    },
  });
  const serialized = JSON.stringify(dto);
  assert.equal(serialized.includes('tenant-secret'), false);
  assert.equal(serialized.includes('must-not-leak'), false);
  assert.equal(serialized.includes('target'), false);
  assert.equal(dto.retainSupported, true);
  assert.equal(dto.deleteSupported, true);
});

test('deletion migration guards every tenant and standalone operations', () => {
  // Wiring contract: global deletion checks must not be tenant-scoped, and
  // standalone NULL-project operations must share the same resource guard.
  const migration = readFileSync('migrations/202612280001_project_resource_deletion_guards.sql', 'utf8');
  const countFunction = migration.match(/CREATE OR REPLACE FUNCTION public\.count_live_project_bindings_for_resource[\s\S]*?\$\$;/);
  assert.ok(countFunction);
  assert.match(countFunction[0], /status <> 'detached'/);
  assert.doesNotMatch(countFunction[0], /tenant_id\s*=/);
  assert.match(migration, /ALTER COLUMN project_id DROP NOT NULL/);
  assert.match(migration, /ux_project_lifecycle_standalone_resource/);
  assert.match(migration, /status IN \('requested','confirmed'\)/);
});

test('project deletion detaches before beginning external deletion', () => {
  // Wiring contract: the external-delete begin call must follow Core detach in
  // the saga; provider deletion must receive the operation generation.
  const source = readFileSync('api/lib/projectLifecycle.ts', 'utf8');
  const detachIndex = source.indexOf('await detachProjectBinding(serviceContext(env, auth), binding.id, reason);');
  const externalBeginIndex = source.indexOf("beginOperation(env, project, auth, 'external_delete', binding, reason)");
  assert.ok(detachIndex >= 0 && externalBeginIndex > detachIndex);
  assert.match(source, /lifecycleOperation: operation/);
});

test('storage migration enforces composite mount identity and shared quota guards', () => {
  const migration = readFileSync('migrations/202612280002_tenant_storage_bucket_accounting.sql', 'utf8');
  assert.match(migration, /ux_tenant_storage_objects_mount_key[\s\S]*?\(source_mount_id, object_key\)/);
  assert.match(migration, /CREATE OR REPLACE FUNCTION public\.enforce_tenant_storage_quota/);
  assert.match(migration, /pg_advisory_xact_lock/);
  assert.match(migration, /v_workspace_used \+ v_workspace_delta > v_workspace_quota/);
  assert.match(migration, /reserve_tenant_storage_object/);
  assert.match(migration, /release_tenant_storage_reservation/);
});
