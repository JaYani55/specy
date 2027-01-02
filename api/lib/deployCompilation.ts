import type { Env } from './supabase.ts';
import type { VerifiedAuthSession } from './auth.ts';
import type { ProjectRow, ProjectCapabilities } from './projectTypes.ts';
import { compileProjectBindingsForTargetKey } from './bindingCompiler.ts';
import { syncDeployTargetAliases, requireDeployTargetProvider } from './deployTargetHooks.ts';
import { SupabaseDeployExecutionStore } from './deployExecutionStore.ts';
import {
  DeployExecutionError,
  type CandidateExecution,
  type VerifiedActorRequest,
} from './deployExecutionEngine.ts';
import { canonicalJson, sha256Hex, BindingValidationError } from './bindingValidation.ts';
import type { ProviderCallContext } from './bindingHooks.ts';
import { buildProjectRuntimeConfig, PROJECT_RUNTIME_CONFIG_PATH } from './projectRuntimeConfig.ts';
import { compileFlows, FLOWS_REGISTRY_PATH, FLOWS_WORKFLOW_MODULE_PATH, FLOWS_TOPOLOGY_PATH, type FlowCompilerInput } from './flowCompiler.ts';
import type { FlowDefinition } from '../../packages/flows/index.ts';

export interface ManagedCompileInput {
  requestedKey: string;
  manifest?: unknown;
  idempotencyKey?: string;
  requestOrigin?: string;
  schemaKeys?: string[];
  /** Flow definitions from the producer repository (specy/flows/*.ts). */
  flows?: FlowDefinition[];
}

