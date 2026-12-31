import type { VerifiedAuthSession } from './auth.ts';
import { authorizeCoreProject } from './projectAuthz.ts';
import type { ProjectRow } from './projectTypes.ts';
import { createSupabaseAdminClient, type Env } from './supabase.ts';
import { getPublicWorkerUrl } from './systemConfig.ts';
import {
  assertNoSensitiveData,
  assertSafeText,
  BindingValidationError,
  safeErrorMessage,
} from './bindingValidation.ts';

export const PROJECT_RUNTIME_CONFIG_PATH = '.specy/generated/runtime-config.json';
const SCHEMA_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface ProjectRuntimeSchema {
  stableKey: string;
  apiSlug: string;
  definitionRevision: number;
}

export interface ProjectRuntimeConfig {
  version: 1;
  apiUrl: string;
  supabaseUrl: string;
  authIssuer: string;
  jwksUrl: string;
  tenantId: string;
  projectId: string;
  workspaceSlug: string;
  schemas: ProjectRuntimeSchema[];
}

interface SchemaRow {
  slug: string;
  api_slug: string;
  tenant_id: string | null;
  project_id: string | null;
  registration_status: string;
  definition_revision: number | null;
}

export interface RuntimeConfigDependencies {
  authorizeProject?: typeof authorizeCoreProject;
  getPublicWorkerUrl?: typeof getPublicWorkerUrl;
  listSchemas?: (env: Env, project: ProjectRow, stableKeys: string[]) => Promise<SchemaRow[]>;
}

function normalizedHttpUrl(value: string, field: string): string {
  let trimmed: string;
  try {
    trimmed = assertSafeText(value, field, 2_048).replace(/\/+$/, '');
  } catch (error) {
    if (error instanceof BindingValidationError) {
      throw new BindingValidationError(error.message, 422, 'runtime_config_invalid');
    }
    throw error;
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new BindingValidationError(`${field} muss eine absolute URL sein.`, 422, 'runtime_config_invalid');
  }
  const loopback = ['localhost', '127.0.0.1', '::1'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) || url.username || url.password) {
    throw new BindingValidationError(`${field} muss HTTPS ohne Zugangsdaten verwenden.`, 422, 'runtime_config_invalid');
  }
  return trimmed;
}

function stableKeys(input: string[] | undefined): string[] {
  const keys = [...new Set((input ?? []).map((key) => assertSafeText(key, 'schemaKey', 128)))];
  for (const key of keys) {
    if (!SCHEMA_KEY_RE.test(key) || key === '.' || key === '..') {
      throw new BindingValidationError(`Ungültiger stabiler Schema-Schlüssel: ${key}.`, 422, 'invalid_schema_reference');
    }
  }
  if (keys.length > 128) throw new BindingValidationError('Zu viele Schema-Schlüssel.', 422, 'too_many_schema_references');
  return keys.sort();
}

async function listAuthorizedSchemas(env: Env, project: ProjectRow, keys: string[]): Promise<SchemaRow[]> {
  if (keys.length === 0) return [];
  const admin = await createSupabaseAdminClient(env);
  const { data, error } = await admin.from('page_schemas')
    .select('slug, api_slug, tenant_id, project_id, registration_status, definition_revision')
    .in('slug', keys)
    .or(`and(tenant_id.is.null,project_id.is.null),and(tenant_id.eq.${project.tenant_id},project_id.eq.${project.id})`);
  if (error) throw new BindingValidationError(safeErrorMessage(error, 'Schemas konnten nicht geladen werden.'), 500, 'schema_mapping_failed');
  return (data ?? []) as SchemaRow[];
}

/**
 * Builds deterministic, public runtime configuration from authorized Specy
 * records. Environment-specific API slugs never need to be tracked in Git or
 * supplied as Cloudflare bindings. The result is hashed into Receipt v3.
 */
export async function buildProjectRuntimeConfig(
  env: Env,
  auth: VerifiedAuthSession,
  projectId: string,
  input: { requestOrigin?: string; schemaKeys?: string[] } = {},
  dependencies: RuntimeConfigDependencies = {},
): Promise<ProjectRuntimeConfig> {
  const authorize = dependencies.authorizeProject ?? authorizeCoreProject;
  const { project } = await authorize(env, auth, projectId, 'read');
  const keys = stableKeys(input.schemaKeys);
  const [apiUrl, rows] = await Promise.all([
    (dependencies.getPublicWorkerUrl ?? getPublicWorkerUrl)(env, input.requestOrigin),
    (dependencies.listSchemas ?? listAuthorizedSchemas)(env, project, keys),
  ]);
  const supabaseUrl = normalizedHttpUrl(env.SUPABASE_URL, 'SUPABASE_URL');
  const byKey = new Map<string, SchemaRow[]>();
  for (const row of rows) {
    const global = row.tenant_id === null && row.project_id === null;
    const assigned = row.tenant_id === project.tenant_id && row.project_id === project.id;
    if (!global && !assigned) continue;
    const group = byKey.get(row.slug) ?? [];
    group.push(row);
    byKey.set(row.slug, group);
  }

  const schemas: ProjectRuntimeSchema[] = [];
  for (const key of keys) {
    const matches = byKey.get(key) ?? [];
    if (matches.length === 0) {
      throw new BindingValidationError(`Schema ${key} ist nicht global oder diesem Projekt zugewiesen.`, 404, 'schema_mapping_not_found');
    }
    const pending = matches.find((row) => row.registration_status !== 'registered');
    if (pending) throw new BindingValidationError(`Schema ${key} ist noch nicht registriert.`, 409, 'schema_mapping_not_registered');
    const apiSlugs = [...new Set(matches.map((row) => row.api_slug))];
    if (apiSlugs.length !== 1 || !SCHEMA_KEY_RE.test(apiSlugs[0]!)) {
      throw new BindingValidationError(`Schema ${key} ist mehrdeutig.`, 409, 'schema_mapping_ambiguous');
    }
    schemas.push({
      stableKey: key,
      apiSlug: apiSlugs[0]!,
      definitionRevision: Math.max(...matches.map((row) => Number(row.definition_revision ?? 1))),
    });
  }

  const config: ProjectRuntimeConfig = {
    version: 1,
    apiUrl: normalizedHttpUrl(apiUrl, 'publicWorkerUrl'),
    supabaseUrl,
    authIssuer: `${supabaseUrl}/auth/v1`,
    jwksUrl: `${supabaseUrl}/auth/v1/.well-known/jwks.json`,
    tenantId: project.tenant_id,
    projectId: project.id,
    workspaceSlug: project.slug,
    schemas,
  };
  assertNoSensitiveData(config, 'runtimeConfig');
  return config;
}
