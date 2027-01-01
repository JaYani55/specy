import { createSupabaseAdminClient, type Env } from './supabase.ts';
import {
  DeployCheckpointService,
  DeployExecutionError,
  type DeployExecutionRecord,
  type DeployExecutionStatus,
  type EngineReceipt,
  type EngineReceiptStore,
  type ExecutionCheckpoint,
  type ExecutionCheckpointSink,
  type ExecutionConfirmation,
  type ExecutionRecordStore,
} from './deployExecutionEngine.ts';
import { assertSafeText, canonicalJson } from './bindingValidation.ts';

export interface CompilationReceiptRecord {
  id: string;
  tenantId: string;
  projectId: string;
  targetId: string;
  targetKey: string;
  receiptHash: string;
  manifestHash: string;
  scopeHash: string;
  targetBaselineHash: string;
  packagePlanHash: string;
  receiptJson: Record<string, unknown>;
  createdBy: string;
}

export interface DeployBundleRecord {
  id: string;
  tenantId: string;
  projectId: string;
  targetId: string;
  receiptId: string;
  storagePrefix: string;
  reviewSourcePrefix: string;
  bundleHash: string;
  sourceHash: string;
  manifestHash: string;
  receiptHash: string;
  idempotencyKey: string;
  buildManifestHash: string;
  buildManifest: Record<string, unknown>;
  workerEntryPath: string;
  workerByteSize: number;
  assetFileCount: number;
  assetByteSize: number;
  sourceByteSize: number;
  createdBy: string;
}

export interface DeployTargetConfigRecord {
  id: string;
  tenantId: string;
  projectId: string;
  publicTargetKey: string;
  providerKey: string;
  targetConfig: Record<string, unknown>;
  targetBaselineHash: string;
  status: 'pending' | 'ready' | 'error' | 'disabled';
  isDefault: boolean;
}

export interface DeployOutboxRecord {
  id: string;
  executionId: string;
  generation: number;
  status: 'pending' | 'published' | 'processing' | 'completed' | 'failed';
  payload: { executionId: string; generation: number };
  leaseExpiresAt?: string;
}

export interface DeployApprovalRecord {
  approvedBy: string;
  approvalNote: string;
  approvalChecklistVersion: string;
  reviewedSourceHash: string;
  reviewedBundleHash: string;
  reviewedReceiptHash: string;
}

export interface DeployExecutionStore extends ExecutionRecordStore, EngineReceiptStore, ExecutionCheckpointSink {
  insertExecution(execution: DeployExecutionRecord): Promise<DeployExecutionRecord>;
  approveExecution(executionId: string, generation: number, approval: DeployApprovalRecord): Promise<DeployExecutionRecord>;
  cancelExecution(executionId: string, generation: number, reason: string): Promise<DeployExecutionRecord>;
  rejectExecution(executionId: string, generation: number, reason: string, reviewerId: string): Promise<DeployExecutionRecord>;
  listExecutions(projectId: string): Promise<DeployExecutionRecord[]>;
  insertReceipt(receipt: CompilationReceiptRecord): Promise<CompilationReceiptRecord>;
  getReceipt(receiptId: string): Promise<CompilationReceiptRecord | null>;
  insertBundle(bundle: DeployBundleRecord): Promise<DeployBundleRecord>;
  getBundle(bundleId: string): Promise<DeployBundleRecord | null>;
  listBundles(projectId: string): Promise<DeployBundleRecord[]>;
  configureTarget(target: DeployTargetConfigRecord): Promise<DeployTargetConfigRecord>;
  getTarget(targetId: string): Promise<DeployTargetConfigRecord | null>;
  getTargetByAlias(projectId: string, publicTargetKey: string): Promise<DeployTargetConfigRecord | null>;
  listOutbox(): Promise<DeployOutboxRecord[]>;
  markOutboxPublished(outboxId: string): Promise<void>;
  touchOutboxLease(executionId: string, generation: number): Promise<void>;
  getExecutionContext(executionId: string): Promise<{
    execution: DeployExecutionRecord;
    target: DeployTargetConfigRecord | null;
    bundle: DeployBundleRecord | null;
    receipt: CompilationReceiptRecord | null;
  } | null>;
}

function sameReceiptContent(left: CompilationReceiptRecord, right: CompilationReceiptRecord): boolean {
  return left.receiptHash === right.receiptHash &&
    left.tenantId === right.tenantId &&
    left.projectId === right.projectId &&
    left.targetId === right.targetId &&
    left.targetKey === right.targetKey &&
    left.manifestHash === right.manifestHash &&
    left.scopeHash === right.scopeHash &&
    left.targetBaselineHash === right.targetBaselineHash &&
    left.packagePlanHash === right.packagePlanHash &&
    canonicalJson(left.receiptJson) === canonicalJson(right.receiptJson);
}

