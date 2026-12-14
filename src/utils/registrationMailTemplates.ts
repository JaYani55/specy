/**
 * Default template + tokens for the platform self-service registration
 * confirmation mail (`registration_confirmation` — sent when
 * `E-Mail-Bestätigung erforderlich` is active). Edited by super-admins in
 * Verwaltung → Konten → Registrierung via the shared
 * `NotificationMessageEditor`; stored in system_config
 * (`core.registration.confirmation_subject` / `..._message_html`).
 *
 * Distinct from the registration-FORM welcome mail
 * (`formNotificationTemplates.ts`): tenant-link accounts are pre-confirmed,
 * platform sign-ups receive this verification mail instead.
 */

import type { TemplateTokenDescriptor } from './formNotificationTemplates';

export const DEFAULT_PLATFORM_REGISTRATION_SUBJECT = 'Bestätige deine E-Mail-Adresse';

export const DEFAULT_PLATFORM_REGISTRATION_TEMPLATE_HTML = [
  '<p>Willkommen bei ServiceCMS!</p>',
  '<p>Bitte bestätige deine E-Mail-Adresse, indem du auf den folgenden Link klickst:</p>',
  '<p><span data-token="confirmation_url">$confirmation_url</span></p>',
].join('');

/** Tokens only offered for the platform registration confirmation mail. */
export const PLATFORM_REGISTRATION_TOKENS: TemplateTokenDescriptor[] = [
  { token: 'confirmation_url', label: '$confirmation_url', description: 'Bestätigungs-Link für das neue Konto' },
  { token: 'username', label: '$username', description: 'Benutzername des neuen Kontos' },
  { token: 'email', label: '$email', description: 'E-Mail-Adresse des neuen Kontos' },
];
