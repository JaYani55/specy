import { API_URL } from '@/lib/apiUrl';
import { supabase } from '@/lib/supabase';

interface ErrorResponse {
  error?: string;
}

export type CoreHookScope = 'ui' | 'api';
export type CoreHookKind = 'transform' | 'observer' | 'slot' | 'action';
export type CoreHookStatus = 'wired' | 'unwired' | 'declared';
export type CoreHookRuntimeTier = 'build_time' | 'tier1_slot' | 'tier1_action' | 'tier2_bridge';

export interface CoreHookRecord {
  target: string;
  scope: CoreHookScope;
  kind: CoreHookKind;
  status: CoreHookStatus;
  description: string;
  dispatchPoint: string;
  contextType: string | null;
  sourceFile: string;
  provider: string;
  runtimeTiers: CoreHookRuntimeTier[];
  contractVersion: string;
  contractSchema: Record<string, unknown> | null;
  requiredEntitlement: string | null;
  deprecatedSince: string | null;
  updatedAt: string;
}

async function parseError(res: Response): Promise<Error> {
  const err = await res.json().catch(() => ({ error: 'Unknown error' })) as ErrorResponse;
  return new Error(err.error ?? `HTTP ${res.status}`);
}

async function createAuthenticatedHeaders(base: Record<string, string> = {}): Promise<Record<string, string>> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  return {
    ...base,
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

/** Loads the core hook target registry (public.core_hooks, super-admin only). */
export async function getCoreHooks(): Promise<CoreHookRecord[]> {
  const res = await fetch(`${API_URL}/api/core-hooks`, {
    headers: await createAuthenticatedHeaders({ Accept: 'application/json' }),
  });
  if (!res.ok) throw await parseError(res);
  const data = await res.json() as { hooks: CoreHookRecord[] };
  return data.hooks ?? [];
}
