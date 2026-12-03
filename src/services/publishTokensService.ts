import { API_URL } from '@/lib/apiUrl';

/**
 * Frontend publish tokens (RBAC Rework Phase C item 9).
 * Bearer tokens gating public API reads of resources flagged
 * `api_token_required`. Raw values are shown exactly once.
 */

export type PublishSurface = 'pages' | 'objects' | 'forms';

export interface PublishTokenRecord {
  id: string;
  label: string;
  surfaces: PublishSurface[];
  resource_ids: string[] | null;
  prefix: string;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

const getAuthToken = async (): Promise<string | null> => {
  const { data } = await supabaseAuthSession();
  return data;
};

async function supabaseAuthSession(): Promise<{ data: string | null }> {
  const { supabase } = await import('@/lib/supabase');
  const { data } = await supabase.auth.getSession();
  return { data: data.session?.access_token ?? null };
}

const buildHeaders = async (): Promise<HeadersInit> => {
  const token = await getAuthToken();
  return token
    ? { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    : { 'Content-Type': 'application/json' };
};

export const createPublishToken = async (input: {
  label: string;
  surfaces: PublishSurface[];
  resource_ids?: string[] | null;
  expires_at?: string | null;
}): Promise<{ token: string; token_record: PublishTokenRecord }> => {
  if (!API_URL) throw new Error('API URL is not configured.');
  const headers = await buildHeaders();
  const response = await fetch(`${API_URL}/api/publish-tokens`, {
    method: 'POST',
    headers,
    body: JSON.stringify(input),
  });
  const payload = await response.json().catch(() => ({})) as { error?: string; token?: string; token_record?: PublishTokenRecord };
  if (!response.ok || !payload.token_record) throw new Error(payload.error ?? 'Publish-Token konnte nicht erstellt werden.');
  return { token: payload.token ?? '', token_record: payload.token_record };
};

export const listPublishTokens = async (): Promise<PublishTokenRecord[]> => {
  if (!API_URL) throw new Error('API URL is not configured.');
  const headers = await buildHeaders();
  const response = await fetch(`${API_URL}/api/publish-tokens`, { headers });
  const payload = await response.json().catch(() => ({})) as { error?: string; tokens?: PublishTokenRecord[] };
  if (!response.ok) throw new Error(payload.error ?? 'Publish-Tokens konnten nicht geladen werden.');
  return payload.tokens ?? [];
};

export const revokePublishToken = async (id: string): Promise<void> => {
  if (!API_URL) throw new Error('API URL is not configured.');
  const headers = await buildHeaders();
  const response = await fetch(`${API_URL}/api/publish-tokens/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers,
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(payload.error ?? 'Publish-Token konnte nicht widerrufen werden.');
  }
};
