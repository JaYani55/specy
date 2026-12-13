# 2026-12-13 — Registration-Link Invitation Display (Inviter Headline, Workspace Badge)

Owner-reported display corrections on the public registration-link page (`/register/:token`),
following the organization-name ⇄ workspace-name sync
(`plugins/pluradash/specs/changes/2026-12-13-organization-name-workspace-sync.md`).

## Summary

Two corrections to the invitation presentation (owner decision, screenshot-confirmed):

1. **Headline shows the inviter, not the workspace.** The lookup route now resolves the
   link creator (`tenant_registration_links.created_by` → `user_profile.Username`) and
   returns it as `inviter_username`. The page headline renders
   `<inviter_username> invites you to join.` with a legacy fallback chain
   (`inviter_username` → `organization_name` → generic workspace wording).
2. **The workspace badge replaces the generic "Own area" label.** In per-registration
   mode the scope badge now shows the workspace/organization name
   (`organization_name` — correct since the plugin-side name sync); the fallback text
   "Eigener Bereich"/"Own area" only renders when the workspace name is unavailable.
   Fixed-mode links keep the "Fester Bereich"/"Fixed area" badge.

The completion text ("Du bist jetzt Mitglied von …") continues to use
`organization_name` — the workspace the invitee joined.

## Files Changed

- `api/routes/tenantRegistration.ts` — lookup select gains `created_by`; new inviter
  profile fetch; response gains `inviter_username` (public display data only — no
  e-mail, no platform roles).
- `src/services/tenantRegistrationService.ts` — `TenantRegistrationLookup.inviter_username`.
- `src/pages/RegisterLink.tsx` — headline fallback chain; per-registration badge shows
  the workspace name.
- `tests/tenantRolesRegistration.test.mjs` — two static contract tests (lookup exposes
  `inviter_username` + workspace badge; page renders inviter-first headline and no
  stale organization-only headline).

## Impact analysis

- **Database:** none (read-only addition of a `user_profile` lookup by user id via the
  admin client on the existing public-lookup exception path).
- **Runtime/API:** one extra bounded single-row query per lookup (rate-limited endpoint).
  The lookup payload gains one nullable string field; no existing field changed.
- **Plugins:** none — the PluraDash name sync
  (`plugins/pluradash/specs/changes/2026-12-13-organization-name-workspace-sync.md`)
  remains in place; it is what keeps `tenants.name` (= the badge content) aligned with
  the organization name. Its change record describes the sync as feeding the workspace
  identity, not the headline — this record supersedes the headline interpretation.

## Verification

- `node --test tests/tenantRolesRegistration.test.mjs` — 19/19 green.
- `npm test` / `npm run build` — green (see plugin record for the full gate list).
