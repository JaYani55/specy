import type { BindingServiceContext, ManifestDrift } from './bindingService';
import type {
  CompiledBindingArtifacts,
  ProjectBindingRow,
  RegisteredBindingProvider,
  ResolvedBinding,
} from './bindingHooks';
import type {
  CompilationReceipt,
  CompilationReceiptBinding,
  ProjectDeployTargetRow,
  RegisteredDeployTargetProvider,
} from './deployTargetHooks';
import {
  assertNoSensitiveData,
  assertSafeText,
  assertStableRevision,
  BindingValidationError,
  canonicalJson,
  mergeWranglerPatch,
  normalizeArtifactPath,
  safeErrorMessage,
  scrubBaseline,
  sha256Hex,
  withBindingTimeout,
} from './bindingValidation.ts';

export interface CompiledProject {
  receipt: CompilationReceipt;
  generatedFiles: Record<string, string>;
  wranglerConfig: Record<string, unknown>;
  packageJson: Record<string, unknown>;
  ciEnvVars: Record<string, string>;
  compilerOwnedPaths: string[];
}

export interface CompilerDependencies {
  listRows: (ctx: BindingServiceContext, tenantId: string, projectKey: string) => Promise<ProjectBindingRow[]>;
  reconcile: (ctx: BindingServiceContext, tenantId: string, projectKey: string, manifest: unknown) => Promise<ManifestDrift>;
  bindingProvider: (providerKey: string) => Promise<RegisteredBindingProvider>;
  deployTargetProvider: (targetKey: string) => Promise<RegisteredDeployTargetProvider>;
}

export interface CompileOptions {
  /** Production receipt verification must not push secrets a second time. */
  syncSecrets?: boolean;
  /** Test/embedding seam; production defaults to the real registries and DB. */
  deps?: Partial<CompilerDependencies>;
}

async function resolveDependencies(overrides: Partial<CompilerDependencies> | undefined): Promise<CompilerDependencies> {
  if (overrides?.listRows && overrides.reconcile && overrides.bindingProvider && overrides.deployTargetProvider) {
    return overrides as CompilerDependencies;
  }
  const [service, bindings, targets] = await Promise.all([
    import('./bindingService.ts'),
    import('./bindingHooks.ts'),
    import('./deployTargetHooks.ts'),
  ]);
  return {
    listRows: overrides?.listRows ?? service.listProjectBindingsForDeploy,
    reconcile: overrides?.reconcile ?? service.reconcileManifestIntents,
    bindingProvider: overrides?.bindingProvider ?? bindings.requireBindingProvider,
    deployTargetProvider: overrides?.deployTargetProvider ?? targets.requireDeployTargetProvider,
  };
}

const RECEIPT_PATH = '.specy/generated/compilation-receipt.json';
const RUNTIME_PATH = '.specy/generated/runtime.ts';
const VOLATILE_KEY_RE = /(generatedat|resolvedat|lastsynced|lastreconciled|updatedat|lastchecked|lastverified|syncgeneration|readygeneration|providerevidencegeneration|timestamp)/i;
const ISO_TIMESTAMP_RE = /\d{4}-\d{2}-\d{2}T\d{2}:/;
const ENV_KEY_RE = /^[A-Z][A-Z0-9_]{0,127}$/;

function assertDeterministicValue(value: unknown, path = '$', depth = 0): void {
  if (depth > 12) throw new BindingValidationError(`Artefakt zu tief verschachtelt bei ${path}.`);
  if (typeof value === 'string') {
    if (ISO_TIMESTAMP_RE.test(value)) {
      throw new BindingValidationError(`Volatile Zeitangabe bei ${path} ist nicht deterministisch.`);
    }
    return;
  }
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertDeterministicValue(entry, `${path}[${index}]`, depth + 1));
    return;
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (VOLATILE_KEY_RE.test(key.replace(/[^a-zA-Z0-9]/g, ''))) {
      throw new BindingValidationError(`Volatile Artefakt-Spalte '${key}' bei ${path} ist nicht erlaubt.`);
    }
    assertDeterministicValue(entry, `${path}.${key}`, depth + 1);
  }
}

