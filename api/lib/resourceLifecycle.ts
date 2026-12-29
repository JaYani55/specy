import { createSupabaseAdminClient, type Env } from './supabase.ts';
import type { VerifiedAuthSession } from './auth.ts';
import {
  collectBindingProviders,
  type BindingVerificationTarget,
  type ProviderCallContext,
  type ProviderLifecycleOperation,
  type ProviderLifecycleProject,
  type ProviderLifecycleResource,
} from './bindingHooks.ts';
import { collectDeployTargetProviders } from './deployTargetHooks.ts';
import {
  assertSafeText,
  BindingValidationError,
  safeErrorMessage,
  withBindingTimeout,
} from './bindingValidation.ts';
import { authorizeProjectActor } from './projectAuthz.ts';
import { toSafeProviderLifecycleResource } from './projectTypes.ts';
import type { ProjectRow, SafeLifecycleOperationDto } from './projectTypes.ts';

export { toSafeProviderLifecycleResource } from './projectTypes.ts';

const MAX_RESOURCES = 200;
const OPERATION_STATUSES = new Set(['requested', 'confirmed', 'failed']);
const RESOURCE_STATUSES = new Set(['active', 'unassigned', 'pending', 'deleting', 'deleted', 'unknown']);

export interface LifecycleOperationBegin extends ProviderLifecycleOperation {
  status: 'requested' | 'confirmed' | 'failed';
  created: boolean;
  evidenceRef: string | null;
}

function context(
  env: Env,
  auth: VerifiedAuthSession,
  signal?: AbortSignal,
  lifecycleOperation?: ProviderLifecycleOperation,
): ProviderCallContext {
  return {
    env,
    actor: { kind: 'user', auth },
    signal: signal ?? new AbortController().signal,
    ...(lifecycleOperation ? { lifecycleOperation } : {}),
  };
}

function projectRef(project: ProjectRow): ProviderLifecycleProject {
  return { projectId: project.id, tenantId: project.tenant_id, status: project.status };
}

function normalizeResource(
  value: ProviderLifecycleResource,
  providerKey: string,
  pluginId: string,
  resourceKind: 'binding' | 'deploy_target',
  project: ProjectRow,
): ProviderLifecycleResource | null {
  if (value.tenantId !== project.tenant_id) return null;
  if (value.projectId && value.projectId !== project.id) return null;
  if (value.appKind !== undefined && value.appKind !== 'isolate' && value.appKind !== 'container') {
    throw new BindingValidationError('Anbieterinventar ist ungültig.', 502, 'provider_lifecycle_invalid');
  }
  const providerResourceId = typeof value.providerResourceId === 'string' ? value.providerResourceId : '';
  if (!providerResourceId) return null;
  return {
    ...value,
    providerKey,
    pluginId,
    tenantId: project.tenant_id,
    providerResourceId,
    resourceKind,
    label: assertSafeText(value.label, 'resource label', 200, true) || 'Ressource',
    status: RESOURCE_STATUSES.has(value.status) ? value.status : 'unknown',
    projectId: value.projectId ?? null,
    retainSupported: value.retainSupported === true,
    deleteSupported: value.deleteSupported === true,
  };
}

/** Fail-closed, bounded inventory from provider-owned registries. */
export async function listProviderLifecycleResources(
  env: Env,
  auth: VerifiedAuthSession,
  project: ProjectRow,
  signal?: AbortSignal,
): Promise<ProviderLifecycleResource[]> {
  const [bindings, targets] = await Promise.all([collectBindingProviders(), collectDeployTargetProviders()]);
  if (bindings.errors.length > 0 || targets.errors.length > 0) {
    throw new BindingValidationError('Die Anbieterregistrierung ist nicht konsistent.', 409, 'provider_registry_invalid');
  }
  const resources: ProviderLifecycleResource[] = [];
  const groups = [
    { providers: bindings.providers, kind: 'binding' as const },
    { providers: targets.providers, kind: 'deploy_target' as const },
  ];
  for (const group of groups) {
    for (const provider of group.providers) {
      if (!provider.describeProjectLifecycle) continue;
      const described = await withBindingTimeout(signal ?? new AbortController().signal, 5_000, (abortSignal) =>
        provider.describeProjectLifecycle!(context(env, auth, abortSignal), projectRef(project)));
      if (!Array.isArray(described)) {
        throw new BindingValidationError('Anbieterinventar ist ungültig.', 502, 'provider_lifecycle_invalid');
      }
      if (described.length >= MAX_RESOURCES) {
        throw new BindingValidationError('Zu viele Projektressourcen für eine sichere Vorprüfung.', 409, 'provider_lifecycle_budget');
      }
      for (const candidate of described) {
        const providerKey = 'providerKey' in provider ? provider.providerKey : provider.targetKey;
        const normalized = normalizeResource(candidate, providerKey, provider.pluginId, group.kind, project);
        if (normalized) resources.push(normalized);
      }
      if (resources.length > MAX_RESOURCES) {
        throw new BindingValidationError('Zu viele Projektressourcen für eine sichere Vorprüfung.', 409, 'provider_lifecycle_budget');
      }
    }
  }
  return resources;
}

