/**
 * API-token (PAT) exchange — bridges self-service PATs onto Supabase Auth.
 *
 * A PAT never carries authorization itself. It is an alias for an existing
 * account: the exchange mints a *genuine* Supabase session for the same
 * user_id, so the custom access-token hook injects `user_roles` / `tenant_id`
 * and RLS behaves identically to a human login.
 *
 * Minting path: admin `generateLink` (magic link) → server-side verify against
 * GoTrue → session JSON. The refresh token never leaves the Worker; callers
 * receive only the short-lived access token (~1 h) and simply re-exchange.
 *
 * Contract: specs/auth/api-tokens.md
 */
import { createSupabaseAdminClient, resolveSecret, type Env } from './supabase';
import { hashApiToken, isApiToken } from './apiTokenCrypto';

export interface MintedSession {
  accessToken: string;
  expiresAt: number; // epoch ms
  userId: string;
  /**
   * Refresh token when GoTrue returned one in the session body/fragment.
   * The PAT exchange path deliberately never surfaces it; the tenant
   * registration S2S acceptance (D20) returns it once so the customer app can
   * establish a durable session for the NEW user.
   */
  refreshToken?: string;
}

interface ApiTokenRow {
  id: string;
  user_id: string;
  revoked_at: string | null;
  expires_at: string | null;
  /** Optional scope pin: the exchange pins tenant claims to this scope. */
  pinned_tenant_id: string | null;
  pinned_sub_tenant_id: string | null;
  /** Optional audience pin (token_audiences narrowing). */
  allowed_aud: string[] | null;
}

// Per-isolate cache of minted sessions, keyed by token hash. Access tokens
// live ~1 h; re-minting costs two admin round-trips, so we cache until shortly
// before expiry. Workers may evict isolates at any time — a cache miss simply
// re-mints, correctness never depends on the cache.
const MINTED_SESSION_CACHE_TTL_MARGIN_MS = 120_000;

const mintedSessionCache = new Map<string, { session: MintedSession; cachedUntil: number }>();

function decodeJwtExpiry(token: string): number {
  try {
    const [, payload] = token.split('.');
    const normalized = payload.replace(/-/g, '+').replace(/_/g, '/');
    const claims = JSON.parse(atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '='))) as { exp?: unknown };
    return typeof claims.exp === 'number' ? claims.exp * 1000 : Date.now() + 3_600_000;
  } catch {
    return Date.now() + 3_600_000;
  }
}

export function isApiTokenValue(value: string | undefined | null): boolean {
  return isApiToken(value);
}

/**
 * Resolve a raw `spc_…` bearer value to an active api_tokens row.
 * Returns null when unknown, revoked, or expired.
 */
async function resolveActiveTokenRow(env: Env, tokenHash: string): Promise<ApiTokenRow | null> {
  const admin = await createSupabaseAdminClient(env);
  const { data, error } = await admin
    .from('api_tokens')
    .select('id, user_id, revoked_at, expires_at, pinned_tenant_id, pinned_sub_tenant_id, allowed_aud')
    .eq('token_hash', tokenHash)
    .maybeSingle();

  if (error || !data) return null;
  const row = data as ApiTokenRow;
  if (row.revoked_at) return null;
  if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) return null;
  return row;
}

async function getAccountEmail(env: Env, userId: string): Promise<string | null> {
  const admin = await createSupabaseAdminClient(env);
  const { data, error } = await admin.auth.admin.getUserById(userId);
  if (error || !data?.user?.email) return null;
  return data.user.email;
}

/**
 * Mint a real Supabase session for the account via the admin magic-link
 * generation + server-side verify flow.
 *
 * GoTrue answers /verify in two flavors depending on version/config:
 *  1. `200` with a JSON session body (preferred), or
 *  2. `3xx` redirect with the session encoded in the URL fragment
 *     (`#access_token=…&expires_in=…`) — the browser-style answer.
 * Both are accepted here. Every failure stage carries a distinct message so
 * `wrangler tail` pinpoint debugging is possible without leaking secrets.
 */
