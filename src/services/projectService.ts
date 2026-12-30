import { API_URL } from '@/lib/apiUrl';
import { supabase } from '@/lib/supabase';
import type {
  ProjectCapabilities,
  ProjectContentAssignmentResult,
  ProjectContentInventoryItemDto,
  ProjectContentTable,
  ProjectInventoryType,
  SafeProjectBindingDto,
  SafeProjectDeployTargetDto,
  SafeProjectDto,
  SafeProjectResourceSummary,
} from '@/types/project';

export class ProjectClientError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
    this.name = 'ProjectClientError';
  }
}

async function headers(json = false): Promise<Headers> {
  const result = new Headers({ Accept: 'application/json' });
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (token) result.set('Authorization', `Bearer ${token}`);
  if (json) result.set('Content-Type', 'application/json');
  return result;
}

export interface ProjectRequestInit extends RequestInit {
  download?: boolean;
}

export async function request<T>(path: string, init: ProjectRequestInit = {}): Promise<T> {
  const { download = false, ...requestInit } = init;
  const response = await fetch(`${API_URL}${path}`, {
    ...requestInit,
    headers: await headers(requestInit.body !== undefined),
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null) as { error?: string; code?: string } | null;
    throw new ProjectClientError(payload?.error ?? `HTTP ${response.status}`, response.status, payload?.code);
  }
  if (download) {
    const disposition = response.headers.get('content-disposition') ?? '';
    const requested = disposition.match(/filename="?([^";]+)"?/i)?.[1] ?? 'repository.zip';
    const filename = requested.replace(/[^A-Za-z0-9._-]/g, '_') || 'repository.zip';
    return { blob: await response.blob(), filename } as T;
  }
  const payload = await response.json().catch(() => null) as T | null;
  return payload as T;
}

export interface ProjectDownload {
  blob: Blob;
  filename: string;
}

function mutation(method: string, value?: unknown): RequestInit {
  return { method, ...(value === undefined ? {} : { body: JSON.stringify(value) }) };
}

export interface ProjectListResponse {
  rows: SafeProjectDto[];
  total: number;
  capabilities: ProjectCapabilities;
}

export interface ProjectDetailResponse {
  project: SafeProjectDto;
  resources: SafeProjectResourceSummary;
}

export async function listProjects(tenantId: string, filter: {
  status?: string;
  search?: string;
  limit?: number;
  offset?: number;
} = {}): Promise<ProjectListResponse> {
  const params = new URLSearchParams();
  if (filter.status) params.set('status', filter.status);
  if (filter.search) params.set('search', filter.search);
  if (filter.limit !== undefined) params.set('limit', String(filter.limit));
  if (filter.offset !== undefined) params.set('offset', String(filter.offset));
  const suffix = params.size > 0 ? `?${params.toString()}` : '';
  return request<ProjectListResponse>(`/api/tenants/${encodeURIComponent(tenantId)}/projects${suffix}`);
}

export async function listProjectContentInventory(projectId: string, input: {
  type: ProjectInventoryType;
  assignment?: 'available' | 'assigned';
  search?: string;
  limit?: number;
  offset?: number;
}): Promise<{ rows: ProjectContentInventoryItemDto[]; total: number }> {
  const params = new URLSearchParams({ type: input.type, assignment: input.assignment ?? 'available' });
  if (input.search) params.set('search', input.search);
  if (input.limit !== undefined) params.set('limit', String(input.limit));
  if (input.offset !== undefined) params.set('offset', String(input.offset));
  return request(`/api/projects/${encodeURIComponent(projectId)}/content-inventory?${params.toString()}`);
}

export async function assignProjectContentBatch(projectId: string, input: {
  items: Array<{ type: ProjectInventoryType; id: string; expectedUpdatedAt: string; includeDependencies?: boolean }>;
  targetProjectId?: string | null;
  reason: string;
}): Promise<ProjectContentAssignmentResult> {
  return request(`/api/projects/${encodeURIComponent(projectId)}/content-assignments`, mutation('POST', input));
}

