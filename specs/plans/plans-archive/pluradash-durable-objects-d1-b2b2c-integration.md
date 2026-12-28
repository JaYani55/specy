# PluraDash Durable Objects & D1 — B2B2C Integration Plan

> **Status:** Draft (not yet implemented) — **Chunk 2 of 2** (later feature)
> **Date:** 2026-11-28
> **Prerequisite:** [`rbac-rework.md`](rbac-rework.md) (Chunk 1) — this plan **must not start** before the prerequisites in §2 are shipped.
> **Depends on:** [`../auth/authentication-authorization.md`](../auth/authentication-authorization.md) · [`../auth/oauth-mcp-authentication.md`](../auth/oauth-mcp-authentication.md) · [`../auth/api-tokens.md`](../auth/api-tokens.md) · [`../agents/plugin-hooks.md`](../agents/plugin-hooks.md) · [`../platform/binding-management.md`](../platform/binding-management.md) · [`specs/changes/2026-07-04-pluradash-worker-connectors.md`](../changes/2026-07-04-pluradash-worker-connectors.md)
> **Annex:** Phase G is the integrated form of [`datastreams-connection-overview.md`](datastreams-connection-overview.md) (kept as the detailed annex)

**Scope of this chunk:** the customer-facing product layer built on the RBAC v2 substrate —

1. **Centralized B2B2C identity (free end-user accounts):** customer-generated invite links provisioning free Specy accounts for end-users, bound directly to the customer's workspace and sub-tenant.
2. **Durable Objects (paid realtime tier):** low-latency WebSocket collaboration, presence, and sequential conflict-free patching over core `objects`, delivered through the PluraDash plugin.
3. **Customer D1 contract:** how customer-owned D1-backed Workers consume and verify the Specy JWT for their own domain data — no per-tenant auth stacks, no password storage, no key rotation.
4. **Datastreams connection overview:** the operator-facing Specy ↔ frontend connection dashboard with basic health data per connection, plus the objects-datastream consumption contract documentation (closes the undocumented-frontend-contract gap left by Chunk 1 Phase C item 9).

**Explicitly out of scope here:** the RBAC rework itself (claims, sub-tenants, scoped roles, `objects` field-level RBAC, hard tenancy cutover) — that is Chunk 1.

**EUPL boundary:** PluraDash lives in `plugins/pluradash/` (separate gitignored repo) and communicates with core **only** via documented hook targets, generated plugin route mounting (`/api/plugin/pluradash/…`), and declared `wrangler_intents`. Every new hook target this plan introduces must be registered in [`../agents/plugin-hooks.md`](../agents/plugin-hooks.md) with contract, dispatch point, and status. Plugin changes are documented in the plugin repo, not here.

---

## 1. Inherited Assumption Audit (summary)

The full audit lives in [`rbac-rework.md`](rbac-rework.md) §1. Rows this plan consumes:

- **A9 (confirmed):** plugin `durable_objects` binding intents are already a supported intent kind (`scripts/lib/binding-intents.mjs` — entries need `name` + `class_name`, namespace = worker, no instance provisioning). Declaring the DO binding is therefore a pure plugin concern.
- **X1 (denied):** D1 does not exist in this repository — `INTENT_KINDS` has no `d1_databases`, core wrangler has none. Customers *can* already verify Specy JWTs in their own D1 Workers against Supabase's JWKS with zero repo change. Whether Specy should *provision* D1 is decision **D1** below.
- **X2 (denied):** core `tenant_invitations` does not exist — invitations live in `pluradash.organization_invitations` (plugin migration 019), with the audited lifecycle documented in [`../platform/multi-tenancy.md`](../platform/multi-tenancy.md) §"Workspace Invitations" and the core `publicRoutes` slot for `/invitation/accept`.
- **C1/C2 (corrections):** claims are top-level (not `app_metadata`); audience entitlement is the separate top-level `token_audiences: string[]` claim checked per surface — the standard `aud` stays `"authenticated"` (GoTrue validates it internally).
- **X3 (denied):** no DO class or DO hosting exists anywhere today — the realtime tier is greenfield.

