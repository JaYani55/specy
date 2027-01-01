# Edge-DB OAuth platform tier and registration-link verification layer

## Summary

Implemented two related Edge-DB slices:

1. **OAuth client-flow platform tier** — the OAuth 2.1 client plumbing every Specy frontend needs is now platform-owned Edge-DB infrastructure instead of per-app boilerplate: `_specy_oauth_clients` (RFC 7591 dynamic client registration memo) and `_specy_oauth_states` (server-side PKCE state store) ship as **always-applied** platform migration `0008_specy_oauth_flows.sql` (baseline infrastructure, applied at Edge-DB creation and via the existing migrate path). Field Notes cut over: `src/lib/oauth.ts` reads the platform tables exclusively, and app-owned migration `0002_drop_oauth_tables.sql` removes its duplicates (with a downmigration that recreates the empty stores).

2. **Registration-link verification layer** — a registration link can now be **explicitly connected to an Edge-DB**:
   - **Selection check**: `GET /api/plugin/pluradash/edge-db/available` lists the workspace's active Edge-DBs; both the CLI (`specy registration-links create --edge-db <id>`) and the dashboard link editor validate the selection against it before creation (`edge_db_not_available` on mismatch).
   - **Unique value**: connecting a link generates a per-link unique 32-hex verification tag, records it in the new plugin registry `pluradash.edge_db_registration_links` (migration 049) and seeds it into `_specy_registration_links` inside the Edge-DB (platform migration `0009_specy_registration_verification.sql`, always applied).
   - **Acceptance write**: Core emits the opaque `edge.sync.registration` queue message (`accepted`/`revoked`) from the acceptance and revoke/purge paths; the PluraDash consumer resolves the link's binding and writes `_specy_registrations { user_id, link_id, sub_tenant_id, verification_tag }` into exactly the bound Edge-DB — no tenant-wide fan-out. Revocation removes the seeded link row (previously accepted users stay verifiable); re-binding replaces the tag, invalidating the link's old acceptance rows.
   - **App verification**: the customer app proves invitation provenance with the seeded join (`_specy_registrations JOIN _specy_registration_links`) — a JWT alone proves workspace membership, not that the user came through a link connected to this database. Field Notes exposes it via `GET /api/community/registration/verify` and `verifyRegistration()`.

Ownership boundaries hold: Core stays generic (opaque queue message; no D1/vendor knowledge), the plugin owns the binding registry, tag generation, and all D1 writes; the customer Worker owns its runtime reads.

## Files Added (Core)

- `specs/changes/2026-12-31-edge-db-oauth-and-registration-verification.md`

## Files Changed (Core)

- `api/lib/queueEvents.ts` — `edge.sync.registration` message variant in the opaque envelope union.
- `api/routes/tenantRegistration.ts` — best-effort enqueue on acceptance (after membership success, before mails) and on revoke/purge.
- `specs/agents/AGENT-DEV-README.md` — `--edge-db` option, §5a verification contract (byte-identical package copy refreshed).

## Files Added/Changed (PluraDash plugin — separate repository)

- `edge-db-migrations/0008_specy_oauth_flows.sql`, `edge-db-migrations/0009_specy_registration_verification.sql` (bundled, baseline-infrastructure versions 8/9), `edge-db-migrations/index.ts` (+manifest entries), `api/edgeDbFeatureContribution.ts` (baseline versions now `[1, 8, 9]` — upgrades apply to existing Edge-DBs via the migrate path).
- `migrations/049_edge_db_registration_links.sql` (+ downmigration): binding registry with RLS mirroring the Edge-DB surface.
- `api/edgeDbRegistrationLinks.ts` — availability list, bind/unbind (link validation against the same workspace + active status, tag generation, D1 seeding with rollback), queue handler.
- `api/edgeDb.ts` — routes `GET /available`, `POST /registration-bindings`, `DELETE /registration-bindings/:linkId` (root console session + `assertEdgeDbAccess` + project authorization; explicit `edgeDbId` selection supported).
- `api/edgeSyncConsumer.ts` — registration messages dispatch before the tenant fan-out; mirrored message union.
- `tests/edgeDbRegistrationVerification.test.ts` (consumer: seeded-tag write, unconnected no-op, revocation cleanup, message guard).
- Dashboard: `src/services/tenantOnboardingService.ts` (availability + bind), `src/components/organization/RegistrationLinksCard.tsx` (Edge-DB selector in the link editor with workspace check and German verification copy).

## Files Added/Changed (`@specy/cli` — separate repository)

- `src/registrationLinks.ts` — `listAvailableEdgeDbs` (workspace check) and `bindRegistrationLinkToEdgeDb`.
- `src/cli.ts` — `registration-links create --edge-db <id>` validates against the workspace list before creation, binds after creation, and reports `edgeDb: { id, name, connected: true }`; help text updated.
- `AGENT-DEV-README.md` — refreshed (byte-identical with Core).

## Files Changed (Field Notes — separate repository)

- `src/lib/oauth.ts` (platform table names), `src/lib/d1.ts` (`PLATFORM_MIGRATION_REQUIRED` 503 for missing `_specy_*` tables), `src/lib/runtime.ts` (bundles migration 2), `src/lib/community.ts` (`verifyRegistration`), `src/pages/api/community/registration/verify.ts` (new endpoint), `.specy/edge-db/manifest.json` (migration 2 + down), `.specy/edge-db/migrations/0002_drop_oauth_tables.sql` (+ down), `.specy/edge-db/README.md`, `tests/community.test.mjs` (per-version ledger fake + provenance-join test).

## Impact analysis

- **Database:** Core — none. Plugin — migration 049 (+ down). Edge-DB platform tier — bundled migrations 0008/0009 applied at creation and via the existing migrate path to existing databases.
- **Runtime:** acceptance/revoke enqueue one opaque queue message (best-effort; the audit trail remains authoritative when the queue is unavailable). The plugin consumer writes only into Edge-DBs whose links are bound. Field Notes requires the platform migration 0008 BEFORE deploying the OAuth cutover (missing tables fail closed with a 503 and German/English operator guidance).
- **API surface:** three additive plugin routes; one additive opaque queue message type; no Core schema or DTO change. The verification tag never appears in public API responses.

## Verification

- Core: `npm run typecheck` exit 0; `npm run typecheck:api` — no diagnostics in touched files; `npm test` **1026/1026 passed**.
- PluraDash: **161/161 passed** (incl. 4 new consumer tests; service/route/UI suites from the ledger slice retained).
- CLI: typecheck clean; `npm test` **99/99 passed**.
- Field Notes: `npm test` **17/17 passed** (per-version ledger idempotency, OAuth platform-table fakes, provenance-join test); `astro check` 0 errors; manifest v2 validates via `specy edge-db lint` with both migrations reversible.
- Live verification remains an operator handoff: apply plugin migrations 048/049, run the Edge-DB migrate for platform 0008/0009, deploy, then register through a `--edge-db`-connected link and check `verifyRegistration` against the seeded join.

## Remaining

- Deployment ordering: plugin migrations 048+049 → Edge-DB migrate (platform 0008/0009) → Field Notes redeploy → link creation with `--edge-db` → acceptance → app verification check.