function assertStatus(status: string): asserts status is DeployExecutionStatus {
  if (!['awaiting_approval', 'deploying', 'succeeded', 'failed', 'rejected', 'cancelled', 'reconciliation_required'].includes(status)) {
    throw new DeployExecutionError(500, 'invalid_stored_status', 'Invalid stored execution status.');
  }
}

/** Deterministic in-memory store used by contract tests and local development. */
export class InMemoryDeployExecutionStore implements DeployExecutionStore {
  private readonly now: () => Date;
  private readonly executions = new Map<string, DeployExecutionRecord>();
  private readonly receipts = new Map<string, EngineReceipt>();
  private readonly compilationReceipts = new Map<string, CompilationReceiptRecord>();
  private readonly bundles = new Map<string, DeployBundleRecord>();
  private readonly targets = new Map<string, DeployTargetConfigRecord>();
  private readonly checkpoints: ExecutionCheckpoint[] = [];
  private readonly outbox: DeployOutboxRecord[] = [];
  private readonly checkpointService = new DeployCheckpointService();
  private outboxSequence = 0;

  constructor(now: () => Date = () => new Date()) {
    this.now = now;
  }

  async get(executionId: string): Promise<DeployExecutionRecord | null> {
    const value = this.executions.get(executionId);
    return value ? { ...value } : null;
  }

  async insertExecution(execution: DeployExecutionRecord): Promise<DeployExecutionRecord> {
    if (this.executions.has(execution.executionId)) {
      throw new DeployExecutionError(409, 'idempotency_conflict', 'The execution ID already exists.');
    }
    const duplicate = [...this.executions.values()].find((value) =>
      value.publicTargetKey === execution.publicTargetKey && value.idempotencyKey === execution.idempotencyKey);
    if (duplicate) return { ...duplicate };
    if (['awaiting_approval', 'deploying', 'reconciliation_required'].includes(execution.status) &&
        [...this.executions.values()].some((value) => value.publicTargetKey === execution.publicTargetKey &&
          ['awaiting_approval', 'deploying', 'reconciliation_required'].includes(value.status))) {
      throw new DeployExecutionError(409, 'execution_already_active', 'An active execution already exists for this target.');
    }
    this.executions.set(execution.executionId, { ...execution });
    if (execution.status === 'deploying') this.enqueue(execution);
    return { ...execution };
  }

  async approveExecution(executionId: string, generation: number, approval: DeployApprovalRecord): Promise<DeployExecutionRecord> {
    const execution = await this.requireExecution(executionId);
    if (execution.generation !== generation) throw new DeployExecutionError(409, 'stale_generation', 'Stale approval generation.');
    if (execution.status !== 'awaiting_approval') throw new DeployExecutionError(409, 'invalid_execution_state', 'Only awaiting executions can be approved.');
    if (execution.bundleHash !== approval.reviewedBundleHash || execution.sourceHash !== approval.reviewedSourceHash || execution.receiptHash !== approval.reviewedReceiptHash) {
      throw new DeployExecutionError(409, 'stale_review', 'The reviewed artifact hashes no longer match.');
    }
    const approved: DeployExecutionRecord = { ...execution, status: 'deploying', generation: generation + 1 };
    this.executions.set(executionId, approved);
    this.enqueue(approved);
    return { ...approved };
  }

  async cancelExecution(executionId: string, generation: number, reason: string): Promise<DeployExecutionRecord> {
    const execution = await this.requireExecution(executionId);
    if (execution.generation !== generation) throw new DeployExecutionError(409, 'stale_generation', 'Stale cancellation generation.');
    if (!['awaiting_approval', 'deploying'].includes(execution.status)) {
      throw new DeployExecutionError(409, 'invalid_execution_state', 'Execution cannot be cancelled from its current state.');
    }
    const cancelled: DeployExecutionRecord = {
      ...execution,
      status: execution.status === 'awaiting_approval' ? 'cancelled' : 'reconciliation_required',
      generation: generation + 1,
      reason: assertSafeText(reason, 'Cancellation reason', 500),
    };
    this.executions.set(executionId, cancelled);
    for (const row of this.outbox) {
      if (row.executionId === executionId && ['pending', 'published', 'processing'].includes(row.status)) row.status = 'failed';
    }
    return { ...cancelled };
  }

