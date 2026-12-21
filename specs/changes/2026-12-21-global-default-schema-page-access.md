# 2026-12-21 — Cross-Tenant Content Leak On Global Schema Listings

## Summary

Workspace accounts still saw **other accounts' content** in the pages list of
the global default schemas (`blog`, `service-product`).

### Root Cause

`getPagesBySchema` filtered by tenant only when the schema had one — global
schemas have `tenant_id = null`, so no filter was applied and every page under
the schema that RLS lets through (own + any workspace's published pages) was
listed. `getSchema`'s `page_count` had the same leak.

### Fix

- Migration `202612210001_global_schema_page_tenant_backfill.sql`: pages under
  global schemas with `tenant_id null` (legacy console-created rows) are
  stamped with their owner's default workspace, establishing the invariant
  "pages under global schemas carry their creator's workspace". Idempotent.
- `getViewerPageScope` (`src/services/pageService.ts`): for global schemas,
  the pages list and page count are scoped to the viewer's active workspace
  tenant (session claim) plus the viewer's own legacy null-tenant rows.
  Tenant-bound schemas keep the exact filter.

## Files Added

- `migrations/202612210001_global_schema_page_tenant_backfill.sql`
  (registered in `scripts/lib/migration-order.mjs`)

## Files Changed

- `src/services/pageService.ts` — `getViewerPageScope`, scoped list + count.
- `src/utils/schemaTenantAccess.ts` — `pageMatchesSchemaTenant` rule.
- `tests/schemaTenantAccess.test.mjs`

## Follow-up: Console Schema List Scoped (2026-12-21, later)

Workspace accounts should not be confronted with unrelated global default
schemas. `getSchemas` accepts `hideUnusedGlobalDefaults` + `isSuperAdmin`:
the Pages console hides global defaults (`tenant_id null`) for non-super-admin
viewers **unless the workspace actively uses them** (has pages under them).
Workflows needing the full registry (e.g. `EventForm`) keep the unfiltered
list. The schema detail page stays reachable by URL so existing frontend
registrations against global schemas remain manageable.

## Impact Analysis

- **Database:** one idempotent backfill migration (see above).
- **Runtime:** frontend only otherwise.
- **API surface:** none.

---

# 2026-12-21 — Public Schema Resolution Fallback + API-Slug Diagnostics

## Summary

Fixed `404 {"error":"Schema \"blog\" not found"}` on the public delivery
endpoints (`/api/schemas/:slug/spec`, `/spec.txt`, `/manifest`, `/pages`,
`/pages/:pageSlug`) even though the console lists the schema.

### Root Cause

Since `202609300001_tenant_local_page_schema_slugs.sql` the human slug is only
unique **per tenant**, while public delivery addresses schemas exclusively by
the globally unique `api_slug`. Schemas created from templates (e.g. a
workspace copy of the bundled `blog` template) receive a **UUID api_slug**, so
a frontend addressing `/api/schemas/blog/…` 404s even though the console
resolves the schema by (tenant, slug). The console never displayed the
api_slug, making this misconfiguration undiagnosable.

### Fix

- New `resolvePublicSchema` (`api/lib/schemaLookup.ts`) used by all five public
  delivery endpoints. Resolution order: ① exact `api_slug` (authoritative),
  ② legacy fallback `slug = X AND tenant_id IS NULL` (the seeded global default
  schemas), ③ 404 with a diagnostic hint when only workspace-owned schemas use
  that human slug (the hint never reveals another tenant's api_slug). For
  unauthenticated callers RLS still filters every candidate query.
- The `/pages/:pageSlug` endpoint now distinguishes "schema not found" from
  "schema is not publicly registered".
- Console (`PagesSchemaDetail`): when `api_slug ≠ slug`, the header shows the
  API slug with click-to-copy so public frontend configurations use the right
  identifier.

## Files Added

- `api/lib/schemaLookup.ts`
- `tests/publicSchemaLookup.test.mjs`

## Files Changed

- `api/routes/schemas.ts` — the five public delivery endpoints use
  `resolvePublicSchema`; `frontendManifest.ts` exports `ManifestSchema`.
- `src/pages/PagesSchemaDetail.tsx` — API slug display/copy in the header.

## Impact Analysis

- **Database:** none.
- **Runtime:** public delivery endpoints gain one extra query only on the 404
  path (hint lookup); happy paths unchanged (first query resolves).
- **API surface:** 404 bodies may now carry a hint suffix; resolution adds the
  legacy global-slug fallback. No request/response contract changes otherwise.
- **Core vs. plugin boundary:** core-only change.

---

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
