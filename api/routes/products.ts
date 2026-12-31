import { Hono, type Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Env } from '../lib/supabase';
import { createSupabaseAdminClient, createSupabaseClient } from '../lib/supabase';
import { requireAuthSession, type VerifiedAuthSession } from '../lib/auth';
import { BindingValidationError, safeErrorMessage } from '../lib/bindingValidation';
import { authorizeContentById, authorizeProjectActor, listAccessibleProjectIds } from '../lib/projectAuthz';
import { getPublicWorkerUrl } from '../lib/systemConfig';
import { parseCreateServiceProductInput, parseUpdateServiceProductInput } from '../lib/productAggregates';
import {
  archiveProductAggregate,
  changeProductSchemaAggregate,
  createProductAggregate,
  deleteProductAggregate,
  getProductAggregate,
  getProductAggregateByPage,
  listProductAggregates,
  ProductAggregateError,
  publishProductAggregate,
  updateProductAggregate,
} from '../lib/productAggregateService';

const products = new Hono<{ Bindings: Env }>();

function errorResponse(c: Context<{ Bindings: Env }>, error: unknown) {
  if (error instanceof BindingValidationError) {
    return c.json({ error: error.message, code: error.code }, error.status as ContentfulStatusCode);
  }
  if (error instanceof ProductAggregateError) {
    return c.json({
      error: error.message,
      ...(error.code ? { code: error.code } : {}),
      ...(error.details ? { details: error.details } : {}),
    }, error.status as ContentfulStatusCode);
  }
  return c.json({ error: error instanceof Error ? error.message : 'Product operation failed.' }, 500);
}

async function readJson(c: Context<{ Bindings: Env }>): Promise<unknown | Response> {
  try { return await c.req.json(); } catch { return c.json({ error: 'Invalid JSON body.' }, 400); }
}

async function authorizeProductById(
  c: Context<{ Bindings: Env }>,
  auth: VerifiedAuthSession,
  productId: string,
  tenantId: string,
  capability: 'read' | 'contentManage',
) {
  const admin = await createSupabaseAdminClient(c.env);
  const { data, error } = await admin.from('mentorbooking_products')
    .select('product_page_id')
    .eq('integration_id', productId)
    .eq('tenant_id', tenantId)
    .maybeSingle();
  if (error) throw new BindingValidationError(safeErrorMessage(error, 'Product could not be loaded.'), 500, 'product_access_failed');
  if (!data?.product_page_id) throw new BindingValidationError('Product not found.', 404, 'product_not_found');
  return authorizeContentById(c.env, auth, 'pages', String(data.product_page_id), capability);
}

products.get('/', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  const tenantId = c.req.query('tenant_id');
  if (!tenantId) return c.json({ error: 'tenant_id is required.' }, 400);
  await authorizeProjectActor(c.env, auth, tenantId, 'read');
  const accessibleIds = await listAccessibleProjectIds(c.env, auth, tenantId);
  const client = await createSupabaseClient(c.env, auth.token);
  try {
    const rows = await listProductAggregates(client, tenantId);
    const visible = rows.filter((row) => {
      const page = row.page as { project_id?: string | null } | null;
      return page && (!page.project_id || accessibleIds.includes(page.project_id));
    });
    return c.json({ products: visible, total: visible.length });
  } catch (error) { return errorResponse(c, error); }
});

products.get('/by-page/:pageId', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  const tenantId = c.req.query('tenant_id');
  if (!tenantId) return c.json({ error: 'tenant_id is required.' }, 400);
  await authorizeProjectActor(c.env, auth, tenantId, 'read');
  await authorizeContentById(c.env, auth, 'pages', c.req.param('pageId'), 'read');
  const client = await createSupabaseClient(c.env, auth.token);
  try {
    const product = await getProductAggregateByPage(client, c.req.param('pageId'), tenantId);
    return c.json({ product });
  } catch (error) { return errorResponse(c, error); }
});

