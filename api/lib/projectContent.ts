import { createSupabaseAdminClient, type Env } from './supabase.ts';
import type { VerifiedAuthSession } from './auth.ts';
import { authorizeCoreProject } from './projectAuthz.ts';
import { isUuid } from './projectIdentity.ts';
import { assertSafeText, BindingValidationError, safeErrorMessage } from './bindingValidation.ts';
import { projectContentAssignmentError } from './projectContentError.ts';
import type {
  ProjectContentAssignmentResult,
  ProjectContentInventoryItemDto,
  ProjectContentTopologyItemDto,
  ProjectInventoryType,
} from './projectTypes.ts';

type StandardInventoryType = 'forms' | 'pages' | 'page_schemas' | 'objects';
type TopologyStandardType = StandardInventoryType | 'registration_links';
type AdminClient = Awaited<ReturnType<typeof createSupabaseAdminClient>>;

const TYPES = new Set<ProjectInventoryType>([
  'forms', 'products', 'pages', 'page_schemas', 'objects', 'registration_links',
]);
const MAX_INVENTORY_ROWS = 1000;
const STANDARD_CONFIG = {
  forms: {
    table: 'forms',
    select: 'id, tenant_id, project_id, name, slug, status, type, updated_at',
  },
  pages: {
    table: 'pages',
    select: 'id, tenant_id, project_id, name, slug, status, content_version, updated_at',
  },
  page_schemas: {
    table: 'page_schemas',
    select: 'id, tenant_id, project_id, name, slug, registration_status, definition_revision, updated_at',
  },
  objects: {
    table: 'objects',
    select: 'id, tenant_id, project_id, name, slug, status, source_product_id, version, updated_at',
  },
} as const;
const REGISTRATION_LINK_SELECT =
  'id, tenant_id, project_id, registration_form_id, label, status, updated_at';

function searchTerm(value?: string): string {
  return (value ?? '').trim().replace(/[\\%_,()]/g, '');
}

function dto(
  row: Record<string, unknown>,
  type: ProjectInventoryType,
  overrides: Partial<ProjectContentInventoryItemDto> = {},
): ProjectContentInventoryItemDto {
  const generated = type === 'objects' && row.source_product_id !== null && row.source_product_id !== undefined;
  const numericVersion = Number(row.content_version ?? row.version ?? row.definition_revision);
  return {
    id: String(row.id),
    type,
    name: String(row.name ?? 'Ohne Namen'),
    slug: row.slug ? String(row.slug) : null,
    status: String(row.status ?? row.registration_status ?? 'active'),
    projectId: row.project_id ? String(row.project_id) : null,
    updatedAt: String(row.updated_at),
    ...(Number.isSafeInteger(numericVersion) && numericVersion > 0 ? { version: numericVersion } : {}),
    assignable: !generated,
    blockedReason: generated ? 'Systemprojektionen werden über ihre Quelle zugewiesen.' : null,
    dependencyCount: 0,
    ...overrides,
  };
}

function topologyDto(
  row: Record<string, unknown>,
  tenantId: string,
  type: ProjectInventoryType,
): ProjectContentTopologyItemDto | null {
  if (row.tenant_id !== tenantId || typeof row.project_id !== 'string' || !row.project_id) return null;
  return {
    id: String(row.id),
    tenantId,
    projectId: row.project_id,
    type,
    name: String(row.name ?? row.label ?? 'Ohne Namen'),
    slug: row.slug ? String(row.slug) : null,
    status: String(row.status ?? row.registration_status ?? 'active'),
  };
}

function assertRowBudget(rows: unknown[], message: string): void {
  if (rows.length >= MAX_INVENTORY_ROWS) {
    throw new BindingValidationError(message, 409, 'content_inventory_truncated');
  }
}

