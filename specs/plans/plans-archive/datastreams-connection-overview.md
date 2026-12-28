# Datastreams Rework — Frontend Connection Overview with Health Data

> **Status:** Integrated — implemented as **Phase G** of [`pluradash-durable-objects-d1-b2b2c-integration.md`](pluradash-durable-objects-d1-b2b2c-integration.md) (Chunk 2); this document is the detailed annex (grounding, connection model, full rationale). The authoritative item list lives in the chunk-2 plan §6.
> **Date:** 2026-12-08
> **Builds on:** [`rbac-rework.md`](rbac-rework.md) (publish tokens, `api_token_required`) · [`pluradash-durable-objects-d1-b2b2c-integration.md`](pluradash-durable-objects-d1-b2b2c-integration.md) §5.3 (frontend consumption contract, not yet documented — see gap G-3)
> **Related:** [`../features/service-products.md`](../features/service-products.md) §"Object Datastreams dashboard" · [`../agents/frontend-integration-manifest.md`](../agents/frontend-integration-manifest.md) · `../changes/2026-10-04-object-datastream-status-dashboard.md`

**Scope:** rework the existing **Objects → Datastreams** dashboard from an *object-API-stream inventory* into a **Specy ↔ frontend connection overview**: one entry per deployed frontend connection with basic health data, plus the existing object datastream inventory as a secondary section.

**Explicitly out of scope:** anchoring object data into the page revalidation API (rejected — see §2 D1); the realtime/WSS telemetry tier (companion plan); automatic cron-based probing (probes stay on-demand, dashboard-initiated).

---

## 1. Problem Statement

The Datastreams view (`src/pages/ObjectDatastreams.tsx`, `GET /api/objects/datastreams`) today answers only: *"which objects are exposed as API streams, and is the public endpoint alive?"* It does not represent the actual unit the customer cares about — **the connection between Specy and their deployed frontend**. A frontend connection consists of several parts that are currently scattered across three different dashboards (schema detail page, Datastreams, Admin → API publish tokens) and none of which show consolidated health:

| Connection part | Today's home | Health data available |
|---|---|---|
| Registration + canonical URL | `PagesSchemaDetail.tsx` | `registration_status`, `frontend_url` |
| Domain reachability | `GET /api/schemas/:slug/health` (schema-scoped) | HTTP status + latency, on-demand only |
| Route targets | `schema_frontend_targets` | enabled/disabled, host_path |
| ISR revalidation delivery | nowhere persisted | inline `PageRevalidationOutcome` only — logged via `revalidationDiagnostics` into the log buffer, **no queryable history** |
| Published pages delivery | schema detail | collection/detail endpoint, anon-reachable |
| Object datastreams feeding the frontend | Datastreams page | HEAD probe, gate flags |
| Publish tokens | Admin → API | active/expired/revoked, surfaces/scope — **no linkage view** to the connection they serve |

Result: the operator must visit three pages and mentally join them to answer *"is my frontend connection healthy?"*

## 2. Decisions

