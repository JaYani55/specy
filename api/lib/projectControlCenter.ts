import type { VerifiedAuthSession } from './auth.ts';
import { BindingValidationError, safeErrorMessage } from './bindingValidation.ts';
import { createSupabaseAdminClient, type Env } from './supabase.ts';
import { authorizeCoreProject } from './projectAuthz.ts';
import { isUuid } from './projectIdentity.ts';
import { getProjectDetail } from './projectService.ts';
import { listProjectContentInventory } from './projectContent.ts';
import type {
  ProjectAccessMode,
  ProjectCapabilities,
  ProjectContentInventoryItemDto,
} from './projectTypes.ts';

export const PROJECT_CONTROL_CENTER_PROTOCOL_VERSION = 1;
export const PROJECT_CONTROL_CENTER_CAPABILITY_TAGS = [
  'projects.read',
  'projects.content.manage',
  'projects.resources.manage',
  'projects.deploy',
] as const;

export type ProjectControlCenterCapability = typeof PROJECT_CONTROL_CENTER_CAPABILITY_TAGS[number];

export interface ProjectAccessGrantDto {
  id: string;
  projectId: string;
  tenantId: string;
  granteeUserId: string | null;
  granteeRoleId: string | null;
  capabilities: ProjectControlCenterCapability[];
  createdAt: string;
  updatedAt: string;
}

export interface ProjectControlCenterDto {
  protocolVersion: number;
  project: unknown;
  accessMode: ProjectAccessMode;
  effectiveCapabilities: ProjectCapabilities;
  contentScope: {
    schemas: ProjectContentInventoryItemDto[];
    collections: ProjectContentInventoryItemDto[];
    objects: ProjectContentInventoryItemDto[];
    sharedReferences: ProjectContentInventoryItemDto[];
    truncated: boolean;
  };
  resources: unknown;
  repository: {
    protocolVersion: number;
    versions: Record<string, number>;
  };
  compile: {
    activeTarget: unknown;
    status: 'not-compiled';
  };
  accessGrants?: ProjectAccessGrantDto[];
}

export function normalizeProjectAccessMode(value: unknown): ProjectAccessMode {
  if (value !== 'workspace' && value !== 'restricted') {
    throw new BindingValidationError("accessMode muss 'workspace' oder 'restricted' sein.", 422, 'invalid_project_access_mode');
  }
  return value;
}

export function normalizeControlCenterCapabilities(value: unknown): ProjectControlCenterCapability[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new BindingValidationError('Mindestens eine Projektberechtigung ist erforderlich.', 422, 'invalid_project_capabilities');
  }
  const capabilities = value.map((entry) => {
    if (typeof entry !== 'string' || !(PROJECT_CONTROL_CENTER_CAPABILITY_TAGS as readonly string[]).includes(entry)) {
      throw new BindingValidationError(`Unbekannte Projektberechtigung: ${String(entry)}`, 422, 'invalid_project_capability');
    }
    return entry as ProjectControlCenterCapability;
  });
  return [...new Set(capabilities)];
}