async function listStandard(
  env: Env,
  tenantId: string,
  projectId: string,
  type: StandardInventoryType,
  assignment: 'available' | 'assigned',
  search: string,
  limit: number,
  offset: number,
): Promise<{ rows: ProjectContentInventoryItemDto[]; total: number }> {
  const admin = await createSupabaseAdminClient(env);
  const config = STANDARD_CONFIG[type];
  let query = admin.from(config.table).select(config.select, { count: 'exact' }).eq('tenant_id', tenantId);
  query = assignment === 'available' ? query.is('project_id', null) : query.eq('project_id', projectId);
  if (search) query = query.or(`name.ilike.%${search}%,slug.ilike.%${search}%`);
  const { data, error, count } = await query.order('name').range(offset, offset + limit - 1);
  if (error) throw new BindingValidationError(safeErrorMessage(error, 'Inhalte konnten nicht geladen werden.'), 500, 'content_inventory_failed');
  const rows = (data ?? []) as unknown as Array<Record<string, unknown>>;
  const dependencyCounts = new Map<string, number>();
  const registrationKeys = new Map<string, string>();

  if (type === 'page_schemas' && rows.length > 0) {
    const { data: pages, error: pagesError } = await admin.from('pages')
      .select('schema_id')
      .eq('tenant_id', tenantId)
      .in('schema_id', rows.map((row) => String(row.id)))
      .limit(MAX_INVENTORY_ROWS);
    if (pagesError) throw new BindingValidationError('Seitenabhängigkeiten konnten nicht geladen werden.', 500, 'content_inventory_failed');
    assertRowBudget(pages ?? [], 'Zu viele Seitenabhängigkeiten für eine sichere Abfrage.');
    for (const page of pages ?? []) {
      const key = String(page.schema_id);
      dependencyCounts.set(key, (dependencyCounts.get(key) ?? 0) + 1);
    }
  }

  if (type === 'forms' && rows.some((row) => row.type === 'registration')) {
    const formIds = rows.filter((row) => row.type === 'registration').map((row) => String(row.id));
    const { data: links, error: linksError } = await admin.from('tenant_registration_links')
      .select('id, registration_form_id')
      .eq('tenant_id', tenantId)
      .in('registration_form_id', formIds)
      .limit(MAX_INVENTORY_ROWS);
    if (linksError) throw new BindingValidationError('Registrierungsabhängigkeiten konnten nicht geladen werden.', 500, 'content_inventory_failed');
    assertRowBudget(links ?? [], 'Zu viele Registrierungsabhängigkeiten für eine sichere Abfrage.');
    for (const link of links ?? []) {
      const formId = String(link.registration_form_id);
      dependencyCounts.set(formId, (dependencyCounts.get(formId) ?? 0) + 1);
      registrationKeys.set(formId, `registration:${String(link.id)}`);
    }
  }

  return {
    rows: rows.map((row) => {
      const id = String(row.id);
      const registration = type === 'forms' && row.type === 'registration';
      return dto(row, type, {
        dependencyCount: dependencyCounts.get(id) ?? 0,
        ...(registration ? { aggregateId: registrationKeys.get(id) ?? `registration:form:${id}` } : {}),
      });
    }),
    total: count ?? 0,
  };
}

async function listRegistrationLinks(
  env: Env,
  tenantId: string,
  projectId: string,
  assignment: 'available' | 'assigned',
  search: string,
  limit: number,
  offset: number,
): Promise<{ rows: ProjectContentInventoryItemDto[]; total: number }> {
  const admin = await createSupabaseAdminClient(env);
  let query = admin.from('tenant_registration_links')
    .select(REGISTRATION_LINK_SELECT, { count: 'exact' })
    .eq('tenant_id', tenantId);
  query = assignment === 'available' ? query.is('project_id', null) : query.eq('project_id', projectId);
  if (search) query = query.ilike('label', `%${search}%`);
  const { data, error, count } = await query.order('label').range(offset, offset + limit - 1);
  if (error) throw new BindingValidationError(safeErrorMessage(error, 'Registrierungslinks konnten nicht geladen werden.'), 500, 'content_inventory_failed');
  const rows = (data ?? []) as Array<Record<string, unknown>>;
  return {
    rows: rows.map((row) => dto({ ...row, name: row.label, slug: null }, 'registration_links', {
      aggregateId: `registration:${String(row.id)}`,
      dependencyCount: row.registration_form_id ? 1 : 0,
    })),
    total: count ?? 0,
  };
}

