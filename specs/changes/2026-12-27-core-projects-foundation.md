# 2026-12-27 — Core Projects foundation (Phase 1)

## Summary

Implemented the first-class Core project identity, workspace RBAC, safe project
API and lazy German project list/detail shell. This phase proceeded after the
owner explicitly approved development without waiting for the live Phase-0
baseline; that gate is not marked as passed.

## Files Added

- `migrations/202612270001_core_projects_foundation.sql`
- `api/lib/projectTypes.ts`, `projectIdentity.ts`, `projectAuthz.ts`,
  `projectService.ts`
- `api/routes/projects.ts`
- `src/types/project.ts`, `src/services/projectService.ts`
- `src/pages/Projects.tsx`, `src/pages/ProjectDetail.tsx`
- `src/components/projects/ProjectSections.tsx`
- `tests/coreProjects.test.mjs`, `tests/ui/projects.test.tsx`
- `specs/platform/core-projects.md`
- `specs/changes/2026-12-27-core-projects-foundation.md`

## Files Changed

- `scripts/lib/migration-order.mjs`
- `api/index.ts`
- `src/App.tsx`, `src/components/layout/AppSidebar.tsx`
- `src/lib/coreHookTargets.ts`, `src/plugins/loader.ts`, `src/types/plugin.ts`
- `specs/platform/README.md`, `specs/README.md`
- `specs/plans/core-projects-resource-access.md`

## Impact Analysis

- **Database:** additive projects/audit/lifecycle tables, root-membership
  permission helpers, guarded create/rename RPCs and restrictive RLS. No live
  migration was run.
- **Runtime/API:** tenant project list/create/detail/rename/content-scope and
  resource routes use server-computed capabilities. Super-admin global binding
  routes remain separate.
- **Frontend:** lazy project pages and server-gated navigation; no project role or
  membership system was introduced.
- **Security:** global roles do not imply workspace access; sub-tenant/SSO and
  expired/revoked support access are denied. DTOs exclude legacy mappings, raw
  configs, baselines, secret refs and vendor errors.

## Verification

- Core project tests **7/7**, root UI **23/23**, full Core **941/941**.
- Frontend typecheck and production build passed; total JS 3,969,411/4,000,000
  bytes and eager main 1,122,055/1,150,000 bytes.
- Live cross-tenant/sub-tenant staging verification remains pending.
