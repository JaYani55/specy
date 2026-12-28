import { createSupabaseAdminClient, type Env } from './supabase.ts';
import type { VerifiedAuthSession } from './auth.ts';
import { authorizeCoreProject } from './projectAuthz.ts';
import { isUuid } from './projectIdentity.ts';
import { assertSafeText, BindingValidationError, safeErrorMessage } from './bindingValidation.ts';
import type {
  ProjectContentAssignmentResult,
  ProjectContentInventoryItemDto,
  ProjectInventoryType,
} from './projectTypes.ts';

const TYPES = new Set<ProjectInventoryType>(['forms', 'products', 'pages', 'page_schemas', 'objects']);
const MAX_INVENTORY_ROWS = 1000;

function searchTerm(value?: string): string {
  return (value ?? '').trim().replace(/[\\%_,()]/g, '');
}

function dto(
  row: Record<string, unknown>,
  type: ProjectInventoryType,
  overrides: Partial<ProjectContentInventoryItemDto> = {},
): ProjectContentInventoryItemDto {
  const generated = type === 'objects' && row.source_product_id !== null && row.source_product_id !== undefined;
  const registration = type === 'forms' && row.type === 'registration';
  return {
    id: String(row.id),
    type,
    name: String(row.name ?? 'Ohne Namen'),
    slug: row.slug ? String(row.slug) : null,
    status: String(row.status ?? 'active'),
    projectId: row.project_id ? String(row.project_id) : null,
    updatedAt: String(row.updated_at),
    assignable: !generated && !registration,
    blockedReason: generated
      ? 'Systemprojektionen werden über ihre Quelle zugewiesen.'
      : registration ? 'Registrierungsformulare bleiben workspace-weit.' : null,
    dependencyCount: 0,
    ...overrides,
  };
}

async function listStandard(
  env: Env,
  tenantId: string,
  projectId: string,
  type: Exclude<ProjectInventoryType, 'products'>,
  assignment: 'available' | 'assigned',
  search: string,
  limit: number,
  offset: number,
): Promise<{ rows: ProjectContentInventoryItemDto[]; total: number }> {
  const admin = await createSupabaseAdminClient(env);
  let query = admin.from(type).select('*', { count: 'exact' }).eq('tenant_id', tenantId);
  query = assignment === 'available' ? query.is('project_id', null) : query.eq('project_id', projectId);
  if (search) query = query.or(`name.ilike.%${search}%,slug.ilike.%${search}%`);
  const { data, error, count } = await query.order('name').range(offset, offset + limit - 1);
  if (error) throw new BindingValidationError(safeErrorMessage(error, 'Inhalte konnten nicht geladen werden.'), 500, 'content_inventory_failed');
  const rows = (data ?? []) as Array<Record<string, unknown>>;
  const dependencyCounts = new Map<string, number>();
  if (type === 'page_schemas' && rows.length > 0) {
    const { data: pages, error: pagesError } = await admin.from('pages')
      .select('schema_id')
      .in('schema_id', rows.map((row) => String(row.id)))
      .limit(MAX_INVENTORY_ROWS);
    if (pagesError) throw new BindingValidationError('Seitenabhängigkeiten konnten nicht geladen werden.', 500, 'content_inventory_failed');
    if ((pages ?? []).length >= MAX_INVENTORY_ROWS) {
      throw new BindingValidationError('Zu viele Seitenabhängigkeiten für eine sichere Abfrage.', 409, 'content_inventory_truncated');
    }
    for (const page of pages ?? []) {
      const key = String(page.schema_id);
      dependencyCounts.set(key, (dependencyCounts.get(key) ?? 0) + 1);
    }
  }
  return {
    rows: rows.map((row) => dto(row, type, {
      dependencyCount: dependencyCounts.get(String(row.id)) ?? 0,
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
    .select('integration_id, id, name, product_page_id, retired_at, updated_at')
    .eq('tenant_id', tenantId)
    .is('retired_at', null)
    .limit(MAX_INVENTORY_ROWS);
  if (search) query = query.ilike('name', `%${search}%`);
  const { data: products, error } = await query.order('name');
  if (error) throw new BindingValidationError(safeErrorMessage(error, 'Produkte konnten nicht geladen werden.'), 500, 'content_inventory_failed');
  const productRows = (products ?? []) as Array<Record<string, unknown>>;
  if (productRows.length >= MAX_INVENTORY_ROWS) {
    throw new BindingValidationError('Zu viele Produkte für eine sichere Abfrage.', 409, 'content_inventory_truncated');
  }
  const pageIds = productRows.map((row) => String(row.product_page_id)).filter(Boolean);
  const { data: pages, error: pagesError } = pageIds.length
    ? await admin.from('pages').select('id, slug, status, project_id, tenant_id, updated_at').in('id', pageIds).limit(MAX_INVENTORY_ROWS)
    : { data: [], error: null };
  if (pagesError) throw new BindingValidationError('Produktseiten konnten nicht geladen werden.', 500, 'content_inventory_failed');
  if ((pages ?? []).length >= MAX_INVENTORY_ROWS) {
    throw new BindingValidationError('Zu viele Produktseiten für eine sichere Abfrage.', 409, 'content_inventory_truncated');
  }
  const pageById = new Map((pages ?? []).map((page) => [String(page.id), page]));
  const productIds = productRows.map((row) => Number(row.id));
  const { data: events, error: eventsError } = productIds.length
    ? await admin.from('mentorbooking_events').select('product_id').in('product_id', productIds).limit(MAX_INVENTORY_ROWS)
    : { data: [], error: null };
  if (eventsError) throw new BindingValidationError('Produktabhängigkeiten konnten nicht geladen werden.', 500, 'content_inventory_failed');
  if ((events ?? []).length >= MAX_INVENTORY_ROWS) {
    throw new BindingValidationError('Zu viele Produktabhängigkeiten für eine sichere Abfrage.', 409, 'content_inventory_truncated');
  }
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
  return input.type === 'products'
    ? listProducts(env, project.tenant_id, project.id, assignment, search, limit, offset)
    : listStandard(env, project.tenant_id, project.id, input.type, assignment, search, limit, offset);
}

export async function assignProjectContentBatch(
  env: Env,
  auth: VerifiedAuthSession,
  projectId: string,
  input: {
    items: Array<{ type: ProjectInventoryType; id: string; expectedUpdatedAt: string }>;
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
    if (!TYPES.has(item.type) || !isUuid(item.id)) {
      throw new BindingValidationError('Ungültiger Inhaltseintrag.', 422, 'invalid_content_item');
    }
    return {
      type: item.type,
      id: item.id,
      expectedUpdatedAt: assertSafeText(item.expectedUpdatedAt, 'expectedUpdatedAt', 40),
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
  if (error) throw new BindingValidationError(safeErrorMessage(error, 'Inhalte konnten nicht zugewiesen werden.'), 409, 'content_assignment_failed');
  const result = (data ?? {}) as Record<string, unknown>;
  return {
    updatedItems: Number(result.updatedItems ?? 0),
    productAggregates: Number(result.productAggregates ?? 0),
    eventPages: Number(result.eventPages ?? 0),
    schemas: Number(result.schemas ?? 0),
  };
}
