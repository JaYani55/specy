import { Hono } from 'hono';
import { requireAuthSession } from '../lib/auth';
import { createSupabaseAdminClient, createSupabaseClient, type Env } from '../lib/supabase';
import {
  evaluateRuntimeActionGuards,
  type RuntimeActionCallerRef,
  type RuntimeHookContractRef,
  type RuntimeInstallationRef,
} from '../lib/runtimeActionGuards';
import { invokeRuntimeActionWithTimeout, type RuntimeActionInvokeContext } from '../lib/runtimeActionHooks';

const runtimeActions = new Hono<{ Bindings: Env }>();

interface InstallationRow {
  id: string;
  tenant_id: string;
  plugin_slug: string;
  enabled: boolean;
  allowed_roles: string[] | null;
  manifest: Record<string, unknown> | null;
  daily_action_quota: number | null;
}

interface HookContractRow {
  target: string;
  provider: string;
  status: string;
  runtime_tiers: string[] | null;
  contract_schema: Record<string, unknown> | null;
  required_entitlement: string | null;
}

/**
 * POST /api/runtime-plugins/:installationId/hook-action
 *
 * Core Runtime Action Router (specs/plans/hook-registry-runtime-tiers.md §4).
 * Body: { target: string, input?: object }
 *
 * Boundary chain (fail-closed, see runtimeActionGuards):
 *   1. specy-console session + root scope (sub_tenant_id == null, K9)
 *   2. installation enabled=true, owned by the caller's tenant (else 404)
 *   3. caller passes the installation's allowed_roles
 *   4. target namespace-owned by the provider AND declared in the
 *      installation manifest (least privilege) — otherwise 404
 *   5. hook contract exists, is wired, and is a runtime action tier
 *   6. entitlement gate (K10)
 *   7. input validated against the hook's contract_schema
 *   8. per-installation daily quota
 *   9. dispatch to the registered handler with a user-scoped RLS client +
 *      hard 5s timeout; the call is audited in runtime_action_log.
 */
runtimeActions.post('/:installationId/hook-action', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;

  // specy-console surface only (agents use the MCP tool + their own scopes).
  if (!auth.legacyClaims && !auth.audiences.includes('specy-console')) {
    return c.json({ error: 'Insufficient permissions.', code: 'surface_denied' }, 403);
  }

  const caller: RuntimeActionCallerRef = {
    userId: auth.userId,
    tenantId: auth.tenantId,
    subTenantId: auth.subTenantId,
    tenantRoles: auth.tenantRoles ?? [],
    entitlements: Array.isArray((auth.claims as { entitlements?: unknown })?.entitlements)
      ? ((auth.claims as { entitlements: unknown[] }).entitlements.filter((e) => typeof e === 'string') as string[])
      : [],
  };

  const body = await c.req.json().catch(() => null) as { target?: unknown; input?: unknown } | null;
  const target = typeof body?.target === 'string' ? body.target : null;
  const input = (body?.input ?? {}) as Record<string, unknown>;
  if (!target) {
    return c.json({ error: 'target ist erforderlich.', code: 'invalid_request' }, 400);
  }
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return c.json({ error: 'input muss ein Objekt sein.', code: 'invalid_request' }, 400);
  }

  const installationId = c.req.param('installationId');
  const admin = await createSupabaseAdminClient(c.env);

  const { data: installationRow } = await admin
    .from('tenant_runtime_plugins')
    .select('id, tenant_id, plugin_slug, enabled, allowed_roles, manifest, daily_action_quota')
    .eq('id', installationId)
    .maybeSingle();
  const installation = (installationRow ?? null) as InstallationRow | null;

  let contract: RuntimeHookContractRef | null = null;
  if (installation) {
    const { data: hookRow } = await admin
      .from('core_hooks')
      .select('target, provider, status, runtime_tiers, contract_schema, required_entitlement')
      .eq('target', target)
      .maybeSingle();
    contract = (hookRow ?? null) as HookContractRow | null;
  }

  // Provider visibility comes from the tenant's BUILD-TIME plugin registry
  // (public.plugins), never from the installation row — one installation may
  // mix targets across providers.
  let enabledProviders: string[] = [];
  if (installation) {
    const { data: pluginRows } = await admin
      .from('plugins')
      .select('slug, required_roles')
      .eq('status', 'enabled');
    enabledProviders = (pluginRows ?? [])
      .filter((row) => {
        const required = (row as { required_roles?: string[] | null }).required_roles;
        return !required || required.length === 0 || required.some((role) => auth.roles.includes(role));
      })
      .map((row) => (row as { slug: string }).slug);
  }
  const providerEnabledForTenant = contract
    ? (contract.provider === 'core' || enabledProviders.includes(contract.provider))
    : false;

  // Quota ledger read (per installation, current UTC day).
  let actionsLoggedToday = 0;
  if (installation) {
    const dayStart = new Date();
    dayStart.setUTCHours(0, 0, 0, 0);
    const { count } = await admin
      .from('runtime_action_log')
      .select('id', { count: 'exact', head: true })
      .eq('installation_id', installation.id)
      .gte('created_at', dayStart.toISOString());
    actionsLoggedToday = count ?? 0;
  }

  const failure = evaluateRuntimeActionGuards({
    caller,
    installation: installation as RuntimeInstallationRef | null,
    contract,
    target,
    input,
    actionsLoggedToday,
    providerEnabledForTenant,
  });
  if (failure) {
    return c.json({ error: failure.message, code: failure.code }, failure.status as 400 | 403 | 404 | 429);
  }

  // User-scoped RLS client (K9/K10: handlers can never exceed the caller).
  const userClient = await createSupabaseClient(c.env, auth.token);

  const context: RuntimeActionInvokeContext = {
    env: c.env as unknown as Record<string, unknown>,
    installationId: installation!.id,
    provider: contract!.provider,
    target,
    input,
    session: caller,
    supabase: userClient,
    handled: false,
    result: null,
    error: null,
  };

  let dispatched: RuntimeActionInvokeContext;
  try {
    dispatched = await invokeRuntimeActionWithTimeout(context);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown error';
    if (message === 'runtime_action_timeout') {
      return c.json({ error: 'Die Aktion hat das Zeitlimit überschritten.', code: 'action_timeout' }, 504);
    }
    console.error('[runtimeActions] dispatch failed:', message);
    return c.json({ error: 'Die Aktion ist fehlgeschlagen.', code: 'dispatch_failed' }, 502);
  }

  // Audit ledger (best-effort; never blocks the response).
  const log = admin
    .from('runtime_action_log')
    .insert({
      tenant_id: installation!.tenant_id,
      installation_id: installation!.id,
      provider: contract!.provider,
      target,
      actor_user_id: caller.userId,
    });
  await log.then(() => undefined, () => undefined);

  if (!dispatched.handled) {
    // No provider handler claimed the target — no-op semantics.
    return c.json({ error: 'Für dieses Ziel ist kein Handler registriert.', code: 'no_handler' }, 404);
  }
  if (dispatched.error) {
    return c.json({ error: dispatched.error, code: 'handler_error' }, 502);
  }

  return c.json({ target, result: dispatched.result ?? null });
});

export default runtimeActions;
