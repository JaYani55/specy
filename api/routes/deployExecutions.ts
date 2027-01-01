import { Hono, type Context } from 'hono';
import { zipSync } from 'fflate';
import { z } from 'zod';
import { requireAuthSession, type VerifiedAuthSession } from '../lib/auth.ts';
import { createSupabaseAdminClient, type Env } from '../lib/supabase.ts';
import {
  assertSafeText,
  BindingValidationError,
  canonicalJson,
  hasRootConsoleSession,
  sha256Hex,
} from '../lib/bindingValidation.ts';
import { authorizeCoreProject, getProjectCapabilities } from '../lib/projectAuthz.ts';
import { getCoreProject } from '../lib/projectIdentity.ts';
import type { ProjectCapabilities, ProjectCapability, ProjectRow } from '../lib/projectTypes.ts';
import {
  syncDeployTargetAliases,
  DeployTargetRegistryError,
  requireDeployTargetAlias,
  requireDeployTargetProvider,
} from '../lib/deployTargetHooks.ts';
import {
  DeployExecutionError,
  type CandidateExecution,
  type DeployExecutionRecord,
  type DeployTargetAliasRegistration,
  type EngineReceipt,
  type ExecutionStart,
  type VerifiedActorRequest,
} from '../lib/deployExecutionEngine.ts';
import {
  SupabaseDeployExecutionStore,
  type CompilationReceiptRecord,
  type DeployApprovalRecord,
  type DeployBundleRecord,
  type DeployExecutionStore,
  type DeployTargetConfigRecord,
} from '../lib/deployExecutionStore.ts';
import { createDeployExecutionDispatcher, drainDeployExecutionOutbox } from '../lib/deployExecutionDispatcher.ts';
import {
  createBundleManifest,
  hashArchiveFile,
  hashArchiveFiles,
  parseMultipartArchives,
  type ArchiveFile,
} from '../lib/deployArchiveStream.ts';
import type { ProviderCallContext } from '../lib/bindingHooks.ts';

const deployExecutions = new Hono<{ Bindings: Env }>();
type DeployContext = Context<{ Bindings: Env }>;
type Capability = ProjectCapability;

interface OperationContext {
  kind: 'deploy' | 'retry' | 'promote' | 'rollback';
  attempt: number;
  parentExecutionId?: string;
  bundle: DeployBundleRecord;
  receipt: CompilationReceiptRecord;
  target: DeployTargetConfigRecord;
  alias: DeployTargetAliasRegistration;
}

function systemContext(env: Env, providerKey: string): ProviderCallContext {
  return {
    env,
    signal: new AbortController().signal,
    actor: { kind: 'system', providerKey, reason: 'deploy execution HTTP route' },
  };
}

async function drainCommittedOutbox(env: Env): Promise<void> {
  try {
    await drainDeployExecutionOutbox(env);
  } catch (error) {
    // The committed row remains pending for the scheduled recovery sweep.
    console.error('[deploy-outbox] immediate drain failed:', error instanceof Error ? error.message : String(error));
  }
}

function compactJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(compactJson);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .map(([key, entry]) => [key, compactJson(entry)]));
  }
  return value;
}

async function body(c: DeployContext): Promise<Record<string, unknown>> {
  try {
    const value = await c.req.json() as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('object expected');
    return value as Record<string, unknown>;
  } catch {
    throw new BindingValidationError('Ein gültiges JSON-Objekt ist erforderlich.', 400, 'invalid_json');
  }
}

function errorResponse(c: DeployContext, error: unknown): Response {
  if (error instanceof DeployExecutionError) return c.json({ error: error.message, code: error.code }, error.status as 400 | 403 | 404 | 409 | 422 | 500);
  if (error instanceof DeployTargetRegistryError) return c.json({ error: 'Deploy-target registry is invalid.', code: 'registry_invalid', issues: error.issues }, 500);
  if (error instanceof BindingValidationError) return c.json({ error: error.message, code: error.code }, error.status as 400 | 401 | 403 | 404 | 409 | 422 | 500);
  if (error instanceof z.ZodError) return c.json({ error: 'Ungültige Zielkonfiguration.', code: 'invalid_target_config', issues: error.issues }, 422);
  if (error instanceof SyntaxError) return c.json({ error: 'Ungültige JSON-Nutzlast.', code: 'invalid_json' }, 400);
  console.error('[deploy-executions] unhandled route error:', error);
  return c.json({ error: 'Interner Serverfehler.', code: 'internal_error' }, 500);
}

async function respond(c: DeployContext, work: () => Promise<unknown>, status: 200 | 201 | 202 = 200): Promise<Response> {
  try {
    return c.json(await work(), status);
  } catch (error) {
    return errorResponse(c, error);
  }
}

deployExecutions.onError((error, c) => errorResponse(c, error));

async function authorizeRead(c: DeployContext, projectId: string) {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  const project = await getCoreProject(c.env, projectId);
  if (hasRootConsoleSession(auth) && auth.roles.includes('super-admin')) {
    // Verify the existing audited tenant scope without requiring deploy capability,
    // but preserve the evaluated capabilities for target-specific readiness checks.
    const capabilities = await getProjectCapabilities(c.env, auth, project.tenant_id, project.id);
    return { auth, project, capabilities };
  }
  const authorized = await authorizeCoreProject(c.env, auth, projectId, 'read');
  return { auth: authorized.auth, project: authorized.project, capabilities: authorized.capabilities };
}

