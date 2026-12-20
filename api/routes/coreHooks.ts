import { Hono } from 'hono';
import { requireAnyJwtRole } from '../lib/auth';
import { createSupabaseAdminClient, type Env } from '../lib/supabase';

const coreHooks = new Hono<{ Bindings: Env }>();

interface CoreHookRow {
  target: string;
  scope: string;
  kind: string;
  status: string;
  description: string;
  dispatch_point: string;
  context_type: string | null;
  source_file: string;
  provider: string;
  runtime_tiers: string[];
  contract_version: string;
  contract_schema: Record<string, unknown> | null;
  required_entitlement: string | null;
  deprecated_since: string | null;
  updated_at: string;
}

/**
 * GET /api/core-hooks — Core Hooks Registry (super-admin only).
 *
 * Returns the database projection of all core hook targets ("empty slots"
 * the core provides for plugins). The table is backfilled from the annotated
 * constants in src/ + api/ by scripts/sync-core-hooks.mjs — this route is a
 * read-only consumer, never a writer. See specs/platform/core-hooks-registry.md.
 *
 * RLS on public.core_hooks has no policies (service-role only), so the read
 * goes through the admin client.
 */
coreHooks.get('/', async (c) => {
  const auth = await requireAnyJwtRole(c, ['super-admin']);
  if (auth instanceof Response) return auth;

  const admin = await createSupabaseAdminClient(c.env);
  const { data, error } = await admin
    .from('core_hooks')
    .select('target, scope, kind, status, description, dispatch_point, context_type, source_file, provider, runtime_tiers, contract_version, contract_schema, required_entitlement, deprecated_since, updated_at')
    .order('scope', { ascending: true })
    .order('target', { ascending: true });

  if (error) {
    console.error('[coreHooks] registry read failed:', error);
    return c.json({ error: 'Die Hook-Registry konnte nicht geladen werden.' }, 500);
  }

  const hooks = (data ?? []) as CoreHookRow[];
  return c.json({
    hooks: hooks.map((hook) => ({
      target: hook.target,
      scope: hook.scope,
      kind: hook.kind,
      status: hook.status,
      description: hook.description,
      dispatchPoint: hook.dispatch_point,
      contextType: hook.context_type,
      sourceFile: hook.source_file,
      provider: hook.provider,
      runtimeTiers: hook.runtime_tiers ?? ['build_time'],
      contractVersion: hook.contract_version,
      contractSchema: hook.contract_schema,
      requiredEntitlement: hook.required_entitlement,
      deprecatedSince: hook.deprecated_since,
      updatedAt: hook.updated_at,
    })),
  });
});

export default coreHooks;
