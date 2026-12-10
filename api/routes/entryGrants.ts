/**
 * Entry access grants (Phase D of
 * specs/plans/tenant-roles-and-self-service-registration.md).
 *
 * Tenant-admin CRUD for atomic per-entry grants: which tenant / tenant-role /
 * user / sub-tenant may read or write a specific entry (first slice: objects;
 * pages/forms/page_schemas/llm_specs RLS arms and products/events follow).
 *
 * Enforcement layering: the entry_access_grants RLS (owning-tenant admin
 * manages, grantees read about themselves — 202612080003) is the authority;
 * access checks themselves happen in Postgres (has_entry_grant inside the
 * object RPCs — CI-17), these routes only manage the grant rows.
 *
 * Integrity is trigger-enforced (entry validation + tenant stamping, CI-18
 * projected-row refusal, D19 policy binding, grantee-role integrity) — the
 * route maps the trigger error codes to clean 4xx responses.
 */
import { Hono } from 'hono';
import type { Env } from '../lib/supabase';
import { createSupabaseClient } from '../lib/supabase';
import { requireAuthSession, requireTenantRole } from '../lib/auth';

const entryGrants = new Hono<{ Bindings: Env }>();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Full plan §5.1 list. 'product' is addressed by its serial id
// (entry_external_id); every other type by uuid (entry_id).
const ENTRY_TYPES = ['object', 'page', 'form', 'page_schema', 'llm_spec', 'product', 'event'] as const;
type EntryType = (typeof ENTRY_TYPES)[number];

/** Physical table per entry type (RLS-visible lookup for grant targets). */
const ENTRY_TABLES: Record<EntryType, string> = {
  object: 'objects',
  page: 'pages',
  form: 'forms',
  page_schema: 'page_schemas',
  llm_spec: 'llm_specs',
  product: 'mentorbooking_products',
  event: 'mentorbooking_events',
};

/** 'product' grants key the entry by its serial id; everything else by uuid. */
function isExternalIdType(entryType: EntryType): boolean {
  return entryType === 'product';
}

const GRANT_COLUMNS =
  'id, entry_type, entry_id, tenant_id, grantee_kind, grantee_tenant_id, grantee_tenant_role, grantee_user_id, grantee_sub_tenant_id, permission, object_policy_id, granted_by, expires_at, revoked_at, created_at, updated_at';

const GRANTEE_KINDS = ['tenant', 'tenant_role', 'user', 'sub_tenant'] as const;
const PERMISSIONS = ['read', 'write'] as const;

interface GrantTriggerError extends Error {
  code?: string;
}

function mapGrantError(error: GrantTriggerError): { message: string; status: 400 | 403 | 404 | 409 } | null {
  switch (error.code) {
    case '23505':
      return { message: 'Für diesen Empfänger existiert bereits eine Berechtigung mit dieser Stufe.', status: 409 };
    case '23514':
    case '22023':
      return { message: error.message || 'Ungültige Berechtigung.', status: 400 };
    case 'P0003':
      // CI-18: system-projected objects are owned by the projection pipeline.
      return { message: 'System-projizierte Objects werden über die Produkt-Pipeline verwaltet und können nicht manuell freigegeben werden.', status: 400 };
    case '42501':
      return { message: 'Keine Berechtigung, diese Freigabe zu verwalten.', status: 403 };
    default:
      if ((error.message ?? '').includes('system-projected')) {
        return { message: 'System-projizierte Objects werden über die Produkt-Pipeline verwaltet und können nicht manuell freigegeben werden.', status: 400 };
      }
      if ((error.message ?? '').includes('not found')) {
        return { message: 'Der Eintrag wurde nicht gefunden.', status: 404 };
      }
      return null;
  }
}

// GET /api/entries/:entryType/:entryId/grants — admin view (owning-tenant admin).
entryGrants.get('/entries/:entryType/:entryId/grants', async (c) => {
  const entryType = c.req.param('entryType') as EntryType;
  const entryId = c.req.param('entryId');
  if (!ENTRY_TYPES.includes(entryType)) return c.json({ error: 'Unbekannter Eintragstyp.' }, 400);
  if (isExternalIdType(entryType) ? !/^[0-9]+$/.test(entryId) : !UUID_RE.test(entryId)) {
    return c.json({ error: 'Invalid entry id.' }, 400);
  }

  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;

  const client = await createSupabaseClient(c.env, auth.token);
  // RLS: admin sees own-tenant grants; a non-admin gets the grantee self-view
  // (why-do-I-have-access) — the UI only renders this for editors, so an empty
  // list for plain members is correct behaviour.
  const { data, error } = await client
    .from('entry_access_grants')
    .select(GRANT_COLUMNS)
    .eq('entry_type', entryType)
    .eq('entry_id', entryId)
    .order('created_at', { ascending: false });
  if (error) return c.json({ error: 'Freigaben konnten nicht geladen werden.' }, 500);

  return c.json({ grants: data ?? [], total: data?.length ?? 0 });
});