function validateArtifacts(artifacts: CompiledBindingArtifacts, handle: string): void {
  assertNoSensitiveData(artifacts, `artifacts.${handle}`);
  assertDeterministicValue(artifacts, `artifacts.${handle}`);
  let totalBytes = 0;
  for (const [path, content] of Object.entries(artifacts.generatedFiles ?? {})) {
    normalizeArtifactPath(path);
    if (path === RECEIPT_PATH || path === RUNTIME_PATH) {
      throw new BindingValidationError(`${path} ist Core-eigen und darf nicht vom Provider überschrieben werden.`);
    }
    if (typeof content !== 'string') throw new BindingValidationError(`Artefakt ${path} muss UTF-8-Text sein.`);
    totalBytes += new TextEncoder().encode(content).byteLength;
    if (totalBytes > 10 * 1024 * 1024) throw new BindingValidationError('Generierte Artefakte überschreiten 10 MiB.');
  }
  for (const [key, value] of Object.entries(artifacts.ciEnvVars ?? {})) {
    if (!ENV_KEY_RE.test(key)) throw new BindingValidationError(`Ungültiger CI-Umgebungsvariablenname '${key}'.`);
    assertSafeText(value, `ciEnvVars.${key}`, 4_096, true);
  }
}

function validateResolved(row: ProjectBindingRow, resolved: ResolvedBinding): void {
  if (resolved.handle !== row.handle || resolved.kind !== row.kind
    || resolved.providerKey !== row.provider_key
    || resolved.providerResourceId !== row.provider_resource_id) {
    throw new BindingValidationError(`Anbieter '${row.provider_key}' lieferte eine abweichende Binding-Identität.`, 409, 'resolved_identity_mismatch');
  }
  assertStableRevision(resolved.revision);
  assertNoSensitiveData(resolved.config, `resolved.${row.handle}.config`);
  assertDeterministicValue(resolved.config, `resolved.${row.handle}.config`);
}

async function resolveSecrets(
  ctx: BindingServiceContext,
  provider: RegisteredBindingProvider,
  row: ProjectBindingRow,
  target: ProjectDeployTargetRow,
  callSignal: AbortSignal,
): Promise<Record<string, string>> {
  if (!provider.resolveSecretsForDeploy) return {};
  const secrets = await withBindingTimeout(callSignal, 5_000, (signal) =>
    provider.resolveSecretsForDeploy!({
      env: ctx.env,
      signal,
      actor: ctx.actor,
      tenantId: row.tenant_id,
      projectKey: row.project_key,
      projectId: row.project_id ?? undefined,
      target,
    }, row));
  if (!secrets || typeof secrets !== 'object' || Array.isArray(secrets)) {
    throw new BindingValidationError(`Geheimer Kanal von '${row.provider_key}' ist ungültig.`, 502, 'invalid_secret_channel');
  }
  for (const [key, value] of Object.entries(secrets)) {
    if (!ENV_KEY_RE.test(key) || typeof value !== 'string' || value.length === 0 || value.length > 4_096) {
      throw new BindingValidationError(`Ungültiger geheimer Schlüssel/Wert von '${row.provider_key}'.`, 502, 'invalid_secret_channel');
    }
  }
  return secrets;
}

