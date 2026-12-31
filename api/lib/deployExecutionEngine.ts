import { assertSafeText, canonicalJson, sha256Hex } from './bindingValidation.ts';

export type ExecutionEngineKind = 'durable_object' | 'workflow' | 'http_service';

export interface ExecutionEngineCapabilities {
  start: boolean;
  get: boolean;
  cancel: boolean;
  reconcile: boolean;
}

export interface ExecutionEngineRegistration {
  binding: string;
  purpose: string;
  kind: ExecutionEngineKind;
  contractVersion: number;
  capabilities: ExecutionEngineCapabilities;
  className?: string;
  scriptName?: string;
}

export interface DeployTargetAliasRegistration {
  publicAlias: string;
  providerKey: string;
  displayName: string;
  contractVersion: number;
  cliProtocolVersion: number;
  targetBaselineHash: string;
  authorizationPolicyKey: string;
  approvalPolicyKey: string;
  executionEngine?: ExecutionEngineRegistration;
  capabilities: {
    compile: boolean;
    producerBuild: boolean;
    deploy: boolean;
  };
  ownerPluginId: string;
}

export interface DeployExecutionRef {
  executionId: string;
  generation: number;
  publicTargetKey: string;
  bundleRef: string;
  receiptHash: string;
  targetBaselineHash: string;
}

export interface ExecutionStart extends DeployExecutionRef {
  idempotencyKey: string;
  requestValidUntil: string;
}

export interface CandidateExecution extends DeployExecutionRef {
  idempotencyKey: string;
  tenantId: string;
  projectId: string;
  customerSubject: string;
  bundleHash: string;
  sourceHash: string;
  kind: 'deploy' | 'retry' | 'promote' | 'rollback';
  parentExecutionId?: string;
}

export interface VerifiedActorRequest {
  subject: string;
  tenantId: string;
  claims: Readonly<Record<string, unknown>>;
  capabilities: ReadonlySet<string>;
}

export interface ApprovalEvidence {
  policyKey: string;
  reviewerId: string;
  note?: string;
  checklistVersion?: string;
  reviewedSourceHash?: string;
  reviewedBundleHash?: string;
  reviewedReceiptHash?: string;
  values: Record<string, unknown>;
}

export type SubmissionDecision =
  | { decision: 'awaiting_approval' | 'deploy'; authorizationValidUntil: string; safeReason?: string }
  | { decision: 'deny'; safeReason: string };

export type ApprovalDecision =
  | { decision: 'deploy' | 'still_pending'; safeReason?: string }
  | { decision: 'deny'; safeReason: string };

export type ExecutionDecision =
  | { decision: 'deploy' | 'reconcile'; safeReason?: string }
  | { decision: 'deny'; safeReason: string };

export interface TargetReadiness {
  readiness: 'ready' | 'configuration-required' | 'incompatible' | 'denied';
  safeReason?: string;
  targetBaselineHash?: string;
  isDefault?: boolean;
  requiredCapabilities: string[];
  requiredClaims: Array<{ name: string; equals?: unknown; contains?: unknown }>;
  uploadLimits: Record<string, number>;
}

export type EngineExecutionStatus = 'accepted' | 'running' | 'awaiting_reconciliation' | 'succeeded' | 'failed';

export interface EngineReceipt {
  engineExecutionId: string;
  status: EngineExecutionStatus;
  providerVersionId?: string;
  providerOperationId?: string;
  safeReason?: string;
}

export interface DeploymentExecutionEngine {
  readonly contractVersion: number;
  startExecution(input: ExecutionStart): Promise<EngineReceipt>;
  getExecution(input: { executionId: string; generation: number }): Promise<EngineReceipt>;
  cancelExecution(input: { executionId: string; generation: number; reason: string }): Promise<EngineReceipt>;
  reconcileExecution(input: { executionId: string; generation: number }): Promise<EngineReceipt>;
}

export type DeployExecutionStatus =
  | 'awaiting_approval'
  | 'deploying'
  | 'succeeded'
  | 'failed'
  | 'rejected'
  | 'cancelled'
  | 'reconciliation_required';

export type PersistedExecution = DeployExecutionRecord;

