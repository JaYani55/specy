import type { Context } from 'hono';
import { createSupabaseClient, type Env } from './supabase';
import { getPublicUrlConfig } from './systemConfig';
import { exchangeApiTokenForSession, isApiTokenValue } from './apiTokens';

export type AppRole = 'user' | 'admin' | 'super-admin';

/**
 * Entitled-surface audiences (top-level `token_audiences` claim — the standard
 * `aud` claim stays `authenticated` and is never overridden; K2 in
 * specs/plans/rbac-rework.md).
 */
export type TokenAudience =
  | 'specy-console'
  | 'specy-mcp'
  | 'specy-objects-do'
  | 'specy-customer-app';

export const ALL_TOKEN_AUDIENCES: TokenAudience[] = [
  'specy-console',
  'specy-mcp',
  'specy-objects-do',
  'specy-customer-app',
];

interface JwtPayload {
  sub?: unknown;
  user_roles?: unknown;
  is_agent?: unknown;
  tenant_id?: unknown;
  sub_tenant_id?: unknown;
  tenant_roles?: unknown;
  is_tenant_admin?: unknown;
  token_audiences?: unknown;
  [key: string]: unknown;
}

export interface VerifiedAuthSession {
  token: string;
  roles: string[];
  userId: string | null;
  isAgent: boolean;
  tenantId: string | null;
  /** Sub-tenant scope from hook v2 (null = staff/root wildcard scope). */
  subTenantId: string | null;
  /** Workspace-scoped roles from hook v2. */
  tenantRoles: string[];
  /** Derived from the active membership row (hook v2). */
  isTenantAdmin: boolean;
  /** Entitled surfaces (token_audiences); empty for legacy tokens. */
  audiences: TokenAudience[];
  /**
   * True when the token was minted before hook v2 and lacks the new claims.
   * Guards treat legacy tokens tolerantly (staff/root, no tenant roles) until
   * the documented cutoff date — then strict.
   */
  legacyClaims: boolean;
  claims: JwtPayload;
  /**
   * True when the caller authenticated with an API token (PAT) that was
   * transparently exchanged for a Supabase session. Used to keep PAT-minted
   * sessions from minting further PATs (no token chaining).
   */
  viaApiToken?: boolean;
}

const ROLE_ORDER: AppRole[] = ['user', 'admin', 'super-admin'];

/**
 * Sub-Tenancy Rework 2 (Chunk 1.7): a sub-tenant-scoped session is an SSO
 * identity — its active membership lives in a sub-workspace scope
 * (sub_tenant_id claim present), so the console renders the onboarding
 * workspace-overview instead of the app shell. Keyed on the CLAIM
 * (authoritative) rather than the audience: legacy tokens minted before the
 * audience cutover may still carry a stale `specy-console` — the claim pair
 * is the truth (same tolerance pattern as the RBAC rework's `legacyClaims`).
 */
export function isSubTenantScopedSession(session: VerifiedAuthSession): boolean {
  return session.subTenantId !== null;
}

export function parseBearerToken(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const match = value.match(/^Bearer\s+(.+)$/i);
  return match?.[1];
}

function decodeJwtPayload(token: string): JwtPayload | null {
  try {
    const [, payload] = token.split('.');
    if (!payload) return null;
    const normalized = payload.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    return JSON.parse(atob(padded)) as JwtPayload;
  } catch {
    return null;
  }
}

function normalizeRoles(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string');
}

function normalizeAudiences(value: unknown): TokenAudience[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is TokenAudience =>
    typeof entry === 'string' && (ALL_TOKEN_AUDIENCES as string[]).includes(entry),
  );
}

export function getRolesFromToken(token: string): string[] {
  const payload = decodeJwtPayload(token);
  return normalizeRoles(payload?.user_roles);
}

