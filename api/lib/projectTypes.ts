import type { VerifiedAuthSession } from './auth.ts';
import type { BindingKind, BindingStatus } from './bindingTypes.ts';
import { BindingValidationError } from './bindingValidation.ts';

export const PROJECT_CAPABILITIES = [
  'projects.read',
  'projects.write',
  'projects.content.manage',
  'projects.resources.read',
  'projects.resources.manage',
  'projects.deploy',
] as const;

export type ProjectCapabilityTag = typeof PROJECT_CAPABILITIES[number];
export type ProjectAccessMode = 'workspace' | 'restricted';
export type ProjectCapability = 'read' | 'write' | 'contentManage' | 'resourcesRead' | 'resourcesManage' | 'deploy' | 'admin';

export interface ProjectCapabilities {
  read: boolean;
  write: boolean;
  /** Present when the project-scoped Control Center RPC is used. */
  contentManage?: boolean;
  resourcesRead: boolean;
  resourcesManage: boolean;
  deploy: boolean;
  admin: boolean;
  /** Present when the project-scoped Control Center RPC is used. */
  accessMode?: ProjectAccessMode;
}

export const NO_PROJECT_CAPABILITIES: Readonly<ProjectCapabilities> = Object.freeze({
  read: false,
  write: false,
  resourcesRead: false,
  resourcesManage: false,
  deploy: false,
  admin: false,
  contentManage: false,
  accessMode: 'workspace',
});

