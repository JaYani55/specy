import { API_URL } from '@/lib/apiUrl';
import { supabase } from '@/lib/supabase';

interface ErrorResponse {
  error?: string;
}

export interface RuntimeManifestHook {
  target: string;
  provider: string;
  scope: string;
  kind: string;
  runtimeTiers: string[];
  contractVersion: string;
  contractSchema: Record<string, unknown> | null;
  requiredEntitlement: string | null;
  deprecatedSince: string | null;
  description: string;
}

export interface RuntimeManifestInstallation {
  installationId: string;
  provider: string;
  allowedRoles: string[];
  declaredSlots: string[];
  declaredActions: string[];
  slotConfig: Record<string, unknown>;
  dailyActionQuota: number | null;
}

export interface RuntimeManifest {
  hooks: RuntimeManifestHook[];
  installations: RuntimeManifestInstallation[];
}

export interface RuntimeActionResult {
  target: string;
  result: unknown;
}

async function parseError(res: Response): Promise<Error & { code?: string }> {
  const err = await res.json().catch(() => ({ error: 'Unknown error' })) as ErrorResponse & { code?: string };
  const error = new Error(err.error ?? `HTTP ${res.status}`) as Error & { code?: string };
  error.code = err.code;
  return error;
}

async function createAuthenticatedHeaders(base: Record<string, string> = {}): Promise<Record<string, string>> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  return token ? { ...base, Authorization: `Bearer ${token}` } : base;
}

const MANIFEST_CACHE_TTL_MS = 60_000;
let manifestCache: { value: RuntimeManifest; fetchedAt: number } | null = null;
let manifestInFlight: Promise<RuntimeManifest> | null = null;

/**
 * Tenant-safe runtime manifest (fail-closed): only wired runtime-tier hooks of
 * providers the tenant can see. Errors propagate — RuntimeSlot treats them as
 * "nothing to render".
 */
export async function getRuntimeManifest(force = false): Promise<RuntimeManifest> {
  if (!force && manifestCache && Date.now() - manifestCache.fetchedAt < MANIFEST_CACHE_TTL_MS) {
    return manifestCache.value;
  }
  if (!force && manifestInFlight) return manifestInFlight;

  manifestInFlight = (async () => {
    const res = await fetch(`${API_URL}/api/runtime-hooks/manifest`, {
      headers: await createAuthenticatedHeaders({ Accept: 'application/json' }),
    });
    if (!res.ok) throw await parseError(res);
    const manifest = await res.json() as RuntimeManifest;
    manifestCache = { value: manifest, fetchedAt: Date.now() };
    return manifest;
  })();

  try {
    return await manifestInFlight;
  } finally {
    manifestInFlight = null;
  }
}

/**
 * Invoke a Tier 1 action through the core runtime action router.
 * Boundary enforcement happens server-side; the router decides 403/404/429.
 */
export async function invokeRuntimeAction(installationId: string, target: string, input: Record<string, unknown>): Promise<RuntimeActionResult> {
  const res = await fetch(`${API_URL}/api/runtime-plugins/${encodeURIComponent(installationId)}/hook-action`, {
    method: 'POST',
    headers: await createAuthenticatedHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }),
    body: JSON.stringify({ target, input }),
  });
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as RuntimeActionResult;
}
