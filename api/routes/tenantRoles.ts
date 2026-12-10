/**
 * Tenant-role definitions (Phase C of
 * specs/plans/tenant-roles-and-self-service-registration.md).
 *
 * Per-tenant named roles managed by tenant admins; consumed by tenant
 * registration links (Phase B) and entry grants (Phase D). Validation lives in
 * Postgres (triggers from 202612080001): free-form roles end at the DB layer —
 * unknown role names and the reserved 'tenant-admin' built-in are rejected by
 * the triggers, never only by these handlers.
 *
 * Enforcement layering: writes via the USER client (RLS: tenant admin manages,
 * members read); the guards below are fast-path 403s. Built-in immutability is
 * trigger-enforced (protect_builtin_tenant_role_definitions).
 */
import { Hono } from 'hono';
import type { Env } from '../lib/supabase';
import { createSupabaseClient } from '../lib/supabase';
import { requireAuthSession, requireTenantMember, requireTenantRole } from '../lib/auth';

const tenantRoles = new Hono<{ Bindings: Env }>();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ROLE_COLUMNS = 'id, tenant_id, name, description, is_builtin, permissions, created_at, updated_at';

const RESERVED_ROLE_NAMES = new Set(['tenant-admin']);

/** Permission tags are stable, tenant-defined dot-strings (e.g. objects.write). */
const PERMISSION_TAG_RE = /^[a-zA-Z0-9_-]+(\.[a-zA-Z0-9_-]+)*$/;

function validatePermissions(input: unknown): string[] | string {
  if (!Array.isArray(input)) return 'permissions muss eine Liste von Berechtigungs-Tags sein.';
  const tags: string[] = [];
  for (const entry of input) {
    if (typeof entry !== 'string' || !PERMISSION_TAG_RE.test(entry.trim()) || entry.trim().length > 100) {
      return 'Berechtigungs-Tags dürfen nur Buchstaben, Zahlen, "-", "_" und "." enthalten.';
    }
    const tag = entry.trim();
    if (!tags.includes(tag)) tags.push(tag);
  }
  return tags;
}

// GET /api/tenants/:tenantId/roles — list definitions (members read).
tenantRoles.get('/tenants/:tenantId/roles', async (c) => {
  const tenantId = c.req.param('tenantId');
  if (!UUID_RE.test(tenantId)) return c.json({ error: 'Invalid workspace id.' }, 400);

  const auth = await requireTenantMember(c, tenantId);
  if (auth instanceof Response) return auth;

  const client = await createSupabaseClient(c.env, auth.token);
  const { data, error } = await client
    .from('tenant_role_definitions')
    .select(ROLE_COLUMNS)
    .eq('tenant_id', tenantId)
    .order('name', { ascending: true });
  if (error) return c.json({ error: 'Rollen konnten nicht geladen werden.' }, 500);

  return c.json({ roles: data ?? [], total: data?.length ?? 0 });
});

// POST /api/tenants/:tenantId/roles — create (tenant admin only).
tenantRoles.post('/tenants/:tenantId/roles', async (c) => {
  const tenantId = c.req.param('tenantId');
  if (!UUID_RE.test(tenantId)) return c.json({ error: 'Invalid workspace id.' }, 400);

  const auth = await requireTenantRole(c, tenantId, []);
  if (auth instanceof Response) return auth;

  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body) return c.json({ error: 'Ungültige Anfrage.' }, 400);

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 64 || !/^[a-zA-Z0-9_-]+$/.test(name)) {
    return c.json({ error: 'Ein Rollenname mit 1–64 Zeichen (Buchstaben, Zahlen, "-", "_") ist erforderlich.' }, 400);
  }
  if (RESERVED_ROLE_NAMES.has(name.toLowerCase())) {
    return c.json({ error: 'Der Rollenname "tenant-admin" ist reserviert.' }, 400);
  }

  let permissions: string[] = [];
  if (body.permissions !== undefined) {
    const result = validatePermissions(body.permissions);
    if (typeof result === 'string') return c.json({ error: result }, 400);
    permissions = result;
  }

  const client = await createSupabaseClient(c.env, auth.token);
  const { data, error } = await client
    .from('tenant_role_definitions')
    .insert({ tenant_id: tenantId, name, description: typeof body.description === 'string' ? body.description.trim() || null : null, permissions })
    .select(ROLE_COLUMNS)
    .single();
  if (error || !data) {
    const conflict = (error as { code?: string } | null)?.code === '23505';
    return c.json(
      { error: conflict ? 'Eine Rolle mit diesem Namen existiert bereits.' : 'Die Rolle konnte nicht erstellt werden.' },
      conflict ? 409 : 500,
    );
  }

  return c.json({ role: data }, 201);
});

