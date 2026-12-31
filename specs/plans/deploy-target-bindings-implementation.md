# Deploy-Target Bindings — Trusted Standard Workers Implementation Plan

> **Historical design snapshot — superseded status and identifiers.** This document preserves the original deploy-target design. Current architecture: [`../architecture/deploy-runtime.md`](../architecture/deploy-runtime.md). Current execution contract: [`../platform/deploy-execution-engine.md`](../platform/deploy-execution-engine.md). Current status and open gates: [`specy-runtime-specy-cli.md`](specy-runtime-specy-cli.md). References below to `executionId:generation`, Edge Runtime 0.3.x, a missing CLI checkout, and pending live staging are historical; current Workflow IDs use `executionId-generation`, Edge Runtime is 0.4.0, the CLI satellite exists, and development deployment/readback plus authenticated Field Notes acceptance have passed.
> **Trust model:** for **`pluracon-workers`**, trusted producer-built v1 uses an authorized root-workspace producer with the verified Supabase OAuth JWT **`user_roles` claim containing `support`** and hash-bound super-admin review of the exact source/archive, compiled bundle, and receipt. Approval and background execution recheck the existing Supabase `public.user_roles` assignment; no separate commercial account-status integration exists or is required.
> **Goal:** provide a lean, auditable path from Core-issued compile glue and Receipt v3 through a producer-built bundle, target-defined server-side authorization/approval, and direct Standard Cloudflare Workers deployment through **`pluracon-workers`** with active-deployment readback.
> **Scope boundary:** no build containers, hosted npm mirror, separate deployer Worker, signed execution grants, plugin-scoped DB broker, GitHub CI, WfP, or PluraPi coupling in the `pluracon-workers` v1 path. Same-isolate deployment is an explicitly accepted risk for this target, not a trustless isolation boundary.
> **Target model:** Core provides only the generic public-alias registry, policy engine, approval ledger/RPCs, and discovery mechanism. The **PluraDash manifest** registers the example **`pluracon-workers`** alias, its namespaced implementation provider, and its `support-customer-v1` / `super-admin-hash-review-v1` configuration. These target-specific values are registration data, not Core constants. Additional providers can register different aliases, capabilities, and versioned server-side policies. The CLI discovers and checks available targets but never authorizes itself.

---

## 1. Related contracts

- [Project Resource Bindings](../platform/project-resource-bindings.md)
- [Core Projects, Content Scope & Resource Lifecycle](../platform/core-projects.md)
- [RBAC Two-Tier Tenancy](../auth/rbac-two-tier-tenancy.md)
- [API tokens / producer authentication](../auth/api-tokens.md)
- [OAuth Unified Authentication](../agents/oauth-unified-authentication.md)
- [Binding management and R2 ownership](../platform/binding-management.md)
- [Plugin hook registry](../agents/plugin-hooks.md)
- [Core hook registry](../platform/core-hooks-registry.md)
- [Edge runtime](../agents/edge-runtime.md)
- [Project Resource Bindings plan](plans-archive/project-resource-bindings.md)
- [Core Projects resource access](plans-archive/core-projects-resource-access.md)
- [Project Edge-Cloud, Content Assignment & Lifecycle](plans-archive/project-edge-cloud-content-lifecycle.md)
- PluraDash companion contract: `plugins/pluradash/specs/standard-workers-direct-deploy.md` in the separate plugin repository
- [n8n integration package convention](../agents/n8n-integration.md) — template for the CLI's separate-repository boundary
- CLI companion: planned Core contract `specs/agents/producer-cli.md` and gitignored satellite repository `plugins/specy-cli/` with its own `.git`, following the n8n package convention. No CLI checkout is present in this workspace; its upstream URL must be supplied by the owner rather than invented.

## 2. Historical state and corrections — 2026-12-29

Except for the unwired Phase-0 adapter recorded in §13, the tables, routes, claim guard, managed target registration, durable runner, and live deployer below are proposals, not existing behavior.

| Area | Verified current code | Consequence for this revision |
|---|---|---|
| Core persistence | `public.projects`, `public.project_bindings`, and `public.project_deploy_targets` exist. No compilation-receipt registry, bundle table, execution ledger, outbox, or `last_confirmed_deployed_at` exists. | Add the proposed Core objects in one additive migration; do not describe them as already present. |
| Supabase `support` role claim | Supabase mints `public.user_roles` assignments into the verified JWT `user_roles` array. The owner confirmed that `support` in this claim is the paying-customer gate. | For `pluracon-workers`, require verified `user_roles` containing `support` plus `projects.deploy`; never accept a top-level `claims.support` boolean as a substitute. Approval/background execution recheck the existing `public.user_roles` assignment through `public.roles`. Missing/malformed claims and unavailable lookups fail closed; the customer claim does not satisfy composite super-admin review. Other targets declare their own policies. |
| Producer authentication | PATs are aliases for a user and never grant additional authority. Project routes use root console scope and exact capabilities such as `projects.deploy`. Global roles do not implicitly grant workspace access. | Reuse verified sessions/PATs and recheck baseline membership/capability plus the selected target's server-side authorization policy on every customer request. `producer_kind` remains audit metadata only. |
| Auth issuer | Current Core uses Supabase Auth and protected-resource metadata; there is no CLI auth-server origin configuration or community/dev issuer profile. | Add an explicit versioned community/dev issuer profile with signature verification, trusted-issuer matching, and metadata tests. A custom CLI origin remains optional and cannot override Core trust. |
| CLI repository | No producer CLI source or package exists in this Core repository, and no CLI sibling checkout is available. The existing `n8n-nodes-specy` documentation establishes the satellite convention: separate `.git` under gitignored `plugins/`, own package/tests/license/releases, no Specy plugin hooks/registry/migrations/bindings, no Core imports, HTTP only. | Mirror that convention at `plugins/specy-cli/` with its own `.git`, `package.json`, tests, license, README, and change records. It is not a Specy plugin and does not use plugin install/registry scripts. Core owns public API/protocol contracts and cross-repo test vectors; the owner must supply the upstream URL. |
| Binding contract | `BindingProvider` already has `compileArtifacts()` and `resolveSecretsForDeploy?()`. | Contract v2 splits secretless compile artifacts from server-only runtime descriptors/secrets while preserving legacy compatibility. |
| Deploy-target contract | `DeployTargetProvider` has no `contractVersion`, `capabilities`, or managed `deploy()`/`reconcileExecution()` contract. Current validation requires implementation keys to be namespaced (`core.*` or `<pluginId>.*`); there is no public alias-definition/discovery registry. | Add fail-closed v1/v2 negotiation and a **generic Core alias-registry mechanism**. Provider manifests supply public aliases and policy configuration; Core source and migrations contain no `pluracon-workers`, `support-customer-v1`, or `super-admin-hash-review-v1` constants. Public aliases are distinct from namespaced implementation-provider keys. |
| Current compile route | `POST /api/projects/:projectId/deploy` returns `201` with a receipt, generated-file names, and `compilerOwnedPaths`; it does not return `mode: 'compile'`, file contents, or a persisted Receipt v3 ID. | Add compatible compile-response fields and persist direct-target Receipt v3 before a producer builds. Legacy receipt-v2 compilation remains unchanged. |
| Revision confidentiality | Current D1 `revisionFor()` includes `cf_database_id`; R2 includes `accountId` and `bucketName`. | Receipt v3 stores only `revisionHash` and `artifactHash`, never raw revisions or cloud IDs. |
| Runtime pins | `packages/edge-runtime` is `0.3.0`; PluraDash D1 pins `0.2.0`; R2 pins `0.3.0`. | Unify and externally test one `0.3.x` artifact before producer builds. No new hosted mirror is required; use the owner-approved existing package registry. |
| Project deletion | The current delete saga can remove deploy targets before deleting the project. | Block deletion while receipt/bundle/execution history exists unless a separately approved retention/tombstone policy exists. |
| Storage ownership | Core owns optional `MEDIA_BUCKET`; plugins consume the shared binding and may not declare `r2_buckets`. | Core derives and stores bundle/review-source prefixes. Plugins receive verified content through a server-only context, not arbitrary storage access. |
| Queue dispatch | Current queue hooks use `ctx.waitUntil()` and immediate `batch.ackAll()`. | Do not reuse this for deployment. Approval writes a transactional outbox row; a dedicated consumer uses per-message ack/retry and crash recovery. |
| Plugin trust boundary | Plugin routes/hooks run in the Core Hono Worker and current PluraDash providers use shared admin credentials. | Same-isolate v1 deployment provides no workload or credential isolation. This risk requires explicit owner acceptance; untrusted producers require the future trustless architecture. |
| Phase-0 adapter | `standardWorkersShared.ts` and `standardWorkersApiAdapter.ts` exist in PluraDash with 25/25 mocked tests passing; the adapter is unwired and caller-token-injected. | Reuse the adapter behind the public `pluracon-workers` definition and its namespaced implementation provider only after Core contracts, target policy, approval, and runner gates land. |
| Frontend budget | Latest measured `dist/` is **4,001,052 / 4,100,000 bytes** after an owner-approved total-only increase; eager/lazy ceilings are unchanged. | Re-measure before further UI work and keep any future ceiling change explicit and measured. |

## 3. Trust model — what v1 does and does not prove

### 3.1 Controls retained in v1

1. **Baseline user authorization:** verified non-legacy root console session or PAT-derived session, exact tenant/project match, `projects.deploy` for mutations, and `projects.read` for history/watch.
2. **Target-defined authorization:** the selected target's server-side module evaluates its versioned authorization policy after Core's baseline checks. `pluracon-workers` requires verified JWT `user_roles` containing `support` at compile, target creation, bundle upload, execution creation, and retry/rollback. Approval and pre-mutation execution recheck the customer’s current Supabase `public.user_roles` assignment for that same role. A top-level boolean never satisfies it; other targets must explicitly declare their own policy rather than inheriting it implicitly.
3. **Core-issued compilation inputs:** Core generates the canonical `specy.bindings.json`, `.specy/generated/*` files, package pins, and Receipt v3 from the authorized project scope. Producers cannot choose cloud IDs, runtime bindings, or Worker script names.
4. **Review-source upload:** every bundle includes a source/review archive containing the exact Core-issued manifest and generated files. Core recomputes and compares their hashes with the persisted receipt.
5. **Compiled-artifact verification:** Core computes the canonical bundle hash from uploaded bytes, verifies readback, scans for accidental secret canaries, and checks the producer's build-manifest attestation for internal consistency.
6. **Target-defined, server-side approval:** deployment-target code decides whether and how an execution may transition to `deploying`. `pluracon-workers` requires super-admin review of the source archive, compiled bundle/manifest, receipt, tenant/project, and bindings, with expected source/bundle/receipt hashes, checklist version, and note. Any hash change invalidates the review. CLI discovery reports the policy but never enforces or bypasses it.
7. **Server-side runtime assembly:** native D1/R2/secret bindings and script names are derived only on the server after approval. Binding drift aborts before Cloudflare mutation.
8. **Durable, evidence-led deployment:** a dedicated queue runner performs Assets → Version → Deployment → active readback. Uncertain outcomes enter `reconciliation_required`; no blind duplicate upload or deployment is allowed.

### 3.2 Explicit limitations

- **Receipt v3 proves compilation inputs and binding revisions, not local-build provenance.** Core cannot prove that a producer actually ran the returned build, used unmodified source, or produced the uploaded output from the reviewed source.
- The source archive, build-manifest attestation, hash checks, and human review reduce accidental mismatch and bind accountability to exact artifacts. They are **not reproducible-build proof** and not a sandbox.
- Secret-canary scanning is defense in depth; it cannot prove that arbitrary JavaScript or assets contain no credentials or malicious behavior.
- For `pluracon-workers`, manual approval is a human risk-acceptance gate. Approval based only on tenant/metadata would be insufficient; the reviewer must inspect the exact review source and compiled artifact manifest. Other targets must document their own approval trust model.
- For `pluracon-workers`, same-isolate deployment means Core and target-provider code share an isolate and credentials. The customer-claim and approval gates do not isolate a vulnerable or malicious plugin from those credentials. Other targets must declare their own topology.
- For claim-based targets such as `pluracon-workers`, JWT claims normally remain valid only until token expiry. Executions therefore separate audit-only `authorization_session_expires_at` from the provider-registered `authorization_valid_until` request deadline. Approval and pre-mutation checks use the request deadline plus the required current Supabase support-role recheck, never the customer JWT's `exp`.
- `readback-verified` proves Cloudflare control-plane active-deployment evidence, not instantaneous global propagation, custom-domain correctness, runtime correctness, or asset compatibility.

**Boundary rule:** if a `pluracon-workers` installation intends to accept code without meaningful source/artifact review, or from untrusted/free-tier/autonomous producers, this v1 target must not be used. That requires Trustless v2: reproducible server-side builds, sandboxing, separate-isolate secret brokering, and an adapter-specific WfP or Standard Workers design. Another target may choose a different model only through an explicit versioned policy and threat review.

## 4. Goals and non-goals

### Goals

1. Issue deterministic, secretless compile glue and persisted Receipt v3 to an authorized producer.
2. Accept an immutable compiled bundle plus mandatory review-source archive without exposing cloud IDs, tokens, or secrets.
3. Require the selected target's server-side authorization and approval policy before any provider mutation; `pluracon-workers` specifically requires the paying-customer `support` claim and super-admin approval.
4. For `pluracon-workers`, bind approval to the exact source, bundle, and receipt hashes and recheck live binding revisions at approval and before deployment.
5. Expose `pluracon-workers` through public target discovery and deploy its Standard Workers logic through the tested adapter with active-deployment readback.
6. Prevent duplicate active executions, stale async completion writes, unsafe retries, and silent deletion of audit history.
7. Preserve legacy GitHub/receipt-v2 behavior until an explicit, reversible cutover.
8. Keep public target definitions, provider adapters, authorization/approval policies, and ledger contracts extensible for additional deploy targets, future trustless WfP, on-prem `workerd`, and PluraPi producers.

### Non-goals for v1

- Running `npm`, `vite`, `wrangler`, arbitrary shell commands, or customer build code inside Specy Workers.
- Claiming reproducible builds, malicious-code detection, or trustless tenant isolation.
- Treating a top-level `claims.support` boolean, request-body flag, or unverified header as a substitute for verified `user_roles` containing `support`, or treating that customer claim as composite super-admin authority.
- Accepting public, free-tier, sub-tenant/SSO, or agent uploads on `pluracon-workers` without its verified paying-customer claim and human review.
- Running a separate deployer Worker, signed-grant issuer, plugin-scoped DB broker, WfP dispatch namespaces, or dynamic dispatch routers.
- Using GitHub Actions, Workers Builds, or PluraPi in the managed path.
- Accepting caller-supplied runtime bindings, cloud IDs, secret values, arbitrary commands, executable Wrangler configuration, or Worker script names.
- Automatic infrastructure rollback, database/bucket rollback, deletion of deployment history, or blind retry after an uncertain provider mutation.
- Treating HTTP 200, version upload, or deployment creation alone as confirmed active deployment.