  async rejectExecution(executionId: string, generation: number, reason: string, reviewerId: string): Promise<DeployExecutionRecord> {
    const execution = await this.requireExecution(executionId);
    if (execution.generation !== generation || execution.status !== 'awaiting_approval') {
      throw new DeployExecutionError(409, 'invalid_execution_state', 'Only the current awaiting execution can be rejected.');
    }
    const rejected: DeployExecutionRecord = {
      ...execution,
      status: 'rejected',
      generation: generation + 1,
      reason: assertSafeText(reason, 'Rejection reason', 500),
      approvedBy: assertSafeText(reviewerId, 'Reviewer ID', 100),
    };
    this.executions.set(executionId, rejected);
    return { ...rejected };
  }

  async listExecutions(projectId: string): Promise<DeployExecutionRecord[]> {
    return [...this.executions.values()].filter((value) => value.projectId === projectId).map((value) => ({ ...value }));
  }

  async listAwaitingApprovalExecutions(): Promise<Array<DeployExecutionRecord & { projectLabel: string | null }>> {
    return [...this.executions.values()]
      .filter((value) => value.status === 'awaiting_approval')
      .sort((left, right) => String(right.createdAt ?? '').localeCompare(String(left.createdAt ?? '')))
      .map((value) => ({ ...value, projectLabel: null }));
  }

  async insertReceipt(receipt: CompilationReceiptRecord): Promise<CompilationReceiptRecord> {
    const byId = this.compilationReceipts.get(receipt.id);
    const duplicate = byId ?? [...this.compilationReceipts.values()].find((value) => value.receiptHash === receipt.receiptHash);
    if (duplicate) {
      if (!sameReceiptContent(duplicate, receipt)) {
        throw new DeployExecutionError(409, 'receipt_conflict', 'Compilation receipt content or ownership conflict.');
      }
      return { ...duplicate, receiptJson: { ...duplicate.receiptJson } };
    }
    this.compilationReceipts.set(receipt.id, { ...receipt, receiptJson: { ...receipt.receiptJson } });
    return { ...receipt, receiptJson: { ...receipt.receiptJson } };
  }

  async getReceipt(receiptId: string): Promise<CompilationReceiptRecord | null> {
    const value = this.compilationReceipts.get(receiptId);
    return value ? { ...value, receiptJson: { ...value.receiptJson } } : null;
  }

  async insertBundle(bundle: DeployBundleRecord): Promise<DeployBundleRecord> {
    const existing = [...this.bundles.values()].find((value) => value.targetId === bundle.targetId && value.idempotencyKey === bundle.idempotencyKey);
    if (existing) {
      if (existing.bundleHash !== bundle.bundleHash || existing.sourceHash !== bundle.sourceHash) {
        throw new DeployExecutionError(409, 'idempotency_conflict', 'Bundle idempotency key was already used with different content.');
      }
      return { ...existing };
    }
    this.bundles.set(bundle.id, { ...bundle, buildManifest: { ...bundle.buildManifest } });
    return { ...bundle };
  }

  async getBundle(bundleId: string): Promise<DeployBundleRecord | null> {
    const value = this.bundles.get(bundleId);
    return value ? { ...value, buildManifest: { ...value.buildManifest } } : null;
  }

  async listBundles(projectId: string): Promise<DeployBundleRecord[]> {
    return [...this.bundles.values()].filter((value) => value.projectId === projectId);
  }

  async configureTarget(target: DeployTargetConfigRecord): Promise<DeployTargetConfigRecord> {
    this.targets.set(target.id, { ...target, targetConfig: { ...target.targetConfig } });
    return { ...target };
  }

  async getTarget(targetId: string): Promise<DeployTargetConfigRecord | null> {
    const value = this.targets.get(targetId);
    return value ? { ...value, targetConfig: { ...value.targetConfig } } : null;
  }

  async getTargetByAlias(projectId: string, publicTargetKey: string): Promise<DeployTargetConfigRecord | null> {
    const value = [...this.targets.values()].find((target) => target.projectId === projectId && target.publicTargetKey === publicTargetKey);
    return value ? { ...value, targetConfig: { ...value.targetConfig } } : null;
  }

  async listOutbox(): Promise<DeployOutboxRecord[]> {
    const now = this.now().toISOString();
    return this.outbox.filter((value) => value.status === 'pending' ||
      (['published', 'processing'].includes(value.status) && value.leaseExpiresAt !== undefined && value.leaseExpiresAt <= now))
      .map((value) => ({ ...value, payload: { ...value.payload } }));
  }