export interface DeployExecutionRecord extends ExecutionStart {
  tenantId: string;
  projectId: string;
  customerSubject: string;
  bundleHash: string;
  sourceHash: string;
  status: DeployExecutionStatus;
  authorizationPolicyKey: string;
  authorizationEvidenceHash: string;
  approvalPolicyKey: string;
  providerKey: string;
  providerVersionId?: string;
  providerOperationId?: string;
  runtimePolicyHash?: string;
  evidenceRef?: string;
  confirmationLevel?: 'upload-accepted' | 'readback-verified' | 'live-verified';
  previewUrl?: string;
  approvedBy?: string;
  approvedAt?: string;
  approvalNote?: string;
  approvalChecklistVersion?: string;
  reviewedSourceHash?: string;
  reviewedBundleHash?: string;
  reviewedReceiptHash?: string;
  reason?: string;
  startedAt?: string;
  finishedAt?: string;
  createdAt?: string;
  updatedAt?: string;
  authorizationSessionExpiresAt?: string;
  authorizationVerifiedAt?: string;
  createdBy?: string;
  attempt: number;
  kind: 'deploy' | 'retry' | 'promote' | 'rollback';
  parentExecutionId?: string;
}

export interface ExecutionCheckpoint {
  executionId: string;
  generation: number;
  stepKey: string;
  stepAttempt: number;
  status: 'started' | 'succeeded' | 'failed' | 'awaiting_reconciliation';
  providerVersionId?: string;
  providerOperationId?: string;
  runtimePolicyHash?: string;
  evidenceRef?: string;
  confirmationLevel?: 'upload-accepted' | 'readback-verified' | 'live-verified';
  safeReason?: string;
}

export interface ExecutionConfirmation {
  executionId: string;
  generation: number;
  providerVersionId: string;
  providerOperationId: string;
  runtimePolicyHash: string;
  evidenceRef: string;
  confirmationLevel: 'readback-verified' | 'live-verified';
  previewUrl?: string;
}

export interface ExecutionPolicy {
  authorizeExecution(execution: DeployExecutionRecord): Promise<'deploy' | 'reconcile' | 'deny'>;
}

export interface ExecutionRecordStore {
  get(executionId: string): Promise<DeployExecutionRecord | null>;
}

export interface EngineReceiptStore {
  getEngineReceipt(executionId: string, generation: number): Promise<EngineReceipt | null>;
  saveEngineReceipt(receipt: EngineReceipt, executionId: string, generation: number): Promise<void>;
}

export interface ExecutionCheckpointSink {
  record(checkpoint: ExecutionCheckpoint, execution: DeployExecutionRecord): Promise<{ accepted: boolean; safeReason?: string }>;
  confirm(confirmation: ExecutionConfirmation, execution: DeployExecutionRecord): Promise<{ accepted: boolean; safeReason?: string }>;
}

export class DeployExecutionError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(assertSafeText(message, 'Deployment error', 500));
    this.name = 'DeployExecutionError';
    this.status = status;
    this.code = code;
  }
}

const PUBLIC_ALIAS_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const PROVIDER_KEY_RE = /^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9_.-]*$/;
const BINDING_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const PURPOSE_RE = /^[a-z][a-z0-9-]{0,62}$/;
const SAFE_STEP_RE = /^[a-z][a-z0-9-]{0,79}$/;
const HEX_64_RE = /^[0-9a-f]{64}$/i;

export function assertPublicAlias(value: string): string {
  if (!PUBLIC_ALIAS_RE.test(value)) {
    throw new DeployExecutionError(422, 'invalid_public_alias', 'Invalid public deploy-target alias.');
  }
  return value;
}

export function assertProviderKey(value: string): string {
  if (!PROVIDER_KEY_RE.test(value)) {
    throw new DeployExecutionError(422, 'invalid_provider_key', 'Implementation provider keys must be namespaced.');
  }
  return value;
}

export function assertHash(value: string, field = 'hash'): string {
  if (!HEX_64_RE.test(value)) {
    throw new DeployExecutionError(422, 'invalid_hash', `Invalid ${field}.`);
  }
  return value.toLowerCase();
}

