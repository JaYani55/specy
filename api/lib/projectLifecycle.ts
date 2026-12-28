import { createSupabaseAdminClient, type Env } from './supabase.ts';
import type { VerifiedAuthSession } from './auth.ts';
import {
  collectBindingProviders,
  type ProjectBindingRow,
  type ProviderLifecycleOperation,
  type ProviderLifecycleResource,
  type RegisteredBindingProvider,
} from './bindingHooks.ts';
import { collectDeployTargetProviders } from './deployTargetHooks.ts';
import {
  detachProjectBinding,
  toBindingVerificationTarget,
  type BindingServiceContext,
} from './bindingService.ts';
import {
  assertSafeText,
  BindingValidationError,
  safeErrorMessage,
  withBindingTimeout,
} from './bindingValidation.ts';
import { authorizeCoreProject } from './projectAuthz.ts';
import { runProjectLifecycleHooks } from './projectHooks.ts';
import { getProjectResources } from './projectService.ts';
import {
  deleteUnboundProviderResource,
  finalizeRetainedResource,
  listProviderLifecycleResources,
  toSafeProviderLifecycleResource,
} from './resourceLifecycle.ts';
import {
  toSafeProjectDto,
  type ProjectLifecycleDecision,
  type ProjectRow,
  type SafeProjectDto,
  type SafeProjectResourceSummary,
} from './projectTypes.ts';

export type ContentDisposition = 'reassign' | 'share' | 'delete';
export type ResourceDisposition = 'detach' | 'external_delete';

interface LifecycleRegistry {
  bindings: RegisteredBindingProvider[];
  bindingByKey: Map<string, RegisteredBindingProvider>;
}

async function loadRegistry(): Promise<LifecycleRegistry> {
  const [bindings, targets] = await Promise.all([collectBindingProviders(), collectDeployTargetProviders()]);
  if (bindings.errors.length > 0 || targets.errors.length > 0) {
    throw new BindingValidationError('Die Anbieterregistrierung ist nicht konsistent.', 409, 'provider_registry_invalid');
  }
  return {
    bindings: bindings.providers,
    bindingByKey: new Map(bindings.providers.map((provider) => [provider.providerKey, provider])),
  };
}

function assertKnownProviders(resources: SafeProjectResourceSummary, registry: LifecycleRegistry, targetKeys: Set<string>): void {
  if (resources.bindings.some((binding) => !registry.bindingByKey.has(binding.providerKey))
    || resources.deployTargets.some((target) => !targetKeys.has(target.deployTargetKey))) {
    throw new BindingValidationError('Mindestens ein Anbieter ist nicht registriert. Der Vorgang wurde abgebrochen.', 409, 'unknown_provider');
  }
}

async function recordDenial(
  env: Env,
  project: ProjectRow,
  auth: VerifiedAuthSession,
  decisions: ProjectLifecycleDecision[],
): Promise<void> {
  const admin = await createSupabaseAdminClient(env);
  await admin.rpc('append_core_project_audit', {
    p_project_id: project.id,
    p_tenant_id: project.tenant_id,
    p_project_key: project.legacy_key ?? project.id,
    p_action: 'preflight_denied',
    p_actor_kind: 'user',
    p_actor_user_id: auth.userId,
    p_from_status: project.status,
    p_to_status: null,
    p_reason: 'Projekt-Lebenszyklusvorprüfung abgelehnt.',
    p_metadata: { decisionCodes: decisions.map((decision) => decision.code).slice(0, 100) },
  });
}

async function preflight(
  env: Env,
  project: ProjectRow,
  auth: VerifiedAuthSession,
  capabilities: SafeProjectDto['capabilities'],
  resources: SafeProjectResourceSummary,
  action: 'beforeArchive' | 'beforeDelete',
): Promise<ProviderLifecycleResource[]> {
  const providerResources = await listProviderLifecycleResources(env, auth, project);
  const registry = await loadRegistry();
  const targets = await collectDeployTargetProviders();
  assertKnownProviders(resources, registry, new Set(targets.providers.map((provider) => provider.targetKey)));
  const result = await runProjectLifecycleHooks({
    action,
    project: toSafeProjectDto(project, capabilities),
    actor: auth,
    resources: {
      ...resources,
      providerResources: providerResources.map(toSafeProviderLifecycleResource),
    },
  });
  const denials = result.decisions.filter((decision) => !decision.allowed);
  if (result.failed || denials.length > 0) {
    await recordDenial(env, project, auth, denials);
    throw new BindingValidationError(
      'Die Projektvorprüfung wurde mindestens einmal abgelehnt. Es wurden keine Lebenszyklusänderungen vorgenommen.',
      409,
      'lifecycle_preflight_denied',
    );
  }
  return providerResources;
}

