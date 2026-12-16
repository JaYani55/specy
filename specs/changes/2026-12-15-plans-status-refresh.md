# 2026-12-15 — Plans Status Refresh (docs-only audit)

## Summary

Audited the four "partially implemented" plan documents in `specs/plans/` against the
actual codebase and change records, and corrected their stale status lines plus the
`specs/plans/README.md` index rows. No code, migration, or API changes.

Findings applied:

- **`n8n-nodes-specy-connector-plan.md`** — status was still "scaffold created
  (2026-11-25)", but the connector shipped in full as `v0.2.0` on 2026-11-27
  (change record `2026-11-27-n8n-nodes-specy-full-connector.md`; agent contract
  `../agents/n8n-integration.md`). Core adjustments §7 items 1–2 (pagination,
  `updated_since`) are implemented in `api/routes/objects.ts`; the `specyTrigger`
  node shipped with v0.2.0. Remaining §7 open items: `?include=data`,
  `status`/`object_type` list filters.
- **`Event-Integration.md` / `OBJECTS-PRODUCTS-INTEGRATION.md`** — status said
  migration `202610040006_product_event_dynamic_data_contract.sql` "remains to be
  rolled out". The migration file exists and is registered in
  `scripts/lib/migration-order.mjs` (with `202610040007` and follow-ups
  `202610050001–004` building on it, each with its own change record). Status
  narrowed to: code implemented; only live-DB deployment confirmation via
  `public.deployment_state` / `npm run state:recheck` outstanding.
- **`PRODUCT-INTEGRATION.md`** — "partially implemented" confirmed, but the
  2026-10-02 audit was stale: the focused event-catalogue slice, the full agentic
  product lifecycle incl. `specy_products_reassign_schema` (2026-10-26) and
  per-entry access grants on products (2026-12-08) have shipped since. Genuinely
  still open: independent staff/freelancer/guest identities, customer CRM, typed
  invoice handoff, durable outbox/invalidation, legacy-product conversion/backfill
  (confirmed out of scope in `../features/service-products.md`).

## Files Added

- `specs/changes/2026-12-15-plans-status-refresh.md` — this record.

## Files Changed

- `specs/plans/n8n-nodes-specy-connector-plan.md` — status header updated to implemented (v0.2.0, 2026-11-27) with remaining §7 items.
- `specs/plans/Event-Integration.md` — status line updated (code implemented; live-DB confirmation outstanding).
- `specs/plans/OBJECTS-PRODUCTS-INTEGRATION.md` — status line updated (same narrowing).
- `specs/plans/PRODUCT-INTEGRATION.md` — status line refreshed (new audit date 2026-12-15; shipped-vs-open scope split).
- `specs/plans/README.md` — index rows for the four plans updated to match.

## Impact analysis

### Database

None — documentation only.

### Runtime

None — documentation only.

### API surface

None — documentation only.
