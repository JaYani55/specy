# Specy Projects, Edge Runtime & Specy CLI — active-development plan

> **Status:** **active development, partially implemented; no production use**
>
> **Decision recorded:** 2026-12-31 — **`@specy/edge-runtime` switches outright to ES256-only; RS256 is not retained as a compatibility path**
>
> **Implementation state:** ES256 code/package migration and Field Notes authenticated acceptance are **implemented and verified**. Versioned artifact/build profiles, canonical distribution, waitlist/full-event operations, and production rollout remain open.
>
> **Manual test:** the verified Field Notes site and a separate one-use invitation are ready. The bearer URL is stored only in the external repository’s gitignored `.specy/cli/MANUAL_TEST.md`.

This is the umbrella status and completion plan for the Projects / Edge Runtime / CLI slice. It covers Core Projects, project resource bindings, managed Edge-DB/R2, the deploy-execution engine, PluraDash producers, `@specy/edge-runtime`, `@specy/cli`, and the external Field Notes development pilot.

The detailed earlier plans remain useful design history. Where their status snapshots differ from this document, this umbrella plan and the newer pilot reports are the current status reference. Nothing in this plan marks the slice as production-ready or authorizes a production rollout.

## 1. Scope and repository boundaries

| Repository / component | Ownership |
|---|---|
| Specy Core | Projects, content scope and grants, resource-binding contracts, compile receipts, runtime configuration, deploy ledger/outbox, public HTTP APIs |
| `packages/edge-runtime` | Customer-Worker D1/R2 authentication, tenant/project pinning, content authorization, read projection, storage operation/prefix policy |
| `plugins/pluradash/` — separate Git repository | D1/R2 providers, generated adapters, App/repository sync, Standard Workers adapter, Workflow deployment and readback |
| `plugins/specy-cli/` — separate Git repository | `@specy/cli` source, package, tests, releases, and its own change records; public HTTP APIs only, no Core imports or plugin hooks |
| External `fieldnotes-dev` repository | Real Astro producer, application-owned D1 community tables, browser OAuth/community flows, end-to-end pilot evidence |

Core remains authoritative for identity, authorization, project scope, schemas, compile inputs, deployment policy, and confirmation. The CLI never approves its own deployment. Generated bindings, Wrangler output, and runtime configuration are compiler-owned; local profiles, credentials, receipts, and environment mappings remain gitignored. No arbitrary SQL endpoint, manual Cloudflare resource binding, hand-maintained deployment `.env`, or direct generated-file edit is an accepted shortcut.

## 2. Deploy-path boundary and controllability

### 2.1 Normative ownership boundary

`pluracon-workers` is one provider-owned deploy path, not a Core runtime constant. Additional paths must reuse Core's generic control plane rather than adding vendor-specific branches to it.

| Concern | Core generic control plane | Individual deploy-path provider |
|---|---|---|
| Identity and policy | Project authentication, workspace/project capabilities, alias registry, baseline references | Target-specific submission, approval, execution, readiness, and reviewer policy |
| Artifact and build | Receipt/source/bundle identity, content hashes, opaque bundle references, review-source envelope | Artifact schema, compile outputs, local/remote build, packaging, upload semantics, and artifact validation |
| Execution | Execution ledger, durable outbox, generation fences, screened checkpoints, atomic confirmation | Engine adapter, provider steps, credentials, runtime mutation, retry/reconciliation, active readback, and rollback |
| Configuration and secrets | Target row, baseline hash, safe discovery DTO, restricted history | Target config schema, provider/environment-scoped credentials, secret resolution, and runtime-binding assembly |
| Lifecycle | Restrict-delete audit history and generic execution states | Independent disable/drain, configuration upgrade, retention, rollback, teardown, and provider UI |

Core generic modules must not acquire public-alias conditionals, Cloudflare/Docker/SSH SDK calls, commercial policy constants, provider credential handling, or vendor-specific review checklists. Provider names may appear in generated registration artifacts; they must not become handwritten Core dispatch logic. `bindings.deployTargets` remains distinct from BIPS `deployment_path`, which concerns installation of the Specy/plugin stack itself.

