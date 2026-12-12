/**
 * Sub-tenant management (Phase B0 of
 * specs/plans/tenant-roles-and-self-service-registration.md).
 *
 * Tenant-admin CRUD over the Chunk-1 `sub_tenants` substrate. Core ships the
 * API; the organization-panel UI lives in the plugin repo (D18 split).
 *
 * Enforcement layering: all writes go through the USER client so the
 * `sub_tenants` RLS (tenant admin write / member read, 202612010001) stays the
 * authority; the guards below are a fast-path 403, not the boundary. Member
 * lifecycle is deliberately out of B0 — memberships come from tenant
 * registration links (Phase B), invitations (Chunk 2 Phase D) and the
 * user-scoped membership routes.
 *
 * Boundary invariants (plan §3A.3 / CI-19):
 *   - `sub_tenant_id IS NULL` stays the server-reserved staff/root wildcard:
 *     no route here can produce a NULL-wildcard membership or scope.
 *   - Archiving is non-destructive: existing memberships and exact-pair object
 *     rows remain valid; only new bindings stop.
 */
import { Hono } from 'hono';
import type { Env } from '../lib/supabase';
import { createSupabaseAdminClient, createSupabaseClient } from '../lib/supabase';
import { requireAuthSession, requireTenantMember, requireTenantRole, type VerifiedAuthSession } from '../lib/auth';

const subTenants = new Hono<{ Bindings: Env }>();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SUB_TENANT_COLUMNS = 'id, tenant_id, slug, name, kind, status, created_by, created_at, updated_at';

/** Transliteration + slugification, same rules as schema slugs. Shared with
 *  the self-service workspace route (same naming rules family). */
export function generateSubTenantSlug(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/ä/g, 'ae')
      .replace(/ö/g, 'oe')
      .replace(/ü/g, 'ue')
      .replace(/ß/g, 'ss')
      .replace(/[^a-z0-9\s-]/g, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '') || 'sub-tenant'
  );
}

async function ensureUniqueSubTenantSlug(
  client: Awaited<ReturnType<typeof createSupabaseClient>>,
  tenantId: string,
  requested: string,
): Promise<string> {
  const baseSlug = generateSubTenantSlug(requested);
  let candidate = baseSlug;
  let suffix = 2;

  while (true) {
    const { data, error } = await client
      .from('sub_tenants')
      .select('id')
      .eq('tenant_id', tenantId)
      .eq('slug', candidate)
      .limit(1);
    if (error) return baseSlug;
    if (!data?.length) return candidate;
    candidate = `${baseSlug}-${suffix}`;
    suffix += 1;
  }
}

// GET /api/tenants/:tenantId/sub-tenants — list with member counts.
subTenants.get('/tenants/:tenantId/sub-tenants', async (c) => {
  const tenantId = c.req.param('tenantId');
  if (!UUID_RE.test(tenantId)) return c.json({ error: 'Invalid workspace id.' }, 400);

  const auth = await requireTenantMember(c, tenantId);
  if (auth instanceof Response) return auth;

  const client = await createSupabaseClient(c.env, auth.token);
  const { data: rows, error } = await client
    .from('sub_tenants')
    .select(SUB_TENANT_COLUMNS)
    .eq('tenant_id', tenantId)
    .order('created_at', { ascending: true });
  if (error) return c.json({ error: 'Sub-Arbeitsbereiche konnten nicht geladen werden.' }, 500);

  // Member counts via the RLS-visible membership table.
  const { data: memberships, error: memberError } = await client
    .from('tenant_users')
    .select('sub_tenant_id')
    .eq('tenant_id', tenantId)
    .not('sub_tenant_id', 'is', null);
  if (memberError) return c.json({ error: 'Mitgliederzahlen konnten nicht geladen werden.' }, 500);

  const counts = new Map<string, number>();
  for (const row of memberships ?? []) {
    const key = row.sub_tenant_id as string;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  return c.json({
    sub_tenants: (rows ?? []).map((row) => ({ ...row, member_count: counts.get(row.id) ?? 0 })),
    total: rows?.length ?? 0,
  });
});

// POST /api/tenants/:tenantId/sub-tenants — create (tenant admin only).
subTenants.post('/tenants/:tenantId/sub-tenants', async (c) => {
  const tenantId = c.req.param('tenantId');
  if (!UUID_RE.test(tenantId)) return c.json({ error: 'Invalid workspace id.' }, 400);

  const auth = await requireTenantRole(c, tenantId, []);
  if (auth instanceof Response) return auth;

  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 80) {
    return c.json({ error: 'Ein Name mit maximal 80 Zeichen ist erforderlich.' }, 400);
  }

  const client = await createSupabaseClient(c.env, auth.token);
  const slug = await ensureUniqueSubTenantSlug(client, tenantId, name);

  const { data, error } = await client
    .from('sub_tenants')
    .insert({ tenant_id: tenantId, name, slug, created_by: auth.userId })
    .select(SUB_TENANT_COLUMNS)
    .single();
  if (error || !data) {
    return c.json({ error: 'Der Sub-Arbeitsbereich konnte nicht erstellt werden.' }, 500);
  }

  return c.json({ sub_tenant: { ...data, member_count: 0 } }, 201);
});

interface SubTenantRow {
  id: string;
  tenant_id: string;
  name: string;
  status: string;
}

async function loadSubTenantForCaller(
  env: Env,
  auth: VerifiedAuthSession,
  subTenantId: string,
): Promise<SubTenantRow | Response> {
  const client = await createSupabaseClient(env, auth.token);
  const { data, error } = await client
    .from('sub_tenants')
    .select(SUB_TENANT_COLUMNS)
    .eq('id', subTenantId)
    .maybeSingle();
  if (error) {
    return new Response(JSON.stringify({ error: 'Sub-Arbeitsbereich konnte nicht geladen werden.' }), {
      status: 500,
      headers: { 'content-type': 'application/json' },
    });
  }
  if (!data) {
    return new Response(JSON.stringify({ error: 'Sub-Arbeitsbereich nicht gefunden.' }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });
  }
  return data as unknown as SubTenantRow;
}