async function authorizeMutation(c: DeployContext, projectId: string, capability: Capability) {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  const authorized = await authorizeCoreProject(c.env, auth, projectId, capability, true);
  return { auth: authorized.auth, project: authorized.project, capabilities: authorized.capabilities };
}

async function authorizeReviewer(c: DeployContext) {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  if (!hasRootConsoleSession(auth) || !auth.roles.includes('super-admin') || !auth.userId) {
    throw new DeployExecutionError(403, 'super_admin_required', 'Super-admin review is required.');
  }
  return auth;
}

function actor(auth: VerifiedAuthSession, project: ProjectRow, capabilities?: ProjectCapabilities): VerifiedActorRequest {
  const names = new Set<string>(auth.roles);
  if (capabilities?.read) names.add('projects.read');
  if (capabilities?.write) names.add('projects.write');
  if (capabilities?.resourcesRead) names.add('projects.resources.read');
  if (capabilities?.resourcesManage) names.add('projects.resources.manage');
  if (capabilities?.deploy) names.add('projects.deploy');
  if (capabilities?.admin) names.add('projects.admin');
  return {
    subject: auth.userId ?? '',
    tenantId: project.tenant_id,
    claims: {
      ...auth.claims,
      sub_tenant_id: auth.subTenantId,
      token_audiences: auth.audiences,
      legacyClaims: auth.legacyClaims,
    },
    capabilities: names,
  };
}

function safeAlias(alias: DeployTargetAliasRegistration, readiness?: unknown) {
  return {
    targetKey: alias.publicAlias,
    displayName: alias.displayName,
    contractVersion: alias.contractVersion,
    cliProtocolVersion: alias.cliProtocolVersion,
    capabilities: alias.capabilities,
    authorizationPolicy: { policyKey: alias.authorizationPolicyKey },
    approvalPolicy: { policyKey: alias.approvalPolicyKey },
    ...(alias.executionEngine ? {
      engine: {
        kind: alias.executionEngine.kind,
        contractVersion: alias.executionEngine.contractVersion,
        capabilities: alias.executionEngine.capabilities,
      },
    } : {}),
    targetBaselineHash: alias.targetBaselineHash,
    ...(readiness && typeof readiness === 'object' ? { readiness } : {}),
  };
}

function safeTarget(target: DeployTargetConfigRecord) {
  return {
    id: target.id,
    publicTargetKey: target.publicTargetKey,
    targetBaselineHash: target.targetBaselineHash,
    status: target.status,
    isDefault: target.isDefault,
  };
}

function safeBundle(bundle: DeployBundleRecord) {
  return {
    id: bundle.id,
    targetId: bundle.targetId,
    receiptId: bundle.receiptId,
    bundleHash: bundle.bundleHash,
    sourceHash: bundle.sourceHash,
    manifestHash: bundle.manifestHash,
    receiptHash: bundle.receiptHash,
    buildManifestHash: bundle.buildManifestHash,
    workerEntryPath: bundle.workerEntryPath,
    workerByteSize: bundle.workerByteSize,
    assetFileCount: bundle.assetFileCount,
    assetByteSize: bundle.assetByteSize,
    sourceByteSize: bundle.sourceByteSize,
    createdBy: bundle.createdBy,
  };
}

function safeReceipt(receipt: CompilationReceiptRecord) {
  const json = receipt.receiptJson;
  return {
    id: receipt.id,
    targetId: receipt.targetId,
    targetKey: receipt.targetKey,
    receiptHash: receipt.receiptHash,
    manifestHash: receipt.manifestHash,
    scopeHash: receipt.scopeHash,
    targetBaselineHash: receipt.targetBaselineHash,
    packagePlanHash: receipt.packagePlanHash,
    version: json.version,
    compilerVersion: json.compilerVersion,
    contractVersion: json.contractVersion,
    bindings: Array.isArray(json.bindings) ? json.bindings.map((binding) => {
      const value = binding as Record<string, unknown>;
      return {
        handle: value.handle,
        kind: value.kind,
        providerKey: value.providerKey,
        revisionHash: value.revisionHash,
        artifactHash: value.artifactHash,
      };
    }) : [],
    buildArtifactHashes: json.buildArtifactHashes,
    createdBy: receipt.createdBy,
  };
}

function safeExecution(execution: DeployExecutionRecord) {
  return {
    id: execution.executionId,
    publicTargetKey: execution.publicTargetKey,
    bundleId: execution.bundleRef,
    status: execution.status,
    kind: execution.kind,
    attempt: execution.attempt,
    parentExecutionId: execution.parentExecutionId,
    generation: execution.generation,
    bundleHash: execution.bundleHash,
    sourceHash: execution.sourceHash,
    receiptHash: execution.receiptHash,
    targetBaselineHash: execution.targetBaselineHash,
    idempotencyKey: execution.idempotencyKey,
    requestValidUntil: execution.requestValidUntil,
    authorizationPolicyKey: execution.authorizationPolicyKey,
    approvalPolicyKey: execution.approvalPolicyKey,
    providerVersionId: execution.providerVersionId,
    providerOperationId: execution.providerOperationId,
    runtimePolicyHash: execution.runtimePolicyHash,
    confirmationLevel: execution.confirmationLevel,
    evidenceRef: execution.evidenceRef,
    previewUrl: execution.previewUrl,
    approvedBy: execution.approvedBy,
    approvedAt: execution.approvedAt,
    approvalNote: execution.approvalNote,
    approvalChecklistVersion: execution.approvalChecklistVersion,
    reason: execution.reason,
    createdBy: execution.createdBy,
    createdAt: execution.createdAt,
    startedAt: execution.startedAt,
    finishedAt: execution.finishedAt,
    updatedAt: execution.updatedAt,
  };
}

