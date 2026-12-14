/**
 * Platform self-service registration (Phase A of
 * specs/plans/tenant-roles-and-self-service-registration.md).
 *
 * Pure validation logic — no I/O. The route handler lives in
 * api/routes/auth.ts; the flag/link configuration lives in
 * api/lib/systemConfig.ts.
 *
 * Validation rules deliberately reuse the hardened invitation lifecycle
 * rules (K12): username 3–40 characters, password ≥ 8 characters —
 * identical to the PluraDash invitation acceptance path, so no parallel,
 * weaker registration rule set can drift into existence.
 */

import {
  hasUsableSubject,
  hasUsableTemplate,
  renderTemplateMessage,
  renderTemplateSubject,
} from './formMessageTemplate.ts';

export const USERNAME_MIN_LENGTH = 3;
export const USERNAME_MAX_LENGTH = 40;
export const PASSWORD_MIN_LENGTH = 8;

export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface RegistrationInput {
  email?: unknown;
  username?: unknown;
  password?: unknown;
}

/**
 * Validates a self-registration payload. Returns a user-facing German
 * error message, or null when the input is acceptable. Message semantics
 * mirror the invitation acceptance path (same limits, same phrasing).
 */
export function validateRegistrationInput(input: RegistrationInput): string | null {
  const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
  if (!email || !EMAIL_PATTERN.test(email)) {
    return 'Eine gültige E-Mail-Adresse ist erforderlich.';
  }

  const username = typeof input.username === 'string' ? input.username.trim() : '';
  if (!username || username.length < USERNAME_MIN_LENGTH || username.length > USERNAME_MAX_LENGTH) {
    return `Ein Benutzername mit ${USERNAME_MIN_LENGTH} bis ${USERNAME_MAX_LENGTH} Zeichen ist erforderlich.`;
  }

  const password = typeof input.password === 'string' ? input.password : '';
  if (password.length < PASSWORD_MIN_LENGTH) {
    return `Das Passwort muss mindestens ${PASSWORD_MIN_LENGTH} Zeichen lang sein.`;
  }

  return null;
}

export interface NormalizedRegistrationInput {
  email: string;
  username: string;
  password: string;
}

/** Trims/normalizes an already-validated payload for account creation. */
export function normalizeRegistrationInput(input: RegistrationInput): NormalizedRegistrationInput {
  return {
    email: (typeof input.email === 'string' ? input.email : '').trim().toLowerCase(),
    username: (typeof input.username === 'string' ? input.username : '').trim(),
    password: typeof input.password === 'string' ? input.password : '',
  };
}

// ── Flag & link configuration (plan §2.1) ──────────────────────────────────

export interface RegistrationConfigValues {
  /** `core.registration.enabled` — public sign-up on/off (default: off). */
  enabled: boolean;
  /** `core.registration.require_email_confirmation` (default: on). */
  requireEmailConfirmation: boolean;
  /** `core.registration.origin_override` — optional link origin override. */
  originOverride: string;
  /** `core.registration.confirmation_subject` — custom mail subject ('' = built-in default). */
  confirmationSubject: string;
  /** `core.registration.confirmation_message_html` — custom mail body ('' = built-in default). */
  confirmationMessageHtml: string;
}

export const REGISTRATION_DEFAULTS: RegistrationConfigValues = {
  enabled: false,
  requireEmailConfirmation: true,
  originOverride: '',
  confirmationSubject: '',
  confirmationMessageHtml: '',
};

/**
 * Pure normalization of raw system_config values into the registration
 * config shape. Missing values fall back to the plan defaults
 * (off / confirmation required / no override).
 */
export function normalizeRegistrationConfig(raw: {
  enabled?: string;
  requireEmailConfirmation?: string;
  originOverride?: string;
  confirmationSubject?: string;
  confirmationMessageHtml?: string;
}): RegistrationConfigValues {
  return {
    enabled: raw.enabled === 'true',
    requireEmailConfirmation: raw.requireEmailConfirmation !== 'false',
    originOverride: (raw.originOverride ?? '').trim().replace(/\/+$/, ''),
    confirmationSubject: (raw.confirmationSubject ?? '').trim(),
    confirmationMessageHtml: raw.confirmationMessageHtml ?? '',
  };
}

