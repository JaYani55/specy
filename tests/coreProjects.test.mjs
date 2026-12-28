import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

import {
  capabilitiesFromRpc,
  normalizeProjectName,
  normalizeProjectSlug,
  requireProjectCapability,
  safeBindingStatusMessage,
  toSafeProjectDto,
} from '../api/lib/projectTypes.ts';
import { requireActiveProject } from '../api/lib/projectIdentity.ts';
import { slugifyProjectName, uniqueProjectSlug } from '../api/lib/projectSlug.ts';
import { runProjectLifecycleHooks } from '../api/lib/projectHooks.ts';

const capabilities = {
  read: true,
  write: true,
  resourcesRead: true,
  resourcesManage: true,
  deploy: true,
  admin: true,
};

const projectRow = {
  id: 'project-1',
  tenant_id: 'tenant-1',
  slug: 'website',
  name: 'Website',
  status: 'active',
  legacy_key: 'repo-legacy',
  created_by: null,
  created_at: '2026-12-27T09:00:00.000Z',
  updated_at: '2026-12-27T09:00:00.000Z',
};

const actor = {
  token: 'not-used',
  roles: ['user'],
  userId: 'user-1',
  isAgent: false,
  tenantId: 'tenant-1',
  subTenantId: null,
  tenantRoles: [],
  isTenantAdmin: true,
  audiences: ['specy-console'],
  legacyClaims: false,
  claims: {},
};

function hookInput(hooks, action = 'beforeDelete', timeoutMs = 50) {
  return {
    action,
    project: toSafeProjectDto(projectRow, capabilities),
    actor,
    resources: { bindings: [], deployTargets: [] },
    hooks,
    timeoutMs,
  };
}

test('project slug and name validation enforce stable boundaries', () => {
  assert.equal(normalizeProjectSlug(' Website-2026 '), 'website-2026');
  assert.equal(normalizeProjectName('Website'), 'Website');
  assert.throws(() => normalizeProjectSlug('Wrong_Slug'), (error) => error.code === 'invalid_project_slug');
  assert.throws(() => normalizeProjectSlug('a'.repeat(81)), (error) => error.code === 'invalid_project_slug');
  assert.throws(() => normalizeProjectName(' Website'), (error) => error.code === 'invalid_project_name');
  assert.throws(() => normalizeProjectName('x'.repeat(121)), (error) => error.code === 'invalid_project_name');
});

test('project slugs are German-aware, safe and deterministic on collisions', () => {
  assert.equal(slugifyProjectName('Ärger im Portal'), 'aerger-im-portal');
  assert.equal(slugifyProjectName('  '), 'projekt');
  assert.equal(uniqueProjectSlug('Website', ['website']), 'website-2');
  assert.equal(uniqueProjectSlug('Website', ['website', 'website-2']), 'website-3');
  const longBase = 'a'.repeat(80);
  assert.equal(uniqueProjectSlug(longBase, [longBase]).length <= 80, true);

  // Regression: suffix truncation must not leave a separator before the suffix.
  const hyphenAtBoundary = `${'a'.repeat(77)}-bb`;
  const normalizedBase = slugifyProjectName(hyphenAtBoundary);
  const collision = uniqueProjectSlug(normalizedBase, [normalizedBase]);
  assert.equal(collision.length <= 80, true);
  assert.equal(collision.includes('--'), false);
  assert.equal(normalizeProjectSlug(collision), collision);
});

test('capability mapping is exact and cannot be escalated by unknown tags', () => {
  const mapped = capabilitiesFromRpc({
    'projects.read': true,
    'projects.write': false,
    'projects.resources.read': true,
    'projects.resources.manage': false,
    'projects.deploy': true,
    'projects.admin': false,
    'projects.superuser': true,
  });
  assert.deepEqual(mapped, {
    read: true,
    write: false,
    resourcesRead: true,
    resourcesManage: false,
    deploy: true,
    admin: false,
  });
  assert.equal(mapped.superuser, undefined);
  assert.throws(() => requireProjectCapability(mapped, 'resourcesManage'), (error) => error.code === 'project_capability_required');
});

test('safe project DTOs exclude legacy mappings and raw status text', () => {
  const dto = toSafeProjectDto(projectRow, capabilities, {
    bindings: 1, deployTargets: 1, pages: 2, forms: 3, pageSchemas: 4, objects: 5,
  });
  const serialized = JSON.stringify(dto);
  assert.equal(serialized.includes('repo-legacy'), false);
  assert.equal(serialized.includes('legacy_key'), false);
  assert.equal(safeBindingStatusMessage('ready'), 'Bereit.');
  assert.equal(safeBindingStatusMessage('auth_error'), 'Anbieter-Anmeldung erforderlich.');
  assert.throws(() => requireActiveProject({ ...projectRow, status: 'archived' }), (error) => error.code === 'project_archived');
});

