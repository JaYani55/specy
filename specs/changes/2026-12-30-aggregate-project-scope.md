# Aggregate project-scope correction

## Summary

Added the missing change record for `202612300004_aggregate_project_scope.sql` and its focused regression coverage.

Product/event aggregate RPCs set the existing `specy.event_page_write` guard while inserting their canonical page. The corrected `validate_core_content_project_scope()` trigger inherits the already-authorized schema's `project_id` only when all of these conditions hold:

- the row is a `pages` row;
- `project_id` is NULL;
- `schema_id` is present; and
- `specy.event_page_write` is `on`.

Inheritance happens before tenant and `projects.write` validation. Shared schemas, ordinary direct writes, and the later catalogue repair tail retain their existing behavior. The related ordinary schema-page insert path also carries the authorized schema's `project_id` instead of dropping it.

Product public-ID authorization and public-spec delivery are separate changes and are not folded into this migration record.

## Files Added

- `migrations/202612300004_aggregate_project_scope.sql`
- `tests/projectAggregateScope.test.mjs` — aggregate-scope, ordinary-page scope, ordering, and related product-authorization wiring contracts
- `specs/changes/2026-12-30-aggregate-project-scope.md`

## Files Changed

- `scripts/lib/migration-order.mjs` — registers migration 004 before `202610120001_repair_catalogue_product_aggregate_rpcs.sql`; migrations 005–009 are covered by their own change record.
- `api/routes/schemas.ts` — the ordinary page-insert path preserves `schema.project_id`; unrelated public-spec hunks in the same file require their own change record.
- `specs/plans/specy-runtime-specy-cli.md` — removes aggregate project scope from the list of changes still lacking a complete record.

## Impact analysis

- **Database:** idempotently replaces `public.validate_core_content_project_scope()`. Migration 004 was applied to the connected **development** Supabase at `2026-12-30T19:02:10.938Z` through the direct workspace migration runner before the file was committed. Its `public.deployment_state` row therefore records `commit = workspace`. The current file matches the recorded checksum, and a subsequent dry run reported no pending or drifted migrations. No production migration was applied.
- **Runtime:** aggregate canonical pages retain their authorized project scope; shared schemas remain shared. No background worker or deployment-engine behavior changed.
- **API surface:** no endpoint was added or removed. Ordinary schema-page creation preserves the schema's project scope. Product authorization and public-spec response changes are outside this record's scope.
- **Provenance:** committing the identical file does not reapply it or retroactively rewrite the dirty-workspace application history. Editing the SQL would create checksum drift and require an intentional replay.

## Verification

- Focused migration/order suite: **16/16 passed**, including `tests/coreMigrations.test.mjs` and `tests/projectAggregateScope.test.mjs`.
- Live development ledger confirms migration 004 is `applied`; local and recorded checksums match.
- `npm run migrations -- --dry-run`: **no pending and no drifted core migrations**.
- Restricted multi-user behavior and the complete live migration/RLS matrix remain separate verification gates; this record is not production approval.
