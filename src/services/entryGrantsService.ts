/**
 * Entry access grants service (Phase D, objects first).
 *
 * Client for the tenant-admin grant CRUD surface
 * (`/api/entries/:entryType/:entryId/grants`). Authorization is enforced
 * server-side (entry_access_grants RLS + the object RPC grant checks); this
 * service only transports the dashboard views.
 */
import { supabase } from '@/lib/supabase';

const API_URL = import.meta.env.VITE_API_URL as string | undefined;

export type EntryType = 'object' | 'page' | 'form' | 'page_schema' | 'llm_spec' | 'product' | 'event';
export type GranteeKind = 'tenant' | 'tenant_role' | 'user' | 'sub_tenant';
export type GrantPermission = 'read' | 'write';

export interface EntryGrant {
  id: string;
  entry_type: EntryType;
  entry_id: string;
  tenant_id: string | null;
  grantee_kind: GranteeKind;
  grantee_tenant_id: string | null;
  grantee_tenant_role: string | null;
  grantee_user_id: string | null;
  grantee_sub_tenant_id: string | null;
  permission: GrantPermission;
  object_policy_id: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

export interface GrantTargets {
  roles: { name: string }[];
  sub_tenants: { id: string; name: string; status: string }[];
}

export interface CreateEntryGrantInput {
  grantee_kind: GranteeKind;
  permission: GrantPermission;
  grantee_tenant_id?: string;
  grantee_tenant_role?: string;
  grantee_user_id?: string;
  grantee_sub_tenant_id?: string;
  object_policy_id?: string;
  expires_at?: string;
}

const getAuthToken = async (): Promise<string | null> => {
  const { data } = await supabase.auth.getSession();
  return data.session?.access_token ?? null;
};

const buildHeaders = async (): Promise<HeadersInit> => {
  const token = await getAuthToken();
  return token
    ? { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    : { 'Content-Type': 'application/json' };
};

const requireApiUrl = (): string => {
  if (!API_URL) throw new Error('API URL is not configured.');
  return API_URL;
};

export const listEntryGrants = async (entryType: EntryType, entryId: string): Promise<EntryGrant[]> => {
  const response = await fetch(
    `${requireApiUrl()}/api/entries/${encodeURIComponent(entryType)}/${encodeURIComponent(entryId)}/grants`,
    { headers: await buildHeaders() },
  );
  const payload = await response.json().catch(() => ({})) as { error?: string; grants?: EntryGrant[] };
  if (!response.ok) throw new Error(payload.error ?? 'Freigaben konnten nicht geladen werden.');
  return payload.grants ?? [];
};

export const getGrantTargets = async (entryType: EntryType, entryId: string): Promise<GrantTargets> => {
  const response = await fetch(
    `${requireApiUrl()}/api/entries/${encodeURIComponent(entryType)}/${encodeURIComponent(entryId)}/grant-targets`,
    { headers: await buildHeaders() },
  );
  const payload = await response.json().catch(() => ({})) as { error?: string } & Partial<GrantTargets>;
  if (!response.ok) throw new Error(payload.error ?? 'Freigabe-Ziele konnten nicht geladen werden.');
  return { roles: payload.roles ?? [], sub_tenants: payload.sub_tenants ?? [] };
};

export const createEntryGrant = async (
  entryType: EntryType,
  entryId: string,
  input: CreateEntryGrantInput,
): Promise<EntryGrant> => {
  const response = await fetch(
    `${requireApiUrl()}/api/entries/${encodeURIComponent(entryType)}/${encodeURIComponent(entryId)}/grants`,
    { method: 'POST', headers: await buildHeaders(), body: JSON.stringify(input) },
  );
  const payload = await response.json().catch(() => ({})) as { error?: string; grant?: EntryGrant };
  if (!response.ok) throw new Error(payload.error ?? 'Die Freigabe konnte nicht erstellt werden.');
  if (!payload.grant) throw new Error('Die Freigabe konnte nicht erstellt werden.');
  return payload.grant;
};

export const revokeEntryGrant = async (grantId: string): Promise<void> => {
  const response = await fetch(`${requireApiUrl()}/api/entry-grants/${encodeURIComponent(grantId)}`, {
    method: 'DELETE',
    headers: await buildHeaders(),
  });
  const payload = await response.json().catch(() => ({})) as { error?: string };
  if (!response.ok) throw new Error(payload.error ?? 'Die Freigabe konnte nicht widerrufen werden.');
};
