# 2026-12-30 — Project Control Center foundation

## Summary

Implemented the Phase 1 foundation for the shared Project Control Center used by Specy Console and `@specy/cli`.

- Added backward-compatible project `access_mode` (`workspace` default / `restricted` opt-in) and `project_access_grants` for users and workspace roles.
- Added effective per-project capability evaluation, accessible-project filtering, restricted-project 404 handling, and admin grant/mode routes.
- Added the shared `GET /api/projects/:projectId/control-center` DTO with effective capabilities, assigned content, explicit shared references, bindings, integer versions, and active-target metadata. It does not compile.
- Added `GET /api/workspaces` and optional PAT `workspaceId` exchange with membership verification, pin preservation, and per-workspace session caching.
- Applied project authorization to content, schema/spec, product aggregate, Object, deploy-target, PluraDash Edge-DB, and existing R2 paths.
- Added safe schema repository export and project-assigned schema creation.
- Added integer page `content_version` and reused Object `version` for optimistic updates. Legacy callers may omit `expected_version`; repository sync will require it.

CLI profile/TUI work and repository snapshot synchronization have not started. No live migration or external infrastructure was modified.

## Files Added

- `migrations/202612300001_project_control_center.sql` — idempotent access modes/grants, capability RPCs, accessible-project filtering, and page version trigger.
- `api/lib/projectControlCenter.ts` — shared Control Center DTO and grant/mode administration.
- `api/lib/workspaceCatalog.ts` — caller-scoped authorized workspace catalog.
- `api/lib/repositorySchemas.ts` — safe schema export and project-assigned creation.
- `api/lib/contentVersion.ts` — integer version parsing and conflict handling.
- `tests/projectControlCenter.test.mjs` — behavior and explicitly labeled wiring contracts.
- `tests/ui/projectControlCenterAuth.test.js` — executable restricted/workspace authorization and workspace catalog tests.
- `tests/ui/repositorySchemas.test.js` — schema assignment and secret-exclusion tests.
- `specs/changes/2026-12-30-project-control-center-foundation.md` — this record.
- `plugins/pluradash/specs/changes/2026-12-30-project-control-center-edge-db.md` — plugin-local record.

## Files Changed

- `AGENTS.md` — registers the plan and implementation change records.
- `scripts/lib/migration-order.mjs` — registers the new migration above the catalogue repair tail.
- `api/index.ts` — maps `BindingValidationError` to its intended HTTP status/code.
- `api/lib/apiTokens.ts` — optional workspace-scoped PAT exchange, pin preservation, and per-workspace cache keys.
- `api/lib/productAggregateService.ts` — includes canonical page project scope in aggregate reads.
- `api/lib/projectAuthz.ts` — project-scoped capabilities, accessible IDs, restricted 404s, and content/schema authorization helpers.
- `api/lib/projectContent.ts` — exposes integer content versions in inventory DTOs.
- `api/lib/projectService.ts` — filters project lists through accessible project IDs.
- `api/lib/projectTypes.ts` — adds access-mode/content-management metadata and inventory versions while preserving the legacy RPC shape.
- `api/routes/objects.ts` — project-aware Object mutations and integer version checks.
- `api/routes/products.ts` — canonical-page and current/target-schema authorization for product aggregates.
- `api/routes/projects.ts` — Control Center, access-mode, and grant-admin routes.
- `api/routes/schemas.ts` — repository export/create and project-aware content mutations.
- `api/routes/selfWorkspaces.ts` — authorized workspace catalog route.
- `api/routes/specs.ts` — schema/spec and source/target-workspace authorization.
- `api/routes/tokens.ts` — optional `workspaceId` PAT exchange and `expires_in` response metadata.
- `plugins/pluradash/api/edgeDb.ts` — selected-project authorization for dedicated Edge-DB routes; legacy workspace DB path preserved.
- `plugins/pluradash/tests/edgeDbProvisioning.test.ts` — mocks and asserts the project authorizer.
- `vitest.config.ts` — includes JavaScript API behavior tests without pulling the server graph into the frontend TypeScript project.
- `specs/platform/core-projects.md`, `specs/auth/rbac-two-tier-tenancy.md`, `specs/agents/producer-cli.md`, `specs/plans/README.md`, `specs/plans/repository-control-center-cli.md` — implementation status and contracts.
- `plugins/pluradash/specs/project-resource-bindings.md` — plugin authorization contract.

## Impact Analysis

- **Database:** one additive, idempotent Core migration. Adds `projects.access_mode`, `project_access_grants`, and `pages.content_version`; reuses `objects.version`. Grant rows have RLS enabled without browser policies and are administered through authorized server routes. Existing projects default to `workspace`. **Not applied to a live database.**
- **Runtime:** project-scoped capability RPCs now guard project detail and content/resource mutations. Project lists use accessible IDs. Restricted projects return 404 when read access is absent; missing operation capabilities return 403. Root membership and support-grant liveness remain mandatory.
- **API:** adds Control Center, access-mode/grant, workspace catalog, and schema export/create routes. PAT exchange accepts optional `workspaceId` without changing existing calls. Schema creation requires `projectId`; integer `expected_version` is additive for legacy routes and mandatory for the later repository-sync path.
- **Security:** tenant/project mismatches fail closed, PAT pins cannot be widened, workspace caches are separated, and schema exports exclude registration codes and revalidation secret values. Console and CLI consume effective capabilities rather than duplicating grant logic.
- **Frontend:** no Console Control Center views were added. Current measured JS is **4,005,418 bytes**, below the actual **4,100,000-byte ceiling** and leaving **94,582 bytes** of headroom. Future views must be lazy-loaded and fit within that headroom or free additional measured space; no budget increase was made.
- **Compatibility:** existing workspace mode, legacy capability DTO shape, public schema delivery, registration callbacks, legacy workspace Edge-DB routes, and optional version checks remain supported.

## Verification

- `npm test` after the production build: **998/998 passed**, including **7/7** frontend bundle-budget checks.
- `npm run test:ui`: **43/43 passed**, including restricted 404 vs capability 403, legacy workspace behavior, workspace catalog mapping, schema assignment, and secret exclusion.
- PluraDash Vitest: **105/105 passed**.
- `npm run typecheck`: passed.
- `npm run build`: passed, including registry/hook lint and frontend typecheck.
- `npm run typecheck:api`: all touched files had no filtered diagnostics. The full command still exits 2 on pre-existing generated `api/plugin-metadata.ts` and unrelated plugin diagnostics.
- `node --test tests/coreMigrations.test.mjs`: **7/7 passed**.
- `npm run dev:api` smoke: root **200**; unauthenticated workspace, Control Center, schema export, and schema creation routes **401**; malformed PAT `workspaceId` **400**. Authenticated happy-path verification remains gated on the disposable migration.

## Open Gates

- Apply the migration twice on disposable Postgres and prove direct A/B/C access behavior with real rows, RLS, and RPCs.
- Verify interactive OAuth workspace refresh and live PAT `workspaceId` membership/pin behavior.
- Phases 2–4 are implemented in the satellite and Core (see `2026-12-30-repository-snapshots-content-sync.md` and `plugins/specy-cli/specs/changes/2026-12-30-cli-phase3-4-bindings-repository-sync.md`). Aggregate event/product sync remains a Phase 5 workflow gate.
- Frontend JS measures 3,976,478 bytes after the development-only Terser pass, leaving 123,522 bytes below the 4,100,000-byte ceiling; the lazy Console panel is included.
- Complete live Edge-DB/R2/Cloudflare and multi-user staging verification. No live infrastructure was changed during this slice.
