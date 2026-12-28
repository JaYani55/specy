# Deploy-Target Bindings — Implementation Plan

**Status:** proposed 2026-12-28 — planning only; no implementation started
**Goal:** complete the path from an application repository and `specy.bindings.json` through deterministic compilation, reproducible package installation, asynchronous target execution, and confirmed Cloudflare deployment.

## 1. Related contracts

- [Project Resource Bindings](../platform/project-resource-bindings.md)
- [Core Projects, Content Scope & Resource Lifecycle](../platform/core-projects.md)
- [Project Resource Bindings plan](project-resource-bindings.md)
- [Core Projects resource access](core-projects-resource-access.md)
- [Project Edge-Cloud, Content Assignment & Lifecycle](project-edge-cloud-content-lifecycle.md)
- [Plugin hook registry](../agents/plugin-hooks.md)
- [Edge runtime](../agents/edge-runtime.md)
- PluraDash companion contract: `plugins/pluradash/specs/project-resource-bindings.md` in the separate plugin repository

## 2. Current state and proven gaps

The current code already provides project identity, resource bindings, manifest validation, deterministic artifact generation, compilation receipts, D1/R2 providers, and an external GitHub/Cloudflare build feedback loop. The following gaps prevent an honest end-to-end claim:

| Area | Current implementation | Required correction |
|---|---|---|
| App assignment | An App is mapped to the binding's Core project through `workspace_repos.project_id`. | Define when project-wide scope is sufficient and when an explicit App/binding subset is required. Do not imply a per-App execute loop that does not exist. |
| Target execution | `DeployTargetProvider.execute()` is optional and `githubAppDeployTargetProvider` does not implement it. | Add source resolution, execution capabilities, a real caller, and provider-specific execution adapters. |
| Core deploy route | `POST /api/projects/:projectId/deploy` returns compiled outputs only. | Preserve compile-only behavior and add a separate asynchronous execution API. |
| Package installation | D1/R2 providers emit `package.json` patches. No package manager runs. | Execute reproducible install/build steps in an isolated external CI environment and record evidence. |
| Runtime versions | D1 pins `@specy/edge-runtime` **0.2.0**; R2 pins **0.3.0**. | Create an adapter compatibility matrix and tested lockfiles; never silently bump versions. |
| Deployment state | `markTargetDeployed()` runs after the production merge. This is not proof of Cloudflare deployment. | Separate merge evidence from confirmed deployment evidence and update success state only after provider confirmation. |
| Async confirmation | `repo_deployments` tracks external builds, but there is no generic execution ledger joining target, receipt, attempt, and provider operation. | Add a generation-fenced execution ledger and idempotent webhook reconciliation. |
| Secrets | Target `syncSecrets()` is absent. | Fail execution if a provider returns secrets and the target cannot deliver them through an approved secret channel. |
| Frontend budget | Total JS is **3,999,978/4,000,000 bytes**, leaving **22 bytes**. | Free measured headroom before UI work or explicitly review a budget change; never raise ceilings silently. |

## 3. Goals and non-goals

### Goals

1. A frontend repository can declare a valid `specy.bindings.json` and compile it against authorized, ready project bindings.
2. The exact source commit, App scope, dependency plan, generated artifacts, and lockfile are pinned and verifiable.
3. Package installation and build run outside the Specy Worker in an isolated CI environment.
4. Deployment execution is asynchronous, idempotent, observable, and confirmed by the target provider.
5. `last_confirmed_deployed_at` changes only after proven target success, never merely after a Git merge.
6. Cross-tenant access, secret leakage, stale receipts, duplicate webhooks, and concurrent duplicate deployments fail closed.

### Non-goals for the first release

- Running `wrangler deploy`, arbitrary shell commands, or a package manager inside the Specy Worker.
- Accepting arbitrary build/deploy commands from `specy.bindings.json` or other untrusted frontend content.
- Automatically merging to production without the existing green-build and exact-commit gates.
- Silent rollback of infrastructure or deletion of deployment history after failure.
- Claiming direct Workers API support before its multipart/version/deployment adapter and live tests exist.

## 4. Decisions recommended for confirmation

