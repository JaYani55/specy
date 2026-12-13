/**
 * Default notification message templates for form e-mails, expressed with
 * template tokens (see `NotificationMessageEditor`). These mirror the built-in
 * default layouts rendered server-side when no custom message is saved
 * (`message_html` column NULL → hardcoded default path in the API).
 */

export const DEFAULT_NOTIFICATION_TEMPLATE_HTML = [
  '<p>Hallo <span data-token="recipient_name">$recipient_name</span>,</p>',
  '<p>für das Formular <span data-token="form_name">$form_name</span> wurde eine neue Antwort gespeichert.</p>',
  '<p><span data-token="submissions">$submissions</span></p>',
  '<p><span data-token="metadata">$metadata</span></p>',
].join('');

export const DEFAULT_CONFIRMATION_TEMPLATE_HTML = [
  '<p>Hallo,</p>',
  '<p>hier ist eine Zusammenfassung Ihrer Nachricht.</p>',
  '<p><span data-token="submissions">$submissions</span></p>',
  '<p><span data-token="metadata">$metadata</span></p>',
].join('');

export interface TemplateTokenDescriptor {
  token: string;
  label: string;
  description: string;
}

export const DEFAULT_NOTIFICATION_SUBJECT = 'Neue Formularantwort: $form_name';
export const DEFAULT_CONFIRMATION_SUBJECT = 'Ihre Anfrage an $workspace_name';

/**
 * Registration-form defaults (type = 'registration'): the confirmation mail
 * is a welcome mail — link accounts are pre-confirmed, so there is no
 * verification link, only the console login link.
 */
export const DEFAULT_REGISTRATION_CONFIRMATION_TEMPLATE_HTML = [
  '<p>Hallo <span data-token="recipient_name">$recipient_name</span>,</p>',
  '<p>willkommen im Arbeitsbereich <span data-token="workspace_name">$workspace_name</span>! Deine Registrierung ist abgeschlossen.</p>',
  '<p><span data-token="login_url">$login_url</span></p>',
].join('');

export const DEFAULT_REGISTRATION_CONFIRMATION_SUBJECT = 'Willkommen bei $workspace_name';

/** Additional tokens only offered for registration forms. */
export const REGISTRATION_TOKENS: TemplateTokenDescriptor[] = [
  { token: 'username', label: '$username', description: 'Benutzername der registrierten Person' },
  { token: 'email', label: '$email', description: 'E-Mail-Adresse der registrierten Person' },
  { token: 'login_url', label: '$login_url', description: 'Link zur Anmeldung' },
];

export const SYSTEM_TOKENS: TemplateTokenDescriptor[] = [
  { token: 'submissions', label: '$submissions', description: 'Tabelle mit allen Formularantworten (inkl. Datei-Downloads)' },
  { token: 'metadata', label: '$metadata', description: 'Metadaten-Block (Antwort-ID, Formular-Slug, Kanal, Quelle)' },
  { token: 'form_name', label: '$form_name', description: 'Name des Formulars' },
  { token: 'workspace_name', label: '$workspace_name', description: 'Name des Workspaces (bzw. der Organisation)' },
  { token: 'recipient_name', label: '$recipient_name', description: 'Name des Empfängers der E-Mail' },
];

export const tokenDisplayLabel = (token: string): string => {
  if (token.startsWith('field:')) return `$${token.slice('field:'.length)}`;
  return `$${token}`;
};
