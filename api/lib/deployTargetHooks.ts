import type { ZodType } from 'zod';
import { createSupabaseAdminClient, type Env } from './supabase.ts';
import type { DeployTargetConfigRecord } from './deployExecutionStore.ts';
import { getRegisteredApiPluginHooks } from '../plugin-hooks.ts';
import { getRegisteredPluginMetadata } from '../plugin-metadata.ts';
import {
  assertAliasRegistration,
  assertEngineRegistration,
  DeployExecutionError,
  DeployTargetAliasRegistry,
  type ApprovalDecision,
  type ApprovalEvidence,
  type CandidateExecution,
  type DeployExecutionRecord,
  type DeployTargetAliasRegistration,
  type EngineReceipt,
  type ExecutionDecision,
  type ExecutionEngineRegistration,
  type PersistedExecution,
  type SubmissionDecision,
  type TargetReadiness,
  type VerifiedActorRequest,
} from './deployExecutionEngine.ts';
import type {
  BindingKind,
  ProviderCallContext,
  ProviderLifecycleFinalizeInput,
  ProviderLifecycleProject,
  ProviderLifecycleResource,
} from './bindingHooks.ts';

export interface ProjectDeployTargetRow {
  id: string;
  tenant_id: string;
  project_key: string;
  project_id?: string | null;
  deploy_target_key: string;
  target_config: Record<string, unknown>;
  is_default: boolean;
  status: 'pending' | 'ready' | 'error' | 'disabled';
  last_deployed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface DeployTargetDescription {
  targetLabel: string;
  projectLabel?: string;
  statusMessage?: string;
}

export interface DeploySourceFile {
  path: string;
  bytes: Uint8Array;
  mode?: '100644' | '100755';
}

export interface DeploySourceTree {
  files: ReadonlyMap<string, DeploySourceFile>;
}

export interface CompilationReceiptBinding {
  handle: string;
  kind: BindingKind;
  providerKey: string;
  revisionHash: string;
  artifactHash: string;
}

export interface CompilationReceipt {
  version: 2;
  compilerVersion: 2;
  targetKey: string;
  tenantId: string;
  projectKey: string;
  projectId: string;
  baselineHash: string;
  packageBaselineHash: string;
  bindings: CompilationReceiptBinding[];
  receiptHash: string;
}

export interface DeployExecuteContext extends ProviderCallContext {
  tenantId: string;
  projectKey: string;
  projectId?: string;
}

export interface DeployTargetProvider {
  targetKey: string;
  displayName: string;
  targetConfigSchema: ZodType<Record<string, unknown>>;
  supportedBindingProviders?: string[];
  contractVersion?: number;
  authorizationPolicyKey?: string;
  approvalPolicyKey?: string;
  cliProtocolVersion?: number;
  executionEngine?: ExecutionEngineRegistration;
  capabilities?: {
    compile: boolean;
    producerBuild: boolean;
    deploy: boolean;
    syncSecrets: boolean;
    supportsRollbackByVersion?: boolean;
  };

  authorizeSubmission?(
    ctx: ProviderCallContext,
    input: { request: VerifiedActorRequest; candidate: CandidateExecution },
  ): Promise<SubmissionDecision>;

  authorizeApproval?(
    ctx: ProviderCallContext,
    input: { reviewer: VerifiedActorRequest; execution: PersistedExecution; evidence: ApprovalEvidence },
  ): Promise<ApprovalDecision>;

  authorizeExecution?(
    ctx: ProviderCallContext,
    input: { execution: PersistedExecution },
  ): Promise<ExecutionDecision>;

  describeReadiness?(
    ctx: ProviderCallContext,
    input: { projectId: string; request?: VerifiedActorRequest },
  ): Promise<TargetReadiness>;

  resolveRuntimeBindings?(
    ctx: ProviderCallContext,
    input: {
      execution: DeployExecutionRecord;
      target: DeployTargetConfigRecord;
      receiptBindings: Array<{ handle: string; revisionHash: string }>;
    },
  ): Promise<{ revisionHashes: Record<string, string> }>;

  describeTargets(
    ctx: ProviderCallContext,
    rows: ProjectDeployTargetRow[],
  ): Promise<Record<string, DeployTargetDescription>>;

  describeProjects?(
    ctx: ProviderCallContext,
    refs: Array<{ tenantId: string; projectKey: string; projectId?: string }>,
  ): Promise<Record<string, { projectLabel: string }>>;

  deploy?(
    ctx: DeployExecuteContext,
    input: {
      execution: DeployExecutionRecord;
      target: ProjectDeployTargetRow;
      compilationReceipt: Record<string, unknown>;
    },
  ): Promise<EngineReceipt>;

  reconcileExecution?(
    ctx: ProviderCallContext,
    input: {
      executionId: string;
      target: ProjectDeployTargetRow;
      providerOperationId: string | null;
      providerVersionId: string | null;
    },
  ): Promise<EngineReceipt>;

