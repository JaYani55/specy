# Composable Deploy-Execution Engine

**Status:** implemented in development as a vertical slice on 2026-12-29. Core, PluraDash, BIPS, HTTP routes, queue dispatch, and the CLI satellite are wired and covered by mocked/contract tests. Live Postgres/Supabase role validation, Cloudflare staging, production rollout, and external package publication remain gated.

Implementation plan: [`../plans/deploy-target-bindings-implementation.md`](../plans/deploy-target-bindings-implementation.md) · Change record: [`../changes/2026-12-29-deploy-target-implementation.md`](../changes/2026-12-29-deploy-target-implementation.md)

## 1. Boundary and composability

Core owns only generic mechanisms:

- public-alias registration and discovery;
- baseline pinning and drift detection;
- claim/capability evaluation;
- compilation receipts, bundles, execution ledger, checkpoints, and outbox;
- the `DeploymentExecutionEngine` RPC and checkpoint schemas;
- engine-agnostic dispatch and alias→binding resolution;
- generation fences and atomic confirmation.

Providers own their public alias registration, policy configuration, execution-engine binding intent, engine implementation, provider step adapters, retry/reconciliation behavior, and trust topology. Core source and migrations contain no commercial target aliases, target-specific policy keys, vendor review checklists, or provider engine classes.

`pluracon-workers` is an example **PluraDash registration**, not a Core constant. Other providers can register different aliases and DO, Workflow, or HTTP engines through the same RPC. Compile-only aliases register without an engine and reject execution with `deploy_execute_unsupported`.

PluraDash Apps carry `isolate`/`container` topology metadata. The current `pluracon-workers` registration deploys **isolates only**; classifying an App as a container does not imply container deployment support or a compatible engine.

## 2. Registration transport

No new hook target is introduced. A provider declares:

- `plugin.json` → `deployTargetAliases`: public alias, namespaced provider key, contract versions, baseline, policy keys, capabilities, and engine metadata.
- `plugin.json` → `workflow_exports`: Workflow class name → provider-relative module.
- `plugin.json` → `wrangler_intents.workflows`: binding, class name, purpose, scope, engine contract version, capabilities, and optional limits.
- Existing `bindings.deployTargets` hook: target configuration and lifecycle policy implementation.

Core setup/registry validation checks owner, alias/provider collisions, baseline versions, capability/RPC compatibility, and generated metadata. `syncDeployTargetAliases()` reconciles those declarations into `public.deploy_target_aliases` through the restricted `register_deploy_target_alias` RPC. Generated files are never edited manually.

The manifest contract and extended `bindings.deployTargets` context are documented in `specs/plugins/development.md` and `specs/agents/plugin-hooks.md`.

## 3. Lifecycle authorization

The three callers have distinct typed inputs:

| Method | Caller and input | Purpose |
|---|---|---|
| `authorizeSubmission()` | Live customer + candidate execution | Validate customer identity, capabilities, registered claims, and any required current role/status recheck; return `awaiting_approval`, `deploy`, or `deny` plus `authorizationValidUntil`. |
| `authorizeApproval()` | Live reviewer + persisted execution + `ApprovalEvidence` | Validate reviewer policy and exact reviewed source/bundle/receipt hashes. The reviewer does not need the customer’s claims. |
| `authorizeExecution()` | Persisted execution only; no HTTP user | Recheck row, generation, request deadline, and current role/target status before dispatch. |
| `describeReadiness()` | Project ID and optional live actor | Produce safe discovery/readiness metadata only. Never used to gate read history or mutate state. |

`pluracon-workers` registers `support-customer-v1` (verified Supabase JWT `user_roles` containing `support`, plus `projects.deploy`) and `super-admin-hash-review-v1`. These values are provider registration data. A top-level `claims.support` boolean is not used.

## 4. Session expiry versus request validity

Executions store:

- `authorization_valid_until`: request review/execution deadline from the provider’s review window;
- `authorization_session_expires_at`: access-JWT `exp`, audit metadata only;
- `authorization_verified_at` and `authorization_evidence_hash`.

The PluraDash registration uses a **72-hour review window** and rechecks the same Supabase support role. Approval and background execution require both an unexpired request window and a current `public.user_roles` assignment for the customer’s `support` role in `public.roles`. Missing assignments return `revoked`; lookup failures return `unavailable`; both fail closed. No commercial account-status table, RPC, or billing integration is used. Approval does not extend the window.

