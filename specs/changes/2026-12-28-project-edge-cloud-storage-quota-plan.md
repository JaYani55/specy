# 2026-12-28 — Edge-Cloud shared storage quota plan amendment

## Summary

Amended `specs/plans/project-edge-cloud-content-lifecycle.md` to connect
Edge-Cloud buckets to `public.tenant_storage_allocations` and
`public.tenant_storage_objects`.

The new shared-storage phase requires default Specy and Edge-Cloud writes to
reserve bytes from the same owner and workspace allocation pool, adds a safe
per-bucket usage breakdown to Core and PluraDash, and blocks bucket deletion while
live bindings **or tracked storage objects** remain. It also covers composite
bucket/object identity, actual-mount resolution, atomic reservations, retain and
reassignment behavior, and idempotent reconciliation.

## Files Added

- `specs/changes/2026-12-28-project-edge-cloud-storage-quota-plan.md`

## Files Changed

- `specs/plans/project-edge-cloud-content-lifecycle.md` — added §7A, a new Phase
  2 for shared storage, renumbered later phases, expanded deletion/test contracts,
  and added decisions D6/D7.
- `specs/plans/README.md` — updated the plan summary with shared quota accounting
  and per-bucket usage.

## Impact Analysis

- **Database:** none in this documentation-only amendment. The plan requires a
  future Core migration for composite `(source_mount_id, object_key)` identity,
  reservation state/generation and quota-enforcing RPCs/triggers, plus coordinated
  PluraDash registry changes and guarded downmigrations.
- **Runtime:** none in this change. Future default and Edge-Cloud writes must use
  the same atomic reservation pipeline; service role and application prechecks are
  not quota bypasses.
- **API surface:** none in this change. The plan proposes a safe workspace/per-
  bucket usage DTO and a versioned `storage.mount.resolve` API transform hook with
  an explicit context and fail-closed behavior.
- **Frontend:** none in this change. Core and PluraDash will show one workspace
  total plus usage for the Specy default bucket and each Edge-Cloud bucket.
- **Deletion safety:** future bucket deletion requires zero global live bindings
  and zero tracked objects. Retain/reassignment preserves objects and quota usage;
  unknown buckets and automatic destructive reconciliation remain forbidden.
- **Ownership:** no plugin files were modified. Edge-Cloud mount implementations
  remain in the separate PluraDash repository; Core owns shared accounting and
  generic hook contracts.

## Verification

- Confirmed the actual table is `public.tenant_storage_allocations` (plural), keyed
  by `(tenant_id, user_id)`, with trigger-maintained usage but application-level
  quota prechecks.
- Confirmed `tenant_storage_objects.object_key` is currently globally unique and
  Core media delivery/deletion assumes `MEDIA_BUCKET`.
- Confirmed PluraDash already computes workspace usage from all catalog rows and
  sums active member allocations; the plan reuses that model rather than creating
  an Edge-Cloud-specific quota.
- Documentation-only change; no application tests, migrations or live vendor
  calls were run. Relative links and `git diff --check` are validated separately.
