import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  getProject: vi.fn(),
  createAdmin: vi.fn(),
  createClient: vi.fn(),
}));

vi.mock('../../api/lib/supabase.ts', () => ({
  createSupabaseAdminClient: mocks.createAdmin,
  createSupabaseClient: mocks.createClient,
}));
vi.mock('../../api/lib/projectIdentity.ts', () => ({
  getCoreProject: mocks.getProject,
  isUuid: (value) => typeof value === 'string' && value.length > 0,
}));

import { authorizeCoreProject } from '../../api/lib/projectAuthz';
import { listAuthorizedWorkspaces } from '../../api/lib/workspaceCatalog';

const env = {};
const auth = {
  token: 'token-1',
  roles: ['user'],
  userId: 'user-1',
  isAgent: false,
  tenantId: 'tenant-1',
  subTenantId: null,
  tenantRoles: [],
  isTenantAdmin: false,
  audiences: ['specy-console'],
  legacyClaims: false,
  claims: {},
};

const project = {
  id: 'project-1',
  tenant_id: 'tenant-1',
  slug: 'alpha',
  name: 'Alpha',
  status: 'active',
  access_mode: 'restricted',
  legacy_key: null,
  created_by: null,
  created_at: '2026-12-30T00:00:00.000Z',
  updated_at: '2026-12-30T00:00:00.000Z',
};

function query(result) {
  const builder = {
    select: vi.fn(() => builder),
    eq: vi.fn(() => builder),
    is: vi.fn(() => builder),
    in: vi.fn(() => builder),
    order: vi.fn(() => builder),
    then: (resolve) => resolve(result),
  };
  return builder;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.createAdmin.mockReturnValue({ rpc: mocks.rpc });
  mocks.getProject.mockResolvedValue(project);
});

describe('project-scoped authorization behavior', () => {
  it('returns 404 for a restricted project without read access and passes the project ID to the RPC', async () => {
    mocks.rpc.mockResolvedValue({
      data: { 'projects.read': false, 'projects.access_mode': 'restricted' },
      error: null,
    });

    await expect(authorizeCoreProject(env, auth, 'project-1', 'read')).rejects.toMatchObject({
      status: 404,
      code: 'project_not_found',
    });
    expect(mocks.rpc).toHaveBeenCalledWith('get_core_project_capabilities', {
      p_tenant_id: 'tenant-1',
      p_user_id: 'user-1',
      p_project_id: 'project-1',
    });
  });

  it('returns 403 when read access exists but the requested content capability is missing', async () => {
    mocks.rpc.mockResolvedValue({
      data: {
        'projects.read': true,
        'projects.content.manage': false,
        'projects.access_mode': 'restricted',
      },
      error: null,
    });

    await expect(authorizeCoreProject(env, auth, 'project-1', 'contentManage')).rejects.toMatchObject({
      status: 403,
      code: 'project_capability_required',
    });
  });

  it('preserves legacy workspace-mode writes when the RPC has no access-mode field', async () => {
    mocks.rpc.mockResolvedValue({
      data: { 'projects.read': true, 'projects.write': true },
      error: null,
    });

    await expect(authorizeCoreProject(env, auth, 'project-1', 'write')).resolves.toMatchObject({
      project: { id: 'project-1' },
      capabilities: { read: true, write: true },
    });
  });
});

describe('authorized workspace catalog behavior', () => {
  it('maps active root memberships and marks only the token tenant active', async () => {
    const membershipQuery = query({
      data: [
        { tenant_id: 'tenant-1', is_tenant_admin: false, sub_tenant_id: null },
        { tenant_id: 'tenant-2', is_tenant_admin: true, sub_tenant_id: null },
      ],
      error: null,
    });
    const tenantQuery = query({
      data: [
        { id: 'tenant-1', name: 'Alpha', slug: 'alpha', organization_slug: null, default_for_user_id: 'user-1' },
        { id: 'tenant-2', name: 'Beta', slug: 'beta', organization_slug: null, default_for_user_id: null },
      ],
      error: null,
    });
    const from = vi.fn((table) => table === 'tenant_users' ? membershipQuery : tenantQuery);
    mocks.createClient.mockReturnValue({ from });

    const workspaces = await listAuthorizedWorkspaces(env, auth);

    expect(mocks.createClient).toHaveBeenCalledWith(env, 'token-1');
    expect(from).toHaveBeenCalledWith('tenant_users');
    expect(from).toHaveBeenCalledWith('tenants');
    expect(workspaces).toEqual([
      expect.objectContaining({ id: 'tenant-1', active: true, is_default: true, is_tenant_admin: false }),
      expect.objectContaining({ id: 'tenant-2', active: false, is_default: false, is_tenant_admin: true }),
    ]);
  });

  it('returns an empty catalog without querying tenants when there are no root memberships', async () => {
    const membershipQuery = query({ data: [], error: null });
    const from = vi.fn(() => membershipQuery);
    mocks.createClient.mockReturnValue({ from });

    await expect(listAuthorizedWorkspaces(env, auth)).resolves.toEqual([]);
    expect(from).toHaveBeenCalledTimes(1);
    expect(from).toHaveBeenCalledWith('tenant_users');
  });
});