function serializeGrant(row: Record<string, unknown>): ProjectAccessGrantDto {
  const rawCapabilities = Array.isArray(row.capabilities) ? row.capabilities : [];
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    tenantId: String(row.tenant_id),
    granteeUserId: row.grantee_user_id ? String(row.grantee_user_id) : null,
    granteeRoleId: row.grantee_role_id ? String(row.grantee_role_id) : null,
    capabilities: normalizeControlCenterCapabilities(rawCapabilities),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export async function listProjectAccessGrants(
  env: Env,
  auth: VerifiedAuthSession,
  projectId: string,
): Promise<ProjectAccessGrantDto[]> {
  await authorizeCoreProject(env, auth, projectId, 'admin');
  const admin = await createSupabaseAdminClient(env);
  const { data, error } = await admin.from('project_access_grants')
    .select('id, project_id, tenant_id, grantee_user_id, grantee_role_id, capabilities, created_at, updated_at')
    .eq('project_id', projectId)
    .order('created_at', { ascending: true })
    .limit(200);
  if (error) throw new BindingValidationError(safeErrorMessage(error, 'Projektfreigaben konnten nicht geladen werden.'), 500, 'project_grants_failed');
  return (data ?? []).map((row) => serializeGrant(row as Record<string, unknown>));
}

export async function upsertProjectAccessGrant(
  env: Env,
  auth: VerifiedAuthSession,
  projectId: string,
  input: { granteeUserId?: unknown; granteeRoleId?: unknown; capabilities?: unknown },
): Promise<ProjectAccessGrantDto> {
  const { project } = await authorizeCoreProject(env, auth, projectId, 'admin');
  const granteeUserId = input.granteeUserId === null || input.granteeUserId === undefined ? null : input.granteeUserId;
  const granteeRoleId = input.granteeRoleId === null || input.granteeRoleId === undefined ? null : input.granteeRoleId;
  if ((granteeUserId === null) === (granteeRoleId === null)
    || (granteeUserId !== null && (typeof granteeUserId !== 'string' || !isUuid(granteeUserId)))
    || (granteeRoleId !== null && (typeof granteeRoleId !== 'string' || !isUuid(granteeRoleId)))) {
    throw new BindingValidationError('Genau eine gültige Benutzer- oder Rollen-ID ist erforderlich.', 422, 'invalid_project_grantee');
  }
  const capabilities = normalizeControlCenterCapabilities(input.capabilities);
  const admin = await createSupabaseAdminClient(env);
  const granteeColumn = granteeUserId !== null ? 'grantee_user_id' : 'grantee_role_id';
  const granteeId = granteeUserId ?? granteeRoleId;
  const { data: existing, error: loadError } = await admin.from('project_access_grants')
    .select('id')
    .eq('project_id', project.id)
    .eq(granteeColumn, granteeId)
    .maybeSingle();
  if (loadError) throw new BindingValidationError(safeErrorMessage(loadError, 'Projektfreigabe konnte nicht geladen werden.'), 500, 'project_grants_failed');

  const values = {
    project_id: project.id,
    tenant_id: project.tenant_id,
    grantee_user_id: granteeUserId,
    grantee_role_id: granteeRoleId,
    capabilities,
    updated_at: new Date().toISOString(),
  };
  const query = existing
    ? admin.from('project_access_grants').update(values).eq('id', String(existing.id))
    : admin.from('project_access_grants').insert({ ...values, created_by: auth.userId });
  const { data, error } = await query
    .select('id, project_id, tenant_id, grantee_user_id, grantee_role_id, capabilities, created_at, updated_at')
    .single();
  if (error) {
    const status = error.code === '23505' ? 409 : 500;
    throw new BindingValidationError(safeErrorMessage(error, 'Projektfreigabe konnte nicht gespeichert werden.'), status, 'project_grant_failed');
  }
  return serializeGrant(data as Record<string, unknown>);
}

export async function revokeProjectAccessGrant(
  env: Env,
  auth: VerifiedAuthSession,
  projectId: string,
  grantId: string,
): Promise<void> {
  await authorizeCoreProject(env, auth, projectId, 'admin');
  if (!isUuid(grantId)) throw new BindingValidationError('Ungültige Freigabe-ID.', 422, 'invalid_project_grant_id');
  const admin = await createSupabaseAdminClient(env);
  const { data, error } = await admin.from('project_access_grants')
    .delete()
    .eq('id', grantId)
    .eq('project_id', projectId)
    .select('id')
    .maybeSingle();
  if (error) throw new BindingValidationError(safeErrorMessage(error, 'Projektfreigabe konnte nicht entfernt werden.'), 500, 'project_grant_failed');
  if (!data) throw new BindingValidationError('Projektfreigabe nicht gefunden.', 404, 'project_grant_not_found');
}

export async function setProjectAccessMode(
  env: Env,
  auth: VerifiedAuthSession,
  projectId: string,
  value: unknown,
): Promise<ProjectAccessMode> {
  const accessMode = normalizeProjectAccessMode(value);
  await authorizeCoreProject(env, auth, projectId, 'admin');
  const admin = await createSupabaseAdminClient(env);
  const { error } = await admin.from('projects')
    .update({ access_mode: accessMode })
    .eq('id', projectId);
  if (error) throw new BindingValidationError(safeErrorMessage(error, 'Projekt-Zugriffsmodus konnte nicht gespeichert werden.'), 500, 'project_access_mode_failed');
  return accessMode;
}

async function listSharedReferences(
  env: Env,
  project: { tenantId: string },
): Promise<ProjectContentInventoryItemDto[]> {
  const admin = await createSupabaseAdminClient(env);
  const scope = `tenant_id.eq.${project.tenantId},tenant_id.is.null`;
  const [schemas, objects] = await Promise.all([
    admin.from('page_schemas')
      .select('id, name, slug, registration_status, project_id, definition_revision, updated_at')
      .or(scope)
      .is('project_id', null)
      .order('name')
      .limit(50),
    admin.from('objects')
      .select('id, name, slug, status, project_id, version, updated_at')
      .or(scope)
      .is('project_id', null)
      .order('name')
      .limit(50),
  ]);
  if (schemas.error) throw new BindingValidationError(safeErrorMessage(schemas.error, 'Geteilte Schemas konnten nicht geladen werden.'), 500, 'content_scope_failed');
  if (objects.error) throw new BindingValidationError(safeErrorMessage(objects.error, 'Geteilte Objects konnten nicht geladen werden.'), 500, 'content_scope_failed');

  const mapRow = (row: Record<string, unknown>, type: 'page_schemas' | 'objects'): ProjectContentInventoryItemDto => {
    const numericVersion = Number(row.definition_revision ?? row.version);
    return {
      id: String(row.id),
      type,
      name: String(row.name ?? 'Ohne Namen'),
      slug: row.slug ? String(row.slug) : null,
      status: String(row.status ?? row.registration_status ?? 'active'),
      projectId: null,
      updatedAt: String(row.updated_at),
      ...(Number.isSafeInteger(numericVersion) && numericVersion > 0 ? { version: numericVersion } : {}),
      assignable: false,
      blockedReason: 'Workspace-geteilte Referenz; nicht als Projektinhalt verändert.',
      dependencyCount: 0,
    };
  };
  return [
    ...(schemas.data ?? []).map((row) => mapRow(row as Record<string, unknown>, 'page_schemas')),
    ...(objects.data ?? []).map((row) => mapRow(row as Record<string, unknown>, 'objects')),
  ];
}

/** Shared read model for both Specy Console and @specy/cli. No compile occurs. */
export async function getProjectControlCenter(
  env: Env,
  auth: VerifiedAuthSession,
  projectId: string,
): Promise<ProjectControlCenterDto> {
  const detail = await getProjectDetail(env, auth, projectId);
  const { project } = detail;
  const [schemas, collections, objects, sharedReferences, accessGrants] = await Promise.all([
    listProjectContentInventory(env, auth, projectId, { type: 'page_schemas', assignment: 'assigned', limit: 50 }),
    listProjectContentInventory(env, auth, projectId, { type: 'pages', assignment: 'assigned', limit: 50 }),
    listProjectContentInventory(env, auth, projectId, { type: 'objects', assignment: 'assigned', limit: 50 }),
    listSharedReferences(env, project),
    detail.project.capabilities.admin ? listProjectAccessGrants(env, auth, projectId) : Promise.resolve(undefined),
  ]);
  const versioned = [...schemas.rows, ...collections.rows, ...objects.rows];
  const sharedTruncated = sharedReferences.length >= 50;

  return {
    protocolVersion: PROJECT_CONTROL_CENTER_PROTOCOL_VERSION,
    project: detail.project,
    accessMode: detail.project.capabilities.accessMode ?? 'workspace',
    effectiveCapabilities: detail.project.capabilities,
    contentScope: {
      schemas: schemas.rows,
      collections: collections.rows,
      objects: objects.rows,
      sharedReferences,
      truncated: sharedTruncated
        || schemas.total > schemas.rows.length
        || collections.total > collections.rows.length
        || objects.total > objects.rows.length,
    },
    resources: detail.resources,
    repository: {
      protocolVersion: PROJECT_CONTROL_CENTER_PROTOCOL_VERSION,
      versions: Object.fromEntries(versioned.flatMap((row) =>
        row.version === undefined ? [] : [[`${row.type}:${row.id}`, row.version] as const])),
    },
    compile: {
      activeTarget: detail.resources.deployTargets.find((target) => target.isDefault)
        ?? detail.resources.deployTargets[0]
        ?? null,
      status: 'not-compiled',
    },
    ...(accessGrants ? { accessGrants } : {}),
  };
}
