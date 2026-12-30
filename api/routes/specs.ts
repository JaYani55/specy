import { Hono } from 'hono';
import { requireAppRole, requireAnyJwtRole } from '../lib/auth';
import { createSupabaseClient, type Env } from '../lib/supabase';
import {
  bootstrapSchemaMainSpec,
  getDiscoverableSpecBySlug,
  getSchemaSpecBundle,
  listDiscoverableSpecs,
  listRegistryMcpSpecs,
  type LlmSpecStatus,
} from '../lib/specRegistry';
import { getPublicWorkerUrl } from '../lib/systemConfig';
import { authorizeContentById, authorizeProjectActor, authorizeSchemaSlug, authorizeSpecMutation } from '../lib/projectAuthz';
import { BindingValidationError } from '../lib/bindingValidation';

const specs = new Hono<{ Bindings: Env }>();

function normalizeStatus(value: unknown): LlmSpecStatus {
  return value === 'published' || value === 'archived' ? value : 'draft';
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.filter((entry): entry is string => typeof entry === 'string');
}

specs.get('/', async (c) => {
  const baseUrl = await getPublicWorkerUrl(c.env, new URL(c.req.url).origin);
  const authHeader = c.req.header('Authorization');

  if (!authHeader) {
    const entries = await listDiscoverableSpecs(c.env);
    return c.json({
      service: 'specy-api',
      description: 'Published public specs attached to registered schemas. Use these entries as the unified discovery surface for agent-readable tools.',
      mcp_endpoint: `${baseUrl}/mcp`,
      specs: entries.map((entry) => ({
        slug: entry.slug,
        name: entry.name,
        description: entry.description,
        discovery_scope: entry.discovery_scope,
        schema: entry.schema,
        is_main: entry.is_main,
        tags: entry.tags,
        detail_url: `${baseUrl}/api/specs/${entry.slug}`,
      })),
    });
  }

  const auth = await requireAppRole(c, 'user');
  if (auth instanceof Response) return auth;

  const supabase = await createSupabaseClient(c.env, auth.token);
  const { data, error } = await supabase
    .from('llm_specs')
    .select('*')
    .order('updated_at', { ascending: false });

  if (error) {
    return c.json({ error: error.message }, 500);
  }

  const globalQuery = supabase
    .from('global_llm_specs')
    .select('*')
    .order('updated_at', { ascending: false });
  const { data: globalRows, error: globalError } = await globalQuery;
  if (globalError) {
    return c.json({ error: globalError.message }, 500);
  }

  const globalSpecs = (globalRows ?? []).map((row) => ({
    ...row,
    global: true,
    is_standard: true,
    tenant_id: null,
  }));
  const globalBySlug = new Map(globalSpecs.map((spec) => [spec.slug, spec]));
  const tenantSpecs = (data ?? []).filter((spec) => !globalBySlug.has(String(spec.slug)));
  return c.json({ specs: [...tenantSpecs, ...globalSpecs] });
});

specs.post('/global', async (c) => {
  const auth = await requireAnyJwtRole(c, ['super-admin']);
  if (auth instanceof Response) return auth;

  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body?.name || !body.slug || !body.definition) {
    return c.json({ error: 'Missing required fields: name, slug, definition' }, 400);
  }

  const supabase = await createSupabaseClient(c.env, auth.token);
  const { data, error } = await supabase
    .from('global_llm_specs')
    .insert({
      slug: body.slug,
      name: body.name,
      description: body.description ?? null,
      definition: body.definition,
      llm_instructions: body.llm_instructions ?? null,
      status: normalizeStatus(body.status),
      is_public: true,
      is_main_template: Boolean(body.is_main_template),
      tags: normalizeStringArray(body.tags),
      metadata: { ...(body.metadata as Record<string, unknown> ?? {}), standard_prompt: true },
    })
    .select('*')
    .single();

  if (error || !data) {
    return c.json({ error: error?.message || 'Failed to create global spec' }, 400);
  }

  return c.json({ spec: { ...data, global: true, is_standard: true } }, 201);
});

specs.delete('/global/:id', async (c) => {
  const auth = await requireAnyJwtRole(c, ['super-admin']);
  if (auth instanceof Response) return auth;

  const supabase = await createSupabaseClient(c.env, auth.token);
  const { error } = await supabase
    .from('global_llm_specs')
    .delete()
    .eq('id', c.req.param('id'));

  if (error) {
    return c.json({ error: error.message }, 400);
  }

  return c.json({ success: true });
});

