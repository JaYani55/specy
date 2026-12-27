# 2026-12-27 — Core Projects and project-resource RBAC plan

## Summary

Added an implementation plan for a first-class Core `public.projects` identity,
nullable project scoping for pages/forms/page schemas/objects, workspace-RBAC
integration, project UI/API surfaces, and `projects.sections` /
`projects.lifecycle` hook contracts.

The plan approves the architectural direction but corrects the proposal against
the current code:

- use an expand/contract UUID migration instead of casting opaque text keys or
  querying PluraDash tables from Core;
- keep content sharing nullable while distinguishing workspace-shared rows from
  existing global/system rows;
- replace unsafe `ON DELETE SET NULL` defaults with archive-by-default and
  restrictive deletion;
- integrate tenant admins and existing tenant permission tags instead of
  assuming current binding routes already allow tenant-admin verify/detach;
- use UI/API `transform` hooks because arbitrary React sections do not fit the
  current RuntimeSlot and `guard` is not a supported Core hook kind;
- separate repository disablement from resource detach;
- keep multi-project Edge-DB sharing and the R2 provider as separately gated
  follow-ons.

The audit also found a prerequisite Edge-DB reconciler issue: the full grant
backfill in `plugins/pluradash/api/edgeSyncConsumer.ts` is not tenant-filtered.
The plan requires this and related entity/schema/grant ownership checks to be
fixed and covered by two-tenant tests before the live B1–B4 baseline is approved.

## Implementation status

All plan phases were subsequently implemented in development on 2026-12-27 after
the owner explicitly approved proceeding without the live baseline (which remains
open, not passed). Implemented contracts moved to
[`../platform/core-projects.md`](../platform/core-projects.md); per-phase records
are `specs/changes/2026-12-27-core-projects-foundation.md`,
`2026-12-27-core-project-identity.md`, `2026-12-27-core-project-content-scope.md`,
`2026-12-27-core-project-hooks-lifecycle.md`,
`2026-12-27-core-project-edge-sync-contract.md` and
`2026-12-27-core-project-blob-contract.md`. Current verification, bundle numbers
and the still-open external gates are in the plan's §10A.

## Files Added

| File | Purpose |
|---|---|
| `specs/plans/core-projects-resource-access.md` | Code-verified assumption audit, target architecture, RBAC matrix, identity migration, content-scope rules, hook contracts, phased rollout, R2 follow-on, automated tests, and manual runbook. |
| `specs/changes/2026-12-27-core-projects-resource-access-plan.md` | This change record. |

## Files Changed

| File | Change |
|---|---|
| `specs/plans/README.md` | Registered the new plan and summarized its scope and prerequisites. |

## Impact Analysis

- **Database:** none in this documentation change. The plan proposes future
  idempotent Core migrations and a matching PluraDash migration/downmigration;
  no SQL was applied.
- **Runtime:** none. No routes, services, hooks, generated registries, or
  provider behavior were modified.
- **API surface:** none. All proposed project routes and hook targets remain
  unimplemented and are not represented as wired targets.
- **Plugins:** no plugin files were modified. PluraDash work is assigned to its
  separate repository during implementation.
- **Deployment/package state:** no deployment-state rows or package artifacts
  were created. The plan retains the requirement to publish or mirror
  `@specy/edge-runtime@0.1.0` before external customer-worker testing and ends
  the manual runbook with that reminder.

## Verification

- Inspected current Core binding migrations/services/compiler/routes, PluraDash
  repo/D1/GitHub/sync implementations, D1 migrations, edge-runtime exports,
  content schemas and dependent contracts, hook registry/runtime-slot contracts,
  and workspace RBAC helpers/routes/UI context.
- Confirmed there is no existing `public.projects` or `project_id` implementation.
- Confirmed current repo-unassignment detaches all project bindings and current
  binding verify/detach paths require super-admin.
- Confirmed the reconcile grant query lacks a tenant predicate and documented it
  as a prerequisite security fix rather than treating the existing baseline as
  safe for multi-tenant verification.
- Re-checked the public npm registry: `npm view @specy/edge-runtime@0.1.0
  version` returned `E404`; the package remains a local workspace link.
- Documentation-only change; no implementation test suites or live migrations
  were run.
