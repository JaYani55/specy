import type { VerifiedAuthSession } from './auth.ts';
import { BindingValidationError, safeErrorMessage } from './bindingValidation.ts';
import { authorizeCoreProject } from './projectAuthz.ts';
import { isUuid } from './projectIdentity.ts';
import { getProjectDetail } from './projectService.ts';
import { getRepositorySchemaExport } from './repositorySchemas.ts';
import { createSupabaseAdminClient, type Env } from './supabase.ts';
import { deleteSnapshotRow, purgeExpiredRepositorySnapshots } from './repositorySnapshotExpiry.ts';
import {
  buildRepositorySnapshotArchive,
  REPOSITORY_SNAPSHOT_PROTOCOL_VERSION,
  SNAPSHOT_TTL_MS,
  type RepositorySnapshotMetadata,
  type RepositorySnapshotSource,
} from './repositorySnapshotArchive.ts';

type SnapshotRow = Record<string, unknown>;

const INCLUDE_VALUES = new Set(['design', 'schemas', 'frontend']);

function fail(message: string, code: string, status = 422): never {
  throw new BindingValidationError(message, status, code);
}

function storageKey(tenantId: string, projectId: string, snapshotId: string): string {
  return `repository-snapshots/${tenantId}/${projectId}/${snapshotId}.zip`;
}

function metadataOf(row: SnapshotRow): RepositorySnapshotMetadata {
  const manifest = row.manifest;
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    fail('Snapshot-Metadaten sind ungültig.', 'snapshot_metadata_invalid', 500);
  }
  return manifest as RepositorySnapshotMetadata;
}

async function loadActiveSnapshot(env: Env, auth: VerifiedAuthSession, projectId: string, snapshotId: string) {
  if (!isUuid(projectId) || !isUuid(snapshotId)) fail('Ungültige Projekt- oder Snapshot-ID.', 'invalid_snapshot_id');
  const { project } = await authorizeCoreProject(env, auth, projectId, 'read');
  await purgeExpiredRepositorySnapshots(env);
  const admin = await createSupabaseAdminClient(env);
  const { data, error } = await admin.from('project_repository_snapshots')
    .select('*')
    .eq('id', snapshotId)
    .eq('project_id', projectId)
    .eq('tenant_id', project.tenant_id)
    .maybeSingle();
  if (error) throw new BindingValidationError(safeErrorMessage(error, 'Snapshot konnte nicht geladen werden.'), 500, 'snapshot_read_failed');
  if (!data) fail('Snapshot nicht gefunden.', 'snapshot_not_found', 404);
  const row = data as SnapshotRow;
  if (Date.parse(String(row.expires_at)) <= Date.now()) {
    await deleteSnapshotRow(env, admin, row);
    fail('Snapshot ist abgelaufen.', 'snapshot_expired', 404);
  }
  return { row, project };
}

function parseInclude(value: unknown): string[] {
  const include = value === undefined ? ['design', 'schemas', 'frontend'] : value;
  if (!Array.isArray(include) || include.length === 0 || include.some((entry) => typeof entry !== 'string' || !INCLUDE_VALUES.has(entry))) {
    fail('include enthält unbekannte Bereiche.', 'invalid_snapshot_include');
  }
  const selected = new Set(include as string[]);
  return ['design', 'schemas', 'frontend'].filter((entry) => selected.has(entry));
}

function booleanFlag(value: unknown, field: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') fail(`${field} muss ein boolescher Wert sein.`, 'invalid_snapshot_include');
  return value;
}