---

## 2. Prerequisites from the RBAC Rework (hard gate)

This plan builds on the following shipped outcomes of [`rbac-rework.md`](rbac-rework.md) §6:

| # | Prerequisite | Consumed by |
|---|---|---|
| P1 | `public.sub_tenants` + `tenant_users(sub_tenant_id, tenant_roles)` with RLS | Invitations (§3), DO routing/scoping (§4) |
| P2 | Hook v2 emitting top-level `tenant_id`, `sub_tenant_id`, `tenant_roles`, `is_tenant_admin`, `token_audiences` (incl. `specy-objects-do`, `specy-customer-app`) | Everything — all three phases verify claims from this contract |
| P3 | `requireAudience()` guard + `aud` helpers; PAT pinning with `allowed_aud` | Plugin routes, D1 verification contract |
| P4 | `public.can_access_tenant_scope()`, `objects.version`, `objects.realtime_enabled`, `public.object_role_policies`, `public.patch_object()` RPC | DO patch pipeline and write-behind (§4) |
| P5 | `switch_active_tenant()` RPC + session refresh semantics | Invite accept and workspace switcher |
| P6 | Hardened RLS: no implicit super-admin content access — tenant access only via a real (self-granted, time-boxed, **API-unexposed**) membership; super-admin PATs now allowed with mandatory `expires_at` + `allowed_aud` pin | Paid-tier entitlement checks cannot be bypassed by platform roles |

---

## 3. Phase D — B2B2C Invite Onboarding (free end-user accounts)

### 3.1 Flow (end-to-end)