function normalizeUserId(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function hasRequiredRole(userRoles: string[], requiredRole: AppRole): boolean {
  const normalizedRoles = new Set<string>(userRoles.map((role) => role === 'staff' ? 'user' : role));
  const minimumRank = ROLE_ORDER.indexOf(requiredRole);

  return ROLE_ORDER.some((role, index) => index >= minimumRank && normalizedRoles.has(role));
}

function hasAnyJwtRole(userRoles: string[], requiredRoles: string[]): boolean {
  const normalizedRoles = new Set<string>(userRoles.map((role) => role === 'staff' ? 'user' : role));
  return requiredRoles.some((role) => normalizedRoles.has(role));
}

export async function verifyAuthSession(env: Env, token: string): Promise<VerifiedAuthSession | null> {
  // API tokens (PATs) are exchanged transparently for a real Supabase session
  // so RLS and the access-token claims hook apply unchanged.
  let effectiveToken = token;
  let viaApiToken = false;
  if (isApiTokenValue(token)) {
    let session: Awaited<ReturnType<typeof exchangeApiTokenForSession>>;
    try {
      session = await exchangeApiTokenForSession(env, token);
    } catch (error) {
      // Minting infrastructure failure (auth server unreachable, unexpected
      // GoTrue response …) — log the precise stage and answer 401 instead of
      // surfacing an opaque 500.
      console.error('[api-tokens] exchange failed:', error instanceof Error ? error.message : error);
      return null;
    }
    if (!session) {
      return null;
    }
    effectiveToken = session.accessToken;
    viaApiToken = true;
  }

  const supabase = await createSupabaseClient(env, effectiveToken);
  const { data, error } = await supabase.auth.getClaims(effectiveToken);

  if (error || !data) {
    return null;
  }

  const claims = data.claims as JwtPayload;
  const roles = normalizeRoles(claims.user_roles);
  const audiences = normalizeAudiences(claims.token_audiences);
  // Legacy window: tokens minted before hook v2 (202612010002) carry neither
  // token_audiences nor the tenant-scope claims. Tolerated until cutoff.
  const legacyClaims = !Array.isArray(claims.token_audiences);

  return {
    token: effectiveToken,
    roles,
    userId: normalizeUserId(claims.sub),
    // is_agent is injected by custom_access_token_hook; fall back to the role
    // list so legacy tokens minted before the OAuth claims migration still work.
    isAgent: claims.is_agent === true || roles.includes('agent'),
    tenantId: normalizeUserId(claims.tenant_id),
    subTenantId: normalizeUserId(claims.sub_tenant_id),
    tenantRoles: normalizeRoles(claims.tenant_roles),
    isTenantAdmin: claims.is_tenant_admin === true,
    audiences,
    legacyClaims,
    claims,
    viaApiToken,
  };
}

/**
 * Build a 401 response carrying an RFC 9728 WWW-Authenticate challenge so MCP
 * clients can discover the OAuth 2.1 authorization server and start the
 * Authorization Code + PKCE flow.
 */
export function unauthorizedWithChallenge(
  c: Context<{ Bindings: Env }>,
  message: string,
): Promise<Response> {
  const requestOrigin = new URL(c.req.url).origin;
  return getPublicUrlConfig(c.env, requestOrigin).then(({ publicUrl }) => c.json({ error: message }, 401, {
    'WWW-Authenticate': `Bearer resource_metadata="${publicUrl}/.well-known/oauth-protected-resource"`,
  }));
}

export async function requireAppRole(
  c: Context<{ Bindings: Env }>,
  requiredRole: AppRole,
): Promise<VerifiedAuthSession | Response> {
  const token = parseBearerToken(c.req.header('Authorization'));
  if (!token) {
    return unauthorizedWithChallenge(c, 'Authentication required.');
  }

  const auth = await verifyAuthSession(c.env, token);

  if (!auth) {
    return unauthorizedWithChallenge(c, 'Invalid or expired session.');
  }

  if (!hasRequiredRole(auth.roles, requiredRole)) {
    return c.json({ error: 'Insufficient permissions.' }, 403);
  }

  return auth;
}

export async function requireAnyJwtRole(
  c: Context<{ Bindings: Env }>,
  requiredRoles: string[],
): Promise<VerifiedAuthSession | Response> {
  const token = parseBearerToken(c.req.header('Authorization'));
  if (!token) {
    return unauthorizedWithChallenge(c, 'Authentication required.');
  }

  const auth = await verifyAuthSession(c.env, token);

  if (!auth) {
    return unauthorizedWithChallenge(c, 'Invalid or expired session.');
  }

  if (!hasAnyJwtRole(auth.roles, requiredRoles)) {
    return c.json({ error: 'Insufficient permissions.' }, 403);
  }

  return auth;
}

export async function requireAuthSession(
  c: Context<{ Bindings: Env }>,
): Promise<VerifiedAuthSession | Response> {
  const token = parseBearerToken(c.req.header('Authorization'));
  if (!token) {
    return unauthorizedWithChallenge(c, 'Authentication required.');
  }

  const auth = await verifyAuthSession(c.env, token);

  if (!auth) {
    return unauthorizedWithChallenge(c, 'Invalid or expired session.');
  }

  return auth;
}

/**
 * Audience enforcement (Phase A): the route requires the caller's
 * `token_audiences` claim to contain the given surface. Legacy tokens (no
 * token_audiences) pass until the cutoff date; strict mode then rejects them.
 */
export async function requireAudience(
  c: Context<{ Bindings: Env }>,
  requiredAud: TokenAudience,
): Promise<VerifiedAuthSession | Response> {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;

  if (!auth.legacyClaims && !auth.audiences.includes(requiredAud)) {
    return c.json({ error: 'Insufficient permissions.' }, 403);
  }

  return auth;
}

/**
 * Plugin interop guards (Phase C item 10): plugins use these instead of raw
 * role literals so the membership model is enforced uniformly.
 */
export async function requireTenantMember(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
): Promise<VerifiedAuthSession | Response> {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;

  if (auth.tenantId !== tenantId) {
    return c.json({ error: 'Insufficient permissions.' }, 403);
  }

  return auth;
}

export async function requireTenantRole(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  requiredRoles: string[],
): Promise<VerifiedAuthSession | Response> {
  const auth = await requireTenantMember(c, tenantId);
  if (auth instanceof Response) return auth;

  const effective = auth.isTenantAdmin || requiredRoles.some((role) => auth.tenantRoles.includes(role));
  if (!effective && !auth.legacyClaims) {
    return c.json({ error: 'Insufficient permissions.' }, 403);
  }

  return auth;
}

export async function getOptionalAuthSession(
  c: Context<{ Bindings: Env }>,
): Promise<VerifiedAuthSession | null | Response> {
  const token = parseBearerToken(c.req.header('Authorization'));
  if (!token) {
    return null;
  }

  const auth = await verifyAuthSession(c.env, token);

  if (!auth) {
    return unauthorizedWithChallenge(c, 'Invalid or expired session.');
  }

  return auth;
}