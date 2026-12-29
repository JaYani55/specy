# 2026-12-29 — Atomic content-assignment repair

## Summary

Diagnosed the reported product and page-schema assignment failures with rollback-safe live Postgres diagnostics. They were separate defects, not a batch-size problem:

- Products failed with SQLSTATE `22P02`: `invalid input syntax for type uuid: "2"`. Migration `202612280005` incorrectly cast the integer `objects.source_product_id` to UUID during product-object synchronization.
- Page schemas failed with SQLSTATE `42703`: `record "v_row" has no field "source_product_id"`. The batch RPC still accessed a table-specific field through a generic record even though the JSON trigger fix was installed.

`202612290002_fix_content_assignment_record_types.sql` canonically replaces the affected trigger, product-aggregate RPC and batch RPC. It uses integer product-source comparisons and JSON-based generic-row access.

The schema’s three referencing pages are the three reported products. Rather than requiring a manual retry order, the implementation now supports **confirmed atomic dependency expansion**. A page-schema item may carry `includeDependencies: true`; the UI sets it only after the dependency-impact confirmation. The RPC moves dependent product aggregates/plain pages and the schema in one all-or-nothing transaction. Omitting the flag preserves the existing scope protection, and cancelling sends no mutation.

## Files Added

- `migrations/202612290002_fix_content_assignment_record_types.sql` — idempotent canonical trigger/product/batch RPC replacements with atomic dependency expansion.
- `specs/changes/2026-12-29-content-assignment-record-type-fix.md` — this record.
- `postgres-tests/projectContentAssignmentReport.test.mjs` — gitignored project-specific diagnostic and rolled-back fix preview; not a committed test artifact.

## Files Changed

- `scripts/lib/migration-order.mjs` — registers the correction above the mandatory catalogue repair tail.
- `api/lib/projectContentError.ts` — maps UUID/type errors to `202612290002`, distinguishes `v_row` from `NEW`, and points to confirmed dependency inclusion for scope conflicts.
- `api/lib/projectContent.ts`, `api/routes/projects.ts` — validate and forward `includeDependencies` only for page schemas; log SQLSTATE plus the safe mapped protocol code; return `dependentPages`.
- `api/lib/projectTypes.ts`, `src/services/projectService.ts` — carry the optional request flag and dependent-page result count.
- `src/components/projects/ProjectContentInventory.tsx` — requests explicit confirmation and submits schema dependencies atomically; cancellation performs no mutation.
- `tests/projectContentAssignment.test.mjs` and `tests/ui/projectContentInventory.test.tsx` — cover type/record errors, atomic expansion wiring, confirmation, flag forwarding and cancellation.
- `specs/platform/core-projects.md` — documents the confirmed causes, corrective migration and atomic dependency contract.

## Impact Analysis

- **Database:** one new ordered, idempotent Core migration. No table/data rewrite and no role/policy change. It replaces only the content-scope trigger, product-aggregate RPC and batch-assignment RPC, and reasserts service-role-only execution. **Not applied persistently to the live database.**
- **Runtime:** product-object synchronization retains integer IDs; generic rows avoid PL/pgSQL record-field errors. Confirmed schema expansion locks dependent rows, rechecks product versions/permissions, defers the selected schema and final reference validation to the outer batch, and revalidates all resulting references before commit.
- **Safety:** other-project pages are never moved implicitly. Expansion is limited to 250 referencing pages per schema. Duplicate product selections are processed once. Without explicit `includeDependencies`, previous behavior is unchanged.
- **API:** observed type/record failures return actionable migration guidance instead of generic errors. Assignment results add `dependentPages`. Raw database messages and values are not returned.
- **Frontend:** the confirmation states the dependent impact. Only confirmed schema items carry the flag; cancellation performs no request.
- **Compatibility:** existing migrations are unchanged; fresh installs and repaired databases converge through the new canonical definitions. The mandatory catalogue repair migration remains last.

## Verification

- Live rollback-safe diagnostics reproduced the exact `22P02` and `42703` errors and verified unchanged content state.
- Rolled-back previews executed the new migration against the exact payloads:
  - three products: `success_rolled_back`, `productAggregates: 3`, `dependentPages: 3`;
  - schema without the flag: expected `23503` scope protection;
  - **the original schema request with `includeDependencies: true`: `success_rolled_back`, `productAggregates: 3`, `dependentPages: 3`, `updatedItems: 1`**.
- The preview verified `integerSourceProductId: true`, `jsonBatchRow: true`, and `dependencyExpansion: true`, and confirmed that content state and persistent function definitions were unchanged afterward.
- Focused Core/migration/catalogue tests: **17/17 passed**.
- Focused inventory UI tests: **7/7 passed**, including explicit flag forwarding and cancellation.
- Frontend typecheck passed; touched API files had no filtered diagnostics. Full API typecheck retains unrelated existing diagnostics.
- Full Core suite after the production build: **988/988 passed**; full root UI: **36/36 passed**.
- Production build and bundle budgets passed; Playwright performance: **1/1 passed** (FCP 372 ms, LCP 604 ms, JS 315 KB, 2 long tasks).
- Vite `/projects` and Wrangler `/` returned HTTP 200; an unauthenticated expanded-assignment POST returned HTTP 401.
- Changed-document links: **3/3 resolved**; diff hygiene passed.

## Owner-Controlled Rollout

Live migration and deployment remain owner-controlled; no persistent live migration or deployment was performed by the coding agent. The owner can review and apply `202612290002_fix_content_assignment_record_types.sql` directly. The original schema assignment then works through the confirmed atomic dependency flow—no manual products-first retry or other workaround is required.
