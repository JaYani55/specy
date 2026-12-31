import { createSupabaseAdminClient, type Env } from './supabase.ts';
import type { VerifiedAuthSession } from './auth.ts';
import {
  collectBindingProviders,
  requireBindingProvider,
  type BindingActorContext,
  type BindingKind,
  type BindingProviderRegistry,
  type BindingStatus,
  type BindingVerificationTarget,
  type LiveBindingStatus,
  type ProjectBindingRow,
  type ProviderCallContext,
} from './bindingHooks.ts';
import {
  requireDeployTargetProvider,
  type ProjectDeployTargetRow,
} from './deployTargetHooks.ts';
import { getProjectCapabilities, assertProjectCapability } from './projectAuthz.ts';
import { requireActiveProject, resolveCoreProject } from './projectIdentity.ts';
import type { ProjectCapability } from './projectTypes.ts';
import {
  assertHandle,
  assertNoSensitiveData,
  assertProjectKey,
  assertProviderKey,
  assertProviderResourceId,
  assertSafeText,
  assertStableRevision,
  BindingValidationError,
  canonicalJson,
  hasRootConsoleSession,
  parseBindingsManifest,
  safeErrorMessage,
  scrubBaseline,
  sha256Hex,
  withBindingTimeout,
} from './bindingValidation.ts';

export interface BindingServiceContext {
  env: Env;
  actor: BindingActorContext;
  signal?: AbortSignal;
}

export interface CreateProjectBindingInput {
  tenantId: string;
  projectKey: string;
  projectId?: string;
  handle: string;
  kind: BindingKind;
  providerKey: string;
  providerResourceId?: string | null;
  config?: Record<string, unknown>;
  secretRef?: string | null;
  reason?: string;
}

export interface BindingStatusFilter {
  tenantId: string;
  providerKey: string;
  providerResourceId: string | null;
}

export interface BindingStatusPatch {
  status: BindingStatus;
  reason: string;
  generation: number;
  mode?: 'provider_sync' | 'explicit_verify';
  checkedAt?: string;
  verifiedAt?: string | null;
}

export interface BindingListFilter {
  tenantId?: string;
  projectId?: string;
  providerKey?: string;
  kind?: BindingKind;
  status?: BindingStatus;
  search?: string;
  limit?: number;
  offset?: number;
}

export interface ManifestDrift {
  missingHandles: string[];
  orphanedHandles: string[];
  providerOrKindMismatch: string[];
  notReady: string[];
  invalidProviders: string[];
  ready: boolean;
}

