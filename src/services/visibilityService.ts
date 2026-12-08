import { supabase } from '../lib/supabase';
import { API_URL } from '@/lib/apiUrl';

// ─── Types ───────────────────────────────────────────────────────────

export type VisibilityEntityType =
  | 'page'
  | 'page_schema'
  | 'form'
  | 'object'
  | 'product'
  | 'event'
  | 'llm_spec';

export interface VisibilityAudience {
  key:
    | 'owner'
    | 'workspace'
    | 'system_users'
    | 'public_web'
    | 'public_share'
    | 'public_api'
    | 'public_token'
    | 'public_delivery'
    | 'none';
  label: string;
  hint?: string;
}

export interface VisibilityResult {
  entity: {
    type: VisibilityEntityType;
    id: string;
    name: string | null;
    systemOwned: boolean;
  };
  audiences: VisibilityAudience[];
}

const getAuthToken = async (): Promise<string | null> => {
  const { data } = await supabase.auth.getSession();
  return data.session?.access_token ?? null;
};

/**
 * Resolves the "who can view" audience list for an entity. Returns null when
 * the entity does not exist or the caller cannot see it (404) — the panel
 * renders nothing in that case.
 */
export const fetchEntityVisibility = async (
  type: VisibilityEntityType,
  id: string,
): Promise<VisibilityResult | null> => {
  const token = await getAuthToken();
  const response = await fetch(`${API_URL}/api/visibility/${type}/${id}`, {
    headers: token
      ? { Authorization: `Bearer ${token}`, Accept: 'application/json' }
      : { Accept: 'application/json' },
  });
  if (!response.ok) {
    return null;
  }
  return (await response.json()) as VisibilityResult;
};
