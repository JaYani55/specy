# Registration Forms & Customizable Confirmation Mails

> **Status:** Plan (draft, not implemented)
> **Date:** 2026-12-13
> **Position:** builds on Chunk 1.5 (tenant registration links, `2026-12-08-tenant-roles-and-registration-links.md`) and Chunk 1.6 (sub-workspace lifecycle). Uses the forms subsystem as-is (`specs/features/forms.md`).
> **Related:** [`../features/forms.md`](../features/forms.md) · [`../auth/self-service-registration.md`](../auth/self-service-registration.md) · [`../auth/entry-access-grants.md`](../auth/entry-access-grants.md)

---

## 1. Requirements (owner brief, 2026-12-13)

1. Organization admins can **customize the confirmation e-mail** sent to people who
   register through a registration link — using the **existing forms message-editing
   modal with the block/token system** (`NotificationMessageEditor`, Tiptap + template
   tokens) exactly as already implemented for form notification/confirmation mails.
2. Organization admins can add **custom fields to registration links**. Implementation
   vehicle: **one auto-generated forms entry per generated registration link**, a **new
   form type `registration`**, editable as a normal forms entry in the Form Editor.
3. The **system fields (e-mail, username, password) are always present, mandatory and
   unchangeable**; admins customize only additional fields, which are **saved under the
   form** (standard form schema).
4. Submitted custom fields are persisted and reviewable; the admin notification for new
   registrations reuses the existing notification pipeline (answer table via tokens).

## 2. Current-State Baseline (verified)

- **Registration links** (`tenant_registration_links`, `202612080002`): label, mode
  (fixed / per-registration), `tenant_roles`, `max_registrations`, `expires_at`,
  `token_raw` (D30), audit trail. Acceptance (`api/routes/tenantRegistration.ts`):
  persona 1 (bearer, idempotent), persona 2 (new pre-confirmed account, `email_confirm:
  true` — **no mail is sent today**), S2S (D20, PAT-minted session). Custom fields do
  not exist.
- **Platform self-service registration** (`POST /api/auth/register`, `/register`): sends
  a hardcoded `registration_confirmation` mail (subject + HTML/text inline in the route)
  with the GoTrue signup action link. **Out of scope** — stays unchanged (no form behind it).
- **Forms message editing** (`specs/features/forms.md` §Custom Message Templates):
  `form_notification_settings` per form (`notification_message_html`,
  `confirmation_message_html`, `notification_subject`, `confirmation_subject`,
  `custom_from_name`, `notify_owner`, `notify_staff`, `send_confirmation_to_submitter`);
  `NotificationMessageEditor` modal (Tiptap, token chips, subject input,
  Standard-wiederherstellen); server rendering `api/lib/formMessageTemplate.ts`
  (allowlist sanitizer, token replacement, plain-text fallback); mail queue
  `mail_delivery_jobs` with event types `form_answer_notification` /
  `form_answer_confirmation`.
- **Forms model**: `public.forms` (`type` = enum `form_type` ('form','poll'),
  `schema` jsonb field list, `share_enabled`/`api_enabled` default off,
  `owner_user_id`); answers in `forms_answers` (`answers` jsonb, `submitted_via` ∈
  share|api|page, `submitted_by`, `source_slug`).
- **Public form rendering**: `src/pages/FormSharePage.tsx` renders fields inline from
  `FormFieldDefinition[]` (`buildInitialAnswers`, `isDisplayOnlyFormFieldType`,
  per-type inputs incl. file upload). `FormSchemaBuilder` supports `FormBuilderMode`
  ('form' | 'poll') with per-mode selectable presets.
- **Form Editor**: the *Benachrichtigungen bei Einreichungen* card (subject + text
  customization for notification **and** confirmation via the modal) is type-agnostic
  today; poll-specific sections are gated on `type === 'poll'`.
- **Form Editor route**: `/forms/:formId` (core SPA) — deep-linkable.

## 3. Design Constraints (continues the Chunk 1/1.5 K-numbers)

