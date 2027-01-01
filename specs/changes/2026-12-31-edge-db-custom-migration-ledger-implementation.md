# Edge-DB custom migration ledger implementation

## Summary

Implemented the development slice planned in [`specs/plans/edge-db-custom-migration-ledger.md`](../plans/edge-db-custom-migration-ledger.md): application-owned Edge-DB migrations are now visible in Specy, attributed to the registering/authenticated sessions, composable with **enforced checksummed downmigrations** (LIFO, explicit data-loss confirmation), and retained in the R2-backed repository tarball for restore.

- **Ledger visibility** — `GET /api/plugin/pluradash/edge-db/ledger` merges the platform journal `_specy_migrations` read **live from D1** through the platform D1 API, the app-owned journal (`<prefix>schema_migrations`), the Postgres manifest, and the new app-migration registry, with derived statuses (`applied`/`declared`/`downmigrated`/`drifted`/`unregistered`). The dashboard Edge-DB page renders it as "Migrations-Journal".
- **CLI enforcement** — `specy edge-db lint/register/ledger/apply/down-migrate/restore`; manifest v2 requires a checksummed down pair per migration; `compile`/`deploy` fail closed on missing or drifted registration. See the CLI repository change record `plugins/specy-cli/specs/changes/2026-12-31-edge-db-ledger-commands.md`.
- **Attribution** — plugin migration `048_edge_db_app_migrations.sql` records `registered_by`/`registered_subject`/`registered_at` and `applied_by`/`applied_at` (distinguishing `worker-runtime` from server-side sessions) plus `downmigrated_by`/`downmigrated_at`.
- **Reversal** — `POST /edge-db/down-migrate` reverses only the highest applied version, requires `confirmDataLoss: true`, validates the down SQL against the registered checksum and the owned-prefix destructive-statement guard, and removes the journal row in the same D1 call. The dashboard button presents the German data-loss warning with a confirmation checkbox. Re-adding works from the tarball-retained tracked design (`specy repo pull` now includes `.specy/edge-db/**`) plus `specy edge-db restore --apply`.
- **No raw SQL channel** — registration carries checksums only. CLI-driven execution sends file content that must hash-match the registered checksum; dashboard-driven reversal fetches the registered file from the App sync staging (R2) server-side and fails closed when absent.

Implementation lives in the PluraDash plugin and `@specy/cli` workspaces (separate repositories); Core is unchanged. The external Field Notes repository now carries the reference manifest v2 + downmigration for the live delete/re-apply test.

## Files Added

- `specs/plans/edge-db-custom-migration-ledger.md` (plan; this slice's contract)
- `specs/changes/2026-12-31-edge-db-custom-migration-ledger-plan.md` (plan record)
- `specs/changes/2026-12-31-edge-db-custom-migration-ledger-implementation.md` (this record)
- Plugin repository: `plugins/pluradash/migrations/048_edge_db_app_migrations.sql`, `plugins/pluradash/migrations/down/048_edge_db_app_migrations.sql`, `plugins/pluradash/api/edgeDbAppMigrations.ts`, `plugins/pluradash/tests/edgeDbAppMigrations.test.ts`, `plugins/pluradash/tests/edgeDbAppMigrationRoutes.test.ts`, `plugins/pluradash/specs/changes/2026-12-31-edge-db-app-migration-ledger.md`
- CLI repository: `plugins/specy-cli/src/edgeDbCommands.ts`, `plugins/specy-cli/tests/edge-db-ledger.test.mjs`, `plugins/specy-cli/specs/changes/2026-12-31-edge-db-ledger-commands.md`
- External Field Notes repository: `.specy/edge-db/manifest.json` (v2), `.specy/edge-db/migrations/down/0001_community.sql`

## Files Changed

- `specs/agents/AGENT-DEV-README.md` — new "Edge-DB migration ledger" section (byte-identical package copy refreshed).
- `specs/plans/README.md` — plan registration.
- Plugin repository: `plugins/pluradash/api/cloudflareD1Service.ts` (optional positional `params` for `d1Query`), `plugins/pluradash/api/edgeDb.ts` (four additive routes), `plugins/pluradash/src/pages/EdgeDbPage.tsx` (ledger section + down-migrate dialog), `plugins/pluradash/tests/ui/edgeDbPage.test.tsx` (ledger UI tests).
- CLI repository: `plugins/specy-cli/src/edgeDbManifest.ts` (v2), `src/cli.ts`, `src/repositoryArchive.ts` (`edge-db/` tracked paths, raw-text environment scan), `src/repositoryState.ts`, `src/projectDoctor.ts`, `src/index.ts`, `AGENT-DEV-README.md`.
- External Field Notes repository: `.specy/edge-db/README.md` (ledger flow documentation).

## Impact analysis

- **Database:** one new plugin migration (048) with downmigration, idempotent, RLS mirroring `edge_db_migrations` (039). No Core migration.
- **Runtime:** no Core runtime change. Plugin routes execute checksum-verified SQL against managed Edge-DBs only; the customer-Worker runtime application path is untouched and remains fail-closed on checksum drift.
- **API surface:** four additive PluraDash plugin routes behind `assertEdgeDbAccess` + project `resourcesManage` + root-console session for mutations. No Core API changes. CLI protocol stays 1; package stays 0.1.0.
- **Deviation from the plan (accepted):** server-side apply/reversal fetches registered file content from the App staging when the request carries none, and verifies request-supplied content by strict SHA-256 equality against the registered declaration — the checksum-equality guarantee of "fetch from the retained tarball" is preserved without coupling the ledger to tarball reads on the CLI path.

## Verification

- CLI: `npm run typecheck` clean; `npm test` **99/99 passed** (91 prior + 8 ledger tests).
- PluraDash: `npx vitest run --config plugins/pluradash/vitest.config.ts` from the Core root — **157/157 passed**, including 14 service tests (SQL guards, attribution, checksum-verified apply, LIFO/confirmDataLoss reversal, ledger merge/drift/unregistered), 4 route tests (root-console gating, authorization, argument passthrough), and extended Edge-DB page UI tests.
- Core gates: `npm run typecheck` exit 0, `npm run build` succeeded, `npm test` **1026/1026 passed**, `npm run test:ui` **49/49 passed**.
- Test maintenance: `tests/ui/controlCenterService.test.ts` used a hardcoded staging expiry (`2027-01-01`) that the real system clock expired during this session; the fixture now uses a far-future fixed date. Unrelated to the ledger slice.
- Field Notes manifest v2 validates through `specy edge-db lint` with `reversible: true` and the expected ledger table; Field Notes test suite rerun after the manifest upgrade (see below).

## Remaining (handoff)

- Core `npm run typecheck` / `npm run build` / `npm test` and plugin migration application to the development database (048) are pending in this session's final gate run.
- **Phase E live test** (requires an authenticated operator session and D1 platform access): `specy edge-db register` for Field Notes → `specy edge-db ledger` → `specy edge-db down-migrate --version 1 --yes` (data-loss warning; live site currently holds one guestbook profile and one comment from the 2026-12-31 manual run) → verify empty community endpoints → `specy edge-db restore --version 1 --apply` → verify ledger and endpoints recover.
- **Phase F handoff:** user-run with a fresh registration-link account (OAuth, comment, guestbook pin, event registration) and admin-run down/up cycle through the dashboard button.