async function loadSource(
  env: Env,
  auth: VerifiedAuthSession,
  projectId: string,
  include: string[],
  includeCollections: boolean,
  includeObjects: boolean,
  snapshotId: string,
  createdAt: Date,
): Promise<RepositorySnapshotSource> {
  const detail = await getProjectDetail(env, auth, projectId);
  const project = detail.project;
  const admin = await createSupabaseAdminClient(env);
  const [schemaResult, pageResult, objectResult, bindingResult] = await Promise.all([
    admin.from('page_schemas')
      .select('id, api_slug, slug, definition_revision, tenant_id, project_id')
      .eq('project_id', projectId)
      .eq('tenant_id', project.tenantId)
      .order('api_slug')
      .limit(1001),
    includeCollections ? admin.from('pages')
      .select('id, slug, name, status, content, schema_id, tenant_id, project_id, content_version, updated_at')
      .eq('project_id', projectId)
      .eq('tenant_id', project.tenantId)
      .order('slug')
      .limit(5001) : Promise.resolve({ data: [], error: null }),
    includeObjects ? admin.from('objects')
      .select('id, name, slug, description, agent_description, object_type, schema, data, status, requires_auth, api_enabled, api_token_required, share_enabled, share_slug, tenant_id, project_id, version, updated_at')
      .eq('project_id', projectId)
      .eq('tenant_id', project.tenantId)
      .order('slug')
      .limit(5001) : Promise.resolve({ data: [], error: null }),
    admin.from('project_bindings')
      .select('id, handle, kind, provider_key, provider_resource_id, status')
      .eq('project_id', projectId)
      .eq('tenant_id', project.tenantId)
      .neq('status', 'detached')
      .order('handle')
      .limit(1001),
  ]);
  for (const result of [schemaResult, pageResult, objectResult, bindingResult]) {
    if (result.error) throw new BindingValidationError(safeErrorMessage(result.error, 'Snapshot-Inhalt konnte nicht geladen werden.'), 500, 'snapshot_source_failed');
  }
  const schemaRows = (schemaResult.data ?? []) as Array<Record<string, unknown>>;
  const pageRows = (pageResult.data ?? []) as Array<Record<string, unknown>>;
  const objectRows = (objectResult.data ?? []) as Array<Record<string, unknown>>;
  const bindingRows = (bindingResult.data ?? []) as Array<Record<string, unknown>>;
  if (schemaRows.length > 1000 || bindingRows.length > 1000) fail('Zu viele Schema- oder Binding-Einträge.', 'snapshot_source_too_large', 413);
  if (pageRows.length > 5000 || objectRows.length > 5000) fail('Zu viele Live-Content-Einträge.', 'snapshot_source_too_large', 413);

  const schemas = [];
  if (include.includes('schemas')) {
    for (const row of schemaRows) {
      const apiSlug = String(row.api_slug);
      schemas.push(await getRepositorySchemaExport(env, auth, apiSlug));
    }
  }
  const schemaSlugs = new Map(schemaRows.map((row) => [String(row.id), String(row.api_slug)]));
  const pages = pageRows.map((page) => {
    const apiSlug = schemaSlugs.get(String(page.schema_id));
    if (!apiSlug) fail('Eine Seite gehört nicht zum exportierten Projekt-Schema.', 'snapshot_content_scope_mismatch', 409);
    return { ...page, schema_api_slug: apiSlug };
  });
  const bindings = bindingRows.map((binding) => {
    if (typeof binding.provider_resource_id !== 'string' || !binding.provider_resource_id) {
      fail('Eine aktive Bindung ohne Ressourcen-ID kann nicht exportiert werden.', 'snapshot_binding_identity_missing', 409);
    }
    return {
      id: String(binding.id),
      handle: String(binding.handle),
      kind: String(binding.kind),
      providerKey: String(binding.provider_key),
      providerResourceId: String(binding.provider_resource_id),
    };
  });

  return {
    snapshotId,
    createdAt: createdAt.toISOString(),
    expiresAt: new Date(createdAt.getTime() + SNAPSHOT_TTL_MS).toISOString(),
    project: {
      id: project.id,
      tenantId: project.tenantId,
      slug: project.slug,
      name: project.name,
    },
    workspaceSlug: project.slug,
    schemas,
    pages,
    objects: objectRows,
    bindings,
    deployTargets: detail.resources.deployTargets.map((target) => ({
      id: target.id,
      publicTargetKey: target.deployTargetKey,
      isDefault: target.isDefault,
    })),
    include,
    includeCollections,
    includeObjects,
  };
}