| ID | Recommendation | Reason |
|---|---|---|
| D1 — Execution model | Use **external CI** first: existing Workers Builds/Git integration. Add direct Workers API execution only as a later provider adapter. | Cloudflare documents Workers Builds for Git-driven build/deploy and direct version/deployment APIs for direct management. The Worker must not become a shell runner. |
| D2 — App scope | Start with the existing **one App per Core project / all ready project bindings** model. Add explicit per-App binding scopes only if subset selection or multiple Apps per project is required. | This delivers the first complete path without an unnecessary join table. A later scope must never silently broaden access. |
| D3 — Execution state | Add a **Core-owned asynchronous execution ledger** with provider operation references. | Target identity, receipts, attempts, and confirmation must survive retries and out-of-order webhooks. |
| D4 — Package pipeline | Use an isolated CI workspace, exact dependency pins, lockfile resolution where required, then `npm ci --ignore-scripts` and the trusted build command. | `package.json` patches alone are not installation. Scripts and registry credentials need explicit boundaries. |
| D5 — Deployment semantics | Preserve the old timestamp as legacy merge evidence and add `last_confirmed_deployed_at` for proven deployment. | Existing timestamps must not be rewritten or reinterpreted as verified Cloudflare deployments. |
| D6 — Secrets | Require target `syncSecrets()` before execution whenever a binding provider returns secrets. | Compilation must not silently drop a required secret or write it to Git, logs, or the ledger. |
| D7 — Direct API | Defer direct Workers API upload until a separate adapter design covers versions, deployments, assets, bindings, and rollback. | Multipart upload and version/deployment management are distinct from triggering an existing Workers Build. |

## 5. Target architecture and ownership

### Specy Core owns

- Project and target identity, RBAC, active/archived checks, and manifest reconciliation.
- Provider/target registry and versioned provider contracts.
- Deterministic compilation and receipt verification.
- The generic deployment execution ledger, idempotency, generation fences, and safe DTOs.
- Compile-only and execution API routes, status reads, and explicit retry.
- Generic UI contracts and German user-facing status labels.

### PluraDash owns

- `workspace_repos`, App mapping, repository source resolution, and any App/binding scope table.
- GitHub tree/commit adapters and the external CI trigger.
- Cloudflare build/version/deployment operation IDs and webhook signature verification.
- Provider-specific secret delivery, build logs, rollback implementation, and vendor error sanitization.
- Plugin migrations and matching downmigrations for any new plugin-owned scope table.

### External CI/Cloudflare owns

- Ephemeral source materialization, dependency resolution, package installation, build, and deployment.
- Worker version/deployment creation and actual traffic routing.
- Build/check-run evidence and preview/deployment URLs.

**Boundary:** Core never receives platform tokens, raw target configs, secret values, vendor logs, or unrestricted source trees in safe DTOs. Plugins never directly mutate Core tables; they use documented Core services/RPCs.

## 6. Contracts to implement

### 6.1 Versioned target-provider contract

Keep metadata-only/compile-only targets compatible, but make execution capabilities explicit:

```ts
interface DeployTargetProvider {
  contractVersion: 2;
  capabilities: {
    execute: boolean;
    resolveSource: boolean;
    syncSecrets: boolean;
  };

  resolveDeploymentScope?(ctx, input: {
    target: ProjectDeployTargetRow;
    appRef: { workspaceRepoId: string };
    rows: ProjectBindingRow[];
  }): Promise<{ bindingIds: string[]; scopeHash: string }>;

  resolveSource?(ctx, target: ProjectDeployTargetRow): Promise<{
    source: DeploySourceTree;
    commitSha: string;
  }>;

  execute?(ctx, input: {
    executionId: string;
    attempt: number;
    target: ProjectDeployTargetRow;
    source: DeploySourceTree;
    sourceCommitSha: string;
    generatedFiles: Record<string, string>;
    packagePlan: PackageExecutionPlan;
    ciEnvVars: Record<string, string>;
    compilationReceipt: CompilationReceipt;
  }): Promise<DeployExecutionResult>;
}

interface DeployExecutionResult {
  operationId: string;
  status: 'pending' | 'running' | 'succeeded' | 'failed';
  commitSha?: string;
  previewUrl?: string;
  evidenceRef?: string;
}
```

Rules:

- `execute: true` requires `resolveSource()` and a working `execute()` implementation.
- Execution with an unsupported target fails with `deploy_execute_unsupported`; it never falls back to compile-only success.
- `resolveDeploymentScope()` defaults to all eligible rows in the project. A custom scope returns only explicit binding IDs and a deterministic scope hash.
- Manifest reconciliation runs **after** scope filtering. Rows outside the App scope do not block; rows inside the scope must exactly match the manifest.
- Scope handler error, timeout, unknown App, or empty/ambiguous scope fails closed. It never falls back to all project bindings.
- Registry validation checks the new methods and contract version. Breaking changes follow the existing hook contract-version guard.

### 6.2 Compilation receipt v3

Retain receipt v2 for compile-only compatibility. Require receipt v3 for execution:

```ts
interface CompilationReceiptV3 {
  version: 3;
  compilerVersion: 3;
  contractVersion: 2;
  targetKey: string;
  tenantId: string;
  projectKey: string;
  projectId: string;
  sourceCommitSha: string;
  scopeHash: string;
  packagePlanHash: string;
  baselineHash: string;
  packageBaselineHash: string;
  bindings: CompilationReceiptBinding[];
  receiptHash: string;
}
```

- `sourceCommitSha` comes from provider source resolution, never from untrusted manifest content.
- `scopeHash` covers the ordered App/binding scope and provider revisions.
- `packagePlanHash` covers package root, manager, trusted commands, and dependency patches, excluding secrets.
- The lockfile hash is added to the **execution record** after lockfile resolution and before installation; it is not fabricated during compilation.

### 6.3 Core execution ledger

Add an idempotent Core migration and service-role-only RPCs for `public.project_deploy_executions`:

| Field | Contract |
|---|---|
| `id`, `tenant_id`, `project_id`, `target_id` | Core-owned identity and restrictive tenant/project/target references |
| `idempotency_key` | Caller-supplied safe key, unique per target; identical retry returns the current operation |
| `attempt` | Starts at 1; only an explicit retry increments it |
| `receipt_hash`, `scope_hash`, `package_plan_hash` | Pins compilation and App/dependency scope |
| `source_commit_sha` | Exact source revision |
| `lockfile_hash` | Null until resolved; required before install/deploy |
| `provider_key`, `provider_operation_id` | Target provider and external build/version/deployment reference |
| `status` | `requested`, `running`, `succeeded`, `failed`, `cancelled` |
| `generation` | Fences stale trigger/webhook/completion messages |
| `reason`, `evidence_ref` | Bounded safe text; never raw vendor errors or secrets |
| `created_by`, `created_at`, `started_at`, `finished_at`, `updated_at` | Audit timestamps |

Constraints:

- RLS enabled without direct browser policies; service-role server access only.
- Unique `(target_id, idempotency_key)` and, where present, `(provider_key, provider_operation_id)`.
- At most one `requested`/`running` execution per target; explicit retry creates a new attempt after the prior attempt is terminal.
- Allowed transitions: `requested → running → succeeded|failed|cancelled`. Terminal rows are immutable except a new attempt.
- Confirmation requires matching tenant, target, provider operation, source commit, receipt hash, and current generation.
- `last_confirmed_deployed_at` updates in the same transaction as `succeeded`, with non-empty evidence.
- Existing `last_deployed_at` remains legacy merge evidence and is exposed as `lastMergeAt`, not as confirmed deployment proof. New `last_confirmed_deployed_at` starts NULL and is backfilled only with real evidence.

### 6.4 API surface

Preserve the existing compile route and add:

| Route | Behavior |
|---|---|
| `POST /api/projects/:projectId/deploy` | Existing compile-only route; response explicitly says `mode: 'compile'` and never claims deployment |
| `POST /api/projects/:projectId/deploy-executions` | Validates `projects.deploy`, active project/target, manifest, source, scope, and idempotency key; returns **202** with safe pending execution DTO |
| `GET /api/projects/:projectId/deploy-executions/:executionId` | Tenant/project-checked safe status, attempt, source commit, provider operation reference, and sanitized preview URL |
| `POST /api/projects/:projectId/deploy-executions/:executionId/retry` | Explicit reason and new attempt after terminal failure/cancellation; never an automatic duplicate |
| Plugin webhook, e.g. existing PluraDash check-run route | Verifies provider signature/replay protection and maps provider operation to the Core confirmation service/RPC; unknown mappings remain unreconciled and visible |