async function rawProjectBindings(env: Env, project: ProjectRow): Promise<ProjectBindingRow[]> {
  const admin = await createSupabaseAdminClient(env);
  const { data, error } = await admin.from('project_bindings').select('*')
    .eq('tenant_id', project.tenant_id).eq('project_id', project.id)
    .order('handle', { ascending: true }).limit(200);
  if (error) throw new BindingValidationError('Bindungsbestand konnte nicht geladen werden.', 500, 'project_bindings_read_failed');
  return (data ?? []) as ProjectBindingRow[];
}

function serviceContext(env: Env, auth: VerifiedAuthSession): BindingServiceContext {
  return { env, actor: { kind: 'user', auth } };
}

export async function archiveProject(
  env: Env,
  auth: VerifiedAuthSession,
  projectId: string,
): Promise<SafeProjectDto> {
  const { project, capabilities } = await authorizeCoreProject(env, auth, projectId, 'admin');
  const resources = await getProjectResources(env, project);
  await preflight(env, project, auth, capabilities, resources, 'beforeArchive');
  const admin = await createSupabaseAdminClient(env);
  const { data, error } = await admin.rpc('archive_core_project', {
    p_project_id: project.id,
    p_actor_user_id: auth.userId,
  });
  if (error) throw new BindingValidationError(safeErrorMessage(error, 'Projekt konnte nicht archiviert werden.'), 409, 'project_archive_failed');
  return toSafeProjectDto(data as ProjectRow, capabilities);
}

export async function restoreProject(
  env: Env,
  auth: VerifiedAuthSession,
  projectId: string,
): Promise<SafeProjectDto> {
  const { project, capabilities } = await authorizeCoreProject(env, auth, projectId, 'admin');
  const admin = await createSupabaseAdminClient(env);
  const { data, error } = await admin.rpc('restore_core_project', {
    p_project_id: project.id,
    p_actor_user_id: auth.userId,
  });
  if (error) throw new BindingValidationError(safeErrorMessage(error, 'Projekt konnte nicht wiederhergestellt werden.'), 409, 'project_restore_failed');
  return toSafeProjectDto(data as ProjectRow, capabilities);
}

interface OperationBegin extends ProviderLifecycleOperation {
  status: 'requested' | 'confirmed' | 'failed';
  created: boolean;
  evidenceRef: string | null;
}

async function beginOperation(
  env: Env,
  project: ProjectRow,
  auth: VerifiedAuthSession,
  operation: ResourceDisposition,
  binding: ProjectBindingRow,
  reason: string,
): Promise<OperationBegin> {
  const admin = await createSupabaseAdminClient(env);
  const { data, error } = await admin.rpc('begin_project_lifecycle_operation', {
    p_project_id: project.id,
    p_tenant_id: project.tenant_id,
    p_operation: operation,
    p_provider_key: binding.provider_key,
    p_provider_resource_id: binding.provider_resource_id ?? binding.id,
    p_reason: reason,
    p_actor_user_id: auth.userId,
  });
  if (error || !data) throw new BindingValidationError('Lebenszyklusoperation konnte nicht gestartet werden.', 409, 'lifecycle_operation_failed');
  const value = data as unknown as { operationId?: string; generation?: number; status?: string; created?: boolean; evidenceRef?: string | null };
  const operationId = String(value.operationId ?? '');
  const generation = Number(value.generation ?? 0);
  if (!operationId || !Number.isSafeInteger(generation) || generation < 1) {
    throw new BindingValidationError('Lebenszyklusoperation ist ungültig.', 502, 'lifecycle_operation_invalid');
  }
  return {
    operationId,
    generation,
    status: value.status === 'confirmed' ? 'confirmed' : value.status === 'failed' ? 'failed' : 'requested',
    created: value.created === true,
    evidenceRef: value.evidenceRef ?? null,
  };
}

async function confirmOperation(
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
  if (error) throw new BindingValidationError('Betätigter Lebenszyklusnachweis konnte nicht gespeichert werden.', 500, 'lifecycle_confirm_failed');
}