| # | Decision | Resolution |
|---|---|---|
| D1 | Anchoring datastreams into the page revalidation API | **Rejected.** The revalidation endpoint is route-cached-HTML machinery bound to page-schema registration (secret, `schema_frontend_targets`, path/slug semantics); objects are data, not routes, and have no target registry. Freshness for object consumers flows through delta polling (`GET /api/objects?updated_since=`), outbound webhooks (`object.updated`), and later the realtime tier — documented contract is gap G-3. |
| D2 | Connection identity | A connection = a **registered page schema** (`page_schemas` row with `registration_status = 'registered'`), keyed by its `api_slug`, displaying the canonical `frontend_url`. Schemas sharing one origin are shown as separate connections (they register separately with separate secrets); grouping by origin is a UI nicety deferred. Unregistered schemas are listed read-only with an "unregistered" state — they are configured but not connections yet. |
| D3 | Health probing model | **On-demand, dashboard-initiated** (same pattern as today's HEAD probes — no cron, no new entitlement). Each card exposes explicit probe actions; results are ephemeral client state. Persisted *delivery outcomes* (revalidation) are the only server-side history (§4). |
| D4 | Route/file layout | New `api/routes/datastreams.ts` housing the connection aggregate; the object-stream inventory moves there and `/api/objects/datastreams` keeps working during a transition window (alias). UI keeps the `/objects/datastreams` route path with the page renamed ("Datastreams") and a "Connections" section added — avoids a nav/link migration in this slice. |
| D5 | Scope of "health" | Basic, actionable health only: registration state, domain reachability (status + latency), last revalidation delivery per target, publish-token state, public-delivery liveness. No uptime history, no charts, no alerting. |

## 3. Connection Model

One connection card aggregates:

```
Connection (registered page schema)
├── Identity: schema name, api_slug, frontend_url, registration_status
├── Targets: enabled schema_frontend_targets (kind, host_path, supports_preview)
├── Health:
│   ├── Domain probe: HTTP status + latency (reuse /health route logic server-side,
│   │   or direct fetch from the dashboard — see §4 item 1)
│   ├── Last revalidation delivery per target (from the new delivery log, §4 item 2)
│   └── Public delivery liveness: probe GET /api/schemas/:api_slug/pages (anon, expect 200)
├── Content: published page count; pages flagged api_token_required
├── Datastreams: object streams the frontend consumes (existing inventory rows,
│   filtered where sensible by tenant; publish-token flag surfaced)
└── Publish tokens: tokens scoped to this connection's surfaces (pages/objects/forms),
    with expiry + revoked state — surfaces the Admin→API linkage inline
```

## 4. Implementation Plan

### Phase 1 — Backend

1. **Connection aggregate route** — `GET /api/datastreams/connections` in `api/routes/datastreams.ts` (`requireAppRole('user')`, RLS-scoped via user client, mirroring the existing datastreams route's tenant check):
   - registered schemas for the active tenant: `page_schemas` (name, `api_slug`, `frontend_url`, `registration_status`, `revalidation_endpoint`) + enabled `schema_frontend_targets`;
   - per-connection: published page count (RLS-visible), `api_token_required` page count;
   - last revalidation delivery summary per target from the new delivery log (item 2): status, timestamp, target path;
   - publish-token linkage: `frontend_publish_tokens` metadata rows whose `surfaces` ∩ connection surfaces and whose `resource_ids` scope includes the schema (or are tenant-wide) — metadata only, never hashes;
   - object datastream rows: reuse the existing inventory mapping (moved from `api/routes/objects.ts`, which keeps an alias route during transition).
2. **Persist revalidation delivery outcomes** (migration `2026MMDD0001_schema_revalidation_deliveries.sql`):
   - `public.schema_revalidation_deliveries` (`id`, `schema_id` FK, `target_key`, `path`, `event`, `page_slug`, `status int`, `skipped_reason text null`, `latency_ms`, `created_at`); index `(schema_id, created_at desc)`.
   - Written by `triggerPageRevalidation()` (`api/lib/schemaRevalidation.ts`) after each attempt — one row per target result, including skipped outcomes (`skipped_reason`). Sanitization per `revalidationDiagnostics.ts` conventions; no secrets in any column.
   - **Retention:** keep the last N (e.g. 200) rows per schema via delete-on-insert housekeeping in the same write (no cron). This is a delivery *log*, not uptime history (D5).
   - Register in `MIGRATION_ORDER_CORE` (K6); RLS: tenant members read via schema join, service-role writes only.
3. **Domain probe stays client-side** (D3): the dashboard calls the existing `GET /api/schemas/:slug/health` per connection (already tenant-safe, server-side fetch with latency measurement). No new probe endpoint; the connection route only *labels* the probe targets.
4. **K8:** all new UI text German; no meta/technical documentation in the UI.

### Phase 2 — Frontend

5. **Rework `ObjectDatastreams.tsx`:**
   - Top section **"Verbindungen"**: one card per connection — badges for registration status, domain probe result (green/red/never-probed + latency), last revalidation delivery per target (success/fail/skipped + age), publish-token state (active/expired/revoked count), published-page count; probe buttons ("Verbindung testen", "Öffentliche Lieferung testen"); link to the schema detail page.
   - Existing object-stream cards move to a secondary **"Datastreams"** section, behavior unchanged (HEAD probes, access dialog).
   - Loading/probing pattern stays: batched probes, no CMS bearer on public probes, unexpected 404 flagged (existing `probeIsUnexpected` logic).
6. **No nav restructuring in this slice** (D4): `/objects/datastreams` stays; page title/text updated to reflect connections. A dedicated `/datastreams` top-level route is deferred until a second connection type exists.

### Phase 3 — Contract documentation (closes G-3 from the companion plan)

7. Extend [`../agents/frontend-integration-manifest.md`](../agents/frontend-integration-manifest.md) with the Objects/Datastreams consumption contract: endpoints (`GET /api/objects/:idOrSlug`, share variants, `HEAD` probe), response shape, the three-mode auth ladder (open / session JWT / publish-token bearer), the `SPECY_API_TOKEN` env-var handoff, 401 handling for stale/rotated tokens, and the CI-9 non-regression statement. Record the freshness channels (D1): `updated_since` polling, `object.updated` webhooks, consumer-side revalidation recipe.
8. Change record in `specs/changes/` on implementation; this plan document moves to its topical folder per knowledge-base convention once shipped.

## 5. Compatibility & Boundaries

- **No behavior change** to object datastream routes, access flags, or publish-token gating — this is an aggregation + persistence view.
- **K7:** the connection route uses the user client (RLS) for all content counts; publish-token metadata via the same RLS path. No new admin-client exceptions.
- **EUPL:** no plugin interaction; the dashboard is core.
- The delivery log never contains secrets (sanitization preserved) and is tenant-member-readable only.

## 6. Test & Quality Plan

- **Migration:** idempotency, `MIGRATION_ORDER_CORE` registration (`tests/coreMigrations.test.mjs`), retention housekeeping (row count cap per schema).
- **Delivery log:** `triggerPageRevalidation` writes one row per target result incl. skipped reasons; no secret material in any column (assert against `revalidationDiagnostics` patterns); failure paths (secret missing, not registered) also recorded.
- **Connection route:** registered-only filtering, cross-tenant denial, publish-token linkage scoping (tenant-wide vs resource-scoped), object-stream inclusion parity with the legacy alias route.
- **Legacy alias:** `/api/objects/datastreams` byte-identical responses during the transition window (CI-9-style non-regression).
- **Frontend:** probes batched without bearer (existing test coverage extended); connection card states (registered/unregistered/offline); German copy.
- Run `npm run build` (prebuild runs `ensure-registry.mjs`) and the `tests` skill gates before handoff.