export async function createProject(tenantId: string, input: { slug?: string; name: string }): Promise<SafeProjectDto> {
  return request<SafeProjectDto>(`/api/tenants/${encodeURIComponent(tenantId)}/projects`, mutation('POST', input));
}

export async function mapLegacyProject(tenantId: string, legacyKey: string, displayName?: string): Promise<SafeProjectDto> {
  return request<SafeProjectDto>(`/api/tenants/${encodeURIComponent(tenantId)}/projects/map-legacy`, mutation('POST', { legacyKey, displayName }));
}

export async function getProject(projectId: string): Promise<ProjectDetailResponse> {
  return request<ProjectDetailResponse>(`/api/projects/${encodeURIComponent(projectId)}`);
}

export async function updateProject(projectId: string, input: { slug: string; name: string; expectedUpdatedAt: string }): Promise<SafeProjectDto> {
  return request<SafeProjectDto>(`/api/projects/${encodeURIComponent(projectId)}`, mutation('PATCH', input));
}

export async function assignContentScope(projectId: string, input: { table: ProjectContentTable; entryId: string; projectId: string | null }): Promise<void> {
  return request<void>(`/api/projects/${encodeURIComponent(projectId)}/content-scope`, mutation('PUT', input));
}

export async function createProjectBinding(projectId: string, input: {
  handle: string;
  kind: string;
  providerKey: string;
  providerResourceId?: string | null;
  config?: Record<string, unknown>;
  reason?: string;
}): Promise<SafeProjectBindingDto> {
  return request<SafeProjectBindingDto>(`/api/projects/${encodeURIComponent(projectId)}/bindings`, mutation('POST', input));
}

export async function verifyProjectBinding(projectId: string, bindingId: string): Promise<SafeProjectBindingDto> {
  return request<SafeProjectBindingDto>(`/api/projects/${encodeURIComponent(projectId)}/bindings/${encodeURIComponent(bindingId)}/verify`, mutation('POST'));
}

export async function detachProjectBinding(projectId: string, bindingId: string, reason: string): Promise<SafeProjectBindingDto> {
  return request<SafeProjectBindingDto>(`/api/projects/${encodeURIComponent(projectId)}/bindings/${encodeURIComponent(bindingId)}/detach`, mutation('POST', { reason }));
}

export async function saveDeployTarget(projectId: string, input: {
  deployTargetKey: string;
  targetConfig: Record<string, unknown>;
  isDefault: boolean;
  status: 'pending' | 'ready' | 'error' | 'disabled';
}): Promise<SafeProjectDeployTargetDto> {
  return request<SafeProjectDeployTargetDto>(`/api/projects/${encodeURIComponent(projectId)}/deploy-targets`, mutation('POST', input));
}

export async function deployProject(projectId: string, input: { deployTargetKey: string; manifest: unknown }): Promise<unknown> {
  return request(`/api/projects/${encodeURIComponent(projectId)}/deploy`, mutation('POST', input));
}

export async function archiveProject(projectId: string): Promise<SafeProjectDto> {
  return request<SafeProjectDto>(`/api/projects/${encodeURIComponent(projectId)}/archive`, mutation('POST'));
}

export async function restoreProject(projectId: string): Promise<SafeProjectDto> {
  return request<SafeProjectDto>(`/api/projects/${encodeURIComponent(projectId)}/restore`, mutation('POST'));
}

export async function deleteProject(projectId: string, input: {
  contentDisposition: 'reassign' | 'share' | 'delete';
  targetProjectId?: string | null;
  resourceDispositions: Record<string, 'detach' | 'external_delete'>;
  providerResourceDispositions: Record<string, 'retain' | 'external_delete'>;
  reason: string;
}): Promise<{ deleted: true; projectId: string }> {
  return request(`/api/projects/${encodeURIComponent(projectId)}/delete`, mutation('POST', input));
}
