# 2026-12-06 — Auth Hook v2 Precedence Hotfix (`202612060001`)

Follow-up to [`2026-11-28-rbac-rework.md`](2026-11-28-rbac-rework.md). Diagnosed
on the dev deployment via `npm run auth:check` (`scripts/auth-diagnostics.mjs`
debug twin).

## Summary

The hook v2 body shipped in `202612010002_custom_access_token_hook_v2.sql`
contained two statements of the form

```sql
event := jsonb_set(event, '{claims}', event -> 'claims' - 'sub_tenant_id', true);
```

In Postgres, binary `-` (addition/subtraction precedence level) binds **tighter**
than `->` ("any other operator" level), so the expression parses as
`event -> ('claims' - 'sub_tenant_id')` — where `'claims' - 'sub_tenant_id'` is
`unknown - unknown` and fails with `operator is not unique: unknown - unknown`.

Because the hook is availability-first (outer `EXCEPTION` returns the partially
built event), every affected mint degraded mid-body with a **partial claim set**:

- **Staff/root scope** (the strip branch): `user_roles`, `is_agent`,
  `token_audiences` and `tenant_id` were emitted, but the degradation hit before
  `tenant_roles` / `is_tenant_admin` — the exact token shape observed after
  login (`tenant_id` + object audiences present, membership fields absent).
- **Membership-less users** (the CI-6 branch): the legacy tenant-claim strip
  never ran, so a stale `tenant_id` survived — a CI-6 violation on top of the
  degradation.

The bug is static-analyzable but was not caught by the static contract tests —
the new guard test below closes that gap for the pattern.

## Files Added

- `migrations/202612060001_custom_access_token_hook_v2_hotfix.sql` —
  `CREATE OR REPLACE FUNCTION public.custom_access_token_hook` with the body of
  `202612010002` byte-identical except the two corrected statements
  (`(event -> 'claims') - 'sub_tenant_id'` and the parenthesized CI-6 strip);
  grants re-applied.
- `specs/changes/2026-12-06-auth-hook-precedence-hotfix.md` (this file)

## Files Changed

- `scripts/lib/migration-order.mjs` — hotfix registered after
  `202612010008_frontend_publish_tokens.sql` (needs `api_token_mint_intents`
  from `202612010003`), above the repair-RPC tail
- `tests/rbacRework.test.mjs` — new guard test: hotfix registered in the correct
  order window, corrected statements present, **no executable statement** in the
  hotfix retains the un-parenthesized `event -> 'claims' - …` pattern, and the
  emission contract (`tenant_roles`/`is_tenant_admin` always written alongside
  `tenant_id`) is asserted
- `scripts/auth-diagnostics.mjs` — the body-diff baseline (§1b) is no longer
  hardcoded to the legacy `Auth/Access_hook_plugin_claims.sql`; it now diffs
  against the **last hook-defining migration in `MIGRATION_ORDER_CORE`**
  (resolves to `202612060001_…_hotfix.sql`), so the check stays meaningful as
  the hook evolves instead of permanently reporting a false divergence. The
  version label (§1) additionally recognizes hook v2 via the
  `token_audiences` marker (first run after the hotfix confirmed
  `tenant_roles: []` / `is_tenant_admin: true` minted correctly; the remaining
  ✗ was this stale baseline, now fixed)

## Impact analysis

- **Database:** one new idempotent core migration (registered in
  `MIGRATION_ORDER_CORE`). `202612010002` stays untouched per K3 (shipped
  migrations are immutable); fresh installs apply the broken v2 body and the
  hotfix in sequence — identical end state to a patched single body.
- **Runtime:** after the hotfix, staff/root mints include `tenant_roles` (at
  minimum `[]`) and `is_tenant_admin` (at minimum `false`) alongside
  `tenant_id`; membership-less users get **all** tenant claims stripped (CI-6).
  Tokens minted before the hotfix remain partial — guards treat them via the
  documented legacy-claims tolerance until the cutoff.
- **API surface:** none (claim contract is unchanged; this restores the contract
  that `202612010002` already specified).
- **Operational:** after applying, re-run `npm run auth:check` — the debug twin
  must no longer report hook degradation, and a fresh login must carry
  `tenant_roles` / `is_tenant_admin`.
