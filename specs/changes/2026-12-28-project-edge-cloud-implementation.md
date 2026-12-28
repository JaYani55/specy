# 2026-12-28 — Edge-Cloud, storage and project content implementation

## Summary

Implemented the code phases of `specs/plans/project-edge-cloud-content-lifecycle.md`
across Core, PluraDash and edge-runtime: global deletion guards, provider
lifecycle inventory/finalization, shared storage reservations and usage,
Edge-Cloud registry/API/UI, content inventory/assignment, and vertical topology.
D1–D7 are confirmed. Live staging and production rollout gates remain open.

## Files Added

- `api/lib/mediaSignature.ts`, `projectContent.ts`, `resourceLifecycle.ts`,
  `tenantStorageMount.ts`, `tenantStorageReservation.ts`
- `migrations/202612280001_project_resource_deletion_guards.sql`
- `migrations/202612280002_tenant_storage_bucket_accounting.sql`
- `migrations/202612280003_project_content_inventory.sql`
- `src/components/projects/ProjectContentInventory.tsx`
- `tests/projectResourceLifecycle.test.mjs`, `tests/tenantStorageMount.test.mjs`,
  `tests/ui/projectContentInventory.test.tsx`
- `specs/changes/2026-12-28-project-edge-cloud-implementation.md`

## Files Changed

- **Lifecycle/providers:** `api/lib/bindingHooks.ts`,
  `bindingProviderValidation.ts`, `deployTargetHooks.ts`, `projectLifecycle.ts`,
  `projectService.ts`, `projectTypes.ts`, `routes/projects.ts`
- **Storage/media:** `api/lib/mediaStorage.ts`, `tenantStorageHooks.ts`,
  `tenantStorageMgt.ts`, `routes/media.ts`
- **Runtime:** `packages/edge-runtime/index.ts`, `package.json`, `README.md`;
  root `package.json` and `package-lock.json` (edge-runtime `0.3.0`)
- **Frontend:** `src/components/pagebuilder/ImageUploader.tsx`,
  `src/pages/ProjectDetail.tsx`, `src/services/projectService.ts`,
  `src/types/project.ts`
- **Registration/docs:** `scripts/lib/migration-order.mjs`,
  `specs/agents/edge-runtime.md`, `plugin-hooks.md`, `r2-file-storage.md`,
  `specs/plans/README.md`, `specs/plans/project-edge-cloud-content-lifecycle.md`,
  `specs/platform/core-projects.md`, `project-resource-bindings.md`
- **Tests:** `tests/coreProjects.test.mjs`, `edgeRuntime.test.mjs`,
  `pluradashCfR2Provider.test.mjs`, `tests/ui/projects.test.tsx`

PluraDash additions/changes are recorded separately in
`plugins/pluradash/specs/changes/2026-12-28-edge-cloud-implementation.md` and are
not part of the Core repository.

## Impact Analysis

- **Database:** three ordered, idempotent Core migrations add global deletion
  guards/standalone operations, composite mount/object identity with atomic
  quota reservations, and transactional content assignment/content permissions.
  PluraDash migrations `044`/`045` include matching guarded downmigrations.
- **Runtime:** project deletion detaches before retain/external deletion and
  checks live bindings globally. Default and Edge-Cloud writes share owner and
  workspace quota enforcement. Customer workers perform Edge-Cloud object I/O;
  edge-runtime `0.3.0` adds optional catalog reserve/finalize/release/delete
  callbacks without transporting object bytes through Core.
- **API surface:** adds content inventory/batch assignment, workspace storage
  usage, `storage.mount.resolve`, provider lifecycle inventory/finalization,
  Edge-Cloud list/reassign/delete and customer reservation endpoints. Existing
  technical provider/API/wrangler identifiers and read/list behavior remain
  compatible.
- **Frontend:** Edge-Cloud labels, registered-unbound/bound bucket cards and
  usage, bind/detach/reassign/delete actions, tabbed content assignment, product
  counts, and vertical Workspace → Project → Binding → Deploy Target topology
  with accessible list parity.
- **Security:** global cross-project deletion guards, per-resource locking,
  admin-only external deletion, dual content permissions, mount-scoped signatures,
  fail-closed external mount resolution, safe DTO allowlists and no default
  bucket fallback.
- **Bundles:** total JS **3,992,718/4,000,000 bytes** (7,282 remaining), eager
  main **1,125,498/1,150,000 bytes** (24,502 remaining). No ceiling was raised.

## Verification

- `npm run typecheck` and `npm run typecheck:edge-runtime` passed.
  `npm run typecheck:api` retains the known **72** generated/plugin diagnostics;
  none reference changed files.
- `npm test` after the production build: **950/950 passed**, including migration
  order and bundle budgets.
- `npm run test:ui`: **31/31 passed**. PluraDash Vitest: **48/48 passed**.
- `npm run build`: passed, including **33** registered hook targets.
  `npm run hooks:sync -- --lint`: passed.
- `npm run lint`: **0 errors**, 11 existing warnings outside these changes.
- `npm run test:perf`: **1/1 passed** — FCP **428 ms**, LCP **656 ms**, JS
  **315 KB**, two long tasks.
- Dev smoke: Vite `/projects` returned **200**. Wrangler started; storage usage,
  content inventory, reservation and bucket probes each returned expected **401**.
- `plugin.json` parses successfully; Core and PluraDash `git diff --check` pass.

## Open Gates

`SUPABASE_ACCESS_TOKEN` is absent. No live migration, PostgreSQL
RLS/concurrency test, authenticated two-workspace/two-project flow, real
Cloudflare object operation, hook database backfill/`--check`, edge-runtime
publication, clean external install or deployed customer-worker verification was
performed. Production rollout is not claimed.
