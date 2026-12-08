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

export type VisibilityLookupStatus = 'ok' | 'forbidden' | 'unavailable';

export interface VisibilityLookup {
  status: VisibilityLookupStatus;
  data: VisibilityResult | null;
}

/**
 * Resolves the "who can view" audience list for an entity.
 *
 * - 'ok' — audiences resolved
 * - 'forbidden' — the entity does not exist or the caller cannot see it
 *   (404; the panel renders nothing — no leak, no clutter)
 * - 'unavailable' — API/network failure; the panel shows a hint instead of
 *   silently disappearing
 */
export const fetchEntityVisibility = async (
  type: VisibilityEntityType,
  id: string,
): Promise<VisibilityLookup> => {
  const token = await getAuthToken();
  let response: Response;
  try {
    response = await fetch(`${API_URL}/api/visibility/${type}/${id}`, {
      headers: token
        ? { Authorization: `Bearer ${token}`, Accept: 'application/json' }
        : { Accept: 'application/json' },
    });
  } catch {
    return { status: 'unavailable', data: null };
  }
  if (response.status === 404) {
    return { status: 'forbidden', data: null };
  }
  if (!response.ok) {
    return { status: 'unavailable', data: null };
  }
  const data = (await response.json()) as VisibilityResult;
  return { status: 'ok', data };
};