The execution-engine kind describes **orchestration**, not the customer runtime. A Worker, Workers for Platforms dispatch namespace, or Docker host can all be driven through a suitable Workflow or HTTP orchestrator. Engine RPC version, target contract version, CLI protocol version, artifact-profile version, and target baseline hash are separately versioned concerns.

### 2.2 Required artifact/build profile boundary

The execution ledger is reusable, but the current compile/upload/CLI path is still Worker-specific: it assumes Wrangler-oriented compile outputs, `workerEntryPath`, modules/assets, `npm run build`, and Worker ZIP metadata. DO/HTTP engine kinds currently have type and fake-dispatcher support, not complete production adapters. `appKind: "container"` remains topology metadata, not container deployment support.

Before calling deploy paths interchangeable, target discovery must advertise a versioned **artifact/build profile** containing at least:

- artifact kind and artifact-contract version;
- compile-output profile and compiler-owned file semantics;
- local or remote build profile and build-command contract;
- upload/package profile and provider-specific manifest schema;
- review-source profile and generated-input requirements;
- upload limits and promotion/rollback compatibility rules.

Core retains the generic hash/receipt/review/execution envelope. A versioned artifact adapter owns provider-specific manifest validation; generic upload must not require a Worker entry module for non-Worker artifacts. Worker-manifest generation moves behind the Worker artifact adapter instead of becoming a condition on `pluracon-workers`. Compile outputs similarly become named, typed artifacts rather than assuming every target consumes `wranglerConfig` and npm metadata.

The CLI negotiates this profile explicitly and fails closed on unknown or incompatible profiles. It must never silently fall back to the Worker/npm flow. Promotion and rollback compatibility is evaluated from artifact profile, target capabilities, baselines, and retained-version evidence—not from engine kind alone.

### 2.3 Per-path controllability and trust

Every deploy path must remain independently controllable:

- Its configuration schema, baseline, capabilities, artifact profile, credentials, and readiness can change without reconfiguring another path.
- It can be disabled and drained before upgrade or removal; active executions block provider uninstall, and audit history remains restrict-delete.
- Credentials are scoped to that provider and environment. Raw credentials, SSH keys, registry tokens, asset JWTs, and runtime bindings never enter Core queue messages, receipts, checkpoints, logs, CLI artifacts, or another provider's configuration.
- Its trust topology is explicit and is not inherited from `pluracon-workers`. The current same-isolate risk acceptance is specific to that provider's v1; WfP is not automatically trustless, and a Docker/VPS agent requires separately scoped credentials and host verification.
- Untrusted producers require the separately designed isolation boundary—separate engine Worker, scoped resource brokering, and replay-protected grants—rather than assuming a hook or Workflow provides isolation.

A second provider with a **different artifact/build profile** must prove the boundary end to end with fake/provider-contract tests: independent policy and configuration, no cross-path credential or runtime leakage, no vendor-specific Core branch, compatible discovery/CLI negotiation, independent disable/drain/upgrade behavior, and unchanged `pluracon-workers` regression behavior.

Workers for Platforms may reuse the Worker artifact profile only if its actual upload/readback model fits; dispatch-namespace routing, credentials, correlation, retention, and rollback remain provider-owned. Docker/VPS requires its own profile for OCI image digests or source build contexts, registry/agent authentication, remote build, container readback, retention, and rollback. Neither path may disguise its artifact as `worker.mjs` to bypass the contract.

## 3. Decided authentication direction — ES256-only

### 3.1 Decision (implemented 2026-12-31)