async function bundleContext(store: DeployExecutionStore, bundleId: string) {
  const bundle = await store.getBundle(bundleId);
  if (!bundle) throw new DeployExecutionError(404, 'bundle_not_found', 'Deployment bundle was not found.');
  const [receipt, target] = await Promise.all([store.getReceipt(bundle.receiptId), store.getTarget(bundle.targetId)]);
  if (!receipt || !target) throw new DeployExecutionError(409, 'bundle_context_incomplete', 'Bundle receipt or target is missing.');
  const alias = await requireDeployTargetAlias(target.publicTargetKey);
  if (alias.providerKey !== target.providerKey || alias.targetBaselineHash !== target.targetBaselineHash) {
    throw new DeployExecutionError(409, 'target_drift', 'Bundle target registration is stale.');
  }
  return { bundle, receipt, target, alias };
}

async function cloneForPromotion(
  store: DeployExecutionStore,
  source: OperationContext,
  destination: DeployTargetConfigRecord,
  alias: DeployTargetAliasRegistration,
  actorId: string,
): Promise<OperationContext> {
  if (source.receipt.targetBaselineHash !== destination.targetBaselineHash || !alias.capabilities.producerBuild) {
    throw new DeployExecutionError(409, 'promotion_incompatible', 'Promotion requires a compatible build profile and target baseline.');
  }
  const receiptJson: Record<string, unknown> = {
    ...source.receipt.receiptJson,
    targetKey: alias.publicAlias,
    targetId: destination.id,
  };
  delete receiptJson.receiptHash;
  const receiptHash = await sha256Hex(canonicalJson(compactJson(receiptJson)));
  receiptJson.receiptHash = receiptHash;
  const receipt = await store.insertReceipt({
    ...source.receipt,
    id: crypto.randomUUID(),
    targetId: destination.id,
    targetKey: alias.publicAlias,
    receiptHash,
    receiptJson,
    createdBy: actorId,
  });
  const buildManifest = { ...source.bundle.buildManifest, receiptHash };
  const bundle = await store.insertBundle({
    ...source.bundle,
    id: crypto.randomUUID(),
    targetId: destination.id,
    receiptId: receipt.id,
    receiptHash,
    buildManifest,
    buildManifestHash: await sha256Hex(canonicalJson(compactJson(buildManifest))),
    idempotencyKey: `${source.bundle.idempotencyKey}:promote:${destination.id}`,
    createdBy: actorId,
  });
  return { kind: 'promote', attempt: 1, parentExecutionId: source.bundle.id, bundle, receipt, target: destination, alias };
}

async function assertRollbackCurrent(c: DeployContext, store: DeployExecutionStore, operation: OperationContext, execution: DeployExecutionRecord) {
  const provider = await requireDeployTargetProvider(operation.alias.providerKey);
  if (!provider.resolveRuntimeBindings) return;
  const receiptBindings = Array.isArray(operation.receipt.receiptJson.bindings)
    ? operation.receipt.receiptJson.bindings as Array<{ handle: string; revisionHash: string }>
    : [];
  const current = await provider.resolveRuntimeBindings(systemContext(c.env, operation.alias.providerKey), {
    execution,
    target: operation.target,
    receiptBindings,
  });
  for (const binding of receiptBindings) {
    if (current.revisionHashes[binding.handle] !== binding.revisionHash) {
      throw new DeployExecutionError(409, 'rollback_requires_compile', `Rollback requires a fresh compile for ${binding.handle}.`);
    }
  }
}

async function resolveOperation(c: DeployContext, store: DeployExecutionStore, project: ProjectRow, input: Record<string, unknown>, actorId: string): Promise<OperationContext> {
  const selectors = [input.bundleId, input.promoteFromExecutionId, input.rollbackToExecutionId].filter((value) => value !== undefined && value !== null);
  if (selectors.length !== 1) throw new DeployExecutionError(422, 'operation_selector_required', 'Exactly one bundleId, promoteFromExecutionId, or rollbackToExecutionId is required.');
  if (input.targetKey !== undefined && input.promoteFromExecutionId === undefined) {
    throw new DeployExecutionError(422, 'target_key_not_allowed', 'targetKey is only valid with promoteFromExecutionId.');
  }
  if (input.bundleId !== undefined) {
    const context = await bundleContext(store, assertSafeText(String(input.bundleId), 'bundleId', 100));
    return { kind: 'deploy', attempt: 1, ...context };
  }
  if (input.promoteFromExecutionId !== undefined) {
    const prior = await store.get(assertSafeText(String(input.promoteFromExecutionId), 'promoteFromExecutionId', 100));
    if (!prior || prior.status !== 'succeeded' || prior.projectId !== project.id) throw new DeployExecutionError(409, 'promotion_parent_invalid', 'Promotion requires a succeeded parent execution in this project.');
    const source = await bundleContext(store, prior.bundleRef);
    const alias = await requireDeployTargetAlias(typeof input.targetKey === 'string' ? input.targetKey : prior.publicTargetKey);
    if (alias.publicAlias === prior.publicTargetKey) return { kind: 'promote', attempt: 1, parentExecutionId: prior.executionId, ...source, alias };
    const target = await store.getTargetByAlias(project.id, alias.publicAlias);
    if (!target) throw new DeployExecutionError(409, 'configuration_required', 'Destination target is not configured.');
    const cloned = await cloneForPromotion(store, { kind: 'promote', attempt: 1, parentExecutionId: prior.executionId, ...source, alias }, target, alias, actorId);
    return { ...cloned, parentExecutionId: prior.executionId };
  }
  const prior = await store.get(assertSafeText(String(input.rollbackToExecutionId), 'rollbackToExecutionId', 100));
  if (!prior || prior.status !== 'succeeded' || prior.projectId !== project.id) throw new DeployExecutionError(409, 'rollback_parent_invalid', 'Rollback requires a succeeded parent execution in this project.');
  const context = await bundleContext(store, prior.bundleRef);
  if (context.target.publicTargetKey !== prior.publicTargetKey) throw new DeployExecutionError(422, 'rollback_target_mismatch', 'Rollback must use the same public target.');
  const operation: OperationContext = { kind: 'rollback', attempt: 1, parentExecutionId: prior.executionId, ...context };
  await assertRollbackCurrent(c, store, operation, prior);
  return operation;
}

