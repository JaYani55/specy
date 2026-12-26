import { API_URL } from '@/lib/apiUrl';
import { supabase } from '@/lib/supabase';

export type BindingKind = 'sql' | 'kv' | 'blob' | 'secret' | 'http_service' | 'domain';
export type BindingStatus = 'pending' | 'ready' | 'degraded' | 'auth_error' | 'detached' | 'error';
export type ProviderHealthStatus = 'unknown' | 'active' | 'unconfigured' | 'auth_error' | 'degraded';

export interface ProviderHealth {
  providerKey: string;
  displayName: string;
  pluginId: string;
  ownership: 'core' | 'plugin';
  supportedKinds: BindingKind[];
  status: ProviderHealthStatus;
  summary: string;
  details?: Record<string, string>;
  checkedAt: string;
}

export interface BindingProviderOverview {
  providerKey: string;
  displayName: string;
  pluginId: string;
  ownership: 'core' | 'plugin';
  supportedKinds: BindingKind[];
  health: ProviderHealth;
  inventoryError: boolean;
}

export interface DeployTargetProviderOverview {
  targetKey: string;
  displayName: string;
  pluginId: string;
  ownership: 'core' | 'plugin';
  supportedBindingProviders: string[] | null;
}

export interface BindingOverview {
  counts: {
    total: number;
    pending: number;
    ready: number;
    degraded: number;
    auth_error: number;
    detached: number;
    error: number;
    unregisteredProvider: number;
    unboundResources: number;
  };
  registryErrors: string[];
  providers: BindingProviderOverview[];
  deployTargetProviders: DeployTargetProviderOverview[];
}

export interface AdminBindingRow {
  id: string;
  tenantId: string;
  projectKey: string;
  projectLabel: string;
  handle: string;
  kind: BindingKind;
  providerKey: string;
  resourceSharing: 'shared' | 'exclusive';
  status: BindingStatus;
  statusMessage: string | null;
  lastCheckedAt: string | null;
  lastVerifiedAt: string | null;
  hasSecretRef: boolean;
  createdAt: string;
  updatedAt: string;
  resourceLabel: string;
  externalIdPreview?: string;
  providerRegistered: boolean;
}

export type AdminBindingMutationRow = Omit<AdminBindingRow, 'projectLabel' | 'resourceLabel' | 'providerRegistered'>
  & Partial<Pick<AdminBindingRow, 'projectLabel' | 'resourceLabel' | 'providerRegistered'>>;

export interface AdminDeployTargetRow {
  id: string;
  tenantId: string;
  projectKey: string;
  projectLabel: string;
  deployTargetKey: string;
  targetLabel: string;
  isDefault: boolean;
  status: 'pending' | 'ready' | 'error' | 'disabled';
  lastDeployedAt: string | null;
  createdAt: string;
  updatedAt: string;
  providerRegistered: boolean;
  statusMessage: string | null;
}

export interface BindingListFilter {
  tenantId?: string;
  providerKey?: string;
  kind?: BindingKind;
  status?: BindingStatus;
  search?: string;
  limit?: number;
  offset?: number;
}

async function headers(json = false): Promise<Headers> {
  const result = new Headers({ Accept: 'application/json' });
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (token) result.set('Authorization', `Bearer ${token}`);
  if (json) result.set('Content-Type', 'application/json');
  return result;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${API_URL}${path}`, {
    ...init,
    headers: await headers(init.body !== undefined),
  });
  const payload = await response.json().catch(() => null) as ({ error?: string; code?: string } & T) | null;
  if (!response.ok) throw new Error(payload?.error ?? `HTTP ${response.status}`);
  return payload as T;
}

function query(filter: BindingListFilter): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filter)) {
    if (value !== undefined && value !== '') params.set(key, String(value));
  }
  const result = params.toString();
  return result ? `?${result}` : '';
}

export async function getBindingOverview(): Promise<BindingOverview> {
  return request<BindingOverview>('/api/admin/bindings/overview');
}

export async function checkBindingProvider(providerKey: string): Promise<{ health: ProviderHealth }> {
  return request<{ health: ProviderHealth }>(`/api/admin/bindings/providers/${encodeURIComponent(providerKey)}/check`, { method: 'POST' });
}

export async function recoverBindingProvider(providerKey: string): Promise<{ health: ProviderHealth; recovery: unknown }> {
  return request<{ health: ProviderHealth; recovery: unknown }>(`/api/admin/bindings/providers/${encodeURIComponent(providerKey)}/recover`, { method: 'POST' });
}

export async function listAdminBindings(filter: BindingListFilter = {}): Promise<{ total: number; rows: AdminBindingRow[]; registryErrors: string[] }> {
  return request<{ total: number; rows: AdminBindingRow[]; registryErrors: string[] }>(`/api/admin/bindings/list${query(filter)}`);
}

export async function verifyAdminBinding(bindingId: string): Promise<{ binding: AdminBindingMutationRow }> {
  return request<{ binding: AdminBindingMutationRow }>(`/api/admin/bindings/${encodeURIComponent(bindingId)}/verify`, { method: 'POST' });
}

export async function detachAdminBinding(bindingId: string, reason: string): Promise<{ binding: AdminBindingMutationRow }> {
  return request<{ binding: AdminBindingMutationRow }>(`/api/admin/bindings/${encodeURIComponent(bindingId)}/detach`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  });
}

export async function listAdminDeployTargets(filter: BindingListFilter = {}): Promise<{ total: number; rows: AdminDeployTargetRow[]; registryErrors: string[] }> {
  return request<{ total: number; rows: AdminDeployTargetRow[]; registryErrors: string[] }>(`/api/admin/bindings/deploy-targets${query(filter)}`);
}