export interface ProjectRow {
  id: string;
  tenant_id: string;
  slug: string;
  name: string;
  status: 'active' | 'archived';
  access_mode?: ProjectAccessMode;
  legacy_key: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProjectContentCounts {
  bindings: number;
  deployTargets: number;
  pages: number;
  forms: number;
  pageSchemas: number;
  objects: number;
  products?: number;
  registrationLinks?: number;
}

export interface SafeProjectDto {
  id: string;
  tenantId: string;
  slug: string;
  name: string;
  status: 'active' | 'archived';
  createdAt: string;
  updatedAt: string;
  capabilities: ProjectCapabilities;
  counts?: ProjectContentCounts;
}

export interface SafeProjectBindingDto {
  id: string;
  projectId: string;
  handle: string;
  kind: BindingKind;
  providerKey: string;
  providerDisplayName?: string;
  resourceSharing: 'shared' | 'exclusive';
  status: BindingStatus;
  statusMessage: string;
  hasSecretRef: boolean;
  lastCheckedAt: string | null;
  lastVerifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SafeProjectDeployTargetDto {
  id: string;
  projectId: string;
  deployTargetKey: string;
  isDefault: boolean;
  status: 'pending' | 'ready' | 'error' | 'disabled';
  lastDeployedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SafeProviderLifecycleResourceDto {
  providerKey: string;
  pluginId: string;
  providerResourceId: string;
  resourceKind: 'binding' | 'deploy_target';
  appKind?: 'isolate' | 'container';
  label: string;
  status: 'active' | 'unassigned' | 'pending' | 'deleting' | 'deleted' | 'unknown';
  projectId: string | null;
  retainSupported: boolean;
  deleteSupported: boolean;
}

export function toSafeProviderLifecycleResource(
  resource: ProviderLifecycleDtoRow,
): SafeProviderLifecycleResourceDto {
  return {
    providerKey: resource.providerKey,
    pluginId: resource.pluginId,
    providerResourceId: resource.providerResourceId,
    resourceKind: resource.resourceKind,
    ...(resource.appKind ? { appKind: resource.appKind } : {}),
    label: resource.label,
    status: resource.status,
    projectId: resource.projectId ?? null,
    retainSupported: resource.retainSupported === true,
    deleteSupported: resource.deleteSupported === true,
  };
}

export interface SafeLifecycleOperationDto {
  id: string;
  operation: 'detach' | 'external_delete';
  providerKey: string;
  providerResourceId: string;
  status: 'requested' | 'confirmed' | 'failed';
  generation: number;
  reason: string;
  createdAt: string;
  confirmedAt: string | null;
}

export interface SafeProjectResourceSummary {
  bindings: SafeProjectBindingDto[];
  deployTargets: SafeProjectDeployTargetDto[];
  providerResources?: SafeProviderLifecycleResourceDto[];
  lifecycleOperations?: SafeLifecycleOperationDto[];
}

export interface ProjectBindingDtoRow {
  id: string;
  project_id?: string | null;
  handle: string;
  kind: BindingKind;
  provider_key: string;
  resource_sharing: 'shared' | 'exclusive';
  status: BindingStatus;
  secret_ref: string | null;
  last_checked_at: string | null;
  last_verified_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProjectDeployTargetDtoRow {
  id: string;
  project_id?: string | null;
  deploy_target_key: string;
  is_default: boolean;
  status: 'pending' | 'ready' | 'error' | 'disabled';
  last_deployed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProviderLifecycleDtoRow {
  providerKey: string;
  pluginId: string;
  providerResourceId: string;
  resourceKind: 'binding' | 'deploy_target';
  appKind?: 'isolate' | 'container';
  label: string;
  status: 'active' | 'unassigned' | 'pending' | 'deleting' | 'deleted' | 'unknown';
  projectId?: string | null;
  retainSupported?: boolean;
  deleteSupported?: boolean;
}

export function toSafeBindingDto(
  row: ProjectBindingDtoRow,
  projectId: string,
  providerDisplayName?: string,
): SafeProjectBindingDto {
  return {
    id: row.id,
    projectId: row.project_id ?? projectId,
    handle: row.handle,
    kind: row.kind,
    providerKey: row.provider_key,
    ...(providerDisplayName ? { providerDisplayName } : {}),
    resourceSharing: row.resource_sharing,
    status: row.status,
    statusMessage: safeBindingStatusMessage(row.status),
    hasSecretRef: row.secret_ref !== null,
    lastCheckedAt: row.last_checked_at,
    lastVerifiedAt: row.last_verified_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function toSafeDeployTargetDto(row: ProjectDeployTargetDtoRow, projectId: string): SafeProjectDeployTargetDto {
  return {
    id: row.id,
    projectId: row.project_id ?? projectId,
    deployTargetKey: row.deploy_target_key,
    isDefault: row.is_default,
    status: row.status,
    lastDeployedAt: row.last_deployed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export type ProjectContentTable = 'pages' | 'forms' | 'page_schemas' | 'objects';
export type ProjectInventoryType = ProjectContentTable | 'products' | 'registration_links';

export interface ProjectContentInventoryItemDto {
  id: string;
  type: ProjectInventoryType;
  name: string;
  slug: string | null;
  status: string;
  projectId: string | null;
  updatedAt: string;
  /** Integer optimistic-lock revision when supplied by the content table. */
  version?: number;
  assignable: boolean;
  blockedReason: string | null;
  dependencyCount: number;
  aggregateId?: string | null;
}

export interface ProjectContentAssignmentResult {
  updatedItems: number;
  productAggregates: number;
  eventPages: number;
  schemas: number;
  registrationAggregates: number;
  dependentPages: number;
}

/** Safe service-role projection for the authorized bindings-topology read. */
export interface ProjectContentTopologyItemDto {
  id: string;
  tenantId: string;
  projectId: string;
  type: ProjectInventoryType;
  name: string;
  slug: string | null;
  status: string;
}

export interface ProjectLifecycleDecision {
  pluginId: string;
  allowed: boolean;
  code: string;
  message: string;
  resourceRefs?: string[];
}

export interface ProjectResourceDescription {
  pluginId: string;
  label: string;
  status: 'available' | 'unavailable';
}

export interface ProjectLifecycleHookContext {
  action: 'describeResources' | 'beforeArchive' | 'beforeDelete';
  project: SafeProjectDto;
  actor: VerifiedAuthSession;
  resources: SafeProjectResourceSummary;
  decisions: ProjectLifecycleDecision[];
  descriptions: ProjectResourceDescription[];
}

export function capabilitiesFromRpc(value: unknown): ProjectCapabilities {
  const row = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const capabilities: ProjectCapabilities = {
    read: row['projects.read'] === true,
    write: row['projects.write'] === true,
    resourcesRead: row['projects.resources.read'] === true,
    resourcesManage: row['projects.resources.manage'] === true,
    deploy: row['projects.deploy'] === true,
    admin: row['projects.admin'] === true,
  };
  // Keep the legacy DTO shape for the two-argument workspace RPC. The
  // project-scoped overload adds these fields additively.
  if (Object.prototype.hasOwnProperty.call(row, 'projects.content.manage')) {
    capabilities.contentManage = row['projects.content.manage'] === true;
  }
  if (row['projects.access_mode'] === 'workspace' || row['projects.access_mode'] === 'restricted') {
    capabilities.accessMode = row['projects.access_mode'];
  }
  return capabilities;
}

export function requireProjectCapability(
  capabilities: ProjectCapabilities,
  capability: ProjectCapability,
): void {
  if (!capabilities[capability]) {
    throw new BindingValidationError('Die erforderliche Projektberechtigung fehlt.', 403, 'project_capability_required');
  }
}

export function normalizeProjectSlug(value: unknown): string {
  if (typeof value !== 'string') throw new BindingValidationError('Projekt-Slug ist erforderlich.', 422, 'invalid_project_slug');
  const slug = value.trim().toLowerCase();
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 80) {
    throw new BindingValidationError('Projekt-Slug muss 1–80 Kleinbuchstaben, Ziffern oder Bindestriche verwenden.', 422, 'invalid_project_slug');
  }
  return slug;
}

export function normalizeProjectName(value: unknown): string {
  if (typeof value !== 'string') throw new BindingValidationError('Projektname ist erforderlich.', 422, 'invalid_project_name');
  const name = value.trim();
  if (name.length < 1 || name.length > 120 || name !== value) {
    throw new BindingValidationError('Projektname muss 1–120 Zeichen ohne führende/abschließende Leerzeichen haben.', 422, 'invalid_project_name');
  }
  return name;
}

export function toSafeProjectDto(
  row: ProjectRow,
  capabilities: ProjectCapabilities,
  counts?: ProjectContentCounts,
): SafeProjectDto {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    slug: row.slug,
    name: row.name,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    capabilities,
    ...(counts ? { counts } : {}),
  };
}

export function safeBindingStatusMessage(status: BindingStatus): string {
  switch (status) {
    case 'ready': return 'Bereit.';
    case 'pending': return 'Prüfung ausstehend.';
    case 'degraded': return 'Eingeschränkt verfügbar.';
    case 'auth_error': return 'Anbieter-Anmeldung erforderlich.';
    case 'detached': return 'Getrennt.';
    case 'error': return 'Prüfung fehlgeschlagen.';
  }
}
