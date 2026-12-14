import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import {
  buildRegistrationFormSchema,
  stripRegistrationSecretAnswers,
  REGISTRATION_FORM_SYSTEM_FIELD_NAMES,
} from '../api/lib/tenantRegistration.ts';
import { isLockedRegistrationField } from '../src/utils/formFieldPresets.ts';
import { formFieldsToSchema, parseFormSchema } from '../src/utils/forms.ts';
import { MIGRATION_ORDER_CORE } from '../scripts/lib/migration-order.mjs';

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

// ── System blocks (locked, owner requirement: always present + mandatory) ────

test('buildRegistrationFormSchema carries the three locked system blocks, required and type-fixed', () => {
  const schema = buildRegistrationFormSchema();
  for (const name of REGISTRATION_FORM_SYSTEM_FIELD_NAMES) {
    const field = schema[name];
    assert.ok(field, `${name} must exist`);
    assert.equal(field.required, true, `${name} is always mandatory`);
    assert.equal(field.system, true, `${name} is flagged as a system block`);
  }
  assert.equal(schema.registration_email.type, 'email');
  assert.equal(schema.registration_username.type, 'text');
  assert.equal(schema.registration_password.type, 'text');
});

test('stripRegistrationSecretAnswers never persists the password (K32/CI-29)', () => {
  const stripped = stripRegistrationSecretAnswers({
    consent: true,
    registration_password: 'super-secret',
    registration_email: 'user@example.com',
    registration_username: 'max',
  });
  assert.equal('registration_password' in stripped, false);
  assert.equal(stripped.consent, true);
  assert.equal(stripped.registration_email, 'user@example.com');
});

// ── Migration contract ───────────────────────────────────────────────────────

test('registration forms migration: enum value, link column, schema guard, answers channel', async () => {
  assert.ok(MIGRATION_ORDER_CORE.includes('202612130001_registration_forms.sql'));
  const sql = await read('migrations/202612130001_registration_forms.sql');
  assert.match(sql, /ADD VALUE IF NOT EXISTS 'registration'/);
  assert.match(sql, /add column if not exists registration_form_id uuid null/);
  assert.match(sql, /guard_registration_form_schema_trigger/);
  assert.match(sql, /'registration'::text/);
  // CI-31: the guard rejects a registration form converted to another type.
  assert.match(sql, /registration_form_type_locked/);
});

// ── Link creation (auto-generated form) ─────────────────────────────────────