/**
 * Pure origin resolution for the registration link: override → configured
 * Worker URL → the request's own URL origin (never client-controlled
 * headers such as Origin/Referer — those are spoofable, plan §2.1).
 */
export function resolveRegistrationOrigin(
  config: Pick<RegistrationConfigValues, 'originOverride'>,
  configuredPublicUrl: string,
  requestUrlOrigin: string,
): string {
  const origin = config.originOverride || configuredPublicUrl || requestUrlOrigin;
  return origin.replace(/\/+$/, '');
}

/** Builds the public registration path on a resolved origin. */
export function buildRegistrationLink(origin: string): string {
  return `${origin.replace(/\/+$/, '')}/register`;
}

/**
 * Validates an optional origin override: empty (reset) or an absolute
 * HTTPS URL. Same rule as the public Worker URL override.
 */
export function validateRegistrationOriginOverride(value: string): string | null {
  const trimmed = value.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  return /^https:\/\/[^\s/]+(?:\/[^\s]*)?$/i.test(trimmed)
    ? null
    : 'Public Worker URL must be an absolute HTTPS URL.';
}

// ── Confirmation mail (event_type: 'registration_confirmation') ─────────────
// The platform sign-up never uses GoTrue's built-in auth mail: the action
// link is minted via admin generateLink and queued through the managed mail
// queue (send_email edge function). The mail content is customizable by
// super-admins (Verwaltung → Konten → Registrierung) via system_config;
// unset values fall back to the byte-stable built-in default below.

export const DEFAULT_PLATFORM_REGISTRATION_SUBJECT = 'Bestätige deine E-Mail-Adresse';

/** Built-in default content — keeps the previously hardcoded wording. */
export function buildDefaultPlatformRegistrationMailContent(confirmationUrl: string): {
  subject: string;
  text: string;
  html: string;
} {
  const text = [
    'Willkommen bei ServiceCMS!',
    '',
    'Bitte bestätige deine E-Mail-Adresse, indem du den folgenden Link öffnest:',
    confirmationUrl,
  ].join('\n');
  const html = [
    '<p>Willkommen bei ServiceCMS!</p>',
    '<p>Bitte bestätige deine E-Mail-Adresse, indem du auf den folgenden Link klickst:</p>',
    `<p><a href="${confirmationUrl}">E-Mail-Adresse bestätigen</a></p>`,
  ].join('');
  return { subject: DEFAULT_PLATFORM_REGISTRATION_SUBJECT, text, html };
}

const escapeMailTokenValue = (value: string): string => value
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;')
  .replaceAll("'", '&#39;');

export interface PlatformRegistrationMailInput {
  confirmationUrl: string;
  email: string;
  username: string;
  /** Stored customization (system_config); empty = built-in default. */
  customSubject?: string | null;
  customMessageHtml?: string | null;
}

export interface RenderedPlatformRegistrationMail {
  subject: string;
  html: string;
  text: string;
}

/**
 * Renders the platform-registration confirmation mail through the shared
 * forms template pipeline (`formMessageTemplate`): token spans in the HTML
 * body, `$token` notation in the subject, unknown tokens render as "-".
 * Tokens: `$confirmation_url`, `$username`, `$email`.
 */
export function renderPlatformRegistrationConfirmationMail(
  input: PlatformRegistrationMailInput,
): RenderedPlatformRegistrationMail {
  const defaultContent = buildDefaultPlatformRegistrationMailContent(input.confirmationUrl);
  const tokens = {
    confirmation_url: { html: escapeMailTokenValue(input.confirmationUrl), text: input.confirmationUrl },
    username: { html: escapeMailTokenValue(input.username), text: input.username },
    email: { html: escapeMailTokenValue(input.email), text: input.email },
  };

  const customContent = hasUsableTemplate(input.customMessageHtml)
    ? renderTemplateMessage(input.customMessageHtml as string, tokens)
    : null;
  const content = customContent ?? defaultContent;
  const subject = hasUsableSubject(input.customSubject)
    ? renderTemplateSubject(input.customSubject as string, tokens)
    : defaultContent.subject;

  return { subject, html: content.html, text: content.text };
}
