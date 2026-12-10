/**
 * Tenant registration link lookup/acceptance (Chunk 1.5 Phase B).
 *
 * The /register/:token page is public. Persona semantics live server-side:
 * an existing session bearer takes the persona-1 (existing user) path — the
 * already-member path is idempotent — while a credentials payload takes the
 * persona-2 (new account) path. A structured `account_exists` code tells the
 * caller to switch to login + re-accept.
 */
import { supabase } from '@/lib/supabase';

const API_URL = import.meta.env.VITE_API_URL as string | undefined;

export interface TenantRegistrationLookup {
  organization_name: string | null;
  label: string;
  mode: 'fixed' | 'per_registration';
  tenant_roles: string[];
  expires_at: string | null;
  remaining_uses: number | null;
  active: boolean;
  state_reason: 'revoked' | 'expired' | 'exhausted' | null;
}

export interface TenantRegistrationAcceptSuccess {
  success: true;
  idempotent?: boolean;
  membership?: {
    tenant_id: string;
    sub_tenant_id: string | null;
    tenant_roles: string[];
    status: string;
  };
}

const requireApiUrl = (): string => {
  if (!API_URL) throw new Error('API URL is not configured.');
  return API_URL;
};

const bearerHeader = async (includeIfPresent: boolean): Promise<HeadersInit> => {
  if (!includeIfPresent) return { 'Content-Type': 'application/json' };
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  return token
    ? { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    : { 'Content-Type': 'application/json' };
};

export const lookupTenantRegistration = async (token: string): Promise<TenantRegistrationLookup> => {
  const response = await fetch(
    `${requireApiUrl()}/api/tenant-registration/lookup?token=${encodeURIComponent(token)}`,
  );
  const payload = await response.json().catch(() => ({})) as { error?: string } & TenantRegistrationLookup;
  if (!response.ok) throw new Error(payload.error ?? 'Registrierungs-Link konnte nicht geprüft werden.');
  return payload;
};

export const acceptTenantRegistration = async (
  token: string,
  credentials?: { email: string; username: string; password: string },
): Promise<TenantRegistrationAcceptSuccess> => {
  const response = await fetch(`${requireApiUrl()}/api/tenant-registration/accept`, {
    method: 'POST',
    headers: await bearerHeader(!credentials),
    body: JSON.stringify(credentials ? { token, ...credentials } : { token }),
  });
  const payload = await response.json().catch(() => ({})) as {
    error?: string;
    code?: string;
  } & TenantRegistrationAcceptSuccess;
  if (!response.ok) {
    const error = new Error(payload.error ?? 'Die Anmeldung ist fehlgeschlagen.') as Error & { code?: string };
    error.code = payload.code;
    throw error;
  }
  return { success: true, idempotent: payload.idempotent, membership: payload.membership };
};
