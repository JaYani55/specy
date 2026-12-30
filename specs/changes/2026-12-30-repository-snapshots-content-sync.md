# 2026-12-30 — Repository snapshots and content sync (Phases 3–4)

## Summary

Implemented the Core side of Project Control Center Phases 3–4 and the lazy Console Control Center panel.

- Added private, project-scoped R2 ZIP snapshots with idempotent creation, authorized metadata/content reads, integrity checks, and 24-hour expiry.
- Added bounded archive generation with environment-agnostic tracked design, a separate environment mapping, integer revisions, optional live collections/Objects, path/symlink/duplicate/hash checks, and secret canaries.
- Added service-role-only snapshot metadata and scheduled/route purges that delete R2 content before metadata.
- Enforced `projectId` on project-assigned Object creation, `contentManage` on revalidation tests, and every enabled project attachment on shared-spec mutations.
- Added a lazy Console Control Center panel using the same DTO/snapshot APIs, with legacy ProjectDetail fallback and explicit live-content opt-in.
- Added a development-only Terser build pass after the first panel measured above the required headroom. Final JS is **3,976,478 bytes**, leaving **123,522 bytes** below the 4,100,000-byte owner ceiling.

`@specy/cli` remains **0.1.0 / protocol 1**. No version upgrade is planned.

## Correction required — Apps/Connections

Later code review confirmed that the custom snapshot route/table/format bypassed the existing PluraDash App → Project wiring and default Connection mount. **This implementation is not accepted for rollout.** The clarified correction is to revert/omit it and use the default mount with the existing App sync/archive logic—no new migration or parallel storage implementation. The verification below covers archive/sync behavior only, not the required storage integration. See [`2026-12-30-snapshot-apps-connections-correction.md`](./2026-12-30-snapshot-apps-connections-correction.md) and Phase 4B in `specs/plans/repository-control-center-cli.md`.

## Phase 4B implementation follow-up

The custom files and migration listed below were subsequently removed and replaced by the existing App/default-mount workflow. Current status and verification are recorded in [`2026-12-30-app-native-repository-sync.md`](./2026-12-30-app-native-repository-sync.md): **1003/1003 Core**, **49/49 root UI**, **121/121 PluraDash**, **67/67 CLI**, and **3,976,420 bytes** of frontend JS with **123,580 bytes** of headroom. The historical verification below describes the earlier custom implementation only.

## Files Added

- `migrations/202612300002_repository_snapshots.sql`
- `api/lib/repositorySnapshotArchive.ts`
- `api/lib/repositorySnapshots.ts`
- `api/lib/repositorySnapshotExpiry.ts`
- `api/routes/repositorySnapshots.ts`
- `src/services/controlCenterService.ts`
- `src/components/projects/ProjectControlCenterPanel.tsx`
- `tests/repositorySnapshots.test.mjs`
- `tests/repositoryPhase34Wiring.test.mjs`
- `tests/ui/projectControlCenterPanel.test.tsx`
- `specs/changes/2026-12-30-repository-snapshots-content-sync.md`

## Files Changed

- `api/index.ts` — mounts snapshot routes and scheduled expiry purge.
- `api/lib/projectAuthz.ts` — adds `authorizeSpecMutation` across all enabled project attachments.
- `api/routes/objects.ts` — project-assigned Object creation with `projectId` and `contentManage`.
- `api/routes/schemas.ts` — authenticated `contentManage` revalidation tests.
- `api/routes/specs.ts` — shared-spec update/delete/attachment authorization.
- `scripts/lib/migration-order.mjs` — registers the snapshot migration above the catalogue repair tail.
- `src/pages/ProjectDetail.tsx` — Control Center DTO with legacy fallback and lazy panel integration.
- `src/services/projectService.ts` — shares the existing authorized HTTP helper.
- `vite.config.ts`, `package.json`, `package-lock.json` — development-only Terser minification.
- `tests/frontendBundleBudget.test.mjs` — measured budgets ratcheted down where measured + ~3% fits.
- `specs/plans/repository-control-center-cli.md`, `specs/plans/README.md`, `specs/platform/core-projects.md`, `specs/agents/producer-cli.md`, `specs/changes/2026-12-30-repository-control-center-cli-plan.md` — implementation status and contracts.

## Impact Analysis

- **Database:** one additive idempotent migration creates `project_repository_snapshots` with project/tenant ownership, idempotency uniqueness, expiry indexes, and RLS enabled without browser policies. No live migration was applied.
- **Runtime:** private R2 objects live under `repository-snapshots/<tenant>/<project>/<snapshot>.zip`. Reads reject expired content; scheduled and route purges delete R2 first so failures remain retryable.
- **API:** adds snapshot create/metadata/content routes. Existing Object, schema, revalidation, and spec routes gain project-scoped authorization without changing their public mutation shapes except optional Object `projectId`.
- **Security:** snapshots require `projects.read`, not deploy/support. Tracked files exclude environment IDs and secret values; a separate mapping carries UUIDs/revisions only to gitignored local state. Live collections and Objects require explicit opt-in.
- **Frontend:** the panel is lazy-loaded and ProjectDetail retains its legacy fallback. Terser is development-only; license comments are preserved. Total JS dropped by **28,940 bytes** from the previous baseline while adding the panel.
- **Compatibility:** existing compile/deploy routes and root artifacts are unchanged. Repository sync never writes root `specy.bindings.json` or `.specy/generated/*`.

## Verification

- Core after the Terser build: **1009/1009 tests passed**.
- Root UI: **46/46 passed**, including panel rendering, opt-in creation, expiry, errors, and lazy wiring.
- PluraDash: **105/105 passed**.
- CLI satellite: **58/58 passed**, including independent two-project templates, archive adversaries, three-way sync, stale writes, opt-in content, and legacy import.
- Bundle budgets: **7/7 passed**. Total **3,976,478 bytes**, owner-ceiling headroom **123,522 bytes**; operational total budget ratcheted to **4,096,000 bytes**.
- Browser performance: **1/1 passed**.
- Real Chromium ProjectDetail smoke: both opt-in flags and a UUID idempotency key were sent, expiry rendered, and **no browser errors** occurred.
- CLI package: **103 files**, **109.3 kB packed / 548.2 kB unpacked**; clean temporary installation with `--ignore-scripts` reported **0.1.0 / protocol 1**.
- Touched API files have no filtered type diagnostics. Full `typecheck:api` still exits 2 on known generated/plugin diagnostics.
- Documentation link check and `git diff --check` passed.

## Open Gates

- Apply Core migrations twice on disposable Postgres and prove restricted A/B/C access with real RLS/RPCs.
- Confirm/set a native-R2 default Connection and verify live App quota/catalog accounting, staging expiry, and real GitHub archive/commit behavior; no live infrastructure was changed here.
- Complete live non-deploy user, content-manager, multi-user, and other-OS credential/TTY checks.
- Aggregate event/product pages intentionally remain on their reviewed, versioned aggregate workflow. The ordinary collection synchronizer reports them as pending instead of treating them as ordinary pages; complete that workflow in the Phase 5 product pilot.
- Complete the clean Node 22 matrix and full `fieldnotes-dev` build/deploy pilot. The package stays at 0.1.0.
