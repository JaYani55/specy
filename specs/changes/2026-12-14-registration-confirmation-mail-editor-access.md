# 2026-12-14 — Registration Confirmation Mail: Editor Access Repair

Owner-reported follow-up to [`2026-12-13-registration-forms-and-confirmation-mails.md`](2026-12-13-registration-forms-and-confirmation-mails.md).

## Summary

The customizable registration confirmation mail (`registration_form_confirmation`)
was fully implemented on the backend — `enqueueRegistrationFormMails` reads
`confirmation_message_html` / `confirmation_subject` / `custom_from_name`
**unconditionally** and the `NotificationMessageEditor` modal already carried the
registration default templates and tokens (`DEFAULT_REGISTRATION_CONFIRMATION_*`,
`REGISTRATION_TOKENS`) — but it was **unreachable in the UI**. The only editor
trigger was the generic "Bestätigungstext" row of the submission-notifications
card, gated by a chain that can never close for a registration form:

1. the Edit button was `disabled={!sendConfirmation}`,
2. `sendConfirmation` requires a `reply_to`-flagged e-mail block
   (`replyToEmailField`),
3. the auto-generated registration schema's `registration_email` system block has
   no `reply_to` flag and system blocks are locked read-only in the builder (and
   the DB schema guard forbids a second e-mail block anyway),
4. the save-time validation (`sendConfirmation && !replyToEmailField`) hard-blocked
   saving even if the switch had been toggled.

Deadlock: edit button ← toggle ← reply-to flag ← locked system block → no path.

Additionally the card's semantics were wrong for registration forms: titled
*Benachrichtigungen bei Einreichungen* with copy describing a submission-summary
copy — while the registration confirmation is an always-sent welcome mail to the
newly created account.

### Fixes (all in the Form Editor, `type === 'registration'`)

- The notification card renders as **"Registrierungs-Mails"** with matching
  description (confirmation mail always sent on acceptance; owner/staff optional).
- A dedicated **"Bestätigungsmail"** row replaces the "Send confirmation copy"
  toggle + gated "Bestätigungstext" row: Edit is **always enabled**, Reset as
  usual, status text reflects custom-vs-default.
- The submission-copy-specific rows are hidden: *Delete answer after e-mail
  delivery* and *Reply to the form submitter* (registration answers are not
  deletable-after-mail and no reply-to block can exist).
- The save-time reply-to validation applies to standard forms only.
- The save payload never persists `send_confirmation_to_submitter` for
  registration forms (`false`) — the flag is meaningless for the unconditional
  registration pipeline and a stale `true` would only produce a skipped-copy
  warning in `enqueueFormAnswerNotifications`.
- Badge row: "Bestätigungskopie aktiv" and "Keine E-Mail-Benachrichtigungen" are
  standard-form-only; registration forms show "Eigene Bestätigungsmail" when a
  custom subject/message is set (the mail itself is always sent).
- The sender override description names the confirmation mail for registration
  forms (the override applies to it via `resolveSenderOverridePayload`).
- The editor modal uses registration-specific title/description
  ("Bestätigungsmail anpassen") instead of the submission-copy wording.

## Files Added

- none

## Files Changed

- `src/pages/FormEditor.tsx` — registration-aware notification card (header,
  dedicated confirmation-mail row, hidden standard-form rows, badges, sender
  override copy, modal title/description), save validation scope, payload flag.
- `tests/registrationForms.test.mjs` — new contract test locking the ungated
  editor access, the validation scope and the payload flag.
- `specs/features/forms.md` — §Registration Forms: new "Editor surface" bullet.

## Impact analysis

- **Database**: none.
- **Runtime**: none — pure frontend change; the backend pipeline
  (`enqueueRegistrationFormMails`) is untouched and already behaved as documented.
- **API surface**: none. One payload field value becomes deterministic for
  registration forms (`send_confirmation_to_submitter: false`), which the
  registration acceptance path ignores anyway.

## Gates

- `node --test tests/registrationForms.test.mjs` — green (incl. the new test).
- `npm test`, `npm run typecheck`, `npm run build` — see handoff report.
- Pending: browser smoke test (open a registration form in the Form Editor →
  "Bestätigungsmail" → Anpassen → save → verify custom mail on next acceptance).
