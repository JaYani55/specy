# 2026-12-28 — Edge-Cloud plan decisions D1–D7 confirmed

## Summary

Recorded the owner’s confirmation of all seven decision gates in
`specs/plans/project-edge-cloud-content-lifecycle.md`:

- **D1:** no registration/claiming of unknown pre-existing Cloudflare buckets.
- **D2:** linked event pages move atomically with their product aggregate.
- **D3:** standalone external deletion requires workspace admin.
- **D4:** both pages and page schemas are included in content assignment.
- **D5:** retained D1/repository mappings follow the recommended fail-closed
  cardinality behavior with manual guidance.
- **D6:** the workspace cap is the sum of active member allocations, with
  server-resolved owners and owner plus workspace checks.
- **D7:** existing objects use explicit idempotent reconciliation for registered
  buckets only; unknown buckets stay unclaimed and over-limit catalogs become
  read-only rather than being auto-deleted.

The plan status and Phase 0 now distinguish confirmed decisions from the still
open companion-plan, staging-fixture and rollback-evidence gates.

## Files Added

- `specs/changes/2026-12-28-project-edge-cloud-decisions-confirmed.md`

## Files Changed

- `specs/plans/project-edge-cloud-content-lifecycle.md` — marked D1–D7 confirmed,
  made the corresponding product/deletion/storage rules normative, and updated
  Phase 0 and the document status.
- `specs/plans/README.md` — updated the plan status to “D1–D7 confirmed,
  implementation not started”.

## Impact Analysis

- **Database:** none. Future migrations still require the phase-specific staging
  and rollback gates.
- **Runtime/API/frontend:** none in this documentation-only update. The confirmed
  choices constrain the planned implementation but do not change running code.
- **Remaining gates:** PluraDash companion documentation, two-workspace/two-
  project fixtures, rollback evidence, live PostgreSQL/concurrency tests and all
  later implementation phases remain open. No production rollout is claimed.

## Verification

- Compared every confirmed answer with §12 and updated conflicting “recommended”
  or undecided wording in the normative sections.
- Documentation-only change; no application tests, migrations or live vendor
  calls were run.
