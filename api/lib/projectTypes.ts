import type { VerifiedAuthSession } from './auth.ts';
import type { BindingKind, BindingStatus } from './bindingTypes.ts';
import { BindingValidationError } from './bindingValidation.ts';

export const PROJECT_CAPABILITIES = [
  'projects.read',
  'projects.write',
  'projects.resources.read',
  'projects.resources.manage',
  'projects.deploy',
] as const;

export type ProjectCapabilityTag = typeof PROJECT_CAPABILITIES[number];
export type ProjectCapability = 'read' | 'write' | 'resourcesRead' | 'resourcesManage' | 'deploy' | 'admin';

export interface ProjectCapabilities {
  read: boolean;
  write: boolean;
  resourcesRead: boolean;
  resourcesManage: boolean;
  deploy: boolean;
  admin: boolean;
}

export const NO_PROJECT_CAPABILITIES: Readonly<ProjectCapabilities> = Object.freeze({
  read: false,
  write: false,
  resourcesRead: false,
  resourcesManage: false,
  deploy: false,
  admin: false,
});

export interface ProjectRow {
  id: string;
  tenant_id: string;
  slug: string;
  name: string;
  status: 'active' | 'archived';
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

export interface SafeProjectResourceSummary {
  bindings: SafeProjectBindingDto[];
  deployTargets: SafeProjectDeployTargetDto[];
}

export type ProjectContentTable = 'pages' | 'forms' | 'page_schemas' | 'objects';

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
  return {
    read: row['projects.read'] === true,
    write: row['projects.write'] === true,
    resourcesRead: row['projects.resources.read'] === true,
    resourcesManage: row['projects.resources.manage'] === true,
    deploy: row['projects.deploy'] === true,
    admin: row['projects.admin'] === true,
  };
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
