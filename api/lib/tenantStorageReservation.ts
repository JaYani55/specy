import { createSupabaseAdminClient, createSupabaseClient, type Env } from './supabase.ts';
import type { VerifiedAuthSession } from './auth.ts';
import { BindingValidationError, safeErrorMessage } from './bindingValidation.ts';
import type { TenantStorageScope } from './tenantStorageHooks.ts';

export interface TenantStorageReservation {
  id: string;
  generation: number;
  reservationKey: string;
  status: 'pending' | 'active';
  sizeBytes: number;
  sourceMountId: string;
  objectKey: string;
}

export interface ReserveTenantStorageObjectInput {
  reservationKey: string;
  tenantId: string;
  userId: string;
  scope: TenantStorageScope;
  sourceMountId: string;
  folderPath: string;
  objectKey: string;
  filename: string;
  contentType: string | null;
  sizeBytes: number;
  createdBy: string;
}

export interface StorageUsageObjectRow {
  source_mount_id: string;
  size_bytes: number;
  status: string;
}

const USAGE_PAGE_SIZE = 1000;
const MAX_USAGE_ROWS = 100_000;

/** Bounded pagination with an explicit overflow error, never silent truncation. */
export async function listStorageUsageObjects(
  env: Env,
  tenantId: string,
  sourceMountId?: string,
): Promise<StorageUsageObjectRow[]> {
  const admin = await createSupabaseAdminClient(env);
  const rows: StorageUsageObjectRow[] = [];
  for (let offset = 0; offset < MAX_USAGE_ROWS; offset += USAGE_PAGE_SIZE) {
    let query = admin.from('tenant_storage_objects')
      .select('source_mount_id, size_bytes, status')
      .eq('tenant_id', tenantId)
      .order('source_mount_id')
      .range(offset, offset + USAGE_PAGE_SIZE - 1);
    if (sourceMountId) query = query.eq('source_mount_id', sourceMountId);
    const { data, error } = await query;
    if (error) throw new BindingValidationError('Speicherobjekte konnten nicht geladen werden.', 500, 'storage_usage_read_failed');
    const page = (data ?? []) as StorageUsageObjectRow[];
    rows.push(...page);
    if (page.length < USAGE_PAGE_SIZE) return rows;
  }
  throw new BindingValidationError('Speicherusage ist zu groß für eine sichere Abfrage.', 409, 'storage_usage_truncated');
}

export interface WorkspaceStorageUsage {
  tenantId: string;
  tenantName: string;
  quotaBytes: number | null;
  usedBytes: number;
  remainingBytes: number | null;
  exceededBytes: number;
  isUnlimited: boolean;
  buckets: Array<{
    sourceMountId: string;
    usedBytes: number;
    objectCount: number;
    reservedBytes: number;
  }>;
}

function mapReservation(value: unknown): TenantStorageReservation {
  const row = (value ?? {}) as Record<string, unknown>;
  const id = String(row.id ?? '');
  const generation = Number(row.reservation_generation ?? 0);
  const reservationKey = String(row.reservation_key ?? '');
  if (!id || !Number.isSafeInteger(generation) || generation < 1 || !reservationKey) {
    throw new BindingValidationError('Speicherreservierung ist ungültig.', 502, 'storage_reservation_invalid');
  }
  return {
    id,
    generation,
    reservationKey,
    status: row.status === 'active' ? 'active' : 'pending',
    sizeBytes: Number(row.size_bytes ?? 0),
    sourceMountId: String(row.source_mount_id ?? ''),
    objectKey: String(row.object_key ?? ''),
  };
}

export async function reserveTenantStorageObject(
  env: Env,
  input: ReserveTenantStorageObjectInput,
): Promise<TenantStorageReservation> {
  if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 0) {
    throw new BindingValidationError('Ungültige Speichergröße.', 422, 'invalid_storage_size');
  }
  const admin = await createSupabaseAdminClient(env);
  const { data, error } = await admin.rpc('reserve_tenant_storage_object', {
    p_reservation_key: input.reservationKey,
    p_tenant_id: input.tenantId,
    p_user_id: input.userId,
    p_scope: input.scope,
    p_source_mount_id: input.sourceMountId,
    p_folder_path: input.folderPath,
    p_object_key: input.objectKey,
    p_filename: input.filename,
    p_content_type: input.contentType,
    p_size_bytes: input.sizeBytes,
    p_created_by: input.createdBy,
  });
  if (error) {
    throw new BindingValidationError(safeErrorMessage(error, 'Speicherplatz konnte nicht reserviert werden.'), 409, 'storage_quota_exceeded');
  }
  return mapReservation(data);
}

export async function finalizeTenantStorageReservation(
  env: Env,
  reservation: TenantStorageReservation,
  sizeBytes?: number,
): Promise<TenantStorageReservation> {
  const admin = await createSupabaseAdminClient(env);
  const { data, error } = await admin.rpc('finalize_tenant_storage_reservation', {
    p_object_id: reservation.id,
    p_generation: reservation.generation,
    p_size_bytes: sizeBytes ?? null,
  });
  if (error) throw new BindingValidationError('Speicherreservierung konnte nicht bestätigt werden.', 409, 'storage_finalize_failed');
  return mapReservation(data);
}

