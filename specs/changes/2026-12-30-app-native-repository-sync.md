# 2026-12-30 — App-native repository sync (Phase 4B)

## Summary

Implemented Phase 4B of `specs/plans/repository-control-center-cli.md` using the existing PluraDash App → Project mapping, sync/archive endpoints, default Connection mount, manifest, quota/catalog lifecycle, and staging expiry.

The parallel Core snapshot implementation was removed rather than extended. No new migration, hook target, storage resolver module, provenance table, `environment.mapping.json`, or second archive format was added. `@specy/cli` remains **0.1.0 / protocol 1**.

## Files Added

- `tests/ui/controlCenterService.test.ts` — App archive opt-in, endpoint sequence, and mismatch tests.
- `specs/changes/2026-12-30-app-native-repository-sync.md` — this record.

## Files Changed

- `api/index.ts` — removes custom snapshot mounting/scheduled purge; unknown `/api/*` and `/mcp*` paths return JSON 404 instead of SPA HTML.
- `scripts/lib/migration-order.mjs` — removes `202612300002_repository_snapshots.sql`.
- `src/services/controlCenterService.ts` — project-filtered App discovery and existing pull/status/archive workflow.
- `src/services/projectService.ts` — shared JSON/binary authorized request path and safe download filenames.
- `src/components/projects/ProjectControlCenterPanel.tsx` — lazy App archive opt-in and compact file/size/expiry summary.
- `src/pages/ProjectDetail.tsx` — App archive download integration; legacy fallback retained.
- `tests/repositoryPhase34Wiring.test.mjs` — locks custom-route/migration removal and API 404 behavior.
- `tests/outboxRlsRegression.test.mjs` — updates migration-order reference after snapshot migration removal.
- `tests/ui/projectControlCenterPanel.test.tsx` — App archive opt-in/render/lazy-boundary coverage.
- `vite.config.ts` — measured three-pass Terser compression; no budget increase.
- `specs/plans/repository-control-center-cli.md`, `specs/plans/README.md`, `specs/platform/core-projects.md`, `specs/agents/producer-cli.md` — as-built contract and current status.
- `specs/changes/2026-12-30-snapshot-apps-connections-correction.md`, `specs/changes/2026-12-30-repository-snapshots-content-sync.md`, `specs/changes/2026-12-30-repository-control-center-cli-plan.md` — links the implemented follow-up.
- `AGENTS.md` — registers this record.

## Files Deleted

- `api/routes/repositorySnapshots.ts`
- `api/lib/repositorySnapshots.ts`
- `api/lib/repositorySnapshotArchive.ts`
- `api/lib/repositorySnapshotExpiry.ts`
- `migrations/202612300002_repository_snapshots.sql`
- `tests/repositorySnapshots.test.mjs`

Satellite implementation records:

- PluraDash: `plugins/pluradash/specs/changes/2026-12-30-app-project-sync-storage.md`
- CLI: `plugins/specy-cli/specs/changes/2026-12-30-cli-app-native-repository-sync.md`

## Impact Analysis

- **Database:** no SQL was executed and no replacement migration was added. The unused source migration was removed from the migration order. Any out-of-band previously applied `project_repository_snapshots` table is untouched and would require separate owner-approved cleanup; no such cleanup is claimed.
- **Runtime:** App storage resolves `resolvePrimaryMediaConfig()` and requires a configured native R2 `MEDIA_BUCKET`. Other default providers fail with `DEFAULT_MOUNT_UNSUPPORTED`. New reservations use the actual default mount ID. One legacy `pluradash` identity is conditionally reconciled before reservation; duplicates and missing-byte mount changes fail closed, deletes cover both identities, and existing finalize/rollback/release compensation remains authoritative.
- **API:** custom snapshot create/metadata/content routes are gone. `GET /api/plugin/pluradash/apps` additively exposes `project_id` and supports an authorized optional `projectId` filter. `/sync/archive` now honors `sessionId`. Mapped Apps enforce read for pull/files/status/changes/archive, `contentManage` for save/push, and `deploy` for production deploy; unassigned legacy Apps retain workspace RLS.
- **Console:** the lazy panel requires explicit live-content opt-in, uses non-destructive App pull, and downloads the existing App ZIP. It shows file count, compressed size, and staging expiry without exposing mount configuration or credentials.
- **CLI:** native App manifest/file-set/Git-blob-SHA verification replaces the custom snapshot format. Only allowed `.specy/` design is extracted. Core Control Center/schema reads derive gitignored profile IDs; ambiguous/truncated mappings fail closed. Deterministic per-profile/project sessions isolate staging. Saves use 500-file/10 MiB batches, pushes use strict mode, and base hashes advance only after a successful App commit. Local 8 MiB/32 MiB/5,000-file checks were replaced by existing App development-file/ZIP-entry limits.
- **Security:** restricted mapped Apps fail closed before storage or GitHub operations. Root deploy artifacts, generated output, CLI state, credentials, and secret values are not extracted or logged. Live collections/Objects require explicit opt-in.
- **Frontend:** total JS is **3,976,420 bytes**, leaving **123,580 bytes** below the 4,100,000-byte owner ceiling and preserving the prior baseline by 58 bytes. The operational budget remains 4,096,000 bytes; main/lazy/flowchart budgets were not raised.

## Verification

- `npm run typecheck` — passed; CLI strict typecheck — passed.
- `npm run typecheck:api` — exits 2 on **64 known unrelated diagnostics**; **zero diagnostics in touched files**.
- Core `npm test` after production build — **1003/1003 passed**, including migration order and **7/7 bundle-budget tests**.
- Root `npm run test:ui` — **49/49 passed**.
- PluraDash Vitest — **121/121 passed**, including project capability, default-mount/reservation/rollback, and missing-byte mount-change denial tests.
- CLI `npm test` — **67/67 passed**, including native archive adversaries, 500-file/10 MiB batching, local 9 MiB acceptance, unconfirmed-pull prevention, stale heads, ambiguous mappings, and commit-failure base preservation.
- `npm run build` — passed. **160 JS chunks**, total **3,976,420 bytes**; main **1,119,267**, largest lazy **550,416**, flowchart **179,082** bytes.
- ESLint — **0 errors**, same **11 pre-existing warnings**.
- CLI `npm run pack:dry` — **103 files**, **116.9 kB packed / 585.2 kB unpacked**, version **0.1.0**.
- Local Worker smoke — removed custom route returns JSON **404**; unauthenticated App listing returns **401**.
- Real Chromium with stubbed auth/API — lazy panel, mandatory opt-in, App ZIP download as `alpha-dev.zip`, **0 browser errors**.
- `npm run test:perf` — **1/1 passed**; latest FCP **328 ms**, LCP **540 ms**, JS **306 KB**, **1** long task.

## Open Gates

- Confirm/set a **native-R2 default Connection** in a disposable environment. The local fallback advertises `STORAGE_PROVIDER=supabase`; if that is the resolved default, App sync intentionally returns `DEFAULT_MOUNT_UNSUPPORTED`. No live happy path is claimed.
- Apply Core migrations twice on disposable Postgres and prove restricted A/B/C RLS/RPC behavior with real users.
- Verify live default-mount R2 quota reservation/finalize/release, legacy catalog reconciliation, staging expiry, zero orphan rows, and real GitHub pull/archive/save/strict-commit behavior.
- Complete aggregate event/product synchronization, macOS/Linux credential/TTY checks, clean Node 22 installation on all supported OSs, and the full `fieldnotes-dev` multi-user build/deploy pilot.

No live database, R2 bucket, GitHub repository, or production configuration was changed during implementation.
