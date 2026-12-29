import type { Env, Queue } from './supabase.ts';
import { createSupabaseAdminClient } from './supabase.ts';
import {
  DeployExecutionDispatcher,
  DeployExecutionError,
  WorkflowExecutionEngineAdapter,
  type DeployExecutionRecord,
  type DeployTargetAliasRegistration,
  type DeploymentExecutionEngine,
  type EngineReceipt,
  type ExecutionStart,
  type WorkflowBindingLike,
} from './deployExecutionEngine.ts';
import { SupabaseDeployExecutionStore, type DeployExecutionStore, type DeployTargetConfigRecord } from './deployExecutionStore.ts';
import {
  syncDeployTargetAliases,
  requireDeployTargetProvider,
  type ProjectDeployTargetRow,
} from './deployTargetHooks.ts';
import type { ProviderCallContext } from './bindingHooks.ts';
import { assertSafeText } from './bindingValidation.ts';

interface QueueMessageLike {
  id: string;
  body: unknown;
  attempts: number;
  ack?: () => void;
  retry?: () => void;
}

interface QueueBatchLike {
  queue: string;
  messages: readonly QueueMessageLike[];
  ackAll(): void;
  retryAll(): void;
}

function systemContext(env: Env, providerKey: string): ProviderCallContext {
  return {
    env,
    signal: new AbortController().signal,
    actor: { kind: 'system', providerKey, reason: 'deploy execution dispatcher' },
  };
}

