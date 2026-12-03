import { Hono } from 'hono';
import { createSupabaseClient, type Env } from '../lib/supabase';
import { requireAuthSession } from '../lib/auth';
import { generateApiToken, hashApiToken } from '../lib/apiTokenCrypto';

/**
 * Frontend publish tokens (RBAC Rework Phase C item 9).
 * Tenant-admin-managed bearer tokens gating public API reads of resources
 * flagged `api_token_required`. Raw values are shown exactly once and stored
 * only as SHA-256 hashes (same crypto pattern as PATs).
 */
const publishTokens = new Hono<{ Bindings: Env }>();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_SURFACES = ['pages', 'objects', 'forms'] as const;

interface PublishTokenRecord {
  id: string;
  tenant_id: string;
  label: string;
  surfaces: string[];
  resource_ids: string[] | null;
  prefix: string;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

const PROJECTION = 'id, tenant_id, label, surfaces, resource_ids, prefix, expires_at, revoked_at, created_at';

function serializeRecord(row: PublishTokenRecord) {
  return {
    id: row.id,
    label: row.label,
    surfaces: row.surfaces,
    resource_ids: row.resource_ids,
    prefix: row.prefix,
    expires_at: row.expires_at,
    revoked_at: row.revoked_at,
    created_at: row.created_at,
  };
}

// POST /api/publish-tokens — create (tenant admin). Body: label, surfaces,
// optional resource_ids scope, optional expiry. The raw token is returned once.
publishTokens.post('/', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  if (!auth.tenantId) return c.json({ error: 'No active workspace.' }, 400);

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== 'object') return c.json({ error: 'Invalid JSON body.' }, 400);

  const label = typeof body.label === 'string' ? body.label.trim() : '';
  if (!label) return c.json({ error: 'Ein Bezeichner ist erforderlich.' }, 400);

  const surfaces = body.surfaces;
  if (
    !Array.isArray(surfaces) ||
    surfaces.length === 0 ||
    surfaces.some((s) => !(VALID_SURFACES as readonly string[]).includes(s as string))
  ) {
    return c.json({ error: 'surfaces muss eine nicht-leiste Auswahl aus pages, objects, forms sein.' }, 400);
  }

  let resourceIds: string[] | null = null;
  if (body.resource_ids !== undefined && body.resource_ids !== null) {
    if (!Array.isArray(body.resource_ids) || body.resource_ids.some((id) => typeof id !== 'string' || !UUID_RE.test(id as string))) {
      return c.json({ error: 'resource_ids muss eine Liste von UUIDs sein.' }, 400);
    }
    resourceIds = body.resource_ids as string[];
  }

  let expiresAt: string | null = null;
  if (body.expires_at) {
    const parsed = new Date(String(body.expires_at));
    if (Number.isNaN(parsed.getTime())) return c.json({ error: 'expires_at ist kein gültiges Datum.' }, 400);
    expiresAt = parsed.toISOString();
  }

  const supabase = await createSupabaseClient(c.env, auth.token);

  // Tenant-admin check via the membership RLS path.
  const { data: membership, error: membershipError } = await supabase
    .from('tenant_users')
    .select('is_tenant_admin')
    .eq('tenant_id', auth.tenantId)
    .eq('user_id', auth.userId!)
    .eq('status', 'active')
    .maybeSingle();
  if (membershipError) return c.json({ error: 'Could not verify workspace role.' }, 500);
  if (!membership?.is_tenant_admin) return c.json({ error: 'Nur Workspace-Administratoren können Publish-Tokens verwalten.' }, 403);

  const generated = generateApiToken();
  const tokenHash = await hashApiToken(generated.raw);

  const { data, error } = await supabase
    .from('frontend_publish_tokens')
    .insert({
      tenant_id: auth.tenantId,
      label,
      surfaces: surfaces as string[],
      resource_ids: resourceIds,
      token_hash: tokenHash,
      prefix: generated.displayPrefix,
      expires_at: expiresAt,
      created_by: auth.userId,
    })
    .select(PROJECTION)
    .single();

  if (error || !data) {
    return c.json({ error: 'Publish-Token konnte nicht erstellt werden.' }, 500);
  }

  return c.json({ token: generated.raw, token_record: serializeRecord(data as PublishTokenRecord) }, 201);
});

// GET /api/publish-tokens — metadata only (never the hash or raw value).
publishTokens.get('/', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  if (!auth.tenantId) return c.json({ error: 'No active workspace.' }, 400);

  const supabase = await createSupabaseClient(c.env, auth.token);
  const { data, error } = await supabase
    .from('frontend_publish_tokens')
    .select(PROJECTION)
    .eq('tenant_id', auth.tenantId)
    .order('created_at', { ascending: false });

  if (error) return c.json({ error: 'Publish-Tokens konnten nicht geladen werden.' }, 500);

  return c.json({ tokens: (data ?? []).map((row) => serializeRecord(row as PublishTokenRecord)) });
});

// DELETE /api/publish-tokens/:id — revoke (tenant admin). Revocation is
// effective immediately at the route layer (the gate re-reads the row).
publishTokens.delete('/:id', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  if (!auth.tenantId) return c.json({ error: 'No active workspace.' }, 400);

  const id = c.req.param('id');
  if (!UUID_RE.test(id)) return c.json({ error: 'Invalid token id.' }, 400);

  const supabase = await createSupabaseClient(c.env, auth.token);
  const { data: membership, error: membershipError } = await supabase
    .from('tenant_users')
    .select('is_tenant_admin')
    .eq('tenant_id', auth.tenantId)
    .eq('user_id', auth.userId!)
    .eq('status', 'active')
    .maybeSingle();
  if (membershipError) return c.json({ error: 'Could not verify workspace role.' }, 500);
  if (!membership?.is_tenant_admin) return c.json({ error: 'Nur Workspace-Administratoren können Publish-Tokens verwalten.' }, 403);

  const { data, error } = await supabase
    .from('frontend_publish_tokens')
    .update({ revoked_at: new Date().toISOString() })
    .eq('id', id)
    .eq('tenant_id', auth.tenantId)
    .is('revoked_at', null)
    .select('id')
    .maybeSingle();

  if (error) return c.json({ error: 'Publish-Token konnte nicht widerrufen werden.' }, 500);
  if (!data) return c.json({ error: 'Token nicht gefunden oder bereits widerrufen.' }, 404);

  return c.json({ success: true });
});

export default publishTokens;
