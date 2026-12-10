# Entry Access Grants (Atomic Per-Entry Access Control)

> **Status:** Shipped (dev) — Chunk 1.5 Phase D, implemented 2026-12-08.
> Migrations `202612080003`–`202612080006`. Plan: [`../plans/tenant-roles-and-self-service-registration.md`](../plans/tenant-roles-and-self-service-registration.md) §5.
> Change records: [`../changes/2026-12-08-entry-access-grants-objects-slice.md`](../changes/2026-12-08-entry-access-grants-objects-slice.md) · [`../changes/2026-12-08-entry-access-grants-rls-products-slice.md`](../changes/2026-12-08-entry-access-grants-rls-products-slice.md)
> **Related:** [`rbac-two-tier-tenancy.md`](rbac-two-tier-tenancy.md) · [`multi-tenancy.md`](../platform/multi-tenancy.md)

## Model

A grant is a single row in `public.entry_access_grants`:

```
(entry_type, entry key) × grantee × permission
```

| Component | Values | Notes |
|---|---|---|
| `entry_type` | `object`, `page`, `form`, `page_schema`, `llm_spec`, `product`, `event` | extensible, check-constrained |
| Entry key | `entry_id uuid` (all types except product) / `entry_external_id bigint` (product — serial-keyed `mentorbooking_products`) | validated per type by trigger; `tenant_id` denormalized from the entry, trigger-kept |
| `grantee_kind` | `tenant` / `tenant_role` / `user` / `sub_tenant` | exactly the matching grantee column must be set (shape check) |
| `permission` | `read` / `write` | `write` implies `read`; `manage` is never grantable (own-tenant-only check) — ownership stays with the owning tenant; grants are leashes, not transfers |

Key properties:

- **Additive (K15):** grants only *extend* reach within the tenant boundary or to explicitly granted tenants — never to anonymous unless the entry is already public. Evaluation everywhere: `existing model OR has_entry_grant(...)`.
- **Cross-tenant reach is grant-scoped:** a grant to tenant B lets B's principals touch exactly that one entry — no memberships, no workspace-switcher entries, hard tenancy untouched (CI-13).
- **Liveness in-helper:** `revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())` is enforced inside the access helpers — revocation/expiry cut access instantaneously, zero cron.
- **Field-level projection is opt-in (D19):** an `object_policy_id` binding on the grant projects responses through that policy's `read_paths`/`write_paths`. The binding is trigger-verified against the **owning** tenant's policies (role names collide across tenants — never resolved by name). An unbound grant receives full data.
- **No silent dead grants:** `tenant_role` grantees must reference an existing `tenant_role_definitions` row at write time; deleting a role in use is refused by the roles API.
- **System-projected objects (CI-18):** manual grant edits on `source_product_id` rows are refused; the projection pipeline owns their grants (copy-on-sync from the product, stale rows replaced on every product/grant change).

## Helpers

| Helper | Purpose |
|---|---|
| `has_entry_grant(p_entry_type text, p_entry_id uuid, p_permission text)` | the single predicate all uuid-keyed enforcement points add as an OR arm; reads caller identity from JWT claims |
| `has_product_grant(p_product_id integer, p_permission text)` | same semantics for product grants |
| `my_entry_grant_policy(p_entry_type, p_entry_id)` / `my_product_grant_policy(p_product_id)` | bound field-projection policy of the caller's best live grant; **null when any matching grant is unbound** (most permissive wins) |
| `project_object_data_by_policy(p_data, p_policy_id)` | intersect data with a bound policy's `read_paths` |
| `sync_object_grants_from_product(p_product_id)` | projection copy-on-sync (service-role only) |

## Enforcement points

| Entity | Enforcement |
|---|---|
| `objects` | **RPC-level only (CI-17)** — `get_object` / `list_objects_for_caller` (read grants, published-only, projection via bound policy) and `patch_object` (write grants). Direct table `SELECT` stays staff-tier so `read_paths` projection can never be bypassed via raw PostgREST reads. |
| `pages` / `page_schemas` | RLS `OR has_entry_grant(...)` on select + update arms (published/anon rules untouched) |
| `forms` | RLS select + update arms; `forms_answers` gains a **read** arm only — submission endpoints are never grant-gated (**CI-15**) |
| `llm_specs` | RLS arms on **tenant-owned** specs only; global/system specs stay outside the grant system (**CI-7**) |
| `products` / `events` | RLS read arms on the aggregate tables; projected `objects` inherit product grants via the projection pipeline |

## API + Dashboard

- `GET/POST /api/entries/:entryType/:entryId/grants`, `DELETE /api/entry-grants/:id` (soft revoke), `GET /api/entries/:entryType/:entryId/grant-targets` — owning-tenant admin via RLS; product grants address the serial product id.
- Objects-first dashboard: "Zugriff" grants panel in the Object editor (`EntryGrantsPanel`).

## Invariants

CI-13 (no implicit memberships) · CI-14 (additive-only, byte-identical with zero grants) · CI-15 (submissions ungated) · CI-16 (bootstrap unchanged) · CI-17 (objects RPC-level only) · CI-18 (projection-owned grants on projected rows).
