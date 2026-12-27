# 2026-12-27 — Nullable Core content scope (Phase 4)

## Summary

Added nullable project scope to pages, forms, page schemas and objects while
preserving existing rows as workspace-shared. Project scope does not replace
tenant, entry-grant or object-read authorization.

## Files Added

- `specs/changes/2026-12-27-core-project-content-scope.md`

## Files Changed

- `migrations/202612270002_project_identity_content_scope.sql` (content sections)
- `scripts/lib/migration-order.mjs`
- `api/lib/projectService.ts`, `projectTypes.ts`
- `api/routes/projects.ts`
- `src/pages/ProjectDetail.tsx`, `src/services/projectService.ts`, `src/types/project.ts`
- `specs/platform/core-projects.md`, `specs/platform/multi-tenancy.md`
- `specs/plans/core-projects-resource-access.md`

## Impact Analysis

- **Database:** nullable columns and restrictive composite FKs for all four tables.
  Global rows cannot be project-owned. Registration forms remain shared.
- **Integrity:** triggers enforce tenant consistency, shared/project/global schema
  reference rules, scope-change capability and source-page inheritance for
  system-projected objects. Scope changes are audited.
- **API/UI:** explicit content-scope assignment requires `projects.write` plus the
  existing content-write permission. Existing creation flows retain shared defaults.
- **Routing:** slug/share-slug/API identifier uniqueness and public routing are
  unchanged. Forms answers derive scope through `form_id`.

## Verification

- Migration order and Core project contract tests passed; full Core **941/941**.
- Static contracts cover restrictive deletion, global-row denial, registration
  sharing and projected-object protection.
- Live existing-row, cross-project reference, RLS/grant and projected-object
  staging tests remain pending. No shared multi-project Edge-DB claim is made.