| # | Constraint | Consequence |
|---|---|---|
| K31 | **Reuse the forms stack, no parallel implementation** — message editing, token rendering, answer validation, mail queueing | Registration mails use `form_notification_settings` + `api/lib/formMessageTemplate.ts`; acceptance reuses the existing answer validators |
| K32 | **Passwords are never persisted** outside GoTrue | The password system block exists in the schema for display/validation, but its value is stripped before any answer persistence |
| K33 | **Core/plugin boundary (EUPL §4)** — registration forms, acceptance, mails are core; only the organization-panel link card gains a deep link (plugin repo, own change record) | New hook targets, if any, must be registered in `specs/agents/plugin-hooks.md` |
| K34 | **Registration forms are internal** — no public share page, no public API delivery | Auto-created with `share_enabled = false`, `api_enabled = false`; the editor hides those switches for `type = 'registration'` |
| K35 | Migration discipline (K3/K6): forward-only, idempotent, registered in `MIGRATION_ORDER_CORE`, DB snapshot before cutover | `ALTER TYPE … ADD VALUE` runs in its own statement (new enum values are not usable in the same transaction) |
| K36 | German UI, no technical/meta copy in the interface (K8) | Editor copy speaks of "Registrierungsformular" / "Bestätigungsmail" |

## 4. Target Model

### 4.1 Registration form per link

- `POST /api/tenants/:tenantId/registration-links` **auto-creates** one form per link
  (user client — the creator is a verified tenant admin, RLS `forms` insert applies):
  - `type = 'registration'`, `name = Registrierung – <label>`, deterministic unique
    slug (`registrierung-<label-slug>-<short-id>`), `owner_user_id = creator`,
    `status = 'published'`, `share_enabled = false`, `api_enabled = false`.
  - Initial schema: the three **locked system blocks** (see 4.2) and nothing else.
- New column `tenant_registration_links.registration_form_id uuid null references
  public.forms(id)` (one form per link, D-design). Existing links keep `NULL` and
  behave exactly as today (no custom fields, default confirmation behavior).
- Lifecycle: `DELETE /api/registration-links/:id?purge=true` **archives** the
  registration form (answers are retained); plain revoke leaves everything untouched.
- Editing: the form appears in the normal Forms list (badge "Registrierung") and is
  edited in the standard Form Editor; the organization panel's registration-links card
  deep-links to `/forms/:formId` ("Formular & Bestätigungsmail anpassen").

### 4.2 Locked system blocks

The three system fields are part of the form schema, flagged `system: true` with
reserved names (`registration_email`, `registration_username`, `registration_password`):

- Always present, always required; the Form Schema Builder renders them **locked**
  (no delete, no rename, no type change, no required-toggle) in `registration` mode.
- Values are **never stored in `forms_answers`**: e-mail/username become the account
  identity; the password feeds `createUser` only (K32). The stored answer row contains
  the custom fields plus read-only context copies of username/e-mail for review display.

### 4.3 Custom fields & answers

- Admins add any non-poll field type except `file-upload` (v1 scope, see §7) via the
  standard builder presets; validation/required flags behave exactly as in normal forms.
- On acceptance the server validates submitted values against the linked form's schema
  (reusing the forms answer validation, extracted into a shared helper) and inserts a
  `forms_answers` row: `form_id = registration_form_id`, `answers` = custom fields +
  username/e-mail context, `submitted_by` = new/accepting user, `submitted_via =
  'registration'` (new value), `source_slug` = `registration:<label>`.
  Required-field enforcement applies **uniformly** to personas 1/2 and S2S (the S2S
  payload gains an optional `answers` object; missing required custom fields reject the
  acceptance deterministically).

### 4.4 Confirmation e-mail (the customizable one)

- Trigger: successful acceptance (persona 1 **and** persona 2). The platform
  `/register` flow is unchanged.
