# 2026-12-14 — Platform Registration Confirmation Mail: Super-Admin Customization

Owner-decision follow-up to the research on `2026-12-13-registration-forms-and-confirmation-mails.md`
(CI-28 carve-out). The plan invariant CI-28 ("Platform `/register` and its hardcoded
confirmation mail unchanged") is **superseded by owner decision**: the platform
sign-up confirmation mail is now customizable, wired into the **super-admin panel
under user management** (Verwaltung → Konten → Registrierung card) — deliberately
not into tenant-admin organization settings and not into the forms system
(platform registration has no form).

## Summary

`POST /api/auth/register` queues the confirmation mail (`registration_confirmation`)
via the managed mail queue (`send_email` edge function) — GoTrue's built-in auth
mail stays unused (see the SMTP caveat in `specs/auth/self-service-registration.md`).
Until now its subject/body were hardcoded German strings in the route handler.
Now:

- **Storage**: `system_config` keys `core.registration.confirmation_subject` /
  `core.registration.confirmation_message_html` (empty = built-in default).
  `RegistrationConfigValues` (api/lib/registration.ts) carries both fields;
  `getRegistrationConfig` / `upsertRegistrationConfig` read/write them.
- **Rendering**: new pure helper `renderPlatformRegistrationConfirmationMail`
  (api/lib/registration.ts) reuses the shared forms template pipeline
  (`api/lib/formMessageTemplate`): token spans in the HTML body, `$token`
  notation in the subject, unknown tokens → `-`, subject capped at 500 chars.
  Tokens: `$confirmation_url`, `$username`, `$email`. Unset fields fall back to
  the byte-stable built-in default (`buildDefaultPlatformRegistrationMailContent`
  — the previously hardcoded wording, now exported and tested).
- **API surface**: `GET /api/config/registration` returns
  `confirmationSubject` / `confirmationMessageHtml`; `PUT` accepts both —
  `null` resets a field to the default, an absent field keeps the stored value
  (same semantics for all fields: partial updates fall back to the stored value).
  Still super-admin gated (`requireAppRole(c, 'super-admin')`).
- **Drive-by fix**: `upsertRegistrationConfig` previously reset `originOverride`
  to `''` when the field was absent from the PUT body — while `enabled` /
  `requireEmailConfirmation` fell back to the stored value. Since the SPA sends
  partial payloads (e.g. only `{ enabled }` when toggling the switch), toggling
  the registration switch silently wiped a configured origin override. All fields
  now fall back to the stored value.
- **UI** (VerwaltungAccounts.tsx, "Registrierung" card, super-admin only): a
  *Bestätigungsmail* row (status text custom-vs-default, *Zurücksetzen*,
  *Anpassen*) opening the shared `NotificationMessageEditor` with the platform
  default template/tokens. Dashboard text stays German, no technical/meta copy.

## Files Added

- `src/utils/registrationMailTemplates.ts` — editor default template + tokens
  (`$confirmation_url` / `$username` / `$email`) for the platform registration
  mail (distinct from the registration-FORM welcome mail in
  `formNotificationTemplates.ts`).

## Files Changed

- `api/lib/registration.ts` — `RegistrationConfigValues` + normalization gain the
  two mail fields; new default-content builder + token renderer (reuses
  `formMessageTemplate`, imported with explicit `.ts` for test importability).
- `api/lib/systemConfig.ts` — registration config read/write extended; partial-
  update fallback for all fields (originOverride wipe fix).
- `api/routes/config.ts` — `GET/PUT /registration` round-trip the fields
  (`null` = reset).
- `api/routes/auth.ts` — hardcoded mail replaced by the renderer; payload fields
  unchanged (`registration_confirmation_url` preserved).
- `src/services/registrationService.ts` — `RegistrationAdminConfig` + fetch/update
  mapping (`string | null`, null = default).
- `src/pages/VerwaltungAccounts.tsx` — *Bestätigungsmail* row + editor modal in
  the registration card.
- `tests/registration.test.mjs` — new mail-renderer describe block (default
  wording, token rendering, HTML escaping, per-field fallback, config
  normalization, static route contracts); existing config-shape assertion updated.
- `specs/auth/self-service-registration.md` — step 6 + admin settings updated.

## Impact analysis

- **Database**: none — `system_config.value` is `text`; the two keys are runtime
  rows written by the existing upsert path (no migration).
- **Runtime**: the register handler reuses the already-fetched registration
  config (two additional `system_config` reads in the same `Promise.all`); the
  mail queue/pipeline is untouched.
- **API surface**: `GET/PUT /api/config/registration` extended (additive; PUT
  fields optional, absent = keep). No existing contract changed. Behavior fix:
  partial PUTs no longer reset `originOverride`.

## Gates

- `node --test tests/registration.test.mjs` — 28/28 green.
- `npm test`, `npm run typecheck`, `npm run build` — see handoff report.
- Pending: browser smoke (super-admin → Konten → Registrierung → Anpassen →
  save → register an account with confirmation required → custom mail arrives;
  Zurücksetzen → default mail).