  syncSecrets?(
    ctx: DeployExecuteContext,
    target: ProjectDeployTargetRow,
    secrets: Record<string, string>,
  ): Promise<void>;

  execute?(
    ctx: DeployExecuteContext,
    input: {
      target: ProjectDeployTargetRow;
      source: DeploySourceTree;
      generatedFiles: Record<string, string>;
      ciEnvVars: Record<string, string>;
      compilationReceipt: CompilationReceipt;
    },
  ): Promise<{ deploymentId: string; commitSha?: string; previewUrl?: string }>;

  describeProjectLifecycle?(
    ctx: ProviderCallContext,
    project: ProviderLifecycleProject,
  ): Promise<ProviderLifecycleResource[]>;

  finalizeProjectResource?(
    ctx: ProviderCallContext,
    input: ProviderLifecycleFinalizeInput,
  ): Promise<{ evidenceRef: string }>;
}

export interface RegisteredDeployTargetProvider extends DeployTargetProvider {
  pluginId: string;
  ownership: 'core' | 'plugin';
}

export interface DeployTargetRegistry {
  providers: RegisteredDeployTargetProvider[];
  errors: string[];
}

/**
 * Core hook target: `bindings.deployTargets`
 * Scope: api · Kind: transform · Status: wired
 * Dispatch: api/lib/deployTargetHooks.ts collectDeployTargetProviders() ← api/lib/bindingService.ts and api/routes/adminBindings.ts
 * Context: DeployTargetRegistry — registered build-time DeployTargetProvider contributions plus validation errors
 *
 * Collects project deploy-target implementations. This is distinct from BIPS
 * deployment_path infrastructure intents and remains build-time only.
 */
export const DEPLOY_TARGETS_HOOK = 'bindings.deployTargets';

export const CORE_DEPLOY_TARGET_PROVIDERS: RegisteredDeployTargetProvider[] = [];

export class DeployTargetRegistryError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Deploy target registry is invalid: ${issues.join('; ')}`);
    this.name = 'DeployTargetRegistryError';
    this.issues = issues;
  }
}

const TARGET_KEY_RE = /^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9_.-]*$/;

function validateTarget(
  candidate: unknown,
  pluginId: string,
): { provider?: RegisteredDeployTargetProvider; errors: string[] } {
  const errors: string[] = [];
  if (!candidate || typeof candidate !== 'object') {
    return { errors: [`${pluginId}: deploy target contribution is not an object`] };
  }
  const raw = candidate as Partial<DeployTargetProvider>;
  const targetKey = typeof raw.targetKey === 'string' ? raw.targetKey : '';
  const expectedPrefix = pluginId === 'core' ? 'core.' : `${pluginId}.`;
  if (!TARGET_KEY_RE.test(targetKey) || !targetKey.startsWith(expectedPrefix)) {
    errors.push(`${pluginId}: targetKey '${targetKey}' must be namespaced as '${expectedPrefix}*'`);
  }
  if (typeof raw.displayName !== 'string' || raw.displayName.trim() === '') {
    errors.push(`${targetKey || pluginId}: displayName is required`);
  }
  if (!raw.targetConfigSchema || typeof raw.targetConfigSchema.parse !== 'function') {
    errors.push(`${targetKey || pluginId}: targetConfigSchema must be a Zod schema`);
  }
  if (typeof raw.describeTargets !== 'function') {
    errors.push(`${targetKey || pluginId}: missing required method describeTargets()`);
  }
  for (const method of [
    'describeProjects', 'syncSecrets', 'execute', 'deploy', 'reconcileExecution',
    'authorizeSubmission', 'authorizeApproval', 'authorizeExecution', 'describeReadiness',
    'describeProjectLifecycle', 'finalizeProjectResource',
  ] as const) {
    if (raw[method] !== undefined && typeof raw[method] !== 'function') {
      errors.push(`${targetKey || pluginId}: ${method} must be a function when provided`);
    }
  }
  if (raw.contractVersion === 2) {
    for (const field of ['authorizationPolicyKey', 'approvalPolicyKey', 'cliProtocolVersion'] as const) {
      if (typeof raw[field] !== 'string' && typeof raw[field] !== 'number') {
        errors.push(`${targetKey || pluginId}: contract v2 requires ${field}.`);
      }
    }
    if (!raw.capabilities) {
      errors.push(`${targetKey || pluginId}: contract v2 requires capabilities.`);
    }
    for (const method of ['authorizeSubmission', 'authorizeApproval', 'authorizeExecution', 'describeReadiness'] as const) {
      if (typeof raw[method] !== 'function') errors.push(`${targetKey || pluginId}: contract v2 requires ${method}().`);
    }
    if (raw.capabilities?.deploy) {
      if (!raw.executionEngine) {
        errors.push(`${targetKey || pluginId}: deploy targets require executionEngine metadata.`);
      } else {
        try {
          assertEngineRegistration(raw.executionEngine);
        } catch (error) {
          errors.push(`${targetKey || pluginId}: ${error instanceof Error ? error.message : 'invalid executionEngine'}`);
        }
      }
      for (const method of ['deploy', 'reconcileExecution'] as const) {
        if (typeof raw[method] !== 'function') errors.push(`${targetKey || pluginId}: deploy targets require ${method}().`);
      }
    }
  }
  if (errors.length > 0) return { errors };
  return {
    provider: {
      ...(raw as DeployTargetProvider),
      pluginId,
      ownership: pluginId === 'core' ? 'core' : 'plugin',
    },
    errors: [],
  };
}

export async function collectDeployTargetProviders(): Promise<DeployTargetRegistry> {
  const candidates: Array<{ candidate: unknown; pluginId: string }> = [
    ...CORE_DEPLOY_TARGET_PROVIDERS.map((provider) => ({ candidate: provider, pluginId: 'core' })),
  ];
  const hooks = getRegisteredApiPluginHooks()
    .filter((hook) => hook.target === DEPLOY_TARGETS_HOOK)
    .sort((a, b) => (a.order ?? 100) - (b.order ?? 100));

  for (const hook of hooks) {
    try {
      const result = await hook.handler({ contributions: [] }) as unknown;
      const list = Array.isArray(result) ? result : [result];
      for (const candidate of list) candidates.push({ candidate, pluginId: hook.pluginId ?? '' });
    } catch (error) {
      candidates.push({
        candidate: null,
        pluginId: `${hook.pluginId ?? 'unknown'} (handler failed: ${error instanceof Error ? error.message : 'unknown error'})`,
      });
    }
  }

  const providers: RegisteredDeployTargetProvider[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const { candidate, pluginId } of candidates) {
    const result = validateTarget(candidate, pluginId);
    errors.push(...result.errors);
    if (!result.provider) continue;
    if (seen.has(result.provider.targetKey)) {
      errors.push(`duplicate deploy targetKey '${result.provider.targetKey}'`);
      continue;
    }
    seen.add(result.provider.targetKey);
    providers.push(result.provider);
  }
  return { providers, errors };
}

export async function requireDeployTargetProvider(targetKey: string): Promise<RegisteredDeployTargetProvider> {
  const registry = await collectDeployTargetProviders();
  if (registry.errors.length > 0) throw new DeployTargetRegistryError(registry.errors);
  const provider = registry.providers.find((entry) => entry.targetKey === targetKey);
  if (!provider) throw new DeployTargetRegistryError([`unknown deploy target '${targetKey}'`]);
  return provider;
}

export interface DeployTargetAliasRegistryResult {
  registry: DeployTargetAliasRegistry;
  errors: string[];
}

/** Reads provider-owned public aliases from generated plugin metadata. */
export async function collectDeployTargetAliases(): Promise<DeployTargetAliasRegistryResult> {
  const registry = new DeployTargetAliasRegistry();
  const errors: string[] = [];
  const metadata = getRegisteredPluginMetadata() as unknown as Array<{
    pluginId: string;
    deployTargetAliases?: DeployTargetAliasRegistration[];
  }>;
  for (const plugin of metadata) {
    for (const candidate of plugin.deployTargetAliases ?? []) {
      try {
        const value = assertAliasRegistration(candidate);
        if (value.ownerPluginId !== plugin.pluginId) {
          errors.push(`${plugin.pluginId}: alias ownerPluginId does not match the manifest owner.`);
          continue;
        }
        if (plugin.pluginId !== 'core' && !value.providerKey.startsWith(`${plugin.pluginId}.`)) {
          errors.push(`${plugin.pluginId}: alias providerKey must be namespaced to the manifest owner.`);
          continue;
        }
        registry.register(value);
      } catch (error) {
        errors.push(error instanceof DeployExecutionError ? error.message : String(error));
      }
    }
  }
  return { registry, errors };
}

export async function syncDeployTargetAliases(env: Env): Promise<DeployTargetAliasRegistry> {
  const { registry, errors } = await collectDeployTargetAliases();
  if (errors.length > 0) throw new DeployTargetRegistryError(errors);
  const admin = await createSupabaseAdminClient(env);
  for (const alias of registry.list()) {
    const { error } = await admin.rpc('register_deploy_target_alias', { p_alias: alias });
    if (error) throw new DeployTargetRegistryError([error.message]);
  }
  return registry;
}

export async function requireDeployTargetAlias(publicAlias: string): Promise<DeployTargetAliasRegistration> {
  const { registry, errors } = await collectDeployTargetAliases();
  if (errors.length > 0) throw new DeployTargetRegistryError(errors);
  try {
    return registry.resolve(publicAlias);
  } catch (error) {
    throw new DeployTargetRegistryError([error instanceof Error ? error.message : String(error)]);
  }
}
