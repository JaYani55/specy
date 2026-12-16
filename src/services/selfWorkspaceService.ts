/**
 * Self-service workspace creation + onboarding state (Chunk 1.6 Phase C,
 * specs/plans/sub-workspace-lifecycle-and-organization-onboarding.md §3.4/§3.5).
 */
import { API_URL } from '@/lib/apiUrl';
import { supabase } from '@/lib/supabase';

export interface WorkspaceState {
  hasActiveMembership: boolean;
  orphanedActiveTenant: boolean;
  personalWorkspaceId: string | null;
  allowIndependentWorkspace: boolean;
  createdWorkspaces: number;
  maxWorkspaces: number;
  canCreate: boolean;
  /** Chunk 1.7 (§2.4/D41): every active sub-tenant membership (cross-tenant). */
  subTenantMemberships?: SubTenantMembershipView[];
  hasSubTenantMemberships?: boolean;
}

export interface SubTenantMembershipView {
  tenant_id: string;
  tenant_name: string | null;
  sub_tenant_id: string;
  sub_tenant_name: string | null;
  created_at: string;
}

export interface SelfWorkspace {
  id: string;
  name: string;
  slug: string;
}

const getAuthToken = async (): Promise<string | null> => {
  const { data } = await supabase.auth.getSession();
  return data.session?.access_token ?? null;
};

const buildApiHeaders = async (): Promise<HeadersInit> => {
  const token = await getAuthToken();
  return token
    ? { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' }
    : { 'Content-Type': 'application/json', Accept: 'application/json' };
};

const parseError = async (response: Response, fallback: string): Promise<Error> => {
  const payload = await response.json().catch(() => null) as { error?: string } | null;
  return new Error(payload?.error || fallback);
};

export const fetchWorkspaceState = async (): Promise<WorkspaceState> => {
  const response = await fetch(`${API_URL}/api/workspace-state`, {
    headers: await buildApiHeaders(),
  });
  if (!response.ok) {
    throw await parseError(response, 'Arbeitsbereich-Status konnte nicht geladen werden.');
  }
  return await response.json() as WorkspaceState;
};

/**
 * Chunk 1.7 (CI-38): switches the FULL membership pair atomically —
 * (active_tenant_id, active_sub_tenant_id). A NULL sub-tenant id targets the
 * workspace root and resets the sub-tenant pointer. Caller must force
 * supabase.auth.refreshSession() afterwards (claims change at next mint).
 */
export const switchActiveMembership = async (
  tenantId: string,
  subTenantId: string | null,
): Promise<void> => {
  const token = await getAuthToken();
  const response = await fetch(`${API_URL}/api/workspace-state/switch`, {
    method: 'POST',
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ tenantId, subTenantId }),
  });
  if (!response.ok) {
    throw await parseError(response, 'Der Arbeitsbereich konnte nicht gewechselt werden.');
  }
};

export const createSelfWorkspace = async (name: string): Promise<SelfWorkspace> => {
  const response = await fetch(`${API_URL}/api/tenants/self`, {
    method: 'POST',
    headers: await buildApiHeaders(),
    body: JSON.stringify({ name }),
  });
  if (!response.ok) {
    throw await parseError(response, 'Der Arbeitsbereich konnte nicht erstellt werden.');
  }
  const payload = await response.json() as { tenant: SelfWorkspace };
  return payload.tenant;
};

/** Super-admin option: per-user gate for self-service workspace creation (D26). */
export const updateIndependentWorkspacePermission = async (
  userId: string,
  allow: boolean,
): Promise<void> => {
  const response = await fetch(`${API_URL}/api/accounts/${userId}/independent-workspace`, {
    method: 'PATCH',
    headers: await buildApiHeaders(),
    body: JSON.stringify({ allowIndependentWorkspace: allow }),
  });
  if (!response.ok) {
    throw await parseError(response, 'Die Option konnte nicht gespeichert werden.');
  }
};