export async function listProjectLifecycleOperations(
  env: Env,
  projectId: string,
): Promise<SafeLifecycleOperationDto[]> {
  const admin = await createSupabaseAdminClient(env);
  const { data, error } = await admin.from('project_lifecycle_operations')
    .select('id, operation, provider_key, provider_resource_id, status, generation, reason, created_at, confirmed_at')
    .eq('project_id', projectId)
    .order('created_at', { ascending: false })
    .limit(200);
  if (error) throw new BindingValidationError('Lebenszyklusoperationen konnten nicht geladen werden.', 500, 'lifecycle_read_failed');
  return (data ?? []).map((row) => ({
    id: String(row.id),
    operation: row.operation === 'detach' ? 'detach' : 'external_delete',
    providerKey: String(row.provider_key),
    providerResourceId: String(row.provider_resource_id),
    status: OPERATION_STATUSES.has(row.status) ? row.status as 'requested' | 'confirmed' | 'failed' : 'failed',
    generation: Number(row.generation ?? 0),
    reason: assertSafeText(row.reason, 'reason', 500, true) || 'Lebenszyklusoperation',
    createdAt: String(row.created_at),
    confirmedAt: row.confirmed_at ? String(row.confirmed_at) : null,
  }));
}

export async function beginExternalDeletion(
  env: Env,
  auth: VerifiedAuthSession,
  input: {
    projectId: string | null;
    tenantId: string;
    providerKey: string;
    providerResourceId: string;
    reason: string;
  },
): Promise<LifecycleOperationBegin> {
  await authorizeProjectActor(env, auth, input.tenantId, 'admin');
  const admin = await createSupabaseAdminClient(env);
  const { data, error } = await admin.rpc('begin_project_lifecycle_operation', {
    p_project_id: input.projectId,
    p_tenant_id: input.tenantId,
    p_operation: 'external_delete',
    p_provider_key: input.providerKey,
    p_provider_resource_id: input.providerResourceId,
    p_reason: assertSafeText(input.reason, 'reason'),
    p_actor_user_id: auth.userId,
  });
  if (error || !data) {
    throw new BindingValidationError(safeErrorMessage(error, 'Externe Löschung konnte nicht gestartet werden.'), 409, 'lifecycle_operation_failed');
  }
  const value = data as unknown as Record<string, unknown>;
  const operationId = String(value.operationId ?? '');
  const generation = Number(value.generation ?? 0);
  if (!operationId || !Number.isSafeInteger(generation) || generation < 1) {
    throw new BindingValidationError('Lebenszyklusoperation ist ungültig.', 502, 'lifecycle_operation_invalid');
  }
  const status = OPERATION_STATUSES.has(String(value.status)) ? String(value.status) as LifecycleOperationBegin['status'] : 'failed';
  return {
    operationId,
    generation,
    status,
    created: value.created === true,
    evidenceRef: typeof value.evidenceRef === 'string' ? value.evidenceRef : null,
  };
}

export async function confirmExternalDeletion(
  env: Env,
  auth: VerifiedAuthSession,
  operation: ProviderLifecycleOperation,
  evidenceRef: string,
  reason: string,
): Promise<void> {
  const admin = await createSupabaseAdminClient(env);
  const { error } = await admin.rpc('confirm_project_lifecycle_operation', {
    p_operation_id: operation.operationId,
    p_actor_user_id: auth.userId,
    p_evidence_ref: assertSafeText(evidenceRef, 'evidence_ref', 256),
    p_reason: assertSafeText(reason, 'reason'),
    p_generation: operation.generation,
  });
  if (error) throw new BindingValidationError('Löschbestätigung konnte nicht gespeichert werden.', 500, 'lifecycle_confirm_failed');
}