## 5. Revised architectural decisions

These decisions are normative for this plan but still require owner approval before implementation.

| ID | Decision | Rationale / boundary |
|---|---|---|
| **D1 — Producer-built bundle + review source** | Producers build locally and upload both the compiled bundle and a review-source archive containing exact Core-issued compile inputs. | Avoids build infrastructure while giving the approver concrete artifacts and Core something concrete to hash and compare. |
| **D2 — Target-defined authorization** | Core applies baseline session/capability checks, then the selected provider registration's generic policy engine and lifecycle methods evaluate authorization. The `pluracon-workers` registration requires verified `user_roles` containing `support` plus `projects.deploy`; a top-level boolean is not a substitute. | Supports additional targets without weakening this target's customer gate. Request review windows and current Supabase support-role rechecks are registered; JWT `exp` is audit metadata only. |
| **D3 — Target-defined, server-side approval** | Deployment-target code returns `awaiting_approval`, `deploy`, or `deny`. `pluracon-workers` requires hash-bound super-admin review; other targets must explicitly declare their own policy. | Keeps approval out of the CLI and allows target-specific trust models without client-supplied flags. |
| **D4 — Generic alias registry + Standard Workers direct upload** | Core owns only the alias-registry mechanism. A provider manifest registers `pluracon-workers` and maps it to its namespaced provider and policy configuration. CLI discovers registrations and checks compatibility. The provider uses Assets → immutable Version → explicit 100% Deployment → active readback. | Keeps Core vendor/commercial-policy agnostic, preserves namespace lint, and separates version creation from traffic activation. |
| **D5 — Same-isolate deployer accepted for `pluracon-workers` v1 only** | The `pluracon-workers` implementation runs in the Specy Worker with `SS_PLURADASH_WORKERS_TOKEN` declared through standard plugin `wrangler_intents`. | Lean v1, but explicitly not a security isolation boundary. Owner sign-off and least-privilege token scopes are required; other targets declare their own topology. |
| **D6 — Build/runtime split** | Contract v2 separates secretless compile artifacts from server-only runtime descriptors and secret resolution. | Keeps cloud IDs and secrets out of producer artifacts, receipts, logs, and DTOs. |
| **D7 — Persisted receipts + honest attestation** | Core persists each direct-target Receipt v3 and generated-input hashes. Bundle upload references the receipt ID; the producer build manifest is treated only as an attestation. | Prevents fabricated/unknown receipt references while avoiding false claims that local builds are verified. |
| **D8 — One non-terminal execution and composable durable engines** | At most one `awaiting_approval`, `deploying`, or `reconciliation_required` row per target. Submission/approval policy runs before one transaction that inserts the final state directly. Core's engine-agnostic dispatcher resolves the public alias to a provider-declared execution-engine binding and invokes only the versioned engine RPC; only a target `deploy` decision creates outbox work. | Removes the `requested` state and policy-recovery cron while keeping execution engines composable instead of hardwiring Core or PluraDash internals. |
| **D9 — Confirmed deployment semantics** | Preserve legacy `last_deployed_at` as `lastMergeAt`; add `last_confirmed_deployed_at` only after required active readback. | Separates Git merge evidence from Cloudflare deployment evidence. |
| **D10 — Trustless v2 remains additive** | Future WfP/on-prem public target definitions and PluraPi producers must reuse only contracts proven compatible. | WfP alone is not trustless isolation; server-side build and credential separation remain separate requirements. |

## 6. Target architecture and ownership

The diagram shows the `pluracon-workers` policy and provider. Additional targets keep the same Core ledger/discovery envelope but replace the authorization, approval, and provider boxes with their own registered server-side logic.

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ 1. AUTHORIZED PRODUCER                                                     │
│    Root console/PAT + capabilities + target authorization policy           │
│    Download Core manifest/glue/Receipt v3 → local build                    │
│    Upload compiled bundle + review source + build-manifest attestation     │
└────────────────────────────────────────────┬───────────────────────────────┘
                                             │ compile → bundles → deploy-executions
                                             ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 2. SPECY CORE CONTROL PLANE                                                │
│    Discover targets; persist Receipt v3; verify compile-input hashes       │
│    Store bundle/source; insert policy-derived execution directly           │
│                                                                            │
│    SUPER-ADMIN REVIEW                                                      │
│    Inspect exact source + bundle + receipt; approve hash-bound checklist   │
│    Target code rechecks approval evidence, target, and binding drift       │
└────────────────────────────────────────────┬───────────────────────────────┘
                                             │ approve: deploying + outbox in one transaction
                                             ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 3. CORE ENGINE-AGNOSTIC DISPATCHER                                         │
│    Resolve alias → provider engine binding; standard engine RPC            │
│    Recheck policy/generation/deadline; ack/retry; no secrets in messages   │
└────────────────────────────────────────────┬───────────────────────────────┘
                                             ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 4. PROVIDER-DEFINED EXECUTION ENGINE BINDING                               │
│    PluraDash Workflow engine; composable versioned RPC                     │
│    Assets → immutable Version → explicit Deployment → active readback      │
└────────────────────────────────────────────┬───────────────────────────────┘
                                             │ screened evidence → generation-fenced Core RPC
                                             ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 5. STANDARD CLOUDFLARE WORKER + CORE CONFIRMATION                          │