export interface ReconcileDeployTargetInput {
  tenantId: string;
  projectKey: string;
  projectId?: string;
  deployTargetKey: string;
  targetConfig: Record<string, unknown>;
  isDefault: boolean;
  status: 'pending' | 'ready' | 'error' | 'disabled';
  reason?: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SEARCH_RE = /^[a-zA-Z0-9_.:/ -]{1,128}$/;

function providerContext(ctx: BindingServiceContext): ProviderCallContext {
  return {
    env: ctx.env,
    signal: ctx.signal ?? new AbortController().signal,
    actor: ctx.actor,
  };
}

async function userAuth(
  ctx: BindingServiceContext,
  tenantId: string,
  superAdminOnly = false,
  capability: ProjectCapability = 'resourcesManage',
): Promise<VerifiedAuthSession> {
  if (ctx.actor.kind !== 'user') {
    throw new BindingValidationError('Benutzerkontext erforderlich.', 403, 'user_context_required');
  }
  const auth = ctx.actor.auth;
  if (!hasRootConsoleSession(auth)) {
    throw new BindingValidationError('Eine aktuelle Root-Konsolen-Sitzung ist erforderlich.', 403, 'console_scope_required');
  }
  if (superAdminOnly) {
    if (!auth.roles.includes('super-admin')) {
      throw new BindingValidationError('Super-Admin-Berechtigung erforderlich.', 403, 'super_admin_required');
    }
    return auth;
  }
  const capabilities = await getProjectCapabilities(ctx.env, auth, tenantId);
  assertProjectCapability(capabilities, capability);
  return auth;
}

function assertSystemProvider(ctx: BindingServiceContext, providerKey: string): void {
  if (ctx.actor.kind !== 'system') {
    throw new BindingValidationError('Systemkontext erforderlich.', 403, 'system_context_required');
  }
  if (ctx.actor.providerKey !== providerKey) {
    throw new BindingValidationError('Systemkontext darf nur den eigenen Provider verändern.', 403, 'provider_scope_required');
  }
  assertSafeText(ctx.actor.reason, 'system reason');
}

async function assertReadWriteActor(ctx: BindingServiceContext, tenantId: string): Promise<void> {
  if (ctx.actor.kind === 'system') {
    assertSafeText(ctx.actor.reason, 'system reason');
    return;
  }
  await userAuth(ctx, tenantId);
}

/** Deploy compilation requires the explicit projects.deploy capability. */
async function assertDeployActor(ctx: BindingServiceContext, tenantId: string): Promise<void> {
  if (ctx.actor.kind === 'system') {
    assertSafeText(ctx.actor.reason, 'system reason');
    return;
  }
  await userAuth(ctx, tenantId, false, 'deploy');
}

export function toBindingVerificationTarget(row: ProjectBindingRow): BindingVerificationTarget {
  return {
    tenantId: row.tenant_id,
    projectKey: row.project_key,
    projectId: row.project_id ?? undefined,
    handle: row.handle,
    kind: row.kind,
    providerKey: row.provider_key,
    providerResourceId: row.provider_resource_id,
    config: row.config_json ?? {},
  };
}

function asBindingRow(value: unknown): ProjectBindingRow {
  const row = value as ProjectBindingRow;
  return { ...row, config_json: row.config_json ?? {} };
}

function asDeployTargetRow(value: unknown): ProjectDeployTargetRow {
  const row = value as ProjectDeployTargetRow;
  return { ...row, target_config: row.target_config ?? {} };
}

async function getBindingRow(env: Env, bindingId: string): Promise<ProjectBindingRow> {
  if (!UUID_RE.test(bindingId)) throw new BindingValidationError('Ungültige Binding-ID.', 400);
  const admin = await createSupabaseAdminClient(env);
  const { data, error } = await admin.from('project_bindings').select('*').eq('id', bindingId).maybeSingle();
  if (error) throw new BindingValidationError(safeErrorMessage(error, 'Binding konnte nicht geladen werden.'), 500, 'binding_read_failed');
  if (!data) throw new BindingValidationError('Binding nicht gefunden.', 404, 'binding_not_found');
  return asBindingRow(data);
}

async function getDeployTargetRow(env: Env, targetId: string): Promise<ProjectDeployTargetRow> {
  if (!UUID_RE.test(targetId)) throw new BindingValidationError('Ungültige Deploy-Target-ID.', 400);
  const admin = await createSupabaseAdminClient(env);
  const { data, error } = await admin.from('project_deploy_targets').select('*').eq('id', targetId).maybeSingle();
  if (error) throw new BindingValidationError(safeErrorMessage(error, 'Deploy-Ziel konnte nicht geladen werden.'), 500, 'deploy_target_read_failed');
  if (!data) throw new BindingValidationError('Deploy-Ziel nicht gefunden.', 404, 'deploy_target_not_found');
  return asDeployTargetRow(data);
}

function mapRpcError(error: unknown, fallback: string): BindingValidationError {
  const record = error as { code?: string; message?: string };
  if (record?.code === '23505' || /duplicate key|unique constraint/i.test(record?.message ?? '')) {
    return new BindingValidationError('Handle oder exklusive Ressource ist bereits live vergeben.', 409, 'binding_conflict');
  }
  return new BindingValidationError(safeErrorMessage(error, fallback), 500, 'binding_write_failed');
}

export async function createProjectBinding(
  ctx: BindingServiceContext,
  input: CreateProjectBindingInput,
): Promise<ProjectBindingRow> {
  const auth = await userAuth(ctx, input.tenantId, false, 'resourcesManage');
  const tenantId = input.tenantId;
  const requestedProjectKey = assertProjectKey(input.projectKey);
  const project = requireActiveProject(await resolveCoreProject(
    ctx.env,
    tenantId,
    input.projectId ?? requestedProjectKey,
  ));
  const projectKey = project.legacy_key ?? project.id;
  const handle = assertHandle(input.handle);
  const providerKey = assertProviderKey(input.providerKey);
  const provider = await requireBindingProvider(providerKey);
  if (!provider.supportedKinds.includes(input.kind)) {
    throw new BindingValidationError(`Provider '${providerKey}' unterstützt Kind '${input.kind}' nicht.`);
  }
  const sharing = provider.resourceSharing ?? 'shared';
  let resourceId = assertProviderResourceId(input.providerResourceId ?? null);
  if (provider.resourceIdSchema) {
    if (resourceId === null) throw new BindingValidationError('provider_resource_id ist für diesen Provider erforderlich.');
    resourceId = provider.resourceIdSchema.parse(resourceId) as string;
  }
  if (sharing === 'exclusive' && resourceId === null) {
    throw new BindingValidationError('Exklusive Ressourcen benötigen provider_resource_id.');
  }
  const config = provider.configSchema.parse(input.config ?? {}) as Record<string, unknown>;
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new BindingValidationError('config muss ein JSON-Objekt sein.');
  }
  assertNoSensitiveData(config, 'config');
  const secretRef = input.secretRef === null || input.secretRef === undefined
    ? null
    : assertSafeText(input.secretRef, 'secret_ref', 256);
  const reason = assertSafeText(input.reason ?? 'Projekt-Binding verifiziert und erstellt.', 'reason');