  async markOutboxPublished(outboxId: string): Promise<void> {
    const value = this.outbox.find((entry) => entry.id === outboxId);
    if (value) {
      value.status = 'published';
      value.leaseExpiresAt = new Date(this.now().getTime() + 5 * 60 * 1000).toISOString();
    }
  }

  async touchOutboxLease(executionId: string, generation: number): Promise<void> {
    const value = this.outbox.find((entry) => entry.executionId === executionId && entry.generation === generation);
    if (value && ['pending', 'published', 'processing'].includes(value.status)) {
      value.status = 'processing';
      value.leaseExpiresAt = new Date(this.now().getTime() + 5 * 60 * 1000).toISOString();
    }
  }

  async getExecutionContext(executionId: string) {
    const execution = await this.get(executionId);
    if (!execution) return null;
    const bundle = execution.bundleRef ? await this.getBundle(execution.bundleRef) : null;
    const receipt = bundle ? await this.getReceipt(bundle.receiptId) : null;
    const target = bundle ? this.targets.get(bundle.targetId) ?? null : null;
    return { execution, target, bundle, receipt };
  }

  async saveEngineReceipt(receipt: EngineReceipt, executionId: string, generation: number): Promise<void> {
    this.receipts.set(`${executionId}:${generation}`, { ...receipt });
  }

  async record(checkpoint: ExecutionCheckpoint, execution: DeployExecutionRecord) {
    const validation = await this.checkpointService.record(checkpoint, execution);
    if (!validation.accepted) return validation;
    const duplicate = this.checkpoints.find((value) => value.executionId === checkpoint.executionId &&
      value.generation === checkpoint.generation && value.stepKey === checkpoint.stepKey && value.stepAttempt === checkpoint.stepAttempt);
    if (duplicate) {
      const identical = duplicate.status === checkpoint.status &&
        duplicate.providerVersionId === checkpoint.providerVersionId &&
        duplicate.providerOperationId === checkpoint.providerOperationId &&
        duplicate.runtimePolicyHash === checkpoint.runtimePolicyHash &&
        duplicate.evidenceRef === checkpoint.evidenceRef &&
        duplicate.confirmationLevel === checkpoint.confirmationLevel &&
        duplicate.safeReason === checkpoint.safeReason;
      if (identical) return { accepted: true };
      const stepAttempt = Math.max(0, ...this.checkpoints
        .filter((value) => value.executionId === checkpoint.executionId && value.generation === checkpoint.generation && value.stepKey === checkpoint.stepKey)
        .map((value) => value.stepAttempt)) + 1;
      this.checkpoints.push({ ...checkpoint, stepAttempt });
      return { accepted: true };
    }
    this.checkpoints.push({ ...checkpoint });
    return { accepted: true };
  }

  async confirm(confirmation: ExecutionConfirmation, execution: DeployExecutionRecord) {
    const validation = await this.checkpointService.confirm(confirmation, execution);
    if (!validation.accepted) return validation;
    const matchingCheckpoint = this.checkpoints.some((checkpoint) =>
      checkpoint.executionId === confirmation.executionId &&
      checkpoint.generation === confirmation.generation &&
      checkpoint.providerVersionId === confirmation.providerVersionId &&
      checkpoint.providerOperationId === confirmation.providerOperationId &&
      checkpoint.runtimePolicyHash === confirmation.runtimePolicyHash &&
      checkpoint.confirmationLevel === confirmation.confirmationLevel);
    if (!matchingCheckpoint) return { accepted: false, safeReason: 'confirmation_evidence_mismatch' };
    const current = await this.requireExecution(confirmation.executionId);
    this.executions.set(confirmation.executionId, { ...current, status: 'succeeded' });
    for (const row of this.outbox) {
      if (row.executionId === confirmation.executionId && row.generation === confirmation.generation) row.status = 'completed';
    }
    return { accepted: true };
  }

  async getEngineReceipt(executionId: string, generation: number): Promise<EngineReceipt | null> {
    return this.receipts.get(`${executionId}:${generation}`) ?? null;
  }

  private enqueue(execution: DeployExecutionRecord): void {
    if (this.outbox.some((value) => value.executionId === execution.executionId && value.generation === execution.generation)) return;
    this.outboxSequence += 1;
    this.outbox.push({
      id: `outbox-${this.outboxSequence}`,
      executionId: execution.executionId,
      generation: execution.generation,
      status: 'pending',
      payload: { executionId: execution.executionId, generation: execution.generation },
    });
  }

