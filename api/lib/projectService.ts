import { createSupabaseAdminClient, type Env } from './supabase.ts';
import type { VerifiedAuthSession } from './auth.ts';
import type { ProjectBindingRow } from './bindingHooks.ts';
import type { ProjectDeployTargetRow } from './deployTargetHooks.ts';
import { BindingValidationError, safeErrorMessage, sha256Hex } from './bindingValidation.ts';
import { authorizeCoreProject, authorizeProjectActor, listAccessibleProjectIds, type ProjectActor } from './projectAuthz.ts';
import { getCoreProject, resolveCoreProject } from './projectIdentity.ts';
import { slugifyProjectName, uniqueProjectSlug } from './projectSlug.ts';
import {
  normalizeProjectName,
  normalizeProjectSlug,
  toSafeBindingDto,
  toSafeDeployTargetDto,
  toSafeProjectDto,
  type ProjectContentCounts,
  type ProjectContentTable,
  type ProjectRow,
  type SafeProjectBindingDto,
  type SafeProjectDeployTargetDto,
  type SafeProjectDto,
  type SafeProjectResourceSummary,
} from './projectTypes.ts';

const CONTENT_TABLES: readonly ProjectContentTable[] = ['pages', 'forms', 'page_schemas', 'objects'];
const MAX_BATCH_ROWS = 10_000;

function emptyCounts(): ProjectContentCounts {
  return { bindings: 0, deployTargets: 0, pages: 0, forms: 0, pageSchemas: 0, objects: 0, products: 0, registrationLinks: 0 };
}

async function getProjectCounts(env: Env, projectIds: string[]): Promise<Record<string, ProjectContentCounts>> {
  const result = Object.fromEntries(projectIds.map((id) => [id, emptyCounts()])) as Record<string, ProjectContentCounts>;
  if (projectIds.length === 0) return result;
  const admin = await createSupabaseAdminClient(env);
  const specs = [
    ['bindings', 'project_bindings', true],
    ['deployTargets', 'project_deploy_targets', false],
    ['pages', 'pages', false],
    ['forms', 'forms', false],
    ['pageSchemas', 'page_schemas', false],
    ['objects', 'objects', false],
    ['registrationLinks', 'tenant_registration_links', false],
  ] as const;
  await Promise.all(specs.map(async ([key, table, liveOnly]) => {
    let query = admin.from(table).select('project_id').in('project_id', projectIds).limit(MAX_BATCH_ROWS);
    if (liveOnly) query = query.neq('status', 'detached');
    const { data, error } = await query;
    if (error) {
      throw new BindingValidationError(safeErrorMessage(error, 'Projektzahlen konnten nicht geladen werden.'), 500, 'project_counts_failed');
    }
    const rows = (data ?? []) as Array<{ project_id: string | null }>;
    if (rows.length >= MAX_BATCH_ROWS) {
      throw new BindingValidationError('Projektzahlen sind zu groß für eine sichere Abfrage.', 409, 'project_counts_truncated');
    }
    for (const row of rows) {
      if (row.project_id && result[row.project_id]) result[row.project_id][key] += 1;
    }
  }));

  const { data: projectPages, error: projectPagesError } = await admin.from('pages')
    .select('id, project_id').in('project_id', projectIds).limit(MAX_BATCH_ROWS);
  if (projectPagesError) {
    throw new BindingValidationError('Produktseiten konnten nicht geladen werden.', 500, 'project_counts_failed');
  }
  const pageProjects = new Map((projectPages ?? []).map((page) => [String(page.id), String(page.project_id)]));
  const pageIds = [...pageProjects.keys()];
  if (pageIds.length > 0) {
    const { data: products, error: productsError } = await admin.from('mentorbooking_products')
      .select('id, product_page_id').in('product_page_id', pageIds).is('retired_at', null).limit(MAX_BATCH_ROWS);
    if (productsError) {
      throw new BindingValidationError('Produkte konnten nicht geladen werden.', 500, 'project_counts_failed');
    }
    if ((projectPages?.length ?? 0) >= MAX_BATCH_ROWS || (products?.length ?? 0) >= MAX_BATCH_ROWS) {
      throw new BindingValidationError('Produktzahlen sind zu groß für eine sichere Abfrage.', 409, 'project_counts_truncated');
    }
    for (const product of products ?? []) {
      const projectId = pageProjects.get(String(product.product_page_id));
      if (projectId && result[projectId]) result[projectId].products = (result[projectId].products ?? 0) + 1;
    }
  }
  return result;
}

export { toSafeBindingDto, toSafeDeployTargetDto } from './projectTypes.ts';