test('link creation auto-generates the registration form and links it', async () => {
  const route = await read('api/routes/tenantRegistration.ts');
  assert.match(route, /schema: buildRegistrationFormSchema\(\)/);
  assert.match(route, /type: 'registration'/);
  assert.match(route, /registration_form_id: registrationFormId/);
  // CI-34: registration forms are internal — never share/API deliverable.
  assert.match(route, /share_enabled: false/);
  assert.match(route, /api_enabled: false/);
  // Failed link insert rolls the form back.
  assert.match(route, /forms'\)\.delete\(\)\.eq\('id', registrationFormId\)/);
  // The metadata columns carry the form reference for the organization panel.
  assert.match(route, /registration_form_id, label/);
});

// ── Editor integration (CI-31 frontend locks) ────────────────────────────────

test('FormSchemaBuilder renders registration system blocks locked', async () => {
  const builder = await read('src/components/forms/FormSchemaBuilder.tsx');
  // Locking keys on the shared helper (flag OR reserved name) — never on the
  // flag alone.
  assert.match(builder, /isLockedRegistrationField\(field, formType\)/);
  assert.doesNotMatch(builder, /field\.system && formType === 'registration'/);
  // The locked row has no Trash/move/required controls — rendering is a
  // read-only card (the DB guard is the backstop).
  assert.match(builder, /immer Pflichtfeld, nicht änderbar|cannot be changed/);
});

test('locked registration fields are recognized by flag OR reserved name', () => {
  assert.equal(isLockedRegistrationField({ system: true, name: 'custom' }, 'registration'), true);
  assert.equal(isLockedRegistrationField({ system: false, name: 'registration_username' }, 'registration'), true);
  assert.equal(isLockedRegistrationField({ system: false, name: 'custom' }, 'registration'), false);
  assert.equal(isLockedRegistrationField({ system: true, name: 'custom' }, 'form'), false);
});

test('the system flag survives the client parse ⇄ serialize round-trip', () => {
  const schema = buildRegistrationFormSchema();
  const parsed = parseFormSchema(JSON.stringify(schema));
  assert.equal(parsed.valid, true);
  for (const field of parsed.fields) {
    if (REGISTRATION_FORM_SYSTEM_FIELD_NAMES.includes(field.name)) {
      assert.equal(field.system, true, `${field.name} keeps its system flag after parse`);
    }
  }
  const serialized = formFieldsToSchema(parsed.fields);
  for (const name of REGISTRATION_FORM_SYSTEM_FIELD_NAMES) {
    const entry = serialized[name];
    assert.equal(entry?.system, true, `${name} keeps its system flag after serialize`);
  }
});

test('FormEditor hides the type switch and share/API settings for registration forms', async () => {
  const editor = await read('src/pages/FormEditor.tsx');
  assert.match(editor, /type === 'registration' \? \(/);
  assert.match(editor, /type !== 'registration' && \(/);
  // Registration-specific editor defaults + tokens.
  assert.match(editor, /DEFAULT_REGISTRATION_CONFIRMATION_TEMPLATE_HTML/);
  assert.match(editor, /REGISTRATION_TOKENS/);
});

test('FormEditor: the registration confirmation mail is editable without the submission-copy gates', async () => {
  const editor = await read('src/pages/FormEditor.tsx');
  // Dedicated always-enabled confirmation mail row for registration forms —
  // the backend sends the registration confirmation unconditionally, so it
  // must not be gated behind the submission-copy toggle/reply-to chain.
  assert.match(editor, /type === 'registration' \? \(\s*<div className="flex items-center justify-between gap-3 rounded-lg bg-muted\/40 p-3">/);
  assert.match(editor, /Bestätigungsmail anpassen/);
  // Save-time reply-to validation is a standard-form concern only.
  assert.match(editor, /type !== 'registration' && sendConfirmation && !replyToEmailField/);
  // The submission-copy flag is never persisted for registration forms.
  assert.match(editor, /send_confirmation_to_submitter: type === 'registration' \? false : sendConfirmation/);
  // Submission-copy-specific controls are hidden for registration forms.
  assert.match(editor, /type !== 'registration' && \(\s*<>\s*<div className="flex items-center justify-between gap-3 rounded-lg bg-muted\/40 p-3">\s*<div>\s*<Label>\{language === 'en' \? 'Delete answer after e-mail delivery'/);
});

test('notification editor supports mode-specific additional tokens', async () => {
  const editor = await read('src/components/forms/NotificationMessageEditor.tsx');
  assert.match(editor, /additionalTokens\?: TemplateTokenDescriptor\[\]/);
  assert.match(editor, /\[\.\.\.SYSTEM_TOKENS, \.\.\.additionalTokens\]/);
});

// ── Acceptance (answers persistence + mails) ─────────────────────────────────

test('acceptance validates custom-field answers and persists them as forms_answers', async () => {
  const route = await read('api/routes/tenantRegistration.ts');
  // Validation reuses the forms validator — single implementation.
  assert.match(route, /validateAnswers\(/);
  // System blocks are excluded from the answers payload validation.
  assert.match(route, /filter\(\(field\) => !field\.system\)/);
  // Persisted via the dedicated registration channel.
  assert.match(route, /submitted_via: 'registration'/);
  // Answers are stored before the membership insert (required consents must
  // never end up on a failed acceptance).
  const answersInsertIndex = route.indexOf("submitted_via: 'registration'");
  const membershipInsertIndex = route.indexOf(".from('tenant_users')\n    .insert({");
  assert.ok(answersInsertIndex > 0 && membershipInsertIndex > answersInsertIndex);
  // Mails are best-effort (the acceptance must not fail over mail issues).
  assert.match(route, /enqueueRegistrationFormMails\(/);
});

// ── Link deletion disposition (owner decision 2026-12-13) ────────────────────

test('revoke archives the registration form; purge requires the typed form name', async () => {
  const route = await read('api/routes/tenantRegistration.ts');
  // Standard: archive (answers retained).
  assert.match(route, /update\({ status: 'archived' }\)/);
  // Double opt-in: the form name must be typed and matches server-side.
  assert.match(route, /confirm_name_required/);
  assert.match(route, /confirm !== formName/);
});

// ── Public page (shared renderer + upload) ───────────────────────────────────

test('registration page renders custom fields via the shared renderer and uploads via the token route', async () => {
  const page = await read('src/pages/RegisterLink.tsx');
  assert.match(page, /FormFieldsRenderer/);
  assert.match(page, /hasEmptyRequiredCustomField/);
  assert.match(page, /uploadRegistrationFile\(/);
  assert.match(page, /acceptTenantRegistration\(registrationToken, undefined, customAnswers\)/);

  const service = await read('src/services/tenantRegistrationService.ts');
  assert.match(service, /tenant-registration\/upload\?token=/);

  const route = await read('api/routes/tenantRegistration.ts');
  assert.match(route, /tenant-registration\/upload/);
  assert.match(route, /mode: 'registration'/);
});