  private async requireExecution(executionId: string): Promise<DeployExecutionRecord> {
    const value = await this.get(executionId) as DeployExecutionRecord | null;
    if (!value) throw new DeployExecutionError(404, 'execution_not_found', 'Deployment execution was not found.');
    return value;
  }
}

/** Supabase adapter. Plugins never call these tables directly; only restricted RPCs are used for mutations. */
export class SupabaseDeployExecutionStore implements DeployExecutionStore {
  private readonly env: Env;
  private readonly checkpointService = new DeployCheckpointService();

  constructor(env: Env) {
    this.env = env;
  }

  private async admin() {
    return createSupabaseAdminClient(this.env);
  }

  async get(executionId: string): Promise<DeployExecutionRecord | null> {
    const admin = await this.admin();
    const { data, error } = await admin.from('project_deploy_executions').select('*').eq('id', executionId).maybeSingle();
    if (error) throw new DeployExecutionError(500, 'execution_read_failed', error.message);
    return data ? mapExecutionRow(data) : null;
  }

  async insertExecution(execution: DeployExecutionRecord): Promise<DeployExecutionRecord> {
    const admin = await this.admin();
    const { data, error } = await admin.rpc('create_deploy_execution', { p_execution: execution });
    if (error) throw new DeployExecutionError(mapRpcStatus(error), mapRpcCode(error), error.message);
    return mapExecutionRow(data);
  }

  async approveExecution(executionId: string, generation: number, approval: DeployApprovalRecord): Promise<DeployExecutionRecord> {
    const admin = await this.admin();
    const { data, error } = await admin.rpc('approve_deploy_execution', {
      p_execution_id: executionId,
      p_generation: generation,
      p_approval: approval,
    });
    if (error) throw new DeployExecutionError(mapRpcStatus(error), mapRpcCode(error), error.message);
    return mapExecutionRow(data);
  }

  async cancelExecution(executionId: string, generation: number, reason: string): Promise<DeployExecutionRecord> {
    const admin = await this.admin();
    const { data, error } = await admin.rpc('cancel_deploy_execution', {
      p_execution_id: executionId,
      p_generation: generation,
      p_reason: assertSafeText(reason, 'Cancellation reason', 500),
    });
    if (error) throw new DeployExecutionError(mapRpcStatus(error), mapRpcCode(error), error.message);
    return mapExecutionRow(data);
  }

  async rejectExecution(executionId: string, generation: number, reason: string, reviewerId: string): Promise<DeployExecutionRecord> {
    const admin = await this.admin();
    const { data, error } = await admin.rpc('reject_deploy_execution', {
      p_execution_id: executionId,
      p_generation: generation,
      p_reason: assertSafeText(reason, 'Rejection reason', 500),
      p_reviewer: assertSafeText(reviewerId, 'Reviewer ID', 100),
    });
    if (error) throw new DeployExecutionError(mapRpcStatus(error), mapRpcCode(error), error.message);
    return mapExecutionRow(data);
  }

  async listExecutions(projectId: string): Promise<DeployExecutionRecord[]> {
    const admin = await this.admin();
    const { data, error } = await admin.from('project_deploy_executions').select('*').eq('project_id', projectId).order('created_at', { ascending: false });
    if (error) throw new DeployExecutionError(500, 'execution_list_failed', error.message);
    return (data ?? []).map(mapExecutionRow);
  }

  /**
   * Cross-project review queue for the super-admin approval surface:
   * every execution currently in `awaiting_approval`, newest first, with a
   * safe project label join (generic control plane — no provider logic).
   */
  async listAwaitingApprovalExecutions(): Promise<Array<DeployExecutionRecord & { projectLabel: string | null }>> {
    const admin = await this.admin();
    const { data, error } = await admin
      .from('project_deploy_executions')
      .select('*')
      .eq('status', 'awaiting_approval')
      .order('created_at', { ascending: false });
    if (error) throw new DeployExecutionError(500, 'execution_list_failed', error.message);
    const rows = (data ?? []).map(mapExecutionRow);
    const projectIds = [...new Set(rows.map((row) => row.projectId))];
    const labels = new Map<string, string>();
    if (projectIds.length > 0) {
      const { data: projects, error: projectsError } = await admin
        .schema('public').from('projects')
        .select('id, name')
        .in('id', projectIds);
      if (projectsError) throw new DeployExecutionError(500, 'execution_list_failed', projectsError.message);
      for (const project of (projects ?? []) as Array<{ id: string; name: string }>) {
        labels.set(project.id, project.name);
      }
    }
    return rows.map((row) => ({ ...row, projectLabel: labels.get(row.projectId) ?? null }));
  }