A customer JWT can therefore expire during review without invalidating the pending request. The customer needs a fresh session only for new HTTP calls. Read history/status requires `projects.read` or audited super-admin tenant scope, not the customer claim or `projects.deploy`.

## 5. Engine RPC and checkpoints

```ts
interface DeploymentExecutionEngine {
  contractVersion: 1;
  startExecution(input: ExecutionStart): Promise<EngineReceipt>;
  getExecution(input: { executionId: string; generation: number }): Promise<EngineReceipt>;
  cancelExecution(input: { executionId: string; generation: number; reason: string }): Promise<EngineReceipt>;
  reconcileExecution(input: { executionId: string; generation: number }): Promise<EngineReceipt>;
}
```

`ExecutionStart` contains execution/generation, public alias, opaque bundle reference, receipt and target-baseline hashes, idempotency key, and request deadline. It contains no raw JWT, tenant secret, cloud credential, or runtime binding payload.

Every external response produces a screened checkpoint with execution/generation, step key/attempt, status, optional provider version/operation IDs, runtime-policy hash, evidence reference, confirmation level, and safe reason. Core validates generation, step ordering, and idempotency before persistence.

Final confirmation requires a matching readback checkpoint and `readback-verified` or `live-verified`. An engine receipt alone never confirms an execution.

## 6. Reference Workflow runtime

PluraDash registers:

- public alias `pluracon-workers`;
- BIPS purpose `durable-execution-runner`;
- env binding `DURABLE_EXECUTION_RUNNER`;
- provider class `PluraconDeploymentWorkflow`;
- engine contract `specy.deploy-execution-engine/v1`.

The Workflow instance ID is `executionId:generation`, started only after approval. Duplicate starts return the existing receipt; stale generations no-op.

Sensitive intermediates never become step results. Asset upload, version creation, and deployment creation share a mutation callback so asset JWTs and raw bindings remain local. Readback and confirmation share another callback so only a safe engine receipt is returned.

Ordered checkpoints are mandatory:

1. Worker resolution.
2. Asset upload.
3. Version creation → `providerVersionId` **before activation**.
4. Deployment creation → `providerOperationId` **before readback**.
5. Active readback with runtime-policy hash and confirmation level.
6. Core confirmation and `last_confirmed_deployed_at` in one Postgres transaction.

Retries are limited to safe pre-mutation work and readback. Ambiguous mutations enter `reconciliation_required`; they are never blindly repeated. Workflow state is disposable coordination state, not audit history.

## 7. HTTP and queue wiring

Generic routes are mounted in `api/routes/deployExecutions.ts` and `api/routes/projects.ts`:

- `GET /api/projects` — active projects in the caller’s current workspace for CLI project selection
- `GET /api/projects/:projectId/deploy-targets/available`
- `PUT /api/projects/:projectId/deploy-targets/:publicTargetKey`
- `POST /api/projects/:projectId/deploy` (managed alias branch in `projects.ts`; legacy path unchanged)
- `POST/GET /api/projects/:projectId/bundles`
- `POST/GET /api/projects/:projectId/deploy-executions`
- `GET /api/projects/:projectId/deploy-executions/:executionId`
- `POST /api/projects/:projectId/deploy-executions/:executionId/{cancel,retry}`
- `GET /api/deploy-executions/:executionId/review/:artifactKind`
- `POST /api/deploy-executions/:executionId/{approve,reject,reconcile}`

Execution creation accepts exactly one of `bundleId`, `promoteFromExecutionId`, or `rollbackToExecutionId`. `targetKey` is valid only for promotion. Core derives bundle, receipt, target, and provider-version references server-side.

`api/index.ts` routes `--core--deploy-executions` messages to `handleDeployExecutionBatch()` with per-message ack/retry. `drainDeployExecutionOutbox()` republishes pending rows on the scheduled sweep. Outbox rows use `pending`, `published`, `processing`, `completed`, and `failed` states with a five-minute `lease_expires_at`: publishing starts a lease, dispatch renews it as `processing`, and expired published/processing rows become eligible for recovery. Duplicate starts remain idempotent by `executionId:generation`, so recovery does not create a second logical execution. Final confirmation marks the row `completed`; cancellation marks active rows `failed`. The legacy edge-sync queue and its immediate `batch.ackAll()` behavior are unchanged and are not used for deployments.

## 8. Persistence

Migration `migrations/202612290001_trusted_worker_deploy.sql` is registered after `202612280005` and before the catalogue repair tail. It creates:

- `deploy_target_aliases`
- `project_compilation_receipts`
- `project_bundles`
- `project_deploy_executions`
- `project_deploy_outbox`
- `project_execution_checkpoints`
- `project_engine_receipts`

