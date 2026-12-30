import { Hono } from 'hono';
import { createSupabaseClient, type Env } from '../lib/supabase';
import { requireAuthSession, verifyAuthSession, unauthorizedWithChallenge, ALL_TOKEN_AUDIENCES } from '../lib/auth';
import { exchangeApiTokenForSession } from '../lib/apiTokens';
import {
  MAX_ACTIVE_TOKENS_PER_USER,
  generateApiToken,
  hashApiToken,
  parseApiTokenValue,
  validateTokenCreateInput,
} from '../lib/apiTokenCrypto';

const tokens = new Hono<{ Bindings: Env }>();

interface ApiTokenRecord {
  id: string;
  user_id: string;
  tenant_id: string | null;
  name: string;
  prefix: string;
  expires_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

const TOKEN_PROJECTION = 'id, user_id, tenant_id, name, prefix, expires_at, last_used_at, revoked_at, created_at';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface PinInput {
  pinned_tenant_id: string | null;
  pinned_sub_tenant_id: string | null;
  allowed_aud: string[] | null;
}

/**
 * Validate the optional PAT pins (specs/plans/rbac-rework.md Phase A):
 * pinned_tenant_id / pinned_sub_tenant_id (UUIDs) and allowed_aud
 * (subset of the known audiences). Returns an error message or null.
 */
function validatePinInput(input: Record<string, unknown>): { error?: string; pins?: PinInput } {
  const pinnedTenant = input.pinned_tenant_id;
  const pinnedSubTenant = input.pinned_sub_tenant_id;
  const allowedAud = input.allowed_aud;

  if (pinnedTenant !== undefined && pinnedTenant !== null && (typeof pinnedTenant !== 'string' || !UUID_RE.test(pinnedTenant))) {
    return { error: 'pinned_tenant_id must be a UUID or null.' };
  }
  if (pinnedSubTenant !== undefined && pinnedSubTenant !== null && (typeof pinnedSubTenant !== 'string' || !UUID_RE.test(pinnedSubTenant))) {
    return { error: 'pinned_sub_tenant_id must be a UUID or null.' };
  }
  if (pinnedSubTenant && !pinnedTenant) {
    return { error: 'pinned_sub_tenant_id requires pinned_tenant_id.' };
  }

  let audiences: string[] | null = null;
  if (allowedAud !== undefined && allowedAud !== null) {
    if (!Array.isArray(allowedAud) || allowedAud.some((a) => typeof a !== 'string')) {
      return { error: 'allowed_aud must be an array of audience strings.' };
    }
    const unknown = (allowedAud as string[]).filter((a) => !(ALL_TOKEN_AUDIENCES as string[]).includes(a));
    if (unknown.length > 0) {
      return { error: `Unknown audiences: ${unknown.join(', ')}.` };
    }
    audiences = allowedAud as string[];
  }

  return {
    pins: {
      pinned_tenant_id: (pinnedTenant as string | null | undefined) ?? null,
      pinned_sub_tenant_id: (pinnedSubTenant as string | null | undefined) ?? null,
      allowed_aud: audiences,
    },
  };
}

function serializeRecord(row: ApiTokenRecord) {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    expires_at: row.expires_at,
    last_used_at: row.last_used_at,
    revoked_at: row.revoked_at,
    created_at: row.created_at,
  };
}

// POST /api/tokens — create a PAT for the caller's own account.
// Super-admin accounts MAY hold PATs under hard tenancy (a super-admin token
// no longer confers tenant content access), but only with a MANDATORY
// expires_at and an explicit allowed_aud pin. PAT-authenticated sessions may
// not mint further PATs (no token chaining).
tokens.post('/', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;

  if (auth.viaApiToken) {
    return c.json({ error: 'API tokens cannot be created while authenticated with an API token.' }, 403);
  }
  if (!auth.userId) {
    return c.json({ error: 'Authenticated session has no user identity.' }, 401);
  }

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body) return c.json({ error: 'Invalid JSON body.' }, 400);

  const validationError = validateTokenCreateInput(body.name, body.expires_at);
  if (validationError) return c.json({ error: validationError }, 400);

  const isSuperAdmin = auth.roles.includes('super-admin');
  if (isSuperAdmin) {
    // Guardrails: a super-admin PAT never exceeds account authority, but it
    // must be time-boxed and audience-pinned so a leaked token has minimal
    // blast radius (specs/plans/rbac-rework.md Phase A).
    if (!body.expires_at) {
      return c.json({ error: 'Super-admin API tokens require an explicit expires_at (never-expiring tokens are rejected).' }, 400);
    }
    if (!body.allowed_aud || !Array.isArray(body.allowed_aud) || (body.allowed_aud as unknown[]).length === 0) {
      return c.json({ error: 'Super-admin API tokens require an explicit allowed_aud audience pin.' }, 400);
    }
  }

  const pinResult = validatePinInput(body);
  if (pinResult.error) return c.json({ error: pinResult.error }, 400);
  const pins = pinResult.pins!;

  const supabase = await createSupabaseClient(c.env, auth.token);

  const { count: activeCount, error: countError } = await supabase
    .from('api_tokens')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', auth.userId)
    .is('revoked_at', null);

  if (countError) {
    return c.json({ error: 'Failed to check existing tokens.' }, 500);
  }
  if ((activeCount ?? 0) >= MAX_ACTIVE_TOKENS_PER_USER) {
    return c.json(
      { error: `Active token limit reached (max ${MAX_ACTIVE_TOKENS_PER_USER}). Revoke a token first.` },
      400,
    );
  }

  const generated = generateApiToken();
  const tokenHash = await hashApiToken(generated.raw);

  const { data, error } = await supabase
    .from('api_tokens')
    .insert({
      user_id: auth.userId,
      tenant_id: auth.tenantId,
      name: String(body.name).trim(),
      token_hash: tokenHash,
      prefix: generated.displayPrefix,
      expires_at: body.expires_at ? new Date(String(body.expires_at)).toISOString() : null,
      pinned_tenant_id: pins.pinned_tenant_id,
      pinned_sub_tenant_id: pins.pinned_sub_tenant_id,
      allowed_aud: pins.allowed_aud,
    })
    .select(TOKEN_PROJECTION)
    .single();

  if (error || !data) {
    return c.json({ error: 'Failed to create API token.' }, 500);
  }

  // The raw token is returned exactly once and never persisted.
  return c.json({ token: generated.raw, token_record: serializeRecord(data as ApiTokenRecord) }, 201);
});

