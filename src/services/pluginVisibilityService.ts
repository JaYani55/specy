/**
 * Plugin visibility overrides (Chunk 1.7 §2.7/D43): super-admin-managed
 * per-plugin role visibility (`plugins.required_roles`). NULL value =
 * plugin-declared `access.anyRole` baseline; [] = every authenticated
 * account; non-empty = any-of `user_roles` match.
 */
import { API_URL } from '@/lib/apiUrl';
import { supabase } from '@/lib/supabase';

export type PluginVisibilityMap = Record<string, string[] | null>;

const getAuthToken = async (): Promise<string | null> => {
  const { data } = await supabase.auth.getSession();
  return data.session?.access_token ?? null;
};

/**
 * Visibility override map keyed by plugin id. The installer registers plugin
 * workspaces under the definition id (`plugins/{slug}/` with slug =
 * plugin.json `id`), so the DB slug equals the `PluginDefinition.id` that
 * `isPluginAccessible` matches on.
 */
export const fetchPluginVisibility = async (): Promise<PluginVisibilityMap> => {
  const token = await getAuthToken();
  const response = await fetch(`${API_URL}/api/plugins`, {
    headers: token ? { Authorization: `Bearer ${token}`, Accept: 'application/json' } : { Accept: 'application/json' },
  });
  if (!response.ok) {
    // Fail-open: an unavailable registry must not blank the console sidebar.
    return {};
  }
  const payload = await response.json() as { plugins?: Array<{ slug: string; required_roles: string[] | null }> };
  const map: PluginVisibilityMap = {};
  for (const plugin of payload.plugins ?? []) {
    map[plugin.slug] = plugin.required_roles ?? null;
  }
  return map;
};

export const updatePluginVisibility = async (
  slug: string,
  requiredRoles: string[] | null,
): Promise<string[] | null> => {
  const token = await getAuthToken();
  const response = await fetch(`${API_URL}/api/plugins/${encodeURIComponent(slug)}/visibility`, {
    method: 'PATCH',
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ requiredRoles }),
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null) as { error?: string } | null;
    throw new Error(payload?.error || 'Die Sichtbarkeit konnte nicht gespeichert werden.');
  }
  const payload = await response.json() as { required_roles: string[] | null };
  return payload.required_roles;
};