- Rendering: the registration form's `form_notification_settings`
  (`confirmation_message_html` / `confirmation_subject`, `custom_from_name` sender
  override) through the **existing** `renderTemplateMessage`/`renderTemplateSubject`
  pipeline (sanitizing, tokens, plain-text fallback). `NULL` = built-in default
  template, byte-identical semantics to today's wording (workspace greeting; no action
  link needed — link accounts are pre-confirmed).
- **New tokens** (registered alongside the existing ones, editor dropdown "Blöcke"):
  `$username`, `$email`, `$login_url` (console login link), plus the already-working
  `$workspace_name`, `$form_name`, `$<field_name>` (custom fields the registrant filled)
  and `$submissions` (answer table of the custom fields).
- Queued as a new `mail_delivery_jobs` event type `registration_form_confirmation`
  (distinct from the platform `registration_confirmation`, which keeps its hardcoded
  template).
- The editor UI is the **existing** `NotificationMessageEditor` modal — no new editor
  component; only the token list is mode-aware (registration forms get the new chips).

### 4.5 Admin notification for new registrations

- Reuses the standard pipeline: the registration form's `notify_owner` / `notify_staff`
  + `form_notification_recipients` decide who gets a `form_answer_notification` mail
  with the `$submissions` answer table — editable via the same modal
  (`notification_message_html` / `notification_subject`).
- Defaults follow the normal form defaults (`notify_owner` off, as in
  `forms_notifications.sql`); admins opt in per form.

### 4.6 Acceptance & rendering flow

- The **public lookup** response gains a sanitized `registration_fields` array
  (display-safe field definitions: name, label, type, required, options, help text —
  no LLM instructions, no internal flags), read server-side via the admin client. This
  avoids exposing the form through anon RLS and keeps `share_enabled` off (K34).
- `RegisterLink.tsx` renders the system blocks (unchanged inputs) **plus the custom
  fields using the same field-rendering components as the share page** — the per-type
  rendering block of `FormSharePage.tsx` is extracted into a shared
  `FormFieldsRenderer` component and reused by both pages (single implementation, no
  duplicated input logic). Persona 1 (existing session) renders the same custom-field
  block under the "Mit diesem Konto beitreten" button.
- Accept endpoints (`POST /api/tenant-registration/accept`) accept `answers` and run
  the unified validation + persistence + mail steps inside the existing transactional
  acceptance flow (rollback removes the answers row as well).

## 5. Implementation Plan

### Phase A — DB & auto-generation

1. `2026MMDD0001_registration_forms.sql`:
   - `ALTER TYPE public.form_type ADD VALUE IF NOT EXISTS 'registration';` (own
     statement; no row inserts depending on it inside the same transaction).
   - `ALTER TABLE public.tenant_registration_links ADD COLUMN IF NOT EXISTS
     registration_form_id uuid null references public.forms(id) on delete set null`
     + index.
   - `forms_answers.submitted_via`: extend/verify the value set for
     `'registration'` (check constraint if one exists).
2. `api/routes/tenantRegistration.ts` link creation: auto-create the registration form
   (user client, schema with the three locked system blocks), link
   `registration_form_id`, return the form id so the panel can deep-link.

### Phase B — Form editor integration

3. `FormBuilderMode` gains `'registration'`; `isFieldPresetSelectable` excludes
   poll-only **and** `file-upload` blocks in registration mode.
4. `FormSchemaBuilder` (registration mode): renders the three system blocks locked
   (pinned at the top, no delete/rename/type/required changes) and marks them
   `system: true` in the schema.
5. `FormEditor.tsx`: for `type = 'registration'` — notification card shown as today
   (it already hosts both editors); poll sections, share/API switches and
   `requires_auth` controls hidden; name/publish flow unchanged. Forms list: badge
   "Registrierung" + no share/API quick-actions.
6. `NotificationMessageEditor`: token dropdown becomes mode-aware — registration forms
   additionally offer `$username`, `$email`, `$login_url`; `$submissions`/`$metadata`
   offered as today.

### Phase C — Acceptance & mails

