# 2026-12-13 — Registration Forms & Customizable Confirmation Mails

Implementation of [`specs/plans/registration-forms-and-confirmation-mails.md`](../plans/registration-forms-and-confirmation-mails.md).

## Summary

Every tenant registration link now owns an **auto-generated forms entry**
(`type = 'registration'` — new form type). Organization admins edit it as a normal
form in the Form Editor; its fields define the data a registrant submits, and its
notification settings drive the mails sent on acceptance:

- **Locked system blocks** (`registration_email` / `registration_username` /
  `registration_password`) — always present, mandatory, immutable (locked in the
  Form Schema Builder, DB-enforced by `guard_registration_form_schema_trigger`).
  The password value is never persisted (K32).
- **Custom fields**: any non-poll block type incl. file upload; collected on the
  public registration page via the shared field renderer, uploaded through the new
  token-authorized registration upload route.
- **Answers**: one `forms_answers` row per acceptance (`submitted_via = 'registration'`),
  validated with the shared forms validator **before** any state change; required
  custom fields enforced uniformly (personas 1/2 + S2S); the idempotent already-member
  path records no answers.
- **Confirmation mail** (`registration_form_confirmation`): rendered from the form's
  `form_notification_settings` (`confirmation_message_html` / `confirmation_subject` /
  sender override) via the existing `NotificationMessageEditor` modal + template-token
  pipeline. New tokens `$username`, `$email`, `$login_url`; default = welcome mail
  with workspace name + login link. Best-effort.
- **Admin notification**: reuses the standard form notification pipeline
  (`notify_owner`/`notify_staff`, off by default per owner decision) with `$submissions`.
- **Lifecycle (owner decisions)**: revoke **archives** the form (standard); `?purge=true`
  hard-deletes link + form (answers/mail jobs cascade) with a server-enforced
  **double opt-in** — `confirm=<form name>` must be typed. The PluraDash
  organization panel deep-links to the Form Editor ("Formular anpassen") and prompts
  for the typed name on purge.
- Persona 1 (already signed in) also fills custom fields and receives the confirmation
  mail (owner decision). Platform `/register` unchanged (own hardcoded mail, CI-28).

## Files Added

- `migrations/202612130001_registration_forms.sql` — `form_type` value
  `registration`; `tenant_registration_links.registration_form_id` (+FK, index);
  schema-guard trigger + helper; `forms_answers_submitted_via_check` widened to
  `'registration'`.
- `src/components/forms/FormFieldsRenderer.tsx` — shared public field renderer
  (extracted byte-identical from `FormSharePage.tsx`, incl. the image field).
- `tests/registrationForms.test.mjs` — 10 contract tests.

## Files Changed

- `scripts/lib/migration-order.mjs` — migration registered above the repair-RPC tail.
- `api/routes/forms.ts` — `system` flag preserved by `normalizeSchema`; `FormRow.type`
  and `submittedVia` unions widened; upload machinery takes
  `mode: 'share' | 'api' | 'registration'` (`requires_auth` gate skipped in
  registration mode — the registration token is the authority); exports
  (`normalizeSchema`, `validateAnswers`, `buildTemplateTokens`,
  `enqueueFormAnswerNotifications`, `resolveFormDisplayName`, `handleFormUploadRequest`,
  types); new registration block: `sanitizeRegistrationFieldsForPublic`,
  `buildRegistrationConfirmationContent`, `enqueueRegistrationFormMails` (confirmation
  job `registration_form_confirmation` + standard notification reuse).
- `api/routes/tenantRegistration.ts` — link creation auto-creates the form (admin
  client, documented K7-style exception: the creator may manage a workspace their
  active-tenant pointer is not on) and rolls it back if the link insert fails; lookup
  returns `registration_fields` (display-safe) ; public upload route
  `POST /api/tenant-registration/upload`; acceptance validates answers per branch
  (after the idempotent short-circuit), persists them before the membership insert and
  enqueues the mails; delete route: revoke archives the form, purge requires the typed
  form name; list route embeds `registration_form_name` for the panel.
