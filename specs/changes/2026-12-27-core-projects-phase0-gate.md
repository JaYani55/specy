# 2026-12-27 — Core Projects Phase-0 gate and verification correction

## Summary

Re-read `specs/plans/core-projects-resource-access.md` before implementing further
phases. Completed the PluraDash-owned A-24 code prerequisite in the separate plugin
repository, corrected the plugin Vitest root so its tests actually execute, and ran
all locally available B1–B4/package checks.

The plan's live Phase-0 exit gate is **not passed**. At the time of this record no
`public.projects` migration, identity expansion, content-scope migration, lifecycle
hooks, project-aware Edge-DB design, or R2 provider existed.

## Follow-up (same day)

After this record, the owner explicitly approved proceeding without waiting for the
live baseline. Phases 1 and 3–7 were then implemented in development; see
`specs/changes/2026-12-27-core-projects-*.md`,
`specs/changes/2026-12-27-core-project-*.md` and
`specs/plans/core-projects-resource-access.md` §10A. This approval is **not** a
passed baseline: the external gates listed below remain open and are restated in
§10A.

## Files Added (Core)

- `specs/changes/2026-12-27-core-projects-phase0-gate.md` — this record.

## Files Changed (Core)

- `specs/plans/core-projects-resource-access.md` — records the A-24 dev fix, actual
  plugin-test correction, local evidence, and the still-closed live gate.
- `specs/changes/2026-12-27-pluradash-bindings-flowchart.md` — corrects the earlier
  invalid plugin-test invocation and distinguishes root UI from plugin tests.

Plugin files and its phase record are listed in
`plugins/pluradash/specs/changes/2026-12-27-edge-sync-tenant-isolation.md`.

## Impact Analysis

- **Database:** no migration added or run.
- **Runtime/API:** no Core runtime change in this follow-up. Plugin reconciler
  changes fail closed on source/inventory errors and enforce tenant ownership.
- **External systems:** no publish, deployment, migration, repository mutation or
  Cloudflare resource creation was performed. Wrangler account/D1/secret-list checks
  were read-only. The customer package check used `--dry-run`.
- **Verification:** the earlier root-less plugin Vitest command ran root UI tests;
  those 19 results must not be cited as plugin coverage. The corrected actual plugin
  suite passes 27/27, including 19 flowchart cases and 8 A-24 cases.

## Verification

- Focused local B1–B4 tests: **63/63 passed**.
- Frontend and edge-runtime typechecks: passed; production build: passed.
- Core tests: **925/925 passed** both before and after the build (including bundle gates).
- Root UI suite: **19/19 passed**, separately from the plugin suite.
- Actual PluraDash suite: **27/27 passed in 6 files**.
- Local API startup and unauthenticated graph smoke: ready; **401** `Authentication required`.
- `npm run typecheck:api`: 72 pre-existing unrelated diagnostics; no diagnostics in
  `edgeSyncConsumer.ts`, its test, or the plugin Vitest config.
- `@specy/edge-runtime@0.1.0`: `npm pack --dry-run` passed; a real tarball was then
  installed into a clean temporary external directory and built with Wrangler
  `--dry-run` successfully (13.48 KiB upload, 3.92 KiB gzip).
- npm `whoami`: E401; Supabase PAT/service credential and GitHub CLI are unavailable
  locally. Cloudflare OAuth is present, but no external resource was created.

## Remaining Gate

Live Supabase migration/RPC/RLS checks, real D1/GitHub flows, an approved registry or
mirror publication strategy, and an actual deployed customer Worker are still required.
Phases 1 and 3–7 remain blocked by the plan until that gate passes; Phases 6–7 also
require their separate designs and real-provider exit gates.
