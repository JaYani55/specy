import type { Context } from 'hono';
import type { VerifiedAuthSession } from './auth.ts';
import { createSupabaseAdminClient, type Env } from './supabase.ts';
import { BindingValidationError, hasRootConsoleSession, safeErrorMessage } from './bindingValidation.ts';
import { getCoreProject, isUuid } from './projectIdentity.ts';
import {
  capabilitiesFromRpc,
  type ProjectCapabilities,
  type ProjectCapability,
  type ProjectRow,
} from './projectTypes.ts';

export interface ProjectActor {
  auth: VerifiedAuthSession;
  capabilities: ProjectCapabilities;
}

export interface AuthorizedProject extends ProjectActor {
  project: ProjectRow;
}

export async function getProjectCapabilities(
  env: Env,
  auth: VerifiedAuthSession,
  tenantId: string,
  projectId?: string,
): Promise<ProjectCapabilities> {
  if (!hasRootConsoleSession(auth) || !auth.userId || auth.tenantId !== tenantId) {
    throw new BindingValidationError('Eine aktuelle Root-Sitzung für diesen Workspace ist erforderlich.', 403, 'console_scope_required');
  }
  const admin = await createSupabaseAdminClient(env);
  const { data, error } = await admin.rpc('get_core_project_capabilities', {
    p_tenant_id: tenantId,
    p_user_id: auth.userId,
    ...(projectId ? { p_project_id: projectId } : {}),
  });
  if (error) {
    throw new BindingValidationError(safeErrorMessage(error, 'Projektberechtigungen konnten nicht geprüft werden.'), 500, 'project_authz_failed');
  }
  return capabilitiesFromRpc(data);
}

export function assertProjectCapability(
  capabilities: ProjectCapabilities,
  capability: ProjectCapability,
): void {
  if (!capabilities[capability]) {
    throw new BindingValidationError('Die erforderliche Projektberechtigung fehlt.', 403, 'project_capability_required');
  }
}

export async function authorizeProjectActor(
  env: Env,
  auth: VerifiedAuthSession,
  tenantId: string,
  capability: ProjectCapability,
): Promise<ProjectActor> {
  const capabilities = await getProjectCapabilities(env, auth, tenantId);
  assertProjectCapability(capabilities, capability);
  return { auth, capabilities };
}

export async function authorizeCoreProject(
  env: Env,
  auth: VerifiedAuthSession,
  projectId: string,
  capability: ProjectCapability,
  activeOnly = false,
): Promise<AuthorizedProject> {
  const project = await getCoreProject(env, projectId);
  const capabilities = await getProjectCapabilities(env, auth, project.tenant_id, project.id);
  if (capabilities.accessMode === 'restricted' && !capabilities.read) {
    // Do not disclose restricted project existence or its resources.
    throw new BindingValidationError('Projekt nicht gefunden.', 404, 'project_not_found');
  }
  assertProjectCapability(capabilities, capability);
  const actor = { auth, capabilities };
  if (activeOnly && project.status !== 'active') {
    throw new BindingValidationError('Archivierte Projekte können nicht verändert oder bereitgestellt werden.', 409, 'project_archived');
  }
  return { ...actor, project };
}

export async function listAccessibleProjectIds(
  env: Env,
  auth: VerifiedAuthSession,
  tenantId: string,
): Promise<string[]> {
  const capabilities = await getProjectCapabilities(env, auth, tenantId);
  assertProjectCapability(capabilities, 'read');
  const admin = await createSupabaseAdminClient(env);
  const { data, error } = await admin.rpc('list_accessible_project_ids', {
    p_tenant_id: tenantId,
    p_user_id: auth.userId,
  });
  if (error) {
    throw new BindingValidationError(safeErrorMessage(error, 'Projektberechtigungen konnten nicht geprüft werden.'), 500, 'project_authz_failed');
  }
  return (data ?? []).map((id: unknown) => String(id));
}

export interface ProjectContentAccessRow {
  project_id?: string | null;
  tenant_id?: string | null;
}

/** Authorize an assigned content row, or a workspace-shared row in workspace mode. */
export async function authorizeContentRow(
  env: Env,
  auth: VerifiedAuthSession,
  row: ProjectContentAccessRow,
  capability: ProjectCapability,
): Promise<ProjectActor | AuthorizedProject> {
  if (row.project_id) return authorizeCoreProject(env, auth, row.project_id, capability);
  const tenantId = row.tenant_id ?? auth.tenantId;
  if (!tenantId) throw new BindingValidationError('Eine aktuelle Root-Sitzung ist erforderlich.', 403, 'console_scope_required');
  if (row.tenant_id && row.tenant_id !== auth.tenantId) {
    throw new BindingValidationError('Inhalt nicht gefunden.', 404, 'content_not_found');
  }
  return authorizeProjectActor(env, auth, tenantId, capability === 'contentManage' ? 'write' : capability);
}