1. **`@specy/edge-runtime` accepts ES256 JWTs only.** The RS256 verification branch, RSA-only JWK handling, RS256 tests, and current RS256-only contract documentation will be replaced, not supplemented by a dual-algorithm compatibility layer.
2. Specy-controlled development Supabase projects used by this slice will standardize on **ES256 / P-256**. Existing RS256 development tokens and already generated RS256-only Workers are intentionally outside the new contract and must be refreshed or regenerated.
3. **No Specy Core RS256 dependency was found.** Core and PluraDash API authentication continue through `supabase.auth.getClaims()` and remain algorithm-agnostic. No Core algorithm migration or Supabase RSA rotation is required.
4. Breaking compatibility is acceptable because Projects, Edge Runtime, CLI, and their producer flow are still in active development and have no production consumers. This does **not** remove the need for honest package versioning and reproducible development artifacts.
5. Already packed/pinned `@specy/edge-runtime@0.3.0` artifacts were not silently mutated in place. The reviewed development version **0.4.0** was assigned and all exact pins, lockfiles, compile receipts, and generated adapters were updated together.
6. This decision does not authorize production use. Production algorithm support, migration, rollback, and rollout require a separate review if the slice later leaves development.

### 3.2 Rationale

- The complete slice is development-only, so retaining RS256 solely for unreleased compatibility would preserve accidental complexity rather than a real production contract.
- Core already accepts ES256 through Supabase; the restriction exists only in the customer-Worker package.
- Specy's unified authentication guide already describes RS256/ES256 verification as advertised by the identity provider.
- The Supabase signing-key guidance in the repository recommends P-256/ES256 for comparable security, performance, and shorter signatures. Shorter signatures also reduce cookie pressure in browser-based producers such as Field Notes.

### 3.3 Required ES256 contract

The implementation must:

- require exactly one Bearer JWT with `alg = "ES256"` and a non-empty `kid`;
- select a JWK matching `kid`, `kty = "EC"`, `crv = "P-256"`, and `alg = "ES256"` when that JWK property is present;
- import and verify with Web Crypto ECDSA using SHA-256;
- verify the JWS ES256 signature encoding (raw `r || s`, 64 bytes for P-256), not a DER-encoded signature;
- reject RS256, HS256, `none`, unexpected curves, mismatched key algorithms, and unknown key IDs;
- retain JWKS caching and refresh behavior for unknown keys, rotation, and signature failure;
- preserve all existing expiry/lease, audience, tenant, subject, project-pin, entry-grant, sub-workspace, read-projection, R2 operation, and R2 prefix checks.

The general OAuth guide's `iss` validation requirement is now implemented and proven by required `expectedIssuer` configuration, exact claim matching, negative issuer tests, and two live sub-tenant browser flows.

## 4. Current development baseline — partially completed

The following describes code and evidence present at this planning checkpoint. “Implemented” means present in development, not production-ready. Several repositories still contain uncommitted work.

| Workstream | Implemented or exercised in development | Still incomplete or unproven |
|---|---|---|
| **Core Projects and content scope** | Project identity, workspace/project capabilities, restricted-project grants, nullable content scope, project APIs/UI, resource lifecycle, content inventory/assignment, archive/delete safeguards | Disposable restricted A/B/C multi-user proof, complete live migration/RLS matrix, production rollout; recent public-spec/product fixes still need focused review and complete change records |
| **Project bindings and Edge-DB/R2** | D1/R2 providers, project-scoped binding lifecycle, generated adapters, content sync, compile receipts, deterministic public runtime configuration, storage catalog/quota primitives | Real GitHub flows, complete R2 lifecycle/quota/expiry proof, restricted multi-user behavior, external package distribution |
| **Deploy-execution engine** | Target aliases/baselines, exact-hash review, bundle/source/receipt identity, execution ledger, durable outbox, Workflow IDs, generation-fenced checkpoints, recovery, idempotent receipts, promotion/rollback handling | Guided baseline editor with server-side hash sealing, German dashboard approval UI, broader recovery drills, restricted rollout and production canary |
| **PluraDash producer** | Multi-module Workers, static assets, module MIME/path handling, asset upload completion, D1 readback, retry/promotion reuse rules, evidence-before-confirmation, receipt-origin binding resolution | Production provider rollout and remaining real infrastructure/multi-user gates |
| **`@specy/edge-runtime`** | D1/R2 adapters, tenant/project pins, audience checks, grants, sub-workspace isolation, server-side read projection, R2 operation/prefix allowlists and catalog callbacks | **ES256-only 0.4.0 implemented and verified with exact issuer validation.** Canonical package publication remains open |
| **`@specy/cli` 0.1.0 / protocol 1** | Profiles, scoped credentials, OAuth+PKCE/PAT, project navigation, access/bindings/templates, App-native repository sync, schemas/collections/Objects/aggregates, compile/build/upload/deploy commands, runtime configuration, multi-module upload | Guided baseline configuration, canonical distribution and owner-supplied upstream URL, clean installation on every supported OS, live restricted multi-user and real GitHub proof; substantial work remains uncommitted |
| **Field Notes pilot** | Tracked stable project design, application-owned D1 migrations, public content and community reads/writes, deployment with active readback, two complete sub-tenant browser flows, and a separate one-use manual-test invitation | Waitlist/full-event operations and production rollout remain open; disposable rows and invitations were cleaned |