- `src/utils/formFieldPresets.ts` — `FormBuilderMode` gains `'registration'`.
- `src/types/forms.ts`, `src/services/formService.ts` — type widenings +
  `FormFieldDefinition.system`.
- `src/utils/formNotificationTemplates.ts` — registration default templates/subject +
  `REGISTRATION_TOKENS`.
- `src/components/forms/NotificationMessageEditor.tsx` — `additionalTokens` prop
  (merged into the token dropdowns).
- `src/components/forms/FormSchemaBuilder.tsx` — locked read-only rendering for system
  blocks in registration mode.
- `src/pages/FormEditor.tsx` — type switch read-only for registration forms; share/API
  settings block hidden; registration editor defaults + additional tokens.
- `src/pages/Forms.tsx` — "Registrierung" type badge.
- `src/pages/FormSharePage.tsx` — refactored to use `FormFieldsRenderer`
  (behavior-identical).
- `src/pages/RegisterLink.tsx` — custom fields (persona 1 + 2), required checks, file
  uploads, answers in the accept payloads.
- `src/services/tenantRegistrationService.ts` — `registration_fields` type,
  `answers` parameter, `uploadRegistrationFile`.
- `specs/features/forms.md` — new §Registration Forms.

## Plugin (separate repo records)

- `plugins/pluradash`: `RegistrationLinksCard` — "Formular & Bestätigungsmail anpassen"
  deep link (`/forms/:id`) and the typed-name purge prompt; `tenantOnboardingService`
  types + `deleteRegistrationLink(id, confirmName)`. Change record:
  `plugins/pluradash/specs/changes/2026-12-13-registration-form-editor-link.md`.

## Impact analysis

- **Database**: one additive idempotent migration. Behavior changes: registration
  forms are schema-guarded; answers gain a new channel value. Existing links/forms
  byte-identical (CI-27).
- **Runtime**: acceptance performs two extra bounded reads (form + settings) and
  one insert per acceptance; mails are queued via the existing pipeline and invoked
  for immediate delivery like all form mails.
- **API surface**: new public `POST /api/tenant-registration/upload`; lookup/accept
  payloads extended (`registration_fields`, `answers`); link create/list/delete
  responses extended. No existing contract changed.
- **Security**: password never persisted; public lookup exposes a sanitized field
  subset only; upload authorization = registration token; public delivery of
  registration forms impossible (`share_enabled`/`api_enabled` off + guarded in the
  editor).

## Follow-up fix (same day): system-block locks in the editor

The owner could delete the mandatory system blocks in the Form Schema Builder (saving
errored out on the DB guard, but deletion itself was possible). Root cause: the
client-side schema round-trip dropped the `system` flag — `parseFieldEntry` (load)
and `formFieldsToSchema` (save) in `src/utils/forms.ts` rebuild field objects
explicitly and never carried the property, so the builder never saw `field.system`.
Fixes:

- `parseFieldEntry` / `formFieldsToSchema` preserve `system` (flag survives parse ⇄
  serialize, so edits no longer strip it from the stored schema).
- `src/utils/formFieldPresets.ts` exports `REGISTRATION_SYSTEM_FIELD_NAMES` (mirroring
  the DB guard) + `isLockedRegistrationField()` — the builder locks the system blocks
  **by reserved name**, even for rows whose flag was already stripped by earlier edits.
- New tests: lock-by-name/flag semantics, parse ⇄ serialize flag round-trip.

## Gates

- `node --test tests/registrationForms.test.mjs` — 10/10 green.
- `npm test` — green (745 tests incl. the new file).
- `npm run typecheck` / `typecheck:api` — clean for all touched core files
  (pre-existing plugin-workspace errors unchanged).
- `npm run build` — green.
- Pending (deploy time, as with Chunks 1.5/1.6): live-DB migration verification,
  end-to-end smoke (create link → open → fill custom fields incl. file upload →
  accept → mails in the queue → editor customization → second registration uses it).