  const admin = await createSupabaseAdminClient(ctx.env);
  const { data: existingHandles, error: handleError } = await admin
    .from('project_bindings')
    .select('*')
    .eq('tenant_id', tenantId)
    .eq('project_id', project.id)
    .eq('handle', handle)
    .neq('status', 'detached');
  if (handleError) throw mapRpcError(handleError, 'Binding-Vorkonfliktprüfung fehlgeschlagen.');
  const existing = (existingHandles ?? [])[0] as ProjectBindingRow | undefined;
  if (existing) {
    if (existing.provider_key === providerKey
      && existing.provider_resource_id === resourceId
      && existing.kind === input.kind
      && canonicalJson(existing.config_json ?? {}) === canonicalJson(config)) {
      return asBindingRow(existing);
    }
    throw new BindingValidationError('Dieser Handle ist bereits live mit einer anderen Ressource oder Konfiguration vergeben.', 409, 'binding_conflict');
  }

  if (sharing === 'exclusive' && resourceId !== null) {
    const { data: resourceRows, error: resourceError } = await admin
      .from('project_bindings')
      .select('id')
      .eq('provider_key', providerKey)
      .eq('tenant_id', tenantId)
      .eq('provider_resource_id', resourceId)
      .eq('resource_sharing', 'exclusive')
      .neq('status', 'detached')
      .limit(1);
    if (resourceError) throw mapRpcError(resourceError, 'Ressourcen-Vorkonfliktprüfung fehlgeschlagen.');
    if ((resourceRows ?? []).length > 0) {
      throw new BindingValidationError('Diese exklusive Ressource ist bereits an ein anderes Projekt gebunden.', 409, 'resource_conflict');
    }
  }

  const target: BindingVerificationTarget = {
    tenantId,
    projectKey,
    projectId: project.id,
    handle,
    kind: input.kind,
    providerKey,
    providerResourceId: resourceId,
    config,
  };
  const callCtx = providerContext(ctx);
  const ticket = await withBindingTimeout(callCtx.signal, 5_000, (signal) =>
    provider.beginVerification({ ...callCtx, signal }, target));
  if (!Number.isSafeInteger(ticket.generation) || ticket.generation < 0) {
    throw new BindingValidationError('Anbieter lieferte eine ungültige Verifikationsgeneration.', 502, 'invalid_generation');
  }
  const probe = await withBindingTimeout(callCtx.signal, 5_000, (signal) =>
    provider.verifyBinding({ ...callCtx, signal }, target));
  assertStableRevision(probe.revision);
  if (probe.status !== 'ready') {
    throw new BindingValidationError(
      assertSafeText(probe.statusMessage ?? 'Die initiale Anbieterprüfung ist nicht erfolgreich.', 'verification', 500),
      409,
      'initial_verification_failed',
    );
  }

  const now = new Date().toISOString();
  const { data: createdId, error: createError } = await admin.rpc('create_core_project_binding', {
    p_project_id: project.id,
    p_tenant_id: tenantId,
    p_handle: handle,
    p_kind: input.kind,
    p_provider_key: providerKey,
    p_provider_resource_id: resourceId,
    p_resource_sharing: sharing,
    p_config_json: config,
    p_secret_ref: secretRef,
    p_status: 'ready',
    p_status_message: probe.statusMessage ?? 'Erfolgreich verifiziert.',
    p_generation: ticket.generation,
    p_checked_at: now,
    p_verified_at: now,
    p_created_by: auth.userId,
    p_action: 'verify',
    p_reason: reason,
  });
  if (createError) throw mapRpcError(createError, 'Binding konnte nicht erstellt werden.');
  return getBindingRow(ctx.env, createdId as string);
}