export async function authorizeContentById(
  env: Env,
  auth: VerifiedAuthSession,
  table: 'pages' | 'page_schemas' | 'objects' | 'forms',
  id: string,
  capability: ProjectCapability,
): Promise<ProjectActor | AuthorizedProject> {
  if (!isUuid(id)) throw new BindingValidationError('Ungültige Inhalts-ID.', 422, 'invalid_content_id');
  const admin = await createSupabaseAdminClient(env);
  const { data, error } = await admin.from(table)
    .select('project_id, tenant_id')
    .eq('id', id)
    .maybeSingle();
  if (error) throw new BindingValidationError(safeErrorMessage(error, 'Inhalt konnte nicht geladen werden.'), 500, 'content_access_failed');
  if (!data) throw new BindingValidationError('Inhalt nicht gefunden.', 404, 'content_not_found');
  return authorizeContentRow(env, auth, data as ProjectContentAccessRow, capability);
}

/** Authorize a spec against every enabled project that currently attaches it. */
export async function authorizeSpecMutation(
  env: Env,
  auth: VerifiedAuthSession,
  specId: string,
  capability: ProjectCapability,
  unattached: 'workspace' | 'skip' = 'workspace',
): Promise<void> {
  if (!isUuid(specId)) throw new BindingValidationError('Ungültige Spec-ID.', 422, 'invalid_content_id');
  const admin = await createSupabaseAdminClient(env);
  const { data: attachments, error: attachmentError } = await admin.from('page_schema_specs')
    .select('schema_id')
    .eq('spec_id', specId)
    .eq('enabled', true)
    .limit(1001);
  if (attachmentError) throw new BindingValidationError(safeErrorMessage(attachmentError, 'Spec-Zuordnungen konnten nicht geladen werden.'), 500, 'content_access_failed');
  if ((attachments ?? []).length > 1000) throw new BindingValidationError('Zu viele Spec-Zuordnungen für eine sichere Prüfung.', 409, 'spec_attachments_truncated');
  const schemaIds = [...new Set((attachments ?? []).map((row) => String(row.schema_id)))];
  if (schemaIds.length === 0) {
    if (unattached === 'skip') return;
    const tenantId = auth.tenantId;
    if (!tenantId) throw new BindingValidationError('Eine aktuelle Root-Sitzung ist erforderlich.', 403, 'console_scope_required');
    await authorizeProjectActor(env, auth, tenantId, capability === 'contentManage' ? 'write' : capability);
    return;
  }
  const { data: schemas, error: schemaError } = await admin.from('page_schemas')
    .select('id, project_id, tenant_id')
    .in('id', schemaIds);
  if (schemaError) throw new BindingValidationError(safeErrorMessage(schemaError, 'Spec-Schemas konnten nicht geladen werden.'), 500, 'content_access_failed');
  if ((schemas ?? []).length !== schemaIds.length) throw new BindingValidationError('Spec-Schema nicht gefunden.', 404, 'content_not_found');
  for (const schema of schemas ?? []) {
    await authorizeContentRow(env, auth, schema as ProjectContentAccessRow, capability);
  }
}

export async function authorizeSchemaSlug(
  env: Env,
  auth: VerifiedAuthSession,
  slug: string,
  capability: ProjectCapability,
): Promise<ProjectActor | AuthorizedProject> {
  const admin = await createSupabaseAdminClient(env);
  const { data, error } = await admin.from('page_schemas')
    .select('id, project_id, tenant_id')
    .eq('api_slug', slug)
    .maybeSingle();
  if (error) throw new BindingValidationError(safeErrorMessage(error, 'Schema konnte nicht geladen werden.'), 500, 'content_access_failed');
  if (!data) throw new BindingValidationError('Schema nicht gefunden.', 404, 'schema_not_found');
  return authorizeContentRow(env, auth, data as ProjectContentAccessRow, capability);
}

export async function requireProjectRouteActor(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  capability: ProjectCapability,
): Promise<ProjectActor | Response> {
  const { requireAuthSession } = await import('./auth.ts');
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  try {
    return await authorizeProjectActor(c.env, auth, tenantId, capability);
  } catch (error) {
    if (error instanceof BindingValidationError) {
      return c.json({ error: error.message, code: error.code }, error.status as 400 | 401 | 403 | 404 | 409 | 422 | 500);
    }
    throw error;
  }
}