// PATCH /api/sub-tenants/:id — rename or archive (tenant admin only).
subTenants.patch('/sub-tenants/:id', async (c) => {
  const subTenantId = c.req.param('id');
  if (!UUID_RE.test(subTenantId)) return c.json({ error: 'Invalid sub-tenant id.' }, 400);

  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;

  const row = await loadSubTenantForCaller(c.env, auth, subTenantId);
  if (row instanceof Response) return row;

  const admin = await requireTenantRole(c, row.tenant_id, []);
  if (admin instanceof Response) return admin;

  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body) return c.json({ error: 'Ungültige Anfrage.' }, 400);

  const update: Record<string, unknown> = {};
  if (typeof body.name === 'string') {
    const name = body.name.trim();
    if (!name || name.length > 80) {
      return c.json({ error: 'Ein Name mit maximal 80 Zeichen ist erforderlich.' }, 400);
    }
    update.name = name;
  }
  if (typeof body.status === 'string') {
    if (body.status !== 'active' && body.status !== 'archived') {
      return c.json({ error: 'Der Status muss "active" oder "archived" sein.' }, 400);
    }
    update.status = body.status;
  }
  if (!Object.keys(update).length) {
    return c.json({ error: 'Keine Änderungen übermittelt.' }, 400);
  }

  const client = await createSupabaseClient(c.env, auth.token);
  const { data, error } = await client
    .from('sub_tenants')
    .update(update)
    .eq('id', subTenantId)
    .select(SUB_TENANT_COLUMNS)
    .single();
  if (error || !data) {
    return c.json({ error: 'Der Sub-Arbeitsbereich konnte nicht gespeichert werden.' }, 500);
  }

  return c.json({ sub_tenant: data });
});

// GET /api/sub-tenants/:id/members — members of one sub-tenant (read-only in B0).
subTenants.get('/sub-tenants/:id/members', async (c) => {
  const subTenantId = c.req.param('id');
  if (!UUID_RE.test(subTenantId)) return c.json({ error: 'Invalid sub-tenant id.' }, 400);

  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;

  const row = await loadSubTenantForCaller(c.env, auth, subTenantId);
  if (row instanceof Response) return row;

  await requireTenantMember(c, row.tenant_id);

  const client = await createSupabaseClient(c.env, auth.token);
  const { data: memberships, error } = await client
    .from('tenant_users')
    .select('user_id, tenant_roles, is_tenant_admin, status, created_at')
    .eq('tenant_id', row.tenant_id)
    .eq('sub_tenant_id', subTenantId);
  if (error) return c.json({ error: 'Mitglieder konnten nicht geladen werden.' }, 500);

  const userIds = (memberships ?? []).map((m) => m.user_id);
  const names = new Map<string, string>();
  if (userIds.length) {
    const { data: profiles } = await client
      .from('user_profile')
      .select('user_id, "Username"')
      .in('user_id', userIds);
    for (const profile of profiles ?? []) {
      names.set(profile.user_id, profile.Username ?? '');
    }
  }

  return c.json({
    members: (memberships ?? []).map((m) => ({
      user_id: m.user_id,
      username: names.get(m.user_id) ?? null,
      tenant_roles: m.tenant_roles,
      is_tenant_admin: m.is_tenant_admin,
      status: m.status,
      created_at: m.created_at,
    })),
    total: memberships?.length ?? 0,
  });
});

// DELETE /api/sub-tenants/:id — hard delete (Chunk 1.6 Phase B, D22/D25).
// The single deletion implementation lives in the SQL RPC
// `delete_sub_tenant(p_sub_tenant_id, p_actor_user_id, p_content_mode)`
// (service_role-only; the actor comes from the VERIFIED SESSION, never from
// the request body — current_user_id() is NULL under service_role). Default
// disposition is non-destructive ('reassign' → scoped objects move to
// workspace root); 'delete' hard-deletes them (explicit opt-in, CI-22).
// Cascades remove memberships + role policies; PATs pinned to the
// sub-workspace are revoked (never re-scoped), registration links are set to
// status='revoked', entry grants are removed — all inside the RPC.
subTenants.delete('/sub-tenants/:id', async (c) => {
  const subTenantId = c.req.param('id');
  if (!UUID_RE.test(subTenantId)) return c.json({ error: 'Invalid sub-tenant id.' }, 400);

  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  if (!auth.userId) return c.json({ error: 'Authentication required.' }, 401);

  const row = await loadSubTenantForCaller(c.env, auth, subTenantId);
  if (row instanceof Response) return row;

  const admin = await requireTenantRole(c, row.tenant_id, []);
  if (admin instanceof Response) return admin;

  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  const content = body?.content === 'delete' ? 'delete' : 'reassign';

  const client = await createSupabaseAdminClient(c.env);
  const { data, error } = await client.rpc('delete_sub_tenant', {
    p_sub_tenant_id: subTenantId,
    p_actor_user_id: auth.userId,
    p_content_mode: content,
  });
  if (error) {
    if ((error as { code?: string }).code === '42501') {
      return c.json({ error: 'Keine Berechtigung zum Löschen dieses Sub-Arbeitsbereichs.' }, 403);
    }
    console.error('delete_sub_tenant failed:', error);
    return c.json({ error: 'Der Sub-Arbeitsbereich konnte nicht gelöscht werden.' }, 500);
  }

  return c.json({ result: data });
});

export default subTenants;