export async function updateProjectBindingStatus(
  ctx: BindingServiceContext,
  filter: BindingStatusFilter,
  patch: BindingStatusPatch,
): Promise<string> {
  const tenantId = assertProjectKey(filter.tenantId);
  const providerKey = assertProviderKey(filter.providerKey);
  const resourceId = assertProviderResourceId(filter.providerResourceId);
  if (ctx.actor.kind === 'system') {
    assertSystemProvider(ctx, providerKey);
  } else {
    await userAuth(ctx, tenantId, false, 'resourcesManage');
  }
  const mode = patch.mode ?? 'provider_sync';
  if (!['provider_sync', 'explicit_verify'].includes(mode)) {
    throw new BindingValidationError('Ungültiger Statusmodus.', 422);
  }
  if (!Number.isSafeInteger(patch.generation) || patch.generation < 0) {
    throw new BindingValidationError('Ungültige Evidenzgeneration.', 422);
  }
  const reason = assertSafeText(patch.reason, 'reason');
  const checkedAt = patch.checkedAt ?? new Date().toISOString();
  const verifiedAt = patch.verifiedAt === undefined
    ? patch.status === 'ready' ? checkedAt : null
    : patch.verifiedAt;
  const admin = await createSupabaseAdminClient(ctx.env);
  const { data, error } = await admin.rpc('sync_project_binding_provider_status', {
    p_provider_key: providerKey,
    p_tenant_id: tenantId,
    p_resource_id: resourceId,
    p_mode: mode,
    p_status: patch.status,
    p_reason: reason,
    p_generation: patch.generation,
    p_checked_at: checkedAt,
    p_verified_at: verifiedAt,
    p_actor_kind: ctx.actor.kind,
    p_actor_user_id: ctx.actor.kind === 'user' ? ctx.actor.auth.userId : null,
  });
  if (error) throw mapRpcError(error, 'Binding-Status konnte nicht aktualisiert werden.');
  return typeof data === 'string' ? data : 'updated';
}

export async function verifyProjectBinding(
  ctx: BindingServiceContext,
  bindingId: string,
): Promise<ProjectBindingRow> {
  const row = await getBindingRow(ctx.env, bindingId);
  await userAuth(ctx, row.tenant_id, false, 'resourcesManage');
  if (row.project_id) requireActiveProject(await resolveCoreProject(ctx.env, row.tenant_id, row.project_id));
  if (row.status === 'detached') {
    throw new BindingValidationError('Detached Bindings sind unveränderliche Historie und können nicht reaktiviert werden.', 409, 'detached_immutable');
  }
  const provider = await requireBindingProvider(row.provider_key);
  const target = toBindingVerificationTarget(row);
  const callCtx = providerContext(ctx);
  const ticket = await withBindingTimeout(callCtx.signal, 5_000, (signal) =>
    provider.beginVerification({ ...callCtx, signal }, target));
  if (!Number.isSafeInteger(ticket.generation) || ticket.generation < 0) {
    throw new BindingValidationError('Anbieter lieferte eine ungültige Verifikationsgeneration.', 502, 'invalid_generation');
  }

  let status: LiveBindingStatus;
  let reason: string;
  try {
    const probe = await withBindingTimeout(callCtx.signal, 5_000, (signal) =>
      provider.verifyBinding({ ...callCtx, signal }, target));
    assertStableRevision(probe.revision);
    status = probe.status;
    reason = assertSafeText(probe.statusMessage ?? `Verifikation abgeschlossen: ${probe.status}.`, 'verification');
  } catch (error) {
    status = 'error';
    reason = safeErrorMessage(error, 'Die Anbieterprüfung ist fehlgeschlagen.');
  }
  const now = new Date().toISOString();
  await updateProjectBindingStatus(ctx, {
    tenantId: row.tenant_id,
    providerKey: row.provider_key,
    providerResourceId: row.provider_resource_id,
  }, {
    status,
    reason,
    generation: ticket.generation,
    mode: 'explicit_verify',
    checkedAt: now,
    verifiedAt: status === 'ready' ? now : null,
  });
  return getBindingRow(ctx.env, bindingId);
}