Safe DTOs exclude target configs, raw configs, tokens, secret references, credentialed URLs, vendor logs, raw vendor errors, and cross-tenant data.

### 6.5 Reproducible package execution plan

Add a strict target-owned `packagePlan` schema:

```ts
{
  root: '.',                    // normalized relative path, no .. or absolute path
  manager: 'npm',
  nodeVersion: '22',
  lockfile: 'package-lock.json',
  scriptPolicy: 'ignore-scripts',
  buildCommand: 'npm run build', // trusted baseline allowlist, never manifest-supplied
  deployCommand: 'npx wrangler deploy' // external CI configuration only
}
```

Execution sequence in the external CI workspace:

1. Verify source commit, receipt v3, scope hash, generated paths, and file hashes.
2. Materialize source and generated files in an ephemeral directory without `.env` or developer credentials.
3. If dependencies are unchanged, hash the existing lockfile and run `npm ci --ignore-scripts`.
4. If compiler patches changed dependencies, run `npm install --package-lock-only --ignore-scripts` in isolation, hash the resulting lockfile into the execution record, then run `npm ci --ignore-scripts`.
5. Run only the trusted build command. Any dependency conflict, lockfile drift, unapproved script, or credentialed registry URL aborts before deployment.
6. Trigger the provider's build/deploy adapter and persist its operation ID. Do not wait for the external build in the API request.
7. Confirm success only from authenticated provider evidence. Record lockfile/install evidence and final version/deployment ID.

A resolved lockfile is build evidence, not a silent source-repository mutation. Committing it back requires a separate reviewed PR flow.

### 6.6 Runtime compatibility matrix

Before the first installation gate, document and test each adapter independently:

| Adapter | Current pin | Required action |
|---|---|---|
| D1 | `@specy/edge-runtime` **0.2.0** | Verify D1 exports/auth/project pins against the exact package, then deliberately retain or upgrade with a new receipt/lockfile |
| R2 | `@specy/edge-runtime` **0.3.0** | Verify R2 adapter, catalog callbacks, allowed operations, and package exports against the exact package |
| Shared target | Mixed D1+R2 | Prove one compatible dependency tree or fail with an actionable version-conflict message; never resolve by silently taking latest |

Publish or mirror the selected package versions before staging. A clean external installation must prove that no local workspace link is required.

### 6.7 App/binding scope option

**Initial D2 path:** keep one App per project and compile all ready bindings in that project. The current App assignment is sufficient; no join table is needed.

**Required only for per-App subsets or multiple Apps per project:** add a plugin-owned `pluradash.workspace_repo_bindings` table with a matching downmigration:

- `workspace_repo_id`, `binding_id`, `tenant_id`, `project_id`, `status`, `generation`, timestamps.
- Unique `(workspace_repo_id, binding_id)` and tenant/project consistency triggers.
- Assignment APIs require `projects.resources.manage` plus `projects.write` and optimistic generations.
- Detached bindings are excluded at read/compile time; plugin reconciliation marks stale assignments inactive. Plugin migrations never create triggers on Core tables.
- `DeployTargetProvider.resolveDeploymentScope()` filters the rows before manifest reconciliation. Errors fail closed rather than broadening scope.

Do not claim per-App/per-binding behavior until this path and its detach/reassign/delete tests exist.

## 7. Security and evidence requirements

- **Trusted commands only:** no arbitrary install/build/deploy command from frontend content.
- **Script boundary:** ignore package scripts by default; any exception requires a reviewed explicit allowlist.
- **Secret boundary:** registry tokens and provider secrets exist only in the approved CI/secret channel. Scan lockfiles, generated files, logs, receipts, and DTOs for credentials and credentialed URLs.
- **Source integrity:** exact commit, protected compiler paths, branch protection, no force push, and existing merge-conflict/PR behavior remain mandatory.
- **Async safety:** signature verification, replay protection, idempotency keys, generation fences, and one active execution per target.
- **Authorization:** user-scoped status reads; service-role-only confirmation RPCs; provider webhooks cannot choose another tenant/project/target.
- **Evidence:** merge, install, build, version creation, and traffic deployment are separate evidence types. None may substitute for another.
- **Rollback:** deploy a previous known-good commit/receipt as a new execution. Do not delete execution history or automatically roll back infrastructure after failure.

## 8. Implementation phases and exit gates