// POST /api/entries/:entryType/:entryId/grants — create (owning-tenant admin).
entryGrants.post('/entries/:entryType/:entryId/grants', async (c) => {
  const entryType = c.req.param('entryType') as EntryType;
  const entryId = c.req.param('entryId');
  if (!ENTRY_TYPES.includes(entryType)) return c.json({ error: 'Unbekannter Eintragstyp.' }, 400);
  if (isExternalIdType(entryType) ? !/^[0-9]+$/.test(entryId) : !UUID_RE.test(entryId)) {
    return c.json({ error: 'Invalid entry id.' }, 400);
  }

  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;

  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body) return c.json({ error: 'Ungültige Anfrage.' }, 400);

  const granteeKind = typeof body.grantee_kind === 'string' ? body.grantee_kind : '';
  if (!GRANTEE_KINDS.includes(granteeKind as typeof GRANTEE_KINDS[number])) {
    return c.json({ error: 'grantee_kind muss "tenant", "tenant_role", "user" oder "sub_tenant" sein.' }, 400);
  }
  const permission = typeof body.permission === 'string' ? body.permission : '';
  if (!PERMISSIONS.includes(permission as typeof PERMISSIONS[number])) {
    // 'manage' is never grantable (ownership stays with the owning tenant).
    return c.json({ error: 'permission muss "read" oder "write" sein.' }, 400);
  }

  const grant: Record<string, unknown> = {
    entry_type: entryType,
    grantee_kind: granteeKind,
    permission,
    granted_by: auth.userId,
  };
  if (isExternalIdType(entryType)) {
    grant.entry_external_id = Number(entryId);
  } else {
    grant.entry_id = entryId;
  }

  const optionalUuid = (value: unknown): string | null =>
    typeof value === 'string' && UUID_RE.test(value) ? value : null;

  if (body.grantee_tenant_id !== undefined && body.grantee_tenant_id !== null) {
    const tenantId = optionalUuid(body.grantee_tenant_id);
    if (!tenantId) return c.json({ error: 'grantee_tenant_id muss eine UUID sein.' }, 400);
    grant.grantee_tenant_id = tenantId;
  }
  if (body.grantee_tenant_role !== undefined && body.grantee_tenant_role !== null) {
    if (typeof body.grantee_tenant_role !== 'string' || !body.grantee_tenant_role.trim()) {
      return c.json({ error: 'grantee_tenant_role muss ein Rollenname sein.' }, 400);
    }
    grant.grantee_tenant_role = body.grantee_tenant_role.trim();
  }
  if (body.grantee_user_id !== undefined && body.grantee_user_id !== null) {
    const userId = optionalUuid(body.grantee_user_id);
    if (!userId) return c.json({ error: 'grantee_user_id muss eine UUID sein.' }, 400);
    grant.grantee_user_id = userId;
  }
  if (body.grantee_sub_tenant_id !== undefined && body.grantee_sub_tenant_id !== null) {
    const subTenantId = optionalUuid(body.grantee_sub_tenant_id);
    if (!subTenantId) return c.json({ error: 'grantee_sub_tenant_id muss eine UUID sein.' }, 400);
    grant.grantee_sub_tenant_id = subTenantId;
  }
  if (body.object_policy_id !== undefined && body.object_policy_id !== null) {
    // D19: explicit field-projection binding (owning-tenant policy only —
    // trigger-verified).
    const policyId = optionalUuid(body.object_policy_id);
    if (!policyId) return c.json({ error: 'object_policy_id muss eine UUID sein.' }, 400);
    grant.object_policy_id = policyId;
  }
  if (body.expires_at !== undefined && body.expires_at !== null && body.expires_at !== '') {
    if (typeof body.expires_at !== 'string' || Number.isNaN(new Date(body.expires_at).getTime())) {
      return c.json({ error: 'expires_at muss ein gültiges Datum sein.' }, 400);
    }
    if (new Date(body.expires_at).getTime() <= Date.now()) {
      return c.json({ error: 'expires_at muss in der Zukunft liegen.' }, 400);
    }
    grant.expires_at = new Date(body.expires_at).toISOString();
  }

  // Grantee shape: exactly the field(s) matching the kind (DB trigger also
  // enforces this; the pre-check gives a clean 400).
  const shapeField = `grantee_${granteeKind === 'tenant_role' ? 'tenant_role' : granteeKind === 'tenant' ? 'tenant_id' : granteeKind === 'user' ? 'user_id' : 'sub_tenant_id'}`;
  if (!grant[shapeField]) {
    return c.json({ error: `Für grantee_kind "${granteeKind}" ist ${shapeField} erforderlich.` }, 400);
  }

  const client = await createSupabaseClient(c.env, auth.token);
  const { data, error } = await client
    .from('entry_access_grants')
    .insert(grant)
    .select(GRANT_COLUMNS)
    .single();
  if (error || !data) {
    const mapped = mapGrantError(error as GrantTriggerError);
    if (mapped) return c.json({ error: mapped.message }, mapped.status);
    return c.json({ error: 'Die Freigabe konnte nicht erstellt werden.' }, 500);
  }

  return c.json({ grant: data }, 201);
});

