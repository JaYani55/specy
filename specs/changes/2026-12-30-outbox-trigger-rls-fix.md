# 2026-12-30 — Outbox trigger RLS fix

## Summary

Fixed the blog-save failure `new row violates row-level security policy for table "edge_sync_outbox"` and audited the repository for the same trigger/RLS defect class.

**Root cause:** `edge_sync_outbox` intentionally has SELECT-only RLS policies, but its event trigger functions executed as `SECURITY INVOKER`. A dashboard user saving a blog therefore attempted the outbox INSERT as themselves, with no INSERT policy. The recent project-scope function replacement preserved that defect, and the newer schema trigger repeated it.

The correction uses `ALTER FUNCTION ... SECURITY DEFINER` so the latest function bodies are preserved while outbox inserts execute as the function owner. It does **not** add an INSERT policy or allow users to forge events.

## Similar defect found and fixed

`public.sync_tenant_storage_allocation_usage()` had the same problem: direct storage-object writes are allowed for owners, but the trigger updated the admin-managed `tenant_storage_allocations` table as the triggering user. It now runs as `SECURITY DEFINER` too, preserving its existing tenant/user predicates and shared-quota semantics.

The audit also confirmed:

- `edge_sync_outbox_notify` was already `SECURITY DEFINER` and was not changed.
- `bump_product_version_after_page_update` and `delete_event_page_after_event_delete` are intentionally `SECURITY INVOKER`; their caller-scoped permission checks were not broadened.
- No additional outbox INSERT paths exist in Core or PluraDash migrations.

## Files Added

- `migrations/202612300003_outbox_trigger_rls_fix.sql` — idempotent function-security and privilege correction.
- `tests/outboxRlsRegression.test.mjs` — regression contracts for producer security, preserved bodies, and drain privileges.
- `specs/changes/2026-12-30-outbox-trigger-rls-fix.md` — this record.

## Files Changed

- `scripts/lib/migration-order.mjs` — registers the correction above the catalogue repair tail.
- `specs/platform/multi-tenancy.md` — documents trigger execution and drain privileges.
- `AGENTS.md` — registers this record.

## Impact Analysis

- **Database:** one additive, idempotent migration. No tables or policies are broadened. Existing project-aware old/new scope events, polymorphic version handling, and shared storage accounting bodies are preserved through `ALTER FUNCTION` rather than replaced.
- **Runtime:** page/schema/object/grant/policy/sub-tenant events and storage usage counters can be written by their triggers without requiring dashboard users to have direct outbox/allocation write privileges.
- **API:** no route shape changes. `claim_edge_sync_outbox` and `mark_edge_sync_outbox_sent` remain `SECURITY INVOKER` and are executable only by `service_role`.
- **Security:** direct INSERT/UPDATE/DELETE on `edge_sync_outbox` is revoked from `anon` and `authenticated`. Drain RPC execute privileges are revoked from `PUBLIC`, `anon`, and `authenticated`, then granted only to `service_role`. Source-row RLS remains authoritative for every event.
- **Compatibility:** no compile/deploy or content DTO changes. `@specy/cli` remains **0.1.0 / protocol 1**.

## Verification

- Focused regression and migration-order tests: **9/9 passed**.
- Full Core suite after the production build: **1011/1011 passed**.
- Root UI: **46/46 passed**.
- Frontend typecheck and production build: passed, including bundle budgets.
- ESLint: **0 errors**; 11 unrelated existing warnings remain.
- Repository-wide audit found no additional outbox INSERT paths and no other unreviewed invoker trigger writes beyond the storage usage case fixed here.

## Open Gates

- Apply `202612300003_outbox_trigger_rls_fix.sql` twice on disposable Postgres and prove blog create/update, schema changes, grant/policy changes, sub-tenant purge, and storage-object insert/update/delete with real non-admin users.
- Verify a non-admin cannot directly insert/update/delete outbox rows or call claim/mark-sent, while the service-role drain still works.
- No live migration or production data was changed during this fix.
