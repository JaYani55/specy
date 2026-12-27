# 2026-12-27 — PluraDash bindings flowchart (Phase 2)

## Summary

Implemented the tenant-admin PluraDash bindings flowchart as Phase 2 of
`specs/plans/core-projects-resource-access.md`: a lazy React Flow v12 canvas and
accessible list backed by one read-only graph DTO and a deterministic four-column
mapper. The implementation preserves the Core/plugin boundary, keeps React Flow
out of the eager chunk, and adds explicit bind/verify/detach flows without
per-node browser requests or live vendor calls in the graph GET.

Core changes are limited to same-tenant authorization for the existing binding
verify/detach service, deterministic missing-only plugin dependency installation,
measured bundle-budget coverage, and plan documentation. PluraDash implementation
files remain in the separate plugin repository.

## Follow-up (same day)

Later Core Projects phases replaced tenant-admin-only graph access with the
project capability matrix, canonicalized the DTO to version 2 with Core project
UUIDs (legacy repository fallback), and added R2 resources beside D1. The Core
authorization correction below was superseded by
`specs/platform/core-projects.md` §3; this record's authorization statement is
the Phase-2-time state.

## Files Added (Core)

- `scripts/lib/plugin-dependencies.mjs` — merges generated install state with
  current workspace manifest dependencies and selects only missing packages.
- `tests/pluginDependencies.test.mjs` — manifest merging, missing-only installs,
  invalid-input handling, and lockfile-preservation wiring tests.
- `specs/changes/2026-12-27-pluradash-bindings-flowchart.md` — this record.

## Files Changed (Core)

- `api/lib/bindingService.ts` — existing verify/detach service now allows a
  same-tenant root admin as well as super-admin. `/api/admin/bindings` remains
  super-admin-only.
- `scripts/ensure-registry.mjs` — merges current manifest dependencies, installs
  only missing packages, skips Core-provided packages, and preserves the Core
  lockfile with `--no-save`.
- `scripts/install-plugins.mjs` — preserves Core's locked dependency versions
  during missing plugin-package installation.
- `tests/frontendBundleBudget.test.mjs` — records the measured total-JS increase,
  adds a 200,000-byte flowchart ceiling, and asserts no React Flow marker in the
  eager chunk.
- `specs/plans/core-projects-resource-access.md` — adds implemented Phase 2,
  actual file paths, DTO/RBAC/BD-2/BD-9 contracts, measured bundles, and manual
  flowchart tests. Later phases were renumbered without changing their scope.
- `specs/plans/README.md` — registers the implemented Phase-2 status.

## PluraDash (separate repository)

Added the graph route/DTO assembler and shared types, lazy page/canvas/cards/
edges/inspector, deterministic mapper, frontend service, navigation, optional
resource-specific Edge-DB binding, plugin tests, and plugin documentation. See
`plugins/pluradash/specs/changes/2026-12-27-bindings-flowchart.md` for the full
plugin file list.

## Impact Analysis

- **Database:** no migration and no schema change.
- **Runtime/API:** same-tenant admins can use the existing verify/detach service
  through the new explicit PluraDash routes. The graph GET is read-only and uses
  bounded Core reads plus batched safe provider descriptions and cached health.
- **Read safety:** graph responses exclude raw configs, target configs, secret
  refs, tokens and raw vendor errors. Unknown receipt drift is `null`; the GET
  performs no Cloudflare/GitHub calls.
- **Build:** only missing plugin packages are installed. Current manifest
  declarations survive prebuild, Core-provided packages are not downgraded, and
  subsequent builds skip npm installation when all packages are present.
- **Bundles:** measured total JS is 3,945,185 bytes. The total ceiling moved from
  3,770,000 to 4,000,000 for the measured 198,202-byte lazy feature addition.
  The eager-chunk and largest-lazy ceilings were not raised. A dedicated
  200,000-byte canvas ceiling was added; the measured canvas is 180,061 bytes
  and the eager chunk is 1,118,234 bytes (original ceiling 1,150,000).
- **EUPL:** vendor/graph implementation remains in PluraDash. Core contains no
  React Flow import and no vendor-specific graph assembler.

## Verification

- `npm run typecheck` — passed.
- `npm run typecheck:edge-runtime` — passed.
- `npm run typecheck:api` — still exits non-zero for 72 older unrelated metadata
  and plugin-workspace diagnostics. New/changed graph files and the new route
  metadata have no diagnostics after correction.
- `npm test` — **925/925 passed**, including post-build bundle checks.
- `npm run test:ui` — **19/19 passed**.
- Phase-2 plugin cases — **19/19 passed** across mapper, redaction, RBAC, BD-9,
  metadata/lazy wiring, canvas and page/list. Verification correction: the original
  root-less Vitest config invoked the root UI suite instead. The config was fixed in
  the Phase-0 follow-up; the actual combined plugin suite now passes **27/27**,
  including 8 reconciler-isolation tests.
- `npm run build` — passed, including generated registries and hook lint.
- Post-build bundle suite — **7/7 passed**, including the dedicated lazy canvas
  ceiling and no-React-Flow-in-main assertion.
- `npm run test:perf` — **1/1 passed**: FCP 604 ms, LCP 860 ms, JS 313 KB,
  two long tasks under 4× CPU throttle.
- Dev smoke: unauthenticated graph GET returned **401** with
  `Authentication required`; `/plugins/pluradash/bindings` returned **HTTP 200**.

**Not verified:** authenticated live Supabase tenant reads, real Cloudflare D1,
GitHub/Octokit and a deployed customer Worker. No live migration was run. The
graph GET itself is covered against live vendor calls by provider-boundary tests.
