# Edge-DB custom migration ledger — visible, attributed, reversible

> **Status:** Phases A–D implemented (dev) 2026-12-31 — ledger read path, manifest v2 + CLI registration/enforcement, downmigration/apply/restore, dashboard journal, tarball retention; see [`../changes/2026-12-31-edge-db-custom-migration-ledger-implementation.md`](../changes/2026-12-31-edge-db-custom-migration-ledger-implementation.md). Phase E (Field Notes live delete/re-apply) is prepared — manifest v2 + downmigration in place — and Phase F (user-run/admin-run handoff) awaits an operator session. No production use.
>
> **Scope:** PluraDash plugin (server routes + dashboard UI), `@specy/cli` (registration/lint/ledger commands), repository-sync tracked paths, and the external `fieldnotes-dev` reference project as the live test subject.
>
> **Trigger:** the Field Notes pilot proved that application-owned D1 migrations work, but they are invisible to the Specy Edge-DB overview, carry no attribution, have no downmigration, and are not retained in the R2 repository tarball.

This plan gives the user one authoritative overview of **everything written into a managed Edge-DB**, records **which authenticated session declared and applied each migration and when**, makes custom migrations **composable and reversible (enforced downmigrations)**, and makes the migration source files **recoverable from the R2-saved repository tarball**. Downmigration must always warn that data will be lost.

> **Implementation note (accepted deviation):** server-side apply/reversal verifies request-supplied SQL by strict SHA-256 equality against the registered declaration (CLI path) or fetches the registered file from the App sync staging (dashboard path) — the checksum-equality guarantee of §5.1 is preserved without a tarball read on the CLI path.

---

## 1. Current state (verified 2026-12-31)

### 1.1 What exists today

| Piece | Location | Behavior |
|---|---|---|
| D1-side journal `_specy_migrations` | `plugins/pluradash/edge-db-migrations/0001_specy_baseline.sql` | Created **always** at Edge-DB creation (baseline version 1 is infrastructure, not feature-gated). Provisioning/migrate insert one row per applied migration (version, name, SHA-256); a failed journal insert rolls back the whole provisioning attempt. **The journal is write-only today — nothing ever reads it for display.** |
| Postgres-side manifest `pluradash.edge_db_migrations` | plugin migration `039` | Best-effort mirror written via service role after each successful D1 application; carries `source` attribution (`feature`/`manual`/`custom`). Feeds `GET /edge-db/manifest` and the dashboard overview. A failed write is logged, not fatal. |
| Pending-migration decision | `loadPendingEdgeDbMigrations(row.schema_version)` | Reads `schema_version` from the **Postgres** registry row (`pluradash.edge_databases`), never from D1. |
| D1 access | `plugins/pluradash/api/cloudflareD1Service.ts` → `d1Query()` | Platform D1 REST token from Secrets Store (`SS_PLURADASH_D1_API_TOKEN`), account-scoped. This is the existing, sanctioned way to read/write D1 from the plugin. |
| Application-owned migrations | external repo `.specy/edge-db/` (`manifest.json` + `migrations/*.sql`) | Applied **lazily at runtime by the customer Worker** (`src/lib/runtime.ts` → `applyMigrations()`): per-isolate memoized, checksum-verified against the manifest, fail-closed on drift, ledger table is `<ownedTablePrefix>schema_migrations` (Field Notes: `fieldnotes_schema_migrations`). **Invisible to Specy; no downmigration; no attribution.** |
| CLI manifest validation | `plugins/specy-cli/src/edgeDbManifest.ts` + `doctor` | Validates manifest v1: ascending versions, checksum match, ≤ 1 MiB, dangerous-SQL rejection, owned-table-prefix enforcement. **Downmigrations are unknown to the CLI.** |
| Repository tarball retention | `plugins/specy-cli/src/repositoryArchive.ts` → `assertTrackedWritePath()` | Tracked design paths are **only** `specy.json`, `projects/`, `templates/`. **`.specy/edge-db/` is not synced to the App staging (R2-backed) tarball today.** |

### 1.2 Field Notes ground truth

- The `APP_DB` binding points at the managed project Edge-DB `specy-f7f9123f-myahqi3n` (Cloudflare database `7eaceec8-d717-4718-a735-cd9ab6ab76c8`) — created through `provisionEdgeDb()`, so `_specy_migrations` exists there with the feature-migration rows.
- `0001_community.sql` has been applied (live guestbook/comment reads return real rows; the journal row lives in `fieldnotes_schema_migrations`).
- The current remote state is **not** zero: one guestbook profile and one comment exist from the owner's manual run — acceptable for the downmigration test (data loss is the point of the test).

