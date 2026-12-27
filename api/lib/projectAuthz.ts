import type { Context } from 'hono';
import type { VerifiedAuthSession } from './auth.ts';
import { createSupabaseAdminClient, type Env } from './supabase.ts';
import { BindingValidationError, hasRootConsoleSession, safeErrorMessage } from './bindingValidation.ts';
import { getCoreProject } from './projectIdentity.ts';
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
): Promise<ProjectCapabilities> {
  if (!hasRootConsoleSession(auth) || !auth.userId || auth.tenantId !== tenantId) {
    throw new BindingValidationError('Eine aktuelle Root-Sitzung für diesen Workspace ist erforderlich.', 403, 'console_scope_required');
  }
  const admin = await createSupabaseAdminClient(env);
  const { data, error } = await admin.rpc('get_core_project_capabilities', {
    p_tenant_id: tenantId,
    p_user_id: auth.userId,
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
  const actor = await authorizeProjectActor(env, auth, project.tenant_id, capability);
  if (activeOnly && project.status !== 'active') {
    throw new BindingValidationError('Archivierte Projekte können nicht verändert oder bereitgestellt werden.', 409, 'project_archived');
  }
  return { ...actor, project };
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