export async function releaseTenantStorageReservation(
  env: Env,
  reservation: TenantStorageReservation,
): Promise<void> {
  const admin = await createSupabaseAdminClient(env);
  const { error } = await admin.rpc('release_tenant_storage_reservation', {
    p_object_id: reservation.id,
    p_generation: reservation.generation,
  });
  if (error) throw new BindingValidationError('Speicherreservierung konnte nicht freigegeben werden.', 409, 'storage_release_failed');
}

/** Runs a vendor write with compensation on every failure path. */
export async function withTenantStorageReservation<T>(
  env: Env,
  input: ReserveTenantStorageObjectInput,
  write: (reservation: TenantStorageReservation) => Promise<T>,
  rollback: (reservation: TenantStorageReservation) => Promise<void>,
): Promise<T> {
  const reservation = await reserveTenantStorageObject(env, input);
  try {
    const result = await write(reservation);
    await finalizeTenantStorageReservation(env, reservation, reservation.sizeBytes);
    return result;
  } catch (error) {
    try {
      await rollback(reservation);
    } finally {
      await releaseTenantStorageReservation(env, reservation);
    }
    throw error;
  }
}

async function resolveUsageTenant(env: Env, auth: VerifiedAuthSession, requestedTenantId?: string | null) {
  if (!auth.userId) throw new BindingValidationError('Authentifizierung erforderlich.', 401, 'authentication_required');
  const client = await createSupabaseClient(env, auth.token);
  const { data, error } = await client.from('tenants')
    .select('id, name, slug, default_for_user_id')
    .order('name', { ascending: true });
  if (error) throw new BindingValidationError('Workspace konnte nicht geladen werden.', 500, 'tenant_read_failed');
  const tenants = (data ?? []) as Array<{ id: string; name: string; slug: string; default_for_user_id: string | null }>;
  const tenant = requestedTenantId
    ? tenants.find((candidate) => candidate.id === requestedTenantId)
    : tenants.find((candidate) => candidate.default_for_user_id === auth.userId) ?? tenants[0];
  if (!tenant) throw new BindingValidationError('Workspace nicht gefunden.', 404, 'tenant_not_found');
  const privileged = auth.isTenantAdmin || auth.roles.includes('support') || auth.roles.includes('super-admin');
  if (!privileged || (auth.tenantId && auth.tenantId !== tenant.id && !auth.roles.includes('super-admin'))) {
    throw new BindingValidationError('Workspace-Übersicht erfordert Administratorzugriff.', 403, 'storage_workspace_denied');
  }
  return tenant;
}

/** Shared workspace total and raw per-mount usage; providers enrich labels. */
export async function getWorkspaceStorageUsage(
  env: Env,
  auth: VerifiedAuthSession,
  requestedTenantId?: string | null,
): Promise<WorkspaceStorageUsage> {
  const tenant = await resolveUsageTenant(env, auth, requestedTenantId);
  const admin = await createSupabaseAdminClient(env);
  const [membersResult, allocationsResult, objects] = await Promise.all([
    admin.from('tenant_users').select('user_id').eq('tenant_id', tenant.id).eq('status', 'active').is('sub_tenant_id', null),
    admin.from('tenant_storage_allocations').select('user_id, quota_bytes, status, is_unlimited').eq('tenant_id', tenant.id),
    listStorageUsageObjects(env, tenant.id),
  ]);
  if (membersResult.error || allocationsResult.error) {
    throw new BindingValidationError('Speicherusage konnte nicht geladen werden.', 500, 'storage_usage_read_failed');
  }
  const memberIds = new Set((membersResult.data ?? []).map((row) => String(row.user_id)));
  const allocations = (allocationsResult.data ?? []).filter((row) =>
    row.status === 'active' && memberIds.has(String(row.user_id)));
  const quotaBytes = allocations.reduce((total, row) => total + Number(row.quota_bytes ?? 0), 0);
  const isUnlimited = allocations.length > 0 && allocations.every((row) => row.is_unlimited === true);
  const buckets = new Map<string, { sourceMountId: string; usedBytes: number; objectCount: number; reservedBytes: number }>();
  let usedBytes = 0;
  for (const row of objects) {
    const size = Number(row.size_bytes ?? 0);
    const sourceMountId = String(row.source_mount_id);
    const current = buckets.get(sourceMountId) ?? { sourceMountId, usedBytes: 0, objectCount: 0, reservedBytes: 0 };
    current.usedBytes += size;
    current.objectCount += 1;
    if (row.status === 'pending') current.reservedBytes += size;
    buckets.set(sourceMountId, current);
    usedBytes += size;
  }
  return {
    tenantId: tenant.id,
    tenantName: tenant.name,
    quotaBytes: isUnlimited ? null : quotaBytes,
    usedBytes,
    remainingBytes: isUnlimited ? null : Math.max(quotaBytes - usedBytes, 0),
    exceededBytes: isUnlimited ? 0 : Math.max(usedBytes - quotaBytes, 0),
    isUnlimited,
    buckets: [...buckets.values()].sort((left, right) => left.sourceMountId.localeCompare(right.sourceMountId)),
  };
}
