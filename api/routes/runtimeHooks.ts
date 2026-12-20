import { Hono } from 'hono';
import { requireAuthSession } from '../lib/auth';
import { createSupabaseAdminClient, type Env } from '../lib/supabase';
import { filterRuntimeManifest, type RawCoreHookRow, type RawInstallationRow } from '../lib/runtimeManifest';

const runtimeHooks = new Hono<{ Bindings: Env }>();

/**
 * GET /api/runtime-hooks/manifest — Tenant Builder Manifest
 * (specs/plans/hook-registry-runtime-tiers.md §5).
 *
 * Tenant admin / pinned workspace coding agent surface (root scope only):
 * returns ONLY wired runtime-tier targets of providers the tenant can see
 * (core, or build-time plugins with an enabled installation for the caller's
 * tenant), with internal source paths stripped. Fail-closed: without a tenant
 * scope or enabled installations the manifest is empty.
 */
runtimeHooks.get('/manifest', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;

  if (auth.subTenantId !== null) {
    return c.json({ error: 'Runtime-Plugins erfordern eine Root-Workspace-Session.', code: 'sub_scope_forbidden' }, 403);
  }

  const admin = await createSupabaseAdminClient(c.env);

  let installationRows: RawInstallationRow[] = [];
  if (auth.tenantId) {
    const { data } = await admin
      .from('tenant_runtime_plugins')
      .select('id, plugin_slug, enabled, allowed_roles, manifest, daily_action_quota')
      .eq('tenant_id', auth.tenantId);
    installationRows = (data ?? []) as RawInstallationRow[];
  }

  // Provider visibility source: the tenant's build-time plugin registry
  // (status='enabled', required_roles satisfied by the caller's JWT roles).
  const { data: pluginRows } = await admin
    .from('plugins')
    .select('slug, required_roles')
    .eq('status', 'enabled');
  const enabledProviders = (pluginRows ?? [])
    .filter((row) => {
      const required = (row as { required_roles?: string[] | null }).required_roles;
      return !required || required.length === 0 || required.some((role) => auth.roles.includes(role));
    })
    .map((row) => (row as { slug: string }).slug);

  const { data: hookRows } = await admin
    .from('core_hooks')
    .select('target, scope, kind, status, description, provider, runtime_tiers, contract_version, contract_schema, required_entitlement, deprecated_since');
  const allHooks = (hookRows ?? []) as RawCoreHookRow[];

  const manifest = filterRuntimeManifest({
    hookRows: allHooks,
    installations: installationRows,
    callerTenantRoles: auth.tenantRoles ?? [],
    enabledProviders,
  });

  return c.json(manifest);
});

export default runtimeHooks;
