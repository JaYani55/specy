import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ request: vi.fn() }));

vi.mock('@/services/projectService', () => ({
  request: mocks.request,
  ProjectClientError: class ProjectClientError extends Error {
    constructor(message: string, readonly status: number, readonly code?: string) {
      super(message);
      this.name = 'ProjectClientError';
    }
  },
}));

import { createProjectRepositoryArchive } from '@/services/controlCenterService';

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const TENANT_ID = '22222222-2222-4222-8222-222222222222';
const APP_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function app() {
  return {
    id: APP_ID,
    workspace_id: TENANT_ID,
    github_repo_id: 42,
    github_repo_name: 'acme/alpha',
    github_repo_url: 'https://github.com/acme/alpha',
    default_branch: 'main',
    project_id: PROJECT_ID,
    fileCount: 7,
    totalBytes: 2048,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('createProjectRepositoryArchive', () => {
  it('requires explicit live-content opt-in before any network call', async () => {
    await expect(createProjectRepositoryArchive(PROJECT_ID, TENANT_ID, { includeLiveContent: false })).rejects.toMatchObject({
      code: 'live_content_opt_in_required',
    });
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it('uses the assigned App pull, status, and archive endpoints', async () => {
    mocks.request.mockImplementation(async (path: string) => {
      if (path.startsWith('/api/plugin/pluradash/apps?')) return { repos: [app()] };
      if (path === '/api/plugin/pluradash/sync/pull') {
        return { repo: { id: 42, fullName: 'acme/alpha', url: app().github_repo_url }, headCommitSha: 'a'.repeat(40), fileCount: 7, totalBytes: 2048 };
      }
      if (path.startsWith('/api/plugin/pluradash/sync/status?')) {
        // Far-future fixed expiry: the real system clock must never expire this fixture.
        return { repo: { id: 42, fullName: 'acme/alpha', url: app().github_repo_url }, baseCommitSha: 'a'.repeat(40), devHeadSha: 'a'.repeat(40), stagingSessionId: 'default', stagingExpiresAt: '2100-01-01T00:00:00.000Z' };
      }
      if (path.startsWith('/api/plugin/pluradash/sync/archive?')) return { blob: new Blob(['zip']), filename: 'alpha-dev.zip' };
      throw new Error(`Unexpected request ${path}`);
    });

    const result = await createProjectRepositoryArchive(PROJECT_ID, TENANT_ID, { includeLiveContent: true });
    expect(mocks.request.mock.calls[0][0]).toContain(`projectId=${PROJECT_ID}`);
    expect(mocks.request.mock.calls[1][1]).toMatchObject({
      method: 'POST',
      body: JSON.stringify({ workspaceId: TENANT_ID, repoId: 42, rebase: true }),
    });
    expect(mocks.request.mock.calls.at(-1)).toEqual([
      expect.stringContaining('/api/plugin/pluradash/sync/archive?'),
      { download: true },
    ]);
    expect(result.metadata).toMatchObject({ fileCount: 7, compressedBytes: 3 });
    expect(result.filename).toBe('alpha-dev.zip');
  });

  it('fails closed on an App response mismatch without downloading', async () => {
    mocks.request.mockImplementation(async (path: string) => {
      if (path.startsWith('/api/plugin/pluradash/apps?')) return { repos: [app()] };
      if (path === '/api/plugin/pluradash/sync/pull') {
        return { repo: { id: 99, fullName: 'acme/other', url: app().github_repo_url }, headCommitSha: 'a'.repeat(40), fileCount: 7, totalBytes: 2048 };
      }
      throw new Error(`Unexpected request ${path}`);
    });
    await expect(createProjectRepositoryArchive(PROJECT_ID, TENANT_ID, { includeLiveContent: true })).rejects.toMatchObject({
      code: 'project_app_mismatch',
    });
    expect(mocks.request.mock.calls.some(([path]) => String(path).includes('/sync/archive'))).toBe(false);
  });
});