async function listProducts(
  env: Env,
  tenantId: string,
  projectId: string,
  assignment: 'available' | 'assigned',
  search: string,
  limit: number,
  offset: number,
): Promise<{ rows: ProjectContentInventoryItemDto[]; total: number }> {
  const admin = await createSupabaseAdminClient(env);
  let query = admin.from('mentorbooking_products')
    .select('integration_id, id, name, product_page_id, retired_at, updated_at, tenant_id')
    .eq('tenant_id', tenantId)
    .is('retired_at', null);
  if (search) query = query.ilike('name', `%${search}%`);
  const { data: products, error } = await query.order('name').limit(MAX_INVENTORY_ROWS);
  if (error) throw new BindingValidationError(safeErrorMessage(error, 'Produkte konnten nicht geladen werden.'), 500, 'content_inventory_failed');
  const productRows = (products ?? []) as Array<Record<string, unknown>>;
  assertRowBudget(productRows, 'Zu viele Produkte für eine sichere Abfrage.');
  const pageIds = productRows.map((row) => String(row.product_page_id)).filter(Boolean);
  const { data: pages, error: pagesError } = pageIds.length
    ? await admin.from('pages').select('id, slug, status, project_id, tenant_id, updated_at').eq('tenant_id', tenantId).in('id', pageIds).limit(MAX_INVENTORY_ROWS)
    : { data: [], error: null };
  if (pagesError) throw new BindingValidationError('Produktseiten konnten nicht geladen werden.', 500, 'content_inventory_failed');
  assertRowBudget(pages ?? [], 'Zu viele Produktseiten für eine sichere Abfrage.');
  const pageById = new Map((pages ?? []).map((page) => [String(page.id), page]));
  const productIds = productRows.map((row) => Number(row.id));
  const { data: events, error: eventsError } = productIds.length
    ? await admin.from('mentorbooking_events').select('product_id').in('product_id', productIds).limit(MAX_INVENTORY_ROWS)
    : { data: [], error: null };
  if (eventsError) throw new BindingValidationError('Produktabhängigkeiten konnten nicht geladen werden.', 500, 'content_inventory_failed');
  assertRowBudget(events ?? [], 'Zu viele Produktabhängigkeiten für eine sichere Abfrage.');
  const eventCounts = new Map<number, number>();
  for (const event of events ?? []) {
    const id = Number(event.product_id);
    eventCounts.set(id, (eventCounts.get(id) ?? 0) + 1);
  }

  const rows = productRows.flatMap((product) => {
    const page = pageById.get(String(product.product_page_id));
    if (!page || page.tenant_id !== tenantId) return [];
    if (assignment === 'available' && page.project_id !== null) return [];
    if (assignment === 'assigned' && page.project_id !== projectId) return [];
    const complete = Boolean(product.integration_id && product.product_page_id);
    return [dto({
      ...product,
      id: product.product_page_id,
      slug: page.slug,
      status: page.status,
      project_id: page.project_id,
      updated_at: product.updated_at,
    }, 'products', {
      assignable: complete,
      blockedReason: complete ? null : 'Dem Produkt fehlt eine vollständige Aggregate-ID oder kanonische Seite.',
      dependencyCount: eventCounts.get(Number(product.id)) ?? 0,
      aggregateId: product.integration_id ? String(product.integration_id) : null,
    })];
  }).sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
  return { rows: rows.slice(offset, offset + limit), total: rows.length };
}

export async function listProjectContentInventory(
  env: Env,
  auth: VerifiedAuthSession,
  projectId: string,
  input: {
    type: ProjectInventoryType;
    assignment?: 'available' | 'assigned';
    search?: string;
    limit?: number;
    offset?: number;
  },
): Promise<{ rows: ProjectContentInventoryItemDto[]; total: number }> {
  if (!TYPES.has(input.type)) throw new BindingValidationError('Ungültiger Inhaltstyp.', 422, 'invalid_content_type');
  const { project } = await authorizeCoreProject(env, auth, projectId, 'read');
  const assignment = input.assignment ?? 'available';
  if (assignment !== 'available' && assignment !== 'assigned') {
    throw new BindingValidationError('Ungültige Zuweisung.', 422, 'invalid_content_assignment');
  }
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 50);
  const offset = Math.max(input.offset ?? 0, 0);
  const search = searchTerm(input.search);
  if (input.type === 'products') {
    return listProducts(env, project.tenant_id, project.id, assignment, search, limit, offset);
  }
  if (input.type === 'registration_links') {
    return listRegistrationLinks(env, project.tenant_id, project.id, assignment, search, limit, offset);
  }
  return listStandard(env, project.tenant_id, project.id, input.type, assignment, search, limit, offset);
}

export async function assignProjectContentBatch(
  env: Env,
  auth: VerifiedAuthSession,
  projectId: string,
  input: {
    items: Array<{ type: ProjectInventoryType; id: string; expectedUpdatedAt: string; includeDependencies?: boolean }>;
    targetProjectId?: string | null;
    reason: string;
  },
): Promise<ProjectContentAssignmentResult> {
  const { project } = await authorizeCoreProject(env, auth, projectId, 'write');
  const targetProjectId = input.targetProjectId === undefined ? project.id : input.targetProjectId;
  if (targetProjectId && targetProjectId !== project.id) {
    await authorizeCoreProject(env, auth, targetProjectId, 'write');
  }
  if (!Array.isArray(input.items) || input.items.length < 1 || input.items.length > 25) {
    throw new BindingValidationError('Zwischen 1 und 25 Inhalte sind erforderlich.', 422, 'invalid_content_batch');
  }
  const items = input.items.map((item) => {
    if (!TYPES.has(item.type) || !isUuid(item.id)
      || (item.includeDependencies !== undefined && typeof item.includeDependencies !== 'boolean')
      || (item.includeDependencies === true && item.type !== 'page_schemas')) {
      throw new BindingValidationError('Ungültiger Inhaltseintrag.', 422, 'invalid_content_item');
    }
    return {
      type: item.type,
      id: item.id,
      expectedUpdatedAt: assertSafeText(item.expectedUpdatedAt, 'expectedUpdatedAt', 40),
      ...(item.includeDependencies === true ? { includeDependencies: true } : {}),
    };
  });
  const admin = await createSupabaseAdminClient(env);
  const { data, error } = await admin.rpc('assign_project_content_batch', {
    p_project_id: project.id,
    p_target_project_id: targetProjectId,
    p_actor_user_id: auth.userId,
    p_items: items,
    p_reason: assertSafeText(input.reason, 'reason'),
  });
  if (error) {
    const sqlstate = typeof error === 'object' && error && 'code' in error ? String(error.code) : 'unknown';
    const mapped = projectContentAssignmentError(error);
    console.error('[project-content] assignment failed', { sqlstate, code: mapped.code });
    throw mapped;
  }
  const result = (data ?? {}) as Record<string, unknown>;
  return {
    updatedItems: Number(result.updatedItems ?? 0),
    productAggregates: Number(result.productAggregates ?? 0),
    eventPages: Number(result.eventPages ?? 0),
    schemas: Number(result.schemas ?? 0),
    registrationAggregates: Number(result.registrationAggregates ?? 0),
    dependentPages: Number(result.dependentPages ?? 0),
  };
}

