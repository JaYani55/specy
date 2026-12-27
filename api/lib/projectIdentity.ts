import { createSupabaseAdminClient, type Env } from './supabase.ts';
import { BindingValidationError, safeErrorMessage } from './bindingValidation.ts';
import type { ProjectRow } from './projectTypes.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export async function getCoreProject(env: Env, projectId: string): Promise<ProjectRow> {
  if (!isUuid(projectId)) {
    throw new BindingValidationError('Ungültige Projekt-ID.', 400, 'invalid_project_id');
  }
  const admin = await createSupabaseAdminClient(env);
  const { data, error } = await admin.from('projects').select('*').eq('id', projectId).maybeSingle();
  if (error) {
    throw new BindingValidationError(safeErrorMessage(error, 'Projekt konnte nicht geladen werden.'), 500, 'project_read_failed');
  }
  if (!data) throw new BindingValidationError('Projekt nicht gefunden.', 404, 'project_not_found');
  return data as ProjectRow;
}

/** Resolve stable UUID first, then the temporary opaque legacy mapping. */
export async function resolveCoreProject(
  env: Env,
  tenantId: string,
  projectKey: string,
): Promise<ProjectRow> {
  const admin = await createSupabaseAdminClient(env);
  if (isUuid(projectKey)) {
    const { data, error } = await admin.from('projects').select('*')
      .eq('id', projectKey).eq('tenant_id', tenantId).maybeSingle();
    if (error) {
      throw new BindingValidationError(safeErrorMessage(error, 'Projekt konnte nicht geladen werden.'), 500, 'project_read_failed');
    }
    if (data) return data as ProjectRow;
  }
  const { data, error } = await admin.from('projects').select('*')
    .eq('tenant_id', tenantId).eq('legacy_key', projectKey).maybeSingle();
  if (error) {
    throw new BindingValidationError(safeErrorMessage(error, 'Projekt konnte nicht geladen werden.'), 500, 'project_read_failed');
  }
  if (!data) throw new BindingValidationError('Projekt nicht gefunden.', 404, 'project_not_found');
  return data as ProjectRow;
}

export function requireActiveProject(project: ProjectRow): ProjectRow {
  if (project.status !== 'active') {
    throw new BindingValidationError('Archivierte Projekte können nicht verändert oder bereitgestellt werden.', 409, 'project_archived');
  }
  return project;
}