products.get('/:workspaceSlug/:productSlug', async (c) => {
  const admin = await createSupabaseAdminClient(c.env);
  const { data: workspace, error: workspaceError } = await admin.from('tenants')
    .select('id')
    .eq('slug', c.req.param('workspaceSlug'))
    .maybeSingle();
  if (workspaceError) return c.json({ error: 'Could not load the requested workspace.' }, 500);
  if (!workspace) return c.json({ error: 'Published product not found.' }, 404);

  const { data: page, error: pageError } = await admin.from('pages')
    .select('id')
    .eq('tenant_id', workspace.id)
    .eq('slug', c.req.param('productSlug'))
    .eq('status', 'published')
    .maybeSingle();
  if (pageError) return c.json({ error: 'Could not load the requested product page.' }, 500);
  if (!page) return c.json({ error: 'Published product not found.' }, 404);

  const { data: product, error: productError } = await admin.from('mentorbooking_products')
    .select('id')
    .eq('tenant_id', workspace.id)
    .eq('product_page_id', page.id)
    .is('retired_at', null)
    .maybeSingle();
  if (productError) return c.json({ error: 'Could not load the product record.' }, 500);
  if (!product) return c.json({ error: 'Published product not found.' }, 404);

  const { data: mirror, error: mirrorError } = await admin.from('objects')
    .select('id, name, slug, description, agent_description, object_type, requires_auth, api_enabled, share_enabled, share_slug, schema, data, updated_at')
    .eq('source_product_id', product.id)
    .eq('tenant_id', workspace.id)
    .eq('status', 'published')
    .eq('api_enabled', true)
    .eq('requires_auth', false)
    .maybeSingle();
  if (mirrorError) return c.json({ error: 'Could not load the published product data.' }, 500);
  if (!mirror) return c.json({ error: 'Published product not found.' }, 404);

  // Friendly page-oriented URL; the payload is exactly the canonical Object DTO.
  return c.json(mirror);
});

products.get('/:id', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  const tenantId = c.req.query('tenant_id');
  if (!tenantId) return c.json({ error: 'tenant_id is required.' }, 400);
  await authorizeProjectActor(c.env, auth, tenantId, 'read');
  await authorizeProductById(c, auth, c.req.param('id'), tenantId, 'read');
  const client = await createSupabaseClient(c.env, auth.token);
  try {
    const product = await getProductAggregate(client, c.req.param('id'), tenantId);
    return c.json({ product });
  } catch (error) { return errorResponse(c, error); }
});

products.post('/', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  const body = await readJson(c);
  if (body instanceof Response) return body;
  const parsed = parseCreateServiceProductInput(body);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  await authorizeProjectActor(c.env, auth, parsed.value.tenant_id, 'write');
  await authorizeContentById(c.env, auth, 'page_schemas', parsed.value.schema_id, 'contentManage');
  const client = await createSupabaseClient(c.env, auth.token);
  try {
    const product = await createProductAggregate(client, parsed.value) as { page_id?: string };
    const { data: schema } = await client
      .from('page_schemas')
      .select('slug, api_slug, tenant_id')
      .eq('id', parsed.value.schema_id)
      .maybeSingle();
    const { data: tenant } = schema?.tenant_id
      ? await client.from('tenants').select('slug').eq('id', schema.tenant_id).maybeSingle()
      : { data: null };
    const editorPath = schema && tenant?.slug
      ? `/pages/schema/${encodeURIComponent(tenant.slug)}/${encodeURIComponent(schema.slug)}/edit/${product.page_id}`
      : `/pages/schema/${encodeURIComponent(schema?.api_slug ?? parsed.value.schema_id)}/edit/${product.page_id}`;
    const baseUrl = await getPublicWorkerUrl(c.env, new URL(c.req.url).origin);
    return c.json({ product, editor_url: product.page_id ? `${baseUrl}${editorPath}` : null }, 201);
  } catch (error) { return errorResponse(c, error); }
});