async function loadTargetRow(env: Env, targetId: string): Promise<ProjectDeployTargetRow> {
  const admin = await createSupabaseAdminClient(env);
  const { data, error } = await admin.from('project_deploy_targets').select('*').eq('id', targetId).maybeSingle();
  if (error || !data) throw new DeployExecutionError(404, 'target_not_found', 'Deploy target was not found.');
  const row = data as Record<string, unknown>;
  return {
    id: String(row.id),
    tenant_id: String(row.tenant_id),
    project_key: String(row.project_key),
    project_id: row.project_id ? String(row.project_id) : null,
    deploy_target_key: String(row.deploy_target_key),
    target_config: (row.target_config ?? {}) as Record<string, unknown>,
    is_default: Boolean(row.is_default),
    status: String(row.status) as ProjectDeployTargetRow['status'],
    last_deployed_at: row.last_deployed_at ? String(row.last_deployed_at) : null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function isDirectEngine(value: unknown): value is DeploymentExecutionEngine {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<DeploymentExecutionEngine>;
  return typeof candidate.startExecution === 'function' && typeof candidate.getExecution === 'function' &&
    typeof candidate.cancelExecution === 'function' && typeof candidate.reconcileExecution === 'function' &&
    typeof candidate.contractVersion === 'number';
}

async function engineForAlias(env: Env, alias: DeployTargetAliasRegistration, store: DeployExecutionStore): Promise<DeploymentExecutionEngine> {
  const registration = alias.executionEngine;
  if (!registration) throw new DeployExecutionError(409, 'deploy_execute_unsupported', 'This target is compile-only.');
  const provider = await requireDeployTargetProvider(alias.providerKey);
  const binding = (env as unknown as Record<string, unknown>)[registration.binding];
  if (registration.kind === 'workflow') {
    if (!binding || typeof binding !== 'object' || typeof (binding as WorkflowBindingLike).create !== 'function' || typeof (binding as WorkflowBindingLike).get !== 'function') {
      throw new DeployExecutionError(409, 'engine_unavailable', `Workflow binding ${registration.binding} is not configured.`);
    }
    return new WorkflowExecutionEngineAdapter({
      binding: binding as WorkflowBindingLike,
      receipts: store,
      reconcileHandler: async ({ executionId }) => {
        const context = await store.getExecutionContext(executionId);
        if (!context?.execution || !context.target) throw new DeployExecutionError(404, 'execution_not_found', 'Execution context was not found.');
        const target = await loadTargetRow(env, context.target.id);
        if (!provider.reconcileExecution) throw new DeployExecutionError(409, 'engine_incompatible', 'Provider does not implement reconciliation.');
        const latest = await store.get(executionId);
        const providerOperationId = latest?.providerOperationId ?? null;
        const providerVersionId = latest?.providerVersionId ?? null;
        return provider.reconcileExecution(systemContext(env, alias.providerKey), {
          executionId,
          target,
          providerOperationId,
          providerVersionId,
        });
      },
    });
  }
  if (isDirectEngine(binding) && binding.contractVersion === registration.contractVersion) {
    return binding;
  }
  throw new DeployExecutionError(409, 'engine_unavailable', `Execution engine ${registration.binding} does not implement the required RPC contract.`);
}

export async function createDeployExecutionDispatcher(env: Env, store = new SupabaseDeployExecutionStore(env)): Promise<DeployExecutionDispatcher> {
  const registry = await syncDeployTargetAliases(env);
  const engines = new Map<string, DeploymentExecutionEngine>();
  for (const alias of registry.list()) {
    if (!alias.capabilities.deploy || !alias.executionEngine) continue;
    if (engines.has(alias.executionEngine.binding)) continue;
    engines.set(alias.executionEngine.binding, await engineForAlias(env, alias, store));
  }
  return new DeployExecutionDispatcher({
    aliases: registry,
    executions: store,
    receipts: store,
    engines,
    policy: {
      authorizeExecution: async (execution) => {
        const provider = await requireDeployTargetProvider(execution.providerKey);
        if (provider.authorizeExecution) {
          const decision = await provider.authorizeExecution(systemContext(env, execution.providerKey), { execution });
          return decision.decision;
        }
        if (execution.status === 'reconciliation_required') return 'reconcile';
        if (execution.status !== 'deploying') return 'deny';
        return Date.now() < Date.parse(execution.requestValidUntil) ? 'deploy' : 'deny';
      },
    },
  });
}

function errorText(error: unknown): string {
  return assertSafeText(error instanceof Error ? error.message : String(error), 'Dispatcher error', 500);
}

function safeRetry(error: unknown): boolean {
  if (!(error instanceof DeployExecutionError)) return false;
  return ['engine_unavailable', 'engine_incompatible', 'target_drift', 'execution_not_found', 'invalid_execution_state', 'registry_invalid'].includes(error.code);
}

async function recordDispatchFailure(store: DeployExecutionStore, execution: DeployExecutionRecord, error: unknown): Promise<void> {
  await store.record({
    executionId: execution.executionId,
    generation: execution.generation,
    stepKey: 'dispatcher',
    stepAttempt: 1,
    status: 'awaiting_reconciliation',
    safeReason: errorText(error),
  }, execution);
}

/** Dedicated deploy queue handler. It never uses batch.ackAll for deploy messages. */
export async function handleDeployExecutionBatch(batch: QueueBatchLike, env: Env): Promise<void> {
  if (!batch.queue.endsWith('--core--deploy-executions')) return;
  const store = new SupabaseDeployExecutionStore(env);
  const dispatcher = await createDeployExecutionDispatcher(env, store);
  for (const message of batch.messages) {
    const body = message.body as { executionId?: unknown; generation?: unknown };
    const executionId = typeof body?.executionId === 'string' ? body.executionId : '';
    const generation = Number(body?.generation);
    if (!executionId || !Number.isInteger(generation) || generation < 1) {
      message.ack?.();
      continue;
    }
    const execution = await store.get(executionId);
    if (!execution || execution.generation !== generation) {
      message.ack?.(); // stale delivery is deliberately idempotent
      continue;
    }
    try {
      await store.touchOutboxLease(executionId, generation);
      await dispatcher.dispatch(executionId);
      message.ack?.();
    } catch (error) {
      if (safeRetry(error)) {
        message.retry?.();
        continue;
      }
      await recordDispatchFailure(store, execution, error);
      message.ack?.(); // uncertain outcome is reconciled, never blindly repeated
    }
  }
}

/** Publishes committed outbox rows. Failed sends remain pending for the next scheduled sweep. */
export async function drainDeployExecutionOutbox(env: Env): Promise<number> {
  const queue: Queue | undefined = env.DEPLOY_EXECUTION_QUEUE;
  if (!queue) return 0;
  const store = new SupabaseDeployExecutionStore(env);
  const pending = await store.listOutbox();
  let published = 0;
  for (const row of pending) {
    try {
      await queue.send(row.payload);
      await store.markOutboxPublished(row.id);
      published += 1;
    } catch (error) {
      console.error('[deploy-outbox] publish failed; row remains pending:', errorText(error));
    }
  }
  return published;
}

export function executionStartFromRecord(execution: DeployExecutionRecord): ExecutionStart {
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

export type { DeployTargetConfigRecord, EngineReceipt };