export async function detachProjectBinding(
  ctx: BindingServiceContext,
  bindingId: string,
  reason: string,
): Promise<ProjectBindingRow> {
  const row = await getBindingRow(ctx.env, bindingId);
  await userAuth(ctx, row.tenant_id, false, 'resourcesManage');
  // Detach remains available in the archived delete saga and never deletes the
  // external resource. Verification and creation still require an active project.
  if (row.status === 'detached') return row;
  const safeReason = assertSafeText(reason, 'reason');
  await updateProjectBindingStatus(ctx, {
    tenantId: row.tenant_id,
    providerKey: row.provider_key,
    providerResourceId: row.provider_resource_id,
  }, {
    status: 'detached',
    reason: safeReason,
    generation: row.provider_evidence_generation,
    mode: 'provider_sync',
    verifiedAt: null,
  });
  return getBindingRow(ctx.env, bindingId);
}

export async function listProjectBindings(
  ctx: BindingServiceContext,
  filter: BindingListFilter = {},
): Promise<{ rows: ProjectBindingRow[]; total: number }> {
  if (filter.tenantId) await userAuth(ctx, filter.tenantId, false, 'resourcesRead');
  else await userAuth(ctx, '', true);
  const env = ctx.env;
  const limit = Math.min(Math.max(filter.limit ?? 50, 1), 100);
  const offset = Math.max(filter.offset ?? 0, 0);
  const admin = await createSupabaseAdminClient(env);
  let query = admin.from('project_bindings').select('*', { count: 'exact' })
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);
  if (filter.tenantId) query = query.eq('tenant_id', assertProjectKey(filter.tenantId));
  if (filter.projectId) query = query.eq('project_id', filter.projectId);
  if (filter.providerKey) query = query.eq('provider_key', assertProviderKey(filter.providerKey));
  if (filter.kind) query = query.eq('kind', filter.kind);
  if (filter.status) query = query.eq('status', filter.status);
  if (filter.search) {
    const search = filter.search.trim();
    if (!SEARCH_RE.test(search)) throw new BindingValidationError('Ungültige Suche.', 422);
    const escaped = search.replace(/[\\%_]/g, (char) => `\\${char}`);
    query = query.or(`project_key.ilike.%${escaped}%,handle.ilike.%${escaped}%,provider_resource_id.ilike.%${escaped}%`);
  }
  const { data, error, count } = await query;
  if (error) throw new BindingValidationError(safeErrorMessage(error, 'Bindings konnten nicht geladen werden.'), 500, 'binding_list_failed');
  return { rows: (data ?? []).map(asBindingRow), total: count ?? 0 };
}

export async function listDeployTargets(
  ctx: BindingServiceContext,
  filter: { tenantId?: string; projectId?: string; projectKey?: string; deployTargetKey?: string; status?: string; limit?: number; offset?: number } = {},
): Promise<{ rows: ProjectDeployTargetRow[]; total: number }> {
  if (filter.tenantId) await userAuth(ctx, filter.tenantId, false, 'resourcesRead');
  else if (ctx.actor.kind === 'user') await userAuth(ctx, '', true);
  else assertSafeText(ctx.actor.reason, 'system reason');
  const env = ctx.env;
  const limit = Math.min(Math.max(filter.limit ?? 100, 1), 200);
  const offset = Math.max(filter.offset ?? 0, 0);
  const admin = await createSupabaseAdminClient(env);
  let query = admin.from('project_deploy_targets').select('*', { count: 'exact' })
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);
  if (filter.tenantId) query = query.eq('tenant_id', assertProjectKey(filter.tenantId));
  if (filter.projectKey) {
    const requestedKey = assertProjectKey(filter.projectKey);
    if (filter.tenantId) {
      const project = await resolveCoreProject(ctx.env, filter.tenantId, requestedKey);
      query = query.eq('project_id', project.id);
    } else {
      query = query.eq('project_key', requestedKey);
    }
  }
  if (filter.projectId) query = query.eq('project_id', filter.projectId);
  if (filter.deployTargetKey) query = query.eq('deploy_target_key', assertProviderKey(filter.deployTargetKey));
  if (filter.status) query = query.eq('status', filter.status);
  const { data, error, count } = await query;
  if (error) throw new BindingValidationError(safeErrorMessage(error, 'Deploy-Ziele konnten nicht geladen werden.'), 500, 'deploy_target_list_failed');
  return { rows: (data ?? []).map(asDeployTargetRow), total: count ?? 0 };
}

