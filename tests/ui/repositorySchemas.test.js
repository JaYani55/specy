import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  authorizeProject: vi.fn(),
  authorizeActor: vi.fn(),
  createSchema: vi.fn(),
  assignScope: vi.fn(),
  createClient: vi.fn(),
  getTargets: vi.fn(),
  getBundle: vi.fn(),
}));

vi.mock('../../api/lib/projectAuthz.ts', () => ({
  authorizeCoreProject: mocks.authorizeProject,
  authorizeProjectActor: mocks.authorizeActor,
}));
vi.mock('../../api/lib/schemaCreation.ts', () => ({ createPendingSchema: mocks.createSchema }));
vi.mock('../../api/lib/projectService.ts', () => ({ assignContentScope: mocks.assignScope }));
vi.mock('../../api/lib/supabase.ts', () => ({
  createSupabaseClient: mocks.createClient,
  createSupabaseAdminClient: vi.fn(),
}));
vi.mock('../../api/lib/schemaRegistration.ts', () => ({ getSchemaFrontendTargets: mocks.getTargets }));
vi.mock('../../api/lib/specRegistry.ts', () => ({ getSchemaSpecBundle: mocks.getBundle }));

import { createRepositorySchema, getRepositorySchemaExport } from '../../api/lib/repositorySchemas';

const env = {};
const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const TENANT_ID = '22222222-2222-4222-8222-222222222222';
const SCHEMA_ID = '33333333-3333-4333-8333-333333333333';
const auth = {
  token: 'token-1',
  roles: ['user'],
  userId: 'user-1',
  isAgent: false,
  tenantId: TENANT_ID,
  subTenantId: null,
  tenantRoles: [],
  isTenantAdmin: false,
  audiences: ['specy-console'],
  legacyClaims: false,
  claims: {},
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.authorizeProject.mockResolvedValue({ project: { id: PROJECT_ID, tenant_id: TENANT_ID } });
  mocks.authorizeActor.mockResolvedValue({ auth, capabilities: { read: true } });
  mocks.getTargets.mockResolvedValue([]);
  mocks.getBundle.mockResolvedValue({ main_spec: null, attached_specs: [] });
});

describe('repository schema creation', () => {
  it('checks content management and assigns the new schema to the selected project', async () => {
    mocks.createSchema.mockResolvedValue({
      schema: {
        id: SCHEMA_ID,
        api_slug: 'blog',
        slug: 'blog',
        name: 'Blog',
        description: null,
        registration_status: 'pending',
        registration_code: 'must-not-leak',
        entity_kind: 'page',
        definition_revision: 1,
        editor_config: {},
      },
      mainSpec: null,
      createdMainSpec: false,
    });

    const result = await createRepositorySchema(env, auth, {
      projectId: PROJECT_ID,
      name: 'Blog',
      schema: { title: { type: 'string' } },
    });

    expect(mocks.authorizeProject).toHaveBeenCalledWith(env, auth, PROJECT_ID, 'contentManage');
    expect(mocks.createSchema).toHaveBeenCalledWith(env, 'token-1', expect.objectContaining({
      name: 'Blog',
      tenant_id: TENANT_ID,
    }));
    expect(mocks.assignScope).toHaveBeenCalledWith(env, auth, PROJECT_ID, {
      table: 'page_schemas',
      entryId: SCHEMA_ID,
      projectId: PROJECT_ID,
    });
    expect(result.projectId).toBe(PROJECT_ID);
    expect(JSON.stringify(result)).not.toContain('must-not-leak');
    expect(result.schema).not.toHaveProperty('registration_code');
  });
});

describe('repository schema export', () => {
  it('authorizes the assigned project and excludes registration and revalidation secrets', async () => {
    const row = {
      id: SCHEMA_ID,
      slug: 'blog',
      api_slug: 'blog',
      tenant_id: TENANT_ID,
      project_id: PROJECT_ID,
      name: 'Blog',
      description: null,
      schema: { title: { type: 'string' } },
      llm_instructions: null,
      registration_status: 'registered',
      registration_code: 'registration-secret',
      frontend_url: 'https://frontend.example.com',
      revalidation_endpoint: '/api/revalidate',
      revalidation_secret_name: 'secret-name',
      revalidation_secret: 'revalidation-secret',
      slug_structure: '/blog/:slug',
      integration_requirements: null,
      content_scope: 'page-collection',
      page_target: null,
      entity_kind: 'page',
      definition_revision: 2,
      editor_config: {},
      created_at: '2026-12-30T00:00:00.000Z',
      updated_at: '2026-12-30T00:00:00.000Z',
    };
    const query = {
      select: vi.fn(() => query),
      eq: vi.fn(() => query),
      maybeSingle: vi.fn().mockResolvedValue({ data: row, error: null }),
    };
    mocks.createClient.mockReturnValue({ from: vi.fn(() => query) });

    const result = await getRepositorySchemaExport(env, auth, 'blog');

    expect(mocks.authorizeProject).toHaveBeenCalledWith(env, auth, PROJECT_ID, 'read');
    expect(result.schema.definitionRevision).toBe(2);
    expect(result.frontend.revalidation).toEqual({
      enabled: true,
      endpoint: '/api/revalidate',
      secretConfigured: true,
      secretName: 'secret-name',
    });
    expect(JSON.stringify(result)).not.toContain('registration-secret');
    expect(JSON.stringify(result)).not.toContain('revalidation-secret');
  });
});