async function failOperation(env: Env, auth: VerifiedAuthSession, operationId: string): Promise<void> {
  const admin = await createSupabaseAdminClient(env);
  await admin.rpc('fail_project_lifecycle_operation', {
    p_operation_id: operationId,
    p_actor_user_id: auth.userId,
    p_reason: 'Externe Bereinigung fehlgeschlagen; manuelle Prüfung erforderlich.',
  });
}

function lifecycleResourceForBinding(
  binding: ProjectBindingRow,
  provider: RegisteredBindingProvider | undefined,
): ProviderLifecycleResource {
  return {
    providerKey: binding.provider_key,
    pluginId: provider?.pluginId ?? 'unknown',
    tenantId: binding.tenant_id,
    providerResourceId: binding.provider_resource_id ?? binding.id,
    resourceKind: 'binding',
    label: binding.handle,
    status: 'unassigned',
    projectId: null,
    target: toBindingVerificationTarget(binding),
    retainSupported: Boolean(provider?.finalizeProjectResource),
    deleteSupported: Boolean(provider?.deleteExternalResource),
  };
}

async function deleteOneBinding(
  env: Env,
  auth: VerifiedAuthSession,
  project: ProjectRow,
  binding: ProjectBindingRow,
  disposition: ResourceDisposition,
  reason: string,
  registry: LifecycleRegistry,
): Promise<void> {
  const provider = registry.bindingByKey.get(binding.provider_key);
  const detachOperation = await beginOperation(env, project, auth, 'detach', binding, reason);
  if (detachOperation.status === 'failed') {
    throw new BindingValidationError('Eine frühere Lebenszyklusoperation ist fehlgeschlagen. Bitte zuerst manuell abstimmen.', 409, 'lifecycle_operation_pending');
  }

  // Core detach always precedes retain finalization and external deletion.
  if (binding.status !== 'detached') {
    if (!detachOperation.created && detachOperation.status === 'requested') {
      throw new BindingValidationError('Eine frühere Trennung ist nicht bestätigt. Bitte zuerst manuell abstimmen.', 409, 'lifecycle_operation_pending');
    }
    await detachProjectBinding(serviceContext(env, auth), binding.id, reason);
  }

  if (disposition === 'detach') {
    if (provider?.finalizeProjectResource) {
      await finalizeRetainedResource(
        env,
        auth,
        project,
        lifecycleResourceForBinding(binding, provider),
        reason,
      );
    }
    if (detachOperation.status !== 'confirmed') {
      await confirmOperation(env, auth, detachOperation, `core-detach:${binding.id}`, 'Binding getrennt; externe Ressource unverändert.');
    }
    return;
  }

  if (detachOperation.status !== 'confirmed') {
    await confirmOperation(env, auth, detachOperation, `core-detach:${binding.id}`, 'Binding für externe Löschung getrennt.');
  }
  const operation = await beginOperation(env, project, auth, 'external_delete', binding, reason);
  if (operation.status === 'failed') {
    throw new BindingValidationError('Eine frühere Löschung ist fehlgeschlagen. Bitte zuerst manuell abstimmen.', 409, 'lifecycle_operation_pending');
  }
  if (operation.status === 'confirmed') return;
  if (!operation.created && operation.status === 'requested') {
    throw new BindingValidationError('Eine frühere Löschung ist nicht bestätigt. Bitte zuerst manuell abstimmen.', 409, 'lifecycle_operation_pending');
  }
  if (!provider?.deleteExternalResource) {
    throw new BindingValidationError('Dieser Anbieter unterstützt keine externe Löschung.', 409, 'external_delete_unsupported');
  }

  try {
    const evidence = await withBindingTimeout(new AbortController().signal, 5_000, (signal) =>
      provider.deleteExternalResource!({
        env,
        signal,
        actor: { kind: 'user', auth },
        lifecycleOperation: operation,
      }, toBindingVerificationTarget(binding)));
    // Provider confirmation and this Core confirmation are idempotent. A
    // confirmation-write failure leaves requested work for reconciliation.
    await confirmOperation(env, auth, operation, evidence.evidenceRef, 'Externe Ressource nach Bestätigung gelöscht.');
  } catch (error) {
    await failOperation(env, auth, operation.operationId);
    throw new BindingValidationError('Externe Bereinigung fehlgeschlagen. Der Vorgang ist unvollständig.', 409, 'lifecycle_incomplete');
  }
}