### 4.1 Evidence checkpoints

The 2026-12-30 pilot reports recorded **1023/1023 Core**, **91/91 CLI**, **137/137 PluraDash**, **49/49 root UI**, and **14/14 Field Notes** tests passing, plus public deployment/readback and an OAuth authorization redirect using S256. Those are historical checkpoint results, not the current baseline.

The current baseline is **1026/1026 Core**, **13/13 Edge Runtime**, **137/137 PluraDash**, **91/91 CLI**, **49/49 root UI**, and **16/16 Field Notes** tests, clean Node 22 builds, exact-artifact review, and two complete sub-tenant browser flows covering registration/scope switching, OAuth callback/replay/refresh/logout, authenticated comments, map ownership/isolation, and event registration/idempotency/cancellation. A separate one-use manual-test invitation is ready; waitlist/full-event operations and production rollout remain open.

## 5. Remaining work

### Phase A — Establish a clean development baseline

- [ ] Review and commit the existing uncommitted work separately in Core, PluraDash, CLI, and Field Notes; do not flatten the separate repository boundaries into one Core commit.
- [ ] Reconcile current change records with the actual diffs, especially public-spec delivery, product authorization, manifest defaults, CLI bootstrap/doctor/apps/content/registration/aggregate commands, and provider recovery changes.
- [ ] Mark stale status snapshots in older plans as historical and keep this umbrella plan current.
- [ ] Exclude `.env`, credentials, `.specy/cli`, `.specy/generated`, `.specy/legacy`, local bindings, caches, and generated Wrangler output from commits and review source.
- [ ] Rerun each repository's typecheck, tests, build, and documentation checks before using a new pilot result as a baseline.

### Phase B — Implement the ES256-only cutoff

- [x] Replace RSA key selection and RSASSA verification in `packages/edge-runtime/index.ts` with strict EC P-256/ES256 handling; remove the RS256 path rather than adding an algorithm fallback.
- [x] Replace the RS256 fixtures in `tests/edgeRuntime.test.mjs` with real ES256 signatures and add coverage for valid tokens, tampering, wrong `kid`/`kty`/`crv`/`alg`, RS256 rejection, key rotation, expiry/lease, audience, tenant, and project-pin failures.
- [x] Resolve and test the issuer-validation contract against the general OAuth guide.
- [x] Assign Edge Runtime 0.4.0 and update the Core workspace dependency/lockfile, PluraDash D1/R2 pins and fixtures, CLI compile fixtures/tests, and Field Notes dependency/lockfile together.
- [x] Update `packages/edge-runtime/README.md`, `specs/agents/edge-runtime.md`, `specs/platform/project-resource-bindings.md`, producer/CLI guides, and Field Notes runtime documentation. Historical change records remain historical; current guides describe the new contract.
- [x] Regenerate all development adapters, bindings, runtime configuration, bundles, and receipts. Refresh development sessions and redeploy Field Notes; RS256-era artifacts are not used as proof.
- [x] Run Core (**1026/1026**), Edge Runtime (**13/13**), PluraDash (**137/137**), CLI (**91/91**), root UI (**49/49**), and Field Notes (**16/16**) regression suites and clean Node 22 producer builds.