async function resolveRetry(store: DeployExecutionStore, executionId: string, projectId: string): Promise<OperationContext> {
  const prior = await store.get(executionId);
  if (!prior || prior.projectId !== projectId || !['failed', 'rejected', 'cancelled'].includes(prior.status)) {
    throw new DeployExecutionError(409, 'retry_not_allowed', 'Retry requires a failed, rejected, or cancelled execution.');
  }
  const context = await bundleContext(store, prior.bundleRef);
  return { kind: 'retry', attempt: prior.attempt + 1, parentExecutionId: prior.executionId, ...context };
}

async function insertOperation(
  c: DeployContext,
  store: DeployExecutionStore,
  project: ProjectRow,
  auth: VerifiedAuthSession,
  capabilities: ProjectCapabilities | undefined,
  operation: OperationContext,
  idempotencyKey: string,
) {
  const id = assertSafeText(idempotencyKey, 'idempotencyKey', 160);
  const candidate: CandidateExecution = {
    executionId: crypto.randomUUID(),
    generation: 1,
    publicTargetKey: operation.alias.publicAlias,
    bundleRef: operation.bundle.id,
    bundleHash: operation.bundle.bundleHash,
    sourceHash: operation.bundle.sourceHash,
    receiptHash: operation.bundle.receiptHash,
    targetBaselineHash: operation.target.targetBaselineHash,
    idempotencyKey: id,
    tenantId: project.tenant_id,
    projectId: project.id,
    customerSubject: auth.userId ?? '',
    kind: operation.kind,
    parentExecutionId: operation.parentExecutionId,
  };
  if (!operation.alias.executionEngine) throw new DeployExecutionError(409, 'deploy_execute_unsupported', 'This target is compile-only.');
  const provider = await requireDeployTargetProvider(operation.alias.providerKey);
  if (!provider.authorizeSubmission) throw new DeployExecutionError(409, 'engine_incompatible', 'Target does not implement submission authorization.');
  const decision = await provider.authorizeSubmission(systemContext(c.env, operation.alias.providerKey), {
    request: actor(auth, project, capabilities),
    candidate,
  });
  if (decision.decision === 'deny') throw new DeployExecutionError(403, 'submission_denied', decision.safeReason);
  if (operation.alias.targetBaselineHash !== operation.target.targetBaselineHash) {
    throw new DeployExecutionError(409, 'target_drift', 'Target registration and configuration baselines differ.');
  }
  const evidence = await sha256Hex(canonicalJson(compactJson({
    policyKey: operation.alias.authorizationPolicyKey,
    subject: auth.userId,
    tenantId: project.tenant_id,
    userRoles: [...auth.roles].sort(),
    sessionExp: auth.claims.exp,
    candidate,
  })));
  const execution: DeployExecutionRecord = {
    ...candidate,
    status: decision.decision === 'deploy' ? 'deploying' : 'awaiting_approval',
    requestValidUntil: decision.authorizationValidUntil,
    authorizationPolicyKey: operation.alias.authorizationPolicyKey,
    authorizationEvidenceHash: evidence,
    approvalPolicyKey: operation.alias.approvalPolicyKey,
    providerKey: operation.alias.providerKey,
    attempt: operation.attempt,
    kind: operation.kind,
    parentExecutionId: operation.parentExecutionId,
    createdBy: auth.userId ?? undefined,
    authorizationVerifiedAt: new Date().toISOString(),
    authorizationSessionExpiresAt: typeof auth.claims.exp === 'number' ? new Date(auth.claims.exp * 1000).toISOString() : undefined,
  };
  await syncDeployTargetAliases(c.env);
  return store.insertExecution(execution);
}

async function putFiles(env: Env, prefix: string, files: ArchiveFile[]): Promise<void> {
  if (!env.MEDIA_BUCKET) throw new DeployExecutionError(409, 'media_bucket_missing', 'Core media bucket is not configured.');
  for (const file of files) {
    await env.MEDIA_BUCKET.put(`${prefix}/${file.path}`, file.data, { httpMetadata: { contentType: file.contentType ?? 'application/octet-stream' } });
  }
}