export async function listProjects(
  env: Env,
  auth: VerifiedAuthSession,
  tenantId: string,
  filter: { status?: 'active' | 'archived'; search?: string; limit?: number; offset?: number } = {},
): Promise<{ rows: SafeProjectDto[]; total: number; capabilities: ProjectActor['capabilities'] }> {
  const actor = await authorizeProjectActor(env, auth, tenantId, 'read');
  const limit = Math.min(Math.max(filter.limit ?? 50, 1), 50);
  const offset = Math.max(filter.offset ?? 0, 0);
  const admin = await createSupabaseAdminClient(env);
  const accessibleIds = await listAccessibleProjectIds(env, auth, tenantId);
  if (accessibleIds.length === 0) return { rows: [], total: 0, capabilities: actor.capabilities };

  let query = admin.from('projects').select('*', { count: 'exact' })
    .eq('tenant_id', tenantId)
    .in('id', accessibleIds)
    .order('name', { ascending: true })
    .range(offset, offset + limit - 1);
  if (filter.status) query = query.eq('status', filter.status);
  if (filter.search) {
    const search = filter.search.trim().replace(/[\\%_,()]/g, '');
    if (search) query = query.or(`name.ilike.%${search}%,slug.ilike.%${search}%`);
  }
  const { data, error, count } = await query;
  if (error) {
    throw new BindingValidationError(safeErrorMessage(error, 'Projekte konnten nicht geladen werden.'), 500, 'project_list_failed');
  }
  const projects = (data ?? []) as ProjectRow[];
  const counts = await getProjectCounts(env, projects.map((project) => project.id));
  return {
    rows: projects.map((project) => toSafeProjectDto(project, actor.capabilities, counts[project.id])),
    total: count ?? 0,
    capabilities: actor.capabilities,
  };
}

export async function getProjectResources(
  env: Env,
  project: ProjectRow,
): Promise<SafeProjectResourceSummary> {
  const admin = await createSupabaseAdminClient(env);
  const [bindings, targets] = await Promise.all([
    admin.from('project_bindings').select('*')
      .eq('tenant_id', project.tenant_id).eq('project_id', project.id)
      .order('handle', { ascending: true }).limit(200),
    admin.from('project_deploy_targets').select('*')
      .eq('tenant_id', project.tenant_id).eq('project_id', project.id)
      .order('deploy_target_key', { ascending: true }).limit(200),
  ]);
  if (bindings.error || targets.error) {
    throw new BindingValidationError('Projektressourcen konnten nicht geladen werden.', 500, 'project_resources_failed');
  }
  const { collectBindingProviders } = await import('./bindingHooks.ts');
  const registry = await collectBindingProviders();
  const displayNames = new Map(registry.providers.map((provider) => [provider.providerKey, provider.displayName]));
  return {
    bindings: ((bindings.data ?? []) as ProjectBindingRow[]).map((row) =>
      toSafeBindingDto(row, project.id, displayNames.get(row.provider_key))),
    deployTargets: ((targets.data ?? []) as ProjectDeployTargetRow[]).map((row) => toSafeDeployTargetDto(row, project.id)),
  };
}

export async function getProjectDetail(
  env: Env,
  auth: VerifiedAuthSession,
  projectId: string,
): Promise<{ project: SafeProjectDto; resources: SafeProjectResourceSummary }> {
  const { project, capabilities } = await authorizeCoreProject(env, auth, projectId, 'read');
  const counts = (await getProjectCounts(env, [project.id]))[project.id];
  const resources = capabilities.resourcesRead
    ? await getProjectResources(env, project)
    : { bindings: [], deployTargets: [] };
  if (capabilities.resourcesRead) {
    const {
      listProjectLifecycleOperations,
      listProviderLifecycleResources,
      toSafeProviderLifecycleResource,
    } = await import('./resourceLifecycle.ts');
    const [providerResources, lifecycleOperations] = await Promise.all([
      listProviderLifecycleResources(env, auth, project),
      listProjectLifecycleOperations(env, project.id),
    ]);
    return {
      project: toSafeProjectDto(project, capabilities, counts),
      resources: {
        ...resources,
        providerResources: providerResources.map(toSafeProviderLifecycleResource),
        lifecycleOperations,
      },
    };
  }
  return { project: toSafeProjectDto(project, capabilities, counts), resources };
}

async function availableProjectSlug(
  env: Env,
  tenantId: string,
  name: string,
  requestedSlug?: string,
): Promise<string> {
  if (requestedSlug?.trim()) return normalizeProjectSlug(requestedSlug);
  const admin = await createSupabaseAdminClient(env);
  const { data, error } = await admin.from('projects').select('slug').eq('tenant_id', tenantId).limit(1000);
  if (error) {
    throw new BindingValidationError('Projekt-Slugs konnten nicht geprüft werden.', 500, 'project_slug_read_failed');
  }
  const rows = (data ?? []) as Array<{ slug: string }>;
  if (rows.length >= 1000) {
    throw new BindingValidationError('Zu viele Projekte für eine sichere Slug-Vergabe.', 409, 'project_slug_exhausted');
  }
  return uniqueProjectSlug(slugifyProjectName(name), rows.map((row) => row.slug));
}