│    Dedicated script per project/env; native bindings; zero Core roundtrips │
│    succeeded + last_confirmed_deployed_at commit atomically after readback │
└────────────────────────────────────────────────────────────────────────────┘
```

### Ownership split

- **Core owns only generic mechanisms:** baseline authentication/authorization, public-alias registration and discovery, declarative claim/capability policy evaluation, project/target/receipt/bundle/execution metadata, canonical compile inputs, Receipt v3, storage-key derivation, review-artifact authorization, generic hash-bound approval ledger/RPCs, the versioned `DeploymentExecutionEngine` RPC and checkpoint schemas, engine-agnostic outbox/dispatch and alias→binding resolution, per-environment provisioning/teardown, generation-fenced confirmation, safe German DTOs/UI, and legacy compatibility. Core source and migrations contain no commercial target aliases, target-specific claim-policy keys, vendor review checklists, or provider engine-class implementations.
- **Core storage port owns:** compiled-bundle and review-source prefixes, scoped read/write, hash readback, and verified content delivery to the trusted runner. Public DTOs never expose prefixes.
- **The `plugins/specy-cli/` satellite repository owns:** CLI source, package/bin packaging, authentication client implementation, tests, releases, user documentation, license, and its own change records. Following the n8n boundary, it has no plugin hooks/registry/migrations/bindings, imports no Core source, and consumes Core only through public HTTP APIs and versioned public contract test vectors. The owner must supply its upstream URL.
- **Deploy-target providers own:** their public alias registration, target-specific policy configuration, server-side authorization/approval decisions, execution-engine binding intent and implementation, and deployment step adapters. **PluraDash**, as the provider registering `pluracon-workers`, supplies `support-customer-v1` and `super-admin-hash-review-v1` as manifest data and defines the `DURABLE_EXECUTION_RUNNER` **Cloudflare Workflow binding**, `PluraconDeploymentWorkflow` class/state machine, D1/R2 runtime adapters, Phase-0 Cloudflare adapter reuse, Worker/script configuration, token intent, sanitized vendor errors, existing Supabase support-role rechecks, and runtime-policy hashing. Additional providers can define DO, Workflow, or HTTP engines through the same versioned RPC contract.
- **External runtime owns:** Worker resources, immutable versions, assets, deployments, native bindings, triggers/routes, retention, and provider readback evidence.

## 7. Contracts to implement

### 7.1 Baseline authorization, read access, and request validity

#### Baseline user and session gate

Every producer operation first requires a cryptographically verified session (interactive or PAT-derived), non-legacy `specy-console` audience, `sub_tenant_id IS NULL`, and an active root membership in the exact tenant. PATs add no authority; sub-tenant/SSO sessions receive `403`.

- **Read/discovery/history/watch:** require `projects.read` or an audited super-admin tenant scope. They do **not** require `projects.deploy`, the customer `support` claim, or the target's deployment policy. A read-only auditor and an authorized super-admin can therefore inspect bundles and execution history.
- **Mutations:** compile, upload, execute, retry, promotion, rollback, and cancel require `projects.deploy` plus the selected target's submission/configuration policy. Target configuration additionally requires `projects.resources.manage` and the target's configuration policy.
- Safe user-facing errors are German. A short-lived session may require reauthentication for a new HTTP request, but it does not invalidate an already submitted deployment request as described below.

#### Provider-registered authorization policy

Core's generic policy engine evaluates the selected registration's required claims and capabilities, then invokes the lifecycle methods in §7.5. Raw JWTs and client-supplied policy flags are never trusted.

- The provider registering **`pluracon-workers`** supplies `support-customer-v1` as registration data: verified Supabase JWT `user_roles` containing `support` plus `projects.deploy`. This is not a Core constant. Supabase's custom access-token hook mints that array from `public.user_roles` joined to `public.roles`; the owner confirmed this is the complete paying-customer check. Top-level booleans, request-body flags, unverified headers, `producer_kind`, and tenant roles never satisfy it, and it does not satisfy composite super-admin review.
- Additional providers register their own versioned required claims/capabilities and lifecycle policy. Unknown, missing, or unsupported policies fail closed; a target cannot silently inherit another target's rules.

#### Session expiry is not request expiry

Execution creation records:

- `authorization_policy_key`, `authorization_verified_at`, and `authorization_evidence_hash`;
- `authorization_valid_until` — the **deployment request's** review/execution deadline, computed from the provider-registered review window at submission;
- `authorization_session_expires_at` — the access JWT's `exp`, retained only as audit metadata and **never** used to reject approval or background execution.

The provider registering `pluracon-workers` supplies a **72-hour review window** and `recheck: supabase-user-roles-support`. Approval and the background runner must satisfy both:

1. the current time is before `authorization_valid_until` (approval does not extend it); and
2. the provider reads the existing `public.roles` row named `support` and confirms the customer's current `public.user_roles` assignment—the same source used to mint the JWT claim. A missing assignment returns `revoked`; a lookup failure returns `unavailable`; both fail closed. An expired window or revoked/unavailable role returns `409 authorization_review_expired`, `409 authorization_revoked`, or `409 authorization_status_unavailable`; a fresh submission is required.

Thus a customer JWT can expire while a super-admin reviews the code two hours or the next morning without breaking the request. The customer only needs a fresh session for new API calls. Other providers must explicitly register their review window and whether current role/status recheck is required; silent submission-only fallback is prohibited when a registration requires it. No commercial account-status table, RPC, or billing integration is involved.

#### Reviewer authentication

Reviewer requirements come from the provider registration, not from Core target constants. The `pluracon-workers` registration requires composite `super-admin` + non-legacy `specy-console` + `sub_tenant_id IS NULL` for approval, rejection, review-artifact download, and reconciliation. The reviewer does **not** need the customer's `support` claim. Other providers declare their reviewer and evidence contract through their registration.

### 7.2 Core-issued Compilation Receipt v3

Add `public.project_compilation_receipts` with at least:

- `id`, `tenant_id`, `project_id`, `target_id`, `target_key`;
- immutable canonical `receipt_jsonb` and unique `receipt_hash`;
- `manifest_hash`, `scope_hash`, `target_baseline_hash`, `package_plan_hash`;
- canonical generated-input/artifact hashes;
- `created_by`, `created_at`.

The direct-target compile operation:

1. Resolves all ready bindings in the authorized project scope and the explicit target.
2. Generates canonical `specy.bindings.json`, approved `.specy/generated/*` files, exact package pins, and the target build plan on the server.
3. Resolves no secrets and performs no target-side mutation.
4. Persists the immutable receipt and returns `201` with existing compatible fields plus:
   `mode: 'compile'`, the negotiated `cliProtocolVersion`, `receiptId`, `receiptHash`, generated file contents, canonical manifest, and compiler-owned paths.

**Manifest direction:** for the managed path, `specy.bindings.json` is a **read-only output generated by Core from authorized Postgres state**, not a developer-authored input. `specy compile` writes it only as a compiler-owned file; developers must not edit it, and any edit fails the upload hash check. For `pluracon-workers`, the file travels only at the root of `review-source.zip`; it is not a separate multipart field and is not required in `bundle.zip`. Developer-authored binding-intent files are not accepted by this version. A future intent-input profile requires a separate versioned contract and threat review. Legacy GitHub/receipt-v2 behavior is unchanged.

```ts
export interface CompilationReceiptV3 {
  version: 3;
  compilerVersion: 3;
  contractVersion: 2;
  targetKey: string;                    // Provider-registered public alias, e.g. pluracon-workers
  targetId: string;
  tenantId: string;
  projectId: string;
  projectKey: string;
  manifestHash: string;
  scopeHash: string;
  targetBaselineHash: string;
  packagePlanHash: string;
  bindings: Array<{
    handle: string;
    kind: BindingKind;
    providerKey: string;
    revisionHash: string;
    artifactHash: string;
  }>;
  buildArtifactHashes: Record<string, string>;
  receiptHash: string;
}
```

Canonical JSON sorting and path normalization are normative. Receipts exclude raw `config_json`, raw provider revisions, cloud IDs, secrets, tokens, upload JWTs, storage prefixes, and volatile timestamps. Legacy receipt v2 remains only for the existing GitHub path.

### 7.3 Compiled bundle and mandatory review source

Add `public.project_bundles` with restrictive references to project, target, and receipt:

| Field | Contract |
|---|---|
| `id`, `tenant_id`, `project_id`, `target_id`, `receipt_id` | Core identity and exact compilation association |
| `storage_prefix`, `review_source_prefix` | Opaque Core-derived internal prefixes; never exposed in DTOs |
| `bundle_hash` | Core-computed SHA-256 over sorted compiled relative paths and bytes |
| `source_hash` | Core-computed SHA-256 over the canonical review-source archive |
| `manifest_hash`, `receipt_hash` | Recomputed/checked against the persisted receipt |
| `build_manifest_hash`, `build_manifest_jsonb` | Screened producer attestation; not proof of build execution |
| `worker_entry_path` | Normalized entry module such as `worker.mjs` |
| `worker_byte_size`, `asset_file_count`, `asset_byte_size`, `source_byte_size` | Bounded limits checked before persistence |
| `producer_kind`, `external_ref` | Audit metadata only; never authorization |
| `created_by`, `created_at` | Actor and immutable creation timestamp |

#### Upload validation

- Bundle upload is multipart with `receiptId`, `idempotencyKey`, `buildManifest`, `bundle.zip` (Worker + assets), and `review-source.zip` (source + exact Core-issued inputs). The read-only `specy.bindings.json` travels **only at the root of `review-source.zip`**, never as a separate multipart field; `pluracon-workers` does not require it in `bundle.zip`.
- Core loads the persisted receipt and verifies tenant, project, target, manifest hash, scope, and receipt hash. Unknown or fabricated receipts return `409 receipt_mismatch`.
- The review source must contain the exact Core-issued root manifest and `.specy/generated/*` inputs. Core recomputes their hashes against Receipt v3. This is a narrow exception for verified Core-issued files, not permission to smuggle executable configuration.
- Normalize paths; reject `..`, absolute paths, backslash ambiguity, symlinks, null/control bytes, duplicate normalized paths, excessive nesting, oversized archives, and compression bombs.
- Hard-reject `wrangler.*`, `.env`, `.env.*`, `.dev.vars`, `.git/**`, `node_modules/**`, `.specy/cli/**`, credential stores, workflows, private keys, credentialed URLs, and known token canaries. Fail closed; never silently strip files.

**Memory and archive limits (normative maximums):** registrations may publish lower limits but cannot exceed these without a new threat review.

| Limit | Maximum |
|---|---:|
| Total multipart request, including both ZIPs and metadata | 40 MiB |
| Compressed size of `bundle.zip` or `review-source.zip`, each | 16 MiB |
| Uncompressed size of either archive | 32 MiB |
| Individual file size | 8 MiB |
| Files per archive | 5,000 |
| Compression ratio | 20:1 |
| Build manifest/other metadata | 1 MiB |

Core and the CLI read these limits from discovery and reject oversize input before persistence. Core streams archive entries **one file at a time**, hashes incrementally, and never buffers both complete ZIPs, a complete uncompressed archive, or the uncompressed file tree in memory. Per-file buffering is capped at 8 MiB; compression-ratio, file-count, compressed/uncompressed-size, and total-request checks abort zip bombs and oversized frontends before R2/Postgres writes. Storage readback is also streamed. These bounds are designed to keep memory predictably below the Worker's 128 MiB ceiling; larger inputs require a separately reviewed upload profile, not a silent limit increase.

- Core computes `source_hash` and `bundle_hash` itself and verifies storage readback before inserting the row. Client-supplied hashes are compared only as attestation/consistency checks.
- The build manifest records at least receipt hash, source hash, generated-input hashes, lockfile hash, fixed build command, and output hash. Core validates its schema and internal consistency but labels it `producer_attestation`, not verified provenance.
- Identical idempotent uploads return the existing row only when every hash and reference matches; otherwise return `409`.

### 7.4 `BindingProvider` contract v2

```ts
export interface ResolvedBuildBinding {
  projectId: string;
  handle: string;
  kind: BindingKind;
  providerKey: string;
  revision: string;                     // Trusted input only; persist/hash only revisionHash
  buildConfig: Record<string, unknown>; // Strict allowlist; no cloud IDs or secrets
}

export interface RuntimeBindingDescriptor {
  handle: string;
  kind: BindingKind;
  providerKey: string;
  bindingPayload: Record<string, unknown>; // Server-only native binding payload
}

export interface CompiledBuildArtifacts {
  generatedFiles?: Record<string, string>;      // Approved .specy/generated/* paths
  packageDependencies?: Record<string, string>; // Exact pins; no ^ or ~
}

export interface BindingProvider<TConfig = Record<string, unknown>> {
  contractVersion: 2;
  // Existing health/description/verification/lifecycle members remain.

  resolveForCompile?(ctx: DeployResolveContext, row: ProjectBindingRow): Promise<ResolvedBuildBinding>;
  compileBuildArtifacts?(resolved: ResolvedBuildBinding, target: BuildTargetContext): Promise<CompiledBuildArtifacts>;
  toRuntimeDescriptor?(resolved: ResolvedBinding): RuntimeBindingDescriptor;
  resolveSecretsForDeploy?(ctx: DeployResolveContext, row: ProjectBindingRow): Promise<Record<string, string>>;

  // Deprecated legacy GitHub/receipt-v2 path only.
  compileArtifacts?(resolved: ResolvedBinding, target: DeployTargetContext): Promise<CompiledBindingArtifacts>;
}
```

Managed v2 compilation requires `resolveForCompile()` and `compileBuildArtifacts()` and must not call full deploy resolution or resolve secrets. Raw revisions never enter receipts, generated files, logs, or DTOs.

### 7.5 `DeployTargetProvider` contract v2

`runBuild()` is intentionally absent from v1. Raw runtime descriptors and secrets are exposed only through a server-only context, never through queue messages, execution input DTOs, receipts, or logs.

```ts
export interface ServerRuntimeBinding {
  descriptor: RuntimeBindingDescriptor;
  secretValues: Record<string, string>;          // Ephemeral server memory only
  secretReferenceVersions: Record<string, string>; // Hash input metadata, never secret values
}

export interface DeployExecuteContext {
  readVerifiedBundle(bundle: ProjectBundleRef): Promise<VerifiedBundleContent>;
  resolveRuntimeBindings(input: {
    executionId: string;
    projectId: string;
    targetId: string;
    expectedRevisionHashes: Readonly<Record<string, string>>;
  }): Promise<ServerRuntimeBinding[]>;
}

export interface VerifiedActorRequest {
  subject: string;
  tenantId: string;
  claims: Readonly<Record<string, unknown>>; // Verified live actor; never raw JWT
  capabilities: ReadonlySet<string>;
}

export interface DeployExecutionRef {
  id: string;
  tenantId: string;
  projectId: string;
  customerSubject: string; // Used only for server-side current support-role rechecks
  generation: number;
  publicTargetKey: string;
  bundleHash: string;
  receiptHash: string;
  targetBaselineHash: string;
}

export interface CandidateExecution extends DeployExecutionRef {
  kind: 'deploy' | 'retry' | 'promote' | 'rollback';
  parentExecutionId?: string;
}

export interface PersistedExecution extends DeployExecutionRef {
  status: 'awaiting_approval' | 'deploying' | 'succeeded' | 'failed' | 'rejected' | 'cancelled' | 'reconciliation_required';
  authorizationPolicyKey: string;
  authorizationValidUntil: string;
  authorizationEvidenceHash: string;
  approvalPolicyKey: string;
}

export interface ApprovalEvidence {
  policyKey: string;
  reviewerId: string;
  note?: string;
  checklistVersion?: string;
  reviewedSourceHash?: string;
  reviewedBundleHash?: string;
  reviewedReceiptHash?: string;
  values: Record<string, unknown>; // Screened against the registered evidence schema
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
  requiredCapabilities: string[];
  requiredClaims: Array<{ name: string; equals?: unknown; contains?: unknown }>;
  uploadLimits: Record<string, number>;
}

export interface DeployTargetProvider {
  contractVersion: 2;
  targetKey: string;                    // Namespaced implementation-provider key
  displayName: string;
  targetConfigSchema: ZodType<Record<string, unknown>>;
  supportedBindingProviders?: string[];
  authorizationPolicyKey: string;
  approvalPolicyKey: string;
  cliProtocolVersion: number;
  capabilities: {
    compile: boolean;
    producerBuild: boolean;
    deploy: boolean;
    syncSecrets: boolean;
    supportsRollbackByVersion?: boolean;
  };
  executionEngine?: {
    binding: string;       // Worker env identifier, e.g. DURABLE_EXECUTION_RUNNER
    purpose: string;       // BIPS purpose, e.g. durable-execution-runner
    kind: 'durable_object' | 'workflow' | 'http_service';
    contractVersion: number; // DeploymentExecutionEngine RPC version
    capabilities: {
      start: boolean;
      get: boolean;
      cancel: boolean;
      reconcile: boolean;
    };
  };

  // Live customer submission; no reviewer identity or approval evidence.
  authorizeSubmission(
    ctx: ProviderCallContext,
    input: { request: VerifiedActorRequest; candidate: CandidateExecution },
  ): Promise<SubmissionDecision>;

  // Live reviewer + persisted customer execution + reviewed evidence.
  // The reviewer is not expected to hold the customer's claims.
  authorizeApproval(
    ctx: ProviderCallContext,
    input: {
      reviewer: VerifiedActorRequest;
      execution: PersistedExecution;
      evidence: ApprovalEvidence;
    },
  ): Promise<ApprovalDecision>;

  // Background runner only: persisted row and server-side role/status ports, no HTTP user.
  authorizeExecution(
    ctx: ProviderCallContext,
    input: { execution: PersistedExecution },
  ): Promise<ExecutionDecision>;

  // Discovery/readiness only; never used to gate read history or mutate state.
  describeReadiness(
    ctx: ProviderCallContext,
    input: { projectId: string; request?: VerifiedActorRequest },
  ): Promise<TargetReadiness>;

  describeTargets(
    ctx: ProviderCallContext,
    rows: ProjectDeployTargetRow[],
  ): Promise<Record<string, DeployTargetDescription>>;

  deploy?(
    ctx: DeployExecuteContext,
    input: {
      executionId: string;
      generation: number;
      target: ProjectDeployTargetRow;
      bundle: ProjectBundleRef; // No storage prefix
      compilationReceipt: CompilationReceiptV3;
      reuseProviderVersionId?: string;       // Derived by Core, never caller-supplied
      expectedRuntimePolicyHash?: string;   // Prior ledger value only
    },
  ): Promise<{
    operationId: string;
    providerVersionId?: string;
    runtimePolicyHash: string;
    status: 'succeeded' | 'failed';
    confirmationLevel: 'upload-accepted' | 'readback-verified' | 'live-verified';
    evidenceRef: string;
    previewUrl?: string;
    safeError?: string;
  }>;

  reconcileExecution?(
    ctx: ProviderCallContext,
    input: {
      executionId: string;
      target: ProjectDeployTargetRow;
      providerOperationId: string | null;
      providerVersionId: string | null;
    },
  ): Promise<{
    resolvedStatus: 'succeeded' | 'failed' | 'still_pending';
    providerOperationId?: string;
    providerVersionId?: string;
    confirmationLevel?: 'readback-verified' | 'live-verified';
    evidenceRef?: string;
    safeReason: string;
  }>;
}
```

Every managed v2 target implements the three distinct lifecycle methods and `describeReadiness()`; unknown policy keys fail registry validation. **Submission** receives the live customer, **approval** receives the live reviewer plus the persisted customer execution/evidence, and **execution** receives only the persisted row and server-side role/status ports. No method is called with an incompatible actor. Discovery uses only `describeReadiness()`; read history/status routes call none of these methods. `capabilities.deploy === true` additionally requires `deploy()`, `reconcileExecution()`, and a compatible `executionEngine` registration whose declared kind, contract version, and start/get/cancel/reconcile capabilities match its actual RPC methods. The provider's `deploy()` and `reconcileExecution()` methods are **step adapters invoked by the registered engine**, not direct entrypoints for Core's dispatcher. Only a server-side `deploy` decision may create outbox work or mutate a provider. The target computes `runtimePolicyHash` from actual runtime descriptors and secret-reference/version metadata, never secret values. Core stores the attested hash for later version-reuse checks.

### 7.6 Execution ledger, atomic policy decisions, and durable outbox

Add `public.project_deploy_executions` and `public.project_deploy_outbox`, plus `project_deploy_targets.last_confirmed_deployed_at`, in working migration `202612290001_trusted_worker_deploy.sql`. Register it after `202612280005_fix_content_scope_trigger_fields.sql` and above the final `202610120001_repair_catalogue_product_aggregate_rpcs.sql` entry when implemented.

#### Execution fields

- Identity: `id`, `tenant_id`, `project_id`, `target_id`, `public_target_key`, `bundle_id`, `receipt_id`.
- Lineage: `execution_kind` (`deploy|retry|promote|rollback`), nullable same-tenant/project `parent_execution_id`, target-scoped unique `idempotency_key`, and `attempt`.
- Pins: `source_hash`, `bundle_hash`, `receipt_hash`, `scope_hash`, `target_baseline_hash`, `runtime_policy_hash`.
- Provider evidence: internal `provider_key`, non-unique `provider_version_id`, unique `provider_operation_id`, `confirmation_level`, `evidence_ref`, sanitized `preview_url`.
- State: `status`, monotonic `generation`, bounded safe `reason`, lifecycle timestamps.
- Authorization evidence: `authorization_policy_key`, `authorization_verified_at`, `authorization_valid_until`, `authorization_evidence_hash`, and audit-only `authorization_session_expires_at`. Raw JWTs and secret claim values are never stored; JWT `exp` never blocks approval or execution.
- Approval policy/evidence: `approval_policy_key` plus policy-dependent reviewer, timestamp, note, checklist version, and reviewed source/bundle/receipt hashes. These fields are mandatory only when the registration requires them.

Statuses are `awaiting_approval`, `deploying`, `succeeded`, `failed`, `rejected`, `cancelled`, and `reconciliation_required`. **There is no `requested` status and no policy-recovery sweep.**

#### Concurrency and atomic submission

- Enable RLS without browser policies. All access/transitions use fixed-`search_path`, service-role-only RPCs; revoke `EXECUTE` from `anon`, `authenticated`, and `public`.
- A partial unique index permits at most one row per target in **`awaiting_approval`, `deploying`, or `reconciliation_required`**.
- Submission performs all policy work **before** its single Postgres transaction:
  1. Core authenticates the live customer and loads the candidate bundle/target/baseline and exactly one operation selector (§7.7).
  2. Core's generic claim/capability engine and the provider's `authorizeSubmission()` evaluate the live customer request and any required current support-role port. The decision includes `authorizationValidUntil` from the registered review window, not JWT `exp`.
  3. `awaiting_approval` inserts directly into `awaiting_approval` with no outbox row. `deploy` inserts directly into `deploying` **and inserts outbox in the same transaction**. `deny` returns `403`/`409`, writes only a screened security-audit event, and creates no execution or outbox row.
  4. The transaction rechecks idempotency, target baseline, bundle/receipt hashes, and the authorization-evidence version before insertion.
- A crash before that transaction leaves no execution row; retrying with the same idempotency key is safe. There is no intermediate row to recover and no scheduled policy reevaluation.

#### Atomic approval

- Approval loads the persisted execution and calls `authorizeApproval()` **before** its transaction with the live reviewer, persisted customer execution, and reviewed evidence. The reviewer is never expected to hold the customer's claims.
- A `deploy` decision increments `generation`, transitions `awaiting_approval → deploying`, and inserts outbox in one transaction after rechecking status, generation, reviewed hashes, target/binding baselines, `authorization_valid_until`, and any required current-role result. `still_pending` and `deny` cause no mutation. A crash before the transaction leaves the row awaiting approval and the reviewer can retry safely.
- For the provider registering `pluracon-workers`, this method verifies the registered super-admin reviewer, exact source/bundle/receipt hashes, checklist/note, the 72-hour request window, the customer’s current Supabase `public.user_roles` support assignment, and live binding revisions. Hash mismatch returns `409 stale-review`; binding drift returns `409 stale-bindings`; target drift returns `409 target-drift`; expired/revoked authorization returns the errors in §7.1.
- `awaiting_approval → rejected | cancelled` is available only when the registration defines those actions. `deploying → succeeded | failed | reconciliation_required`; cancel during `deploying` conservatively enters `reconciliation_required`. `reconciliation_required → succeeded | failed` requires the registered reviewer and independent provider readback.
- Retry, promotion, and rollback use the same atomic submission flow with fresh authorization evidence and a fresh review window. Retry increments `attempt`; promotion/rollback start at attempt 1 with a parent execution. `reconciliation_required` never retries automatically.
- Terminal rows are immutable. Cancel/reject/reconciliation transitions increment `generation`; stale completions become no-ops.
- `succeeded` requires current generation, all evidence required by the registration, non-null version/operation/runtime-policy/evidence fields, and `confirmation_level IN ('readback-verified','live-verified')`. It updates `last_confirmed_deployed_at` in the same Postgres transaction.
- Version/deployment IDs are attached through generation-fenced non-success RPCs as soon as known; attaching an ID is not success confirmation.
- Project preflight/finalization blocks deletion while receipts, bundles, or executions exist. History uses `ON DELETE RESTRICT`.

#### Outbox, dispatcher, and composable execution engines

- Outbox rows contain only `executionId` and `generation`, never bundle bytes, storage prefixes, runtime descriptors, secrets, tokens, raw JWTs, or bearer grants.
- Core's engine-agnostic dispatcher loads the persisted execution and calls the target's `authorizeExecution()` with **no HTTP user**. Only a current `deploy` decision permits dispatch; `reconcile` enters reconciliation and `deny` stops safely.
- The dispatcher resolves the execution's public alias to its registered `executionEngine.binding` and invokes `startExecution()` through the versioned `DeploymentExecutionEngine` RPC. Core never calls PluraDash's `deploy()` method or engine internals directly; the registered engine invokes the provider's step adapters.
- Engines report checkpoints through Core's generation-fenced checkpoint/confirmation RPCs. Use per-message `msg.ack()` / `msg.retry()` only after durable ledger transitions. Outbox rows carry a five-minute `lease_expires_at`: publishing starts a lease, dispatch renews it as `processing`, and expired published/processing rows become eligible for recovery. A scheduled sweep recovers committed **outbox** rows whose publish failed and crashed consumers; it is not a submission-policy recovery job. Duplicate starts remain idempotent by `executionId:generation`.
- Automatic retry is allowed only before the first provider mutation. After a version/deployment attempt, a lost response or timeout enters `reconciliation_required`; subsequent work uses attached IDs and independent readback, never a blind duplicate upload.
- Direct provider execution inside an approval or execution HTTP request is **not** an allowed alternative for any target.

#### Composable execution-engine binding contract

**Ownership boundary:** Core owns the generic engine RPC/checkpoint schemas, outbox and audit ledger, public-alias→engine-binding resolution, per-environment provisioning/teardown, generation fences, and atomic confirmation. The provider owns its binding intent, engine implementation and state machine, provider step adapters, retry/reconciliation behavior, token intent, engine contract version, capabilities, readiness, and trust topology. Core's generated registry wires the provider's exports and configuration; Core source contains no provider engine-class implementation and nobody manually edits generated Wrangler sections.

**Reference engine:** PluraDash registers a **Cloudflare Workflow**, not a Durable Object, with these distinct names:

- public target alias: `pluracon-workers`
- BIPS purpose: `durable-execution-runner`
- Worker env binding: `DURABLE_EXECUTION_RUNNER`
- provider Workflow class: `PluraconDeploymentWorkflow`
- engine RPC contract: `specy.deploy-execution-engine/v1`

The Workflow instance ID is `executionId:generation`, and it starts only after approval. Other providers may register DO or HTTP engines implementing the same RPC; Core does not require Workflow and the CLI remains engine-agnostic.

```ts
export interface ExecutionStart {
  executionId: string;
  generation: number;
  publicTargetKey: string;
  bundleRef: string;          // Opaque Core-issued reference; no public storage prefix
  receiptHash: string;
  targetBaselineHash: string;
  idempotencyKey: string;
  requestValidUntil: string;
}

export interface EngineReceipt {
  engineExecutionId: string;
  status: 'accepted' | 'running' | 'awaiting_reconciliation' | 'succeeded' | 'failed';
  providerVersionId?: string;
  providerOperationId?: string;
  safeReason?: string;
}

export interface DeploymentExecutionEngine {
  contractVersion: 1;
  startExecution(input: ExecutionStart): Promise<EngineReceipt>;
  getExecution(input: { executionId: string; generation: number }): Promise<EngineReceipt>;
  cancelExecution(input: { executionId: string; generation: number; reason: string }): Promise<EngineReceipt>;
  reconcileExecution(input: { executionId: string; generation: number }): Promise<EngineReceipt>;
}
```

`ExecutionStart` contains no raw JWT, tenant secret, cloud credential, or runtime binding payload. The engine resolves the opaque bundle reference and provider resources through its approved server-side ports. Duplicate queue deliveries call `startExecution()` with the same `executionId:generation`; the engine returns the existing receipt instead of starting a second instance. A stale generation is a no-op.

**Checkpoint contract:** every external response produces a screened checkpoint containing `executionId`, `generation`, `stepKey`, `stepAttempt`, `status`, optional `providerVersionId`, `providerOperationId`, `runtimePolicyHash`, `evidenceRef`, `confirmationLevel`, and `safeReason`. Core's checkpoint sink validates generation, step ordering, and idempotency before persisting it. Final confirmation is a separate generation-fenced Core RPC; an engine receipt alone never marks an execution succeeded.

**Reference Workflow steps:**

1. Prepare outside step results: recheck persisted execution, generation, request deadline, current account/target status, bindings, and bundle hash. Adapters, credentials, and prepared context never become step results.
2. Resolve the Worker and checkpoint the read/create result.
3. In one mutation callback, upload missing assets, create the immutable version, checkpoint `providerVersionId` **before** activation, create the explicit deployment, and checkpoint `providerOperationId` **before** readback. Asset JWTs and raw bindings remain local to the callback; only version/deployment IDs are returned.
4. In one readback/confirmation callback, read the version, deployment, latest-active allocation, and required triggers, then submit screened evidence to Core's atomic confirmation RPC. Only the safe engine receipt is returned.

Grouping sensitive intermediates inside callbacks prevents asset JWTs, secret values, raw binding payloads, adapter instances, and checkpoint clients from being serialized into Workflow step state.

Retries are allowed only for safe pre-mutation work and readback. Durable steps do not make external mutations exactly once: an ambiguous version/deployment response moves to `awaiting_reconciliation` / `reconciliation_required`, never an automatic duplicate upload. Workflow state is disposable coordination state; Postgres remains the permanent audit record. If a provider chooses a DO instead, one object per `tenantId/projectId/publicTargetKey` may hold the target lease while short-lived queue activities perform the steps—the DO still must not become the audit database or run unbounded work.

**Required binding tooling:** current BIPS has no `workflows` intent kind. Before implementation, extend the intent schema, types, validator, resolver, generator, provisioner/ledger, teardown, tests, and documentation to support `workflows` entries with `binding`, `class_name`, `purpose`, `scope`, `contractVersion`, and `capabilities`, plus generated Workflow class exports and the Wrangler `workflows` block. Same-Worker exports may be generated from the provider registry; cross-Worker `script_name`/service-binding wiring is a separate trust-topology decision for Trustless v2. A DO alternative needs analogous export/migration/`script_name` support—the current DO intent's `name`/`class_name` alone is insufficient. Discovery exposes only engine `kind`, RPC `contractVersion`, and capabilities, never class names, script names, or internal binding mappings.

The engine binding is **BIPS control-plane infrastructure**, not a `public.project_bindings` row or a new customer `BindingKind`. Provider uninstall/teardown is blocked while executions are active; alias removal follows confirmed draining, and audit history remains restrict-delete. Workflow/DO retention and namespace deletion require a separate approved retention policy. If the generated class is bundled into the Core Worker, the existing same-isolate risk remains; Workflow does not isolate credentials. Strict isolation requires a separate engine Worker, scoped resource access, and signed execution grants.

### 7.7 Provider registration, discovery, and generic API surface

#### Provider-registered aliases; generic Core mechanism

Core owns the **mechanism**, not commercial target definitions. A provider manifest supplies its public alias, namespaced implementation provider, capabilities, and policy configuration. The following is illustrative **PluraDash registration data**, not Core source:

```ts
{
  publicAlias: 'pluracon-workers',
  providerKey: '<namespaced implementation provider>',
  contractVersion: 2,
  cliProtocolVersion: 1,
  capabilities: { compile: true, producerBuild: true, deploy: true },
  executionEngine: {
    kind: 'workflow',
    binding: 'DURABLE_EXECUTION_RUNNER',
    purpose: 'durable-execution-runner',
    class_name: 'PluraconDeploymentWorkflow',
    contractVersion: 1,
    capabilities: { start: true, get: true, cancel: true, reconcile: true },
  },
  authorization: {
    policyKey: 'support-customer-v1',
    requiredClaims: [{ name: 'user_roles', contains: 'support' }],
    requiredCapabilities: ['projects.deploy'],
    reviewWindowSeconds: 259200, // 72 hours, independent of JWT exp
    recheck: 'supabase-user-roles-support',
  },
  approval: {
    policyKey: 'super-admin-hash-review-v1',
    required: true,
    reviewer: { role: 'super-admin', audience: 'specy-console', rootOnly: true },
    hashBoundReview: true,
  },
}
```

- **Registration transport:** no new hook target is introduced. PluraDash declares a `deployTargetAliases` array in `plugin.json` and implements the provider through the existing `bindings.deployTargets` hook. Core setup/registry validation matches each alias to the contributed provider key, verifies owner/collision/policy schemas, and generates discovery metadata; generated files are never edited manually. Before implementation, the `deployTargetAliases` manifest contract and extended `bindings.deployTargets` context must be added to `specs/plugins/development.md` and the existing hook entry in `specs/agents/plugin-hooks.md`.
- Core's generic alias registry records the registering provider/owner and enforces alias uniqueness, versioning, and collision rejection. A public alias is not a hook target or implementation-provider key, so kebab-case aliases such as `pluracon-workers` do not relax the separate `core.*` / `<pluginId>.*` provider-namespace lint. Aliases cannot shadow another provider's registration.
- Core source and migrations contain no `pluracon-workers`, `support-customer-v1`, `super-admin-hash-review-v1`, vendor review checklist, or PluraDash SQL/SDK. Static boundary tests enforce this. The generic claim/capability engine and hash-bound approval ledger/RPCs evaluate only the registered data and invoke the provider lifecycle methods in §7.5.
- Project target rows, receipts, and executions pin `public_target_key` and `target_baseline_hash`; the internal provider mapping remains server-side. Changing a mapping, policy, or baseline creates a new registration version and causes `409 target-drift`, not a silent in-place change.
- Additional providers register through the same versioned manifest/API contract with explicit capabilities, authorization/approval policies, review window, status-recheck mode, and trust topology. Community editions can register their own providers without Core code changes or CLI changes. New hooks or APIs must be added to the authoritative hook/API documentation when implemented.

#### Discovery DTO and read access

`GET /api/projects/:projectId/deploy-targets/available` requires only baseline `projects.read` or audited super-admin tenant scope. It calls the provider's `describeReadiness()` for safe metadata; it does not call submission/approval/execution authorization and does not filter audit history by deployment policy.

The DTO contains `targetKey`, `displayName`, `contractVersion`, `cliProtocolVersion`, `capabilities`, required claims/capabilities, approval-policy summary, review window and recheck mode, upload limits, engine `kind`/RPC `contractVersion`/capabilities, `readiness` (`ready`, `configuration-required`, `incompatible`, or `denied`), safe requirement/reason messages, optional configured `targetId`, and `targetBaselineHash`. Internal engine class names, script names, and binding mappings remain server-side. Readiness and policy fields are informational for CLI display/compatibility checks only. Mutation routes re-evaluate them server-side.

**Read rule:** bundle/execution list and detail routes below require only `projects.read` or audited super-admin tenant scope. They never require the customer `support` claim or `projects.deploy`. Super-admin cross-tenant reads still use the existing audited, time-boxed tenant-access mechanism; global role alone grants no implicit tenant access.

| Method & route | Authorization | Behavior |
|---|---|---|
| `GET /api/projects` | Authenticated current-workspace session | Returns active projects only in the caller’s current workspace through the existing authorized project service; used by CLI project selection and never expanded to a cross-tenant admin listing. |
| `GET /api/projects/:projectId/deploy-targets/available` | `projects.read` or audited super-admin tenant scope | Returns public aliases, readiness, requirements, upload limits, and policy summaries through `describeReadiness()`. Never returns internal provider keys, raw target configs, cloud IDs, or secrets. |
| `PUT /api/projects/:projectId/deploy-targets/:publicTargetKey` | Root + `projects.resources.manage` + selected registration's **configuration** policy | Creates or reconfigures a project target. Body: `{ targetConfig, expectedBaselineHash?, idempotencyKey }`. The provider validates its Zod/config schema and configuration policy; Core stores public alias/baseline and returns `200`/`201` with safe readiness. This resolves `configuration-required`; raw configs/secrets are never returned. |
| `POST /api/projects/:projectId/deploy` | Root + `projects.deploy` + selected registration's submission policy | Existing compile-only route; validates public alias/baseline and persists Receipt v3 with `mode: 'compile'`, `cliProtocolVersion`, `receiptId`, generated contents, and canonical read-only manifest. Resolves zero secrets. Legacy v2 behavior remains compatible. |
| `POST /api/projects/:projectId/bundles` | Root + `projects.deploy` + bundle target's submission policy | Accepts the bounded, streamed multipart ZIP profile in §7.3/§7.8; validates alias/receipt/baseline, exact compile inputs, review source, compiled bundle, limits, and canaries; returns `201 { bundleId, bundleHash, sourceHash, receiptHash }`. |
| `GET /api/projects/:projectId/bundles` | `projects.read` or audited super-admin tenant scope only | Paginated safe metadata; no deployment-policy or customer-claim gate; never exposes storage prefixes or review-source contents. |
| `POST /api/projects/:projectId/deploy-executions` | Root + `projects.deploy` + selected registration's submission policy | Accepts exactly one operation selector below, calls `authorizeSubmission()` before one transaction, and inserts directly into `awaiting_approval` or `deploying` + outbox. Returns `202` with the inserted status; denial creates no execution/outbox. |
| `GET /api/projects/:projectId/deploy-executions` | `projects.read` or audited super-admin tenant scope only | Paginated safe execution history with public alias and policy status; no deployment-policy filter. |
| `GET /api/projects/:projectId/deploy-executions/:executionId` | `projects.read` or audited super-admin tenant scope only | Tenant/project-checked safe status, kind, attempt, hashes, approval state, provider IDs, confirmation level, `lastMergeAt`, and `lastConfirmedDeployedAt`; no deployment-policy gate. |
| `POST /api/projects/:projectId/deploy-executions/:executionId/cancel` | Requester with `projects.deploy` + target submission policy, or registered reviewer | Cancels where the registration permits; cancel during `deploying` enters reconciliation with a generation fence. |
| `POST /api/projects/:projectId/deploy-executions/:executionId/retry` | Root + `projects.deploy` + selected registration's submission policy | Body: `{ idempotencyKey }`. Runs fresh `authorizeSubmission()` and inserts a linked retry directly into its policy-derived state with `attempt + 1` and a fresh review window. |
| `GET /api/deploy-executions/:executionId/review/:artifactKind` | Reviewer required by the execution's registered approval policy | Audited, short-lived review access to source archive, compiled manifest/bundle, build attestation, or safe receipt. Never exposes internal storage prefixes. |
| `POST /api/deploy-executions/:executionId/approve` | Reviewer required by the registered approval policy | Body contains the registered `ApprovalEvidence`. Calls `authorizeApproval()` with the live reviewer and persisted execution before one transaction. Only `deploy` transitions to `deploying` + outbox; returns `202`. |
| `POST /api/deploy-executions/:executionId/reject` | Reviewer required by the registered approval policy | Body contains a mandatory screened reason; invokes the registered rejection policy and transitions `awaiting_approval → rejected` where supported. |
| `POST /api/deploy-executions/:executionId/reconcile` | Reviewer required by the registered approval policy | Independently reads the provider and resolves `reconciliation_required`; ambiguous identity remains pending/manual. |

For the provider registering `pluracon-workers`, the reviewer rule in these generic routes is its registered composite super-admin guard. The reviewer needs no customer `support` claim. Additional providers use the same generic routes with their own registered reviewer/evidence schemas; no target-specific approval logic is hardcoded in Core or exposed as a customer CLI command.

#### Execution selectors, promotion, and rollback

`POST /api/projects/:projectId/deploy-executions` accepts **exactly one** of these forms:

```ts
// Fresh deployment from an uploaded, target-specific bundle
{ bundleId: string, idempotencyKey: string }

// Promotion from a prior confirmed execution; targetKey is optional and only valid here
{ promoteFromExecutionId: string, targetKey?: string, idempotencyKey: string }

// Rollback to a prior confirmed execution on the same public target
{ rollbackToExecutionId: string, idempotencyKey: string }
```

- Supplying zero or multiple selectors, or `targetKey` with `bundleId`/`rollbackToExecutionId`, returns `422`. Core derives the public alias, internal provider, bundle, receipt, and any provider-version reference server-side; callers never supply them directly.
- Promotion requires a prior `succeeded` execution in the same project and a compatible bundle/build profile. Omitting `targetKey` promotes on the source target. A different destination is allowed only when both registrations explicitly support it; Core creates a new target-specific Receipt v3 and rechecks authorization/baseline. No caller-supplied provider version is accepted.
- Rollback requires a prior `succeeded` execution on the same public target. Default behavior reuploads the prior reviewed bundle with currently approved bindings. Fast retained-version activation additionally requires target capability, retention, compatible resources, and matching `runtimePolicyHash`; every activation receives a new provider deployment ID.
- Promotion and rollback create `execution_kind = 'promote'|'rollback'`, `attempt = 1`, and `parent_execution_id` pointing to the source execution. They receive fresh authorization evidence/review windows and follow the destination target's approval policy; `pluracon-workers` normally inserts them directly into `awaiting_approval`.
- The CLI exposes these as `specy promote --from-execution <id> [--target <public-alias>]` and `specy rollback --to-execution <id>` (§7.8). CLI compatibility checks are advisory; Core remains authoritative.

There is **no public internal-confirmation endpoint**. The trusted server orchestrator validates screened provider evidence and invokes the generation-fenced Core confirmation RPC directly. Signed execution grants are not used in the `pluracon-workers` v1 path.

Safe DTOs exclude internal provider mappings, target configs, raw binding configs/revisions, cloud IDs, storage prefixes, tokens, secret refs/values, credentialed URLs, raw vendor responses/errors, and cross-tenant data.

### 7.8 Producer CLI — delivery, workflow, and authentication

There is no producer CLI in the current Core repository. Following the existing `n8n-nodes-specy` convention, the CLI implementation belongs in **`plugins/specy-cli/` as a gitignored satellite repository with its own `.git`**. That checkout and its upstream URL are not present in this workspace and must be supplied by the owner. The `plugins/` location is only a workspace convention: the CLI is **not a Specy plugin**, not a Cloudflare Worker, and not part of the customer bundle.

**Repository boundary:** like the n8n package, the CLI satellite owns its TypeScript source, `package.json`/bin entry, tsconfig, tests, release workflow, README, license, `.gitignore`/`.npmignore`, and change records. It has no `PluginDefinition`, hooks, plugin registry entries, migrations, or binding intents, and it does not use Core's plugin install/uninstall scripts or generated registries. It imports no Core source and speaks to Core through public HTTP APIs only. Core owns the public deploy-target/API schemas, authorization policy contracts, `cliProtocolVersion` negotiation, and canonical hash test vectors; cross-repository contract tests pin those public releases without shared source or workspace links. Protocol changes use explicit version compatibility checks, never automatic CLI updates.

#### Delivery and version compatibility

- The `plugins/specy-cli/` satellite repository publishes **`@specy/cli`** directly to the owner-approved npm registry with npm provenance, a pinned Node.js 22 runtime requirement, minimal dependencies, and no `preinstall`/`install`/`postinstall` scripts. As with the n8n community package, consumers install the npm package directly; Core does not publish it and does not install it through the plugin registry. The tarball contains compiled JavaScript and type declarations, not workspace links or TypeScript source execution.
- Customers install it as a project development dependency and invoke its `specy` bin; global installation is not required:

  ```bash
  npm install --save-dev @specy/cli@<approved-version>
  npx specy --version
  ```

- CI pins the exact version and installs with scripts disabled. Auto-update and remote executable downloads are prohibited. The CLI and each target exchange a `cliProtocolVersion` (`pluracon-workers` uses `1`); unsupported CLI/target protocol combinations fail before compilation or upload. The CLI version and negotiated protocol version are recorded in the build attestation.
- The package contains **no Cloudflare token, Supabase service-role key, tenant secret, or deployment approval authority**. Supply-chain tests install the packed artifact on Windows, macOS, and Linux rather than relying on a workspace link.

#### First-time auth-server configuration — community edition and dev-server

The CLI stores non-secret connection configuration in a user-level OS configuration directory, never in the project, review source, or bundle. On the first `specy auth login` without saved configuration, it prompts for the Specy API URL and an **optional auth issuer URL**. The same settings can be written non-interactively:

```bash
# Hosted/default discovery:
specy auth configure --api-url https://specy.example.com

# Community edition with a custom auth issuer:
specy auth configure --api-url https://specy.example.com \
  --auth-issuer https://auth.example.com/auth/v1

# Local dev-server (loopback HTTP is the only HTTP exception):
specy auth configure --api-url http://localhost:8787 \
  --auth-issuer http://localhost:54321/auth/v1

specy auth login
```

- `--auth-issuer` accepts the installation's **full auth issuer base URL**, not a bare public suffix such as `.com`. The CLI normalizes and validates the URL, rejects credentials/query/fragment components, and shows an actionable error for ambiguous values. `SPECY_API_URL` and `SPECY_AUTH_ISSUER` provide CI equivalents; explicit flags override saved configuration. The pre-release CLI has no misleading TLD-named alias.
- When the optional value is omitted, the CLI uses the Worker's protected-resource discovery. When supplied, the custom issuer must exactly match an `authorization_servers`/issuer entry advertised by that Worker and trusted by Core. A CLI setting cannot make Core accept a different issuer or bypass signature, audience, claim, or target-policy checks.
- Remote API and auth-server origins require HTTPS. `http://localhost`, `http://127.0.0.1`, and `http://[::1]` with an explicit port are allowed for both URLs on the dev-server. Other plaintext HTTP origins are rejected.
- Saved configuration contains only `apiUrl`, optional `authIssuer`, client ID, and protocol metadata—never access/refresh tokens or PATs. `auth logout` removes credentials but preserves connection configuration unless `--purge-config` is explicit.
- Community/dev servers must publish compatible OAuth and protected-resource metadata and mint the claims required by each target. `pluracon-workers` still requires its paying-customer `support` claim; using a community auth server does not bypass that target policy.

#### Interactive authentication — OAuth 2.1 + PKCE

`specy auth login --api-url <specy-worker-url> [--auth-issuer <auth-issuer-base-url>]` is the interactive option:

1. By default, the CLI discovers the authorization server through the Worker's RFC 9728 `/.well-known/oauth-protected-resource` metadata and the issuer's authorization-server metadata. With the optional community/dev setting, it uses the configured issuer only after confirming the exact metadata/issuer match above. Token/authorize endpoints are not hardcoded.
2. It uses the registered first-party CLI client or dynamic client registration supported by that issuer, generates a random `state` and PKCE S256 verifier/challenge, and opens the system browser. The exact loopback redirect URI must be registered with the issuer before this command is enabled.
3. The loopback listener validates the exact redirect URI and `state`, then exchanges the authorization code plus verifier at the token endpoint. Password grant, client secrets, authorization codes in logs, and tokens in query strings are prohibited.
4. Access tokens remain in memory and are refreshed before `exp`. Refresh tokens and the client registration are stored only in the operating system credential store (macOS Keychain, Windows Credential Manager, or Linux Secret Service). If no supported secure store is available, login fails with actionable instructions rather than silently writing a plaintext token file.
5. `specy auth logout` removes local credentials and revokes the refresh token where supported. Tokens are never written to the review source, compiled bundle, build manifest, receipt, or logs.

#### CI authentication — existing Specy PAT

For non-interactive CI, an eligible user creates an existing `spc_…` PAT in Specy and injects it through a CI secret using `SPECY_TOKEN` or standard input. Command-line token arguments and token query parameters are not accepted.

1. The CLI calls `POST /api/tokens/session` with the PAT and receives a short-lived user JWT. It keeps that JWT only in memory for the run; the PAT is not persisted in the project or build metadata.
2. The exchanged JWT must independently satisfy the same baseline root audience and membership checks as an interactive login. Mutations additionally require `projects.deploy` and the selected target's submission policy; for `pluracon-workers`, that includes verified Supabase `user_roles` containing `support`. History/watch requires only `projects.read` or audited super-admin tenant scope, not the customer claim or deployment policy. A PAT neither mints nor repairs a missing claim. PAT exchange always goes through the Specy Worker; a custom OAuth issuer setting does not replace this server-side exchange.
3. Missing/invalid authentication returns `401` and starts reauthentication only for interactive mode. A missing claim/capability required for the attempted mutation or read returns `403`; CI does not retry it blindly. JWT expiry after submission does not invalidate the pending request's separate review window.

#### Where authorization is enforced

**The CLI is not the authorization boundary.** It may read JWT `exp` to refresh a token, but it never decides that a user is eligible. Every compile, upload, execution, retry, and status request is authorized by Core:

1. Core verifies the JWT through its trusted-issuer verification path (Supabase Auth in current Core, or the explicitly configured compatible community/dev issuer) and exchanges a PAT for a genuine user session where applicable.
2. Core checks signature/issuer/expiry, non-legacy `specy-console` audience, `sub_tenant_id IS NULL`, active root membership in the exact tenant, and the exact project capability: `projects.deploy` for compile/upload/execute/retry and `projects.read` for history/watch. The complete CLI workflow therefore requires both capabilities; target configuration additionally requires `projects.resources.manage`.
3. For mutations, Core invokes the selected registration's submission policy. The `pluracon-workers` registration independently requires verified `user_roles` containing `support`; top-level booleans and client-supplied flags do not satisfy it. Additional providers enforce their own registered policies. Read history/status stops after the baseline `projects.read` or audited super-admin check and never invokes deployment policy.
4. For mutations, Core derives the tenant/project/public alias from the URL and persisted rows, then revalidates target baseline, receipt, bundle, binding, and idempotency state. Approval is likewise decided by provider-server code through `authorizeApproval()`; the queue uses `authorizeExecution()` with no HTTP user. No customer CLI command can approve, reject, reconcile, or bypass either stage.

#### Commands and end-to-end artifact flow

```bash
# Interactive once; CI uses SPECY_TOKEN or token stdin instead.
# First run prompts for API URL and optional auth issuer URL.
specy auth login --api-url https://specy.example.com

# Discover, configure, and check public targets:
specy deploy-targets list --project <project-uuid>
specy deploy-targets configure --project <project-uuid> --target pluracon-workers --config <target-config.json>
specy deploy-targets check --project <project-uuid> --target pluracon-workers

# Individual, resumable steps:
specy compile --project <project-uuid> --target pluracon-workers
specy build --project <project-uuid> --receipt <receipt-uuid>
specy upload-bundle --project <project-uuid> --receipt <receipt-uuid>
specy request-deploy --project <project-uuid> --bundle <bundle-uuid> --idempotency-key <key>
specy promote --project <project-uuid> --from-execution <execution-uuid> --idempotency-key <key>
specy rollback --project <project-uuid> --to-execution <execution-uuid> --idempotency-key <key>
specy deployments watch --project <project-uuid> --execution <execution-uuid>

# Optional wrapper around discovery/check plus the same steps.
specy deploy --project <project-uuid> --target pluracon-workers
```

`deploy-targets list` retrieves `GET /api/projects/:projectId/deploy-targets/available`. `deploy-targets configure` calls `PUT /api/projects/:projectId/deploy-targets/:publicTargetKey` with a JSON `targetConfig`, optional `expectedBaselineHash`, and an idempotency key; only non-secret configuration and approved secret references are accepted, never raw secrets. `deploy-targets check` selects an exact public alias and checks local Node/CLI protocol compatibility against the server's contract version, protocol version, capabilities, readiness, required claims/capabilities, approval-policy summary, and upload limits. It prints requirements such as Node 22 and, for `pluracon-workers`, customer claim plus hash-bound super-admin review. These checks never constitute authorization.

`project list` and `project configure` use `GET /api/projects` to retrieve active projects in the current workspace. The optional Clack TUI selects a project and saves its `projectId` locally for later commands; explicit `--project` overrides it for one invocation without overwriting the saved selection. Missing projects open the selector only in interactive shells, while non-TTY/CI shells receive flag instructions. The same TUI selects among multiple compatible targets and confirms deploy/rollback/cancel, with `--yes` bypass. Flags remain authoritative and no TUI path bypasses server authorization.

`compile` and `deploy` refresh discovery before writing or building. `--target` may be omitted only when exactly one ready, compatible, authorized target exists; multiple candidates require an explicit choice. `request-deploy` refreshes discovery again and compares the public target key and `targetBaselineHash` with the bundle/receipt. A changed or newly incompatible target stops with `409 target-drift` and requires a fresh compile. Cached discovery is used only for display, never as proof of authorization.

1. **`compile`** refreshes and checks available targets, then calls `POST /api/projects/:projectId/deploy` with the selected public alias. It validates `cliProtocolVersion`, receipt ID/hash, target baseline, and every returned path before atomically writing only `compilerOwnedPaths`: `.specy/generated/*`, the **read-only Core-generated** `specy.bindings.json`, and non-secret package pins. Developers must not edit that manifest; local edits fail the later hash check. Path traversal, absolute paths, symlinks, and writes outside the project are rejected. Local metadata goes to `.specy/cli/compile.json`, which is excluded from uploads. Existing source files outside compiler-owned paths are never overwritten.
2. **`build`** loads the persisted local receipt and verifies Node 22 and the exact dependency plan. If the lockfile already satisfies it, the CLI runs `npm ci --ignore-scripts`. If not, it stops unless `--update-lockfile` was explicit; that flag runs `npm install --package-lock-only --ignore-scripts`, then repeats `npm ci --ignore-scripts`. It finally runs only the target-fixed `npm run build`; no arbitrary `--command` option exists. This remains trusted-producer local execution, not a sandbox.
3. The build child process receives an **allowlisted environment** containing OS necessities and compiler-approved non-secret constants only. Specy OAuth/PAT credentials, Cloudflare credentials, refresh tokens, and tenant secrets are not inherited. The CLI verifies the target-declared `worker.mjs` and asset outputs, then computes canonical source, lockfile, generated-input, and bundle hashes using Core-published test vectors.
4. **`upload-bundle`** preflights the discovered archive limits, then creates `bundle.zip` (Worker + assets) and `review-source.zip` (source plus exact Core-issued generated inputs). The read-only `specy.bindings.json` is included **only at the review-source root**, not as a separate multipart field and not required in `bundle.zip`. It sends both ZIPs with `receiptId`, `idempotencyKey`, and `buildManifest`, staying within the 40 MiB total request, 16 MiB compressed/32 MiB uncompressed per-archive, 8 MiB per-file, 5,000-file, and 20:1 compression-ratio limits in §7.3. Local `.specy/cli/**`, credential stores, `.env*`, `node_modules`, `.git`, Wrangler files, and workflows are excluded and then rejected server-side if present. The build manifest records CLI/protocol versions, receipt/source/generated-input/lockfile/output hashes, and the fixed build command; it remains an attestation, not build proof.
5. **`request-deploy`** refreshes target discovery and verifies the public alias/baseline before sending only `bundleId` and an idempotency key that is fresh for a new logical request and reused only when retrying that same request. Core derives the public alias, internal provider, and receipt from the bundle, calls `authorizeSubmission()` before one transaction, and returns `202` with the directly inserted status. For `pluracon-workers`, the normal result is `awaiting_approval`. The CLI has made no Cloudflare call and cannot transition the execution to `deploying`.
6. **`promote` / `rollback`** call the same execution-creation route with `promoteFromExecutionId` (optionally plus a compatible destination `targetKey`) or `rollbackToExecutionId`, respectively, and a fresh idempotency key. The CLI checks the prior execution's public alias/build compatibility through discovery, but Core derives and validates the bundle, receipt, target, and any version reference. Both operations start at attempt 1 with a parent and follow the destination target's fresh authorization/approval policy.
7. **`deployments watch`** polls the safe execution GET route with bounded backoff and displays the execution target's public alias and server-defined approval policy. For `pluracon-workers`, `awaiting_approval` is displayed as **super-admin approval required**, not failure. Exit code 0 is returned only for `succeeded`; failed/rejected/cancelled/reconciliation states are nonzero. A client timeout never cancels or retries the server execution; the user resumes with the execution ID. Upload/request retries reuse the same idempotency key and never blindly repeat a provider mutation.

### 7.9 `pluracon-workers` Standard Workers provider

Register PluraDash's `pluracon-workers` alias to its namespaced implementation provider through Core's generic alias registry and wire the Phase-0 adapter only after the discovery, lifecycle-policy, approval, and runner contracts exist:

1. **Pre-deploy verification:** recheck approved execution, generation, current target authorization/approval evidence, bundle readback hash, receipt, public target baseline, and every live binding revision hash. Drift returns `409 stale-bindings` or `409 target-drift` before mutation.
2. **Server-side assembly:** derive script name from `(tenantId, projectId, environment)` inside the target provider. Build only schema-supported native D1/R2/plain-text/secret bindings in memory. Compute `runtimePolicyHash` from descriptors and secret-reference/version metadata, never values.
3. **Worker and assets:** get/create the Worker resource; create an assets upload session when needed; upload only missing buckets; keep session/completion JWTs out of logs and persistence.
4. **Immutable version:** use the selected JSON/beta `POST /accounts/{accountId}/workers/workers/{workerId}/versions` adapter with base64 modules, bindings, compatibility, assets, and supported annotations. Persist `provider_version_id` through a non-success generation-fenced RPC before activation.
5. **Explicit deployment:** call `POST /accounts/{accountId}/workers/scripts/{scriptName}/deployments` with 100% allocation to that version. Persist `provider_operation_id` immediately.
6. **Active readback:** read deployment by ID, version by ID, and the deployment list to prove the same deployment is latest/active with the exact version and percentage. Verify routes/triggers independently when claiming `live-verified`.
7. **Atomic confirmation:** return only screened evidence to the Core orchestrator, which invokes the confirmation RPC. Core marks `succeeded` and updates `last_confirmed_deployed_at` atomically.
8. **Uncertain outcome:** attach known IDs where possible; otherwise use documented list endpoints plus verified hashes/annotations during reconciliation. Ambiguous identity remains `still_pending`; never blindly reupload.

Do not use immediate multipart `PUT /workers/scripts/{scriptName}` for the managed path because it collapses version creation and deployment activation. The documented multipart version endpoint remains a fallback only if the beta JSON API fails staging/schema requirements.

Track active Worker count against current account limits and check version retention before fast rollback. Default rollback reuploads the prior approved bundle with currently approved bindings and fresh approval. Fast retained-version activation additionally requires target support, retention, compatible resources, matching `runtimePolicyHash`, and a new approved execution/deployment ID.

### 7.10 Legacy coexistence and cutover

- Registry v2 explicitly negotiates legacy v1 and managed v2 providers; missing methods fail closed for managed execution.
- Existing `compileArtifacts()`, receipt v2, `compileForPush({ syncSecrets: true })`, GitHub `check_run` gating, and production merge behavior remain legacy compatibility surface.
- New direct-target compile calls are side-effect free and resolve no secrets.
- `markDeployTargetDeployed()` gains no new callers. `last_deployed_at` remains legacy `lastMergeAt`; `lastDeployedAt` remains a deprecated DTO alias during migration.
- DTO consumers in `adminBindings.ts`, `projectTypes.ts`, `VerwaltungBindings.tsx`, `adminBindingsService.ts`, and PluraDash `InspectorDrawer.tsx` are explicitly in scope.
- Existing repositories opt into the provider-registered `pluracon-workers` alias explicitly. Core's generic registry resolves its namespaced implementation provider server-side. No repository, webhook, target, or history is automatically rewritten or deleted.

## 8. Security and compatibility invariants

| # | Invariant | Enforcement |
|---|---|---|
| **DT-1** | Core deploy/bundle/execution modules contain no vendor SDK calls, shell execution, `pluradash.*` SQL, commercial target aliases, or target-specific claim/review policy constants | Generic hook/registration mechanisms only; static tests reject `pluracon-workers`, `support-customer-v1`, `super-admin-hash-review-v1`, and vendor policy logic in Core source/migrations; binary storage through Core's storage port |
| **DT-2** | `pluracon-workers` requires user capability and the verified Supabase support-role claim; other targets enforce their own explicit policies | For `pluracon-workers`: root console/PAT + `projects.deploy` + verified `user_roles` containing `support`; a top-level boolean is not a substitute and the customer claim does not satisfy composite super-admin review |
| **DT-3** | No `pluracon-workers` artifact reaches Cloudflare without hash-bound super-admin approval | Submission inserts directly into `awaiting_approval`; exact reviewed hashes/checklist/note and a target `deploy` decision are required before outbox creation |
| **DT-4** | Tokens, tenant secrets, and asset JWTs never enter artifacts, receipts, outbox messages, logs, or DTOs | Secretless compile, server-only runtime context, canary scans, recursive redaction |
| **DT-5** | Customers cannot choose bindings, cloud IDs, storage prefixes, or Worker script names | Core-generated manifest/glue and server-derived runtime configuration |
| **DT-6** | Receipt and attestation claims are not overstated | Persisted receipt validates compile inputs; build manifest is labeled attestation; mandatory source/artifact review and explicit local-build limitation |
| **DT-7** | Binding, target-baseline, or artifact drift fails closed | Receipt/discovery checks at compile/upload/execution; live revision checks at approval and before mutation; `409 target-drift` / `409 stale-bindings` / `409 stale-review` |
| **DT-8** | Approval races and stale completions cannot deploy older artifacts | One non-terminal row per target in `awaiting_approval`, `deploying`, or `reconciliation_required`; monotonic generation-fenced RPCs |
| **DT-9** | Async dispatch is durable and idempotent | Transactional outbox, dedicated per-message ack/retry consumer, scheduled recovery, no direct approval-request deployment |
| **DT-10** | Uncertain provider outcomes never cause blind duplicate mutation | `reconciliation_required` holds the target slot; attached IDs and independent readback precede any further action |
| **DT-11** | `last_confirmed_deployed_at` reflects active readback only | Atomic confirmation with version/operation/runtime-policy/evidence fields; merge evidence remains separate |
| **DT-12** | Audit history cannot be silently erased | Restrict-delete references, immutable terminal rows, linked retry/promote/rollback rows, project-delete guards |
| **DT-13** | `pluracon-workers` same-isolate risk is explicit and time-bounded; other targets declare their topology | Owner sign-off, least-privilege token, no isolation claims; separate-isolate/secret brokering required for untrusted v2 |
| **DT-14** | Legacy compile/deploy behavior does not regress | V1/v2 registry tests, receipt-v2 compatibility, GitHub non-regression suite, explicit reversible cutover |
| **DT-15** | Deployment claims match Cloudflare's propagation model | Active-list readback, independent trigger checks, optional live version signal, version-skew tests; no HTTP-200-only success |
| **DT-16** | Frontend bundle budget is respected | Re-measure before lazy German review/status UI; enforce the owner-approved 4,100,000-byte total test and unchanged eager/lazy ceilings |
| **DT-17** | Public target discovery never replaces server-side policy or namespace ownership | Core provides only the generic alias registry; providers register aliases/policies and namespaced implementations; CLI only lists/checks; unknown policies and target drift fail closed |

## 9. Implementation phases and exit gates

### Entry gate — owner approval

Before Phase 1, record approval of D1–D10, especially:

- the generic Core alias registry and the provider-manifest registration of `pluracon-workers`, its namespaced provider, and additional targets;
- the provider-registered `pluracon-workers` Supabase `user_roles` claim containing `support`, 72-hour request review window, current Supabase support-role recheck, and separation from JWT `exp` and composite super-admin review;
- distinct submission/approval/execution lifecycle inputs, read-only auditor/super-admin access, and target-defined authorization/approval policies that CLI discovery never enforces or bypasses;
- generic target-configuration, promotion/rollback, read-only manifest, and bounded streaming-upload contracts;
- community/dev auth-server metadata, optional first-time CLI issuer configuration, and loopback-only HTTP exceptions;
- mandatory review-source upload and the exact `pluracon-workers` super-admin review checklist;
- explicit acceptance that local-build provenance is attested/reviewed, not reproducibly verified;
- same-isolate credential risk and least-privilege token scopes;
- the composable `DeploymentExecutionEngine` RPC/checkpoint contract, PluraDash's reference Cloudflare Workflow engine, required BIPS `workflows` intent/export tooling, target-drift behavior, and minimum `readback-verified` success level;
- beta Workers API production stability decision and multipart fallback criteria.

If any gate is rejected, do not silently fall back to a top-level `support` boolean, metadata-only approval, direct execution, or untrusted uploads.

### Phase 1 — Core schema, target registry, auth, contract v2 & runtime unification

**Core + target providers**

- Add and register the additive migration for receipts, bundles, executions, outbox, restrictive FKs, the active-target index, RPCs, public target/baseline and generic authorization-evidence fields, and `last_confirmed_deployed_at`.
- Update project-delete preflight/finalizer and the required deployment-state taxonomy/test when the migration is implemented.
- Implement Core's **generic** public-alias registry, declarative claim/capability engine, generic hash-bound approval ledger/RPCs, and safe discovery DTO while preserving namespaced implementation-provider validation. Do not define `pluracon-workers`, `support-customer-v1`, `super-admin-hash-review-v1`, or any target-specific policy in Core source or migrations.
- Implement `authorizeSubmission()`, `authorizeApproval()`, `authorizeExecution()`, and `describeReadiness()` with distinct typed callers and fail-closed policy validation. Provider registrations supply target-specific claim/review policies; prove that a reviewer needs no customer claim and a queue runner needs no HTTP user.
- Define the generic `DeploymentExecutionEngine` RPC and checkpoint schemas, engine-agnostic alias→binding resolution, and the BIPS `workflows` intent/export contract. Core supplies mechanisms only; provider manifests supply engine implementations and metadata.
- Support community/dev issuer signature verification, metadata, and exact trusted-issuer matching, including registered loopback development origins; a CLI-supplied auth-server origin cannot override Core trust.
- Add non-breaking provider registry v1/v2 negotiation and fail-closed capability validation.
- Implement secretless `resolveForCompile()` / `compileBuildArtifacts()` and server-only runtime resolution.
- Implement canonical Receipt v3 and persisted receipt issuance with public target key and baseline.
- Unify D1/R2 on one externally consumable `@specy/edge-runtime` `0.3.x` release using the existing approved registry; no new mirror.

**Exit:** migration applies twice on disposable Postgres; RLS/service-role denial and delete-protection tests pass; static tests prove Core contains no target aliases/policy constants; provider-registration/namespace and discovery-redaction tests pass; distinct submission/approval/execution caller tests and fake-target `awaiting_approval`/`deploy`/`deny` routing pass; provider-fixture valid/missing/malformed/expired `user_roles` claim, absent `support`, top-level-boolean rejection, 72-hour request-window/current-role recheck, and root/capability tests pass; auditor/super-admin read access works without the customer claim; community/dev issuer-metadata tests, contract and legacy receipt-v2 tests, raw-cloud-ID canaries, and a clean external lockfile/`npm ci` test with mixed D1+R2 pass.

### Phase 2 — Discovery, bundle/review-source APIs, execution workflow & durable runner

**Core**

- Implement `GET /api/projects/:projectId/deploy-targets/available`, compile-response extensions, bundle/source intake, hash/readback verification, build-attestation validation, and canary scans.
- Implement direct policy-derived execution insertion (no `requested` state or policy-recovery cron), create/list/get/cancel/retry, target configuration via `PUT /api/projects/:projectId/deploy-targets/:publicTargetKey`, promotion/rollback selectors, and generic approval-action dispatch with target-server decisions.
- Implement bounded streaming bundle/source intake and read-only manifest verification; keep read history/status on `projects.read` or audited super-admin tenant scope only.
- Implement transactional outbox and the engine-agnostic dispatcher with crash recovery against fake targets and fake Workflow/DO/HTTP engines before Phase 3 wires the real provider.

**Exit:** discovery/redaction, provider-registration/namespace boundaries, public alias/baseline and `409 target-drift`, target configuration, promotion/rollback selectors, receipt/reference validation, idempotency, one-non-terminal concurrency, stale-review, stale-generation, direct-insert approval/outbox atomicity, archive-limit/streaming, duplicate delivery, outbox crash recovery, and no-blind-retry tests pass. Fake targets with different authorization/approval policies prove that CLI flags cannot override server decisions; fake Workflow/DO/HTTP engines prove RPC composability, duplicate-start idempotency, stale-generation no-ops, and checkpoint ordering; auditor/super-admin read access works without the customer claim; no real Cloudflare mutation is required or performed in this phase.

### Phase 3 — Wire `pluracon-workers` and confirmation

**PluraDash (`pluracon-workers` provider) + Core runner**

- PluraDash's manifest registers the public `pluracon-workers` alias, its namespaced implementation provider, `support-customer-v1` authorization, `super-admin-hash-review-v1` approval, 72-hour review window, and existing Supabase support-role recheck through Core's generic registry; add the `SS_PLURADASH_WORKERS_TOKEN` plugin intent with reviewed least-privilege scopes.
- Register the `DURABLE_EXECUTION_RUNNER` **Cloudflare Workflow binding** and provider-owned `PluraconDeploymentWorkflow` class through the new BIPS `workflows` intent/export machinery. Use instance ID `executionId:generation` and implement the generic engine RPC/checkpoints.
- Implement those decisions and the Workflow state machine in the PluraDash repository, not in Core.
- Wrap the Phase-0 adapter as Workflow step adapters with server-only bundle/runtime resolution, evidence persistence, active readback, reconciliation, and runtime-policy hashing.
- Add sanitized Worker-count/capacity metrics and structured operational logging.

**Exit:** discovery returns the public `pluracon-workers` alias, engine kind `workflow`, RPC contract version, and accurate policy/readiness metadata without class names, script names, internal mappings, or configs; BIPS generation produces the Workflow binding/export/config without manual Wrangler edits; mocked end-to-end tests prove no Cloudflare call before a target-server `deploy` decision, duplicate `executionId:generation` starts return the existing receipt, version/deployment IDs checkpoint in order, and stale generations no-op; Assets → Version → Deployment → active readback → atomic confirmation; lost responses enter reconciliation; an expired request window or revoked/unavailable current Supabase support role before first mutation blocks deployment; no secrets/tokens appear in messages, logs, receipts, or DTOs. No production enablement yet.

### Phase 4 — Producer CLI, review UI & execution status

**Core + target providers + separate CLI repository**

- In the `plugins/specy-cli/` satellite repository, implement and publish the versioned `@specy/cli` npm artifact with the exact delivery, first-time optional `--auth-issuer` configuration, OAuth+PKCE/PAT, token-storage, target discovery/configuration/check, promotion/rollback commands, protocol, bounded archive, and environment-scrubbing contract in §7.8. Use the n8n package structure: own `.git`, `package.json`, tsconfig, tests, README, license, ignore files, and release workflow. Core publishes public protocol schemas and canonical hash test vectors; the CLI repository pins them and records its own implementation change record. No workspace links, Core-internal imports, plugin hooks, or plugin registry installation.
- The CLI repository adds its own user/operator documentation and release notes. Core adds the integration contract as `specs/agents/producer-cli.md`, registers it in `specs/agents/README.md`, and records the satellite path plus owner-supplied upstream URL, mirroring `specs/agents/n8n-integration.md`. Include community/dev auth configuration and target-discovery examples. Record package publication only after registry confirmation; the satellite checkout, external documentation, and upstream URL do not currently exist in this workspace.
- PluraDash adds its audited `pluracon-workers` review-artifact access and lazy German approval queue showing exact source/bundle/receipt hashes, binding/target drift, checklist, note, approve/reject, and reconciliation. Core exposes only the generic review/approval routes; the provider UI consumes them and target-server code makes the decision, not the customer CLI. Additional providers own their registered reviewer UI/actions.
- Add safe execution status/history with public target keys, engine kind/RPC contract version, and distinct `lastMergeAt` / `lastConfirmedDeployedAt` DTOs with compatibility aliases; never expose engine class names, script names, or internal binding mappings.
- Free measured frontend headroom before adding UI.

**Exit:** satellite-repository CI, local `npm run dev:api` smoke tests, and Core public-contract tests pass; packed CLI artifacts install and run on Windows/macOS/Linux with Node 22 and scripts disabled; first-run prompt/save and flag/env precedence work; default discovery, custom community HTTPS issuer, and loopback dev HTTP issuer tests pass, while issuer mismatch and non-loopback plaintext HTTP are rejected; OAuth registered redirect, state, PKCE S256, secure-store, and refresh tests pass; PAT exchange and missing/false/expired claim tests pass; target list/check, explicit selection among multiple targets, protocol/capability checks, and compile/request target-drift tests pass; `user_roles` claim-source and reviewer separation, path traversal, lockfile mismatch, child-environment scrubbing, token redaction, archive hash, idempotency/resume, and protocol-mismatch tests pass; the CLI exposes no approve/reject/reconcile command and cannot override a fake target's server decision; review-hash mismatch, accessible German UI, legacy DTO, lazy-chunk, and frontend-budget tests pass.

### Phase 5 — Live staging proof and production canary

Run disposable staging across **two tenants, two projects, and D1 + R2 + secret bindings**:

1. Discover available targets and verify compile inputs, public target baseline, and Receipt v3; prove unknown/fabricated receipts, modified Core-generated inputs, and target-baseline drift are rejected.
2. For `pluracon-workers`, verify missing/malformed/expired `user_roles` claims, absent `support`, top-level-only booleans, and sub-tenant tokens are denied; prove the verified support claim cannot replace composite super-admin approval.
3. Install the packed `@specy/cli` artifact externally; test first-time default, community HTTPS, and loopback dev auth-server configuration; run `deploy-targets list/check` and the complete compile → local build → ZIP upload flow with both interactive OAuth and CI PAT authentication. Verify hashes, readback, forbidden files, canaries, child-environment scrubbing, and idempotency.
4. Prove no provider mutation while `awaiting_approval`; inspect exact review artifacts; test target-server approve/reject/cancel decisions and stale-review/hash/target drift. Verify that a customer JWT expiring after submission does not block a timely approval while the current Supabase support-role assignment remains valid.
5. Approve `pluracon-workers` through its super-admin UI (not the customer CLI) and verify durable dispatch, asset deduplication, version/deployment IDs, active-list readback, atomic timestamp, native bindings, and zero Specy runtime roundtrips.
6. Exercise duplicate delivery, consumer crash, request-window expiry and current support-role revocation before mutation, timeout/lost response, reconciliation, retry, promotion, rollback, retained-version expiry, binding changes, target changes, and asset version skew.
7. Run legacy GitHub compile/merge non-regression and complete a production canary plus rollback rehearsal before broader opt-in.

**Exit:** all positive, negative, concurrency, recovery, isolation, routing, retention, version-skew, legacy, and live-provider tests pass with real evidence. Only then may end-to-end deployment be declared complete.

## 10. Required test matrix

| Scenario | Required assertion |
|---|---|
| Valid `pluracon-workers` customer | Root console/PAT + exact `projects.deploy` + verified Supabase `user_roles` containing `support` succeeds for mutations; PAT gains no extra authority. History/watch requires only `projects.read` and a valid session, not the customer claim |
| Public target registry and discovery | A provider manifest registers `pluracon-workers` while implementation providers remain namespaced; Core contains no target alias/policy constants; namespace lint passes; DTOs contain capabilities/readiness/policy summaries but no internal mapping, raw config, cloud IDs, or secrets |
| Core vendor/policy boundary | Static tests reject `pluracon-workers`, `support-customer-v1`, `super-admin-hash-review-v1`, vendor review logic, PluraDash SQL, and vendor SDK calls in Core source/migrations; generic alias/policy/approval mechanisms still work with provider fixtures |
| Lifecycle caller separation | `authorizeSubmission()` receives the live customer, `authorizeApproval()` receives a super-admin reviewer without the customer claim plus persisted execution/evidence, and `authorizeExecution()` receives only the persisted row; discovery/read routes call none of them |
| Target discovery and drift | `deploy-targets list/check` reports requirements and compatibility; multiple targets require explicit selection; compile and request refresh discovery; changed baseline/policy returns `409 target-drift` before mutation |
| Target configuration API | `PUT /api/projects/:projectId/deploy-targets/:publicTargetKey` enforces `projects.resources.manage` plus the registered configuration policy, validates provider Zod config and expected baseline, resolves `configuration-required`, and never returns raw config/secrets |
| Target-specific authorization and approval | Fake targets with different policies insert directly into `awaiting_approval`, `deploying` + outbox, or deny without an execution row through distinct submission/approval/execution methods; CLI flags cannot override them; unknown policies fail closed |
| Composable execution engines | Fake Workflow, DO, and HTTP engines satisfy the same RPC without Core class imports or manual Wrangler edits; alias→binding resolution and discovery expose only kind/contract version/capabilities; incompatible contracts fail closed |
| Reference Workflow idempotency and checkpoints | Instance ID is `executionId:generation`; duplicate starts return the existing receipt; stale generations no-op; version ID checkpoints before activation and operation ID before readback; ambiguous mutations reconcile instead of repeating |
| BIPS Workflow tooling | `workflows` intent validation, generated class export/Wrangler block, provisioning/ledger/teardown, and documentation tests pass; no manual generated-config edits and no `public.project_bindings` runner row |
| CLI package delivery | The `plugins/specy-cli/` satellite has its own `.git`, package, tests, license, and releases; it has no plugin hooks/registry/migrations/bindings and imports no Core source. Its packed `@specy/cli` artifact installs directly from npm without Core workspace links or lifecycle scripts on Node 22 across Windows/macOS/Linux; auto-update is absent and protocol mismatch fails closed |
| CLI first-time auth configuration | First-run prompt and `auth configure` save optional `--auth-issuer` / `SPECY_AUTH_ISSUER` with correct flag/env precedence; default discovery, community HTTPS, and loopback dev HTTP work; bare suffixes, issuer mismatch, and non-loopback plaintext HTTP are rejected; no tokens enter config and no TLD-named flag remains |
| CLI interactive OAuth | Default or verified custom-issuer discovery, registered client/loopback redirect, random state, PKCE S256, exact callback validation, secure OS token storage, and refresh work; tokens never appear in logs or artifacts |
| CLI CI PAT | PAT arrives via CI secret/stdin, exchanges through `/api/tokens/session`, inherits the user's claim/capabilities, and is absent from build-child environment, ZIPs, manifests, and logs |
| CLI command flow | Compile discovers/checks targets and writes only validated compiler-owned paths; lockfile mismatch is explicit; build command is fixed; upload uses bounded bundle/review-source ZIPs; `pluracon-workers` request inserts directly into `awaiting_approval`; watch cannot approve and resumes safely after client timeout |
| Target configuration and promotion/rollback CLI | `deploy-targets configure` calls the PUT configuration route; `promote` sends `promoteFromExecutionId` with optional compatible `targetKey`; `rollback` sends `rollbackToExecutionId`; exactly one selector is enforced and Core derives bundle/receipt/provider references |
| Missing/malformed `user_roles`, absent `support`, or top-level-only boolean at submission | Direct-target compile, target configuration where required, upload, and execution/retry return `403`; no execution/outbox is created |
| Read-only auditor and super-admin | `projects.read` without `projects.deploy` or the customer claim can list/get bundles and executions; audited super-admin tenant scope can do the same; mutation routes remain denied |
| JWT expiry versus request validity | A customer JWT expires after submission but approval within the registered 72-hour window succeeds while the current Supabase support-role assignment is valid; approval/runner reject only an expired request window or revoked/unavailable role lookup, never the old JWT `exp` |
| `pluracon-workers` claim-source and reviewer separation | Top-level `claims.support === true` without `user_roles` containing `support` returns `403` on customer routes; `user_roles` containing `support` without composite super-admin returns `403` on approve/reject/reconcile routes |
| Authorization review-window and revocation semantics | Approval/runner enforce `authorization_valid_until` and recheck the existing Supabase `public.user_roles` support assignment; `authorization_session_expires_at` is audit-only; approval does not extend the request window |
| Sub-tenant/SSO or cross-tenant caller | Denied without foreign metadata or artifact disclosure |
| Core-issued compile and manifest direction | Canonical read-only `specy.bindings.json`, glue, and persisted Receipt v3 match Postgres; zero secrets, raw revisions, or cloud IDs; developer-edited manifests fail hash validation |
| Unknown/fabricated/mismatched receipt | Bundle upload returns `409 receipt_mismatch` before storage |
| Modified Core-generated input | Review-source hash comparison fails before persistence; the manifest is accepted only at the `review-source.zip` root, not as a separate multipart field |
| Build-manifest inconsistency | Attestation hash/command/input mismatch is rejected; successful validation is never labeled reproducible proof |
| Bundle/source intake | Valid artifacts hash and read back; unsafe paths, forbidden files, oversized archives, and canaries are rejected before persistence |
| ZIP memory limits and streaming | Total request >40 MiB, either ZIP >16 MiB compressed or >32 MiB uncompressed, any file >8 MiB, >5,000 files, ratio >20:1, or metadata >1 MiB is rejected before R2/Postgres; entries stream one at a time without whole-archive/tree buffering |
| No `requested` state or policy-recovery cron | Migration/status checks contain no `requested`; submission inserts directly into its final policy-derived state; a crash before the transaction leaves no row and same-key retry is safe; only outbox publish/crash recovery remains |
| `pluracon-workers` manual approval gate | Submission inserts directly into `awaiting_approval`, and outbox/Cloudflare remain untouched until `authorizeApproval()` accepts the registered composite super-admin reviewer and exact evidence |
| Metadata-only or stale review | Missing checklist/note or changed source/bundle/receipt hash returns `409 stale-review`; no transition or mutation |
| Approval-time binding drift | Returns `409 stale-bindings` before Cloudflare mutation; fresh compile/bundle/execution required |
| Target definition or baseline drift | Discovery/compile/request/approval/pre-mutation checks return `409 target-drift`; no silent provider remapping or policy change |
| Concurrent pending executions | One non-terminal row per target in `awaiting_approval`, `deploying`, or `reconciliation_required`; competing create/approve operations cannot bypass the index/RPC |
| Confirmed Standard Workers deploy | Assets deduplicate; version and deployment IDs persist in order; active list matches; success and timestamp commit atomically |
| HTTP 200 without active readback | Remains unconfirmed; `last_confirmed_deployed_at` unchanged |
| Lost response/timeout after mutation | Enters `reconciliation_required`, holds the slot, and never blindly repeats upload/deployment |
| Queue duplicate/crash/outbox publish failure | Per-message ack/retry and scheduled recovery produce one logical transition |
| Cancel/reject/retry | Correct target-policy terminal/state transitions, mandatory reason where required, generation fence, and retry inserts directly into its fresh policy-derived state with incremented attempt and a new review window |
| Promotion and rollback semantics | Exactly one selector is required; prior execution is `succeeded`; source/destination compatibility is proven; bundle/receipt/target are server-derived; kind is promote/rollback with attempt 1 and parent; fresh authorization/approval applies |
| Rollback/version reuse | Fresh approval and deployment ID; retained version, resources, and runtime policy must match or reupload is required |
| Project deletion with history | Blocked; receipt/bundle/execution evidence is never cascade-deleted |
| Same-isolate secret hygiene | Token/secrets/runtime descriptors never appear in queue payloads, logs, receipts, safe errors, or DTOs |
| Legacy coexistence and frontend budget | Receipt-v2 GitHub flows remain green; DTO aliases work; frontend stays within the explicit 4,100,000-byte total ceiling and unchanged chunk ceilings |
| Live customer Worker | Assets/auth/tenant/D1/R2/secret behavior and active version are verified with zero Specy runtime roundtrips |

## 11. Rollout, rollback, observability, and future extensions

- **Observability:** emit structured metrics for target-policy denials, discovery/check failures, review/approval latency, bundle/source sizes, binding/target drift, queue retries, deployment duration, asset deduplication, readback failures, reconciliation age, Worker capacity, version retention, and canary rejections. Never log secrets, tokens, upload JWTs, raw revisions, storage prefixes, or unredacted vendor bodies.
- **Rollback:** for `pluracon-workers`, default to a new approved `rollback` execution from a prior reviewed bundle with currently approved bindings. Fast exact-version activation is separate and conditional. Other targets define their own rollback policy. Never rewrite or delete history.
- **Propagation/version skew:** rollout and rollback are not globally atomic. In-flight requests may finish on the old version and older HTML may request assets from another version; test and monitor this explicitly.
- **Reconciliation:** uncertain outcomes remain visible and block automatic retry until independent provider readback resolves them.
- **Additional targets:** register each public alias, namespaced provider, capability set, authorization/approval policy, review window/status-recheck mode, and trust topology explicitly through the provider manifest. CLI discovery and checking must work without target-specific code changes.
- **Future Trustless v2:** before untrusted/free/agent producers use `pluracon-workers` or a similarly trusted target, add reproducible server-side builds, sandboxing, separate-isolate deployment, scoped resource brokering, and replay-protected grants. Add WfP only with its own provider registration, namespace routing, credential, correlation, readback, retention, and rollback design.
- **Future PluraPi:** may become a producer only after its own scoped identity, verified customer authorization, source-review, and approval flow are approved. `producer_kind: 'agent'` grants nothing by itself.

## 12. Definition of done and references

### Definition of done

- Core issues and persists secretless compile inputs and Receipt v3, and exposes only generic alias registration/discovery; providers register `pluracon-workers` and its policies without target constants in Core.
- The separate CLI satellite supports first-time default/community/dev `--auth-issuer` configuration, target configuration/discovery/check, and promotion/rollback without holding authorization authority.
- Submission/approval/execution lifecycle inputs are distinct; request validity is independent of JWT `exp`; read history/status remains available to auditors and authorized super-admins; no `requested` state or policy-recovery cron exists.
- Multipart/ZIP processing enforces explicit size/ratio/count caps and streams entries within the Worker memory budget.
- Authorized producers upload hash-verified compiled bundles and mandatory review-source archives; attestations are not misrepresented as reproducible proof.
- For `pluracon-workers`, the verified paying-customer `support` claim and target-server, hash-bound super-admin approval are mandatory before any Cloudflare mutation; other targets enforce their own registered policies.
- A provider-defined reference Cloudflare Workflow deploys through Assets → immutable Version → explicit Deployment → active readback using `executionId:generation` idempotency and ordered checkpoints; other engine kinds can satisfy the same RPC without blind retries.
- BIPS `workflows` intent/export/provisioning/teardown tooling is generated and tested; Core contains no provider engine class and no manual Wrangler edits or project-resource runner binding exist.
- Core records confirmation and `last_confirmed_deployed_at` atomically; uncertain outcomes reconcile explicitly.
- Source/artifact review, same-isolate risk, routing, propagation, retention, and version-skew limitations are documented and tested honestly.
- Legacy cutover remains reversible and future trustless providers have explicit—not assumed—compatibility evidence.

### References

**Cloudflare**

- [Workers Static Assets — Direct Upload API](https://developers.cloudflare.com/workers/static-assets/direct-upload/)
- [Workers Versions and Deployments](https://developers.cloudflare.com/workers/versions-and-deployments/)
- [Deployment management](https://developers.cloudflare.com/workers/versions-and-deployments/deployment-management/)
- [Rollbacks and binding/retention limits](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)
- [Version skew and static assets](https://developers.cloudflare.com/workers/versions-and-deployments/version-skew/)
- [Version metadata binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/version-metadata/)
- [Workers platform limits](https://developers.cloudflare.com/workers/platform/limits/)
- [Workers roles and permissions](https://developers.cloudflare.com/workers/authorization/workers/)
- [New Workers API announcement (beta endpoints)](https://developers.cloudflare.com/changelog/post/2025-09-03-new-workers-api/)

**Repository contracts**

- `api/lib/bindingHooks.ts`, `api/lib/deployTargetHooks.ts`, `api/lib/bindingCompiler.ts`, `api/lib/bindingService.ts`
- `api/lib/auth.ts`, `api/lib/bindingValidation.ts`, `api/routes/projects.ts`, `api/routes/adminBindings.ts`, `api/index.ts`
- `migrations/202612260001_project_resource_bindings.sql`, `migrations/202612270001_core_projects_foundation.sql`, `migrations/202612280003_project_content_inventory.sql`, `migrations/202612280005_fix_content_scope_trigger_fields.sql`
- `plugins/pluradash/api/deploy/standardWorkersShared.ts`, `standardWorkersApiAdapter.ts`
- `plugins/pluradash/api/bindings/cfD1Provider.ts`, `cfR2Provider.ts`, `githubAppDeployTarget.ts`
- `scripts/lib/migration-order.mjs`, `tests/frontendBundleBudget.test.mjs`

## 13. Implementation log — Phase-0 adapter spike (2026-12-29)

**Implemented in the separate PluraDash repository:**

- `plugins/pluradash/api/deploy/standardWorkersShared.ts` — adapter DTOs, canonical JSON, Web Crypto hashes, base64, runtime-policy hashing, secret-reference handling, safe evidence projections, and operational error types.
- `plugins/pluradash/api/deploy/standardWorkersApiAdapter.ts` — native-fetch JSON/beta adapter with Worker get/create, asset session/bucket upload, version create/get, deployment create/get/list, active-deployment verification, and high-level orchestration.
- `plugins/pluradash/tests/standardWorkersApiAdapter.test.ts` — 25 mocked contract tests covering success, validation, drift, redaction, hook ordering, and lost-response evidence.
- `plugins/pluradash/specs/standard-workers-direct-deploy.md` and the plugin change record.

**Previously validated:** adapter 25/25; PluraDash suite 83/83; Core suite 955/955; UI suite 32/32; strict adapter TypeScript/ESLint checks; Core production build; direct OpenAPI schema checks for the selected endpoints. These are historical Phase-0 results, not validation of this revised plan.

**Not implemented:**

- No generic public-alias registry/discovery mechanism, provider registration, lifecycle authorization/approval modules, persisted Receipt v3 registry, bundle/review-source storage, execution ledger, outbox, RPCs, or project-delete changes.
- No provider contract-v2 registry migration, edge-runtime unification/publication, or bundle/compile/execution routes in Core. The `plugins/specy-cli/` satellite checkout, its implementation, first-time auth-server configuration, target-discovery commands, releases, and review/approval UI integration are not present or verified in this workspace.
- No provider registration for the `pluracon-workers` alias/policies, `DURABLE_EXECUTION_RUNNER` Workflow binding or `PluraconDeploymentWorkflow` class, BIPS `workflows` intent/export tooling, token intent, reconciliation wiring, or confirmation RPC.
- No live Cloudflare credential, account mutation, staging deployment, trigger verification, or production rollout.
- No build container, separate deployer, signed-grant issuer, or plugin-scoped DB broker—these are intentionally deferred, not partially implemented.

**Next gate:** owner approval of the generic Core alias mechanism and `DeploymentExecutionEngine` RPC, PluraDash's reference Workflow registration and BIPS `workflows` tooling, provider policies, distinct lifecycle callers, 72-hour request validity plus current Supabase support-role recheck, read-access rules, community/dev `--auth-issuer` configuration, source-review/provenance, same-isolate risk, bounded uploads, and durable-engine decisions in §9. Only then begin Phase 1; do not enable the adapter against a live account.

## 14. Implementation log — composable vertical slice (2026-12-29)

**Implemented in Core:**

- `api/lib/deployExecutionEngine.ts` — generic alias registry, engine RPC types, dispatcher, checkpoint validation, and Workflow binding adapter.
- `api/lib/deployExecutionStore.ts` — in-memory and Supabase stores for receipts, bundles, targets, executions, outbox, checkpoints, and engine receipts.
- `api/lib/deployExecutionDispatcher.ts` — engine-agnostic alias resolution, queue handler, leased outbox recovery, and scheduled outbox drain.
- `api/lib/deployCompilation.ts` and the managed branch of `POST /api/projects/:projectId/deploy` — submission authorization, persisted Receipt v3, generated contents, and canonical read-only manifest; legacy compilation remains unchanged.
- `api/routes/deployExecutions.ts` — discovery, target configuration, bounded bundle upload/readback, execution/history, retry/cancel, promotion/rollback, and generic reviewer routes, mounted in `api/index.ts`.
- `api/lib/deployArchiveStream.ts` — bounded streaming multipart/ZIP reader, per-file hashing, deterministic archive hashes, and bundle manifest generation.
- `migrations/202612290001_trusted_worker_deploy.sql`, registered in `scripts/lib/migration-order.mjs` — generic alias/receipt/bundle/execution/outbox/checkpoint/engine-receipt tables and restricted RPCs, with no `requested` state.
- `api/lib/deployTargetConstants.ts` and the annotated constant in `deployTargetHooks.ts` — dependency-free hook identity plus registry-compatible annotation, fixing the generated-registry circular import found by route tests.

**Implemented in BIPS:**

- `scripts/lib/binding-intents.mjs` and `src/types/plugin.ts` — `workflows` intent validation, engine contract/capability metadata, and per-environment name resolution.
- `scripts/lib/plugin-workspace.mjs` — Workflow binding block, generated `api/plugin-workflows.ts`, deploy queue producer/consumer, and deploy-target alias metadata.
- Generated outputs (gitignored): `api/plugin-workflows.ts`, updated plugin metadata/bindings, and `wrangler.jsonc` with `DURABLE_EXECUTION_RUNNER`, `PluraconDeploymentWorkflow`, and `DEPLOY_EXECUTION_QUEUE`.

**Implemented in PluraDash:**

- `api/deploy/pluraconWorkersTarget.ts` — target policy requiring verified `user_roles` containing `support`, 72-hour request window, existing Supabase support-role rechecks, readiness, runtime-binding/revision checks, and provider alias metadata. Top-level booleans do not satisfy the customer gate.
- `api/deploy/pluraconWorkersWorkflow.ts` — `PluraconDeploymentWorkflow` with grouped mutation/readback callbacks so credentials and raw bindings never become step results.
- `plugin.json` and `api/storageHooks.ts` — public alias, Workflow export/binding intent, Workers token intent, and deploy-target hook contribution; no account-status migration is registered.
- `tests/pluraconSupportRole.test.ts` — direct active/revoked/unavailable tests for the existing `public.roles` + `public.user_roles` lookup.
- D1 compilation now pins `@specy/edge-runtime` 0.3.0, matching R2.

**Implemented in the separate CLI satellite:**

- `plugins/specy-cli/` initialized as its own git repository with `@specy/cli` 0.1.0, strict TypeScript, MIT license, README, isolated lockfile, and no Core imports.
- First-run `--auth-issuer` configuration, OAuth+PKCE loopback login, OS-protected refresh-token storage, PAT exchange, target list/configure/check, compile/build/upload, request/promote/rollback/retry/cancel/watch, and combined `deploy`.
- `project list`, `project configure`, and `project current` retrieve current-workspace projects, offer Clack project/target selection and deploy/rollback/cancel confirmations, and save/reuse `projectId` while preserving explicit flags and `--yes` bypass. `@clack/prompts` is an isolated CLI dependency.
- `deploy-targets configure --default` applies provider schema defaults, marks the target as default, automatically supplies the current baseline on reconfiguration, and prefers that default during later selection. Unconfigured targets remain selectable for configuration, and compatibility errors include readiness and Node-version reasons.
- `npm pack --dry-run` and install-from-tarball `specy --help` / `specy --version` smoke tests pass. Nothing was published externally.

**Latest App-topology checkpoint:** 986 Core tests, frontend typecheck, production build, 33 root UI tests, 102 PluraDash tests, 26 CLI tests, migration-order/archive/BIPS tests, **7/7** bundle checks at 4,100,000 bytes, **1/1** Playwright performance test, actual pack plus clean tarball installation/help/version, 32/32 changed-document links, and Vite/Wrangler startup with HTTP 200 root probes. Wrangler accepted the generated Workflow binding and both queues.

**Still gated before calling the plan complete:** disposable-Postgres migration/RPC and live Supabase support-role verification (no local `psql` available), least-privilege Cloudflare tokens and live Workflow staging, real-TTY TUI keyboard/cancel and OS credential-store smoke tests on every supported OS, authenticated disposable-tenant CLI flow, measured frontend headroom and German approval UI, production canary/legacy cutover, and external npm publication. No live migration, Cloudflare mutation, or external publish was performed.