export function assertEngineRegistration(value: ExecutionEngineRegistration): ExecutionEngineRegistration {
  if (!BINDING_RE.test(value.binding) || !PURPOSE_RE.test(value.purpose)) {
    throw new DeployExecutionError(422, 'invalid_engine_binding', 'Invalid execution-engine binding or purpose.');
  }
  if (!['durable_object', 'workflow', 'http_service'].includes(value.kind)) {
    throw new DeployExecutionError(422, 'invalid_engine_kind', 'Unsupported execution-engine kind.');
  }
  if (!Number.isInteger(value.contractVersion) || value.contractVersion < 1) {
    throw new DeployExecutionError(422, 'invalid_engine_contract', 'Invalid execution-engine contract version.');
  }
  for (const method of ['start', 'get', 'cancel', 'reconcile'] as const) {
    if (typeof value.capabilities[method] !== 'boolean') {
      throw new DeployExecutionError(422, 'invalid_engine_capabilities', `Invalid engine capability: ${method}.`);
    }
  }
  if (value.className !== undefined) assertSafeText(value.className, 'Engine class', 160);
  if (value.scriptName !== undefined) assertSafeText(value.scriptName, 'Engine script', 160);
  return value;
}

export function assertAliasRegistration(value: DeployTargetAliasRegistration): DeployTargetAliasRegistration {
  assertPublicAlias(value.publicAlias);
  assertProviderKey(value.providerKey);
  assertSafeText(value.displayName, 'Target display name', 160);
  assertSafeText(value.ownerPluginId, 'Owner plugin', 80);
  assertSafeText(value.authorizationPolicyKey, 'Authorization policy', 100);
  assertSafeText(value.approvalPolicyKey, 'Approval policy', 100);
  assertHash(value.targetBaselineHash, 'target baseline hash');
  if (!Number.isInteger(value.contractVersion) || value.contractVersion < 1 ||
      !Number.isInteger(value.cliProtocolVersion) || value.cliProtocolVersion < 1) {
    throw new DeployExecutionError(422, 'invalid_target_contract', 'Invalid target or CLI contract version.');
  }
  if (value.capabilities.deploy) {
    if (!value.executionEngine) throw new DeployExecutionError(422, 'engine_required', 'Deploy targets require an execution engine registration.');
    assertEngineRegistration(value.executionEngine);
  }
  return value;
}

/** Provider-owned aliases resolved through Core's generic, collision-safe registry. */
export class DeployTargetAliasRegistry {
  private readonly aliases = new Map<string, DeployTargetAliasRegistration>();
  private readonly providers = new Map<string, string>();

  register(input: DeployTargetAliasRegistration): DeployTargetAliasRegistration {
    const value = assertAliasRegistration(input);
    const existing = this.aliases.get(value.publicAlias);
    if (existing) {
      if (existing.ownerPluginId !== value.ownerPluginId || existing.providerKey !== value.providerKey) {
        throw new DeployExecutionError(409, 'alias_collision', 'The public alias is already owned by another provider.');
      }
      if (existing.targetBaselineHash !== value.targetBaselineHash) {
        throw new DeployExecutionError(409, 'target_drift', 'The target baseline changed; register a new version explicitly.');
      }
    }
    const providerOwner = this.providers.get(value.providerKey);
    if (providerOwner && providerOwner !== value.ownerPluginId) {
      throw new DeployExecutionError(409, 'provider_collision', 'The implementation provider is already registered by another plugin.');
    }
    this.aliases.set(value.publicAlias, {
      ...value,
      ...(value.executionEngine ? {
        executionEngine: { ...value.executionEngine, capabilities: { ...value.executionEngine.capabilities } },
      } : {}),
    });
    this.providers.set(value.providerKey, value.ownerPluginId);
    return value;
  }

  resolve(publicAlias: string): DeployTargetAliasRegistration {
    const value = this.aliases.get(assertPublicAlias(publicAlias));
    if (!value) throw new DeployExecutionError(404, 'unknown_deploy_target', 'Unknown deploy-target alias.');
    return value;
  }

  list(): DeployTargetAliasRegistration[] {
    return [...this.aliases.values()].map((value) => ({
      ...value,
      ...(value.executionEngine ? {
        executionEngine: { ...value.executionEngine, capabilities: { ...value.executionEngine.capabilities } },
      } : {}),
    }));
  }
}

export class InMemoryEngineReceiptStore implements EngineReceiptStore {
  private readonly receipts = new Map<string, EngineReceipt>();

  async getEngineReceipt(executionId: string, generation: number): Promise<EngineReceipt | null> {
    return this.receipts.get(`${executionId}:${generation}`) ?? null;
  }

  async saveEngineReceipt(receipt: EngineReceipt, executionId: string, generation: number): Promise<void> {
    this.receipts.set(`${executionId}:${generation}`, { ...receipt });
  }
}

export interface DispatcherOptions {
  aliases: DeployTargetAliasRegistry;
  executions: ExecutionRecordStore;
  receipts: EngineReceiptStore;
  engines: ReadonlyMap<string, DeploymentExecutionEngine>;
  policy: ExecutionPolicy;
  now?: () => Date;
}