specs.get('/schema/:schemaSlug', async (c) => {
  const schemaSlug = c.req.param('schemaSlug');
  const auth = await requireAppRole(c, 'user');
  if (auth instanceof Response) return auth;
  await authorizeSchemaSlug(c.env, auth, schemaSlug, 'read');

  const supabase = await createSupabaseClient(c.env, auth.token);
  const { data: schema, error } = await supabase
    .from('page_schemas')
    .select('id, slug, api_slug, name, registration_status, frontend_url')
    .eq('api_slug', schemaSlug)
    .single();

  if (error || !schema) {
    return c.json({ error: `Schema "${schemaSlug}" not found` }, 404);
  }

  const bundle = await getSchemaSpecBundle(c.env, { id: schema.id }, { token: auth.token, publicOnly: false });
  return c.json({ schema, ...bundle });
});

specs.get('/:slug', async (c) => {
  const slug = c.req.param('slug');
  const authHeader = c.req.header('Authorization');

  if (!authHeader) {
    const spec = await getDiscoverableSpecBySlug(c.env, slug);
    if (!spec) {
      return c.json({ error: `Spec "${slug}" not found` }, 404);
    }

    return c.json({ spec });
  }

  const auth = await requireAppRole(c, 'user');
  if (auth instanceof Response) return auth;

  const supabase = await createSupabaseClient(c.env, auth.token);
  const { data: globalBySlug } = await supabase
    .from('global_llm_specs')
    .select('*')
    .eq('slug', slug)
    .single();

  if (globalBySlug) {
    return c.json({ spec: { ...globalBySlug, global: true, is_standard: true } });
  }

  const { data, error } = await supabase
    .from('llm_specs')
    .select('*')
    .eq('slug', slug)
    .single();

  if (data) {
    return c.json({ spec: data });
  }

  if (error) {
    return c.json({ error: `Spec "${slug}" not found` }, 404);
  }

  return c.json({ error: `Spec "${slug}" not found` }, 404);
});

specs.post('/', async (c) => {
  const auth = await requireAppRole(c, 'user');
  if (auth instanceof Response) return auth;

  let body: {
    slug?: string;
    name?: string;
    description?: string | null;
    definition?: Record<string, unknown>;
    llm_instructions?: string | null;
    status?: LlmSpecStatus;
    is_public?: boolean;
    is_main_template?: boolean;
    tags?: string[];
    metadata?: Record<string, unknown>;
    tenant_id?: string | null;
  };

  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  if (!body.name || !body.slug || !body.definition) {
    return c.json({ error: 'Missing required fields: name, slug, definition' }, 400);
  }

  const supabase = await createSupabaseClient(c.env, auth.token);
  const { data: globalSpec } = await supabase
    .from('global_llm_specs')
    .select('id')
    .eq('id', c.req.param('id'))
    .maybeSingle();

  if (globalSpec) {
    const superAdmin = await requireAnyJwtRole(c, ['super-admin']);
    if (superAdmin instanceof Response) return superAdmin;

    const { data, error } = await supabase
      .from('global_llm_specs')
      .update({
        slug: body.slug,
        name: body.name,
        description: body.description ?? null,
        definition: body.definition,
        llm_instructions: body.llm_instructions ?? null,
        status: normalizeStatus(body.status),
        is_public: Boolean(body.is_public),
        is_main_template: Boolean(body.is_main_template),
        tags: normalizeStringArray(body.tags),
        metadata: body.metadata ?? {},
      })
      .eq('id', c.req.param('id'))
      .select('*')
      .single();

    if (error || !data) {
      return c.json({ error: error?.message || 'Failed to update global spec' }, 400);
    }

    return c.json({ spec: { ...data, global: true, is_standard: true } });
  }

  const targetTenantId = typeof body.tenant_id === 'string' && body.tenant_id.trim() ? body.tenant_id.trim() : auth.tenantId;
  if (!targetTenantId) throw new BindingValidationError('No active workspace.', 403, 'console_scope_required');
  if (targetTenantId !== auth.tenantId) throw new BindingValidationError('Spec not found.', 404, 'spec_not_found');
  await authorizeProjectActor(c.env, auth, targetTenantId, 'write');

  const { data, error } = await supabase
    .from('llm_specs')
    .insert({
      slug: body.slug,
      name: body.name,
      description: body.description ?? null,
      definition: body.definition,
      llm_instructions: body.llm_instructions ?? null,
      status: normalizeStatus(body.status),
      is_public: Boolean(body.is_public),
      is_main_template: Boolean(body.is_main_template),
      tags: normalizeStringArray(body.tags),
      metadata: body.metadata ?? {},
      tenant_id: typeof body.tenant_id === 'string' && body.tenant_id.trim() ? body.tenant_id.trim() : null,
    })
    .select('*')
    .single();

  if (error || !data) {
    return c.json({ error: error?.message || 'Failed to create spec' }, 400);
  }

  return c.json({ spec: data }, 201);
});