// DELETE /api/entry-grants/:id — revoke (soft; expiry/revocation cut access
// instantaneously inside has_entry_grant).
entryGrants.delete('/entry-grants/:id', async (c) => {
  const grantId = c.req.param('id');
  if (!UUID_RE.test(grantId)) return c.json({ error: 'Invalid grant id.' }, 400);

  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;

  const client = await createSupabaseClient(c.env, auth.token);
  const { data: grant } = await client
    .from('entry_access_grants')
    .select('id, tenant_id')
    .eq('id', grantId)
    .maybeSingle();
  if (!grant) return c.json({ error: 'Freigabe nicht gefunden.' }, 404);

  const admin = await requireTenantRole(c, grant.tenant_id, []);
  if (admin instanceof Response) return admin;

  const { error } = await client
    .from('entry_access_grants')
    .update({ revoked_at: new Date().toISOString() })
    .eq('id', grantId);
  if (error) {
    const mapped = mapGrantError(error as GrantTriggerError);
    if (mapped) return c.json({ error: mapped.message }, mapped.status);
    return c.json({ error: 'Die Freigabe konnte nicht widerrufen werden.' }, 500);
  }

  return c.json({ success: true });
});

// GET /api/entries/:entryType/:entryId/grant-targets — picker data for the
// dashboard: role definitions + sub-tenants of the owning tenant (resolved via
// the entry's RLS-visible row).
entryGrants.get('/entries/:entryType/:entryId/grant-targets', async (c) => {
  const entryType = c.req.param('entryType') as EntryType;
  const entryId = c.req.param('entryId');
  if (!ENTRY_TYPES.includes(entryType)) return c.json({ error: 'Unbekannter Eintragstyp.' }, 400);
  if (isExternalIdType(entryType) ? !/^[0-9]+$/.test(entryId) : !UUID_RE.test(entryId)) {
    return c.json({ error: 'Invalid entry id.' }, 400);
  }

  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;

  const client = await createSupabaseClient(c.env, auth.token);
  const { data: entry } = await client
    .from(ENTRY_TABLES[entryType])
    .select('tenant_id')
    .eq('id', isExternalIdType(entryType) ? Number(entryId) : entryId)
    .maybeSingle();
  if (!entry?.tenant_id) return c.json({ error: 'Der Eintrag wurde nicht gefunden.' }, 404);

  const admin = await requireTenantRole(c, entry.tenant_id, []);
  if (admin instanceof Response) return admin;

  const [roles, subTenants] = await Promise.all([
    client.from('tenant_role_definitions').select('name').eq('tenant_id', entry.tenant_id).order('name'),
    client.from('sub_tenants').select('id, name, status').eq('tenant_id', entry.tenant_id).order('name'),
  ]);

  return c.json({
    roles: (roles.data ?? []).filter((r) => r.name.toLowerCase() !== 'tenant-admin'),
    sub_tenants: subTenants.data ?? [],
  });
});

export default entryGrants;