export async function failExternalDeletion(
  env: Env,
  auth: VerifiedAuthSession,
  operationId: string,
): Promise<void> {
  const admin = await createSupabaseAdminClient(env);
  await admin.rpc('fail_project_lifecycle_operation', {
    p_operation_id: operationId,
    p_actor_user_id: auth.userId,
    p_reason: 'Externe Bereinigung fehlgeschlagen; manuelle Prüfung erforderlich.',
  });
}

export async function countLiveBindingsForResource(
  env: Env,
  auth: VerifiedAuthSession,
  tenantId: string,
  providerKey: string,
  providerResourceId: string,
): Promise<number> {
  await authorizeProjectActor(env, auth, tenantId, 'admin');
  const admin = await createSupabaseAdminClient(env);
  const { data, error } = await admin.rpc('count_live_project_bindings_for_resource', {
    p_provider_key: providerKey,
    p_provider_resource_id: providerResourceId,
  });
  if (error || typeof data !== 'number') {
    throw new BindingValidationError('Binding-Nutzung konnte nicht geprüft werden.', 500, 'resource_usage_read_failed');
  }
  return data;
}

async function findProvider(env: Env, resource: ProviderLifecycleResource) {
  if (resource.resourceKind === 'deploy_target') {
    const registry = await collectDeployTargetProviders();
    if (registry.errors.length > 0) throw new BindingValidationError('Die Anbieterregistrierung ist nicht konsistent.', 409, 'provider_registry_invalid');
    return registry.providers.find((provider) => provider.targetKey === resource.providerKey);
  }
  const registry = await collectBindingProviders();
  if (registry.errors.length > 0) throw new BindingValidationError('Die Anbieterregistrierung ist nicht konsistent.', 409, 'provider_registry_invalid');
  return registry.providers.find((provider) => provider.providerKey === resource.providerKey);
}

export async function finalizeRetainedResource(
  env: Env,
  auth: VerifiedAuthSession,
  project: ProjectRow,
  resource: ProviderLifecycleResource,
  reason: string,
  signal?: AbortSignal,
): Promise<string> {
  const provider = await findProvider(env, resource);
  if (!provider?.finalizeProjectResource) {
    throw new BindingValidationError('Dieser Anbieter unterstützt das Behalten der Ressource nicht.', 409, 'retain_unsupported');
  }
  const result = await withBindingTimeout(signal ?? new AbortController().signal, 5_000, (abortSignal) =>
    provider.finalizeProjectResource!(context(env, auth, abortSignal), {
      project: projectRef(project),
      resource,
      disposition: 'retain',
      reason: assertSafeText(reason, 'reason'),
    }));
  return assertSafeText(result.evidenceRef, 'evidence_ref', 256);
}

export async function deleteUnboundProviderResource(
  env: Env,
  auth: VerifiedAuthSession,
  project: ProjectRow,
  resource: ProviderLifecycleResource,
  reason: string,
  signal?: AbortSignal,
): Promise<void> {
  if (resource.resourceKind !== 'binding' || !resource.target) {
    throw new BindingValidationError('Dieser Anbieter unterstützt keine externe Löschung.', 409, 'external_delete_unsupported');
  }
  const operation = await beginExternalDeletion(env, auth, {
    projectId: project.id,
    tenantId: project.tenant_id,
    providerKey: resource.providerKey,
    providerResourceId: resource.providerResourceId,
    reason,
  });
  if (operation.status === 'confirmed') return;
  if (operation.status === 'failed' || (!operation.created && operation.status === 'requested')) {
    throw new BindingValidationError('Eine frühere Löschung erfordert manuelle Abstimmung.', 409, 'lifecycle_operation_pending');
  }
  const provider = await findProvider(env, resource);
  if (!provider || !('deleteExternalResource' in provider) || typeof provider.deleteExternalResource !== 'function') {
    throw new BindingValidationError('Dieser Anbieter unterstützt keine externe Löschung.', 409, 'external_delete_unsupported');
  }
  try {
    const evidence = await withBindingTimeout(signal ?? new AbortController().signal, 5_000, (abortSignal) =>
      (provider.deleteExternalResource as (ctx: ProviderCallContext, target: BindingVerificationTarget) => Promise<{ evidenceRef: string }>)(
        context(env, auth, abortSignal, operation),
        resource.target as BindingVerificationTarget,
      ));
    await confirmExternalDeletion(env, auth, operation, evidence.evidenceRef, 'Externe Ressource nach Bestätigung gelöscht.');
  } catch (error) {
    await failExternalDeletion(env, auth, operation.operationId);
    throw error;
  }
}