/** Engine-agnostic dispatcher. Provider policy and engine implementation stay separate. */
export class DeployExecutionDispatcher {
  private readonly options: DispatcherOptions;
  private readonly now: () => Date;

  constructor(options: DispatcherOptions) {
    this.options = options;
    this.now = options.now ?? (() => new Date());
  }

  async dispatch(executionId: string): Promise<EngineReceipt> {
    const execution = await this.requireExecution(executionId);
    const decision = await this.options.policy.authorizeExecution(execution);
    if (decision === 'deny') throw new DeployExecutionError(403, 'execution_denied', 'Deployment execution was denied by target policy.');
    if (decision === 'reconcile') return this.reconcile(executionId);
    return this.start(execution, false);
  }

  async reconcile(executionId: string): Promise<EngineReceipt> {
    const execution = await this.requireExecution(executionId);
    this.assertCurrent(execution, true);
    if (!execution.providerVersionId && !execution.providerOperationId) {
      const decision = await this.options.policy.authorizeExecution(execution);
      if (decision === 'deny') throw new DeployExecutionError(403, 'execution_denied', 'Deployment execution was denied by target policy.');
      // There is no provider outcome to read back yet. Starting is idempotent
      // through the engine receipt/Workflow instance ID and repairs a failed
      // dispatch without creating a parallel deployment path.
      return this.start(execution, true);
    }
    const alias = this.options.aliases.resolve(execution.publicTargetKey);
    const registration = alias.executionEngine;
    if (!registration) throw new DeployExecutionError(409, 'deploy_execute_unsupported', 'This target is compile-only.');
    const engine = this.options.engines.get(registration.binding);
    if (!engine || !registration.capabilities.reconcile) {
      throw new DeployExecutionError(409, 'engine_incompatible', 'The registered engine cannot reconcile this execution.');
    }
    const receipt = await engine.reconcileExecution({ executionId, generation: execution.generation });
    await this.options.receipts.saveEngineReceipt(receipt, executionId, execution.generation);
    return receipt;
  }

  private async start(execution: DeployExecutionRecord, allowReconciliation: boolean): Promise<EngineReceipt> {
    this.assertCurrent(execution, allowReconciliation);
    const alias = this.options.aliases.resolve(execution.publicTargetKey);
    if (alias.targetBaselineHash !== execution.targetBaselineHash) {
      throw new DeployExecutionError(409, 'target_drift', 'The deploy-target baseline changed after compilation.');
    }
    const registration = alias.executionEngine;
    if (!registration) throw new DeployExecutionError(409, 'deploy_execute_unsupported', 'This target is compile-only.');
    if (registration.contractVersion !== 1 || !registration.capabilities.start) {
      throw new DeployExecutionError(409, 'engine_incompatible', 'The registered execution engine is incompatible.');
    }
    const engine = this.options.engines.get(registration.binding);
    if (!engine || engine.contractVersion !== registration.contractVersion) {
      throw new DeployExecutionError(409, 'engine_unavailable', 'The registered execution engine is unavailable.');
    }

    const receiptKey = `${execution.executionId}-${execution.generation}`;
    const existing = await this.options.receipts.getEngineReceipt(execution.executionId, execution.generation);
    if (existing) return existing;
    const receipt = await engine.startExecution(this.toStart(execution));
    if (!receipt.engineExecutionId) {
      throw new DeployExecutionError(502, 'invalid_engine_receipt', 'The execution engine returned no execution ID.');
    }
    await this.options.receipts.saveEngineReceipt(receipt, execution.executionId, execution.generation);
    return { ...receipt, engineExecutionId: receipt.engineExecutionId || receiptKey };
  }

  async cancel(executionId: string, reason: string): Promise<EngineReceipt> {
    const execution = await this.requireExecution(executionId);
    const alias = this.options.aliases.resolve(execution.publicTargetKey);
    const registration = alias.executionEngine;
    if (!registration) throw new DeployExecutionError(409, 'deploy_execute_unsupported', 'This target is compile-only.');
    const engine = this.options.engines.get(registration.binding);
    if (!engine || !registration.capabilities.cancel) {
      throw new DeployExecutionError(409, 'engine_incompatible', 'The registered engine cannot cancel this execution.');
    }
    const receipt = await engine.cancelExecution({ executionId, generation: execution.generation, reason: assertSafeText(reason, 'Cancellation reason', 500) });
    await this.options.receipts.saveEngineReceipt(receipt, executionId, execution.generation);
    return receipt;
  }