async function readFiles(env: Env, prefix: string, files: ArchiveFile[]): Promise<ArchiveFile[]> {
  if (!env.MEDIA_BUCKET) throw new DeployExecutionError(409, 'media_bucket_missing', 'Core media bucket is not configured.');
  const result: ArchiveFile[] = [];
  for (const file of files) {
    const object = await env.MEDIA_BUCKET.get(`${prefix}/${file.path}`);
    if (!object) throw new DeployExecutionError(409, 'bundle_readback_failed', `Bundle file is missing during readback: ${file.path}.`);
    result.push({ ...file, data: new Uint8Array(await object.arrayBuffer()) });
  }
  return result;
}

async function uploadBundle(c: DeployContext, project: ProjectRow, auth: VerifiedAuthSession, capabilities: ProjectCapabilities | undefined, store: DeployExecutionStore) {
  const input = await parseMultipartArchives(c.req.raw);
  const receipt = await store.getReceipt(input.receiptId);
  if (!receipt || receipt.tenantId !== project.tenant_id || receipt.projectId !== project.id) {
    throw new DeployExecutionError(404, 'receipt_not_found', 'Compilation receipt was not found for this project.');
  }
  const target = await store.getTarget(receipt.targetId);
  if (!target) throw new DeployExecutionError(409, 'configuration_required', 'Deploy target is not configured.');
  const alias = await requireDeployTargetAlias(target.publicTargetKey);
  if (!alias.executionEngine) throw new DeployExecutionError(409, 'deploy_execute_unsupported', 'This target is compile-only.');
  const provider = await requireDeployTargetProvider(alias.providerKey);
  if (!provider.authorizeSubmission) throw new DeployExecutionError(409, 'engine_incompatible', 'Target does not implement submission authorization.');
  const candidate: CandidateExecution = {
    executionId: crypto.randomUUID(), generation: 1, publicTargetKey: alias.publicAlias,
    bundleRef: 'upload', bundleHash: await hashArchiveFiles(input.bundle), sourceHash: await hashArchiveFiles(input.reviewSource),
    receiptHash: receipt.receiptHash, targetBaselineHash: target.targetBaselineHash, idempotencyKey: input.idempotencyKey,
    tenantId: project.tenant_id, projectId: project.id,
    customerSubject: auth.userId ?? '', kind: 'deploy',
  };
  const decision = await provider.authorizeSubmission(systemContext(c.env, alias.providerKey), { request: actor(auth, project, capabilities), candidate });
  if (decision.decision === 'deny') throw new DeployExecutionError(403, 'submission_denied', decision.safeReason);
  if (input.buildManifest.receiptHash !== receipt.receiptHash) throw new DeployExecutionError(409, 'receipt_mismatch', 'Build manifest receipt hash does not match.');
  const bundleHash = candidate.bundleHash;
  const sourceHash = candidate.sourceHash;
  if (input.buildManifest.bundleHash && input.buildManifest.bundleHash !== bundleHash) throw new DeployExecutionError(409, 'bundle_hash_mismatch', 'Build manifest bundle hash does not match.');
  if (input.buildManifest.sourceHash && input.buildManifest.sourceHash !== sourceHash) throw new DeployExecutionError(409, 'source_hash_mismatch', 'Build manifest source hash does not match.');

  const manifestFile = input.reviewSource.find((file) => file.path === 'specy.bindings.json');
  if (!manifestFile || await hashArchiveFile(manifestFile) !== receipt.manifestHash) {
    throw new DeployExecutionError(409, 'manifest_mismatch', 'Core-generated specy.bindings.json is missing or modified.');
  }
  const artifactHashes = receipt.receiptJson.buildArtifactHashes;
  if (artifactHashes && typeof artifactHashes === 'object' && !Array.isArray(artifactHashes)) {
    for (const [path, expected] of Object.entries(artifactHashes as Record<string, string>)) {
      const file = input.reviewSource.find((candidateFile) => candidateFile.path === path);
      if (!file || await hashArchiveFile(file) !== expected) throw new DeployExecutionError(409, 'generated_input_mismatch', `Generated input is missing or modified: ${path}.`);
    }
  }
  const workerEntryPath = typeof input.buildManifest.workerEntryPath === 'string' ? input.buildManifest.workerEntryPath : 'worker.mjs';
  const targetConfig = target.targetConfig as { compatibilityDate?: string; compatibilityFlags?: string[]; workerSettings?: Record<string, unknown> };
  const bundleManifest = createBundleManifest(input.bundle, workerEntryPath, {
    compatibilityDate: targetConfig.compatibilityDate ?? '2026-12-29',
    compatibilityFlags: targetConfig.compatibilityFlags ?? [],
    assetsConfig: input.buildManifest.assetsConfig as Record<string, unknown> | undefined,
    workerSettings: targetConfig.workerSettings,
  });
  const storagePrefix = `bundles/${project.tenant_id}/${project.id}/${bundleHash}`;
  const reviewSourcePrefix = `reviews/${project.tenant_id}/${project.id}/${sourceHash}`;
  await putFiles(c.env, storagePrefix, input.bundle);
  await putFiles(c.env, reviewSourcePrefix, input.reviewSource);
  await c.env.MEDIA_BUCKET!.put(`${storagePrefix}/bundle-manifest.json`, JSON.stringify(bundleManifest), { httpMetadata: { contentType: 'application/json' } });
  const [bundleReadback, sourceReadback] = await Promise.all([
    readFiles(c.env, storagePrefix, input.bundle),
    readFiles(c.env, reviewSourcePrefix, input.reviewSource),
  ]);
  if (await hashArchiveFiles(bundleReadback) !== bundleHash || await hashArchiveFiles(sourceReadback) !== sourceHash) {
    throw new DeployExecutionError(409, 'bundle_readback_failed', 'Bundle readback hashes do not match.');
  }
  const worker = input.bundle.find((file) => file.path === workerEntryPath);
  if (!worker) throw new DeployExecutionError(422, 'main_module_missing', 'Worker entry module is missing.');
  const assets = input.bundle.filter((file) => file.path.startsWith('assets/'));
  const buildManifestHash = await sha256Hex(canonicalJson(input.buildManifest));
  await syncDeployTargetAliases(c.env);
  const bundle = await store.insertBundle({
    id: crypto.randomUUID(),
    tenantId: project.tenant_id,
    projectId: project.id,
    targetId: target.id,
    receiptId: receipt.id,
    storagePrefix,
    reviewSourcePrefix,
    bundleHash,
    sourceHash,
    manifestHash: receipt.manifestHash,
    receiptHash: receipt.receiptHash,
    idempotencyKey: input.idempotencyKey,
    buildManifestHash,
    buildManifest: input.buildManifest,
    workerEntryPath,
    workerByteSize: worker.data.byteLength,
    assetFileCount: assets.length,
    assetByteSize: assets.reduce((total, file) => total + file.data.byteLength, 0),
    sourceByteSize: input.reviewSource.reduce((total, file) => total + file.data.byteLength, 0),
    createdBy: auth.userId ?? '',
  });
  return safeBundle(bundle);
}

