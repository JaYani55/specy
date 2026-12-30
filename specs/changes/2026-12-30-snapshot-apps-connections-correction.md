# 2026-12-30 — Snapshot Apps/Connections correction and implementation

> **Implemented follow-up:** Phase 4B is now implemented in dev. The custom route/table/format was removed and the existing App/default-mount workflow is wired. See [`2026-12-30-app-native-repository-sync.md`](./2026-12-30-app-native-repository-sync.md) for current code and verification. The sections below preserve the original correction analysis.

## Summary

Code review confirmed that the current repository-snapshot implementation is **not compliant** with the existing PluraDash architecture and must be reworked before the Console snapshot button or custom route is used.

The problem is not the existence of the default R2 binding. It is the **parallel implementation**: a custom Core snapshot route, `repository-snapshots/` prefix, `project_repository_snapshots` table, custom expiry service, and archive format were added instead of using the default Connection mount and the already wired App → Project sync logic.

The earlier “Phase 4 complete” status was therefore too broad and is corrected here and in `specs/plans/repository-control-center-cli.md`.

## What the actual code shows

### Existing App → Project wiring and mirroring

- `pluradash.workspace_repos.project_id` and `assignAppToResourceBinding()` already assign an App to a Core project and enforce project cardinality.
- `GET /api/plugin/pluradash/apps` already lists assigned Apps and computes `fileCount`/`totalBytes` from `tenant_storage_objects`. Its DTO can expose the existing `project_id` additively; no mapping migration is needed.
- `plugins/pluradash/api/sync/engine.ts` implements `pullUpstream`, quota checks, deploy snapshots, and `buildWorkspaceArchive`. Production snapshot files are limited to **2 MiB each**.
- `plugins/pluradash/api/sync/routes.ts` limits save batches to **500 files or 10 MiB**, whichever hits first, and exposes `GET /sync/archive`, `/sync/status`, `/sync/changes`, `/sync/files`, `/sync/save`, and `/sync/push`.
- `plugins/pluradash/api/sync/provisioning.ts` and `storage.ts` already handle allocations, net byte delta, reservations, catalog writes, resync, and cleanup. `storage.ts` also has a `requireBucket()` shortcut, so the existing default-mount path must be reused rather than duplicated.
- `plugins/pluradash/api/sync/keys.ts` defines the existing App/session/branch key layout and `pluradash` source mount ID.

### Existing default Connection mount and expiry

- `api/lib/systemConfig.ts` provides `getMediaSourceMounts()` and `getDefaultMediaSourceMount()`; `api/lib/mediaStorage.ts` provides `resolvePrimaryMediaConfig()`.
- `api/routes/media.ts` and `api/routes/config.ts` already implement the default/direct mount path and managed S3 secrets. No new resolver or S3 adapter is required in this slice.
- `api/lib/tenantStorageMount.ts` and `plugins/pluradash/api/storageHooks.ts` provide the existing provider mount-resolution hook. Unhandled mounts fail closed.
- `api/lib/tenantStorageReservation.ts` already provides reserve/finalize/release and `withTenantStorageReservation` compensation.
- The App sync engine already uses `PLURADASH_STAGING_TTL_HOURS` (default 24 hours) and its existing reaper. A second expiry service is unnecessary.

## Required lean plan slice

Phase 4B in `specs/plans/repository-control-center-cli.md` now requires only:

1. **Revert/omit the parallel shortcut:** disable the current button/custom route and revert or omit `202612300002_repository_snapshots.sql`, `repositorySnapshotExpiry.ts`, and the custom `repository-snapshots/` destination rather than extending them.
2. **Use the existing App → Project mapping:** expose `workspace_repos.project_id` in `GET /apps` and select the project’s assigned App through existing RLS/cardinality. No new selector, mapping table, hook target, or Core import of plugin internals.
3. **Use the default mount and existing sync API:** Console calls the existing App pull/archive endpoints; CLI uses `/sync/status`, `/sync/changes`, `/sync/files`, `/sync/archive`, `/sync/save`, and `/sync/push`. Reuse the default Connection mount and existing App storage/quota code. If that path cannot operate on the default mount, fail clearly instead of inventing new storage logic.
4. **Keep existing identity and expiry:** use the App manifest, commit SHAs, file hashes, counts, session ID, and staging TTL. Environment IDs remain in the existing gitignored CLI profile; no `environment.mapping.json`, provenance columns, or new metadata table.
5. **Prove the lean integration:** assigned App selection, default mount use, existing limits and quota/catalog accounting, expiry, and cross-project denial—without a custom table, prefix, migration, or direct-bucket shortcut.

## Files Changed

- `specs/plans/repository-control-center-cli.md` — simplifies Phase 4B to the default mount and existing App logic; no new migration or parallel storage implementation.
- `specs/plans/README.md` — corrects implementation status.
- `specs/platform/core-projects.md` — marks the custom snapshot destination for revert/integration.
- `specs/agents/producer-cli.md` — corrects CLI status and open gates.
- `plugins/specy-cli/README.md` — marks the current destination as unapproved and points to the existing App workflow.
- `specs/changes/2026-12-30-repository-snapshots-content-sync.md` — links this correction.
- `plugins/specy-cli/specs/changes/2026-12-30-cli-phase3-4-bindings-repository-sync.md` — links this correction.
- `specs/changes/2026-12-30-repository-control-center-cli-plan.md` — links this correction.
- `AGENTS.md` — registers this record.

## Impact Analysis

- **Database:** **no new migration.** The earlier `project_repository_snapshots` migration should be reverted/omitted as unnecessary rather than extended. Existing App manifests and `tenant_storage_objects` are sufficient.
- **Runtime:** use the existing App pull/archive/save/push workflow and default Connection mount. Do not add a parallel resolver, expiry service, or storage adapter.
- **API:** use the existing generated PluraDash routes. The only additive contract change is exposing the already existing `workspace_repos.project_id` in `GET /apps`. No new hook target or Core import of plugin internals.
- **Security:** existing App/RLS/project cardinality, default-mount authorization, managed secrets, quota reservations, and fail-closed mount handling remain authoritative. No credentials enter DTOs, logs, archives, or browsers.
- **Compatibility:** compatible archive validation and ordinary page/Object sync can remain, but they do not prove storage integration. `@specy/cli` remains **0.1.0 / protocol 1**.

## Verification

- Documentation-only correction; no runtime code was changed in this step.
- Actual App → Project mapping, default mount, sync/archive, quota, reservation, and staging-expiry code paths were inspected before simplifying the slice.
- Documentation link validation: **76 links checked, none missing**.
- `git diff --check`: passed for Core, `@specy/cli`, and PluraDash worktrees.

## Open Gates

- Confirm/set a native-R2 default Connection and prove live quota/catalog accounting, staging expiry, real GitHub archive/commit behavior, and restricted A/B/C access. The local Supabase fallback intentionally returns `DEFAULT_MOUNT_UNSUPPORTED`.
- Complete aggregate event/product sync and the Phase 5 live pilot separately.

Dev implementation verification is **1003/1003 Core**, **49/49 root UI**, **121/121 PluraDash**, and **67/67 CLI**, with production build **3,976,420 bytes** and **123,580 bytes** of owner headroom.