The outbox includes `lease_expires_at` and the `touch_deploy_outbox_lease` RPC for crash recovery. It also expands `project_deploy_targets` with public alias, provider key, baseline hash, and `last_confirmed_deployed_at`.

All new tables enable RLS without browser policies. Direct anon/authenticated/public table access is revoked. Mutations use fixed-`search_path`, service-role-only RPCs for alias registration, target configuration, receipt/bundle creation, direct execution insertion, approval, checkpoints, confirmation, cancellation/rejection, engine receipts, and outbox recovery.

There is no `requested` status. Submission inserts directly into `awaiting_approval` or `deploying` + outbox. Approval atomically transitions to `deploying` + outbox. A partial unique index permits one active execution per target in `awaiting_approval`, `deploying`, or `reconciliation_required`.

PluraDash uses the existing Core `public.roles` and `public.user_roles` tables for current support-role rechecks. It adds no account-status migration or commercial billing dependency.

## 9. Archive and memory contract

Multipart upload is parsed incrementally. Limits are normative maximums; registrations may publish lower values but cannot exceed them without review:

| Limit | Maximum |
|---|---:|
| Total multipart request | 40 MiB |
| Compressed size per ZIP | 16 MiB |
| Uncompressed size per archive | 32 MiB |
| Individual file | 8 MiB |
| Files per archive | 5,000 |
| Compression ratio | 20:1 |
| Metadata | 1 MiB |

Core streams one file at a time and never buffers complete ZIPs or uncompressed trees. File hashes are computed individually, then a sorted path/hash manifest is hashed for deterministic bundle/source identity. Readback repeats the hash check before the bundle row commits.

`specy.bindings.json` is a read-only Core-generated output. For `pluracon-workers`, it travels only at the `review-source.zip` root, not as a separate multipart field and not as a required `bundle.zip` file.

## 10. CLI satellite

`plugins/specy-cli/` is a separate git repository and npm package `@specy/cli` following the `n8n-nodes-specy` convention:

- own `.git`, package, tsconfig, tests, license, releases, documentation, and change records;
- no `PluginDefinition`, hooks, plugin registry, migrations, binding intents, or plugin installer;
- no Core source imports or workspace links; public HTTP APIs only.

Implemented commands cover first-run `--auth-issuer` configuration, OAuth+PKCE and PAT authentication, project list/configure/current, target list/configure/check, compile, local build, bounded upload, request/promote/rollback/retry/cancel, watch, and the combined `deploy` flow. An optional Clack TUI selects projects and targets and confirms deploy/rollback/cancel. The selected `projectId` is saved locally and reused when `--project` is omitted; explicit flags and non-interactive CI behavior remain supported, with `--yes` bypassing confirmations. `deploy-targets configure --default` applies provider schema defaults and marks the target as default, automatic current-baseline handling supports reconfiguration, and a configured default is preferred during later selection.

OS-protected refresh-token storage uses macOS Keychain, Linux Secret Service, or Windows DPAPI. Access tokens remain in memory. Custom issuers must match server-advertised metadata; remote URLs require HTTPS and only loopback development allows HTTP.

## 11. Verification and open gates

Latest App-topology checkpoint: **986/986 Core**, **33/33 root UI**, **102/102 PluraDash**, and **26/26 CLI** tests passed, alongside frontend typecheck, production build, **7/7** bundle checks at the owner-approved 4,100,000-byte total ceiling, **1/1** Playwright performance test, clean tarball installation/help/version, and **32/32** changed-document links. Vite `/projects` and Wrangler `/` returned HTTP 200; Wrangler accepted the generated Workflow binding and queues.

Still open:

- Apply the Core migration twice on disposable Postgres, exercise RLS/RPC behavior, verify the live Supabase support-role lookup, and configure least-privilege Cloudflare tokens; no local `psql` was available.
- Deploy the Workflow to staging and prove real asset/version/deployment/readback behavior, retry/reconciliation, routes, retention, and version skew.
- Smoke-test real-TTY TUI rendering/keyboard cancellation and OS credential stores on macOS/Linux/Windows, and run an authenticated CLI flow against a disposable tenant.
- Measure the remaining frontend headroom before adding the German approval queue; the total ceiling is now 4,100,000 bytes, while eager/lazy chunk ceilings are unchanged. No approval UI was added in this slice.
- Complete production canary, legacy cutover rehearsal, and external npm publication. No package was published and no live Cloudflare mutation was performed.
