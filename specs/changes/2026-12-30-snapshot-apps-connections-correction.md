# 2026-12-30 — Snapshot Apps/Connections correction required

## Summary

Code review confirmed that the current repository-snapshot destination is **not compliant** with the existing PluraDash architecture and must be reworked before the Console snapshot button or direct-bucket route is used.

The earlier implementation wrote ZIPs directly through `env.MEDIA_BUCKET` under a custom `repository-snapshots/` prefix. It did not resolve an authorized PluraDash App or Connection, register the object in `tenant_storage_objects`, or reserve quota. The earlier “Phase 4 complete” status was therefore too broad and is corrected here and in `specs/plans/repository-control-center-cli.md`.

## What the actual code shows

### Apps own mirroring and provisioning

- `plugins/pluradash/api/sync/engine.ts` implements `pullUpstream`, quota checks, deploy snapshots, and `buildWorkspaceArchive`. Production snapshot files are limited to **2 MiB each**.
- `plugins/pluradash/api/sync/routes.ts` limits save batches to **500 files or 10 MiB**, whichever hits first, and exposes `GET /sync/archive`.
- `plugins/pluradash/api/sync/provisioning.ts` fetches repository snapshots, resolves per-user allocations, checks net byte delta, resyncs apps, and cleans up provisioned data.
- `plugins/pluradash/api/sync/storage.ts` writes through `withTenantStorageReservation`; its `requireBucket()` helper also assumes `MEDIA_BUCKET`, so an adapter must inject the resolved Connection rather than copy that shortcut.
- `plugins/pluradash/api/sync/keys.ts` defines the app/session/branch key layout and `pluradash` source mount ID.
- `plugins/pluradash/api/index.ts` computes per-app `fileCount` and `totalBytes` from `tenant_storage_objects` for `GET /apps`.

### Connections own mounted storage

- `api/lib/systemConfig.ts` reads and writes `media.source_mounts` and chooses the default mount.
- `api/lib/mediaStorage.ts` resolves Supabase, native R2, and S3 mount configuration.
- `api/routes/media.ts` resolves the default/direct mount, filters account-accessible sources, invokes `resolveTenantStorageMount`, and uses `aws4fetch` plus managed S3 secrets for S3-compatible storage.
- `api/routes/config.ts` exposes the super-admin mount and managed-secret configuration used by Admin → Connections.
- `api/lib/tenantStorageMount.ts` and `plugins/pluradash/api/storageHooks.ts` provide the provider mount-resolution hook. Unhandled external mounts must fail closed rather than fall back to `MEDIA_BUCKET`.
- `api/lib/tenantStorageReservation.ts` provides reserve/finalize/release and `withTenantStorageReservation` compensation.

## Required plan slice

Phase 4B in `specs/plans/repository-control-center-cli.md` now requires:

1. Containment of the direct-bucket shortcut until the correction lands.
2. Authorized Core-project → PluraDash App resolution through RLS/project mapping.
3. Reuse of app mirroring, manifests, archive behavior, ignore rules, key layout, and app bundle limits through a documented PluraDash API or namespaced hook—never Core imports of plugin internals.
4. Connection resolution through `media.source_mounts`, the shared mount resolver, and `storage.mount.resolve`, including native R2, S3-compatible, and Supabase mounts with managed secrets kept server-side.
5. Quota checks and reserve/finalize/release using the actual `sourceMountId`, plus `tenant_storage_objects` registration and expiry cleanup that frees quota.
6. Safe app/connection/object/reservation provenance in metadata, with no credentials.
7. One shared Console/CLI contract and proof that the selected app and mount are actually used, unauthorized pairs fail closed, and no orphan objects or unresolved `MEDIA_BUCKET` fallback remains.

## Files Changed

- `specs/plans/repository-control-center-cli.md` — adds Phase 4B and corrects Phase 4 status, storage contracts, test matrix, and definition of done.
- `specs/plans/README.md` — corrects implementation status.
- `specs/platform/core-projects.md` — marks direct-bucket snapshots as requiring correction.
- `specs/agents/producer-cli.md` — corrects CLI status and open gates.
- `plugins/specy-cli/README.md` — marks the current snapshot destination as unapproved.
- `specs/changes/2026-12-30-repository-snapshots-content-sync.md` — links this correction.
- `plugins/specy-cli/specs/changes/2026-12-30-cli-phase3-4-bindings-repository-sync.md` — links this correction.
- `specs/changes/2026-12-30-repository-control-center-cli-plan.md` — links this correction.
- `AGENTS.md` — registers this record.

## Impact Analysis

- **Database:** no migration in this documentation step. Phase 4B may require provenance/reservation metadata changes, which must be registered separately in `scripts/lib/migration-order.mjs` if added.
- **Runtime:** the current direct-bucket route is not approved for use. Future writes must go through the authorized App and resolved Connection with quota/catalog accounting.
- **API:** a documented PluraDash app-snapshot API or namespaced hook is required. Core must not import plugin sync internals. Any new hook target must be registered in `specs/agents/plugin-hooks.md` and the Core hook registry.
- **Security:** mount and app authorization, managed-secret handling, cross-tenant denial, quota enforcement, and orphan prevention are mandatory. No access keys or secret values may appear in DTOs, logs, archives, or browsers.
- **Compatibility:** archive validation and ordinary page/Object sync can be retained, but they do not prove storage integration. `@specy/cli` remains **0.1.0 / protocol 1**.

## Verification

- Documentation-only correction; no runtime code was changed in this step.
- Actual App, Connection, mount-resolution, archive, quota, and reservation code paths were inspected before writing the slice.
- Documentation link validation: **76 links checked, none missing**.
- `git diff --check`: passed for Core, `@specy/cli`, and PluraDash worktrees.

## Open Gates

- Implement and test Phase 4B before using the Console snapshot button or direct-bucket route.
- Prove default and selected S3 mounts, app mirror/limit parity, quota exceeded/suspended/missing allocations, reservation rollback, cross-tenant/project denial, expiry quota release, and zero orphan catalog rows.
- Complete aggregate event/product sync and the Phase 5 live pilot separately.
