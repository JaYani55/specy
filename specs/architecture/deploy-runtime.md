# Deploy runtime and interchangeable deploy paths

**Status:** implemented and exercised in development for `pluracon-workers`; additional deploy paths require versioned artifact/build profiles
**Current proof:** Field Notes ES256 deployment and two complete sub-tenant browser flows
**Production:** not approved

This document defines the boundary between Specy Core's generic deployment control plane and independently controllable deploy-path providers. It distinguishes four concerns that are often incorrectly collapsed into one “runtime”:

1. **Control-plane orchestration** — how Core authorizes, queues, checkpoints, reconciles, and confirms an execution.
2. **Artifact/build contract** — what is compiled, built, packaged, uploaded, reviewed, and promoted.
3. **Execution-engine binding** — which Workflow, Durable Object, or HTTP service coordinates provider steps.
4. **Customer runtime** — where the artifact actually runs: a Worker isolate, a Workers for Platforms namespace, a VPS/container, or another target.

An execution-engine kind does not determine the customer runtime. A Cloudflare Workflow or HTTP orchestrator can deploy any of them.

Related documents:

- [`../platform/deploy-execution-engine.md`](../platform/deploy-execution-engine.md) — current generic execution contract.
- [`../platform/binding-management.md`](../platform/binding-management.md) — BIPS intents and Workflow exports.
- [`../platform/project-resource-bindings.md`](../platform/project-resource-bindings.md) — project resource compilation.
- [`../agents/producer-runtime-configuration.md`](../agents/producer-runtime-configuration.md) — generated runtime configuration.
- [`../agents/edge-runtime.md`](../agents/edge-runtime.md) — customer-Worker authentication and authorization.
- [`../agents/AGENT-DEV-README.md`](../agents/AGENT-DEV-README.md) — complete CLI option and workflow guide.
- [`../plans/specy-runtime-specy-cli.md`](../plans/specy-runtime-specy-cli.md) — active implementation plan and open gates.

## 1. Non-negotiable ownership boundary

| Concern | Core generic control plane | Individual deploy-path provider |
|---|---|---|
| Identity and policy | Project authentication, workspace/project capabilities, public-alias registry, baseline references | Target-specific submission, approval, execution, readiness, and reviewer policy |
| Artifact and build | Receipt/source/bundle identity, content hashes, opaque bundle references, review-source envelope | Artifact schema, compile outputs, local/remote build, packaging, upload semantics, and artifact validation |
| Execution | Execution ledger, durable outbox, generation fences, screened checkpoints, atomic confirmation | Engine adapter, provider steps, credentials, runtime mutation, retry/reconciliation, active readback, and rollback |
| Configuration and secrets | Target row, baseline hash, safe discovery DTO, restricted history | Target config schema, provider/environment-scoped credentials, secret resolution, and runtime-binding assembly |
| Lifecycle | Restrict-delete audit history and generic execution states | Independent disable/drain, configuration upgrade, retention, rollback, teardown, and provider UI |

Core generic modules must not acquire public-alias conditionals, vendor SDK calls, Cloudflare/Docker/SSH commands, commercial policy constants, provider credential handling, or vendor-specific review checklists. Provider names may appear in generated registration artifacts; they must not become handwritten Core dispatch logic.

`bindings.deployTargets` is a build-time deploy-target hook. It is distinct from BIPS `deployment_path`, which describes installation of the Specy/plugin stack itself.

## 2. Registration transport

A provider declares its path through existing extension points; no target-specific Core hook is required:

- `plugin.json` → `deployTargetAliases`: public alias, namespaced provider key, display name, target/CLI contract versions, baseline hash, authorization/approval policy keys, capabilities, owner plugin, and execution-engine metadata.
- `plugin.json` → `workflow_exports`: provider Workflow class name → provider-relative module.
- `plugin.json` → `wrangler_intents.workflows`: binding, class name, purpose, scope, engine contract version, capabilities, and optional script/limits.
- Existing `bindings.deployTargets` hook: target configuration and lifecycle policy implementation.
- Existing `bindings.providers` hook: D1/R2/resource-specific resolution and compile artifacts.

Core validates ownership, namespaces, alias/provider collisions, baseline versions, capability/RPC compatibility, and generated metadata. Public aliases are distinct from namespaced implementation-provider keys. Internal class names, script names, and binding mappings remain server-side; discovery exposes only safe kind/version/capability/readiness metadata.

`pluracon-workers` is a **PluraDash registration**, not a Core constant. Its `support-customer-v1` and `super-admin-hash-review-v1` policies are provider registration data, not universal requirements for every future path.

## 3. Current reference flow

```text
Tracked stable design
  → authorized project + stable schema keys
  → Core compile + binding/resource resolution
  → deterministic runtime-config.json + Receipt v3
  → clean Node 22 producer build
  → Worker modules + static assets + review source
  → exact source/bundle/receipt hash review
  → independent approval
  → durable outbox + provider Workflow
  → provider version/deployment + active readback
  → generation-fenced Core confirmation
```

