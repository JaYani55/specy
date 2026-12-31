# Registration acceptance idempotency and scope-switch repair

## Summary

Repaired the existing-member registration acceptance path used by Field Notes. The idempotency queries selected a nonexistent `tenant_users.id` column, ignored the resulting PostgREST errors, and fell through to a duplicate membership insert. The accept query also omitted `member_level` and `registration_form_id`.

The route now uses real membership columns, complete link metadata, and explicit lookup error handling. An exhausted invitation no longer blocks an existing member's idempotent scope confirmation; revoked/expired links and all new acceptances remain blocked.

## Files Added

- `specs/changes/2026-12-31-registration-acceptance-idempotency.md`

## Files Changed

- `api/routes/tenantRegistration.ts`
- `tests/subTenancySso.test.mjs`

## Database impact

No migration. The fix uses the existing `tenant_users(tenant_id, user_id, sub_tenant_id, tenant_roles, status)` shape and existing consumption RPC.

## Runtime and API impact

- Existing members can confirm their current scope idempotently, including after the invitation's final use is consumed.
- New account creation still requires an active invitation and atomic consumption.
- Revoked and expired invitations remain closed.
- Lookup failures return an explicit server error instead of being mistaken for “no membership.”
- No public DTO shape changed.

## Verification

- Focused sub-tenancy contract tests: **20/20 passed**, including a regression guard against selecting `tenant_users.id` and against ignored lookup errors.
- Live development accounts A and B successfully completed invitation acceptance, OAuth consent/callback, and the existing-member scope switch, including the case where the second account consumed the final use.
- Full community acceptance passed for comments, distinct map profiles and owner-delete isolation, event registration/idempotency/cancellation, refresh, replay rejection, and logout. Disposable rows and invitations were cleaned before the manual handoff.
