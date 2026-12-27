# 2026-12-27 — Core project identity expansion (Phase 3)

## Summary

Implemented expand/contract identity for bindings and deploy targets. Stable Core
project UUIDs now coexist with legacy opaque keys; no legacy column was dropped.
Compiler receipts require version 2 and a Core project ID.

## Files Added

- `migrations/202612270002_project_identity_content_scope.sql` (identity sections)
- `specs/changes/2026-12-27-core-project-identity.md`

## Files Changed

- `scripts/lib/migration-order.mjs`
- `api/lib/bindingService.ts`, `bindingCompiler.ts`, `bindingHooks.ts`,
  `deployTargetHooks.ts`, `bindingProviderValidation.ts`
- `api/lib/projectIdentity.ts`, `projectService.ts`, `projectAuthz.ts`
- `api/routes/projects.ts`
- `scripts/lib/plugin-workspace.mjs` — generated imports keep explicit TS extensions
- `specs/platform/project-resource-bindings.md`
- `specs/plans/core-projects-resource-access.md`

## Impact Analysis

- **Database:** additive nullable `project_id`, Core-only deterministic backfill,
  composite restrictive FKs, project-ID indexes and old/new writer compatibility
  triggers/RPCs. Unmatched current rows abort rather than disappearing.
- **Runtime:** binding/target reads and writes resolve stable ID first and legacy
  key second. Archived projects block creation/verification/compilation; detach
  remains available to the archived delete saga and target disable remains possible.
- **Receipts:** version 2 / compilerVersion 2 with mandatory `projectId`; version-1
  receipts fail closed. Provider-resolved identity must match the Core project.
- **Compatibility:** old `project_key` columns/indexes remain for the transition.
  Contract removal is intentionally not included.

## Verification

- Compiler/runtime/project focused suites **54/54**; full Core **941/941**.
- Plugin mapping tests prove service-led mapping and repo unassign preserves resources.
- Live backfill completeness, duplicate/orphan handling and legacy repository
  compilation remain pending on staging.
