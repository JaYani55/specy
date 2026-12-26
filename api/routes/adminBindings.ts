import { Hono } from 'hono';
import type { Context } from 'hono';
import { requireAnyJwtRole, type VerifiedAuthSession } from '../lib/auth';
import type { Env } from '../lib/supabase';
import { createSupabaseAdminClient } from '../lib/supabase';
import {
  collectBindingProviders,
  requireBindingProvider,
  type BindingProviderRegistry,
  type BindingStatus,
  type ProjectBindingRow,
  type ProviderHealth,
  type RegisteredBindingProvider,
} from '../lib/bindingHooks';
import {
  collectDeployTargetProviders,
  type DeployTargetRegistry,
  type ProjectDeployTargetRow,
  type RegisteredDeployTargetProvider,
} from '../lib/deployTargetHooks';
import {
  detachProjectBinding,
  listAllBindingStatusRows,
  listDeployTargets,
  listProjectBindings,
  verifyProjectBinding,
  type BindingServiceContext,
} from '../lib/bindingService';
import {
  assertProviderResourceId,
  assertSafeText,
  BindingValidationError,
  hasRootConsoleSession,
  isBindingKind,
  safeErrorMessage,
  withBindingTimeout,
} from '../lib/bindingValidation';
import { BindingRegistryError } from '../lib/bindingHooks';
import { DeployTargetRegistryError } from '../lib/deployTargetHooks';

const adminBindings = new Hono<{ Bindings: Env }>();

type AdminContext = Context<{ Bindings: Env }>;

function groupBy<T, K>(items: readonly T[], key: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const item of items) {
    const groupKey = key(item);
    const group = groups.get(groupKey) ?? [];
    group.push(item);
    groups.set(groupKey, group);
  }
  return groups;
}

function numberQuery(c: AdminContext, key: string): number | undefined {
  const raw = c.req.query(key);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new BindingValidationError(`Ungültiger numerischer Parameter '${key}'.`, 422);
  }
  return value;
}

function statusQuery(c: AdminContext): BindingStatus | undefined {
  const value = c.req.query('status');
  if (!value) return undefined;
  if (!['pending', 'ready', 'degraded', 'auth_error', 'detached', 'error'].includes(value)) {
    throw new BindingValidationError('Ungültiger Statusfilter.', 422);
  }
  return value as BindingStatus;
}

export async function requireBindingsAdmin(c: AdminContext): Promise<VerifiedAuthSession | Response> {
  const auth = await requireAnyJwtRole(c, ['super-admin']);
  if (auth instanceof Response) return auth;
  if (!hasRootConsoleSession(auth)) {
    return c.json({ error: 'Aktuelle Root-Konsolen-Sitzung erforderlich.' }, 403);
  }
  return auth;
}

function serviceContext(c: AdminContext, auth: VerifiedAuthSession): BindingServiceContext {
  return {
    env: c.env,
    actor: { kind: 'user', auth },
    signal: c.req.raw.signal,
  };
}

function errorResponse(c: AdminContext, error: unknown): Response {
  if (error instanceof BindingValidationError) {
    return c.json({ error: error.message, code: error.code }, error.status as 400 | 401 | 403 | 404 | 409 | 422 | 500 | 502 | 504);
  }
  if (error instanceof BindingRegistryError || error instanceof DeployTargetRegistryError) {
    return c.json({ error: error.message, code: 'provider_registry_invalid' }, 409);
  }
  if (error && typeof error === 'object' && 'issues' in error) {
    return c.json({ error: 'Ungültige Binding-Eingabe.', code: 'invalid_binding' }, 422);
  }
  console.error('[adminBindings] unhandled error:', error instanceof Error ? error.name : 'unknown');
  return c.json({ error: 'Die Binding-Aktion ist fehlgeschlagen.', code: 'binding_action_failed' }, 500);
}

async function route(c: AdminContext, work: () => Promise<Response>): Promise<Response> {
  try {
    return await work();
  } catch (error) {
    return errorResponse(c, error);
  }
}

