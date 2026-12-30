import { ProjectClientError, request, type ProjectDownload } from '@/services/projectService';
import type {
  ProjectCapabilities,
  ProjectContentInventoryItemDto,
  SafeProjectDto,
  SafeProjectResourceSummary,
} from '@/types/project';

export interface ProjectAppDto {
  id: string;
  workspace_id: string;
  github_repo_id: number;
  github_repo_name: string;
  github_repo_url: string;
  default_branch: string;
  project_id: string | null;
  fileCount: number;
  totalBytes: number;
}

export interface ProjectRepositoryArchiveMetadata {
  fileCount: number;
  compressedBytes: number;
  expiresAt: string;
}

export interface ProjectRepositoryArchiveResult extends ProjectDownload {
  metadata: ProjectRepositoryArchiveMetadata;
}

export interface ProjectControlCenterDto {
  protocolVersion: number;
  project: SafeProjectDto;
  accessMode: 'workspace' | 'restricted';
  effectiveCapabilities: ProjectCapabilities;
  contentScope: {
    schemas: ProjectContentInventoryItemDto[];
    collections: ProjectContentInventoryItemDto[];
    objects: ProjectContentInventoryItemDto[];
    sharedReferences: ProjectContentInventoryItemDto[];
    truncated: boolean;
  };
  resources: SafeProjectResourceSummary;
  repository: { protocolVersion: number; versions: Record<string, number> };
  compile: { activeTarget: unknown; status: 'not-compiled' };
  accessGrants?: unknown[];
}

interface ProjectAppsResponse {
  repos?: ProjectAppDto[];
}

interface SyncPullResult {
  repo: { id: number; fullName: string; url: string };
  headCommitSha: string;
  fileCount: number;
  totalBytes: number;
}

interface SyncStatusResult {
  repo: { id: number; fullName: string; url: string };
  baseCommitSha: string;
  devHeadSha: string;
  stagingSessionId: string;
  stagingExpiresAt: string | null;
}

const APP_MISMATCH_MESSAGE = 'App-Konflikt.';

export function getProjectControlCenter(projectId: string): Promise<ProjectControlCenterDto> {
  return request<ProjectControlCenterDto>(`/api/projects/${encodeURIComponent(projectId)}/control-center`);
}

function syncQuery(workspaceId: string, repoId: number): string {
  return new URLSearchParams({ workspaceId, repoId: String(repoId), branch: 'dev' }).toString();
}

async function getAssignedProjectApp(projectId: string, tenantId: string): Promise<ProjectAppDto> {
  const query = new URLSearchParams({ tenantId, projectId }).toString();
  const response = await request<ProjectAppsResponse>(`/api/plugin/pluradash/apps?${query}`);
  const app = response.repos?.find((candidate) => candidate.project_id === projectId);
  if (!app) throw new ProjectClientError('Keine Projekt-App.', 409, 'project_app_missing');
  return app;
}

/** Uses the existing PluraDash App pull/status/archive workflow and default mount. */
export async function createProjectRepositoryArchive(
  projectId: string,
  tenantId: string,
  options: { includeLiveContent: boolean },
): Promise<ProjectRepositoryArchiveResult> {
  if (!options.includeLiveContent) {
    throw new ProjectClientError('Live-Content auswählen.', 422, 'live_content_opt_in_required');
  }
  const app = await getAssignedProjectApp(projectId, tenantId);
  const query = syncQuery(tenantId, app.github_repo_id);
  const pulled = await request<SyncPullResult>('/api/plugin/pluradash/sync/pull', {
    method: 'POST',
    body: JSON.stringify({ workspaceId: tenantId, repoId: app.github_repo_id, rebase: true }),
  });
  if (pulled.repo.id !== app.github_repo_id) {
    throw new ProjectClientError(APP_MISMATCH_MESSAGE, 409, 'project_app_mismatch');
  }
  const status = await request<SyncStatusResult>(`/api/plugin/pluradash/sync/status?${query}`);
  if (status.repo.id !== app.github_repo_id || status.stagingSessionId !== 'default') {
    throw new ProjectClientError(APP_MISMATCH_MESSAGE, 409, 'project_app_mismatch');
  }
  if (!status.stagingExpiresAt || Date.parse(status.stagingExpiresAt) <= Date.now()) {
    throw new ProjectClientError('Archiv abgelaufen.', 409, 'app_staging_expired');
  }
  const downloaded = await request<ProjectDownload>(`/api/plugin/pluradash/sync/archive?${query}`, { download: true });
  return {
    ...downloaded,
    metadata: {
      fileCount: pulled.fileCount,
      compressedBytes: downloaded.blob.size,
      expiresAt: status.stagingExpiresAt,
    },
  };
}
