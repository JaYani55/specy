import test from 'node:test';
import assert from 'node:assert/strict';
import { buildProjectRuntimeConfig, PROJECT_RUNTIME_CONFIG_PATH } from '../api/lib/projectRuntimeConfig.ts';

const project = {
  id: '01180dc7-0175-47c8-aef6-d2dfbc8f27ac',
  tenant_id: 'f7f9123f-1a80-4d84-b5c2-f9eddfd5886d',
  slug: 'fieldnotes-dev',
  name: 'Field Notes',
  status: 'active',
  legacy_key: 'fieldnotes-dev',
  created_by: null,
  created_at: '',
  updated_at: '',
};
const env = { SUPABASE_URL: 'https://example.supabase.co' };
const auth = {};

function dependencies(rows) {
  return {
    authorizeProject: async () => ({ project }),
    getPublicWorkerUrl: async () => 'https://specy.example.com/',
    listSchemas: async () => rows,
  };
}

const rows = [
  {
    slug: 'fieldnotes-consultancy-products',
    api_slug: '087a8854-a8d1-41ff-8eae-2b0c9676dfe8',
    tenant_id: project.tenant_id,
    project_id: project.id,
    registration_status: 'registered',
    definition_revision: 2,
  },
  {
    slug: 'blog',
    api_slug: 'blog',
    tenant_id: null,
    project_id: null,
    registration_status: 'registered',
    definition_revision: 1,
  },
  {
    slug: 'blog',
    api_slug: 'other-project-blog',
    tenant_id: project.tenant_id,
    project_id: '99999999-9999-4999-8999-999999999999',
    registration_status: 'registered',
    definition_revision: 9,
  },
];

test('runtime config uses only global or authorized project schema mappings', async () => {
  const config = await buildProjectRuntimeConfig(env, auth, project.id, {
    requestOrigin: 'https://request.example.com',
    schemaKeys: ['fieldnotes-consultancy-products', 'blog'],
  }, dependencies(rows));
  assert.equal(PROJECT_RUNTIME_CONFIG_PATH, '.specy/generated/runtime-config.json');
  assert.deepEqual(config, {
    version: 1,
    apiUrl: 'https://specy.example.com',
    supabaseUrl: 'https://example.supabase.co',
    authIssuer: 'https://example.supabase.co/auth/v1',
    jwksUrl: 'https://example.supabase.co/auth/v1/.well-known/jwks.json',
    tenantId: project.tenant_id,
    projectId: project.id,
    workspaceSlug: 'fieldnotes-dev',
    schemas: [
      { stableKey: 'blog', apiSlug: 'blog', definitionRevision: 1 },
      {
        stableKey: 'fieldnotes-consultancy-products',
        apiSlug: '087a8854-a8d1-41ff-8eae-2b0c9676dfe8',
        definitionRevision: 2,
      },
    ],
  });
  assert.equal(JSON.stringify(config).includes('other-project-blog'), false);
});

test('runtime config is deterministic and supports projects without schemas', async () => {
  const input = { schemaKeys: [] };
  const first = await buildProjectRuntimeConfig(env, auth, project.id, input, dependencies([]));
  const second = await buildProjectRuntimeConfig(env, auth, project.id, input, dependencies([]));
  assert.deepEqual(first, second);
  assert.deepEqual(first.schemas, []);
});

test('missing, pending, and ambiguous schema mappings fail compilation', async () => {
  await assert.rejects(
    () => buildProjectRuntimeConfig(env, auth, project.id, { schemaKeys: ['missing'] }, dependencies(rows)),
    (error) => error.code === 'schema_mapping_not_found',
  );
  const pending = rows.map((row) => row.slug === 'blog' && row.tenant_id === null ? { ...row, registration_status: 'pending' } : row);
  await assert.rejects(
    () => buildProjectRuntimeConfig(env, auth, project.id, { schemaKeys: ['blog'] }, dependencies(pending)),
    (error) => error.code === 'schema_mapping_not_registered',
  );
  const ambiguous = [...rows, {
    slug: 'blog',
    api_slug: 'tenant-blog',
    tenant_id: project.tenant_id,
    project_id: project.id,
    registration_status: 'registered',
    definition_revision: 1,
  }];
  await assert.rejects(
    () => buildProjectRuntimeConfig(env, auth, project.id, { schemaKeys: ['blog'] }, dependencies(ambiguous)),
    (error) => error.code === 'schema_mapping_ambiguous',
  );
});

test('runtime config rejects credentialed or plaintext remote origins', async () => {
  await assert.rejects(
    () => buildProjectRuntimeConfig(env, auth, project.id, {}, {
      ...dependencies([]),
      getPublicWorkerUrl: async () => 'https://user:password@specy.example.com',
    }),
    (error) => error.code === 'runtime_config_invalid',
  );
  await assert.rejects(
    () => buildProjectRuntimeConfig(env, auth, project.id, {}, {
      ...dependencies([]),
      getPublicWorkerUrl: async () => 'http://specy.example.com',
    }),
    (error) => error.code === 'runtime_config_invalid',
  );
});