  async insertReceipt(receipt: CompilationReceiptRecord): Promise<CompilationReceiptRecord> {
    const admin = await this.admin();
    const { data, error } = await admin.rpc('create_compilation_receipt', { p_receipt: receipt });
    if (error) throw new DeployExecutionError(mapRpcStatus(error), mapRpcCode(error), error.message);
    return mapReceiptRow(data);
  }

  async getReceipt(receiptId: string): Promise<CompilationReceiptRecord | null> {
    const admin = await this.admin();
    const { data, error } = await admin.from('project_compilation_receipts').select('*').eq('id', receiptId).maybeSingle();
    if (error) throw new DeployExecutionError(500, 'receipt_read_failed', error.message);
    return data ? mapReceiptRow(data) : null;
  }

  async insertBundle(bundle: DeployBundleRecord): Promise<DeployBundleRecord> {
    const admin = await this.admin();
    const { data, error } = await admin.rpc('create_deploy_bundle', { p_bundle: bundle });
    if (error) throw new DeployExecutionError(mapRpcStatus(error), mapRpcCode(error), error.message);
    return mapBundleRow(data);
  }

  async getBundle(bundleId: string): Promise<DeployBundleRecord | null> {
    const admin = await this.admin();
    const { data, error } = await admin.from('project_bundles').select('*').eq('id', bundleId).maybeSingle();
    if (error) throw new DeployExecutionError(500, 'bundle_read_failed', error.message);
    return data ? mapBundleRow(data) : null;
  }

  async listBundles(projectId: string): Promise<DeployBundleRecord[]> {
    const admin = await this.admin();
    const { data, error } = await admin.from('project_bundles').select('*').eq('project_id', projectId).order('created_at', { ascending: false });
    if (error) throw new DeployExecutionError(500, 'bundle_list_failed', error.message);
    return (data ?? []).map(mapBundleRow);
  }

  async configureTarget(target: DeployTargetConfigRecord): Promise<DeployTargetConfigRecord> {
    const admin = await this.admin();
    const { data, error } = await admin.rpc('configure_deploy_target', { p_target: target });
    if (error) throw new DeployExecutionError(mapRpcStatus(error), mapRpcCode(error), error.message);
    return mapTargetRow(data);
  }

  async getTarget(targetId: string): Promise<DeployTargetConfigRecord | null> {
    const admin = await this.admin();
    const { data, error } = await admin.from('project_deploy_targets').select('*').eq('id', targetId).maybeSingle();
    if (error) throw new DeployExecutionError(500, 'target_read_failed', error.message);
    return data ? mapTargetRow(data) : null;
  }

  async getTargetByAlias(projectId: string, publicTargetKey: string): Promise<DeployTargetConfigRecord | null> {
    const admin = await this.admin();
    const { data, error } = await admin.from('project_deploy_targets').select('*')
      .eq('project_id', projectId)
      .eq('public_target_key', publicTargetKey)
      .maybeSingle();
    if (error) throw new DeployExecutionError(500, 'target_read_failed', error.message);
    return data ? mapTargetRow(data) : null;
  }

  async listOutbox(): Promise<DeployOutboxRecord[]> {
    const admin = await this.admin();
    const { data, error } = await admin.rpc('list_pending_deploy_outbox');
    if (error) throw new DeployExecutionError(500, 'outbox_list_failed', error.message);
    return (data ?? []).map(mapOutboxRow);
  }

  async markOutboxPublished(outboxId: string): Promise<void> {
    const admin = await this.admin();
    const { error } = await admin.rpc('mark_deploy_outbox_published', { p_outbox_id: outboxId });
    if (error) throw new DeployExecutionError(500, 'outbox_update_failed', error.message);
  }

  async touchOutboxLease(executionId: string, generation: number): Promise<void> {
    const admin = await this.admin();
    const { error } = await admin.rpc('touch_deploy_outbox_lease', {
      p_execution_id: executionId,
      p_generation: generation,
    });
    if (error) throw new DeployExecutionError(500, 'outbox_lease_failed', error.message);
  }

  async getExecutionContext(executionId: string) {
    const admin = await this.admin();
    const { data, error } = await admin.rpc('get_deploy_execution_context', { p_execution_id: executionId });
    if (error) throw new DeployExecutionError(500, 'execution_context_failed', error.message);
    if (!data) return null;
    const value = data as Record<string, unknown>;
    return {
      execution: mapExecutionRow(value.execution),
      target: value.target ? mapTargetRow(value.target) : null,
      bundle: value.bundle ? mapBundleRow(value.bundle) : null,
      receipt: value.receipt ? mapReceiptRow(value.receipt) : null,
    };
  }

