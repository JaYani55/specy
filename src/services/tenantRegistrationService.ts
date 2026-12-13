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
import { API_URL } from '@/lib/apiUrl';

/** Display-safe custom field definition (from the link's registration form). */
export interface TenantRegistrationField {
  name: string;
  type: string;
  label: string;
  description?: string;
  placeholder?: string;
  required?: boolean;
  options?: string[];
  allow_custom?: boolean;
}

export interface TenantRegistrationLookup {
  organization_name: string | null;
  inviter_username: string | null;
  registration_fields: TenantRegistrationField[];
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
    `${API_URL}/api/tenant-registration/lookup?token=${encodeURIComponent(token)}`,
  );
  const payload = await response.json().catch(() => ({})) as { error?: string } & TenantRegistrationLookup;
  if (!response.ok) throw new Error(payload.error ?? 'Registrierungs-Link konnte nicht geprüft werden.');
  return payload;
};

export const acceptTenantRegistration = async (
  token: string,
  credentials?: { email: string; username: string; password: string },
  answers?: Record<string, unknown>,
): Promise<TenantRegistrationAcceptSuccess> => {
  const response = await fetch(`${API_URL}/api/tenant-registration/accept`, {
    method: 'POST',
    headers: await bearerHeader(!credentials),
    body: JSON.stringify({
      token,
      ...(credentials ?? {}),
      ...(answers && Object.keys(answers).length ? { answers } : {}),
    }),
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

/**
 * File upload for a custom file-upload field of the link's registration
 * form. Authorization is the registration token itself (persona 2 has no
 * session yet); the endpoint reuses the standard form upload machinery.
 */
export const uploadRegistrationFile = async (
  token: string,
  payload: { file: File; field_name: string; submission_id: string },
): Promise<unknown> => {
  const formData = new FormData();
  formData.append('file', payload.file);
  formData.append('field_name', payload.field_name);
  formData.append('submission_id', payload.submission_id);

  const response = await fetch(
    `${API_URL}/api/tenant-registration/upload?token=${encodeURIComponent(token)}`,
    { method: 'POST', body: formData },
  );
  const data = await response.json().catch(() => ({})) as { error?: string; file?: unknown };
  if (!response.ok) throw new Error(data.error ?? 'Der Datei-Upload ist fehlgeschlagen.');
  return data.file ?? null;
};
