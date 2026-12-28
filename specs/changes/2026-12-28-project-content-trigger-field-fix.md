# 2026-12-28 — Shared content-scope trigger record-field fix

## Summary

A rollback-safe live Postgres diagnostic reproduced the reported standard-form
assignment failure with the exact payload. The cause was not permissions,
optimistic versioning or a missing `202612280004` migration:

- SQLSTATE: `42703`
- Message: `record "new" has no field "source_product_id"`
- `projects.write`, `forms.write` and workspace-admin checks: all true
- Expected timestamp: exact match
- Typed form path and registration objects from `202612280004`: present

The shared `validate_core_content_project_scope()` trigger directly referenced
`NEW.source_product_id`, `NEW.schema_id` and `NEW.type`. PL/pgSQL validates record
fields while preparing expressions, even when the corresponding `TG_TABLE_NAME`
branch is false at runtime. A forms update therefore failed while preparing the
objects-specific expression. Migration `202612280005` reads these table-specific
fields through `to_jsonb(NEW/OLD)` and maps the error to an actionable migration
message.

## Files Added

- `migrations/202612280005_fix_content_scope_trigger_fields.sql`
- `specs/changes/2026-12-28-project-content-trigger-field-fix.md`

## Files Changed

- `scripts/lib/migration-order.mjs`
- `api/lib/projectContentError.ts`
- `tests/projectContentAssignment.test.mjs`
- `postgres-tests/projectContentAssignment.test.mjs` (gitignored live diagnostic;
  now also reports `jsonScopeTrigger`)
- `specs/platform/core-projects.md`
- `specs/plans/project-edge-cloud-content-lifecycle.md`

## Impact Analysis

- **Database:** one new ordered, idempotent migration replaces only the shared
  trigger function. No table, role, policy, token or content data changes. The
  previously applied `202612280004` file is untouched, avoiding checksum drift.
- **Runtime:** common fields (`id`, `tenant_id`, `project_id`) remain typed.
  Table-specific fields are read as JSON, preventing record-field validation on
  tables that do not contain them. Existing scope, registration-pair and
  page/schema rules are preserved.
- **API surface:** SQLSTATE `42703` / `has no field` now returns HTTP 503 with
  `content_assignment_migration_required` and guidance for `202612280005` instead
  of the generic assignment failure. Raw database details remain excluded.
- **Rollback:** reapplying `202612280004` restores the previous function but also
  reintroduces the bug; rollback should therefore keep assignment disabled. No
  data rollback is required. No rollback was executed.

## Verification

- The gitignored live diagnostic reproduced the exact error and verified that its
  subtransaction left the form unchanged.
- Unit regressions cover the SQLSTATE mapping and prohibit direct
  `NEW/OLD.type`, `NEW/OLD.source_product_id` and `NEW/OLD.schema_id` access in
  the replacement function.
- `npm run build` and post-build `npm test`: **955/955 passed**, including
  migration order and bundle budgets.
- `npm run test:ui`: **32/32 passed**. Frontend typecheck passed;
  `typecheck:api` retains the known **72** generated/plugin diagnostics, none in
  changed files. ESLint: **0 errors**, 11 pre-existing warnings.
- The live diagnostic now additionally requires `typedFormPath`,
  `jsonScopeTrigger`, `registrationHelperExists` and
  `registrationLinkProjectColumnExists` all to be true before it can pass.

## Open Live Gate

`202612280005` has not been applied by the coding agent; no PAT is available in
its shell. In the diagnostic user's shell, replay the named migration and rerun
`npm run test:postgres -- projectContentAssignment`. The expected result is
`outcome: success_rolled_back` with `codeVersion.jsonScopeTrigger: true` and an
unchanged before/after form state. Live success is not claimed until that run.