**Core API impact expected:** no algorithm-specific Core authentication change. Core continues to delegate JWT verification to Supabase. Any required Core change must be justified separately rather than assumed.

### Phase C — Make deploy-path artifact contracts interchangeable

- [ ] Add a versioned artifact/build profile to target registration, discovery, compile responses, bundle metadata, and CLI protocol negotiation; keep it separate from orchestration engine kind and RPC version.
- [ ] Move Worker entry/module/asset manifest validation behind the Worker artifact adapter. Keep Core's generic upload limited to authenticated receipt ownership, content hashes, review-source verification, opaque storage references, and execution creation.
- [ ] Generalize compile outputs and bundle persistence so non-Worker targets can use OCI image digests, source build contexts, remote-build references, or future artifact kinds without Worker-only required fields or vendor conditionals in Core.
- [ ] Update CLI build/package/upload behavior to select the advertised profile explicitly, preserve the existing Worker flow as one profile, and reject unknown or incompatible profiles without fallback.
- [ ] Define promotion/rollback compatibility from artifact profile, target capabilities, baseline, and retained-version evidence rather than assuming every target reuses Worker versions.
- [ ] Prove the boundary with a second fake/provider target using a different artifact profile and independent policy, configuration, credentials, engine, readback, and rollback behavior. Run the existing `pluracon-workers` regression suite unchanged.
- [ ] Test per-path disable/drain/upgrade/uninstall behavior, active-execution teardown blocking, credential isolation, restrict-delete history, and the absence of cross-target configuration or runtime leakage.
- [ ] Record separate trust-topology reviews for WfP and Docker/VPS. Do not treat same-isolate deployment, Workflow orchestration, or container metadata as proof of isolation.

### Phase D — Recertify Field Notes end to end

- [x] Prove a clean tracked-design → compile → build → exact-hash review → deploy → active-readback cycle using only ES256 artifacts.
- [x] Recheck public blog/consultancy pages, community GET APIs, static assets, D1 migration ledger/checksums, and negative unauthenticated mutation cases.
- [x] Prove distinct guestbook profiles, owner-only update/delete, and public DTOs without user identity or tokens.
- [x] Prove authenticated comments and synchronized-page authorization.
- [x] Prove registration idempotency, cancellation, capacity release, and owner isolation.
- [ ] Prove waitlist-specific and full-event operational behavior.
- [x] Prove the complete browser OAuth callback, state replay rejection, HttpOnly/Secure cookie behavior, refresh, registration-claim refresh, and logout.
- [x] Prove registration-link lookup/upload/acceptance and verify that no access/refresh token, private key, signed media URL, or local environment mapping enters tracked design or review source.
- [x] Update the pilot report and current producer guides to record the resolved ES256 blocker and the remaining non-blocking gates.

### Manual test handoff — ready

- [x] Create a separate one-use invitation for the owner and preserve it only in the external repository’s gitignored `.specy/cli/MANUAL_TEST.md`.
- [x] Revoke disposable invitations and restore zero profiles, comments, and event registrations.
- [x] Verify the manual origin `https://spc-f7f9123f1a80-01180dc70175-production.jay-rathjen55.workers.dev` and its account, blog, community, and event routes.

### Phase E — Finish developer experience and reproducible distribution