  async saveEngineReceipt(receipt: EngineReceipt, executionId: string, generation: number): Promise<void> {
    const admin = await this.admin();
    const { error } = await admin.rpc('save_engine_receipt', {
      p_execution_id: executionId,
      p_generation: generation,
      p_receipt: receipt,
    });
    if (error) throw new DeployExecutionError(500, 'receipt_save_failed', error.message);
  }

  async getEngineReceipt(executionId: string, generation: number): Promise<EngineReceipt | null> {
    const admin = await this.admin();
    const { data, error } = await admin.rpc('get_engine_receipt', { p_execution_id: executionId, p_generation: generation });
    if (error) throw new DeployExecutionError(500, 'engine_receipt_read_failed', error.message);
    return data ? data as EngineReceipt : null;
  }

  async record(checkpoint: ExecutionCheckpoint, execution: DeployExecutionRecord) {
    const validation = await this.checkpointService.record(checkpoint, execution);
    if (!validation.accepted) return validation;
    const admin = await this.admin();
    const { data, error } = await admin.rpc('record_deploy_checkpoint', { p_checkpoint: checkpoint });
    if (error) throw new DeployExecutionError(mapRpcStatus(error), mapRpcCode(error), error.message);
    return { accepted: Boolean(data?.accepted ?? true), safeReason: data?.safe_reason as string | undefined };
  }

  async confirm(confirmation: ExecutionConfirmation, execution: DeployExecutionRecord) {
    const validation = await this.checkpointService.confirm(confirmation, execution);
    if (!validation.accepted) return validation;
    const admin = await this.admin();
    const { data, error } = await admin.rpc('confirm_deploy_execution', { p_confirmation: confirmation });
    if (error) throw new DeployExecutionError(mapRpcStatus(error), mapRpcCode(error), error.message);
    return { accepted: Boolean(data?.accepted ?? true), safeReason: data?.safe_reason as string | undefined };
  }

}

function mapExecutionRow(row: unknown): DeployExecutionRecord {
  const value = asRecord(row, 'execution');
  const status = String(value.status ?? '');
  assertStatus(status);
  return {
    executionId: String(value.id),
    tenantId: String(value.tenant_id),
    projectId: String(value.project_id),
    customerSubject: String(value.customer_subject),
    generation: Number(value.generation),
    publicTargetKey: String(value.public_target_key),
    bundleRef: String(value.bundle_id),
    bundleHash: String(value.bundle_hash),
    sourceHash: String(value.source_hash),
    receiptHash: String(value.receipt_hash),
    targetBaselineHash: String(value.target_baseline_hash),
    idempotencyKey: String(value.idempotency_key),
    requestValidUntil: String(value.authorization_valid_until),
    status,
    authorizationPolicyKey: String(value.authorization_policy_key),
    authorizationEvidenceHash: String(value.authorization_evidence_hash),
    approvalPolicyKey: String(value.approval_policy_key),
    providerKey: String(value.provider_key),
    providerVersionId: value.provider_version_id ? String(value.provider_version_id) : undefined,
    providerOperationId: value.provider_operation_id ? String(value.provider_operation_id) : undefined,
    runtimePolicyHash: value.runtime_policy_hash ? String(value.runtime_policy_hash) : undefined,
    evidenceRef: value.evidence_ref ? String(value.evidence_ref) : undefined,
    confirmationLevel: value.confirmation_level ? String(value.confirmation_level) as DeployExecutionRecord['confirmationLevel'] : undefined,
    previewUrl: value.preview_url ? String(value.preview_url) : undefined,
    approvedBy: value.approved_by ? String(value.approved_by) : undefined,
    approvedAt: value.approved_at ? String(value.approved_at) : undefined,
    approvalNote: value.approval_note ? String(value.approval_note) : undefined,
    approvalChecklistVersion: value.approval_checklist_version ? String(value.approval_checklist_version) : undefined,
    reviewedSourceHash: value.reviewed_source_hash ? String(value.reviewed_source_hash) : undefined,
    reviewedBundleHash: value.reviewed_bundle_hash ? String(value.reviewed_bundle_hash) : undefined,
    reviewedReceiptHash: value.reviewed_receipt_hash ? String(value.reviewed_receipt_hash) : undefined,
    reason: value.reason ? String(value.reason) : undefined,
    startedAt: value.started_at ? String(value.started_at) : undefined,
    finishedAt: value.finished_at ? String(value.finished_at) : undefined,
    createdAt: value.created_at ? String(value.created_at) : undefined,
    updatedAt: value.updated_at ? String(value.updated_at) : undefined,
    authorizationSessionExpiresAt: value.authorization_session_expires_at ? String(value.authorization_session_expires_at) : undefined,
    authorizationVerifiedAt: value.authorization_verified_at ? String(value.authorization_verified_at) : undefined,
    createdBy: value.created_by ? String(value.created_by) : undefined,
    attempt: Number(value.attempt),
    kind: String(value.execution_kind) as DeployExecutionRecord['kind'],
    parentExecutionId: value.parent_execution_id ? String(value.parent_execution_id) : undefined,
  };
}

