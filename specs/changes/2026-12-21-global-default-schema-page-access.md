# 2026-12-21 — Global Default Schema Pages Openable By Workspace Accounts

## Summary

Fixed the regression where a workspace account could **see** content entries
under the seeded global default schemas (`blog`, `service-product`) in the
Pages console but got **"PageBuilder could not open this content"** when
opening them — even for their own posts.

### Root Cause

- `migrations/page_schemas.sql` seeds the default schemas as **global**
  resources: `tenant_id = null`, `owner_user_id = null`, `is_default = true`.
  RLS (`202606200001_page_schema_visibility_fix.sql`) shows them to every
  authenticated user ("default schemas are global resources",
  `specs/platform/multi-tenancy.md` §Migration 7).
- Pages created under a global schema via the **API/MCP path**
  (`api/routes/schemas.ts` POST) omit `tenant_id`, so the `pages.tenant_id`
  column default (`current_tenant_id()`) stamps the creator's active workspace.
- The console contradicted this model in two places:
  1. `PageBuilderPage` required `(page.tenant_id ?? null) === (schema.tenant_id ?? null)`
     — always false for a workspace-stamped page under a global schema.
  2. `savePage` enforced the same mismatch and filtered updates with
     `.is('tenant_id', null)` / forced `tenant_id: null` on insert, so both
     opening and saving failed.
- Note: `getPagesBySchema` intentionally does not filter by tenant when the
  schema is global, so published pages of other workspaces remain visible in
  the list (read-only, RLS-governed) — consistent with the global-resource
  model. This is unchanged.

### Fix

- New pure helper `pageMatchesSchemaTenant(schemaTenantId, pageTenantId)`
  (`src/utils/schemaTenantAccess.ts`): tenant-bound schemas require an exact
  match; global schemas (`tenant_id` null) are tenant-agnostic containers.
- `PageBuilderPage` uses the helper for the open-page guard.
- `savePage` uses the helper for the update guard, keeps the page's **own**
  tenant in the update filter, and omits `tenant_id` on insert for global
  schemas (DB default stamps the creator's active workspace — consistent with
  the API path and giving workspace members shared edit rights via
  `can_access_owned_row`).

## Files Added

- `src/utils/schemaTenantAccess.ts`
- `tests/schemaTenantAccess.test.mjs`

## Files Changed

- `src/features/page-builder/PageBuilderPage.tsx` — open guard uses
  `pageMatchesSchemaTenant`.
- `src/services/pageService.ts` — `savePage` tenant guard, update filter and
  insert stamping aligned with the global-schema model.

## Impact Analysis

- **Database:** none (no migration; existing data — workspace-stamped pages
  under global schemas — becomes editable instead of orphaned).
- **Runtime:** frontend only; the API page CRUD already followed the
  page-stamped-tenant model.
- **API surface:** none.
- **Core vs. plugin boundary:** core-only change; no hooks or plugin surface.
