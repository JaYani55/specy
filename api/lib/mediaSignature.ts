import type { Env } from './supabase.ts';

function toBase64Url(value: Uint8Array | ArrayBuffer): string {
  return Buffer.from(value instanceof Uint8Array ? value : new Uint8Array(value))
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function fromBase64Url(value: string): Uint8Array {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
  return new Uint8Array(Buffer.from(padded, 'base64'));
}

async function importMediaSigningKey(secret: string) {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

function buildMediaSignaturePayload(path: string, sourceId?: string | null): string {
  return `media:${sourceId || 'primary'}:${path}`;
}

export function buildWorkerMediaFileUrl(requestUrl: string, path: string, sourceId?: string | null): string {
  const url = new URL('/api/media/file', requestUrl);
  if (path) url.searchParams.set('path', path);
  if (sourceId) url.searchParams.set('source', sourceId);
  return url.toString();
}

export async function buildSignedWorkerMediaFileUrl(
  env: Env,
  requestUrl: string,
  path: string,
  sourceId?: string | null,
): Promise<string> {
  const url = new URL(buildWorkerMediaFileUrl(requestUrl, path, sourceId));
  if (!env.SECRETS_ENCRYPTION_KEY) return url.toString();
  const key = await importMediaSigningKey(env.SECRETS_ENCRYPTION_KEY);
  const payload = new TextEncoder().encode(buildMediaSignaturePayload(path, sourceId));
  const signature = await crypto.subtle.sign('HMAC', key, payload);
  url.searchParams.set('sig', toBase64Url(signature));
  return url.toString();
}

export async function verifySignedWorkerMediaFileUrl(
  env: Env,
  path: string,
  signature: string | null | undefined,
  sourceId?: string | null,
  allowLegacy = false,
): Promise<boolean> {
  if (!env.SECRETS_ENCRYPTION_KEY || !signature) return false;
  try {
    const key = await importMediaSigningKey(env.SECRETS_ENCRYPTION_KEY);
    const payload = new TextEncoder().encode(buildMediaSignaturePayload(path, sourceId));
    if (await crypto.subtle.verify('HMAC', key, fromBase64Url(signature), payload)) return true;
    if (!allowLegacy) return false;
    const legacyPayload = new TextEncoder().encode(`media:${path}`);
    return await crypto.subtle.verify('HMAC', key, fromBase64Url(signature), legacyPayload);
  } catch {
    return false;
  }
}
