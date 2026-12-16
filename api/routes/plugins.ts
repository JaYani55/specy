import { Hono } from 'hono';
import { requireAnyJwtRole } from '../lib/auth';
import { createSupabaseAdminClient, createSupabaseClient, type Env } from '../lib/supabase';
import { getRegisteredPluginMetadata } from '../plugin-metadata';

const plugins = new Hono<{ Bindings: Env }>();

interface PluginRow {
  slug: string;
  name: string;
  version: string;
  description: string | null;
  author_name: string | null;
  author_url: string | null;
  license: string | null;
  repo_url: string;
  status: string;
  installed_at: string | null;
  created_at: string;
  updated_at: string;
  /**
   * Chunk 1.7 (§2.7/D43): super-admin-managed visibility override. NULL =
   * plugin-declared access.anyRole baseline; [] = every authenticated
   * account; non-empty = any-of match against the JWT user_roles.
   */
  required_roles: string[] | null;
}

function normalizeRequiredRoles(value: unknown): { error?: string; roles?: string[] | null } {
  if (value === null || value === undefined) return { roles: null };
  if (!Array.isArray(value)) return { error: 'requiredRoles muss eine Liste von Rollennamen sein.' };
  const roles: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !entry.trim() || entry.trim().length > 64) {
      return { error: 'Rollen müssen nicht-leere Strings mit maximal 64 Zeichen sein.' };
    }
    const trimmed = entry.trim();
    if (roles.includes(trimmed)) continue;
    roles.push(trimmed);
  }
  return { roles };
}

/**
 * GET /api/plugins
 * Returns the list of registered plugins (public, read-only).
 * Useful for external dashboards and status monitoring.
 */
plugins.get('/', async (c) => {
  const supabase = await createSupabaseClient(c.env);
  const metadata = getRegisteredPluginMetadata();

  const { data, error } = await supabase
    .from('plugins')
    .select(
      'slug, name, version, description, author_name, author_url, license, repo_url, status, installed_at, created_at, updated_at, required_roles'
    )
    .order('name', { ascending: true });

  if (error) {
    return c.json({ error: 'Failed to fetch plugins' }, 500);
  }

  const baseUrl = new URL(c.req.url).origin;

  return c.json({
    service: 'specy-api',
    description: 'Registered plugins for this CMS instance.',
    install_docs: `${baseUrl}/specs/plugins/development.md`,
    plugins: ((data ?? []) as PluginRow[]).map((p) => ({
      slug: p.slug,
      name: p.name,
      version: p.version,
      description: p.description,
      author_name: p.author_name,
      author_url: p.author_url,
      license: p.license,
      repo_url: p.repo_url,
      status: p.status,
      installed_at: p.installed_at,
      created_at: p.created_at,
      updated_at: p.updated_at,
      required_roles: p.required_roles ?? null,
    })),
    registry: metadata.map((entry) => ({
      pluginId: entry.pluginId,
      hook_metadata: entry.hookMetadata,
      api_metadata: entry.apiMetadata
        ? {
            ...entry.apiMetadata,
            basePath: entry.apiMetadata.basePath ?? `/api/plugin/${entry.pluginId}`,
          }
        : null,
      capabilities: entry.capabilities,
    })),
  });
});

/**
 * PATCH /api/plugins/:slug/visibility — super-admin only (Chunk 1.7 §2.7/D43).
 *
 * Sets the visibility override for one plugin: which `user_roles` admit (and
 * make visible) the plugin in the console. Enforcement is CLAIM-based here —
 * the existing `admin_update_plugins` RLS policy also admits `admin`, and
 * Postgres column grants cannot distinguish super-admin sessions (they
 * connect as the same `authenticated` PostgREST role); the route is the
 * authority, writing ONLY `required_roles`.
 *
 * Body: { requiredRoles: string[] | null } — null resets to the plugin-
 * declared baseline; an empty array makes the plugin visible to every
 * authenticated account; a non-empty array is an any-of match.
 *
 * Boundary: visibility only — Worker route gates, RLS and hooks are never
 * relaxed by this override (CI-45).
 */
plugins.patch('/:slug/visibility', async (c) => {
  const auth = await requireAnyJwtRole(c, ['super-admin']);
  if (auth instanceof Response) return auth;

  const slug = c.req.param('slug');
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || !('requiredRoles' in body)) {
    return c.json({ error: 'requiredRoles ist erforderlich (null = Plugin-Baseline).' }, 400);
  }

  const normalized = normalizeRequiredRoles(body.requiredRoles);
  if (normalized.error) return c.json({ error: normalized.error }, 400);

  const admin = await createSupabaseAdminClient(c.env);
  const { data, error } = await admin
    .from('plugins')
    .update({ required_roles: normalized.roles ?? null })
    .eq('slug', slug)
    .select('slug, required_roles')
    .single();

  if (error || !data) {
    console.error('[plugins] visibility update failed:', error);
    return c.json({ error: 'Die Sichtbarkeit konnte nicht gespeichert werden.' }, error?.code === 'PGRST116' ? 404 : 500);
  }

  return c.json({
    slug: (data as { slug: string }).slug,
    required_roles: (data as { required_roles: string[] | null }).required_roles,
  });
});

export default plugins;