specs.put('/schema/:schemaId/attachments', async (c) => {
  const auth = await requireAppRole(c, 'user');
  if (auth instanceof Response) return auth;
  await authorizeContentById(c.env, auth, 'page_schemas', c.req.param('schemaId'), 'contentManage');

  let body: { main_spec_id?: string | null; additional_spec_ids?: string[] };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const schemaId = c.req.param('schemaId');
  const additionalSpecIds = normalizeStringArray(body.additional_spec_ids)
    .filter((specId) => specId !== body.main_spec_id);
  const allTargetSpecIds = Array.from(new Set([
    ...(body.main_spec_id ? [body.main_spec_id] : []),
    ...additionalSpecIds,
  ]));

  const supabase = await createSupabaseClient(c.env, auth.token);
  const { data: schema, error: schemaError } = await supabase
    .from('page_schemas')
    .select('id')
    .eq('id', schemaId)
    .single();

  if (schemaError || !schema) {
    return c.json({ error: `Schema "${schemaId}" not found` }, 404);
  }

  const { data: currentAttachments, error: currentError } = await supabase
    .from('page_schema_specs')
    .select('id, schema_id, spec_id, enabled, is_main, sort_order, created_at, updated_at')
    .eq('schema_id', schemaId);

  if (currentError) {
    return c.json({ error: currentError.message }, 400);
  }

  if (allTargetSpecIds.length > 0) {
    const { data: specsData, error: specsError } = await supabase
      .from('llm_specs')
      .select('id, tenant_id')
      .in('id', allTargetSpecIds);

    if (specsError) {
      return c.json({ error: specsError.message }, 400);
    }

    const foundIds = new Set((specsData ?? []).map((entry) => String(entry.id)));
    const missing = allTargetSpecIds.filter((id) => !foundIds.has(id));
    if (missing.length > 0) {
      return c.json({ error: `Unknown spec ids: ${missing.join(', ')}` }, 400);
    }
    for (const spec of specsData ?? []) {
      if (spec.tenant_id && spec.tenant_id !== auth.tenantId) {
        return c.json({ error: 'Spec not found.' }, 404);
      }
    }
    for (const specId of allTargetSpecIds) {
      await authorizeSpecMutation(c.env, auth, specId, 'contentManage', 'skip');
    }
  }

  const upserts: Array<Record<string, unknown>> = [];
  if (body.main_spec_id) {
    upserts.push({
      schema_id: schemaId,
      spec_id: body.main_spec_id,
      enabled: true,
      is_main: true,
      sort_order: 0,
    });
  }

  additionalSpecIds.forEach((specId, index) => {
    upserts.push({
      schema_id: schemaId,
      spec_id: specId,
      enabled: true,
      is_main: specId === body.main_spec_id,
      sort_order: index + 1,
    });
  });

  for (const attachment of currentAttachments ?? []) {
    const specId = String(attachment.spec_id);
    if (body.main_spec_id && specId === body.main_spec_id) {
      continue;
    }

    if (additionalSpecIds.includes(specId)) {
      continue;
    }

    const { error: disableError } = await supabase
      .from('page_schema_specs')
      .update({ enabled: false, is_main: false })
      .eq('id', attachment.id as string);

    if (disableError) {
      return c.json({ error: disableError.message }, 400);
    }
  }

  if (body.main_spec_id) {
    const { error: clearMainError } = await supabase
      .from('page_schema_specs')
      .update({ is_main: false })
      .eq('schema_id', schemaId)
      .neq('spec_id', body.main_spec_id);

    if (clearMainError) {
      return c.json({ error: clearMainError.message }, 400);
    }
  }

  if (upserts.length > 0) {
    const { error: upsertError } = await supabase
      .from('page_schema_specs')
      .upsert(upserts, { onConflict: 'schema_id,spec_id' });

    if (upsertError) {
      return c.json({ error: upsertError.message }, 400);
    }
  }

  const bundle = await getSchemaSpecBundle(c.env, { id: schemaId }, { token: auth.token });
  return c.json(bundle);
});