### Phase 0 — Decisions, companions, and staging baseline

- Confirm D1–D7 and whether D2 project scope is sufficient or explicit App/binding scopes are required.
- Create the PluraDash companion plan/change record in the separate plugin repository.
- Freeze provider/receipt/API DTO versions and the legacy timestamp semantics.
- Prepare two tenants, two Apps/projects, one D1 and one R2 resource, disposable Cloudflare targets, and rollback fixtures.
- Record current migration/deployment state and the 22-byte frontend headroom constraint.

**Exit:** signed decisions, companion plan, disposable fixtures, rollback runbook, and no unowned Core/plugin changes.

### Phase 1 — Execution ledger and state semantics

Core files: new execution migration, `scripts/lib/migration-order.mjs`, `api/lib/deployTargetHooks.ts`, `api/lib/bindingService.ts`, `api/lib/projectTypes.ts`, execution service/RPC tests.

- Add ledger, constraints, generation-fenced RPCs, safe DTOs, and `last_confirmed_deployed_at`.
- Preserve legacy `last_deployed_at` as `lastMergeAt`; stop using it as deployment proof.
- Add execution state-machine, idempotency, concurrency, and migration-order tests.

**Exit:** migration applies twice on disposable Postgres; RLS, stale completion, duplicate retry, and timestamp tests pass.

### Phase 2 — Provider source and execution adapters

Core: versioned provider contract and execution orchestration. PluraDash: `githubAppDeployTarget.ts`, a new target execution adapter, source resolution, and webhook mapping.

- Implement `resolveSource()`, `execute()`, capabilities, and standardized operation results.
- Trigger the existing external Workers Build path without calling the sync compiler recursively.
- Map Cloudflare build/version IDs to Core executions and reconcile out-of-order/duplicate webhooks.
- Implement `syncSecrets()` or fail before execution whenever secrets are present.

**Exit:** exact-source execution starts once; duplicate/stale webhooks cannot confirm twice; unsupported targets and secret-channel gaps fail closed.

### Phase 3 — Reproducible package pipeline and runtime matrix

- Implement the strict `packagePlan`, isolated lockfile resolution, `npm ci --ignore-scripts`, trusted build, and install evidence.
- Resolve the D1 0.2.0/R2 0.3.0 compatibility matrix deliberately and update pins/receipts only through reviewed changes.
- Publish/mirror selected `@specy/edge-runtime` versions and perform a clean external installation.

**Exit:** clean install/build succeeds offline from the lockfile; dependency conflicts and script/credential canaries abort before deployment.

### Phase 4 — App/binding scope

- For accepted D2 project scope, verify the existing App mapping and document project-wide behavior.
- If subsets/multiple Apps are required, implement the plugin scope table, downmigration, assignment APIs, and `resolveDeploymentScope()` before enabling the UI.

**Exit:** project-scope tests pass, or subset/multi-App assign/reassign/detach/delete tests prove no scope broadening and no cross-tenant access.

### Phase 5 — APIs, status UI, and topology

Core: execution routes and safe status DTOs. PluraDash: execution actions, status history, and graph projection.

- Separate **Kompilieren** from **Deployment starten**.
- Show requested/running/succeeded/failed/cancelled, attempt, source commit, operation reference, safe preview URL, `lastMergeAt`, and `last_confirmed_deployed_at` distinctly.
- Add explicit retry with reason; no automatic retry loop.
- Before UI work, free measured bundle headroom or obtain an explicit reviewed budget decision.

**Exit:** API authorization/redaction tests, accessible status UI, lazy-route checks, bundle budgets, and German copy pass.

### Phase 6 — Integrated staging verification

Execute real disposable staging flows for two tenants and two Apps/projects:

1. Assign App and ready D1/R2 bindings.
2. Author `specy.bindings.json`, compile, and inspect receipt v3.
3. Start execution and verify one pending operation.
4. Install from the lockfile, build, and trigger the external target.
5. Deliver duplicate and out-of-order webhooks; confirm exactly one logical success.
6. Verify the deployed customer Worker and allowed/denied D1/R2 operations.
7. Retry a failed attempt explicitly and roll back to a previous known-good receipt as a new execution.

**Exit:** all positive and negative flows pass with real provider evidence; no secret canaries appear in Git, logs, ledger, or DTOs.