function safeBinding(row: ProjectBindingRow, status = row.status, statusMessage = row.status_message) {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    projectKey: row.project_key,
    handle: row.handle,
    kind: row.kind,
    providerKey: row.provider_key,
    resourceSharing: row.resource_sharing,
    status,
    statusMessage,
    lastCheckedAt: row.last_checked_at,
    lastVerifiedAt: row.last_verified_at,
    hasSecretRef: row.secret_ref !== null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function safeDeployTarget(row: ProjectDeployTargetRow) {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    projectKey: row.project_key,
    deployTargetKey: row.deploy_target_key,
    isDefault: row.is_default,
    status: row.status,
    lastDeployedAt: row.last_deployed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function sanitizeDetails(details: Record<string, string> | undefined): Record<string, string> {
  if (!details) return {};
  const allowed = new Set(['accountId', 'accountLabel', 'secretBinding', 'region', 'version']);
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(details).slice(0, 20)) {
    if (!allowed.has(key)) throw new BindingValidationError(`Ungültiges Health-Detail '${key}'.`, 502, 'unsafe_health_details');
    result[key] = assertSafeText(value, `health.details.${key}`, 256, true);
  }
  return result;
}

function sanitizeHealth(
  provider: RegisteredBindingProvider,
  health: ProviderHealth,
): ProviderHealth {
  if (!['unknown', 'active', 'unconfigured', 'auth_error', 'degraded'].includes(health.status)) {
    throw new BindingValidationError('Anbieter lieferte einen ungültigen Health-Status.', 502, 'invalid_health_status');
  }
  return {
    providerKey: provider.providerKey,
    displayName: provider.displayName,
    pluginId: provider.pluginId,
    ownership: provider.ownership,
    supportedKinds: provider.supportedKinds,
    status: health.status,
    summary: assertSafeText(health.summary, 'health.summary', 500, true),
    details: sanitizeDetails(health.details),
    checkedAt: new Date().toISOString(),
  };
}

async function runHealthCheck(
  c: AdminContext,
  auth: VerifiedAuthSession,
  providerKey: string,
): Promise<ProviderHealth> {
  const provider = await requireBindingProvider(providerKey);
  const ctx = serviceContext(c, auth);
  const raw = await withBindingTimeout(ctx.signal, 5_000, (signal) =>
    provider.checkHealth({ env: c.env, signal, actor: ctx.actor }));
  const health = sanitizeHealth(provider, raw);
  const admin = await createSupabaseAdminClient(c.env);
  const { error } = await admin.from('binding_provider_health').upsert({
    provider_key: health.providerKey,
    status: health.status,
    summary: health.summary,
    details: health.details ?? {},
    checked_at: health.checkedAt,
    checked_by: auth.userId,
  });
  if (error) throw new BindingValidationError(safeErrorMessage(error, 'Health-Status konnte nicht gespeichert werden.'), 500, 'health_write_failed');
  return health;
}

adminBindings.get('/overview', async (c) => route(c, async () => {
  const auth = await requireBindingsAdmin(c);
  if (auth instanceof Response) return auth;
  const ctx = serviceContext(c, auth);
  const [bindingRegistry, deployRegistry, rows] = await Promise.all([
    collectBindingProviders(),
    collectDeployTargetProviders(),
    listAllBindingStatusRows(ctx),
  ]);
  const admin = await createSupabaseAdminClient(c.env);
  const { data: healthRows, error: healthError } = await admin.from('binding_provider_health').select('*');
  if (healthError) throw new BindingValidationError(safeErrorMessage(healthError, 'Health-Cache fehlgeschlagen.'), 500, 'health_read_failed');
  const healthByProvider = new Map((healthRows ?? []).map((row) => [row.provider_key as string, row]));
  const registered = new Set(bindingRegistry.providers.map((provider) => provider.providerKey));
  const counts = {
    total: rows.length,
    pending: 0,
    ready: 0,
    degraded: 0,
    auth_error: 0,
    detached: 0,
    error: 0,
    unregisteredProvider: 0,
    unboundResources: 0,
  };
  for (const row of rows) {
    counts[row.status as BindingStatus] += 1;
    if (!registered.has(row.provider_key)) counts.unregisteredProvider += 1;
  }

  const inventoryResults = await Promise.all(bindingRegistry.providers.map(async (provider) => {
    if (!provider.getInventorySummary) return { providerKey: provider.providerKey, unboundResources: 0 };
    try {
      const summary = await withBindingTimeout(ctx.signal, 5_000, (signal) =>
        provider.getInventorySummary!({ env: c.env, signal, actor: ctx.actor }));
      return { providerKey: provider.providerKey, unboundResources: Math.max(0, summary.unboundResources) };
    } catch {
      return { providerKey: provider.providerKey, unboundResources: 0, inventoryError: true };
    }
  }));
  for (const result of inventoryResults) counts.unboundResources += result.unboundResources;

  return c.json({
    counts,
    registryErrors: [...bindingRegistry.errors, ...deployRegistry.errors],
    providers: bindingRegistry.providers.map((provider) => {
      const cached = healthByProvider.get(provider.providerKey) as {
        status?: ProviderHealth['status'];
        summary?: string;
        details?: Record<string, string>;
        checked_at?: string;
      } | undefined;
      const health: ProviderHealth = cached ? {
        providerKey: provider.providerKey,
        displayName: provider.displayName,
        pluginId: provider.pluginId,
        ownership: provider.ownership,
        supportedKinds: provider.supportedKinds,
        status: cached.status ?? 'unknown',
        summary: assertSafeText(cached.summary ?? '', 'health.summary', 500, true),
        details: sanitizeDetails(cached.details ?? {}),
        checkedAt: cached.checked_at ?? '',
      } : {
        providerKey: provider.providerKey,
        displayName: provider.displayName,
        pluginId: provider.pluginId,
        ownership: provider.ownership,
        supportedKinds: provider.supportedKinds,
        status: 'unknown',
        summary: '',
        details: {},
        checkedAt: '',
      };
      return {
        providerKey: provider.providerKey,
        displayName: provider.displayName,
        pluginId: provider.pluginId,
        ownership: provider.ownership,
        supportedKinds: provider.supportedKinds,
        health,
        inventoryError: inventoryResults.find((result) => result.providerKey === provider.providerKey && 'inventoryError' in result) ? true : false,
      };
    }),
    deployTargetProviders: deployRegistry.providers.map((provider) => ({
      targetKey: provider.targetKey,
      displayName: provider.displayName,
      pluginId: provider.pluginId,
      ownership: provider.ownership,
      supportedBindingProviders: provider.supportedBindingProviders ?? null,
    })),
  });
}));

adminBindings.post('/providers/:providerKey/check', async (c) => route(c, async () => {
  const auth = await requireBindingsAdmin(c);
  if (auth instanceof Response) return auth;
  const health = await runHealthCheck(c, auth, c.req.param('providerKey'));
  return c.json({ health });
}));

adminBindings.post('/providers/:providerKey/recover', async (c) => route(c, async () => {
  const auth = await requireBindingsAdmin(c);
  if (auth instanceof Response) return auth;
  const providerKey = c.req.param('providerKey');
  const provider = await requireBindingProvider(providerKey);
  const health = await runHealthCheck(c, auth, providerKey);
  if (health.status !== 'active') {
    return c.json({ error: 'Anbieter ist nicht gesund; keine Wiederherstellung ausgeführt.', code: 'provider_not_healthy', health }, 409);
  }
  if (!provider.recover) {
    throw new BindingValidationError('Dieser Anbieter unterstützt keine Wiederherstellung.', 409, 'recovery_unsupported');
  }
  const ctx = serviceContext(c, auth);
  const recovery = await withBindingTimeout(ctx.signal, 5_000, (signal) =>
    provider.recover!({ env: c.env, signal, actor: ctx.actor }));
  const count = (value: number) => {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new BindingValidationError('Anbieter lieferte ungültige Recovery-Zähler.', 502, 'invalid_recovery_summary');
    }
    return value;
  };
  const sanitized = {
    attempted: count(recovery.attempted),
    recovered: count(recovery.recovered),
    failed: count(recovery.failed),
    results: recovery.results.slice(0, 100).map((result) => {
      if (!['pending', 'ready', 'degraded', 'auth_error', 'error'].includes(result.status)) {
        throw new BindingValidationError('Anbieter lieferte einen ungültigen Recovery-Status.', 502, 'invalid_recovery_status');
      }
      return {
        resourceId: assertProviderResourceId(result.resourceId),
        status: result.status,
        message: result.message ? assertSafeText(result.message, 'recovery.message', 500, true) : undefined,
      };
    }),
  };
  return c.json({ health, recovery: sanitized });
}));

