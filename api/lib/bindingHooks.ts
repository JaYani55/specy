import type { ZodType } from 'zod';
import { getRegisteredApiPluginHooks } from '../plugin-hooks.ts';
import type { Env } from './supabase';
import type { VerifiedAuthSession } from './auth';
import type { ProjectDeployTargetRow } from './deployTargetHooks.ts';
import type { BindingKind, BindingStatus, LiveBindingStatus, ProviderHealthStatus } from './bindingTypes.ts';
import { validateBindingProvider } from './bindingProviderValidation.ts';

export type { BindingKind, BindingStatus, LiveBindingStatus, ProviderHealthStatus } from './bindingTypes.ts';
export { BINDING_KINDS } from './bindingTypes.ts';

export interface ProjectBindingRow {
  id: string;
  tenant_id: string;
  project_key: string;
  project_id?: string | null;
  handle: string;
  kind: BindingKind;
  provider_key: string;
  provider_resource_id: string | null;
  resource_sharing: 'shared' | 'exclusive';
  provider_evidence_generation: number;
  config_json: Record<string, unknown>;
  secret_ref: string | null;
  status: BindingStatus;
  status_message: string | null;
  last_checked_at: string | null;
  last_verified_at: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export type BindingActorContext =
  | { kind: 'user'; auth: VerifiedAuthSession }
  | { kind: 'system'; providerKey: string; reason: string };

export interface ProviderLifecycleOperation {
  operationId: string;
  generation: number;
}

export interface ProviderCallContext {
  env: Env;
  signal: AbortSignal;
  actor: BindingActorContext;
  /** Required for external deletion; absent for reads/verification. */
  lifecycleOperation?: ProviderLifecycleOperation;
}

export interface ProviderLifecycleProject {
  projectId: string;
  tenantId: string;
  status: 'active' | 'archived';
}

export interface ProviderLifecycleResource {
  providerKey: string;
  pluginId: string;
  tenantId: string;
  providerResourceId: string;
  resourceKind: 'binding' | 'deploy_target';
  appKind?: 'isolate' | 'container';
  label: string;
  status: 'active' | 'unassigned' | 'pending' | 'deleting' | 'deleted' | 'unknown';
  projectId?: string | null;
  target?: BindingVerificationTarget;
  retainSupported?: boolean;
  deleteSupported?: boolean;
}

export interface ProviderLifecycleFinalizeInput {
  project: ProviderLifecycleProject;
  resource: ProviderLifecycleResource;
  disposition: 'retain';
  reason: string;
}

export interface DeployResolveContext extends ProviderCallContext {
  tenantId: string;
  projectKey: string;
  projectId?: string;
  target: ProjectDeployTargetRow;
}

/** A persisted row or a prospective pre-insert row; never fabricated fields. */
export interface BindingVerificationTarget {
  tenantId: string;
  projectKey: string;
  projectId?: string;
  handle: string;
  kind: BindingKind;
  providerKey: string;
  providerResourceId: string | null;
  config: Record<string, unknown>;
}

export interface ProviderHealth {
  providerKey: string;
  displayName: string;
  pluginId: string;
  ownership: 'core' | 'plugin';
  supportedKinds: BindingKind[];
  status: ProviderHealthStatus;
  summary: string;
  details?: Record<string, string>;
  checkedAt: string;
}

export interface BindingDescription {
  resourceLabel: string;
  externalIdPreview?: string;
  projectLabel?: string;
  statusMessage?: string;
}

export interface BindingVerification {
  status: LiveBindingStatus;
  statusMessage?: string;
  resourceLabel?: string;
  externalIdPreview?: string;
  /** Stable artifact-affecting revision; never timestamps/generations. */
  revision: string;
}

export interface ResolvedBinding {
  projectId?: string;
  handle: string;
  kind: BindingKind;
  providerKey: string;
  providerResourceId: string | null;
  config: Record<string, unknown>;
  /** Stable artifact-affecting revision; never timestamps/generations. */
  revision: string;
  resolvedAt: string;
}

export interface CompiledBindingArtifacts {
  generatedFiles?: Record<string, string>;
  wranglerPatch?: Record<string, unknown>;
  packageJsonPatch?: Record<string, unknown>;
  ciEnvVars?: Record<string, string>;
}

export interface DeployTargetContext {
  target: ProjectDeployTargetRow;
  baseline: Record<string, unknown>;
  baselineHash: string;
  packageBaseline: Record<string, unknown>;
  packageBaselineHash: string;
  compilerOwnedPaths: string[];
}

export interface ProviderRecoverySummary {
  attempted: number;
  recovered: number;
  failed: number;
  results: Array<{ resourceId: string; status: LiveBindingStatus; message?: string }>;
}

export interface BindingProvider<TConfig = Record<string, unknown>> {
  providerKey: string;
  displayName: string;
  supportedKinds: BindingKind[];
  configSchema: ZodType<TConfig>;
  resourceIdSchema?: ZodType<string>;
  resourceSharing?: 'shared' | 'exclusive';