### Phase 7 — Rollout and operations

- Deploy Core/plugin migrations in dependency order and record state only after confirmation.
- Publish/mirror runtime packages and deploy the API/frontend changes.
- Enable execution per target explicitly; compile-only targets remain unchanged.
- Monitor pending executions, stale operations, webhook reconciliation failures, and secret-scan findings.
- Rehearse rollback and manual reconciliation before enabling additional targets.

**Exit:** deployed version, migrations, package versions, target configuration, and first confirmed production deployment all match the approved evidence.

## 9. Required test matrix

| Scenario | Required assertion |
|---|---|
| Valid manifest | Exact authorized scope compiles deterministically with receipt v3 |
| Missing/orphaned handle, kind/provider mismatch, non-ready row | Compilation fails with actionable drift; no execution starts |
| Unsupported target | `deploy_execute_unsupported`; compile-only is not reported as deployment |
| Source/receipt drift | Exact commit or receipt mismatch blocks before install/deploy |
| App subset | Only explicitly assigned bindings compile; handler failure never broadens scope |
| Detached/reassigned binding | Old scope cannot deploy; new scope requires fresh verification/receipt |
| Dependency conflict | Install aborts before target mutation with safe guidance |
| Package scripts/credentialed registry | Scripts are blocked and credential canaries never reach Git/logs/DTOs |
| D1/R2 runtime mismatch | Mixed versions fail explicitly or use a proven compatible lockfile |
| Duplicate execution key | Same operation returned; no second external build |
| Two concurrent executions per target | Only one active operation; explicit retry required |
| Duplicate/out-of-order webhook | Stale generation is a no-op; success is recorded once |
| Merge without provider success | `lastMergeAt` may change; `last_confirmed_deployed_at` remains NULL |
| Confirmed provider success | Ledger and `last_confirmed_deployed_at` update atomically with evidence |
| Cross-tenant App/binding/target/webhook | Denied without disclosing the other tenant's DTO data |
| Secret-providing binding without target channel | Execution aborts before source or secret mutation |
| Explicit retry | New attempt only after terminal state; old completion cannot overwrite it |
| Rollback | Previous known-good receipt deploys as a new auditable execution; history remains |
| Clean external install | Selected runtime packages install without workspace links and deployed Worker passes allowed/denied operations |

## 10. Rollout, rollback, and observability

- Migrations are additive and idempotent. Plugin scope tables require matching downmigrations and active-assignment guards.
- Do not rewrite legacy deployment timestamps. Backfill `last_confirmed_deployed_at` only from verifiable provider evidence.
- Rollback means a new execution of a previous known-good source/receipt, not deleting ledger rows or rewriting history.
- Pending operations have an operator reconciliation view with safe reason/evidence references and explicit retry/cancel actions.
- Alert on long-running executions, repeated stale webhooks, unmapped provider operations, install failures, and secret-scan findings.
- Production enablement is per target after the integrated staging gate; compile-only behavior remains the default for every other target.

## 11. Definition of done

Only after all phases and live gates pass may the answer to the original question become **yes**:

- An Application frontend can author `specy.bindings.json` and compile the authorized App/binding scope.
- The exact dependency tree installs reproducibly in clean CI.
- Specy starts and tracks an asynchronous deploy execution with pinned source/receipt/lockfile evidence.
- The selected Cloudflare target confirms the deployed version, and Core records that confirmation atomically.
- Negative, concurrency, secret, rollback, and clean-install tests pass in staging and the first production canary.

Until then, the accurate status remains: **compilation exists; complete installation and confirmed target execution are not yet implemented.**

## 12. Cloudflare references

- [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/) — Git-connected automated build/deploy.
- [Workers Builds configuration](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/) — trusted build/deploy commands.
- [Deploy Hooks](https://developers.cloudflare.com/workers/ci-cd/builds/deploy-hooks/) — HTTP-triggered builds for one branch.
- [External CI/CD](https://developers.cloudflare.com/workers/ci-cd/external-cicd/) — external pipeline integration.
- [Infrastructure as Code](https://developers.cloudflare.com/workers/platform/infrastructure-as-code/) — direct version/deployment API and multipart upload distinction.
- [Deployment management](https://developers.cloudflare.com/workers/versions-and-deployments/deployment-management/) — independent version upload and traffic deployment control.