### 1.3 Problems

1. The user cannot see in Specy what is inside their Edge-DB beyond the platform feature migrations.
2. A frontend agent can add migrations that Specy never learns about — no registration, no attribution, no audit.
3. No reversal path; "fix a bad migration" means manual Cloudflare console work.
4. Migration SQL files are not in the R2-saved tarball, so a lost checkout loses the exact applied SQL.

---

## 2. Goals and non-goals

### Goals

- **G1 — Ledger visibility.** Read `_specy_migrations` **from D1 via the platform D1 API** (`d1Query`) and present a merged ledger in the Edge-DB overview: platform journal (live from D1), Postgres manifest with source attribution, and registered application-owned migrations.
- **G2 — CLI-enforced registration.** Any `.specy/edge-db` migration must be **registered with Specy** (manifest entry + downmigration checksums) before compile/deploy. The server records **which authenticated session registered it and when**.
- **G3 — Composability.** Strictly ascending versions, checksummed up/down pairs, idempotent up SQL, LIFO reversal: only the highest applied version may be downmigrated.
- **G4 — Enforced downmigrations.** A migration without a valid down pair cannot be registered. Downmigration runs server-side via the D1 API, updates both ledgers, and requires an explicit data-loss confirmation.
- **G5 — Attribution.** The overview shows, per migration: registered by (user/subject) + timestamp, applied by (`worker-runtime` vs. session) + timestamp, checksum, source, status.
- **G6 — R2 retention and re-add.** `.specy/edge-db/**` becomes part of the tracked repository design synced into the App staging tarball; a downmigrated migration can be re-added from that retained state (manifest + file) and re-applied.
- **G7 — Field Notes as reference proof.** Delete the Field Notes community tables via the new downmigration path, re-apply them through the new registration/apply path, and hand off for the owner's user-run and admin-run.

### Non-goals

- No arbitrary SQL endpoint. The D1 API executes **only** checksum-verified content of registered migration files.
- No changes to Specy mirror tables (`pages`, `page_schemas`, `objects`, `_specy_*`, `app_*`) — the existing CLI/table-prefix guards stay.
- No automatic migration execution at deploy time; the deployed Worker's lazy runtime application remains the default apply path for fresh databases.
- No cross-database transactions; each migration applies as one D1 batch.
- No Core changes beyond carrying one opaque manifest hash in the compile receipt if needed (see §5.3) — Core must not gain D1/vendor logic.

---

## 3. Contracts

### 3.1 Manifest v2 — composable and reversible

`.specy/edge-db/manifest.json` gains an additive, required-for-registration `down` block per migration:

```json
{
  "manifestVersion": 2,
  "bindingHandle": "APP_DB",
  "ownedTablePrefix": "fieldnotes_",
  "ledgerTable": "fieldnotes_schema_migrations",
  "migrations": [
    {
      "version": 1,
      "name": "0001_community",
      "path": "migrations/0001_community.sql",
      "sha256": "<up sha256>",
      "down": { "path": "migrations/down/0001_community.sql", "sha256": "<down sha256>" }
    }
  ]
}
```

Rules (enforced by CLI lint and by the registration API):

- `manifestVersion: 2` is required for **new registrations**; v1 manifests remain readable (treated as "declared without downmigration" and flagged `not_reversible` in the ledger, but a v1 migration cannot be newly registered).
- `down.path` must exist, hash-match, be ≤ 1 MiB, and re-run the same safety checks as up SQL.
- Down SQL may only touch `<ownedTablePrefix>` tables/indexes: `DROP TABLE`, `DROP INDEX`, `DROP COLUMN`, `DELETE FROM`. Reject anything else, and reject `_specy_*`, mirror, and auth tables with the existing regex guard.
- `ledgerTable` (optional, default `<ownedTablePrefix>schema_migrations`) names the app-owned journal the runtime writes; the CLI verifies the up SQL creates it. This standardizes the table name so the server can read the app journal generically.
- Up SQL remains idempotent (`IF NOT EXISTS`); down SQL must be safe to run exactly once per version (the server refuses a version that is not currently applied).

### 3.2 Server: registration, ledger, apply, down-migrate (PluraDash plugin)

New plugin migration **`048_edge_db_app_migrations.sql`** (+ down file, per plugin convention):

