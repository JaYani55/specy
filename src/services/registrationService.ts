import { supabase } from '../lib/supabase';
import { API_URL } from '@/lib/apiUrl';

// ─── Types ───────────────────────────────────────────────────────────

export interface RegisterStatus {
  enabled: boolean;
  requireEmailConfirmation: boolean;
}

export interface RegistrationAdminConfig extends RegisterStatus {
  originOverride: string;
  registrationUrl: string;
  /** Custom confirmation mail subject; null = built-in default. */
  confirmationSubject: string | null;
  /** Custom confirmation mail body; null = built-in default. */
  confirmationMessageHtml: string | null;
}

export interface RegisterPayload {
  email: string;
  username: string;
  password: string;
}

export interface RegisterResult {
  success: boolean;
  requiresEmailConfirmation: boolean;
}

// ─── Public surfaces (no authentication) ─────────────────────────────

/**
 * Flag probe for the SPA. The API stays the gate (K11) — this only decides
 * whether the entry point is rendered; a disabled flag still 404s at the API.
 */
export const fetchRegisterStatus = async (): Promise<RegisterStatus> => {
  const response = await fetch(`${API_URL}/api/auth/register-status`, {
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) {
    // Conservative default: treat the surface as disabled on any error.
    return { enabled: false, requireEmailConfirmation: true };
  }
  const data = await response.json();
  return {
    enabled: data?.enabled === true,
    requireEmailConfirmation: data?.requireEmailConfirmation !== false,
  };
};

export const registerAccount = async (payload: RegisterPayload): Promise<RegisterResult> => {
  const response = await fetch(`${API_URL}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(payload),
  });

  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const message = typeof data?.error === 'string' ? data.error : 'Registrierung fehlgeschlagen';
    const error = new Error(message) as Error & { status?: number };
    error.status = response.status;
    throw error;
  }

  return {
    success: data?.success === true,
    requiresEmailConfirmation: data?.requiresEmailConfirmation === true,
  };
};

// ─── Super-admin settings (VerwaltungAccounts "Registrierung" card) ──

const getAuthToken = async (): Promise<string | null> => {
  const { data } = await supabase.auth.getSession();
  return data.session?.access_token ?? null;
};

const buildApiHeaders = async (): Promise<HeadersInit> => {
  const token = await getAuthToken();
  return token
    ? { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' }
    : { 'Content-Type': 'application/json', Accept: 'application/json' };
};

export const fetchRegistrationConfig = async (): Promise<RegistrationAdminConfig> => {
  const response = await fetch(`${API_URL}/api/config/registration`, {
    headers: await buildApiHeaders(),
  });
  if (!response.ok) {
    throw new Error('Registrierungseinstellungen konnten nicht geladen werden');
  }
  const data = await response.json();
  return {
    enabled: data?.registration?.enabled === true,
    requireEmailConfirmation: data?.registration?.requireEmailConfirmation !== false,
    originOverride: typeof data?.registration?.originOverride === 'string' ? data.registration.originOverride : '',
    registrationUrl: typeof data?.registration?.registrationUrl === 'string' ? data.registration.registrationUrl : '',
    confirmationSubject: typeof data?.registration?.confirmationSubject === 'string' && data.registration.confirmationSubject
      ? data.registration.confirmationSubject
      : null,
    confirmationMessageHtml: typeof data?.registration?.confirmationMessageHtml === 'string' && data.registration.confirmationMessageHtml
      ? data.registration.confirmationMessageHtml
      : null,
  };
};

export const updateRegistrationConfig = async (
  payload: Partial<Pick<RegistrationAdminConfig, 'enabled' | 'requireEmailConfirmation' | 'originOverride' | 'confirmationSubject' | 'confirmationMessageHtml'>>,
): Promise<RegistrationAdminConfig> => {
  const response = await fetch(`${API_URL}/api/config/registration`, {
    method: 'PUT',
    headers: await buildApiHeaders(),
    body: JSON.stringify(payload),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const message = typeof data?.error === 'string' ? data.error : 'Registrierungseinstellungen konnten nicht gespeichert werden';
    throw new Error(message);
  }
  return {
    enabled: data?.registration?.enabled === true,
    requireEmailConfirmation: data?.registration?.requireEmailConfirmation !== false,
    originOverride: typeof data?.registration?.originOverride === 'string' ? data.registration.originOverride : '',
    registrationUrl: typeof data?.registration?.registrationUrl === 'string' ? data.registration.registrationUrl : '',
    confirmationSubject: typeof data?.registration?.confirmationSubject === 'string' && data.registration.confirmationSubject
      ? data.registration.confirmationSubject
      : null,
    confirmationMessageHtml: typeof data?.registration?.confirmationMessageHtml === 'string' && data.registration.confirmationMessageHtml
      ? data.registration.confirmationMessageHtml
      : null,
  };
};