adminBindings.get('/list', async (c) => route(c, async () => {
  const auth = await requireBindingsAdmin(c);
  if (auth instanceof Response) return auth;
  const ctx = serviceContext(c, auth);
  const kindValue = c.req.query('kind');
  if (kindValue && !isBindingKind(kindValue)) throw new BindingValidationError('Ungültiger Kind-Filter.', 422);
  const result = await listProjectBindings(ctx, {
    tenantId: c.req.query('tenantId') || undefined,
    providerKey: c.req.query('providerKey') || undefined,
    kind: kindValue as import('../lib/bindingHooks').BindingKind | undefined,
    status: statusQuery(c),
    search: c.req.query('search') || undefined,
    limit: numberQuery(c, 'limit'),
    offset: numberQuery(c, 'offset'),
  });
  const bindingRegistry: BindingProviderRegistry = await collectBindingProviders();
  const deployRegistry: DeployTargetRegistry = await collectDeployTargetProviders();
  const providerMap = new Map(bindingRegistry.providers.map((provider) => [provider.providerKey, provider]));
  const descriptions = new Map<string, { resourceLabel: string; externalIdPreview?: string; statusMessage?: string }>();
  for (const [providerKey, rows] of groupBy(result.rows, (row) => row.provider_key)) {
    const provider = providerMap.get(providerKey);
    if (!provider) continue;
    try {
      const described = await withBindingTimeout(ctx.signal, 5_000, (signal) =>
        provider.describeBindings({ env: c.env, signal, actor: ctx.actor }, rows));
      for (const row of rows) {
        const description = described[row.id];
        if (description) descriptions.set(row.id, description);
      }
    } catch (error) {
      for (const row of rows) descriptions.set(row.id, {
        resourceLabel: 'Beschreibung nicht verfügbar',
        statusMessage: safeErrorMessage(error, 'Anbieterbeschreibung fehlgeschlagen.'),
      });
    }
  }

  const targetResult = await listDeployTargets(ctx, { limit: 200 });
  const projectLabels = new Map<string, string>();
  const targetGroups = groupBy(targetResult.rows, (row) => row.deploy_target_key);
  const targetProviderMap = new Map(deployRegistry.providers.map((provider) => [provider.targetKey, provider]));
  for (const [targetKey, rows] of targetGroups) {
    const provider = targetProviderMap.get(targetKey);
    if (!provider) continue;
    try {
      const described = await withBindingTimeout(ctx.signal, 5_000, (signal) =>
        provider.describeTargets({ env: c.env, signal, actor: ctx.actor }, rows));
      for (const row of rows) {
        const description = described[row.id];
        if (description?.projectLabel) projectLabels.set(`${row.tenant_id}:${row.project_key}`, description.projectLabel);
      }
    } catch {
      // project_key remains the safe fallback.
    }
  }
  const refs = [...new Set(result.rows.map((row) => `${row.tenant_id}:${row.project_key}`))]
    .filter((key) => !projectLabels.has(key))
    .map((key) => {
      const separator = key.indexOf(':');
      return { tenantId: key.slice(0, separator), projectKey: key.slice(separator + 1) };
    });
  if (refs.length > 0) {
    for (const provider of deployRegistry.providers) {
      if (!provider.describeProjects) continue;
      try {
        const described = await withBindingTimeout(ctx.signal, 5_000, (signal) =>
          provider.describeProjects!({ env: c.env, signal, actor: ctx.actor }, refs));
        for (const ref of refs) {
          const key = `${ref.tenantId}:${ref.projectKey}`;
          const label = described[key]?.projectLabel;
          if (label && !projectLabels.has(key)) projectLabels.set(key, assertSafeText(label, 'projectLabel', 200));
        }
      } catch {
        // Try the next provider; opaque project_key remains the fallback.
      }
    }
  }

  return c.json({
    total: result.total,
    registryErrors: [...bindingRegistry.errors, ...deployRegistry.errors],
    rows: result.rows.map((row) => {
      const registered = providerMap.has(row.provider_key);
      const description = descriptions.get(row.id);
      return {
        ...safeBinding(
          row,
          registered ? row.status : 'error',
          registered ? row.status_message : 'Anbieter nicht registriert',
        ),
        projectLabel: projectLabels.get(`${row.tenant_id}:${row.project_key}`) ?? row.project_key,
        resourceLabel: description?.resourceLabel ?? (registered ? row.handle : 'Anbieter nicht registriert'),
        externalIdPreview: description?.externalIdPreview,
        providerRegistered: registered,
      };
    }),
  });
}));

