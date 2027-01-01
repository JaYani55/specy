# Edge-DB custom migration ledger plan

## Summary

Added the development-slice plan for making application-owned Edge-DB migrations visible, attributed, reversible, and recoverable. The plan defines: reading the D1-side `_specy_migrations` journal live through the existing platform D1 API and merging it with the Postgres manifest into one overview; CLI-enforced registration of `.specy/edge-db` migrations (manifest v2 with checksummed up/down pairs and a standardized app ledger table) that records which authenticated session registered each migration and when; composable, strictly-ascending versions with enforced LIFO downmigrations requiring an explicit data-loss warning and confirmation; a dashboard down-migrate/re-apply control in German; and retention of `.specy/edge-db/**` in the R2-backed repository tarball so downmigrated migrations can be restored and re-applied. The external Field Notes project and its `0001_community` migration serve as the live delete/re-apply reference, followed by a user-run (new account acceptance flow) and an admin-run (downmigrate and re-apply) handoff.

No implementation code is included in this record; the plan is the pre-implementation contract.

## Files Added

- `specs/plans/edge-db-custom-migration-ledger.md`

## Files Changed

- `specs/plans/README.md` — registers the new plan row in the active-plans table.
- `specs/changes/2026-12-31-edge-db-custom-migration-ledger-plan.md` — this record.

## Impact analysis

- **Database:** none yet. The plan proposes plugin migration `048_edge_db_app_migrations.sql` (with a downmigration, per plugin convention) as part of Phase B, not applied in this record.
- **Runtime:** none. No server, CLI, or dashboard behavior changed in this record. Planned enforcement keeps all D1/vendor logic in the PluraDash plugin; Core gains at most an opaque Edge-DB manifest hash transport in the compile receipt.
- **API surface:** none yet. Planned additive PluraDash plugin routes (`GET /edge-db/ledger`, `PUT /edge-db/app-migrations`, `POST /edge-db/app-migrations/apply`, `POST /edge-db/down-migrate`) under the existing authorization gates; no arbitrary SQL endpoint — the D1 API executes only checksum-verified registered file content.
- **Documentation:** current-state findings verified in code: `_specy_migrations` is created by the always-applied baseline migration at Edge-DB creation and written per migration with rollback-on-journal-failure, but is never read for display; the dashboard manifest endpoint reads only Postgres; CLI `assertTrackedWritePath` excludes `.specy/edge-db/` from repository tarball retention; the Field Notes migration is applied lazily by the customer Worker with checksum fail-closed behavior.

## Verification

- Documentation relative-link and whitespace checks for the added/changed files.
- `git diff --check` for whitespace errors.
- Grounding reads: `plugins/pluradash/api/edgeDbService.ts`, `plugins/pluradash/api/edgeDb.ts`, `plugins/pluradash/api/cloudflareD1Service.ts`, `plugins/pluradash/edge-db-migrations/index.ts`, `plugins/pluradash/edge-db-migrations/0001_specy_baseline.sql`, `plugins/pluradash/migrations/039_edge_db_migrations.sql`, `plugins/specy-cli/src/edgeDbManifest.ts`, `plugins/specy-cli/src/projectDoctor.ts`, `plugins/specy-cli/src/repositoryArchive.ts`, external `fieldnotes-dev/.specy/*`.
- Live confirmation that the Field Notes Edge-DB (`specy-f7f9123f-myahqi3n`) has the community migration applied (public guestbook/comment read endpoints return 200 with data); direct D1 ledger read via wrangler was not possible from this environment (account authorization) and is scheduled as the Phase A precondition check.
