/**
 * Tenant registration links (Phase B of
 * specs/plans/tenant-roles-and-self-service-registration.md) — pure logic.
 *
 * The route handlers live in api/routes/tenantRegistration.ts. Rules reuse the
 * hardened invitation lifecycle (K12): 32-byte token, SHA-256-only storage,
 * raw value shown once, expiry + max-use semantics. Persona/S2S semantics are
 * decision D15 (per-registration vs fixed sub-tenant) and D20 (PAT as
 * tenant-scoped machine authority).
 */
import { hashApiToken } from './apiTokenCrypto.ts';
import {
  EMAIL_PATTERN,
  PASSWORD_MIN_LENGTH,
  USERNAME_MAX_LENGTH,
  USERNAME_MIN_LENGTH,
} from './registration.ts';

export const REGISTRATION_TOKEN_PREFIX = 'trl_';

export interface GeneratedRegistrationToken {
  /** Raw token — returned to the tenant admin exactly once, never persisted. */
  raw: string;
  /** SHA-256 hex digest of the raw token — the only persisted form. */
  tokenHash: string;
  /** Short display prefix for metadata lists (never sufficient to accept). */
  displayPrefix: string;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** 32-byte single-use link token (`trl_…`), stored only as a SHA-256 hash. */
export function generateRegistrationToken(): GeneratedRegistrationToken {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const body = toBase64Url(bytes);
  const raw = `${REGISTRATION_TOKEN_PREFIX}${body}`;
  return {
    raw,
    tokenHash: '', // filled by hashRegistrationToken (async) — kept out of the sync path
    displayPrefix: `${REGISTRATION_TOKEN_PREFIX}${body.slice(0, 8)}`,
  };
}

export async function hashRegistrationToken(raw: string): Promise<string> {
  return hashApiToken(raw);
}

/** True when a bearer/lookup value has the registration-token shape. */
export function isRegistrationToken(value: string | undefined | null): boolean {
  return (
    typeof value === 'string' &&
    value.startsWith(REGISTRATION_TOKEN_PREFIX) &&
    value.length > REGISTRATION_TOKEN_PREFIX.length + 8
  );
}

// ── Link creation input (tenant-admin act) ──────────────────────────────────

export interface LinkCreateInput {
  label?: unknown;
  sub_tenant_id?: unknown;
  tenant_roles?: unknown;
  max_registrations?: unknown;
  expires_at?: unknown;
  member_level?: unknown;
}

/**
 * Permission level of a registration link (Chunk 1.7 §2.2 / D37): the level
 * answers WHERE the accepted membership lives —
 *   'benutzer' → user_bound sub-workspace (SSO identity, no console),
 *   'team'     → workspace root scope (staff tier, console access).
 * The link's tenant_roles answer WHAT the identity may do.
 */
export type LinkMemberLevel = 'benutzer' | 'team';

export interface NormalizedLinkCreateInput {
  label: string;
  subTenantId: string | null;
  tenantRoles: string[];
  maxRegistrations: number | null;
  expiresAt: string | null;
  memberLevel: LinkMemberLevel;
}

/**
 * Validates a link-create payload. Returns a German error message, or null
 * when acceptable. Mode semantics (D15): `sub_tenant_id` present → fixed
 * mode; absent/null → per-registration mode (each acceptance creates a new
 * sub-tenant).
 */
export function validateLinkCreateInput(input: LinkCreateInput): { error: string } | { value: NormalizedLinkCreateInput } {
  const label = typeof input.label === 'string' ? input.label.trim() : '';
  if (!label || label.length > 100) {
    return { error: 'Ein Bezeichner mit maximal 100 Zeichen ist erforderlich.' };
  }

  let subTenantId: string | null = null;
  if (input.sub_tenant_id !== undefined && input.sub_tenant_id !== null) {
    if (typeof input.sub_tenant_id !== 'string' || !/^[0-9a-f-]{36}$/i.test(input.sub_tenant_id)) {
      return { error: 'sub_tenant_id muss eine UUID sein (leer = neuer Sub-Arbeitsbereich pro Registrierung).' };
    }
    subTenantId = input.sub_tenant_id;
  }

  const roles: string[] = [];
  if (Array.isArray(input.tenant_roles)) {
    for (const role of input.tenant_roles) {
      if (typeof role !== 'string' || !role.trim()) {
        return { error: 'tenant_roles muss eine Liste nicht-leerer Rollennamen sein.' };
      }
      const trimmed = role.trim();
      if (trimmed.toLowerCase() === 'tenant-admin') {
        return { error: 'Der Rollenname "tenant-admin" ist reserviert.' };
      }
      if (trimmed.length > 64 || !/^[a-zA-Z0-9_-]+$/.test(trimmed)) {
        return { error: 'Rollennamen dürfen 1–64 Zeichen (Buchstaben, Zahlen, "-", "_") enthalten.' };
      }
      if (!roles.includes(trimmed)) roles.push(trimmed);
    }
  }

  let maxRegistrations: number | null = null;
  if (input.max_registrations !== undefined && input.max_registrations !== null) {
    if (typeof input.max_registrations !== 'number' || !Number.isInteger(input.max_registrations) || input.max_registrations < 1) {
      return { error: 'max_registrations muss eine positive ganze Zahl sein.' };
    }
    maxRegistrations = input.max_registrations;
  }

  let expiresAt: string | null = null;
  if (input.expires_at !== undefined && input.expires_at !== null && input.expires_at !== '') {
    if (typeof input.expires_at !== 'string' || Number.isNaN(new Date(input.expires_at).getTime())) {
      return { error: 'expires_at muss ein gültiges Datum sein.' };
    }
    if (new Date(input.expires_at).getTime() <= Date.now()) {
      return { error: 'expires_at muss in der Zukunft liegen.' };
    }
    expiresAt = new Date(input.expires_at).toISOString();
  }

  // Permission level (D37). Default 'benutzer' = today's per-registration
  // behavior (legacy links without a level behave identically). A fixed
  // sub-tenant link can never confer workspace access — 'team' + sub_tenant_id
  // is rejected here AND by the DB check constraint (CI-43).
  let memberLevel: LinkMemberLevel = 'benutzer';
  if (input.member_level !== undefined && input.member_level !== null) {
    if (input.member_level !== 'benutzer' && input.member_level !== 'team') {
      return { error: 'member_level muss "benutzer" oder "team" sein.' };
    }
    if (input.member_level === 'team' && subTenantId) {
      return { error: 'Ein verknüpfter Sub-Arbeitsbereich kann nur als Benutzer-Zugang vergeben werden.' };
    }
    memberLevel = input.member_level;
  }

  return {
    value: {
      label,
      subTenantId,
      tenantRoles: roles,
      maxRegistrations,
      expiresAt,
      memberLevel,
    },
  };
}

// ── Acceptance input ─────────────────────────────────────────────────────────

export interface AcceptInput {
  token?: unknown;
  email?: unknown;
  username?: unknown;
  password?: unknown;
}

/**
 * Persona 2 / S2S (new-account) payload validation — identical rules to the
 * platform register path (K12). Persona 1 (existing session) needs only the
 * token.
 */
export function validateNewAccountAcceptInput(input: AcceptInput): string | null {
  if (typeof input.token !== 'string' || !isRegistrationToken(input.token)) {
    return 'Ungültiger Registrierungs-Link.';
  }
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

export function hasRegistrationToken(input: AcceptInput): boolean {
  return typeof input.token === 'string' && isRegistrationToken(input.token);
}

// ── Link state (pure classification used by lookup + accept) ─────────────────

export interface LinkStateInfo {
  active: boolean;
  reason: 'revoked' | 'expired' | 'exhausted' | null;
}

export function classifyLinkState(
  link: { status: string; expires_at: string | null; max_registrations: number | null; registration_count: number },
  now = Date.now(),
): LinkStateInfo {
  if (link.status !== 'active') return { active: false, reason: 'revoked' };
  if (link.expires_at && new Date(link.expires_at).getTime() <= now) return { active: false, reason: 'expired' };
  if (link.max_registrations !== null && link.registration_count >= link.max_registrations) {
    return { active: false, reason: 'exhausted' };
  }
  return { active: true, reason: null };
}

/** Remaining uses for display; null = unlimited. */
export function remainingUses(link: { max_registrations: number | null; registration_count: number }): number | null {
  if (link.max_registrations === null) return null;
  return Math.max(0, link.max_registrations - link.registration_count);
}

// ── Registration forms (plan: specs/plans/registration-forms-and-confirmation-mails.md) ──

/** Reserved names of the locked system blocks (immutable per DB schema guard). */
export const REGISTRATION_FORM_SYSTEM_FIELD_NAMES = [
  'registration_email',
  'registration_username',
  'registration_password',
] as const;

export type RegistrationSystemFieldName = (typeof REGISTRATION_FORM_SYSTEM_FIELD_NAMES)[number];

/** Initial schema for a freshly generated registration form (German labels). */
export function buildRegistrationFormSchema(): Record<string, unknown> {
  return {
    registration_email: { type: 'email', label: 'E-Mail', required: true, system: true },
    registration_username: { type: 'text', label: 'Benutzername', required: true, system: true },
    registration_password: { type: 'text', label: 'Passwort', required: true, system: true },
  };
}

/**
 * Strips the values that must never be persisted (K32): the password system
 * block feeds account creation only. Username/e-mail stay as review context.
 */
export function stripRegistrationSecretAnswers<T extends Record<string, unknown>>(
  normalized: T,
): Omit<T, 'registration_password'> {
  const { registration_password: _password, ...rest } = normalized;
  return rest;
}
