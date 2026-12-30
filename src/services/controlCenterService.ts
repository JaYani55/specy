import { request } from '@/services/projectService';
import type {
  ProjectCapabilities,
  ProjectContentInventoryItemDto,
  SafeProjectDto,
  SafeProjectResourceSummary,
} from '@/types/project';

export interface RepositorySnapshotMetadata {
  repositoryProtocolVersion: number;
  snapshotId: string;
  projectId: string;
  tenantId: string;
  createdAt: string;
  expiresAt: string;
  include: string[];
  includeCollections: boolean;
  includeObjects: boolean;
  fileCount: number;
  totalBytes: number;
  compressedBytes: number;
  contentHash: string;
  versions: Record<string, number>;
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

export function getProjectControlCenter(projectId: string): Promise<ProjectControlCenterDto> {
  return request<ProjectControlCenterDto>(`/api/projects/${encodeURIComponent(projectId)}/control-center`);
}

export function createProjectRepositorySnapshot(
  projectId: string,
  options: { includeCollections: boolean; includeObjects: boolean; idempotencyKey?: string },
): Promise<RepositorySnapshotMetadata> {
  return request<RepositorySnapshotMetadata>(`/api/projects/${encodeURIComponent(projectId)}/repository-snapshots`, {
    method: 'POST',
    body: JSON.stringify({
      include: ['design', 'schemas', 'frontend'],
      includeCollections: options.includeCollections,
      includeObjects: options.includeObjects,
      idempotencyKey: options.idempotencyKey ?? crypto.randomUUID(),
    }),
  });
}