export async function createRepositorySnapshot(
  env: Env,
  auth: VerifiedAuthSession,
  projectId: string,
  input: Record<string, unknown>,
): Promise<{ metadata: RepositorySnapshotMetadata; created: boolean }> {
  if (!isUuid(projectId)) fail('Ungültige Projekt-ID.', 'invalid_project_id');
  const idempotencyKey = typeof input.idempotencyKey === 'string' ? input.idempotencyKey : '';
  if (!isUuid(idempotencyKey)) fail('idempotencyKey muss eine UUID sein.', 'invalid_idempotency_key');
  const include = parseInclude(input.include);
  const includeCollections = booleanFlag(input.includeCollections, 'includeCollections');
  const includeObjects = booleanFlag(input.includeObjects, 'includeObjects');
  await authorizeCoreProject(env, auth, projectId, 'read');
  await purgeExpiredRepositorySnapshots(env);
  const admin = await createSupabaseAdminClient(env);
  const { data: existing, error: existingError } = await admin.from('project_repository_snapshots')
    .select('*')
    .eq('project_id', projectId)
    .eq('idempotency_key', idempotencyKey)
    .maybeSingle();
  if (existingError) throw new BindingValidationError(safeErrorMessage(existingError, 'Snapshot konnte nicht geladen werden.'), 500, 'snapshot_read_failed');
  if (existing) {
    const active = await loadActiveSnapshot(env, auth, projectId, String(existing.id));
    const metadata = metadataOf(active.row);
    if (metadata.includeCollections !== includeCollections || metadata.includeObjects !== includeObjects
      || JSON.stringify(metadata.include ?? ['design', 'schemas', 'frontend']) !== JSON.stringify(include)) {
      fail('Idempotency-Key wurde bereits mit anderen Snapshot-Optionen verwendet.', 'snapshot_idempotency_conflict', 409);
    }
    return { metadata, created: false };
  }

  const snapshotId = crypto.randomUUID();
  const createdAt = new Date();
  const source = await loadSource(env, auth, projectId, include, includeCollections, includeObjects, snapshotId, createdAt);
  const built = await buildRepositorySnapshotArchive(source);
  if (!env.MEDIA_BUCKET) fail('Core Media Bucket ist nicht konfiguriert.', 'media_bucket_missing', 409);
  const key = storageKey(source.project.tenantId, projectId, snapshotId);
  await env.MEDIA_BUCKET.put(key, built.archive, { httpMetadata: { contentType: 'application/zip' } });
  const { error: insertError } = await admin.from('project_repository_snapshots').insert({
    id: snapshotId,
    tenant_id: source.project.tenantId,
    project_id: projectId,
    created_by: auth.userId,
    idempotency_key: idempotencyKey,
    storage_key: key,
    protocol_version: REPOSITORY_SNAPSHOT_PROTOCOL_VERSION,
    include: include,
    include_collections: includeCollections,
    include_objects: includeObjects,
    manifest: built.metadata,
    file_count: built.metadata.fileCount,
    total_bytes: built.metadata.totalBytes,
    compressed_bytes: built.metadata.compressedBytes,
    content_hash: built.metadata.contentHash,
    created_at: built.metadata.createdAt,
    expires_at: built.metadata.expiresAt,
  });
  if (insertError) {
    await env.MEDIA_BUCKET.delete(key).catch(() => undefined);
    if (insertError.code === '23505') {
      const { data: raced } = await admin.from('project_repository_snapshots').select('*')
        .eq('project_id', projectId).eq('idempotency_key', idempotencyKey).maybeSingle();
      if (raced) {
        const active = await loadActiveSnapshot(env, auth, projectId, String(raced.id));
        const metadata = metadataOf(active.row);
        if (metadata.includeCollections !== includeCollections || metadata.includeObjects !== includeObjects
          || JSON.stringify(metadata.include ?? ['design', 'schemas', 'frontend']) !== JSON.stringify(include)) {
          fail('Idempotency-Key wurde bereits mit anderen Snapshot-Optionen verwendet.', 'snapshot_idempotency_conflict', 409);
        }
        return { metadata, created: false };
      }
    }
    throw new BindingValidationError(safeErrorMessage(insertError, 'Snapshot konnte nicht gespeichert werden.'), 500, 'snapshot_create_failed');
  }
  return { metadata: built.metadata, created: true };
}

export async function getRepositorySnapshot(
  env: Env,
  auth: VerifiedAuthSession,
  projectId: string,
  snapshotId: string,
): Promise<RepositorySnapshotMetadata> {
  const { row } = await loadActiveSnapshot(env, auth, projectId, snapshotId);
  return metadataOf(row);
}

export async function getRepositorySnapshotContent(
  env: Env,
  auth: VerifiedAuthSession,
  projectId: string,
  snapshotId: string,
): Promise<{ body: ArrayBuffer; metadata: RepositorySnapshotMetadata }> {
  const { row } = await loadActiveSnapshot(env, auth, projectId, snapshotId);
  const metadata = metadataOf(row);
  if (!env.MEDIA_BUCKET) fail('Core Media Bucket ist nicht konfiguriert.', 'media_bucket_missing', 409);
  const object = await env.MEDIA_BUCKET.get(String(row.storage_key));
  if (!object) fail('Snapshot-Inhalt nicht gefunden.', 'snapshot_content_not_found', 404);
  if (object.size !== metadata.compressedBytes) fail('Snapshot-Integrität fehlgeschlagen.', 'snapshot_integrity_mismatch', 409);
  return { body: await object.arrayBuffer(), metadata };
}
