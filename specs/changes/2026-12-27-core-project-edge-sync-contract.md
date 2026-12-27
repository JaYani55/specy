# 2026-12-27 — Core project Edge-sync contract (Phase 6)

## Summary

Implemented the Core envelope and runtime contracts for the selected **dedicated
project DB** model. This does not enable shared multi-project use of one Edge-DB.

## Files Added

- `migrations/202612270004_project_edge_sync_scope.sql`
- `specs/changes/2026-12-27-core-project-edge-sync-contract.md`

## Files Changed

- `scripts/lib/migration-order.mjs`
- `api/lib/queueEvents.ts`
- `packages/edge-runtime/index.ts`, `package.json`, `README.md`
- `package.json`, `package-lock.json` — runtime `0.2.0`
- `tests/edgeRuntime.test.mjs`
- `specs/agents/edge-runtime.md`, `specs/platform/core-projects.md`
- `specs/plans/core-projects-resource-access.md`

## Impact Analysis

- **Outbox:** entity/schema/grant envelopes carry nullable `projectId`. Shared
  events fan out; project events route to one DB. Scope moves emit old and new
  events so source mirrors converge.
- **Runtime:** D1 `0.2.0` requires matching `_specy_project_config` tenant/project
  pins and applies shared-or-current-project predicates to pages, objects and
  grants. Identity objects passed back into methods must match the generated pin.
- **Security:** missing/different config pins fail closed. Shared rows remain
  visible in every dedicated DB; other-project rows are denied in SQL and JS.
- **Compatibility:** `0.2.0` is a new artifact version; no published `0.1.0`
  artifact is mutated. External registry publication remains pending.

## Verification

- Edge-runtime **9/9**, repeated successfully three times, including two-project
  isolation and wrong-config denial.
- Plugin consumer suite includes two-project/two-tenant direct/queued reconcile,
  forged events and project/shared scope moves; actual plugin suite **34/34**.
- Live D1 migration and deployed customer-Worker verification remain pending.