```sql
create table if not exists pluradash.edge_db_app_migrations (
  id uuid primary key default gen_random_uuid(),
  edge_db_id uuid not null references pluradash.edge_databases(id) on delete cascade,
  version integer not null,
  name text not null,
  up_sha256 text not null,
  down_sha256 text not null,
  ledger_table text not null,
  status text not null default 'declared',      -- declared | applied | downmigrated
  registered_by uuid not null,                  -- auth user id of the registering session
  registered_subject text not null,             -- JWT sub of the registering session
  registered_at timestamptz not null default now(),
  applied_by text,                              -- 'worker-runtime' | auth user id | 'system'
  applied_at timestamptz,
  downmigrated_by uuid,
  downmigrated_at timestamptz,
  unique (edge_db_id, version)
);
```

Routes under the existing `/api/plugin/pluradash/edge-db` router (same gate: `assertEdgeDbAccess` + `authorizeCoreProject(..., 'resourcesManage', true)`; root-console session posture where mutations are involved, mirroring `/bind`):

| Route | Contract |
|---|---|
| `PUT /edge-db/app-migrations` | Registers the desired manifest set (versions, names, up/down checksums, ledger table). Server verifies the Edge-DB row, checksum format, prefix safety, and LIFO coherence; upserts rows idempotently; **records `registered_by`/`registered_subject`/`registered_at` on first declaration** (re-registration with identical checksums is a no-op; changed checksums bump attribution). Returns the recorded attribution. |
| `GET /edge-db/ledger` | Merged, read-only view: (a) registered app migrations from Postgres with attribution, (b) **live `_specy_migrations` rows read from D1 via `d1Query`**, (c) best-effort app journal rows read from D1 via `SELECT version, name, checksum, applied_at FROM <ledgerTable>` (empty/missing table is not an error), (d) the platform manifest rows with source attribution. Each row carries a derived status: `declared` / `applied` / `applied_drifted` (checksum mismatch between declaration and D1 journal) / `downmigrated` / `unregistered` (present in D1 journal or app journal but never declared). |
| `POST /edge-db/app-migrations/apply` | Applies pending **registered** up migrations server-side via `d1Query` in one batch per migration (up SQL + journal insert into `_specy_migrations`? — no: the app journal insert is the app's own convention; the platform journal row is inserted only for platform migrations). Applies to the **app ledger**: up SQL batch + `<ledgerTable>` insert, attributed `applied_by = session user id`. Refuses versions that are not the lowest pending one (composable ascending order). |
| `POST /edge-db/down-migrate` | Body `{ version, confirmDataLoss }`. Requires `confirmDataLoss === true` (server-enforced; the UI button and CLI both supply it after the warning). Preconditions: the version is **registered**, currently **applied**, checksums match the D1/app journal, and it is the **highest applied version** (LIFO). Executes the down SQL + journal delete/update in one D1 batch, sets `status = 'downmigrated'` with `downmigrated_by/at`, and leaves an audit row. German error messages throughout. |

The registration surface is declarative-only: the SQL itself is **not** uploaded through the registration call — the server later fetches file content only from the R2 tarball (§3.4) or trusts the deployed Worker's checksum-verified runtime path. This keeps the API surface checksum-level and avoids a raw-SQL upload channel.

### 3.3 CLI enforcement (`@specy/cli`)

New command group (public HTTP APIs only; protocol stays 1):

| Command | Behavior |
|---|---|
| `specy edge-db lint` | Validates manifest v2 locally (pairs, checksums, safety regexes, ledger table). Wired into `doctor` as an upgraded `edge-db-manifest` check (v1 → `not_reversible` warning, not failure, for existing repos). |
| `specy edge-db register --yes` | Reads the local manifest, calls `PUT /edge-db/app-migrations`, prints the server-recorded attribution (who/when). Interactive confirmation defaults to No; non-interactive requires `--yes`. |
| `specy edge-db ledger` | Prints the merged ledger JSON (declared/applied/drifted/unregistered + attribution). |
| `specy edge-db down-migrate --version <n> --yes` | Prints the German data-loss warning and the exact tables affected (parsed from the down SQL), requires `--yes` non-interactively; interactive confirmation defaults to No. |
| `specy edge-db apply --yes` | Calls the apply route for pending registered versions (admin-run path; the deployed Worker's lazy runtime path remains the default for fresh databases). |
| `specy edge-db restore --version <n>` | Re-adds a previously downmigrated migration from the R2 tarball state: pulls `edge-db/manifest.json` + the migration file from the App archive (repo pull semantics, reviewed), re-registers, and (optionally, with `--yes`) applies. |

Enforcement gates:

- `specy compile` (and `deploy`) fails with `edge_db_registration_required` / `edge_db_registration_drift` when `.specy/edge-db/manifest.json` exists but the registered declarations are missing or checksum-stale. The compile request already carries stable schema keys; it additionally carries the Edge-DB manifest hash as an opaque build input.
- The **provider submission authorization** (`authorizeSubmission` in the PluraDash deploy target) compares that hash against the registered declarations and denies submission on drift — Core only transports the hash; the policy stays provider-owned (same pattern as `target_baseline_hash`).
- The runtime checksum-drift fail-closed behavior in the customer Worker is unchanged and remains the last line of defense.

### 3.4 R2 retention via the existing repository sync

- Extend `assertTrackedWritePath()` to accept `edge-db/` (manifest + `migrations/**` + `migrations/down/**`), and teach `repo pull/push/status/diff` to treat these files as tracked design (text files; secret-canary scanning applies to SQL like to JSON).
- Consequence: `specy repo push` stores the migration files + manifest in the App development staging (R2-backed), and the production-snapshot/archive path retains them under the existing staging TTL. `restore` reads from there.
- The migration SQL in the tarball is the **same file** whose checksum is registered — a restored file with a divergent hash fails closed and must be re-registered deliberately.

### 3.5 Dashboard (German, PluraDash plugin UI)

On the existing Edge-DB page (`EdgeDbPage.tsx`), add a **"Migrations-Journal"** section:

- Table columns: Version, Name, Quelle (`feature`/`app`), Prüfsumme (short), Registriert von/am, Angewendet von/am (`Worker-Laufzeit` vs. session label), Status (`deklariert`/`angewendet`/`Drift`/`zurückgesetzt`/`nicht registriert`).
- Rows read live from D1 (platform journal + app journal) are badged **"Live aus D1 gelesen"** with a freshness note (no caching guarantees).
- Per custom migration with `status = applied` and a registered down pair: a **"Zurücksetzen (Datenverlust)"** button opening a confirmation dialog: *"Achtung: Beim Zurücksetzen werden die Daten der betroffenen Tabellen unwiderruflich gelöscht. Dies kann nicht rückgängig gemacht werden."* — requiring an explicit confirmation (checkbox + button); the request sends `confirmDataLoss: true`.
- A re-add hint after downmigration points to `specy edge-db restore` (the UI never uploads SQL itself).

---

## 4. Implementation phases

### Phase A — Ledger read path (server + UI, read-only)

1. `GET /edge-db/ledger` merging Postgres manifest + live `_specy_migrations` (via `d1Query`) + best-effort app journal read.
2. Dashboard ledger table (no actions yet).
3. Tests: fake D1 service outcomes, gate/authorization tests, missing-table tolerance, drift detection.
- **Precondition check at implementation start:** confirm on the dev Edge-DB that `_specy_migrations` contains the expected feature rows (baseline always; SSO/pages/objects per enabled features) — proving "applied at creation" and giving the live-read test data.

### Phase B — Manifest v2 + CLI registration

1. `edgeDbManifest.ts` v2 parsing (additive), down-pair validation, `ledgerTable` convention, extended safety regexes for down SQL.
2. Plugin migration `048_edge_db_app_migrations.sql` + down file; registration in `scripts/lib/migration-order.mjs` equivalent for the plugin and tests.
3. `PUT /edge-db/app-migrations` + `specy edge-db lint/register/ledger`; doctor wiring.
4. Tests: CLI (pairs, drift, rejection adversaries), route authorization, idempotent re-registration.

### Phase C — Enforcement wiring

1. Compile request carries the Edge-DB manifest hash (opaque build input, hashed into the receipt like other build inputs).
2. PluraDash `authorizeSubmission` denies on registration drift (`edge_db_registration_drift`).
3. CLI compile/build gates with German errors and next-step hints.
4. Tests: drift denial, legacy v1 repo behavior (warn, not break).

### Phase D — Downmigration, apply, restore

1. `POST /edge-db/app-migrations/apply` and `POST /edge-db/down-migrate` with LIFO, checksum, and `confirmDataLoss` guards.
2. Dashboard button + confirmation dialog (German data-loss warning).
3. `assertTrackedWritePath` extension for `edge-db/`; repo sync round-trip tests including SQL canaries.
4. `specy edge-db restore/apply`; adversarial down-SQL tests (mirror-table drop attempts, `PRAGMA`, non-LIFO).

### Phase E — Field Notes reference migration

1. Field Notes repo: manifest → v2, add `migrations/down/0001_community.sql` (drops all six `fieldnotes_*` tables + indexes + journal), re-run `specy doctor`, `specy edge-db register`.
2. **Live test on the dev deployment:**
   1. `specy edge-db ledger` — shows `0001_community` as applied, attributed to the pilot session.
   2. `specy edge-db down-migrate --version 1 --yes` — data-loss warning printed; tables + journal rows removed; ledger shows `downmigrated`; public community endpoints return empty/404-safe reads.
   3. `specy edge-db restore --version 1` (from the R2 tarball) → `specy edge-db apply --yes` — tables + journal re-created; ledger shows `applied` with the new attribution.
   4. Alternatively verify the deployed Worker's lazy re-application on first request (fresh `schemaPromise` per isolate) — both paths must converge to the same checksum state.
3. Update Field Notes `.specy/edge-db/README.md` and the external change record (plugin repo rules: plugin changes are documented in the plugin's own repository; Field Notes changes in its own repository).

### Phase F — Handoff

1. **User-run (new account):** fresh registration-link account performs the existing acceptance flow (OAuth, comment, guestbook pin, event registration) against the re-applied schema — proving the re-applied migration is functionally identical.
2. **Admin-run:** owner uses the dashboard button to downmigrate (observing the data-loss warning) and re-applies via the UI hint + CLI restore/apply — proving the full operator loop without CLI-only knowledge.
3. Reset disposable rows/invitations afterward, per the established pilot hygiene.

---

## 5. Safety rules

1. **No raw SQL channel.** Server-side apply/down-migrate execute only checksum-verified registered file content fetched from the retained tarball or already-verified runtime state. The registration API sees checksums, never SQL text.
2. **Prefix guards everywhere.** Up and down SQL must pass the existing mirror/auth-table and dangerous-statement regexes; down additionally restricts to owned-prefix destructive statements.
3. **LIFO only.** Downmigration refuses any version below the highest applied one; apply refuses gaps.
4. **Explicit data-loss consent** is required on every down path (UI dialog, CLI `--yes`, server flag). Interactive default is No.
5. **Idempotent ledgers.** Upserts on `(edge_db_id, version)`; identical re-registration never duplicates rows; drift is surfaced, never auto-resolved.
6. **No secrets in ledger rows** — user id / JWT subject / timestamps only; German UI copy contains no technical meta-documentation beyond what the operator needs.
7. **EUPL boundary.** All D1/vendor logic stays in the PluraDash plugin; CLI stays on public HTTP APIs; Core gains at most an opaque hash transport.

---

## 6. Verification gates

| Gate | Expectation |
|---|---|
| PluraDash tests | Existing 137/137 retained; new route/service/UI tests for ledger, registration, apply, down-migrate |
| CLI tests | Existing 91/91 retained; new manifest-v2, register/ledger/restore, drift-gate tests (target ≥ 105) |
| Core tests | 1026/1026 unchanged (no Core behavior change; hash transport only, if adopted) |
| Field Notes tests | 16/16 retained; ledger-status integration test added |
| Live D1 verification | `_specy_migrations` read returns expected feature rows; after down/apply cycles the journal and app ledger match the registered checksums |
| Browser flows | User-run acceptance after re-apply; admin-run down/up cycle through the UI |

---

## 7. Open decisions

1. **Ledger naming convention** — proposed: app journal table must be `<ownedTablePrefix>schema_migrations` (manifest `ledgerTable` field makes it explicit). Alternative: per-migration `ledgerTable` overrides; rejected for now (composability favors one journal per Edge-DB).
2. **Where enforcement lives** — proposed: provider submission authorization (PluraDash) with Core transporting only the opaque manifest hash. Alternative: a Core-side generic "declared inputs" list; deferred until a second provider needs it.
3. **Retention duration** — migration files inherit the App staging TTL; a longer-lived "pinned migrations" retention in R2 is a possible follow-up if operators need longer recovery windows.
4. **Whether `specy edge-db apply` should also exist in the dashboard** as an "Anwenden" button for pending declared versions (currently CLI-only) — deferred to Phase D review.

---

## 8. Related documents

- [`../agents/producer-cli.md`](../agents/producer-cli.md) — CLI boundary and verification summary
- [`../agents/producer-runtime-configuration.md`](../agents/producer-runtime-configuration.md) — compile/receipt/runtime configuration contract
- [`../platform/project-resource-bindings.md`](../platform/project-resource-bindings.md) — project resource binding contract
- [`specy-runtime-specy-cli.md`](specy-runtime-specy-cli.md) — umbrella status of the active slice
- [`../changes/2026-12-27-dedicated-project-edge-dbs.md`](../changes/2026-12-27-dedicated-project-edge-dbs.md) *(PluraDash plugin repository)* — managed Edge-DB foundation
- External: `fieldnotes-dev/.specy/README.md` and `.specy/edge-db/README.md` — application-owned migration contract