// PATCH /api/tenant-roles/:id — rename/permissions/description (tenant admin only).
tenantRoles.patch('/tenant-roles/:id', async (c) => {
  const roleId = c.req.param('id');
  if (!UUID_RE.test(roleId)) return c.json({ error: 'Invalid role id.' }, 400);

  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;

  const client = await createSupabaseClient(c.env, auth.token);
  const { data: existing, error: loadError } = await client
    .from('tenant_role_definitions')
    .select(ROLE_COLUMNS)
    .eq('id', roleId)
    .maybeSingle();
  if (loadError) return c.json({ error: 'Rolle konnte nicht geladen werden.' }, 500);
  if (!existing) return c.json({ error: 'Rolle nicht gefunden.' }, 404);

  const admin = await requireTenantRole(c, existing.tenant_id, []);
  if (admin instanceof Response) return admin;

  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body) return c.json({ error: 'Ungültige Anfrage.' }, 400);

  const update: Record<string, unknown> = {};
  if (typeof body.name === 'string') {
    const name = body.name.trim();
    if (!name || name.length > 64 || !/^[a-zA-Z0-9_-]+$/.test(name)) {
      return c.json({ error: 'Ein Rollenname mit 1–64 Zeichen (Buchstaben, Zahlen, "-", "_") ist erforderlich.' }, 400);
    }
    if (RESERVED_ROLE_NAMES.has(name.toLowerCase())) {
      return c.json({ error: 'Der Rollenname "tenant-admin" ist reserviert.' }, 400);
    }
    update.name = name;
  }
  if (typeof body.description === 'string') {
    update.description = body.description.trim() || null;
  }
  if (body.permissions !== undefined) {
    const result = validatePermissions(body.permissions);
    if (typeof result === 'string') return c.json({ error: result }, 400);
    update.permissions = result;
  }
  if (!Object.keys(update).length) {
    return c.json({ error: 'Keine Änderungen übermittelt.' }, 400);
  }

  const { data, error } = await client
    .from('tenant_role_definitions')
    .update(update)
    .eq('id', roleId)
    .select(ROLE_COLUMNS)
    .single();
  if (error || !data) {
    const code = (error as { code?: string } | null)?.code;
    if (code === '23514' || (error?.message ?? '').includes('immutable')) {
      return c.json({ error: 'Built-in-Rollen sind unveränderlich.' }, 403);
    }
    const conflict = code === '23505';
    return c.json(
      { error: conflict ? 'Eine Rolle mit diesem Namen existiert bereits.' : 'Die Rolle konnte nicht gespeichert werden.' },
      conflict ? 409 : 500,
    );
  }

  return c.json({ role: data });
});

// DELETE /api/tenant-roles/:id — delete (tenant admin only; built-ins refused by trigger).
tenantRoles.delete('/tenant-roles/:id', async (c) => {
  const roleId = c.req.param('id');
  if (!UUID_RE.test(roleId)) return c.json({ error: 'Invalid role id.' }, 400);

  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;

  const client = await createSupabaseClient(c.env, auth.token);
  const { data: existing, error: loadError } = await client
    .from('tenant_role_definitions')
    .select(ROLE_COLUMNS)
    .eq('id', roleId)
    .maybeSingle();
  if (loadError) return c.json({ error: 'Rolle konnte nicht geladen werden.' }, 500);
  if (!existing) return c.json({ error: 'Rolle nicht gefunden.' }, 404);

  const admin = await requireTenantRole(c, existing.tenant_id, []);
  if (admin instanceof Response) return admin;

  if (existing.is_builtin) {
    return c.json({ error: 'Built-in-Rollen können nicht gelöscht werden.' }, 403);
  }

  // Refuse deletion while the role is in use — a definition deleted under a
  // live membership/policy would invalidate the validation invariants.
  const [{ data: memberships }, { data: policies }] = await Promise.all([
    client.from('tenant_users').select('user_id').eq('tenant_id', existing.tenant_id).contains('tenant_roles', [existing.name]).limit(1),
    client.from('object_role_policies').select('id').eq('tenant_id', existing.tenant_id).eq('role_name', existing.name).limit(1),
  ]);
  if (memberships?.length || policies?.length) {
    return c.json({ error: 'Die Rolle ist noch zugewiesen (Mitglieder oder Object-Richtlinien) und kann nicht gelöscht werden.' }, 409);
  }

  const { error } = await client.from('tenant_role_definitions').delete().eq('id', roleId);
  if (error) return c.json({ error: 'Die Rolle konnte nicht gelöscht werden.' }, 500);

  return c.json({ success: true });
});

export default tenantRoles;