adminBindings.post('/:bindingId/verify', async (c) => route(c, async () => {
  const auth = await requireBindingsAdmin(c);
  if (auth instanceof Response) return auth;
  const row = await verifyProjectBinding(serviceContext(c, auth), c.req.param('bindingId'));
  return c.json({ binding: safeBinding(row) });
}));

adminBindings.post('/:bindingId/detach', async (c) => route(c, async () => {
  const auth = await requireBindingsAdmin(c);
  if (auth instanceof Response) return auth;
  const body = await c.req.json().catch(() => null) as { reason?: unknown } | null;
  const reason = assertSafeText(body?.reason, 'reason');
  const row = await detachProjectBinding(serviceContext(c, auth), c.req.param('bindingId'), reason);
  return c.json({ binding: safeBinding(row) });
}));

adminBindings.get('/deploy-targets', async (c) => route(c, async () => {
  const auth = await requireBindingsAdmin(c);
  if (auth instanceof Response) return auth;
  const ctx = serviceContext(c, auth);
  const result = await listDeployTargets(ctx, {
    tenantId: c.req.query('tenantId') || undefined,
    projectKey: c.req.query('projectKey') || undefined,
    deployTargetKey: c.req.query('deployTargetKey') || undefined,
    status: c.req.query('status') || undefined,
    limit: numberQuery(c, 'limit'),
    offset: numberQuery(c, 'offset'),
  });
  const registry = await collectDeployTargetProviders();
  const providerMap = new Map(registry.providers.map((provider) => [provider.targetKey, provider]));
  const descriptions = new Map<string, { targetLabel: string; projectLabel?: string; statusMessage?: string }>();
  for (const [targetKey, rows] of groupBy(result.rows, (row) => row.deploy_target_key)) {
    const provider = providerMap.get(targetKey);
    if (!provider) continue;
    try {
      const described = await withBindingTimeout(ctx.signal, 5_000, (signal) =>
        provider.describeTargets({ env: c.env, signal, actor: ctx.actor }, rows));
      for (const row of rows) {
        const description = described[row.id];
        if (description) descriptions.set(row.id, description);
      }
    } catch (error) {
      for (const row of rows) descriptions.set(row.id, {
        targetLabel: 'Beschreibung nicht verfügbar',
        statusMessage: safeErrorMessage(error, 'Zielbeschreibung fehlgeschlagen.'),
      });
    }
  }
  return c.json({
    total: result.total,
    registryErrors: registry.errors,
    rows: result.rows.map((row) => {
      const registered = providerMap.has(row.deploy_target_key);
      const description = descriptions.get(row.id);
      return {
        ...safeDeployTarget(row),
        targetLabel: description?.targetLabel ?? row.deploy_target_key,
        projectLabel: description?.projectLabel ?? row.project_key,
        providerRegistered: registered,
        statusMessage: description?.statusMessage ?? (registered ? null : 'Deploy-Anbieter nicht registriert'),
      };
    }),
  });
}));

export default adminBindings;
