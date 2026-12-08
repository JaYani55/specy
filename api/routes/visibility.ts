import { Hono } from 'hono';
import { createSupabaseAdminClient, createSupabaseClient, type Env } from '../lib/supabase';
import { requireAuthSession } from '../lib/auth';
import {
  computeEntityVisibility,
  isSystemOwned,
  type VisibilityEntityType,
  type VisibilityRow,
} from '../lib/entityVisibility';

/**
 * GET /api/visibility/:type/:id — "Wer kann das sehen?" explainer.
 *
 * Returns the audience list for a single entity, derived from DB truth.
 * Access rule (mirrors the console RLS): only callers who can already see the
 * row may inspect its visibility — owner, workspace member, super-admin /
 * support, or system-owned rows (all authenticated users).
 *
 * The row itself is read via the admin client so the *flags* (status, share,
 * token gating) are authoritative; the caller-scoped access decision is made
 * explicitly below. Only non-sensitive metadata (name, audiences, flags) is
 * returned — never content.
 */
const visibility = new Hono<{ Bindings: Env }>();

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface EntityLoader {
  table: string;
  select: string;
  /** Column compared to the caller's user id for ownership (null = none). */
  ownerColumn: 'owner_user_id' | 'created_by' | null;
  nameColumn: string;
  /** Column carrying the delivery page id (products/events). */
  pageColumn?: string;
  /** Id format: 'uuid' (default) or 'integer'. */
  idFormat?: 'uuid' | 'integer';
}

const LOADERS: Partial<Record<VisibilityEntityType, EntityLoader>> = {
  page: {
    table: 'pages',
    select: 'id, name, tenant_id, owner_user_id, status, api_token_required',
    ownerColumn: 'owner_user_id',
    nameColumn: 'name',
  },
  page_schema: {
    table: 'page_schemas',
    select: 'id, name, tenant_id, owner_user_id, registration_status, is_default, api_token_required',
    ownerColumn: 'owner_user_id',
    nameColumn: 'name',
  },
  form: {
    table: 'forms',
    select: 'id, name, tenant_id, owner_user_id, status, share_enabled, api_enabled, api_token_required',
    ownerColumn: 'owner_user_id',
    nameColumn: 'name',
  },
  object: {
    table: 'objects',
    select: 'id, name, tenant_id, owner_user_id, status, requires_auth, api_enabled, api_token_required',
    ownerColumn: 'owner_user_id',
    nameColumn: 'name',
  },
  product: {
    // Products are delivered through their product page (mentorbooking_products).
    table: 'mentorbooking_products',
    select: 'id, name, tenant_id, product_page_id, retired_at',
    ownerColumn: null,
    nameColumn: 'name',
    pageColumn: 'product_page_id',
    idFormat: 'integer',
  },
  event: {
    table: 'mentorbooking_events',
    select: 'id, company, tenant_id, page_id',
    ownerColumn: null,
    nameColumn: 'company',
  },
  llm_spec: {
    table: 'llm_specs',
    select: 'id, name, tenant_id, created_by, status, is_public',
    ownerColumn: 'created_by',
    nameColumn: 'name',
  },
};

const SUPPORTED_TYPES = new Set(Object.keys(LOADERS));

visibility.get('/:type/:id', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;

  const type = c.req.param('type') as VisibilityEntityType;
  const id = c.req.param('id');

  const loader = LOADERS[type];
  if (!loader || !SUPPORTED_TYPES.has(type)) {
    return c.json({ error: 'Unknown entity type.' }, 404);
  }
  const idValid = loader.idFormat === 'integer' ? /^\d+$/.test(id) : UUID_PATTERN.test(id);
  if (!idValid) {
    return c.json({ error: 'Unknown entity type or id.' }, 404);
  }

  const admin = await createSupabaseAdminClient(c.env);
  const userClient = await createSupabaseClient(c.env, auth.token);

  const { data: row, error } = await admin
    .from(loader.table)
    .select(loader.select)
    .eq('id', id)
    .maybeSingle();

  if (error) {
    console.error(`[visibility] load failed for ${type}/${id}: ${error.message}`);
    return c.json({ error: 'Failed to resolve visibility.' }, 500);
  }
  if (!row) {
    return c.json({ error: 'Not found.' }, 404);
  }

  const entityRow = row as unknown as VisibilityRow;
  const ownerValue = loader.ownerColumn ? entityRow[loader.ownerColumn] : null;
  const tenantValue = entityRow.tenant_id == null ? null : String(entityRow.tenant_id);
  const systemOwned = isSystemOwned(type, entityRow);

  // Ownership match.
  let allowed = loader.ownerColumn !== null && ownerValue === auth.userId;

  // Staff-tier global reach.
  if (!allowed && (auth.roles.includes('super-admin') || auth.roles.includes('support'))) {
    allowed = true;
  }

  // Workspace membership (caller-scoped RPC — DB truth).
  if (!allowed && tenantValue) {
    const { data: isMember, error: memberError } = await userClient
      .rpc('is_tenant_member', { target_tenant_id: tenantValue });
    if (memberError) {
      console.error(`[visibility] membership check failed for ${tenantValue}: ${memberError.message}`);
      return c.json({ error: 'Failed to resolve visibility.' }, 500);
    }
    allowed = isMember === true;
  }

  // System-owned rows are console-visible to all authenticated users.
  if (!allowed && systemOwned) {
    allowed = true;
  }

  if (!allowed) {
    return c.json({ error: 'Not found.' }, 404);
  }

  // Workspace display name.
  let tenantName: string | null = null;
  if (tenantValue) {
    const { data: tenant } = await admin
      .from('tenants')
      .select('name')
      .eq('id', tenantValue)
      .maybeSingle();
    tenantName = (tenant as { name?: string } | null)?.name ?? null;
  }

  // Products/events reach the public web through their delivery page.
  let linkedPageStatus: string | null = null;
  const pageId = loader.pageColumn ? entityRow[loader.pageColumn] : null;
  if ((type === 'product' || type === 'event') && pageId) {
    const { data: page } = await admin
      .from('pages')
      .select('status')
      .eq('id', String(entityRow.page_id))
      .maybeSingle();
    linkedPageStatus = (page as { status?: string } | null)?.status ?? null;
  }

  const audiences = computeEntityVisibility(type, entityRow, {
    tenantName,
    callerIsOwner: loader.ownerColumn !== null && ownerValue === auth.userId,
    callerIsTenantMember: false, // the audience list describes the workspace, not the caller
    linkedPageStatus,
  });

  return c.json({
    entity: {
      type,
      id,
      name: entityRow[loader.nameColumn] ?? null,
      systemOwned,
    },
    audiences,
  });
});

export default visibility;
