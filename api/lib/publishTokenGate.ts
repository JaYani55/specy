/**
 * Frontend publish tokens — Worker-side validation path (RBAC Rework Phase C
 * item 9). Opt-in bearer gating for published content: `api_token_required`
 * defaults to false everywhere; with the flag off, nothing here executes and
 * public reads behave exactly as before (CI-9 legacy non-regression).
 *
 * The gate is READ-ONLY: public form submission endpoints (POST …/answers
 * variants) are never token-gated.
 *
 * Validation path: Worker-side SHA-256 lookup (reuses apiTokenCrypto); on
 * match, the caller queries strictly filtered by the token's
 * (tenant_id, surface, resource scope) — a documented, audit-logged admin
 * client exception (K7).
 *
 * Pure helpers (parse/scope check) live in `./publishToken` so they stay
 * testable without the Workers runtime.
 */
import { createSupabaseAdminClient, type Env } from './supabase';
import { hashApiToken } from './apiTokenCrypto';
import {
  parsePublishToken,
  publishTokenGrants,
  type PublishGateResource,
  type PublishTokenClaims,
} from './publishToken';

export { parsePublishToken };
export type { PublishGateResource, PublishTokenClaims };

/**
 * Validate a publish token against the stored hashes. Returns the token's
 * claims when valid for the requested tenant/surface/resource, else null.
 */
export async function validatePublishToken(
  env: Env,
  rawToken: string,
  resource: PublishGateResource,
): Promise<PublishTokenClaims | null> {
  const tokenHash = await hashApiToken(rawToken);
  const admin = await createSupabaseAdminClient(env);
  const { data, error } = await admin
    .from('frontend_publish_tokens')
    .select('id, tenant_id, surfaces, resource_ids, revoked_at, expires_at')
    .eq('token_hash', tokenHash)
    .maybeSingle();

  if (error || !data) return null;
  const row = data as {
    id: string;
    tenant_id: string;
    surfaces: string[];
    resource_ids: string[] | null;
    revoked_at: string | null;
    expires_at: string | null;
  };

  if (!publishTokenGrants(row, resource)) return null;

  return { id: row.id, tenant_id: row.tenant_id, surfaces: row.surfaces, resource_ids: row.resource_ids };
}

export type PublishGateResult =
  | { ok: true; token: PublishTokenClaims | null }
  | { ok: false; status: 401; error: string };

/**
 * Centralized gate check for public READ routes (objects/schemas/forms).
 *
 * - Flag off → openly retrievable (publish = explicitly open API); the response
 *   is byte-identical to the pre-feature behavior (CI-9).
 * - Flag on → a matching `Authorization: Bearer fpt_…` publish token is
 *   required; anything else answers 401.
 */
export async function enforcePublishTokenGate(
  env: Env,
  authorizationHeader: string | undefined,
  resource: PublishGateResource,
): Promise<PublishGateResult> {
  if (!resource.apiTokenRequired) {
    return { ok: true, token: null };
  }

  const rawToken = parsePublishToken(authorizationHeader);
  if (!rawToken) {
    return { ok: false, status: 401, error: 'This resource requires a publish token (Authorization: Bearer fpt_…).' };
  }

  const claims = await validatePublishToken(env, rawToken, resource);
  if (!claims) {
    return { ok: false, status: 401, error: 'Publish token is invalid, expired, revoked, or not valid for this resource.' };
  }

  return { ok: true, token: claims };
}