### Compile and runtime configuration

Core—not the CLI or a local `.env`—resolves environment-specific API slugs and public runtime settings. Only global or project-assigned, registered schemas are mapped. Missing, pending, or ambiguous mappings fail compilation.

`.specy/generated/runtime-config.json` is deterministic and receipt-hashed. It contains public API/auth settings and explicitly requested stable-schema mappings, but no access/refresh tokens, passwords, private keys, signed media URLs, or manually supplied Cloudflare `plain_text` bindings. The same receipt API origin is used during compile and runtime binding revision resolution.

Customer authentication uses **ES256-only** Edge Runtime 0.4.0 with exact `expectedIssuer`, EC P-256 JWK selection, raw JWS ECDSA verification, tenant/project pins, and audience checks. RS256 is rejected without a fallback.

### Current Worker artifact profile

The exercised profile currently assumes:

- Wrangler-oriented compile outputs and TypeScript binding adapters;
- a Worker entry module (`workerEntryPath`, default `worker.mjs`);
- Worker modules separated from `assets/`;
- `npm ci --ignore-scripts` and fixed `npm run build`;
- Worker ZIP upload and Worker-specific bundle metadata;
- compatibility date/flags and optional worker settings.

Current maxima are 40 MiB total multipart request, 16 MiB compressed and 32 MiB uncompressed per archive, 8 MiB per file, 5,000 files, 20:1 compression ratio, and 1 MiB metadata. These are profile limits, not a universal deploy-path contract.

Review source excludes local `.wrangler`, `.astro`, `.specy/cli`, `.specy/legacy`, env files, credentials, and nested Wrangler artifacts. Only the scrubbed root `wrangler.jsonc` is accepted. Astro server chunks remain Worker modules with `application/javascript+module`; static files remain assets. Module paths are rebased relative to the entry directory so relative imports resolve.

## 4. Execution and recovery contract

The generic engine RPC is:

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

Core owns:

- direct insertion into `awaiting_approval` or `deploying` + outbox (there is no `requested` state);
- one active execution per target in `awaiting_approval`, `deploying`, or `reconciliation_required`;
- immediate durable drain after committing, with scheduled recovery;
- five-minute outbox leases and expired published/processing recovery;
- generation-fenced, ordered, screened checkpoints;
- identical-retry deduplication and a fresh attempt for conflicting evidence;
- final confirmation only after matching active-readback evidence and the required confirmation level.

Workflow instance IDs use validated **`executionId-generation`** form, not the superseded colon form. Duplicate starts return the existing receipt; stale generations no-op. No-ID executions can restart from `reconciliation_required` under policy; executions with provider IDs use provider readback. Evidence is persisted before terminal confirmation.

Deterministic compilation receipts are idempotent only after exact ownership/content comparison, serialized by an advisory lock per receipt hash. Immutable bundle identity is `(target_id, bundle_hash, source_hash, receipt_hash)`, allowing source-only review fixes and new receipts.

Retries may reuse the deployment annotated with the same execution ID. Promotions may reuse the parent version but require a distinct deployment because provider operation IDs are unique per execution.

## 5. Reference provider: `pluracon-workers`

PluraDash owns the current provider's:

- `support-customer-v1` submission and current support-role rechecks;
- `super-admin-hash-review-v1` independent exact-hash approval;
- 72-hour request review window, independent of JWT `exp`;
- Cloudflare token and Standard Workers API adapter;
- `DURABLE_EXECUTION_RUNNER` Workflow binding and `PluraconDeploymentWorkflow` class;
- D1/R2/secret runtime-binding resolution and runtime-policy hashing;
- Worker/assets/version/deployment steps, active readback, reconciliation, retention, and rollback.

Ordered checkpoints are:

1. Worker resolution.
2. Asset upload.
3. Version creation → `providerVersionId` before activation.
4. Deployment creation → `providerOperationId` before readback.
5. Active readback with runtime-policy hash and confirmation level.
6. Core confirmation and `last_confirmed_deployed_at` in one Postgres transaction.

Sensitive intermediates, asset JWTs, raw bindings, and adapters never become Workflow step results. Mutation and readback/confirmation use separate callbacks so only safe receipts cross the boundary.

The provider derives script names from tenant/project/environment rather than treating a repository's old Wrangler name as authoritative. This is why an older account-specific frontend origin can return 404 for new routes even after a valid deployment: deployment readback and the public origin must be verified together.

## 6. What is interchangeable today—and what is not