export async function reconcileProjectDeployTarget(
  ctx: BindingServiceContext,
  input: ReconcileDeployTargetInput,
): Promise<ProjectDeployTargetRow> {
  await userAuth(ctx, input.tenantId, false, 'resourcesManage');
  const requestedProjectKey = assertProjectKey(input.projectKey);
  const project = await resolveCoreProject(
    ctx.env,
    input.tenantId,
    input.projectId ?? requestedProjectKey,
  );
  if (input.status !== 'disabled') requireActiveProject(project);
  const projectKey = project.legacy_key ?? project.id;
  const targetKey = assertProviderKey(input.deployTargetKey);
  const provider = await requireDeployTargetProvider(targetKey);
  const config = provider.targetConfigSchema.parse(input.targetConfig) as Record<string, unknown>;
  assertNoSensitiveData(config, 'target_config');
  const managedArrays = Array.isArray(config.managedArrays)
    ? config.managedArrays.filter((entry): entry is string => typeof entry === 'string')
    : ['d1_databases'];
  const baseline = scrubBaseline(config.baseline ?? {}, managedArrays);
  const baselineHash = await sha256Hex(canonicalJson(baseline));
  const packageBaseline = scrubBaseline(config.packageBaseline ?? {
    name: projectKey,
    private: true,
    type: 'module',
    dependencies: {},
  }, []);
  const packageBaselineHash = await sha256Hex(canonicalJson(packageBaseline));
  const normalizedConfig = { ...config, baseline, baselineHash, packageBaseline, packageBaselineHash };
  const admin = await createSupabaseAdminClient(ctx.env);
  const { data: targetId, error } = await admin.rpc('reconcile_core_project_deploy_target', {
    p_project_id: project.id,
    p_tenant_id: input.tenantId,
    p_deploy_target_key: targetKey,
    p_target_config: normalizedConfig,
    p_is_default: input.isDefault,
    p_status: input.status,
  });
  if (error) throw mapRpcError(error, 'Deploy-Ziel konnte nicht gespeichert werden.');
  return getDeployTargetRow(ctx.env, targetId as string);
}

import { defaultBindingsManifest } from './bindingsManifest.ts';

export async function reconcileManifestIntents(
  ctx: BindingServiceContext,
  tenantId: string,
  projectKey: string,
  manifestInput: unknown,
): Promise<ManifestDrift> {
  await assertDeployActor(ctx, tenantId);
  const project = requireActiveProject(await resolveCoreProject(ctx.env, tenantId, projectKey));
  const registry: BindingProviderRegistry = await collectBindingProviders();
  if (registry.errors.length > 0) throw new BindingValidationError(registry.errors.join('; '), 409, 'provider_registry_invalid');
  const admin = await createSupabaseAdminClient(ctx.env);
  const { data, error } = await admin.from('project_bindings').select('*')
    .eq('tenant_id', tenantId).eq('project_id', project.id).limit(1000);
  if (error) throw new BindingValidationError(safeErrorMessage(error, 'Manifest-Abgleich fehlgeschlagen.'), 500, 'manifest_reconcile_failed');
  const rows = (data ?? []).map(asBindingRow);
  const manifest = manifestInput === undefined ? defaultBindingsManifest(rows) : parseBindingsManifest(manifestInput);
  const byHandle = new Map(rows.map((row) => [row.handle, row]));
  const drift: ManifestDrift = {
    missingHandles: [],
    orphanedHandles: [],
    providerOrKindMismatch: [],
    notReady: [],
    invalidProviders: [],
    ready: false,
  };
  const registered = new Set(registry.providers.map((provider) => provider.providerKey));
  for (const [handle, intent] of Object.entries(manifest.bindings)) {
    const row = byHandle.get(handle);
    if (!row || row.status === 'detached') {
      drift.missingHandles.push(handle);
      continue;
    }
    if (!registered.has(intent.providerKey)) drift.invalidProviders.push(handle);
    if (row.provider_key !== intent.providerKey || row.kind !== intent.kind) {
      drift.providerOrKindMismatch.push(handle);
    }
    if (row.status !== 'ready') drift.notReady.push(handle);
  }
  for (const row of rows) {
    if (row.status === 'ready' && !manifest.bindings[row.handle]) drift.orphanedHandles.push(row.handle);
  }
  drift.ready = drift.missingHandles.length === 0
    && drift.orphanedHandles.length === 0
    && drift.providerOrKindMismatch.length === 0
    && drift.notReady.length === 0
    && drift.invalidProviders.length === 0;
  return drift;
}