export async function compileProjectBindings(
  ctx: BindingServiceContext,
  tenantId: string,
  projectKey: string,
  target: ProjectDeployTargetRow,
  manifest: unknown,
  options: CompileOptions = {},
): Promise<CompiledProject> {
  const deps = await resolveDependencies(options.deps);
  if (target.tenant_id !== tenantId
    || !target.project_id
    || (target.project_id !== projectKey && target.project_key !== projectKey)) {
    throw new BindingValidationError('Deploy-Ziel und Core-Projektidentität stimmen nicht überein.', 403, 'target_tenant_mismatch');
  }
  const projectId = target.project_id;
  if (target.status !== 'ready') {
    throw new BindingValidationError('Deploy-Ziel ist nicht bereit.', 409, 'deploy_target_not_ready');
  }
  const targetProvider = await deps.deployTargetProvider(target.deploy_target_key);
  const drift = await deps.reconcile(ctx, tenantId, projectId, manifest);
  if (!drift.ready) {
    throw new BindingValidationError(`Binding-Manifest ist nicht konsistent: ${canonicalJson(drift)}`, 409, 'manifest_drift');
  }

  const managedArrays = Array.isArray(target.target_config.managedArrays)
    ? target.target_config.managedArrays.filter((entry): entry is string => typeof entry === 'string')
    : ['d1_databases'];
  const baseline = scrubBaseline(target.target_config.baseline ?? {}, managedArrays);
  const baselineHash = await sha256Hex(canonicalJson(baseline));
  if (typeof target.target_config.baselineHash === 'string'
    && target.target_config.baselineHash !== baselineHash) {
    throw new BindingValidationError('Trusted Baseline hat sich seit der Freigabe verändert.', 409, 'baseline_drift');
  }
  const packageBaseline = scrubBaseline(target.target_config.packageBaseline ?? {
    name: projectId,
    private: true,
    type: 'module',
    dependencies: {},
  }, []);
  const packageBaselineHash = await sha256Hex(canonicalJson(packageBaseline));
  if (typeof target.target_config.packageBaselineHash === 'string'
    && target.target_config.packageBaselineHash !== packageBaselineHash) {
    throw new BindingValidationError('Package-Baseline hat sich seit der Freigabe verändert.', 409, 'package_baseline_drift');
  }
  const compilerOwnedPaths = Array.isArray(target.target_config.compilerOwnedPaths)
    ? target.target_config.compilerOwnedPaths.filter((entry): entry is string => typeof entry === 'string').map(normalizeArtifactPath)
    : [];
  if (!compilerOwnedPaths.includes(RECEIPT_PATH)) {
    throw new BindingValidationError(`compilerOwnedPaths muss ${RECEIPT_PATH} enthalten.`, 409, 'compiler_paths_invalid');
  }

  const rows = (await deps.listRows(ctx, tenantId, projectId))
    .filter((row) => row.status === 'ready')
    .sort((left, right) => left.handle.localeCompare(right.handle));
  const generatedFiles: Record<string, string> = {};
  const ciEnvVars: Record<string, string> = {};
  const receiptBindings: CompilationReceiptBinding[] = [];
  const secrets: Record<string, string> = {};
  let wranglerConfig = baseline;
  let packageJson = packageBaseline;
  let hasPackageArtifact = target.target_config.packageBaseline !== undefined;
  const callSignal = ctx.signal ?? new AbortController().signal;

  for (const row of rows) {
    if (targetProvider.supportedBindingProviders
      && !targetProvider.supportedBindingProviders.includes(row.provider_key)) {
      throw new BindingValidationError(`Deploy-Ziel '${target.deploy_target_key}' unterstützt Provider '${row.provider_key}' nicht.`, 409, 'target_provider_mismatch');
    }
    const provider = await deps.bindingProvider(row.provider_key);
    if (!provider.compileArtifacts) {
      throw new BindingValidationError(`Provider '${row.provider_key}' kann keine Artefakte kompilieren.`, 409, 'compiler_not_supported');
    }
    const resolved = await withBindingTimeout(callSignal, 5_000, (signal) =>
      provider.resolveForDeploy({
        env: ctx.env,
        signal,
        actor: ctx.actor,
        tenantId,
        projectKey: row.project_key,
        projectId,
        target,
      }, row));
    validateResolved(row, resolved);
    if (resolved.projectId !== projectId) {
      throw new BindingValidationError(`Anbieter '${row.provider_key}' lieferte eine abweichende Core-Projektidentität.`, 409, 'resolved_identity_mismatch');
    }
    const artifacts = await withBindingTimeout(callSignal, 5_000, (signal) =>
      provider.compileArtifacts!(resolved, {
        target,
        baseline,
        baselineHash,
        packageBaseline,
        packageBaselineHash,
        compilerOwnedPaths,
      }));
    validateArtifacts(artifacts, row.handle);

    for (const [path, content] of Object.entries(artifacts.generatedFiles ?? {})) {
      if (generatedFiles[path] !== undefined) {
        throw new BindingValidationError(`Doppelter generierter Pfad '${path}'.`, 409, 'artifact_path_conflict');
      }
      generatedFiles[path] = content;
    }
    for (const [key, value] of Object.entries(artifacts.ciEnvVars ?? {})) {
      if (ciEnvVars[key] !== undefined && ciEnvVars[key] !== value) {
        throw new BindingValidationError(`Konflikt bei CI-Variable '${key}'.`, 409, 'ci_env_conflict');
      }
      ciEnvVars[key] = value;
    }
    if (artifacts.wranglerPatch) {
      wranglerConfig = mergeWranglerPatch(wranglerConfig, artifacts.wranglerPatch);
    }
    if (artifacts.packageJsonPatch) {
      packageJson = mergeWranglerPatch(packageJson, artifacts.packageJsonPatch);
      hasPackageArtifact = true;
    }

    const [revisionHash, artifactHash] = await Promise.all([
      sha256Hex(resolved.revision),
      sha256Hex(canonicalJson(artifacts)),
    ]);
    receiptBindings.push({
      handle: row.handle,
      kind: row.kind,
      providerKey: row.provider_key,
      revisionHash,
      artifactHash,
    });

    if (options.syncSecrets !== false && provider.resolveSecretsForDeploy) {
      const resolvedSecrets = await resolveSecrets(ctx, provider, row, target, callSignal);
      for (const [key, value] of Object.entries(resolvedSecrets)) {
        if (secrets[key] !== undefined) {
          throw new BindingValidationError(`Doppelter geheimer Schlüssel '${key}'.`, 409, 'secret_key_conflict');
        }
        secrets[key] = value;
      }
    }
  }

  if (options.syncSecrets !== false && Object.keys(secrets).length > 0) {
    if (!targetProvider.syncSecrets) {
      throw new BindingValidationError(`Deploy-Ziel '${target.deploy_target_key}' kann keine geheimen Werte entgegennehmen.`, 409, 'secret_target_unsupported');
    }
    await withBindingTimeout(callSignal, 5_000, (signal) =>
      targetProvider.syncSecrets!({
        env: ctx.env,
        signal,
        actor: ctx.actor,
        tenantId,
        projectKey: projectId,
        projectId,
      }, target, secrets));
  }

  generatedFiles[RUNTIME_PATH] = rows.length === 0
    ? 'export {};\n'
    : `${rows.map((row) => `export { createBinding as ${row.handle} } from './bindings/${row.handle}';`).join('\n')}\n`;

  const receiptBase = {
    version: 2 as const,
    compilerVersion: 2 as const,
    targetKey: target.deploy_target_key,
    tenantId,
    projectKey: projectId,
    projectId,
    baselineHash,
    packageBaselineHash,
    bindings: receiptBindings,
  };
  const receiptHash = await sha256Hex(canonicalJson(receiptBase));
  const receipt: CompilationReceipt = { ...receiptBase, receiptHash };
  generatedFiles[RECEIPT_PATH] = `${JSON.stringify(receipt, null, 2)}\n`;
  if (hasPackageArtifact) {
    generatedFiles['package.json'] = `${JSON.stringify(JSON.parse(canonicalJson(packageJson)), null, 2)}\n`;
  }

  return {
    receipt,
    generatedFiles,
    wranglerConfig,
    packageJson,
    ciEnvVars,
    compilerOwnedPaths: [...new Set([...compilerOwnedPaths, RECEIPT_PATH, RUNTIME_PATH, ...(hasPackageArtifact ? ['package.json'] : [])])],
  };
}