export async function mintSupabaseSession(env: Env, userId: string): Promise<MintedSession> {
  const email = await getAccountEmail(env, userId);
  if (!email) {
    throw new Error('token-exchange/account-email: the linked account has no confirmed email address.');
  }

  const admin = await createSupabaseAdminClient(env);
  const { data: linkData, error: linkError } = await admin.auth.admin.generateLink({
    type: 'magiclink',
    email,
  });
  if (linkError || !linkData?.properties?.hashed_token) {
    const detail = linkError?.message ?? 'missing hashed_token in generateLink response';
    console.error('[api-tokens] generateLink failed:', detail);
    throw new Error(`token-exchange/generate-link: ${detail}`);
  }

  const supabaseUrl = env.SUPABASE_URL.replace(/\/+$/, '');
  const anonKey = await resolveSecret(env.SS_SUPABASE_PUBLISHABLE_KEY, env.SUPABASE_PUBLISHABLE_KEY);
  const verifyResponse = await fetch(
    `${supabaseUrl}/auth/v1/verify?token=${encodeURIComponent(linkData.properties.hashed_token)}&type=magiclink`,
    {
      headers: {
        apikey: anonKey,
        Accept: 'application/json',
      },
      redirect: 'manual',
    },
  );

  const contentType = verifyResponse.headers.get('content-type') ?? '';

  // Flavor 1: JSON session body.
  if (verifyResponse.ok && contentType.includes('application/json')) {
    const session = (await verifyResponse.json()) as { access_token?: unknown; refresh_token?: unknown };
    if (typeof session.access_token === 'string' && session.access_token) {
      return {
        accessToken: session.access_token,
        refreshToken: typeof session.refresh_token === 'string' ? session.refresh_token : undefined,
        expiresAt: decodeJwtExpiry(session.access_token),
        userId,
      };
    }
  }

  // Flavor 2: redirect with tokens in the URL fragment.
  const location = verifyResponse.headers.get('location');
  if (verifyResponse.status >= 300 && verifyResponse.status < 400 && location) {
    const fragment = location.split('#')[1] ?? '';
    const params = new URLSearchParams(fragment);
    const accessToken = params.get('access_token');
    if (accessToken) {
      const refreshToken = params.get('refresh_token') ?? undefined;
      return {
        accessToken,
        refreshToken: refreshToken || undefined,
        expiresAt: decodeJwtExpiry(accessToken),
        userId,
      };
    }
  }

  console.error(
    `[api-tokens] verify returned status=${verifyResponse.status} content-type=${contentType} location=${location ? 'present' : 'absent'}`,
  );
  throw new Error(`token-exchange/verify: auth server answered status=${verifyResponse.status} without a usable session (content-type=${contentType || 'none'}).`);
}

/**
 * Decode the claims of a minted access token (pin verification). The hook is
 * the only claim source, so verifying the MINTED claims against the pin is the
 * race-free way to enforce PAT pinning without mutating the user's interactive
 * workspace state (specs/plans/rbac-rework.md Phase A).
 */