async function listTopologyStandard(
  admin: AdminClient,
  tenantId: string,
  type: TopologyStandardType,
): Promise<ProjectContentTopologyItemDto[]> {
  const config = type === 'registration_links'
    ? { table: 'tenant_registration_links', select: REGISTRATION_LINK_SELECT, order: 'label' }
    : { ...STANDARD_CONFIG[type], order: 'name' };
  const { data, error } = await admin.from(config.table)
    .select(config.select)
    .eq('tenant_id', tenantId)
    .not('project_id', 'is', null)
    .order(config.order)
    .limit(MAX_INVENTORY_ROWS);
  if (error) throw new BindingValidationError('Zugewiesene Inhalte konnten nicht geladen werden.', 500, 'content_topology_failed');
  const rows = (data ?? []) as unknown as Array<Record<string, unknown>>;
  assertRowBudget(rows, 'Zu viele zugewiesene Inhalte für eine sichere Topologie.');
  return rows.flatMap((row) => {
    const projected = topologyDto(type === 'registration_links' ? { ...row, name: row.label } : row, tenantId, type);
    return projected ? [projected] : [];
  });
}

async function listTopologyProducts(
  admin: AdminClient,
  tenantId: string,
  pages: ProjectContentTopologyItemDto[],
): Promise<ProjectContentTopologyItemDto[]> {
  const pageById = new Map(pages.map((page) => [page.id, page]));
  if (pageById.size === 0) return [];
  const { data, error } = await admin.from('mentorbooking_products')
    .select('id, integration_id, name, product_page_id, tenant_id')
    .eq('tenant_id', tenantId)
    .is('retired_at', null)
    .in('product_page_id', [...pageById.keys()])
    .limit(MAX_INVENTORY_ROWS);
  if (error) throw new BindingValidationError('Produkte konnten nicht geladen werden.', 500, 'content_topology_failed');
  const rows = (data ?? []) as Array<Record<string, unknown>>;
  assertRowBudget(rows, 'Zu viele Produkte für eine sichere Topologie.');
  return rows.flatMap((row) => {
    const page = pageById.get(String(row.product_page_id));
    if (!page || row.tenant_id !== tenantId || !row.integration_id) return [];
    return [{
      id: String(row.product_page_id),
      tenantId,
      projectId: page.projectId,
      type: 'products' as const,
      name: String(row.name ?? page.name),
      slug: page.slug,
      status: page.status,
    }];
  });
}

/**
 * Service-role read used only after the caller authorized this workspace.
 * Explicit columns keep schemas, configs and registration tokens out of DTOs.
 */
export async function listAssignedProjectContentForTopology(
  env: Env,
  tenantId: string,
): Promise<ProjectContentTopologyItemDto[]> {
  const admin = await createSupabaseAdminClient(env);
  const [pages, forms, schemas, objects, links] = await Promise.all([
    listTopologyStandard(admin, tenantId, 'pages'),
    listTopologyStandard(admin, tenantId, 'forms'),
    listTopologyStandard(admin, tenantId, 'page_schemas'),
    listTopologyStandard(admin, tenantId, 'objects'),
    listTopologyStandard(admin, tenantId, 'registration_links'),
  ]);
  const products = await listTopologyProducts(admin, tenantId, pages);
  return [...pages, ...forms, ...schemas, ...objects, ...links, ...products].sort((left, right) =>
    left.projectId.localeCompare(right.projectId)
    || left.type.localeCompare(right.type)
    || left.name.localeCompare(right.name)
    || left.id.localeCompare(right.id));
}