export async function deleteProject(
  env: Env,
  auth: VerifiedAuthSession,
  projectId: string,
  input: {
    contentDisposition: ContentDisposition;
    targetProjectId?: string | null;
    resourceDispositions: Record<string, ResourceDisposition>;
    providerResourceDispositions: Record<string, 'retain' | 'external_delete'>;
    reason: string;
  },
): Promise<{ deleted: true; projectId: string }> {
  const { project, capabilities } = await authorizeCoreProject(env, auth, projectId, 'admin');
  if (project.status !== 'archived') {
    throw new BindingValidationError('Archivieren Sie das Projekt vor dem endgültigen Löschen.', 409, 'archive_first');
  }
  const reason = assertSafeText(input.reason, 'reason');
  if (!['reassign', 'share', 'delete'].includes(input.contentDisposition)) {
    throw new BindingValidationError('Eine eindeutige Content-Behandlung ist erforderlich.', 422, 'content_disposition_required');
  }
  const resources = await getProjectResources(env, project);
  const registry = await loadRegistry();
  const providerResources = await preflight(env, project, auth, capabilities, resources, 'beforeDelete');
  const bindings = await rawProjectBindings(env, project);
  const live = bindings.filter((binding) => binding.status !== 'detached');
  for (const binding of live) {
    const disposition = input.resourceDispositions[binding.id];
    if (disposition !== 'detach' && disposition !== 'external_delete') {
      throw new BindingValidationError('Für jedes Binding ist eine eindeutige Ressourcenbehandlung erforderlich.', 422, 'resource_disposition_required');
    }
    if (disposition === 'external_delete' && !registry.bindingByKey.get(binding.provider_key)?.deleteExternalResource) {
      throw new BindingValidationError('Mindestens ein Anbieter unterstützt die gewünschte externe Löschung nicht.', 409, 'external_delete_unsupported');
    }
  }

  for (const resource of providerResources) {
    const key = `${resource.providerKey}:${resource.providerResourceId}`;
    const disposition = input.providerResourceDispositions[key];
    if (disposition !== 'retain' && disposition !== 'external_delete') {
      throw new BindingValidationError('Für jede registrierte Ressource ist eine eindeutige Behandlung erforderlich.', 422, 'resource_disposition_required');
    }
    if (disposition === 'external_delete'
      && (resource.resourceKind !== 'binding' || !resource.target || !resource.deleteSupported)) {
      throw new BindingValidationError('Mindestens ein Anbieter unterstützt die gewünschte externe Löschung nicht.', 409, 'external_delete_unsupported');
    }
  }

  const admin = await createSupabaseAdminClient(env);
  const { error: preflightError } = await admin.rpc('preflight_core_project_delete', {
    p_project_id: project.id,
    p_actor_user_id: auth.userId,
    p_content_disposition: input.contentDisposition,
    p_target_project_id: input.targetProjectId ?? null,
  });
  if (preflightError) {
    throw new BindingValidationError(safeErrorMessage(preflightError, 'Die Löschvorprüfung ist fehlgeschlagen.'), 409, 'delete_preflight_failed');
  }

  for (const binding of bindings) {
    const disposition = input.resourceDispositions[binding.id];
    if (!disposition) continue; // Detached history needs no new disposition.
    await deleteOneBinding(env, auth, project, binding, disposition, reason, registry);
  }

  for (const resource of providerResources) {
    const key = `${resource.providerKey}:${resource.providerResourceId}`;
    const disposition = input.providerResourceDispositions[key];
    if (disposition === 'retain') {
      await finalizeRetainedResource(env, auth, project, resource, reason);
    } else {
      await deleteUnboundProviderResource(env, auth, project, resource, reason);
    }
  }

  const { data, error } = await admin.rpc('finalize_core_project_delete', {
    p_project_id: project.id,
    p_actor_user_id: auth.userId,
    p_content_disposition: input.contentDisposition,
    p_target_project_id: input.targetProjectId ?? null,
    p_reason: reason,
  });
  if (error) {
    throw new BindingValidationError(safeErrorMessage(error, 'Das Projekt konnte nicht vollständig gelöscht werden.'), 409, 'lifecycle_incomplete');
  }
  return { deleted: true, projectId: String((data as { projectId?: string } | null)?.projectId ?? project.id) };
}