async function reviewArchive(c: DeployContext, prefix: string, filename: string): Promise<Response> {
  if (!c.env.MEDIA_BUCKET) throw new DeployExecutionError(409, 'media_bucket_missing', 'Core media bucket is not configured.');
  const listed = await c.env.MEDIA_BUCKET.list({ prefix: `${prefix}/`, limit: 1000 });
  const files: Record<string, Uint8Array> = {};
  let total = 0;
  for (const object of listed.objects) {
    const relative = object.key.slice(prefix.length + 1);
    if (!relative || relative === 'bundle-manifest.json') continue;
    const body = await c.env.MEDIA_BUCKET.get(object.key);
    if (!body) continue;
    const data = new Uint8Array(await body.arrayBuffer());
    total += data.byteLength;
    if (data.byteLength > 8 * 1024 * 1024 || total > 32 * 1024 * 1024) {
      throw new DeployExecutionError(413, 'review_archive_too_large', 'Review archive exceeds the streaming limit.');
    }
    files[relative] = data;
  }
  const archive = zipSync(files, { level: 0 });
  return new Response(archive.buffer as ArrayBuffer, {
    headers: {
      'content-type': 'application/zip',
      'content-disposition': `attachment; filename="${filename}"`,
      'cache-control': 'private, no-store',
    },
  });
}

// ─── Discovery and configuration ───────────────────────────────────────────
deployExecutions.get('/projects/:projectId/deploy-targets/available', async (c) => {
  const authorized = await authorizeRead(c, c.req.param('projectId'));
  if (authorized instanceof Response) return authorized;
  return respond(c, async () => {
    const registry = await syncDeployTargetAliases(c.env);
    const result = [];
    for (const alias of registry.list()) {
      const provider = await requireDeployTargetProvider(alias.providerKey);
      let readiness: unknown = { readiness: 'ready' };
      if (provider.describeReadiness) {
        try {
          readiness = await provider.describeReadiness(systemContext(c.env, alias.providerKey), {
            projectId: authorized.project.id,
            request: actor(authorized.auth, authorized.project, authorized.capabilities),
          });
        } catch (error) {
          readiness = { readiness: 'incompatible', safeReason: error instanceof Error ? error.message : 'Readiness check failed.' };
        }
      }
      result.push(safeAlias(alias, readiness));
    }
    return { targets: result };
  });
});

deployExecutions.put('/projects/:projectId/deploy-targets/:publicTargetKey', async (c) => {
  const authorized = await authorizeMutation(c, c.req.param('projectId'), 'resourcesManage');
  if (authorized instanceof Response) return authorized;
  return respond(c, async () => {
    const input = await body(c);
    const alias = await requireDeployTargetAlias(c.req.param('publicTargetKey'));
    const provider = await requireDeployTargetProvider(alias.providerKey);
    const targetConfig = provider.targetConfigSchema.parse(input.targetConfig ?? {});
    const store = new SupabaseDeployExecutionStore(c.env);
    const existing = await store.getTargetByAlias(authorized.project.id, alias.publicAlias);
    const candidate: CandidateExecution = {
      executionId: crypto.randomUUID(), generation: 1, publicTargetKey: alias.publicAlias,
      bundleRef: 'configuration', bundleHash: alias.targetBaselineHash, sourceHash: alias.targetBaselineHash,
      receiptHash: alias.targetBaselineHash, targetBaselineHash: alias.targetBaselineHash,
      idempotencyKey: assertSafeText(String(input.idempotencyKey ?? crypto.randomUUID()), 'idempotencyKey', 160),
      tenantId: authorized.project.tenant_id,
      projectId: authorized.project.id, customerSubject: authorized.auth.userId ?? '', kind: 'deploy',
    };
    if (provider.authorizeSubmission) {
      const decision = await provider.authorizeSubmission(systemContext(c.env, alias.providerKey), {
        request: actor(authorized.auth, authorized.project, authorized.capabilities), candidate,
      });
      if (decision.decision === 'deny') throw new DeployExecutionError(403, 'configuration_denied', decision.safeReason);
    }
    await syncDeployTargetAliases(c.env);
    const target = await store.configureTarget({
      id: existing?.id ?? crypto.randomUUID(),
      tenantId: authorized.project.tenant_id,
      projectId: authorized.project.id,
      publicTargetKey: alias.publicAlias,
      providerKey: alias.providerKey,
      targetConfig,
      targetBaselineHash: alias.targetBaselineHash,
      status: input.status === 'disabled' ? 'disabled' : 'ready',
      isDefault: input.isDefault === true,
      expectedBaselineHash: typeof input.expectedBaselineHash === 'string'
        ? input.expectedBaselineHash
        : existing?.targetBaselineHash,
    } as DeployTargetConfigRecord & { expectedBaselineHash?: string });
    return safeTarget(target);
  });
});