7. Extract the shared answer validation from `api/routes/forms.ts` into
   `api/lib/formAnswerValidation.ts` (types, required checks, custom "Other", size
   limits); forms routes and registration acceptance use the same helper.
8. Acceptance (`runAcceptanceSteps` extension): validate `answers` against the linked
   form schema → insert `forms_answers` row → enqueue
   `registration_form_confirmation` (from settings) → enqueue the standard
   notification when `notify_owner`/`notify_staff` (existing
   `enqueueFormAnswerNotifications`-shaped path, adapted to the registration context).
   Rollback on failure covers the answers row.
9. `api/lib/formMessageTemplate.ts`: register the new token values in the renderer
   context (`username`, `email`, `login_url`); unknown-token behavior unchanged (`-`).

### Phase D — Public page rendering

10. Extract the share-page field rendering into
    `src/components/forms/FormFieldsRenderer.tsx`; `FormSharePage` refactored to use
    it (byte-identical behavior), `RegisterLink.tsx` renders `registration_fields`
    through it below the system inputs; persona 1 gets the same block.
11. Submit: the accept call carries `answers`; client-side required checks mirror the
    share page's logic (shared helper, not a copy).

### Phase E — Plugin surface & documentation

12. Plugin (`RegistrationLinksCard.tsx`): per-link action "Formular anpassen"
    (deep link `/forms/:formId`) when `registration_form_id` is present (list route
    returns it). Plugin change record in the PluraDash repo.
13. Shipped contract promoted into `specs/features/forms.md` (§ Registration Forms) and
    `specs/auth/self-service-registration.md`; change record in `specs/changes/`.

## 6. Compatibility Invariants

| # | Invariant | Handling |
|---|---|---|
| CI-27 | Existing links (no `registration_form_id`) behave byte-identically: lookup, acceptance, no mails, no answers rows | Everything keys on the new column / form presence |
| CI-28 | Platform `/register` and its hardcoded confirmation mail unchanged | Separate event type + untouched route |
| CI-29 | `forms_answers` never contains password values | System-field stripping before persistence; test asserts absence |
| CI-30 | Registration forms are not publicly deliverable | `share_enabled`/`api_enabled` forced off, switches hidden, public delivery routes exclude `type = 'registration'` (defense in depth) |
| CI-31 | Locked system blocks cannot be weakened via the editor or API (renamed away, deleted, made optional) | Builder locks + server-side schema validation on form update for `type = 'registration'` |

## 7. Scope Decisions / Open Questions (owner input welcome)

1. **Persona 1** (already signed in, joins via link): receives the confirmation mail and
   fills custom fields too — proposed **yes** (same link, same form).
2. **File-upload custom fields**: excluded in v1 (upload storage hooks + pre-answer
   attachment flow add a separate slice); proposed follow-up.
3. **Admin notification default**: off (normal form default) — admins enable
   owner/staff notifications on the registration form. Alternative: default on for the
   link creator.
4. **Purge semantics**: `?purge=true` hard-deletes the link and **archives** the
   registration form (answers kept). Alternative: delete form + answers irreversibly.

## 8. Test & Quality Plan

- Migration: idempotency (double-run), `MIGRATION_ORDER_CORE` registration
  (`tests/coreMigrations.test.mjs`), DB snapshot before applying.
- Unit tests: shared answer-validation helper (required/unknown/type/strip-system),
  token registration (`$username`/`$login_url` render, unknown → `-`), link-creation
  auto-form contract (static), acceptance answers contract (static), CI-29/CI-30
  guards (schema strip + delivery exclusion), editor lock invariants (static).
- RLS/live-DB (deploy time, like Chunks 1.5/1.6): registration form readable by tenant
  admins only; answers row tenant-scoped; mail jobs queued with correct event types.
- Gates: `npm test`, `npm run typecheck`/`typecheck:api`, `npm run build`; UI smoke of
  the full flow (`npm run dev` / `dev:api`): create link → open link → fill custom
  fields → accept → mails queued → FormEditor modal edits confirmation → second
  registration uses the customized template.
