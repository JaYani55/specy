import { z } from 'zod';
import type { VerifiedAuthSession } from './auth';
import { BINDING_KINDS, type BindingKind } from './bindingTypes.ts';

export function hasRootConsoleSession(
  auth: Pick<VerifiedAuthSession, 'legacyClaims' | 'audiences' | 'subTenantId'>,
): boolean {
  return !auth.legacyClaims && auth.audiences.includes('specy-console') && auth.subTenantId === null;
}

export class BindingValidationError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status = 422, code = 'invalid_binding') {
    super(message);
    this.name = 'BindingValidationError';
    this.status = status;
    this.code = code;
  }
}

const HANDLE_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const PROVIDER_KEY_RE = /^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9_.-]*$/;
const SENSITIVE_KEY_RE = /(token|secret|password|passwd|privatekey|apikey|authorization|credential|connectionstring|jwt|pem|encryptionkey)/i;
const PEM_RE = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i;
const CREDENTIAL_URL_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s@]+@/i;
const TOKEN_VALUE_RE = /\b(?:sk_live_[A-Za-z0-9]+|sbp_[A-Za-z0-9]+|spc_[A-Za-z0-9]+|ghp_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+|xoxb-[A-Za-z0-9-]+)\b/;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:/;
const VOLATILE_REVISION_RE = /last[_-]?synced|last[_-]?reconciled|updated[_-]?at|last[_-]?checked|last[_-]?verified|sync[_-]?generation|ready[_-]?generation|provider[_-]?evidence[_-]?generation/i;

/** Reject C0 controls and DEL without a control-character regex lint violation. */
function hasDisallowedControlCharacters(value: string, allowTextWhitespace = false): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const allowedWhitespace = allowTextWhitespace && (code === 0x09 || code === 0x0a || code === 0x0d);
    if ((code <= 0x1f && !allowedWhitespace) || code === 0x7f) return true;
  }
  return false;
}

export function assertProjectKey(value: unknown): string {
  if (typeof value !== 'string') throw new BindingValidationError('project_key ist erforderlich.');
  const key = value.trim();
  if (key.length < 1 || key.length > 128 || key !== value || hasDisallowedControlCharacters(key)) {
    throw new BindingValidationError('project_key muss 1–128 Zeichen ohne Steuerzeichen haben.');
  }
  return key;
}

export function assertHandle(value: unknown): string {
  if (typeof value !== 'string' || !HANDLE_RE.test(value)) {
    throw new BindingValidationError('Handle muss 1–64 Zeichen haben: ^[A-Z][A-Z0-9_]{0,63}$.');
  }
  return value;
}

export function assertProviderKey(value: unknown): string {
  if (typeof value !== 'string' || !PROVIDER_KEY_RE.test(value)) {
    throw new BindingValidationError('Ungültiger namespaced Provider-Schlüssel.');
  }
  return value;
}

export function assertProviderResourceId(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new BindingValidationError('provider_resource_id muss Text oder null sein.');
  const id = value.trim();
  if (id.length < 1 || id.length > 256 || id !== value || hasDisallowedControlCharacters(id)) {
    throw new BindingValidationError('provider_resource_id muss 1–256 Zeichen ohne Steuerzeichen haben.');
  }
  return id;
}

function hasSensitiveValue(value: string): boolean {
  return PEM_RE.test(value) || BEARER_RE.test(value) || CREDENTIAL_URL_RE.test(value) || TOKEN_VALUE_RE.test(value);
}

/**
 * Defense-in-depth behind each provider's strict Zod allowlist. No generic
 * blacklist can prove arbitrary JSON secret-free, so provider schemas remain
 * the primary boundary and API responses use separate DTO allowlists.
 */
export function assertNoSensitiveData(value: unknown, path = '$', depth = 0, budget = { nodes: 0 }): void {
  if (depth > 12 || budget.nodes > 5_000) {
    throw new BindingValidationError(`Ungültige Verschachtelung oder Datenmenge bei ${path}.`);
  }
  budget.nodes += 1;
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number') return;
  if (typeof value === 'string') {
    if (hasSensitiveValue(value)) throw new BindingValidationError(`Potenzielles Geheimnis bei ${path} abgelehnt.`);
    return;
  }
  if (typeof value === 'bigint' || typeof value === 'function' || typeof value === 'symbol') {
    throw new BindingValidationError(`Nicht unterstützter Wert bei ${path}.`);
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertNoSensitiveData(entry, `${path}[${index}]`, depth + 1, budget));
    return;
  }
  if (typeof value === 'object') {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(key.replace(/[^a-zA-Z0-9]/g, ''))) {
        throw new BindingValidationError(`Sensibler Schlüssel '${key}' bei ${path} abgelehnt.`);
      }
      assertNoSensitiveData(entry, `${path}.${key}`, depth + 1, budget);
    }
    return;
  }
  throw new BindingValidationError(`Nicht unterstützter Wert bei ${path}.`);
}

export function assertSafeText(value: unknown, field: string, maxLength = 500, allowEmpty = false): string {
  if (typeof value !== 'string') throw new BindingValidationError(`${field} muss Text sein.`);
  const text = value.trim();
  if ((!allowEmpty && text.length === 0) || text.length > maxLength || hasDisallowedControlCharacters(text, true)) {
    throw new BindingValidationError(`${field} ist leer, zu lang oder enthält Steuerzeichen.`);
  }
  if (hasSensitiveValue(text)) throw new BindingValidationError(`${field} enthält potenziell sensible Daten.`);
  return text;
}