/** Deploy-scoped reads require projects.deploy and an active Core project. */
export async function listProjectBindingsForDeploy(
  ctx: BindingServiceContext,
  tenantId: string,
  projectKey: string,
): Promise<ProjectBindingRow[]> {
  await assertDeployActor(ctx, tenantId);
  const project = requireActiveProject(await resolveCoreProject(ctx.env, tenantId, projectKey));
  const admin = await createSupabaseAdminClient(ctx.env);
  const { data, error } = await admin.from('project_bindings').select('*')
    .eq('tenant_id', tenantId).eq('project_id', project.id).limit(1000);
  if (error) throw new BindingValidationError(safeErrorMessage(error, 'Deploy-Bindings konnten nicht geladen werden.'), 500, 'deploy_binding_list_failed');
  return (data ?? []).map(asBindingRow);
}

export async function getDeployTargetForCompile(
  ctx: BindingServiceContext,
  tenantId: string,
  projectKey: string,
  deployTargetKey: string,
): Promise<ProjectDeployTargetRow> {
  await assertDeployActor(ctx, tenantId);
  const project = requireActiveProject(await resolveCoreProject(ctx.env, tenantId, projectKey));
  const admin = await createSupabaseAdminClient(ctx.env);
  const { data, error } = await admin.from('project_deploy_targets').select('*')
    .eq('tenant_id', tenantId).eq('project_id', project.id)
    .eq('deploy_target_key', deployTargetKey).maybeSingle();
  if (error) throw new BindingValidationError(safeErrorMessage(error, 'Deploy-Ziel konnte nicht geladen werden.'), 500, 'deploy_target_read_failed');
  if (!data) throw new BindingValidationError('Deploy-Ziel nicht gefunden.', 404, 'deploy_target_not_found');
  return asDeployTargetRow(data);
}

/** Write-after-confirm deployment timestamp for an opted-in target. */
export async function markDeployTargetDeployed(
  ctx: BindingServiceContext,
  targetId: string,
  deployedAt = new Date().toISOString(),
): Promise<ProjectDeployTargetRow> {
  const target = await getDeployTargetRow(ctx.env, targetId);
  await assertDeployActor(ctx, target.tenant_id);
  if (target.project_id) requireActiveProject(await resolveCoreProject(ctx.env, target.tenant_id, target.project_id));
  const admin = await createSupabaseAdminClient(ctx.env);
  const { error } = await admin.from('project_deploy_targets')
    .update({ last_deployed_at: deployedAt })
    .eq('id', targetId);
  if (error) throw new BindingValidationError(safeErrorMessage(error, 'Deploy-Zeitstempel konnte nicht gespeichert werden.'), 500, 'deploy_timestamp_failed');
  return getDeployTargetRow(ctx.env, targetId);
}

/** Internal inventory helper for provider-reported unbound-resource counts. */
export async function countLiveBindingResources(
  ctx: BindingServiceContext,
  providerKey: string,
): Promise<number> {
  const key = assertProviderKey(providerKey);
  if (ctx.actor.kind === 'system') assertSystemProvider(ctx, key);
  else await userAuth(ctx, '', true);
  const admin = await createSupabaseAdminClient(ctx.env);
  const { data, error } = await admin.from('project_bindings')
    .select('provider_resource_id').eq('provider_key', key).neq('status', 'detached');
  if (error) throw new BindingValidationError(safeErrorMessage(error, 'Binding-Inventar fehlgeschlagen.'), 500, 'binding_inventory_failed');
  return new Set((data ?? []).map((row) => (row as { provider_resource_id: string | null }).provider_resource_id).filter(Boolean)).size;
}

/** Returns all rows for overview aggregation; callers must be super-admin. */
export async function listAllBindingStatusRows(ctx: BindingServiceContext): Promise<ProjectBindingRow[]> {
  await userAuth(ctx, '', true);
  const admin = await createSupabaseAdminClient(ctx.env);
  const { data, error } = await admin.from('project_bindings').select('*').limit(10_000);
  if (error) throw new BindingValidationError(safeErrorMessage(error, 'Binding-Übersicht fehlgeschlagen.'), 500, 'binding_overview_failed');
  return (data ?? []).map(asBindingRow);
}
