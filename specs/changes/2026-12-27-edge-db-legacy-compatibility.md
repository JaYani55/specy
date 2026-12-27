# 2026-12-27 — Edge-DB legacy compatibility documentation

## Summary

Documented the optional Edge-DB project-assignment contract after a creation
regression: `projectId` is no longer mandatory, and the UI now exposes Core
project selection without removing legacy workspace/repository behavior.

## Files Added

- `specs/changes/2026-12-27-edge-db-legacy-compatibility.md`

## Files Changed

- `specs/platform/core-projects.md` — dedicated model is conditional on a
  supplied project UUID; omitted/null IDs preserve the legacy workspace DB.
- `specs/plans/core-projects-resource-access.md` — current bundle measurements.
- `specs/changes/2026-12-27-core-projects-foundation.md` — current measurements.

Plugin implementation and its detailed record are in
`plugins/pluradash/specs/changes/2026-12-27-edge-db-optional-project-wiring.md`.

## Impact Analysis

- **Database:** no new migration in this fix. Existing migration 042 already
  permits one legacy unmapped DB per workspace alongside dedicated project DBs.
- **Runtime:** no project pin is seeded for legacy DBs; dedicated DBs retain the
  required pin. Legacy readiness no longer depends on project-schema versions.
- **API/UI:** optional project menus and a persistent status filter are wired;
  legacy repository binding remains available.

## Verification

- Plugin **43/43**, root UI **25/25**, Core **942/942**, typechecks, lint with zero
  errors, production build and all bundle-budget tests passed.
- Final total JS **3,973,563/4,000,000** and eager main **1,123,877/1,150,000** bytes.
- Authenticated live provisioning remains unverified.