| Layer | Current state |
|---|---|
| Alias registration and target policy | Provider-neutral and implemented. |
| Receipt/review/execution ledger | Provider-neutral and implemented. |
| Outbox, generation fences, checkpoints, confirmation | Provider-neutral and implemented. |
| Execution-engine RPC | Workflow implemented; DO/HTTP kinds exist in types and fake-dispatcher tests, but complete production adapters and cross-Worker wiring are not implemented. |
| Compile outputs | Currently Wrangler/TypeScript/npm-oriented; no universal artifact contract. |
| Bundle upload and persistence | Currently requires Worker entry/modules/assets and Worker metadata. |
| CLI build/upload | Currently Node 22, `npm run build`, Worker modules/assets, and Worker ZIP. |
| Container support | `appKind: "container"` is topology metadata only; it does not imply a container engine or compatible artifact profile. |

Therefore, a second path does **not** currently become production-ready merely by implementing `bindings.deployTargets`. If its artifact model fits the existing Worker profile, much of the control plane can be reused. Otherwise, Core and CLI need a versioned artifact/build profile first.

## 7. Required artifact/build profile for additional paths

Target discovery must advertise a versioned profile containing at least:

- artifact kind and artifact-contract version;
- compile-output profile and compiler-owned file semantics;
- local or remote build profile and build-command contract;
- upload/package profile and provider-specific manifest schema;
- review-source profile and generated-input requirements;
- upload limits and promotion/rollback compatibility rules.

Core retains the generic hash/receipt/review/execution envelope. A versioned artifact adapter owns provider-specific manifest validation. Generic upload must not require a Worker entry module for non-Worker artifacts. Worker-manifest generation belongs behind the Worker artifact adapter, not in an alias conditional.

Compile outputs become named, typed artifacts rather than assuming every target consumes `wranglerConfig` and npm metadata. Bundle persistence accepts profile-specific metadata instead of requiring Worker-only fields.

The CLI negotiates the profile explicitly and fails closed on unknown or incompatible profiles. It must never silently fall back to Worker/npm behavior. Promotion and rollback compatibility is evaluated from artifact profile, target capabilities, baselines, and retained-version evidence—not from engine kind alone.

### Workers for Platforms

WfP may reuse the Worker artifact profile only if its actual module/upload/readback model fits. The provider must additionally own:

- dispatch-namespace routing and credentials;
- target-specific upload semantics;
- execution correlation;
- active readback;
- retention and rollback;
- authorization and trust topology.

WfP alone does not make the current same-isolate model trustless.

### Docker on a VPS

Docker requires a new profile for items such as:

- OCI image digest versus source build context;
- local or remote image build;
- registry authentication and image-signature policy;
- VPS agent authentication and host verification;
- container/version readback and health evidence;
- retention, rollback, and secret delivery.

A Dockerfile, compose file, or image reference must never be disguised as `worker.mjs` to bypass validation.

## 8. Per-path controllability and trust

Every deploy path must remain independently controllable:

- Configuration schema, baseline, capabilities, artifact profile, credentials, and readiness can change without reconfiguring another path.
- The path can be disabled and drained before upgrade or removal; active executions block provider uninstall, and audit history remains restrict-delete.
- Credentials are scoped to that provider and environment. Raw credentials, SSH keys, registry tokens, asset JWTs, and runtime bindings never enter Core queue messages, receipts, checkpoints, logs, CLI artifacts, or another provider's configuration.
- Trust topology is explicit and not inherited from `pluracon-workers`. Its same-isolate risk acceptance is specific to that provider's v1.
- Untrusted producers require a separate isolation boundary: separate engine Worker, scoped resource brokering, and replay-protected grants. A hook, container label, or Workflow alone is not isolation.

A second provider with a **different artifact/build profile** must prove the boundary end to end with fake/provider-contract tests: independent policy and configuration, no cross-path credential or runtime leakage, no vendor-specific Core branch, compatible discovery/CLI negotiation, independent disable/drain/upgrade behavior, and unchanged `pluracon-workers` regression behavior.

## 9. Current evidence and open gates

Verified in development:

- Core **1026/1026**, Edge Runtime **13/13**, PluraDash **137/137**, CLI **91/91**, root UI **49/49**, Field Notes **16/16** tests.
- Clean Node 22 producer builds and exact source/bundle/receipt review.
- 43 Worker modules and 15 static assets with complete relative imports and required compatibility flags.
- Latest reviewed Field Notes execution `2ffe91d4-5824-4823-b4c7-1ba70bbe9951` completed with `readback-verified`.
- Two distinct sub-tenant accounts passed registration/scope switching, OAuth callback/replay/refresh/logout, authenticated comments, map ownership/isolation, and event registration/idempotency/cancellation.
- Manual-test origin and a separate one-use invitation are ready; disposable rows and invitations were cleaned.

Still open:

- Versioned artifact/build profiles and a second-path proof.
- Guided baseline configuration with server-side hash sealing and the German dashboard approval UI.
- Canonical package distribution and dependency-vulnerability triage.
- Waitlist/full-event operations.
- Restricted multi-user behavior, real GitHub flows, R2 lifecycle/quota/expiry gates, clean installation on every supported OS, and production canary.

The active implementation sequence and ownership checklist are maintained in [`../plans/specy-runtime-specy-cli.md`](../plans/specy-runtime-specy-cli.md).