// ─── Bundles ────────────────────────────────────────────────────────────────
deployExecutions.post('/projects/:projectId/bundles', async (c) => {
  const authorized = await authorizeMutation(c, c.req.param('projectId'), 'deploy');
  if (authorized instanceof Response) return authorized;
  return respond(c, () => uploadBundle(c, authorized.project, authorized.auth, authorized.capabilities, new SupabaseDeployExecutionStore(c.env)), 201);
});

deployExecutions.get('/projects/:projectId/bundles', async (c) => {
  const authorized = await authorizeRead(c, c.req.param('projectId'));
  if (authorized instanceof Response) return authorized;
  return respond(c, async () => {
    const store = new SupabaseDeployExecutionStore(c.env);
    return { bundles: (await store.listBundles(authorized.project.id)).map(safeBundle) };
  });
});

// ─── Executions ─────────────────────────────────────────────────────────────
deployExecutions.post('/projects/:projectId/deploy-executions', async (c) => {
  const authorized = await authorizeMutation(c, c.req.param('projectId'), 'deploy');
  if (authorized instanceof Response) return authorized;
  return respond(c, async () => {
    const input = await body(c);
    const store = new SupabaseDeployExecutionStore(c.env);
    const operation = await resolveOperation(c, store, authorized.project, input, authorized.auth.userId ?? '');
    const execution = await insertOperation(c, store, authorized.project, authorized.auth, authorized.capabilities, operation, String(input.idempotencyKey ?? ''));
    if (execution.status === 'deploying') await drainCommittedOutbox(c.env);
    return safeExecution(execution);
  }, 202);
});

deployExecutions.get('/projects/:projectId/deploy-executions', async (c) => {
  const authorized = await authorizeRead(c, c.req.param('projectId'));
  if (authorized instanceof Response) return authorized;
  return respond(c, async () => {
    const store = new SupabaseDeployExecutionStore(c.env);
    return { executions: (await store.listExecutions(authorized.project.id)).map(safeExecution) };
  });
});

deployExecutions.get('/projects/:projectId/deploy-executions/:executionId', async (c) => {
  const authorized = await authorizeRead(c, c.req.param('projectId'));
  if (authorized instanceof Response) return authorized;
  return respond(c, async () => {
    const store = new SupabaseDeployExecutionStore(c.env);
    const execution = await store.get(c.req.param('executionId'));
    if (!execution || execution.projectId !== authorized.project.id) throw new DeployExecutionError(404, 'execution_not_found', 'Deployment execution was not found.');
    return safeExecution(execution);
  });
});

deployExecutions.post('/projects/:projectId/deploy-executions/:executionId/cancel', async (c) => {
  const authorized = await authorizeMutation(c, c.req.param('projectId'), 'deploy');
  if (authorized instanceof Response) return authorized;
  return respond(c, async () => {
    const input = await body(c);
    const store = new SupabaseDeployExecutionStore(c.env);
    const execution = await store.get(c.req.param('executionId'));
    if (!execution || execution.projectId !== authorized.project.id) throw new DeployExecutionError(404, 'execution_not_found', 'Deployment execution was not found.');
    const provider = await requireDeployTargetProvider(execution.providerKey);
    if (provider.authorizeExecution) {
      const decision = await provider.authorizeExecution(systemContext(c.env, execution.providerKey), { execution });
      if (decision.decision === 'deny') throw new DeployExecutionError(403, 'cancellation_denied', decision.safeReason);
    }
    return safeExecution(await store.cancelExecution(execution.executionId, execution.generation, String(input.reason ?? 'Cancelled by requester.')));
  });
});

deployExecutions.post('/projects/:projectId/deploy-executions/:executionId/retry', async (c) => {
  const authorized = await authorizeMutation(c, c.req.param('projectId'), 'deploy');
  if (authorized instanceof Response) return authorized;
  return respond(c, async () => {
    const input = await body(c);
    const store = new SupabaseDeployExecutionStore(c.env);
    const operation = await resolveRetry(store, c.req.param('executionId'), authorized.project.id);
    const execution = await insertOperation(c, store, authorized.project, authorized.auth, authorized.capabilities, operation, String(input.idempotencyKey ?? ''));
    if (execution.status === 'deploying') await drainCommittedOutbox(c.env);
    return safeExecution(execution);
  }, 202);
});

// ─── Reviewer surface ───────────────────────────────────────────────────────
/**
 * GET /deploy-executions/awaiting-approval — cross-project review queue for
 * the super-admin approval surface. Generic control plane only: status,
 * hashes and safe project labels; artifact inspection and the approve/reject
 * decision stay on the per-execution reviewer routes below. Optional
 * `targetKey` filter lets a deploy-path approval screen narrow the queue to
 * its own path without adding provider branches to Core.
 */
