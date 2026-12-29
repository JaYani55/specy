# 2026-12-29 — Composable deploy-targets: GitHub Actions model added to plan

> **Superseded later on 2026-12-29:** later snapshot/direct-deployment revisions
> removed GitHub Actions from the new managed deployment path. This record is
> retained only as history; see `2026-12-29-deploy-target-standard-workers-direct-revision.md`
> for the current plan.

## Summary

Amended `specs/plans/deploy-target-bindings-implementation.md` to add the
composable deploy-target model (decision **D8**). Deploy-target execution logic
is defined in code at the **plugin layer** and delivered to Core through the
plugin manifest — Core defines the contract, plugins own the devops pipeline.

For PluraDash/GitHub specifically, this means the plugin authors
`.github/workflows/*.yml` pipeline definitions into connected repos via the
GitHub App (`contents: write`), provisions Actions secrets via `syncSecrets()`,
and consumes `workflow_run` webhooks (enhancing/replacing `check_run`) or
direct workflow callbacks for confirmed deployment feedback.

## Files Changed

- `specs/plans/deploy-target-bindings-implementation.md` — added D8 decision,
  composable deploy-target model (§5), GitHub Actions deploy-target model
  (§6.8), updated provider contract rules (§6.1), API surface (§6.4), security
  requirements (§7), Phase 0/2 (§8), test matrix (§9), and references (§12).

## Files Added

- `specs/changes/2026-12-29-deploy-target-composable-actions-model.md` (this file)

## Impact Analysis

- **Database:** no migration created or applied. The plan continues to propose
  a future additive Core `project_deploy_executions` ledger. No plugin table
  changes proposed in this amendment.
- **Runtime:** no runtime code changed. The plan now explicitly supports
  plugin-composed deploy pipelines (e.g. GitHub Actions workflows) as an
  execution adapter under the versioned provider contract.
- **API surface:** no endpoint changed. The plan adds a proposed plugin
  callback route (`POST /api/plugin/:slug/deploy-callback`) as an alternative
  feedback channel to webhooks, and documents `workflow_run` as an enhanced
  webhook event type alongside `check_run`.
- **Compatibility:** `check_run` remains supported for legacy Workers Builds
  feedback. `workflow_run` is additive. Provider contract v2 is unchanged;
  D8 clarifies that `execute()` ownership belongs to the plugin.
- **Security:** plugin-authored workflow files are trusted code (versioned
  with the plugin, never generated from untrusted manifest input). Workflow
  content hashes are recorded in the execution ledger for drift detection.
  Actions secrets are provisioned exclusively via `syncSecrets()` — never
  written to workflow files, Git, logs, or DTOs.
- **Frontend:** no UI changed.

## Key additions

| Section | Addition |
|---|---|
| §2 Gaps | `workflow_run` feedback gap, deploy-target composability gap |
| §4 D8 | Composable deploy-targets decision with rationale |
| §5 | Composable deploy-target model diagram + GitHub App capability table |
| §6.1 | Composable execution rule for provider contract |
| §6.4 | `workflow_run` webhook + direct callback route |
| §6.8 | Full GitHub Actions deploy-target model with workflow template |
| §7 | Workflow integrity + trusted plugin code security requirements |
| §8 Phase 2 | Actions workflow authoring + `workflow_run` reconciliation exit gate |
| §9 | Test matrix rows for `workflow_run`, drift, secrets, callback |
| §12 | GitHub API documentation references |

## Validation

- Documentation-only change; no application tests, migrations, or live vendor
  calls were run.
- Markdown relative-link validation and `git diff --check` should pass.