  private async requireExecution(executionId: string): Promise<DeployExecutionRecord> {
    const execution = await this.options.executions.get(assertSafeText(executionId, 'Execution ID', 100));
    if (!execution) throw new DeployExecutionError(404, 'execution_not_found', 'Deployment execution was not found.');
    return execution;
  }

  private assertCurrent(execution: DeployExecutionRecord, allowReconciliation = false): void {
    if (execution.status !== 'deploying' && !(allowReconciliation && execution.status === 'reconciliation_required')) {
      throw new DeployExecutionError(409, 'invalid_execution_state', `Execution cannot run from status ${execution.status}.`);
    }
    if (this.now().toISOString() >= execution.requestValidUntil) {
      throw new DeployExecutionError(409, 'authorization_review_expired', 'The deployment request review window expired.');
    }
  }

  private toStart(execution: DeployExecutionRecord): ExecutionStart {
    return {
      executionId: execution.executionId,
      generation: execution.generation,
      publicTargetKey: execution.publicTargetKey,
      bundleRef: execution.bundleRef,
      receiptHash: execution.receiptHash,
      targetBaselineHash: execution.targetBaselineHash,
      idempotencyKey: execution.idempotencyKey,
      requestValidUntil: execution.requestValidUntil,
    };
  }
}

/** Validates ordered, generation-fenced checkpoints before they reach a store. */
export class DeployCheckpointService {
  async record(checkpoint: ExecutionCheckpoint, execution: DeployExecutionRecord): Promise<{ accepted: boolean; safeReason?: string }> {
    if (checkpoint.executionId !== execution.executionId || checkpoint.generation !== execution.generation) {
      return { accepted: false, safeReason: 'stale_generation' };
    }
    if (!['deploying', 'reconciliation_required'].includes(execution.status)) return { accepted: false, safeReason: 'invalid_execution_state' };
    if (!SAFE_STEP_RE.test(checkpoint.stepKey) || !Number.isInteger(checkpoint.stepAttempt) || checkpoint.stepAttempt < 1) {
      throw new DeployExecutionError(422, 'invalid_checkpoint', 'Invalid checkpoint step or attempt.');
    }
    if (checkpoint.providerVersionId) assertSafeText(checkpoint.providerVersionId, 'Provider version ID', 160);
    if (checkpoint.providerOperationId) assertSafeText(checkpoint.providerOperationId, 'Provider operation ID', 160);
    if (checkpoint.runtimePolicyHash) assertHash(checkpoint.runtimePolicyHash, 'runtime policy hash');
    if (checkpoint.evidenceRef) assertSafeText(checkpoint.evidenceRef, 'Evidence reference', 500);
    if (checkpoint.safeReason) assertSafeText(checkpoint.safeReason, 'Checkpoint reason', 500);
    return { accepted: true };
  }

  async confirm(confirmation: ExecutionConfirmation, execution: DeployExecutionRecord): Promise<{ accepted: boolean; safeReason?: string }> {
    if (confirmation.executionId !== execution.executionId || confirmation.generation !== execution.generation) {
      return { accepted: false, safeReason: 'stale_generation' };
    }
    if (!['deploying', 'reconciliation_required'].includes(execution.status)) return { accepted: false, safeReason: 'invalid_execution_state' };
    assertSafeText(confirmation.providerVersionId, 'Provider version ID', 160);
    assertSafeText(confirmation.providerOperationId, 'Provider operation ID', 160);
    assertHash(confirmation.runtimePolicyHash, 'runtime policy hash');
    assertSafeText(confirmation.evidenceRef, 'Evidence reference', 500);
    if (!['readback-verified', 'live-verified'].includes(confirmation.confirmationLevel)) {
      throw new DeployExecutionError(409, 'confirmation_required', 'Active-deployment readback is required.');
    }
    if (confirmation.previewUrl) assertSafeText(confirmation.previewUrl, 'Preview URL', 500);
    return { accepted: true };
  }
}

export interface WorkflowInstanceLike {
  status(): Promise<{ status: string }>;
  terminate(): Promise<void>;
}

export interface WorkflowBindingLike {
  create(options: { id: string; params: ExecutionStart }): Promise<{ id: string }>;
  get(id: string): WorkflowInstanceLike;
}