test('lifecycle hooks attribute decisions to the registered plugin, not caller text', async () => {
  const result = await runProjectLifecycleHooks(hookInput([{
    pluginId: 'pluradash',
    handler: () => ({
      decisions: [{ pluginId: 'spoofed', allowed: true, code: 'ok', message: 'Erlaubt.' }],
      descriptions: [{ pluginId: 'spoofed', label: '1 D1', status: 'available' }],
    }),
  }]));
  assert.equal(result.failed, false);
  assert.equal(result.decisions[0].pluginId, 'pluradash');
  assert.equal(result.descriptions[0].pluginId, 'pluradash');
});

test('lifecycle handler errors and timeouts fail closed before delete', async () => {
  const failed = await runProjectLifecycleHooks(hookInput([{
    pluginId: 'pluradash',
    handler: () => { throw new Error('secret vendor detail'); },
  }]));
  assert.equal(failed.failed, true);
  assert.equal(failed.decisions[0].allowed, false);
  assert.equal(failed.decisions[0].code, 'lifecycle_hook_failed');
  assert.equal(JSON.stringify(failed).includes('secret vendor detail'), false);

  const timedOut = await runProjectLifecycleHooks(hookInput([{
    pluginId: 'pluradash',
    handler: () => new Promise((resolve) => setTimeout(resolve, 25)),
  }], 'beforeDelete', 2));
  assert.equal(timedOut.failed, true);
  assert.equal(timedOut.decisions[0].allowed, false);
});

test('description failures are unavailable rather than invented health', async () => {
  const result = await runProjectLifecycleHooks(hookInput([{
    pluginId: 'pluradash',
    handler: () => { throw new Error('vendor failed'); },
  }], 'describeResources'));
  assert.equal(result.decisions.length, 0);
  assert.equal(result.descriptions[0].status, 'unavailable');
});

test('Core project migrations preserve identity, restrictive scope and lifecycle evidence contracts', () => {
  const foundation = readFileSync('migrations/202612270001_core_projects_foundation.sql', 'utf8');
  const identity = readFileSync('migrations/202612270002_project_identity_content_scope.sql', 'utf8');
  const lifecycle = readFileSync('migrations/202612270003_project_lifecycle.sql', 'utf8');
  const outbox = readFileSync('migrations/202612270004_project_edge_sync_scope.sql', 'utf8');
  const registration = readFileSync('migrations/202612280004_project_content_assignment_registration.sql', 'utf8');
  assert.match(foundation, /CREATE TABLE IF NOT EXISTS public\.projects/);
  assert.match(foundation, /tu\.sub_tenant_id IS NULL/);
  assert.match(foundation, /projects\.resources\.manage/);
  assert.match(identity, /FOREIGN KEY \(project_id, tenant_id\) REFERENCES public\.projects\(id, tenant_id\) ON DELETE RESTRICT/);
  assert.match(identity, /ALTER TABLE public\.pages ADD COLUMN IF NOT EXISTS project_id uuid NULL/);
  assert.match(identity, /ALTER TABLE public\.forms ADD COLUMN IF NOT EXISTS project_id uuid NULL/);
  assert.equal(identity.includes('pluradash.'), false, 'Core migration must not reference plugin tables');
  assert.match(registration, /ALTER TABLE public\.tenant_registration_links ADD COLUMN IF NOT EXISTS project_id/);
  assert.match(registration, /registration link and form project scopes must match/);
  assert.match(registration, /Standard forms use a typed row rather than the former dynamic record/);
  assert.match(registration, /'registrationAggregates', v_registrations/);
  assert.doesNotMatch(registration, /registration forms remain workspace-shared/);
  assert.ok(
    registration.indexOf('DELETE FROM public.tenant_registration_links WHERE project_id = p_project_id')
      < registration.indexOf('DELETE FROM public.forms WHERE project_id = p_project_id'),
    'hard deletion removes registration links before their forms',
  );
  assert.match(lifecycle, /'created', v_created = 1/);
  assert.match(lifecycle, /system-projected objects must be removed through their source pipeline/);
  assert.match(outbox, /OLD\.project_id IS DISTINCT FROM NEW\.project_id/);
  assert.match(outbox, /'projectId', v_row\.project_id::text/);
});