1. **Link generation:** a customer's backend (their D1 Worker, their own service, or the Specy API) creates a single-use invitation record `{ tenant_id, sub_tenant_id, tenant_roles, email, token_hash, expires_at }` and sends a branded invite/magic link to the end-user.
2. **Central authentication:** the user authenticates through Supabase Auth (Specy-branded callback, or headless accept embedded on the customer's domain). If the user already has a Specy account from another customer's app, the existing `auth.users` identity is **reused** — one identity, many workspace bindings.
3. **Workspace binding:** on callback verification the server inserts the `tenant_users` membership `(tenant_id, sub_tenant_id, tenant_roles, status='active')`; active-tenant pointer set per the Chunk 1 mechanism (`tenants.default_for_user_id`).
4. **Scoped token minting:** the next sign-in/refresh mints claims per the P2 contract — the end-user token is scoped to exactly one `(tenant_id, sub_tenant_id)` pair with its `tenant_roles`.

### 3.2 Data model — decision D3

| Option | Description | Consequence |
|---|---|---|
| (a) Promote to core | New `public.tenant_invitations` core table + core routes; PluraDash keeps the UI slot | B2B2C identity becomes a core capability usable by any customer/plugin; plugin schema eventually deprecated |
| (b) Stay in PluraDash | Extend `pluradash.organization_invitations` with `sub_tenant_id` + `tenant_roles` (plugin migration); core provides nothing new | Fastest; but B2B2C identity stays proprietary and every future customer app depends on PluraDash |

**Recommendation: (a) core promotion** — B2B2C identity is listed as a core deliverable (free end-user accounts), and the invitation lifecycle is already audited and proven; port it. PluraDash keeps the frontend (`publicRoutes` slot `/invitation/accept`) and, during a transition window, a sync/backfill from its own table. The plugin-migration part of option (b) becomes the fallback if product prioritization changes.

Implementation when (a):

5. `2026MMDD0001_tenant_invitations_core.sql`
   - `public.tenant_invitations` (`id`, `tenant_id`, `sub_tenant_id` FK, `tenant_roles text[]`, `email`, `token_hash`, `status ∈ {pending, sent, accepted, expired, cancelled}`, `expires_at`, `invited_by`, `created_by`, timestamps; unique partial index `(tenant_id, lower(email)) WHERE status IN ('pending','sent')`).
   - RLS: tenant admins manage own-tenant invitations; recipients read nothing (lookup is token-hash based, unauthenticated).
   - Lifecycle ported verbatim from the audited flow: 32-byte token, SHA-256-only storage, 7-day expiry, lazy expiry transitions on lookup/accept/list, `mail_delivery_jobs` event, raw token returned once for re-display.
6. `api/routes/invitations.ts`
   - `POST /api/tenants/:tenantId/invitations` — tenant admin (`requireAppRole('admin')` or session-level `isTenantAdmin`), body: email, `sub_tenant_id`, `tenant_roles`, optional expiry.
   - `GET /api/invitations/lookup?token=…` — public; resolves token hash to safe display data (organization name, recipient e-mail, admin flag, expiry, account-exists flag); lazily expires stale rows.
   - `POST /api/invitations/accept` — public with **optional** bearer; both personas:
     - *Existing user:* bearer e-mail must match the invitation recipient (a logged-in user cannot accept someone else's invitation).
     - *New user:* `username` + `password`; server creates the auth user (e-mail pre-confirmed), the `user_profile` row (bootstraps default workspace), seeds the base `user` platform role (required — the console login gate denies zero-role users), then inserts the membership `(tenant_id, sub_tenant_id, tenant_roles, status='active')` via the admin client **after token validation** — a brand-new member cannot pass tenant-admin RLS on their own.
   - Preserved refusals: no self-modification; no removal of the last active tenant admin; membership PATCH/DELETE stay user-scoped so `tenant_users` RLS remains the enforcement layer.
7. **Headless accept:** the same routes serve `Accept: application/json` for customer-domain embedding (no Specy branding requirement in payloads). PluraDash's `AcceptInvitationPage` (core `publicRoutes` slot) remains the Specy-hosted UI; the headless endpoint is what customer domains call directly.
8. **Customer-side link generation:** two supported modes — (i) call the Specy tenant-admin API with a pinned PAT (`pinned_tenant_id` + `allowed_aud`, per Chunk 1); (ii) generate in the customer's own backend and insert via that PAT. Both produce the same single-use record; raw tokens are only ever returned once.

---

## 4. Phase E — Durable Objects (paid realtime tier)

### 4.1 Hosting — decision D7

| Option | Description | Consequence |
|---|---|---|
| (a) DO in the core Worker | PluraDash contributes the `ObjectsDurableObject` class; core generates a DO export/binding section in `wrangler.jsonc` | Single worker; requires a **new core mechanism** for exporting plugin DO classes (today only plugin routes/hooks are generated); couples the paid proprietary tier to the open-source deploy artifact |
| (b) Separate PluraDash realtime Worker | PluraDash deploys its own proprietary Worker hosting the DO class; it verifies Specy JWTs at its own edge via Supabase JWKS and talks to core via authenticated API routes | Matches the existing pattern (`isibot` connector worker with worker-secret auth, `specs/changes/2026-07-04-pluradash-worker-connectors.md`); core stays DO-free; the DO binding declared via `wrangler_intents` is only needed under option (a) |

**Recommendation: (b)** — the realtime tier is a paid proprietary product; hosting it in a separate PluraDash Worker preserves the EUPL separation, requires no new core build machinery, and lets the core `wrangler.jsonc` stay DO-free. The DO binding-intent support (A9) is then used by PluraDash only if/when (a) is ever chosen.

### 4.2 Architecture (option b)

```
Browser (end-user/staff, Specy JWT `token_audiences` ∋ specy-objects-do)
   │  WSS upgrade + Bearer
   ▼
PluraDash Realtime Worker  ── verifies JWT (Supabase JWKS, cached; `token_audiences` must contain specy-objects-do)
   │  derives DO id: idFromName(`${tenantId}:${subTenantId ?? 'root'}:${objectId}`)   ← zero-IDOR: clients never supply DO ids
   ▼
ObjectsDurableObject (hibernation-enabled, SQLite storage)
   │  write-behind via debounced alarm()
   ▼
Core API  POST /api/objects/realtime/flush   ← worker-secret authenticated, service-key write into core RPC
   ▼
public.upsert_object_from_do()  (SECURITY DEFINER — the ONLY writer path for realtime mutations)
```

**Pre-upgrade authorization:** the edge route validates the JWT **and** performs a cheap entitlement precheck against core (`realtime_enabled`, `can_access_tenant_scope`) before any DO is allocated — refused sockets never cost DO compute.

### 4.3 DO internals

- **RBAC resolution:** on upgrade, the worker resolves `tenant_roles` → allowed JSON Pointer prefixes (`readPaths`, `writePaths`) from `object_role_policies` (fetched via core once per connection, passed into the DO as the initial attachment); `ws.serializeAttachment({ userId, tenantId, subTenantId, roles, readPaths, writePaths, exp })`.
- **Patch pipeline:** incoming RFC 6902 patches are validated against `writePaths` (same pointer rules as `patch_object` — no embedded NUL, integer-only indices, `-` only under `add`), applied to the DO SQLite mirror, stamped `seq + 1` (monotonic per room), and broadcast to peers **filtered by each peer's `readPaths`** (JSON-Pointer-subtree filtering).
- **Bootstrap & conflict avoidance:** the DO hydrates `(data, version)` from core on first access; flushes are rejected by core if `version` is not monotonic (see 4.4), so concurrent REST edits and DO patches converge instead of clobbering.
- **Presence:** optional presence frames scoped by `readPaths` — presence payloads must never leak fields outside a peer's read scope.
- **Session lifecycle:**
  - in-band `{type:"auth.refresh", token}` frames re-verify and re-serialize attachments before `exp`;
  - when a `tenant_users` membership is suspended or `tenant_roles` change (PluraDash membership routes), the plugin calls its **own** internal Worker RPC to terminate the affected `(tenant_id, sub_tenant_id, user_id)` sockets immediately. No core involvement needed — PluraDash owns both the membership routes and the realtime worker.

### 4.4 Core contributions required (the only core changes in this chunk)

Because core owns `objects`, **all persistence to `objects` must flow through core** — the realtime worker never touches Postgres directly:

8. `public.upsert_object_from_do(p_tenant_id, p_sub_tenant_id, p_object_id, p_data jsonb, p_version bigint, p_last_seq bigint)` — `SECURITY DEFINER` RPC:
   - re-verifies row entitlement (`realtime_enabled = true`, `(tenant_id, sub_tenant_id)` match — an accepted C8-style exception, documented like the plugin invitation-accept admin-client usage);
   - enforces monotonic `version` (`WHERE objects.version < p_version` semantics; stale/replayed flushes are no-ops);
   - bumps `version`, writes an audit row (`source = 'durable_object'`, `last_seq`);
   - returns applied/skipped so the worker can correct its mirror.
9. `POST /api/objects/realtime/flush` (`api/routes/objects.ts` or a dedicated route file):
   - authenticated by the **worker-secret pattern** already used by PluraDash connector endpoints (not a PAT, not a session — machine-to-machine);
   - maps the secret to the plugin identity, calls `upsert_object_from_do`, rate-limited per tenant.
10. **Entitlement hook target** (new, must be registered in [`../agents/plugin-hooks.md`](../agents/plugin-hooks.md)): `objects.realtime.entitlement` (api, transform) — context `{ tenantId, subTenantId, userId, realtimeEnabled }`; plugins may deny or scope realtime access (paid-tier gating). Core dispatch point: the pre-upgrade entitlement check in §4.2. This mirrors the existing "storage entitlement is resolved through backend hook targets" pattern for tenant storage.
11. **Sync hook target** (optional, same registry requirement): `objects.realtime.change` (api, observer) — fired after a successful flush so plugins can react to object changes (webhooks, projections) without polling.

### 4.5 Paid-tier gating

- Entitlement is resolved per tenant through the `objects.realtime.entitlement` hook (4.4-10) — the same pattern core already uses for storage entitlement; the open-source core stays product-neutral.
- `objects.realtime_enabled` is flipped only through staff routes; flipping it **off** is honored by the pre-upgrade check for new sockets and by the membership-revocation path for live ones (plugin-side socket termination + core refuses subsequent flushes because `realtime_enabled` is false).

---

## 5. Phase F — Customer D1 Contract

### 5.1 What exists today

D1 does not exist in this repository (audit X1). A customer's own D1-backed Worker can **already** verify a Specy JWT with zero repo changes:

- fetch Supabase's cached JWKS endpoint (asymmetric signing keys — verified by `auth.getClaims()`-compatible validation on the Specy side);
- require `token_audiences` to contain `specy-customer-app` (contract from Chunk 1 hook v2; the standard `aud` stays `"authenticated"`);
- derive row scope from `sub`, `tenant_id`, `sub_tenant_id`, `tenant_roles` and apply them directly in D1 SQL — eliminating per-customer password storage, session tables, and key rotation.

### 5.2 Deliverables

12. **Contract documentation** (agent/microservice-facing): extend the unified authentication guide lineage (`specs/agents/oauth-unified-authentication.md`) with a D1-specific recipe — JWKS caching, `token_audiences` assertion, claim-to-query mapping, revocation semantics (tokens are short-lived; suspension is enforced by Specy on the control plane and reflected at next mint — D1 should treat the JWT as a lease, not a session). German dashboard text rules do not apply (this is developer documentation, not UI).
13. **D1 provisioning — decision D1:** recommendation **(a) customers self-provision D1**; Specy only guarantees the JWT contract. Option (b) — a new core-owned `d1_databases` intent kind (managed like `r2_buckets`) — is explicitly deferred until a managed-app product justifies it; do not build it speculatively.
14. **Optional customer-app example:** a minimal reference Worker (snippet-level, in the plugin repo or docs) showing JWKS verification + claim-scoped D1 queries; not committed to core.

### 5.3 Guarantees & non-guarantees

- **Guaranteed by Specy:** claim contract stability (P2), short-lived access tokens, suspension reflected in claims at next mint, PAT pinning (`pinned_tenant_id`/`pinned_sub_tenant_id`/`allowed_aud`) for machine callers.
- **Frontend consumption of published content:** deployed customer frontends consume the pages/objects/forms public APIs with **frontend publish tokens** (Chunk 1, Phase C item 9 — auto-generated, surface/resource-scoped, optional bearer gating, stored in the frontend's environment variables). These are read-only, never Supabase sessions, and independent of the end-user JWT contract below.
- **Not guaranteed:** cross-plane write coherence between customer D1 data and core `objects` — D1 rows are the customer's domain; `objects` is the Specy-side collaboration layer. Any sync is the customer's concern (outbound webhooks from core may assist later; out of scope here).

---

## 6. Phase G — Datastreams Connection Overview (frontend connections & health)

> Integrated from [`datastreams-connection-overview.md`](datastreams-connection-overview.md) (the detailed annex — grounding, connection model, full rationale). One implementation step of this chunk: it operationalizes the Chunk-1 publish-token rollout (Phase C item 9) and closes the undocumented objects-datastream consumption contract that §5.3 relies on.
>
> **Prerequisite:** Chunk 1 only. **Independent of Phases D/E/F** — it consumes only shipped substrate (`page_schemas`, `schema_frontend_targets`, publish tokens, `updated_since`, `object.updated` webhooks) and can start at any point in the chunk ordering.

### 6.1 Problem

The current Datastreams view (`src/pages/ObjectDatastreams.tsx`, `GET /api/objects/datastreams`) inventories object API streams only. The unit the customer actually cares about — **the connection between Specy and their deployed frontend** — is scattered across three dashboards (schema detail, Datastreams, Admin → API publish tokens), and none shows consolidated health: registration state, domain reachability, last revalidation delivery (today inline-only, not persisted), public-delivery liveness, publish-token state.

### 6.2 Connection model

One connection = a **registered page schema** (`page_schemas` with `registration_status = 'registered'`, keyed by `api_slug`, displaying the canonical `frontend_url`). A connection card aggregates:

```
Connection (registered page schema)
├── Identity: schema name, api_slug, frontend_url, registration_status
├── Targets: enabled schema_frontend_targets (kind, host_path, supports_preview)
├── Health:
│   ├── Domain probe: HTTP status + latency (existing GET /api/schemas/:slug/health logic)
│   ├── Last revalidation delivery per target (new persisted delivery log)
│   └── Public delivery liveness: probe GET /api/schemas/:api_slug/pages (anon, expect 200)
├── Content: published page count; pages flagged api_token_required
├── Datastreams: object streams the frontend consumes (existing inventory rows)
└── Publish tokens: tokens scoped to the connection's surfaces (expiry + revoked state,
    metadata only — never hashes)
```

Unregistered schemas are listed read-only as "unregistered" — configured, but not connections yet. Schemas sharing one origin are separate connections (they register separately with separate secrets); origin grouping is deferred.

### 6.3 Implementation items

15. **Connection aggregate route** — `GET /api/datastreams/connections` in a new `api/routes/datastreams.ts` (`requireAppRole('user')`, RLS-scoped user client, mirroring the existing datastreams route's tenant check): registered schemas + enabled targets of the active tenant, published/token-gated page counts, last revalidation delivery summary per target from the new delivery log (item 16), publish-token metadata linkage (`surfaces` ∩ connection surfaces, `resource_ids` scope incl. tenant-wide), and the object datastream rows (mapping moved from `api/routes/objects.ts`, which keeps an alias route during the transition window).
16. **Persist revalidation delivery outcomes** (migration `2026MMDD0001_schema_revalidation_deliveries.sql`): `public.schema_revalidation_deliveries` (`id`, `schema_id` FK, `target_key`, `path`, `event`, `page_slug`, `status`, `skipped_reason`, `latency_ms`, `created_at`), written by `triggerPageRevalidation()` after each attempt — one row per target result including skipped outcomes. Sanitization per `revalidationDiagnostics.ts` conventions; **no secrets in any column**. Retention: last ~200 rows per schema via delete-on-insert housekeeping (delivery *log*, not uptime history). Register in `MIGRATION_ORDER_CORE` (K6); RLS: tenant members read via schema join, service-role writes only.
17. **Probes stay on-demand** (no cron, no new entitlement): the dashboard invokes the existing per-connection domain health route and anon public-delivery probes in batches, without the CMS bearer — the same pattern as today's object-stream HEAD probes. The aggregate route only labels probe targets.
18. **Frontend rework** (`ObjectDatastreams.tsx`, German per K8): top section **"Verbindungen"** — one card per connection with registration/domain/revalidation/token badges, probe buttons ("Verbindung testen", "Öffentliche Lieferung testen"), link to the schema detail page. Existing object-stream cards move to a secondary **"Datastreams"** section, behavior unchanged. Route path `/objects/datastreams` stays (avoids a nav migration); a top-level `/datastreams` route is deferred until a second connection type exists.
19. **Contract documentation (closes the G-3 gap):** extend [`../agents/frontend-integration-manifest.md`](../agents/frontend-integration-manifest.md) with the Objects/Datastreams consumption contract — endpoints (`GET /api/objects/:idOrSlug`, share variants, `HEAD` probe), response shape, the three-mode auth ladder (open / session JWT / publish-token bearer), the `SPECY_API_TOKEN` env-var handoff, 401 handling for stale/rotated tokens, the CI-9 non-regression statement, and the freshness channels: `updated_since` polling, `object.updated` webhooks, and the consumer-side revalidation recipe for ISR-rendered telemetry. Complements Phase F item 12 (D1 JWT recipe) — that doc covers identity verification; this one covers content consumption.

### 6.4 Boundaries

- **No behavior change** to object datastream routes, access flags, or publish-token gating — aggregation + persistence only.
- **K7:** the connection route uses the user client (RLS) for all content counts and token metadata; no new admin-client exceptions.
- **EUPL:** core dashboard, no plugin interaction.
- **Revalidation anchoring rejected** (D10): datastreams are data, not routes — no target registry, no coupling into the page revalidation API.

---

## 7. Open Decisions

| # | Decision | Options | Recommendation |
|---|---|---|---|
| D1 | Customer D1 provisioning | (a) customers self-provision, Specy guarantees only the JWT contract; (b) new core-owned `d1_databases` intent kind | (a); defer (b) until a managed-app product exists |
| D3 | Invitations core vs plugin | (a) promote to `public.tenant_invitations`; (b) extend `pluradash.organization_invitations` | (a) — B2B2C identity is a core deliverable; PluraDash keeps the UI slot; port the audited lifecycle |
| D7 | DO hosting | (a) DO class in the core Worker (new generated export mechanism); (b) separate proprietary PluraDash realtime Worker | (b) — preserves EUPL separation, matches the connector-worker pattern, keeps core DO-free |
| D8 | DO→core write path | (a) core RPC + worker-secret route (recommended, §4.4); (b) plugin-owned mirror table | (a) — core must remain the single writer to `objects` |
| D9 | Realtime entitlement model | (a) plugin hook target (`objects.realtime.entitlement`) resolved per tenant; (b) hard `realtime_enabled` column only | (a) with (b) as the floor — hook enables paid-tier gating without hardcoding product logic into core |
| D10 | Datastream freshness anchoring | (a) anchor object data into the page revalidation API; (b) pull/event channels only | (b) — revalidation API is route-cached-HTML machinery bound to page-schema registration; objects are data, not routes. Freshness: `updated_since` polling + `object.updated` webhooks (+ DO realtime tier later, item 11) |
| D11 | Connection identity | (a) registered page schema per connection; (b) group by frontend origin | (a) — schemas register separately with separate secrets; origin grouping deferred as UI nicety |
| D12 | Health probing model | (a) cron/background probes; (b) on-demand, dashboard-initiated | (b) — same pattern as existing HEAD probes; only revalidation delivery outcomes are persisted server-side |
| D13 | Route/file layout | (a) new `api/routes/datastreams.ts` with transition alias; (b) extend `/api/objects/datastreams` in place | (a) — keeps the legacy route byte-identical during the window; UI path unchanged |
| D14 | Health scope | basic actionable only (registration, reachability, last delivery, token state, liveness) vs. uptime history/alerting | basic only — delivery log capped, no charts, no alerting |

## 8. Test & Quality Plan

- **Connection overview (Phase G):** delivery log — one row per target result incl. skipped reasons, failure paths (secret missing, not registered) also recorded, no secret material in any column, retention cap per schema; migration idempotency + `MIGRATION_ORDER_CORE` registration. Connection route — registered-only filtering, cross-tenant denial, publish-token linkage scoping (tenant-wide vs resource-scoped), object-stream inclusion parity. Legacy alias — `/api/objects/datastreams` byte-identical responses during the transition window (CI-9-style non-regression). Frontend — batched probes without bearer, connection card states (registered/unregistered/offline), German copy.
- **Invitations:** full lifecycle (invite → lookup → accept existing/new → expiry → duplicate-open-invitation constraint), e-mail-match enforcement, last-tenant-admin protection, headless accept contract tests.
- **Core RPC:** `upsert_object_from_do` monotonic-version guard, entitlement refusal when `realtime_enabled = false`, audit rows, no-op on stale flush.
- **Flush route:** worker-secret auth (401 without secret, wrong-plugin secret rejected), rate limiting, service-key usage confined to this route.
- **DO (plugin repo tests):** hibernation round-trip, attachment RBAC filtering, `seq` monotonicity, read-path-filtered broadcasts, in-band refresh before expiry, revocation terminates sockets.
- **Plugin boundary:** no core imports beyond permitted interop paths; `durable_objects` intents validate (only if D7(a) is ever chosen); new hook targets registered in `../agents/plugin-hooks.md` with wired dispatch points (no ⚠️ declared-but-unwired entries).
- **D1 contract doc:** verified against a reference worker snippet; `token_audiences` assertion mandatory.
- Run `npm run build` (prebuild runs `ensure-registry.mjs`) and the `tests` skill gates for core changes; plugin changes are tested and documented in the plugin repo. Ship records: core changes in `specs/changes/`, plugin changes in the plugin repo; promote the shipped contracts (invitations, realtime flush, hook targets, connection overview/delivery log) into `specs/auth/`, `specs/platform/`, `specs/agents/`.