function decodeJwtClaims(token: string): Record<string, unknown> | null {
  try {
    const [, payload] = token.split('.');
    if (!payload) return null;
    const normalized = payload.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    return JSON.parse(atob(padded)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Write the short-lived mint intent consumed by hook v2 (DELETE … RETURNING).
 * The intent is a SCOPE HINT, not authority: the hook re-verifies an ACTIVE
 * membership on the pinned scope — a suspended/removed member mints no tenant
 * claims and the exchange is rejected by pin verification below.
 */
async function writeMintIntent(
  env: Env,
  row: ApiTokenRow,
): Promise<void> {
  if (!row.pinned_tenant_id && !row.allowed_aud) return;
  const admin = await createSupabaseAdminClient(env);
  const { error } = await admin
    .from('api_token_mint_intents')
    .upsert(
      {
        user_id: row.user_id,
        tenant_id: row.pinned_tenant_id,
        sub_tenant_id: row.pinned_sub_tenant_id,
        allowed_audiences: row.allowed_aud,
        expires_at: new Date(Date.now() + 120_000).toISOString(),
      },
      { onConflict: 'user_id' },
    );
  if (error) {
    // Fail-closed: a pinned exchange MUST NOT proceed unpinned (the minted
    // claims could exceed the pin). Unpinned tokens are unaffected.
    throw new Error(`token-exchange/mint-intent: ${error.message}`);
  }
}

/**
 * Verify the minted session's tenant claims against the PAT's pins.
 * Mismatch → 401 `token-exchange/pin-mismatch` at the route layer (throwing
 * here surfaces as a failed exchange).
 */
function verifyPin(row: ApiTokenRow, accessToken: string): void {
  if (!row.pinned_tenant_id && !row.pinned_sub_tenant_id) return;
  const claims = decodeJwtClaims(accessToken);
  if (!claims) {
    throw new Error('token-exchange/pin-mismatch: minted token claims are unreadable.');
  }
  const mintedTenant = typeof claims.tenant_id === 'string' ? claims.tenant_id : null;
  const mintedSubTenant = typeof claims.sub_tenant_id === 'string' ? claims.sub_tenant_id : null;
  if (row.pinned_tenant_id && mintedTenant !== row.pinned_tenant_id) {
    throw new Error('token-exchange/pin-mismatch: the pinned workspace is not held by this account (or the membership is not active).');
  }
  if ((row.pinned_sub_tenant_id ?? null) !== (mintedSubTenant ?? null)) {
    throw new Error('token-exchange/pin-mismatch: the pinned sub-tenant scope does not match the minted claims.');
  }
}

async function touchLastUsed(env: Env, tokenId: string): Promise<void> {
  try {
    const admin = await createSupabaseAdminClient(env);
    await admin
      .from('api_tokens')
      .update({ last_used_at: new Date().toISOString() })
      .eq('id', tokenId);
  } catch {
    // Best-effort attribution only — never fail the exchange over it.
  }
}

/**
 * Exchange a raw PAT for a cached/minted Supabase session.
 * Returns null when the token is unknown/revoked/expired.
 * Throws with a descriptive message on minting infrastructure failures.
 */
export interface PatExchangeOptions {
  /** Explicit root workspace requested by CI. Existing PAT pins cannot be widened. */
  workspaceId?: string;
}

export async function exchangeApiTokenForSession(
  env: Env,
  rawToken: string,
  options: PatExchangeOptions = {},
): Promise<MintedSession | null> {
  if (!isApiToken(rawToken)) return null;

  const tokenHash = await hashApiToken(rawToken);
  const cacheKey = `${tokenHash}:${options.workspaceId ?? 'default'}`;
  const cached = mintedSessionCache.get(cacheKey);
  if (cached && cached.cachedUntil > Date.now()) {
    return cached.session;
  }

  const row = await resolveActiveTokenRow(env, tokenHash);
  if (!row) return null;
  if (options.workspaceId && row.pinned_tenant_id && row.pinned_tenant_id !== options.workspaceId) {
    throw new Error('token-exchange/pin-mismatch: the requested workspace exceeds the PAT pin.');
  }
  if (options.workspaceId && row.pinned_sub_tenant_id) {
    throw new Error('token-exchange/pin-mismatch: a sub-tenant PAT pin cannot be switched to a root workspace.');
  }

  const exchangeRow: ApiTokenRow = options.workspaceId
    ? { ...row, pinned_tenant_id: options.workspaceId, pinned_sub_tenant_id: null }
    : row;

  // PAT pinning: write the mint intent BEFORE the GoTrue magic-link exchange —
  // the hook is the only claim source, so this is the only race-free way to
  // pin without mutating interactive workspace state.
  await writeMintIntent(env, exchangeRow);

  const session = await mintSupabaseSession(env, exchangeRow.user_id);
  verifyPin(exchangeRow, session.accessToken);
  void touchLastUsed(env, row.id);

  mintedSessionCache.set(cacheKey, {
    session,
    cachedUntil: Math.min(session.expiresAt - MINTED_SESSION_CACHE_TTL_MARGIN_MS, Date.now() + 3_600_000),
  });

  return session;
}
