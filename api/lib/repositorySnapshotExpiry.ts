import { BindingValidationError, safeErrorMessage } from './bindingValidation.ts';
import { createSupabaseAdminClient, type Env } from './supabase.ts';

type AdminClient = Awaited<ReturnType<typeof createSupabaseAdminClient>>;
type SnapshotRow = Record<string, unknown>;

function fail(message: string, code: string, status = 422): never {
  throw new BindingValidationError(message, status, code);
}

export async function deleteSnapshotRow(env: Env, admin: AdminClient, row: SnapshotRow): Promise<void> {
  if (!env.MEDIA_BUCKET) fail('Core Media Bucket ist nicht konfiguriert.', 'media_bucket_missing', 409);
  await env.MEDIA_BUCKET.delete(String(row.storage_key));
  const { error } = await admin.from('project_repository_snapshots').delete().eq('id', String(row.id));
  if (error) throw new BindingValidationError(safeErrorMessage(error, 'Snapshot-Metadaten konnten nicht gelöscht werden.'), 500, 'snapshot_delete_failed');
}

/** Deletes R2 content first; failures leave the row available for a later retry. */
export async function purgeExpiredRepositorySnapshots(
  env: Env,
  now = new Date(),
  adminOverride?: AdminClient,
): Promise<number> {
  const admin = adminOverride ?? await createSupabaseAdminClient(env);
  const { data, error } = await admin.from('project_repository_snapshots')
    .select('id, storage_key, expires_at')
    .lte('expires_at', now.toISOString())
    .order('expires_at', { ascending: true })
    .limit(100);
  if (error) throw new BindingValidationError(safeErrorMessage(error, 'Abgelaufene Snapshots konnten nicht geladen werden.'), 500, 'snapshot_purge_failed');
  let purged = 0;
  for (const row of (data ?? []) as SnapshotRow[]) {
    await deleteSnapshotRow(env, admin, row);
    purged += 1;
  }
  return purged;
}