function systemContext(env: Env, providerKey: string): ProviderCallContext {
  return {
    env,
    signal: new AbortController().signal,
    actor: { kind: 'system', providerKey, reason: 'managed deployment compilation' },
  };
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

function hashValue(value: string | undefined, fallback: unknown): Promise<string> {
  return value && /^[0-9a-f]{64}$/i.test(value) ? Promise.resolve(value.toLowerCase()) : sha256Hex(canonicalJson(fallback));
}

/** Returns null for legacy target keys so the existing compile path remains untouched. */
export async function compileManagedDeployment(
  env: Env,
  auth: VerifiedAuthSession,
  project: ProjectRow,
  capabilities: ProjectCapabilities | undefined,
  input: ManagedCompileInput,
) {
  const registry = await syncDeployTargetAliases(env);
  let alias;
  try {
    alias = registry.resolve(input.requestedKey);
  } catch {
    return null;
  }
  if (input.manifest !== undefined) {
    throw new BindingValidationError('specy.bindings.json wird von Core generiert und ist read-only.', 422, 'manifest_read_only');
  }
  const store = new SupabaseDeployExecutionStore(env);
  const target = await store.getTargetByAlias(project.id, alias.publicAlias);
  if (!target) throw new DeployExecutionError(409, 'configuration_required', 'Deploy target is not configured.');
  const provider = await requireDeployTargetProvider(alias.providerKey);
  if (!provider.authorizeSubmission) throw new DeployExecutionError(409, 'engine_incompatible', 'Target does not implement submission authorization.');
  const candidate: CandidateExecution = {
    executionId: crypto.randomUUID(),
    generation: 1,
    publicTargetKey: alias.publicAlias,
    bundleRef: 'compile',
    bundleHash: target.targetBaselineHash,
    sourceHash: target.targetBaselineHash,
    receiptHash: target.targetBaselineHash,
    targetBaselineHash: target.targetBaselineHash,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
    tenantId: project.tenant_id,
    projectId: project.id,
    customerSubject: auth.userId ?? '',
    kind: 'deploy',
  };
  const decision = await provider.authorizeSubmission(systemContext(env, alias.providerKey), {
    request: actor(auth, project, capabilities),
    candidate,
  });
  if (decision.decision === 'deny') throw new DeployExecutionError(403, 'submission_denied', decision.safeReason);

  const runtimeConfig = await buildProjectRuntimeConfig(env, auth, project.id, {
    requestOrigin: input.requestOrigin,
    schemaKeys: input.schemaKeys,
  });

  // ── Flow compilation (P1) ──────────────────────────────────────────────
  // Flows are optional: when the producer repo declares flows, the compiler
  // validates and compiles them into a Cloudflare Workflow module. The
  // generated artifacts are merged into the existing compile output and
  // their digests are included in Receipt v3.
  let flowArtifacts: Awaited<ReturnType<typeof compileFlows>> | null = null;
  if (input.flows && input.flows.length > 0) {
    const flowInput: FlowCompilerInput = {
      flows: input.flows,
      projectId: project.id,
      tenantId: project.tenant_id,
      // Pass runtime config so the generated workflow module can create
      // edge-runtime D1/R2 bindings with the correct tenant/project pins.
      runtimeConfig: {
        expectedIssuer: runtimeConfig.authIssuer,
        jwksUrl: runtimeConfig.jwksUrl,
        specyApiOrigin: runtimeConfig.apiUrl,
      },
    };
    flowArtifacts = await compileFlows(flowInput);
  }

  const compiled = await compileProjectBindingsForTargetKey(
    { env: { ...env, PUBLIC_WORKER_URL: runtimeConfig.apiUrl }, actor: { kind: 'user', auth } },
    project.tenant_id,
    project.id,
    alias.providerKey,
    undefined,
  );
  compiled.generatedFiles[PROJECT_RUNTIME_CONFIG_PATH] = `${JSON.stringify(runtimeConfig, null, 2)}\n`;
  compiled.compilerOwnedPaths = [...new Set([...compiled.compilerOwnedPaths, PROJECT_RUNTIME_CONFIG_PATH])];

  // Merge flow artifacts into the compile output
  let flowDigests: Record<string, string> = {};
  let flowsCombinedDigest: string | null = null;
  if (flowArtifacts) {
    compiled.generatedFiles[FLOWS_REGISTRY_PATH] = flowArtifacts.registryJson;
    compiled.generatedFiles[FLOWS_WORKFLOW_MODULE_PATH] = flowArtifacts.workflowModule;
    compiled.generatedFiles[FLOWS_TOPOLOGY_PATH] = flowArtifacts.topologyJson;
    compiled.compilerOwnedPaths = [...new Set([
      ...compiled.compilerOwnedPaths,
      ...flowArtifacts.compilerOwnedPaths,
    ])];
    // Merge the @specy/flows dependency into package.json
    compiled.packageJson = {
      ...compiled.packageJson,
      dependencies: {
        ...((compiled.packageJson.dependencies as Record<string, string>) ?? {}),
        ...flowArtifacts.packageJsonPatch.dependencies,
      },
    };
    flowDigests = flowArtifacts.digests;
    flowsCombinedDigest = flowArtifacts.combinedDigest;
  }
  const manifest = {
    version: 1,
    projectId: project.id,
    targetKey: alias.publicAlias,
    bindings: compiled.receipt.bindings.map((binding) => ({
      handle: binding.handle,
      kind: binding.kind,
      providerKey: binding.providerKey,
    })),
    ...(flowArtifacts ? {
      flows: Object.keys(flowDigests).map((flowId) => ({
        flowId,
        definitionDigest: flowDigests[flowId],
      })),
      flowsCombinedDigest,
    } : {}),
  };
  const manifestCanonical = canonicalJson(manifest);
  const buildArtifactHashes: Record<string, string> = {};
  for (const [path, content] of Object.entries(compiled.generatedFiles)) {
    buildArtifactHashes[path] = await sha256Hex(content);
  }
  const bindings = await Promise.all(compiled.receipt.bindings.map(async (binding) => {
    const artifactPath = `.specy/generated/bindings/${binding.handle}.ts`;
    const artifactHash = await sha256Hex(canonicalJson(compiled.generatedFiles[artifactPath] ?? binding));
    return {
      handle: binding.handle,
      kind: binding.kind,
      providerKey: binding.providerKey,
      revisionHash: binding.revisionHash,
      artifactHash,
    };
  }));
  const receiptJson: Record<string, unknown> = {
    version: 3,
    compilerVersion: 3,
    contractVersion: 2,
    targetKey: alias.publicAlias,
    targetId: target.id,
    tenantId: project.tenant_id,
    projectId: project.id,
    projectKey: project.legacy_key ?? project.id,
    runtimeConfig,
    manifestHash: await sha256Hex(manifestCanonical),
    scopeHash: await hashValue(compiled.receipt.baselineHash, compiled.receipt.bindings),
    targetBaselineHash: target.targetBaselineHash,
    packagePlanHash: await hashValue(compiled.receipt.packageBaselineHash, compiled.receipt),
    bindings,
    buildArtifactHashes,
    ...(flowArtifacts ? {
      flows: {
        combinedDigest: flowsCombinedDigest,
        definitions: Object.entries(flowDigests).map(([flowId, digest]) => ({ flowId, definitionDigest: digest })),
      },
    } : {}),
  };
  const receiptHash = await sha256Hex(canonicalJson(receiptJson));
  receiptJson.receiptHash = receiptHash;
  const receipt = await store.insertReceipt({
    id: crypto.randomUUID(),
    tenantId: project.tenant_id,
    projectId: project.id,
    targetId: target.id,
    targetKey: alias.publicAlias,
    receiptHash,
    manifestHash: await sha256Hex(manifestCanonical),
    scopeHash: await hashValue(compiled.receipt.baselineHash, compiled.receipt.bindings),
    targetBaselineHash: target.targetBaselineHash,
    packagePlanHash: await hashValue(compiled.receipt.packageBaselineHash, compiled.receipt),
    receiptJson,
    createdBy: auth.userId ?? '',
  });
  return {
    mode: 'compile' as const,
    cliProtocolVersion: alias.cliProtocolVersion,
    receiptId: receipt.id,
    receiptHash: receipt.receiptHash,
    receipt: receiptJson,
    manifest,
    manifestCanonical,
    generatedFiles: Object.keys(compiled.generatedFiles).sort(),
    generatedFileContents: compiled.generatedFiles,
    packageJson: compiled.packageJson,
    ciEnvVars: compiled.ciEnvVars,
    runtimeConfig,
    wranglerConfig: compiled.wranglerConfig,
    compilerOwnedPaths: compiled.compilerOwnedPaths,
    ...(flowArtifacts ? {
      flows: {
        combinedDigest: flowsCombinedDigest,
        definitions: Object.entries(flowDigests).map(([flowId, digest]) => ({ flowId, definitionDigest: digest })),
      },
    } : {}),
    target: {
      id: target.id,
      publicTargetKey: target.publicTargetKey,
      targetBaselineHash: target.targetBaselineHash,
      status: target.status,
    },
  };
}