  checkHealth(ctx: ProviderCallContext): Promise<ProviderHealth>;
  describeBindings(
    ctx: ProviderCallContext,
    rows: ProjectBindingRow[],
  ): Promise<Record<string, BindingDescription>>;
  getInventorySummary?(ctx: ProviderCallContext): Promise<{ unboundResources: number; degradedResources?: number }>;

  beginVerification(
    ctx: ProviderCallContext,
    target: BindingVerificationTarget,
  ): Promise<{ generation: number }>;

  verifyBinding(
    ctx: ProviderCallContext,
    target: BindingVerificationTarget,
  ): Promise<BindingVerification>;

  recover?(ctx: ProviderCallContext): Promise<ProviderRecoverySummary>;

  resolveForDeploy(
    ctx: DeployResolveContext,
    row: ProjectBindingRow,
  ): Promise<ResolvedBinding>;

  resolveSecretsForDeploy?(
    ctx: DeployResolveContext,
    row: ProjectBindingRow,
  ): Promise<Record<string, string>>;

  /** Explicit, idempotent external deletion; detach alone never calls this. */
  deleteExternalResource?(
    ctx: ProviderCallContext,
    target: BindingVerificationTarget,
  ): Promise<{ evidenceRef: string }>;

  /** Safe inventory, including registered resources without a live Core binding. */
  describeProjectLifecycle?(
    ctx: ProviderCallContext,
    project: ProviderLifecycleProject,
  ): Promise<ProviderLifecycleResource[]>;

  /** Provider-owned retain/unassign finalization after Core detach. */
  finalizeProjectResource?(
    ctx: ProviderCallContext,
    input: ProviderLifecycleFinalizeInput,
  ): Promise<{ evidenceRef: string }>;

  compileArtifacts?(
    resolved: ResolvedBinding,
    target: DeployTargetContext,
  ): Promise<CompiledBindingArtifacts>;
}

export interface RegisteredBindingProvider extends BindingProvider<Record<string, unknown>> {
  pluginId: string;
  ownership: 'core' | 'plugin';
}

export interface BindingProviderRegistry {
  providers: RegisteredBindingProvider[];
  errors: string[];
}

/**
 * Core hook target: `bindings.providers`
 * Scope: api · Kind: transform · Status: wired
 * Dispatch: api/lib/bindingHooks.ts collectBindingProviders() ← api/lib/bindingService.ts and api/routes/adminBindings.ts
 * Context: BindingProviderRegistry — registered build-time BindingProvider contributions plus validation errors
 *
 * Collects provider implementations for project resources. Contributions are
 * build-time only; provider keys must be namespaced to the generating plugin.
 */
export const BINDING_PROVIDERS_HOOK = 'bindings.providers';

/** Core-owned providers can be added here without pretending they are plugins. */
export const CORE_BINDING_PROVIDERS: RegisteredBindingProvider[] = [];

export class BindingRegistryError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Binding provider registry is invalid: ${issues.join('; ')}`);
    this.name = 'BindingRegistryError';
    this.issues = issues;
  }
}

/**
 * Collect and validate all build-time provider contributions. Invalid or
 * duplicate contributions are returned as errors; write/compile callers use
 * requireBindingProvider(), which fails closed on any registry error.
 */
export async function collectBindingProviders(): Promise<BindingProviderRegistry> {
  const candidates: Array<{ candidate: unknown; pluginId: string }> = [
    ...CORE_BINDING_PROVIDERS.map((provider) => ({ candidate: provider, pluginId: 'core' })),
  ];
  const hooks = getRegisteredApiPluginHooks()
    .filter((hook) => hook.target === BINDING_PROVIDERS_HOOK)
    .sort((a, b) => (a.order ?? 100) - (b.order ?? 100));

  for (const hook of hooks) {
    try {
      const result = await hook.handler({ contributions: [] }) as unknown;
      const list = Array.isArray(result) ? result : [result];
      for (const candidate of list) {
        candidates.push({ candidate, pluginId: hook.pluginId ?? '' });
      }
    } catch (error) {
      candidates.push({
        candidate: null,
        pluginId: `${hook.pluginId ?? 'unknown'} (handler failed: ${error instanceof Error ? error.message : 'unknown error'})`,
      });
    }
  }

  const providers: RegisteredBindingProvider[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const { candidate, pluginId } of candidates) {
    const result = validateBindingProvider(candidate, pluginId);
    errors.push(...result.errors);
    if (!result.provider) continue;
    if (seen.has(result.provider.providerKey)) {
      errors.push(`duplicate binding providerKey '${result.provider.providerKey}'`);
      continue;
    }
    seen.add(result.provider.providerKey);
    providers.push(result.provider);
  }
  return { providers, errors };
}

/** Fail-closed lookup for writes, verification and compilation. */
export async function requireBindingProvider(providerKey: string): Promise<RegisteredBindingProvider> {
  const registry = await collectBindingProviders();
  if (registry.errors.length > 0) throw new BindingRegistryError(registry.errors);
  const provider = registry.providers.find((entry) => entry.providerKey === providerKey);
  if (!provider) throw new BindingRegistryError([`unknown binding provider '${providerKey}'`]);
  return provider;
}