// GET /api/tokens — list the caller's own tokens (metadata only, never secrets).
tokens.get('/', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  if (!auth.userId) return c.json({ error: 'Authenticated session has no user identity.' }, 401);

  const supabase = await createSupabaseClient(c.env, auth.token);
  const { data, error } = await supabase
    .from('api_tokens')
    .select(TOKEN_PROJECTION)
    .eq('user_id', auth.userId)
    .order('created_at', { ascending: false });

  if (error) {
    return c.json({ error: 'Failed to load API tokens.' }, 500);
  }

  return c.json({ tokens: (data ?? []).map((row) => serializeRecord(row as ApiTokenRecord)) });
});

// DELETE /api/tokens/:id — revoke the caller's own token (soft revoke, auditable).
tokens.delete('/:id', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  if (!auth.userId) return c.json({ error: 'Authenticated session has no user identity.' }, 401);

  const id = c.req.param('id');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    return c.json({ error: 'Invalid token id.' }, 400);
  }

  const supabase = await createSupabaseClient(c.env, auth.token);
  const { data, error } = await supabase
    .from('api_tokens')
    .update({ revoked_at: new Date().toISOString() })
    .eq('id', id)
    .eq('user_id', auth.userId)
    .is('revoked_at', null)
    .select('id')
    .maybeSingle();

  if (error) {
    return c.json({ error: 'Failed to revoke API token.' }, 500);
  }
  if (!data) {
    return c.json({ error: 'Token not found or already revoked.' }, 404);
  }

  return c.json({ success: true });
});

// POST /api/tokens/session — explicit exchange: PAT in, short-lived access
// token out. The refresh token never leaves the Worker; callers re-exchange
// per run (or rely on transparent exchange on any Bearer-authenticated route).
tokens.post('/session', async (c) => {
  const rawToken = parseApiTokenValue(c.req.header('Authorization'));
  if (!rawToken) {
    return unauthorizedWithChallenge(c, 'Provide an API token as `Authorization: Bearer spc_…`.');
  }

  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  const requestedWorkspace = body?.workspaceId;
  if (requestedWorkspace !== undefined && (typeof requestedWorkspace !== 'string' || !UUID_RE.test(requestedWorkspace))) {
    return c.json({ error: 'workspaceId must be a UUID.' }, 400);
  }
  const workspaceId = typeof requestedWorkspace === 'string' ? requestedWorkspace : undefined;

  try {
    const session = await exchangeApiTokenForSession(c.env, rawToken, workspaceId ? { workspaceId } : {});
    if (!session) return c.json({ error: 'Unknown, revoked or expired API token.' }, 401);
    const auth = await verifyAuthSession(c.env, session.accessToken);
    if (!auth) return c.json({ error: 'Unknown, revoked or expired API token.' }, 401);
    if (workspaceId && auth.tenantId !== workspaceId) {
      return c.json({ error: 'Active membership in the requested workspace is required.', code: 'workspace_membership_required' }, 403);
    }

    return c.json({
      token_type: 'Bearer',
      access_token: session.accessToken,
      expires_at: new Date(session.expiresAt).toISOString(),
      expires_in: Math.max(0, Math.floor((session.expiresAt - Date.now()) / 1000)),
      ...(workspaceId ? { workspaceId } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('pin-mismatch')) {
      return c.json({ error: 'Active membership in the requested workspace is required.', code: 'workspace_membership_required' }, 403);
    }
    console.error('[api-tokens] session exchange failed:', message);
    return c.json({ error: 'Unknown, revoked or expired API token.' }, 401);
  }
});

export default tokens;