specs.put('/:id', async (c) => {
  const auth = await requireAppRole(c, 'user');
  if (auth instanceof Response) return auth;

  let body: {
    slug?: string;
    name?: string;
    description?: string | null;
    definition?: Record<string, unknown>;
    llm_instructions?: string | null;
    status?: LlmSpecStatus;
    is_public?: boolean;
    is_main_template?: boolean;
    tags?: string[];
    metadata?: Record<string, unknown>;
    tenant_id?: string | null;
  };

  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const updateData: Record<string, unknown> = {};
  if (body.slug !== undefined) updateData.slug = body.slug;
  if (body.name !== undefined) updateData.name = body.name;
  if (body.description !== undefined) updateData.description = body.description;
  if (body.definition !== undefined) updateData.definition = body.definition;
  if (body.llm_instructions !== undefined) updateData.llm_instructions = body.llm_instructions;
  if (body.status !== undefined) updateData.status = normalizeStatus(body.status);
  if (body.is_public !== undefined) updateData.is_public = body.is_public;
  if (body.is_main_template !== undefined) updateData.is_main_template = body.is_main_template;
  if (body.tags !== undefined) updateData.tags = normalizeStringArray(body.tags);
  if (body.metadata !== undefined) updateData.metadata = body.metadata;
  if (body.tenant_id !== undefined) {
    updateData.tenant_id = typeof body.tenant_id === 'string' && body.tenant_id.trim() ? body.tenant_id.trim() : null;
  }

  const supabase = await createSupabaseClient(c.env, auth.token);
  const { data: existing, error: loadError } = await supabase
    .from('llm_specs')
    .select('tenant_id')
    .eq('id', c.req.param('id'))
    .maybeSingle();
  if (loadError) return c.json({ error: loadError.message }, 400);
  if (!existing) return c.json({ error: `Spec "${c.req.param('id')}" not found` }, 404);
  const sourceTenantId = typeof existing.tenant_id === 'string' ? existing.tenant_id : auth.tenantId;
  if (!sourceTenantId) throw new BindingValidationError('No active workspace.', 403, 'console_scope_required');
  if (sourceTenantId !== auth.tenantId) throw new BindingValidationError('Spec not found.', 404, 'spec_not_found');
  await authorizeProjectActor(c.env, auth, sourceTenantId, 'write');
  const targetTenantId = typeof body.tenant_id === 'string' && body.tenant_id.trim() ? body.tenant_id.trim() : sourceTenantId;
  if (targetTenantId !== auth.tenantId) throw new BindingValidationError('Spec not found.', 404, 'spec_not_found');
  await authorizeProjectActor(c.env, auth, targetTenantId, 'write');
  await authorizeSpecMutation(c.env, auth, c.req.param('id'), 'contentManage');

  const { data, error } = await supabase
    .from('llm_specs')
    .update(updateData)
    .eq('id', c.req.param('id'))
    .select('*')
    .single();

  if (error || !data) {
    return c.json({ error: error?.message || 'Failed to update spec' }, 400);
  }

  return c.json({ spec: data });
});

specs.delete('/:id', async (c) => {
  const auth = await requireAppRole(c, 'admin');
  if (auth instanceof Response) return auth;

  const supabase = await createSupabaseClient(c.env, auth.token);
  const { data: existing, error: loadError } = await supabase
    .from('llm_specs')
    .select('tenant_id')
    .eq('id', c.req.param('id'))
    .maybeSingle();
  if (loadError) return c.json({ error: loadError.message }, 400);
  if (!existing) return c.json({ error: `Spec "${c.req.param('id')}" not found` }, 404);
  const targetTenantId = typeof existing.tenant_id === 'string' ? existing.tenant_id : auth.tenantId;
  if (!targetTenantId) throw new BindingValidationError('No active workspace.', 403, 'console_scope_required');
  if (targetTenantId !== auth.tenantId) throw new BindingValidationError('Spec not found.', 404, 'spec_not_found');
  await authorizeProjectActor(c.env, auth, targetTenantId, 'admin');
  await authorizeSpecMutation(c.env, auth, c.req.param('id'), 'contentManage');

  const { error } = await supabase
    .from('llm_specs')
    .delete()
    .eq('id', c.req.param('id'));

  if (error) {
    return c.json({ error: error.message }, 400);
  }

  return c.json({ success: true });
});

specs.post('/bootstrap/schema/:schemaId', async (c) => {
  const auth = await requireAppRole(c, 'user');
  if (auth instanceof Response) return auth;
  await authorizeContentById(c.env, auth, 'page_schemas', c.req.param('schemaId'), 'contentManage');

  const schemaId = c.req.param('schemaId');
  const supabase = await createSupabaseClient(c.env, auth.token);
  const { data: schema, error } = await supabase
    .from('page_schemas')
    .select('id, slug, name, description, schema, llm_instructions, registration_status, frontend_url')
    .eq('id', schemaId)
    .single();

  if (error || !schema) {
    return c.json({ error: `Schema "${schemaId}" not found` }, 404);
  }

  const result = await bootstrapSchemaMainSpec(c.env, schema, {
    token: auth.token,
    createdBy: auth.userId,
  });

  return c.json(result, result.created ? 201 : 200);
});

export default specs;