export function safeErrorMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : fallback;
  try {
    return assertSafeText(message, 'Fehlermeldung', 500);
  } catch {
    return fallback;
  }
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new BindingValidationError('Nicht endliche Zahl im Artefakt.');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  throw new BindingValidationError('Artefakt enthält einen nicht serialisierbaren Wert.');
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function assertStableRevision(value: unknown): string {
  const revision = assertSafeText(value, 'revision', 512);
  if (ISO_TIMESTAMP_RE.test(revision) || VOLATILE_REVISION_RE.test(revision) || hasSensitiveValue(revision)) {
    throw new BindingValidationError('revision enthält volatile oder sensible Daten.');
  }
  return revision;
}

const manifestBindingSchema = z.object({
  kind: z.enum(['sql', 'kv', 'blob', 'secret', 'http_service', 'domain']),
  providerKey: z.string().regex(PROVIDER_KEY_RE),
}).strict();

export const specyBindingsManifestSchema = z.object({
  version: z.literal(1),
  bindings: z.record(z.string(), manifestBindingSchema),
}).strict();

export interface SpecyBindingsManifest {
  version: 1;
  bindings: Record<string, { kind: BindingKind; providerKey: string }>;
}

export function parseBindingsManifest(input: unknown): SpecyBindingsManifest {
  const parsed = specyBindingsManifestSchema.safeParse(input);
  if (!parsed.success) throw new BindingValidationError(`specy.bindings.json ist ungültig: ${parsed.error.issues[0]?.message ?? 'Unbekannter Fehler'}`);
  for (const handle of Object.keys(parsed.data.bindings)) assertHandle(handle);
  assertNoSensitiveData(parsed.data);
  return parsed.data as SpecyBindingsManifest;
}

/** Initial targets do not accept unmanaged binding arrays or secret stores. */
export function scrubBaseline(
  baseline: unknown,
  managedArrays: readonly string[] = ['d1_databases'],
): Record<string, unknown> {
  if (!baseline || typeof baseline !== 'object' || Array.isArray(baseline)) {
    throw new BindingValidationError('Wrangler-Baseline muss ein JSON-Objekt sein.');
  }
  const record = baseline as Record<string, unknown>;
  assertNoSensitiveData(record, 'baseline');
  if (Array.isArray(record.secrets_store_secrets) && record.secrets_store_secrets.length > 0) {
    throw new BindingValidationError('secrets_store_secrets ist in der initialen Baseline nicht erlaubt.');
  }
  for (const key of managedArrays) {
    const value = record[key];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.length !== 0) {
      throw new BindingValidationError(`${key} muss in der Baseline leer sein; kompilierte Bindings sind die einzige Quelle.`);
    }
  }
  return record;
}

export function normalizeArtifactPath(value: unknown): string {
  if (typeof value !== 'string') throw new BindingValidationError('Artefaktpfad muss Text sein.');
  const path = value.trim().replace(/\\/g, '/');
  const segments = path.split('/');
  if (!path || path.length > 512 || path.startsWith('/') || /^[a-zA-Z]:\//.test(path)
    || segments.some((segment) => !segment || segment === '.' || segment === '..')
    || hasDisallowedControlCharacters(path)) {
    throw new BindingValidationError(`Unsicherer Artefaktpfad: ${value}`);
  }
  return segments.join('/');
}

function clone<T>(value: T): T {
  return JSON.parse(canonicalJson(value)) as T;
}

function isBindingEntry(value: unknown): value is { binding: string; [key: string]: unknown } {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && typeof (value as { binding?: unknown }).binding === 'string');
}

function mergeBindingArrays(base: unknown[], patch: unknown[], path: string): unknown[] {
  if (!base.every(isBindingEntry) || !patch.every(isBindingEntry)) return clone(patch);
  const merged = new Map<string, unknown>();
  for (const entry of base) merged.set(entry.binding, clone(entry));
  const patchSeen = new Set<string>();
  for (const entry of patch) {
    if (patchSeen.has(entry.binding)) {
      throw new BindingValidationError(`Doppelter Binding-Handle '${entry.binding}' bei ${path}.`);
    }
    patchSeen.add(entry.binding);
    merged.set(entry.binding, clone(entry));
  }
  return [...merged.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([, entry]) => entry);
}

/** Deterministic structured merge; binding arrays merge by their handle. */
export function mergeWranglerPatch(
  baseline: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const merge = (base: unknown, overlay: unknown, path: string): unknown => {
    if (Array.isArray(overlay)) {
      return mergeBindingArrays(Array.isArray(base) ? base : [], overlay, path);
    }
    if (base && overlay && typeof base === 'object' && typeof overlay === 'object'
      && !Array.isArray(base) && !Array.isArray(overlay)) {
      const result: Record<string, unknown> = clone(base as Record<string, unknown>);
      for (const [key, value] of Object.entries(overlay as Record<string, unknown>)) {
        result[key] = merge(result[key], value, `${path}.${key}`);
      }
      return result;
    }
    return clone(overlay);
  };
  const merged = merge(baseline, patch, '$') as Record<string, unknown>;
  assertNoSensitiveData(merged, 'mergedWrangler');
  return merged;
}

/** Runs work with a linked abort signal and a hard timeout. */
export async function withBindingTimeout<T>(
  parent: AbortSignal | undefined,
  timeoutMs: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort(parent?.reason);
  if (parent?.aborted) abort();
  parent?.addEventListener('abort', abort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort(new Error('binding_timeout'));
      reject(new BindingValidationError('Die Anbieterprüfung hat das Zeitlimit überschritten.', 504, 'binding_timeout'));
    }, timeoutMs);
  });
  try {
    return await Promise.race([work(controller.signal), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
    parent?.removeEventListener('abort', abort);
  }
}

export function isBindingKind(value: unknown): value is BindingKind {
  return typeof value === 'string' && (BINDING_KINDS as readonly string[]).includes(value);
}
