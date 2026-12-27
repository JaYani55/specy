# 2026-12-27 — Core project hooks and lifecycle (Phase 5)

## Summary

Implemented `projects.sections` and `projects.lifecycle` as build-time transforms,
plus non-destructive archive/restore and an evidence-led hard-delete saga.

## Files Added

- `migrations/202612270003_project_lifecycle.sql`
- `api/lib/projectHooks.ts`, `api/lib/projectLifecycle.ts`
- `src/components/projects/ProjectSections.tsx`
- `specs/changes/2026-12-27-core-project-hooks-lifecycle.md`

## Files Changed

- `migrations/202612270001_core_projects_foundation.sql` — recursive audit-key screening
- `scripts/lib/migration-order.mjs`
- `api/lib/bindingHooks.ts`, `bindingProviderValidation.ts` — explicit external-delete contract
- `api/routes/projects.ts`
- `src/lib/coreHookTargets.ts`, `src/plugins/loader.ts`, `src/types/plugin.ts`,
  `src/types/project.ts`, `src/pages/ProjectDetail.tsx`
- `specs/agents/plugin-hooks.md`, `specs/platform/core-projects.md`
- `specs/plans/core-projects-resource-access.md`

## Impact Analysis

- **Hooks:** trusted UI sections are capability-filtered, deduplicated, capped at
  12 and ErrorBoundary-isolated. API lifecycle handlers have 5s timeouts and
  bounded count/output; failures, unknown providers and budget overflow deny.
- **Archive:** disables targets without detaching resources. Restore leaves targets
  disabled and marks bindings pending with fenced generations.
- **Delete:** requires archive, explicit content/resource dispositions, plugin and
  Core preflight, idempotent operation ledger and write-after-confirm external
  cleanup. Existing unconfirmed external work is never repeated on retry.
- **Audit:** recursive metadata screening rejects sensitive keys. Final deletion
  rechecks references transactionally and preserves history.
- **Registry:** annotation lint passes with 32 targets. PAT backfill and `--check`
  remain pending and are not claimed as successful.

## Lint conformance follow-up

`npm run lint` initially flagged `ProjectSections` with
`react-hooks/exhaustive-deps`. The component now derives a content key
(project ID, capabilities, roles, claims) and reads the latest values through a
ref, so inline-literal callers cannot cause an effect loop and the lint rule is
satisfied without suppressions. The `PluradashProjectSection` lazy import in the
plugin entrypoint was already component-file isolated.

## Verification

- Lifecycle attribution, exception, timeout and description-failure tests passed.
- Full Core **941/941**, plugin **34/34**, root UI **23/23**, production build and
  hook lint passed.
- Live concurrent archive/delete, failing-provider and external-cleanup staging
  tests remain pending.
