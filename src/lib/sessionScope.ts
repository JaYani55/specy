/**
 * Session-scope helpers (Chunk 1.7): reads the top-level tenant claims from
 * the current access token. Keyed on the CLAIM (authoritative), not the
 * audience — legacy tokens minted before the `specy-console` audience cutover
 * may still carry the stale audience while the `sub_tenant_id` claim is truth
 * (same tolerance pattern as the RBAC rework's `legacyClaims` cutoff).
 */
import { supabase } from '@/lib/supabase';

export interface SessionScopeClaims {
  tenantId: string | null;
  subTenantId: string | null;
  audiences: string[];
}

export async function readSessionScope(): Promise<SessionScopeClaims> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) return { tenantId: null, subTenantId: null, audiences: [] };

  try {
    const [, payload] = token.split('.');
    if (!payload) return { tenantId: null, subTenantId: null, audiences: [] };
    const normalized = payload.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    const claims = JSON.parse(atob(padded)) as {
      tenant_id?: unknown;
      sub_tenant_id?: unknown;
      token_audiences?: unknown;
    };
    const asId = (value: unknown): string | null =>
      typeof value === 'string' && value.length > 0 ? value : null;
    return {
      tenantId: asId(claims.tenant_id),
      subTenantId: asId(claims.sub_tenant_id),
      audiences: Array.isArray(claims.token_audiences)
        ? claims.token_audiences.filter((a): a is string => typeof a === 'string')
        : [],
    };
  } catch {
    return { tenantId: null, subTenantId: null, audiences: [] };
  }
}

/**
 * True when the ACTIVE membership of the current session is sub-tenant-scoped
 * (an SSO identity — the console renders the onboarding workspace-overview
 * instead of the app shell). Keyed on the claim pair, never on the account:
 * a root membership elsewhere means full console.
 */
export function isSubTenantScopedScope(claims: SessionScopeClaims): boolean {
  return claims.subTenantId !== null;
}
