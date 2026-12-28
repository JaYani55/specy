import type { ZodType } from 'zod';
import { getRegisteredApiPluginHooks } from '../plugin-hooks.ts';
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

  describeTargets(
    ctx: ProviderCallContext,
    rows: ProjectDeployTargetRow[],
  ): Promise<Record<string, DeployTargetDescription>>;

  describeProjects?(
    ctx: ProviderCallContext,
    refs: Array<{ tenantId: string; projectKey: string; projectId?: string }>,
  ): Promise<Record<string, { projectLabel: string }>>;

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
  for (const method of ['describeProjects', 'syncSecrets', 'execute', 'describeProjectLifecycle', 'finalizeProjectResource'] as const) {
    if (raw[method] !== undefined && typeof raw[method] !== 'function') {
      errors.push(`${targetKey || pluginId}: ${method} must be a function when provided`);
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