export async function createProject(
  env: Env,
  auth: VerifiedAuthSession,
  tenantId: string,
  input: { slug?: string; name: string; legacyKey?: string | null },
): Promise<SafeProjectDto> {
  const actor = await authorizeProjectActor(env, auth, tenantId, 'write');
  const name = normalizeProjectName(input.name);
  const slug = await availableProjectSlug(env, tenantId, name, input.slug);
  const admin = await createSupabaseAdminClient(env);
  const { data, error } = await admin.rpc('create_core_project', {
    p_tenant_id: tenantId,
    p_slug: slug,
    p_name: name,
    p_legacy_key: input.legacyKey ?? null,
    p_created_by: auth.userId,
  });
  if (error) {
    const conflict = error.code === '23505' || /duplicate|unique/i.test(error.message ?? '');
    throw new BindingValidationError(
      conflict ? 'Projekt-Slug oder Legacy-Schlüssel ist bereits vergeben.' : safeErrorMessage(error, 'Projekt konnte nicht erstellt werden.'),
      conflict ? 409 : 500,
      conflict ? 'project_conflict' : 'project_create_failed',
    );
  }
  return toSafeProjectDto(data as ProjectRow, actor.capabilities, emptyCounts());
}

export async function mapLegacyProject(
  env: Env,
  auth: VerifiedAuthSession,
  tenantId: string,
  legacyKey: string,
  displayName?: string,
): Promise<SafeProjectDto> {
  try {
    const existing = await resolveCoreProject(env, tenantId, legacyKey);
    const actor = await authorizeProjectActor(env, auth, tenantId, 'read');
    return toSafeProjectDto(existing, actor.capabilities);
  } catch (error) {
    if (!(error instanceof BindingValidationError) || error.code !== 'project_not_found') throw error;
  }
  const digest = await sha256Hex(`${tenantId}:${legacyKey}`);
  return createProject(env, auth, tenantId, {
    slug: `project-${digest.slice(0, 16)}`,
    name: normalizeProjectName(displayName?.trim() || `Project ${legacyKey}`),
    legacyKey,
  });
}

export async function updateProject(
  env: Env,
  auth: VerifiedAuthSession,
  projectId: string,
  input: { slug: string; name: string; expectedUpdatedAt: string },
): Promise<SafeProjectDto> {
  const { project, capabilities } = await authorizeCoreProject(env, auth, projectId, 'write');
  const admin = await createSupabaseAdminClient(env);
  const { data, error } = await admin.rpc('update_core_project', {
    p_project_id: project.id,
    p_expected_updated_at: input.expectedUpdatedAt,
    p_slug: normalizeProjectSlug(input.slug),
    p_name: normalizeProjectName(input.name),
    p_actor_user_id: auth.userId,
  });
  if (error) {
    const concurrent = error.code === '55P03' || /concurrent/i.test(error.message ?? '');
    throw new BindingValidationError(
      concurrent ? 'Das Projekt wurde zwischenzeitlich geändert. Bitte neu laden.' : safeErrorMessage(error, 'Projekt konnte nicht aktualisiert werden.'),
      concurrent ? 409 : 500,
      concurrent ? 'project_concurrent_update' : 'project_update_failed',
    );
  }
  return toSafeProjectDto(data as ProjectRow, capabilities);
}

export async function assignContentScope(
  env: Env,
  auth: VerifiedAuthSession,
  projectId: string,
  input: { table: ProjectContentTable; entryId: string; projectId: string | null },
): Promise<void> {
  if (!CONTENT_TABLES.includes(input.table)) {
    throw new BindingValidationError('Ungültige Content-Tabelle.', 422, 'invalid_content_table');
  }
  const { project } = await authorizeCoreProject(env, auth, projectId, 'write');
  if (input.projectId !== null && input.projectId !== project.id) {
    // Reassignment to another project is authorized independently below.
    await authorizeCoreProject(env, auth, input.projectId, 'write');
  }
  const admin = await createSupabaseAdminClient(env);
  const { error } = await admin.rpc('assign_core_content_scope', {
    p_table: input.table,
    p_entry_id: input.entryId,
    p_project_id: input.projectId,
    p_actor_user_id: auth.userId,
  });
  if (error) {
    throw new BindingValidationError(safeErrorMessage(error, 'Content-Bereich konnte nicht geändert werden.'), 409, 'content_scope_failed');
  }
}

export async function getProjectForUpdate(
  env: Env,
  auth: VerifiedAuthSession,
  projectId: string,
): Promise<{ project: ProjectRow; actor: ProjectActor }> {
  const authorized = await authorizeCoreProject(env, auth, projectId, 'write');
  return { project: authorized.project, actor: authorized };
}

export async function requireProjectById(env: Env, projectId: string): Promise<ProjectRow> {
  return getCoreProject(env, projectId);
}