function workflowInstanceId(input: { executionId: string; generation: number }): string {
  const id = `${input.executionId}-${input.generation}`;
  if (id.length > 100 || id.startsWith('-') || !/^[A-Za-z0-9_-]+$/.test(id)) {
    throw new DeployExecutionError(422, 'invalid_workflow_instance_id', 'The Workflow instance ID is invalid.');
  }
  return id;
}

/** Adapts a provider Workflow binding to the generic engine RPC without importing its class. */
export class WorkflowExecutionEngineAdapter implements DeploymentExecutionEngine {
  readonly contractVersion = 1;
  private readonly binding: WorkflowBindingLike;
  private readonly receipts: EngineReceiptStore;
  private readonly reconcileHandler?: (input: { executionId: string; generation: number }) => Promise<EngineReceipt>;

  constructor(options: {
    binding: WorkflowBindingLike;
    receipts: EngineReceiptStore;
    reconcileHandler?: (input: { executionId: string; generation: number }) => Promise<EngineReceipt>;
  }) {
    this.binding = options.binding;
    this.receipts = options.receipts;
    this.reconcileHandler = options.reconcileHandler;
  }

  async startExecution(input: ExecutionStart): Promise<EngineReceipt> {
    const id = workflowInstanceId(input);
    const existing = await this.receipts.getEngineReceipt(input.executionId, input.generation);
    if (existing) return existing;
    try {
      const created = await this.binding.create({ id, params: input });
      const receipt: EngineReceipt = { engineExecutionId: created.id, status: 'accepted' };
      await this.receipts.saveEngineReceipt(receipt, input.executionId, input.generation);
      return receipt;
    } catch (error) {
      if (isDuplicateWorkflowInstance(error)) {
        const current = await this.getExecution({ executionId: input.executionId, generation: input.generation });
        await this.receipts.saveEngineReceipt(current, input.executionId, input.generation);
        return current;
      }
      throw error;
    }
  }

  async getExecution(input: { executionId: string; generation: number }): Promise<EngineReceipt> {
    const id = workflowInstanceId(input);
    const instance = this.binding.get(id);
    const current = await instance.status();
    const receipt: EngineReceipt = {
      engineExecutionId: id,
      status: mapWorkflowStatus(current.status),
    };
    const previous = await this.receipts.getEngineReceipt(input.executionId, input.generation);
    const merged = { ...previous, ...receipt };
    await this.receipts.saveEngineReceipt(merged, input.executionId, input.generation);
    return merged;
  }

  async cancelExecution(input: { executionId: string; generation: number; reason: string }): Promise<EngineReceipt> {
    assertSafeText(input.reason, 'Cancellation reason', 500);
    const id = workflowInstanceId(input);
    await this.binding.get(id).terminate();
    const receipt: EngineReceipt = { engineExecutionId: id, status: 'failed', safeReason: input.reason };
    await this.receipts.saveEngineReceipt(receipt, input.executionId, input.generation);
    return receipt;
  }

  async reconcileExecution(input: { executionId: string; generation: number }): Promise<EngineReceipt> {
    if (this.reconcileHandler) {
      const receipt = await this.reconcileHandler(input);
      await this.receipts.saveEngineReceipt(receipt, input.executionId, input.generation);
      return receipt;
    }
    const current = await this.getExecution(input);
    return { ...current, status: 'awaiting_reconciliation', safeReason: 'Independent provider readback is required.' };
  }
}

function isDuplicateWorkflowInstance(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; message?: unknown; cause?: { code?: unknown } };
  return candidate.code === 10405 || candidate.code === 10415 || candidate.cause?.code === 10405 || candidate.cause?.code === 10415 ||
    (typeof candidate.message === 'string' && /already exists|duplicate/i.test(candidate.message));
}

function mapWorkflowStatus(status: string): EngineExecutionStatus {
  const normalized = status.toLowerCase();
  if (['complete', 'completed', 'succeeded', 'success'].includes(normalized)) return 'succeeded';
  if (['error', 'errored', 'failed', 'terminated', 'cancelled'].includes(normalized)) return 'failed';
  if (['waiting', 'paused', 'waiting_for_event'].includes(normalized)) return 'awaiting_reconciliation';
  if (['queued', 'running', 'running_step', 'sleeping'].includes(normalized)) return 'running';
  return 'accepted';
}

export async function hashExecutionStart(input: ExecutionStart): Promise<string> {
  return sha256Hex(canonicalJson(input));
}
