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
}

export const REGISTRATION_DEFAULTS: RegistrationConfigValues = {
  enabled: false,
  requireEmailConfirmation: true,
  originOverride: '',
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
}): RegistrationConfigValues {
  return {
    enabled: raw.enabled === 'true',
    requireEmailConfirmation: raw.requireEmailConfirmation !== 'false',
    originOverride: (raw.originOverride ?? '').trim().replace(/\/+$/, ''),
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
