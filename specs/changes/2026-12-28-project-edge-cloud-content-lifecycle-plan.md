# 2026-12-28 — Project Edge-Cloud and content lifecycle plan

## Summary

Added a code-derived, phased plan for PluraDash Edge-Cloud bucket registration,
project overview, binding and deletion; global unbound resource-deletion guards;
project lifecycle hardening; workspace content inventory/assignment; and a
vertical Workspace → Project → Binding topology.

The plan distinguishes PluraDash registry assignment from Core bindings, keeps
vendor implementation in the separate PluraDash repository, and records decision
gates for pre-existing bucket ownership, product/event aggregates, destructive
permissions, page/schema terminology and retained D1/repository mappings.

## Files Added

- `specs/plans/project-edge-cloud-content-lifecycle.md`
- `specs/changes/2026-12-28-project-edge-cloud-content-lifecycle-plan.md`

## Files Changed

- `specs/plans/README.md` — registered the new proposed plan and its status.

## Impact Analysis

- **Database:** none in this documentation-only change. The plan defines future
  Core migration ordering/idempotency requirements and a PluraDash migration with
  matching guarded downmigration.
- **Runtime:** none in this change. Future phases reorder external deletion after
  binding detach, add global live-binding checks and per-resource concurrency
  guards, and require explicit plugin registry finalization.
- **API surface:** none in this change. The plan proposes additive safe inventory,
  assignment, reassignment and deletion contracts while preserving existing
  technical provider/API/wrangler identifiers.
- **Frontend:** none in this change. The plan specifies Edge-Cloud naming,
  registered-unbound bucket visibility, content assignment tabs and vertical
  topology behavior for later implementation.
- **Ownership:** no plugin files were modified. PluraDash implementation and its
  companion documentation must land in the separate plugin repository.

## Verification

- Audited the current Core project/binding/lifecycle/content-scope code and the
  PluraDash R2 registry/provider/routes, project section, graph DTO and topology
  mapper/tests.
- Confirmed the plan covers registered-but-unbound visibility, global deletion
  blocking, detach-before-delete ordering, restrictive plugin FKs, product
  aggregate scope, and the existing horizontal coordinate/handle contracts.
- Documentation-only change; no application test suites or live vendor/migrations
  were run. Implementation remains gated by the phases and decisions in the plan.