function mapReceiptRow(row: unknown): CompilationReceiptRecord {
  const value = asRecord(row, 'receipt');
  return {
    id: String(value.id),
    tenantId: String(value.tenant_id),
    projectId: String(value.project_id),
    targetId: String(value.target_id),
    targetKey: String(value.target_key),
    receiptHash: String(value.receipt_hash),
    manifestHash: String(value.manifest_hash),
    scopeHash: String(value.scope_hash),
    targetBaselineHash: String(value.target_baseline_hash),
    packagePlanHash: String(value.package_plan_hash),
    receiptJson: asRecord(value.receipt_json, 'receipt JSON'),
    createdBy: String(value.created_by),
  };
}

function mapBundleRow(row: unknown): DeployBundleRecord {
  const value = asRecord(row, 'bundle');
  return {
    id: String(value.id),
    tenantId: String(value.tenant_id),
    projectId: String(value.project_id),
    targetId: String(value.target_id),
    receiptId: String(value.receipt_id),
    storagePrefix: String(value.storage_prefix),
    reviewSourcePrefix: String(value.review_source_prefix),
    bundleHash: String(value.bundle_hash),
    sourceHash: String(value.source_hash),
    manifestHash: String(value.manifest_hash),
    receiptHash: String(value.receipt_hash),
    idempotencyKey: String(value.idempotency_key),
    buildManifestHash: String(value.build_manifest_hash),
    buildManifest: asRecord(value.build_manifest_jsonb, 'build manifest'),
    workerEntryPath: String(value.worker_entry_path),
    workerByteSize: Number(value.worker_byte_size),
    assetFileCount: Number(value.asset_file_count),
    assetByteSize: Number(value.asset_byte_size),
    sourceByteSize: Number(value.source_byte_size),
    createdBy: String(value.created_by),
  };
}

function mapTargetRow(row: unknown): DeployTargetConfigRecord {
  const value = asRecord(row, 'target');
  return {
    id: String(value.id),
    tenantId: String(value.tenant_id),
    projectId: String(value.project_id),
    publicTargetKey: String(value.public_target_key ?? value.deploy_target_key),
    providerKey: String(value.provider_key),
    targetConfig: asRecord(value.target_config, 'target config'),
    targetBaselineHash: String(value.target_baseline_hash),
    status: String(value.status) as DeployTargetConfigRecord['status'],
    isDefault: Boolean(value.is_default),
  };
}

function mapOutboxRow(row: unknown): DeployOutboxRecord {
  const value = asRecord(row, 'outbox');
  return {
    id: String(value.id),
    executionId: String(value.execution_id),
    generation: Number(value.generation),
    status: String(value.status) as DeployOutboxRecord['status'],
    payload: { executionId: String(value.execution_id), generation: Number(value.generation) },
    leaseExpiresAt: value.lease_expires_at ? String(value.lease_expires_at) : undefined,
  };
}

function asRecord(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new DeployExecutionError(500, 'invalid_stored_row', `Invalid ${field} row.`);
  }
  return value as Record<string, unknown>;
}

function mapRpcStatus(error: { message?: string; code?: string; details?: string }): number {
  const text = `${error.code ?? ''} ${error.message ?? ''} ${error.details ?? ''}`.toLowerCase();
  if (text.includes('stale') || text.includes('conflict') || text.includes('active') || text.includes('drift')) return 409;
  if (text.includes('denied') || text.includes('permission') || text.includes('unauthorized')) return 403;
  if (text.includes('not found')) return 404;
  if (text.includes('invalid') || text.includes('check')) return 422;
  return 500;
}

function mapRpcCode(error: { code?: string }): string {
  return assertSafeText(error.code || 'deploy_rpc_failed', 'RPC error code', 100);
}
