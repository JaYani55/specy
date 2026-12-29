# 2026-12-29 — Deploy-target plan revised to snapshots, secretless builds and direct WfP

> **Superseded later on 2026-12-29:** the Standard Workers clarification makes
> `pluradash.cf_workers_direct` the initial target and leaves WfP as a future
> additive provider. This record is retained as history; see
> `2026-12-29-deploy-target-standard-workers-direct-revision.md` for the current plan.

## Summary

Revised `specs/plans/deploy-target-bindings-implementation.md` using the
architect's snapshot/direct-deployment proposal and checked it against the
current Core and PluraDash code. The new managed-path proposal is:

`immutable Source Snapshot → deterministic Core compilation / Receipt v3 →
secretless ephemeral build → trusted direct Cloudflare WfP upload → provider
readback and atomic Core confirmation`.

GitHub Actions and Workers Builds are removed from the **new managed path**.
Existing GitHub synchronization, receipt-v2 compilation, `check_run` gating and
production-merge behavior remain explicit legacy compatibility surface until a
staged cutover; this planning change does not remove or alter that code.
PluraPi is excluded initially and may later act only as a snapshot producer.

The revision also records blocking design decisions rather than hiding them:
strict secret isolation requires a separately deployed deployer Worker or an
explicit same-isolate exception (D10), source-defined build scripts remain
untrusted despite command allowlisting, and uncertain deploy-phase outcomes
require reconciliation before retry.

## Files Added

- `specs/changes/2026-12-29-deploy-target-snapshot-direct-wfp-revision.md`
  (this record)

## Files Changed

- `specs/plans/deploy-target-bindings-implementation.md` — complete proposed
  architecture revision with a new codebase-verification section, D1–D10,
  snapshot/provider/target/receipt/ledger/API contracts, WfP uploader,
  legacy coexistence, security invariants, phases, tests and references.
- `specs/plans/README.md` — registers the revised status and scope, and repairs
  28 pre-existing archived-plan URLs left broken by the earlier move into
  `plans-archive/`.
- `specs/changes/2026-12-29-deploy-target-composable-actions-model.md` — marks
  the earlier GitHub Actions draft record as superseded later the same day.

## Codebase Corrections Incorporated

- `BindingProvider.resolveSecretsForDeploy?()` and
  `DeployTargetProvider.syncSecrets?()` already exist; the gap is real target
  implementation and the fact that current push compilation can deliver
  secrets, not a completely absent contract.
- `POST /api/projects/:projectId/deploy` currently returns 201 without
  `mode: 'compile'`; the plan now describes the required compatible addition
  accurately.
- Current D1/R2 revision strings contain raw Cloudflare database/account/
  bucket identifiers. Receipt v3 therefore uses `revisionHash` plus
  `artifactHash`, never the architect draft's raw `revision` field.
- Current D1/R2 providers emit `wranglerPatch` and pin edge-runtime 0.2.0 /
  0.3.0 respectively; contract v2 and external package unification remain
  proposed work.
- The latest project-delete RPC deletes deploy targets. Snapshot/execution
  history now uses restrict-delete semantics and requires a delete-saga update.
- Core queue handling currently acknowledges immediately while handlers run in
  `waitUntil`; the plan requires a dedicated durable dispatcher with explicit
  ack/retry instead of reusing it unchanged.
- Plugin routes/hooks currently share the Core Worker isolate. A separate
  trusted deployer is therefore a blocking topology decision, not an existing
  fact.
- R2 buckets are Core-owned under repository binding rules; snapshot/bundle
  storage uses a Core-owned port and scoped prefixes rather than plugin-owned
  `r2_buckets`.
- Existing PATs confer no additional authority; initial CLI producers must pass
  the same root-console/project-capability checks. `producer_kind` is audit
  metadata only.
- Deploy-phase lease expiry can no longer be treated as a safe automatic retry:
  `reconciliation_required` holds the target until provider readback resolves
  the uncertain external operation.
- HTTP 200 is classified as `upload-accepted`, not sufficient proof for
  `succeeded`; readback is required and live-route verification is distinct.
- The existing local frontend bundle was measured at 3,999,978 / 4,000,000
  bytes (22 bytes headroom) and must be re-measured before UI work.

## Impact Analysis

- **Database:** no migration was created or applied. The plan proposes future
  additive `public.project_snapshots` and `public.project_deploy_executions`
  tables, `last_confirmed_deployed_at`, restrictive history references,
  service-role-only RPCs, a partial active-execution index, and durable dispatch
  records. Any implementation must be registered above the catalogue repair
  tail and update the current project-delete saga.
- **Runtime:** no runtime code changed. The plan proposes contract v2, a
  secretless PluraDash build container, a durable execution runner, and a
  direct WfP deployer. Strict D10 isolation requires separate deployment
  topology; current in-process hooks do not provide it.
- **API surface:** no endpoint changed. Future snapshot/execution/retry/cancel
  routes and internal signed confirmation endpoints are proposed. The existing
  compile route would gain `mode: 'compile'` while retaining current fields.
- **Compatibility:** receipt v2 and the GitHub target remain legacy surface
  during an explicit coexistence window. `lastDeployedAt` receives a deprecated
  compatibility alias while `lastMergeAt` and `lastConfirmedDeployedAt` are
  introduced distinctly.
- **Security:** raw provider revisions and cloud IDs are excluded from
  receipts; source builds are untrusted and secretless; upload JWTs are never
  persisted; namespace-scoped WfP credentials and readback evidence are
  mandatory; cross-tenant, drift, duplicate, timeout and reconciliation tests
  are required.
- **Frontend:** no UI changed. Execution UI remains gated on measured bundle
  headroom and lazy-route/budget tests.

## Validation

- Inspected the actual Core provider/target contracts, compiler, project routes,
  latest delete migration, queue dispatcher, plugin mount topology, storage
  bindings, PAT contract, PluraDash D1/R2/GitHub implementations, runtime pins,
  migration order and frontend budget test.
- Measured the existing `dist/` JavaScript at 3,999,978 bytes against the
  4,000,000-byte ceiling.
- Checked the proposed WfP script/asset endpoints, namespace-scoped token model,
  dynamic dispatch model, container outbound handlers and synchronous-upload
  limitation against official Cloudflare documentation.
- All **62 relative Markdown links** across the revised plan, plan index, and
  both change records resolve to existing files; `git diff --check` passes.
- Focused existing tests: **35/35 passed** across `projectBindings`,
  `coreMigrations`, `catalogueEligibilityConsistency`, and
  `frontendBundleBudget`.
- Documentation-only change: no full application build/test suite, migration, live
  Cloudflare call, package publication, build container, or production deployment
  was run. All implementation and live staging gates remain open.