deployExecutions.get('/deploy-executions/awaiting-approval', async (c) => {
  const auth = await authorizeReviewer(c);
  if (auth instanceof Response) return auth;
  return respond(c, async () => {
    const store = new SupabaseDeployExecutionStore(c.env);
    const targetKey = c.req.query('targetKey');
    const executions = await store.listAwaitingApprovalExecutions();
    return {
      executions: executions
        .filter((execution) => !targetKey || execution.publicTargetKey === targetKey)
        .map((execution) => ({
          ...safeExecution(execution),
          projectId: execution.projectId,
          projectLabel: execution.projectLabel,
        })),
    };
  });
});

deployExecutions.get('/deploy-executions/:executionId/review/:artifactKind', async (c) => {
  const auth = await authorizeReviewer(c);
  if (auth instanceof Response) return auth;
  const store = new SupabaseDeployExecutionStore(c.env);
  const context = await store.getExecutionContext(c.req.param('executionId'));
  if (!context?.bundle) throw new DeployExecutionError(404, 'execution_not_found', 'Deployment execution was not found.');
  const kind = c.req.param('artifactKind');
  if (kind === 'receipt') return respond(c, async () => context.receipt ? safeReceipt(context.receipt) : null);
  if (kind === 'manifest') {
    const object = await c.env.MEDIA_BUCKET!.get(`${context.bundle.storagePrefix}/bundle-manifest.json`);
    if (!object) throw new DeployExecutionError(404, 'manifest_not_found', 'Bundle manifest was not found.');
    return c.json(JSON.parse(await object.text()));
  }
  if (kind === 'bundle') return reviewArchive(c, context.bundle.storagePrefix, 'bundle.zip');
  if (kind === 'review-source') return reviewArchive(c, context.bundle.reviewSourcePrefix, 'review-source.zip');
  throw new DeployExecutionError(404, 'artifact_not_found', 'Unknown review artifact.');
});

deployExecutions.post('/deploy-executions/:executionId/approve', async (c) => {
  const auth = await authorizeReviewer(c);
  if (auth instanceof Response) return auth;
  return respond(c, async () => {
    const input = await body(c);
    const store = new SupabaseDeployExecutionStore(c.env);
    const execution = await store.get(c.req.param('executionId'));
    if (!execution) throw new DeployExecutionError(404, 'execution_not_found', 'Deployment execution was not found.');
    const project = await getCoreProject(c.env, execution.projectId);
    const alias = await requireDeployTargetAlias(execution.publicTargetKey);
    const provider = await requireDeployTargetProvider(alias.providerKey);
    if (!provider.authorizeApproval) throw new DeployExecutionError(409, 'engine_incompatible', 'Target does not implement approval authorization.');
    const evidence = {
      policyKey: alias.approvalPolicyKey,
      reviewerId: auth.userId ?? '',
      note: String(input.note ?? input.approvalNote ?? ''),
      checklistVersion: String(input.checklistVersion ?? input.approvalChecklistVersion ?? ''),
      reviewedSourceHash: String(input.reviewedSourceHash ?? execution.sourceHash),
      reviewedBundleHash: String(input.reviewedBundleHash ?? execution.bundleHash),
      reviewedReceiptHash: String(input.reviewedReceiptHash ?? execution.receiptHash),
      values: input,
    };
    const decision = await provider.authorizeApproval(systemContext(c.env, alias.providerKey), {
      reviewer: actor(auth, project),
      execution,
      evidence,
    });
    if (decision.decision !== 'deploy') throw new DeployExecutionError(409, 'approval_denied', decision.safeReason ?? 'Approval was not accepted.');
    const approval: DeployApprovalRecord = {
      approvedBy: auth.userId ?? '',
      approvalNote: evidence.note ?? '',
      approvalChecklistVersion: evidence.checklistVersion ?? '',
      reviewedSourceHash: evidence.reviewedSourceHash,
      reviewedBundleHash: evidence.reviewedBundleHash,
      reviewedReceiptHash: evidence.reviewedReceiptHash,
    };
    const approved = await store.approveExecution(execution.executionId, execution.generation, approval);
    await drainCommittedOutbox(c.env);
    return safeExecution(approved);
  }, 202);
});

deployExecutions.post('/deploy-executions/:executionId/reject', async (c) => {
  const auth = await authorizeReviewer(c);
  if (auth instanceof Response) return auth;
  return respond(c, async () => {
    const input = await body(c);
    const store = new SupabaseDeployExecutionStore(c.env);
    const execution = await store.get(c.req.param('executionId'));
    if (!execution) throw new DeployExecutionError(404, 'execution_not_found', 'Deployment execution was not found.');
    return safeExecution(await store.rejectExecution(execution.executionId, execution.generation, assertSafeText(String(input.reason ?? ''), 'Rejection reason', 500), auth.userId ?? ''));
  });
});

deployExecutions.post('/deploy-executions/:executionId/reconcile', async (c) => {
  const auth = await authorizeReviewer(c);
  if (auth instanceof Response) return auth;
  return respond(c, async () => {
    const store = new SupabaseDeployExecutionStore(c.env);
    const dispatcher = await createDeployExecutionDispatcher(c.env, store);
    const receipt: EngineReceipt = await dispatcher.reconcile(c.req.param('executionId'));
    return receipt;
  });
});

export default deployExecutions;
