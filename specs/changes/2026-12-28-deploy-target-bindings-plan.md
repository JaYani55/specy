# 2026-12-28 — Deploy-target bindings implementation plan

## Summary

Added a code-derived implementation plan for the complete deploy-target binding
path. The plan closes the gaps identified during the App-assignment review:
optional target `execute()` without a caller, package patches without package
installation, D1/R2 runtime-version mismatch, merge timestamps mistaken for
confirmed deployment, and missing asynchronous execution reconciliation.

The recommended architecture keeps execution in external CI, adds a Core-owned
generation-fenced execution ledger, requires receipt v3 for execution, pins the
source/App/dependency scope, and updates `last_confirmed_deployed_at` only after
authenticated provider success. Project-wide App scope is the initial path;
explicit per-App binding subsets require a separately gated plugin scope table.

## Files Added

- `specs/plans/deploy-target-bindings-implementation.md`
- `specs/changes/2026-12-28-deploy-target-bindings-plan.md`

## Files Changed

- `specs/plans/README.md` — registers the new plan.

## Impact Analysis

- **Database:** no migration was created or applied. The plan proposes a future
  additive Core `project_deploy_executions` ledger and, only if per-App subsets
  or multiple Apps per project are required, a plugin-owned scope table with a
  matching downmigration.
- **Runtime:** no runtime code changed. The plan separates source resolution,
  deterministic compilation, external package installation/build, asynchronous
  target execution, and confirmed deployment. It explicitly rejects running
  Wrangler, arbitrary shell commands, or a package manager inside the Specy
  Worker.
- **API surface:** no endpoint changed. The plan preserves compile-only
  `POST /api/projects/:projectId/deploy` and proposes separate asynchronous
  execution/status/retry routes plus provider-authenticated webhook
  reconciliation. Safe DTO and secret-redaction requirements are specified.
- **Compatibility:** receipt v2 remains compile-only; receipt v3 and provider
  contract v2 are proposed for execution. Legacy `last_deployed_at` remains
  merge evidence, while a new `last_confirmed_deployed_at` requires proof.
- **Security:** trusted commands only, ignored package scripts by default,
  no secrets in Git/logs/ledger/DTOs, exact source/receipt/lockfile pins,
  idempotency and generation fences, one active execution per target, and
  cross-tenant denial tests are mandatory.
- **Frontend:** no UI changed. The plan records the current 22-byte bundle
  headroom and requires measured optimization or an explicit reviewed budget
  decision before execution-status UI work.

## Validation

- Plan registered in `specs/plans/README.md`.
- Markdown relative-link validation and `git diff --check` are required in the
  final documentation gate.
- No implementation, live migration, package installation, vendor mutation, or
  production deployment was performed for this planning task.