export async function compileProjectBindingsForTargetKey(
  ctx: BindingServiceContext,
  tenantId: string,
  projectKey: string,
  deployTargetKey: string,
  manifest: unknown,
  options: CompileOptions = {},
): Promise<CompiledProject> {
  const { getDeployTargetForCompile } = await import('./bindingService.ts');
  const target = await getDeployTargetForCompile(ctx, tenantId, projectKey, deployTargetKey);
  return compileProjectBindings(ctx, tenantId, projectKey, target, manifest, options);
}

export async function verifyCompilationReceipt(
  ctx: BindingServiceContext,
  tenantId: string,
  projectKey: string,
  target: ProjectDeployTargetRow,
  manifest: unknown,
  expectedReceipt: CompilationReceipt,
  options: CompileOptions = {},
): Promise<CompilationReceipt> {
  const actual = await compileProjectBindings(ctx, tenantId, projectKey, target, manifest, { ...options, syncSecrets: false });
  if (actual.receipt.receiptHash !== expectedReceipt.receiptHash
    || canonicalJson(actual.receipt) !== canonicalJson(expectedReceipt)) {
    throw new BindingValidationError(
      'Binding-Artefakte oder Trusted Baseline haben sich seit dem grünen Build verändert. Bitte dev neu bauen.',
      409,
      'stale-bindings',
    );
  }
  return actual.receipt;
}

export function compilationErrorMessage(error: unknown): string {
  return safeErrorMessage(error, 'Binding-Kompilierung fehlgeschlagen.');
}