products.patch('/:id/schema', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  const body = await readJson(c);
  if (body instanceof Response) return body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json({ error: 'Request body must be an object.' }, 400);
  const input = body as Record<string, unknown>;
  if (typeof input.tenant_id !== 'string' || !Number.isSafeInteger(input.expected_version)
    || typeof input.schema_id !== 'string' || !Number.isSafeInteger(input.expected_definition_revision)
    || Number(input.expected_version) < 1 || Number(input.expected_definition_revision) < 1) {
    return c.json({ error: 'tenant_id, expected_version, schema_id and expected_definition_revision are required.' }, 400);
  }
  await authorizeProjectActor(c.env, auth, input.tenant_id, 'write');
  await authorizeProductById(c, auth, c.req.param('id'), input.tenant_id, 'contentManage');
  await authorizeContentById(c.env, auth, 'page_schemas', input.schema_id, 'contentManage');
  const client = await createSupabaseClient(c.env, auth.token);
  try {
    const product = await changeProductSchemaAggregate(
      client,
      c.req.param('id'),
      input.tenant_id,
      Number(input.expected_version),
      input.schema_id,
      Number(input.expected_definition_revision),
    );
    return c.json({ product });
  } catch (error) { return errorResponse(c, error); }
});

products.patch('/:id', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  const body = await readJson(c);
  if (body instanceof Response) return body;
  const parsed = parseUpdateServiceProductInput(body);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  await authorizeProjectActor(c.env, auth, parsed.value.tenant_id, 'write');
  await authorizeProductById(c, auth, c.req.param('id'), parsed.value.tenant_id, 'contentManage');
  const client = await createSupabaseClient(c.env, auth.token);
  try {
    const product = await updateProductAggregate(client, c.req.param('id'), parsed.value);
    return c.json({ product });
  } catch (error) { return errorResponse(c, error); }
});

products.post('/:id/publish', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  const body = await readJson(c);
  if (body instanceof Response) return body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json({ error: 'Request body must be an object.' }, 400);
  const input = body as Record<string, unknown>;
  if (typeof input.tenant_id !== 'string' || !Number.isSafeInteger(input.expected_version)
    || !Number.isSafeInteger(input.expected_definition_revision)
    || !['draft', 'published'].includes(String(input.status))) {
    return c.json({ error: 'tenant_id, expected_version, expected_definition_revision and draft/published status are required.' }, 400);
  }
  await authorizeProjectActor(c.env, auth, input.tenant_id, 'write');
  await authorizeProductById(c, auth, c.req.param('id'), input.tenant_id, 'contentManage');
  const client = await createSupabaseClient(c.env, auth.token);
  try {
    const product = await publishProductAggregate(
      client,
      c.req.param('id'),
      input.tenant_id,
      Number(input.expected_version),
      Number(input.expected_definition_revision),
      input.status as 'draft' | 'published',
    );
    return c.json({ product });
  } catch (error) { return errorResponse(c, error); }
});

products.delete('/:id', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  const body = await readJson(c);
  if (body instanceof Response) return body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json({ error: 'Request body must be an object.' }, 400);
  const input = body as Record<string, unknown>;
  if (typeof input.tenant_id !== 'string' || !Number.isSafeInteger(input.expected_version)) {
    return c.json({ error: 'tenant_id and expected_version are required.' }, 400);
  }
  await authorizeProjectActor(c.env, auth, input.tenant_id, 'write');
  await authorizeProductById(c, auth, c.req.param('id'), input.tenant_id, 'contentManage');
  const client = await createSupabaseClient(c.env, auth.token);
  try {
    const result = await deleteProductAggregate(client, c.req.param('id'), input.tenant_id, Number(input.expected_version));
    return c.json(result);
  } catch (error) { return errorResponse(c, error); }
});

products.post('/:id/archive', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  const body = await readJson(c);
  if (body instanceof Response) return body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json({ error: 'Request body must be an object.' }, 400);
  const input = body as Record<string, unknown>;
  if (typeof input.tenant_id !== 'string' || !Number.isSafeInteger(input.expected_version)) {
    return c.json({ error: 'tenant_id and expected_version are required.' }, 400);
  }
  await authorizeProjectActor(c.env, auth, input.tenant_id, 'write');
  await authorizeProductById(c, auth, c.req.param('id'), input.tenant_id, 'contentManage');
  const client = await createSupabaseClient(c.env, auth.token);
  try {
    const product = await archiveProductAggregate(client, c.req.param('id'), input.tenant_id, Number(input.expected_version));
    return c.json({ product });
  } catch (error) { return errorResponse(c, error); }
});

export default products;