- [ ] Add guided deploy-target baseline configuration with server-side baseline-hash sealing; manual preservation of compatibility/subdomain settings is not the final workflow.
- [ ] Implement the German dashboard independent-review/approval UI or record an explicit deferral; the CLI must never gain self-approval.
- [ ] Publish or otherwise provide canonical, owner-approved reproducible sources for `@specy/edge-runtime` and `@specy/cli`; remove the loopback npm mirror and relative local-tarball dependency from the clean-install path.
- [ ] Supply the CLI upstream repository URL rather than inventing one.
- [ ] Triage the reported 22 clean-install dependency vulnerabilities and record accepted/remediated findings.
- [ ] Verify clean Node 22 installation, credential storage, ConPTY/non-TTY behavior, compile, build, and deployment on Windows, macOS, and Linux.
- [ ] Add safe request IDs and structured, redacted Worker/provider error evidence without logging tokens, cookies, signatures, or secrets.

### Phase F — Operational and production gates

- [ ] Prove restricted Project A/B/C authorization and two-user profile/credential/project isolation across Core, CLI, Edge-DB/R2, repository sync, and deployment routes.
- [ ] Exercise real GitHub App archive/pull/push/commit behavior, conflict handling, and default Connection mount accounting.
- [ ] Exercise R2 reservation/finalize/release, delete reconciliation, quota denial, shared-prefix policy, and expiry cleanup.
- [ ] Drill outbox lease recovery, Workflow restart, conflicting checkpoint evidence, no-ID reconciliation, retry, promotion, rollback, and cancellation.
- [ ] Apply and replay required migrations in a disposable live Supabase environment and verify current role/capability rechecks and RLS behavior.
- [ ] Only after the development exit criteria pass, seek separate approval for a production migration/canary and define production algorithm, rollback, observability, and rollout policy.

## 6. Definition of done for the active-development slice

The slice can leave “partially implemented” only when:

1. Edge Runtime is ES256-only in code, tests, package artifacts, generated adapters, and current documentation; no RS256 compatibility branch remains.
2. Core has no vendor-specific deploy-path branches, and a second target with a different artifact/build profile proves the generic boundary end to end while `pluracon-workers` remains unchanged. Each path has independent configuration, credentials, lifecycle controls, and trust topology.
3. Field Notes passes the complete public and authenticated acceptance matrix, including browser OAuth session lifecycle.
4. Core, PluraDash, CLI, Edge Runtime, and Field Notes have green, freshly run regression/build gates in their own repositories.
5. Clean installation no longer depends on a temporary loopback mirror or relative local tarball.
6. Restricted multi-user, real GitHub, R2 lifecycle, recovery, and clean-OS evidence is complete or each deferral is explicitly owned and recorded.
7. Guided baseline configuration and the independent review path are usable without ad-hoc Cloudflare edits or CLI self-approval.
8. Every repository has accurate change records and no local credentials, generated state, or unreviewed artifact is committed.
9. Production rollout remains a separate explicitly approved gate.

## 7. References

- [Complete CLI developer and agent guide](../agents/AGENT-DEV-README.md)
- [Deploy runtime and interchangeable deploy paths](../architecture/deploy-runtime.md)
- [Core Projects](../platform/core-projects.md)
- [Project Resource Bindings](../platform/project-resource-bindings.md)
- [Deploy Execution Engine](../platform/deploy-execution-engine.md)
- [Edge Runtime contract](../agents/edge-runtime.md)
- [Producer CLI](../agents/producer-cli.md)
- [Producer Runtime Configuration](../agents/producer-runtime-configuration.md)
- [Field Notes pilot and remaining gates](../agents/fieldnotes-producer-pilot.md)
- [Unified OAuth authentication](../agents/oauth-unified-authentication.md)
- [Plugin development and deploy-target registration](../plugins/development.md)
- [Binding management and execution-engine intents](../platform/binding-management.md)
- [Project Control Center / CLI detailed plan](./repository-control-center-cli.md)
- [Deploy-target detailed implementation plan](./deploy-target-bindings-implementation.md)
- [Producer deployment review hardening](../changes/2026-12-30-producer-deployment-review-hardening.md)
- [ES256 Edge Runtime cutover](../changes/2026-12-31-es256-edge-runtime-cutover.md)
- [Registration acceptance idempotency](../changes/2026-12-31-registration-acceptance-idempotency.md)
