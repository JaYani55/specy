import { zipSync } from 'fflate';
import { BindingValidationError, canonicalJson, sha256Hex } from './bindingValidation.ts';

export const REPOSITORY_SNAPSHOT_PROTOCOL_VERSION = 1;
export const SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000;
export const SNAPSHOT_LIMITS = {
  totalRequestBytes: 40 * 1024 * 1024,
  compressedBytes: 16 * 1024 * 1024,
  uncompressedBytes: 32 * 1024 * 1024,
  fileBytes: 8 * 1024 * 1024,
  entries: 5000,
  compressionRatio: 20,
  metadataBytes: 1024 * 1024,
} as const;

export interface RepositorySnapshotSource {
  snapshotId: string;
  createdAt: string;
  expiresAt: string;
  project: { id: string; tenantId: string; slug: string; name: string };
  workspaceSlug?: string;
  schemas: Array<Record<string, unknown>>;
  pages?: Array<Record<string, unknown>>;
  objects?: Array<Record<string, unknown>>;
  bindings: Array<{
    id?: string;
    handle: string;
    kind: string;
    providerKey: string;
    providerResourceId: string;
  }>;
  deployTargets: Array<{ id?: string; publicTargetKey?: string; deployTargetKey?: string; isDefault?: boolean }>;
  include?: string[];
  includeCollections: boolean;
  includeObjects: boolean;
}

export interface RepositorySnapshotFileMetadata {
  path: string;
  sha256: string;
  bytes: number;
}

export interface RepositorySnapshotMetadata {
  repositoryProtocolVersion: number;
  snapshotId: string;
  projectId: string;
  tenantId: string;
  createdAt: string;
  expiresAt: string;
  includeCollections: boolean;
  includeObjects: boolean;
  files: RepositorySnapshotFileMetadata[];
  fileCount: number;
  totalBytes: number;
  compressedBytes: number;
  contentHash: string;
  include: string[];
  versions: Record<string, number>;
}

export interface BuiltRepositorySnapshot {
  archive: Uint8Array;
  metadata: RepositorySnapshotMetadata;
  environmentMapping: Record<string, unknown>;
}

function fail(message: string, code: string, status = 422): never {
  throw new BindingValidationError(message, status, code);
}

function text(value: unknown): Uint8Array {
  return new TextEncoder().encode(typeof value === 'string' ? value : canonicalJson(value));
}

export function safeSnapshotSegment(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) || value === '.' || value === '..') {
    fail(`${field} enthält einen unsicheren Slug.`, 'unsafe_snapshot_slug');
  }
  return value;
}

export function safeSnapshotPath(value: unknown): string {
  if (typeof value !== 'string' || !value || value.includes('\\') || value.includes('\0') || value.startsWith('/') || /^[A-Za-z]:/.test(value)) {
    fail('Ungültiger Snapshot-Pfad.', 'unsafe_snapshot_path');
  }
  const parts = value.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) fail('Ungültiger Snapshot-Pfad.', 'unsafe_snapshot_path');
  return value;
}

const SENSITIVE_KEY = /^(?:access_?token|refresh_?token|id_?token|secret|secret_?name|revalidation_?secret|password|passwd|authorization|api_?key|registration_?code|client_?secret|private_?key|credentials?)$/i;
const TOKEN_VALUE = /\b(?:spc|fpt|trl)_[A-Za-z0-9_-]{16,}\b|(?:https?|wss?):\/\/[^\s/@]+:[^\s/@]+@/i;

export function assertSnapshotPayloadSafe(value: unknown, path = '$'): void {
  if (typeof value === 'string') {
    if (TOKEN_VALUE.test(value)) fail(`Geheimer Wert in ${path} erkannt.`, 'snapshot_secret_canary');
    return;
  }
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertSnapshotPayloadSafe(entry, `${path}[${index}]`));
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (SENSITIVE_KEY.test(key) && entry !== null && entry !== undefined && entry !== false && entry !== '') {
      fail(`Sensibler Schlüssel in ${path}.${key} erkannt.`, 'snapshot_secret_canary');
    }
    assertSnapshotPayloadSafe(entry, `${path}.${key}`);
  }
}

function mapSpec(value: unknown, isMain = false, sortOrder = 0) {
  if (!value || typeof value !== 'object') return null;
  const spec = value as Record<string, unknown>;
  return {
    slug: spec.slug,
    name: spec.name,
    description: spec.description ?? null,
    status: spec.status,
    isPublic: spec.isPublic ?? spec.is_public ?? false,
    llmInstructions: spec.llmInstructions ?? spec.llm_instructions ?? null,
    definition: spec.definition ?? {},
    tags: Array.isArray(spec.tags) ? spec.tags : [],
    isMain: spec.isMain ?? spec.is_main ?? isMain,
    sortOrder: Number(spec.sortOrder ?? spec.sort_order ?? sortOrder),
  };
}

function trackedSchema(input: Record<string, unknown>) {
  const exported = (input.export && typeof input.export === 'object' ? input.export : input) as Record<string, unknown>;
  const schema = (exported.schema ?? {}) as Record<string, unknown>;
  const attached = (exported.attachedSpecs ?? {}) as Record<string, unknown>;
  const frontend = (exported.frontend ?? {}) as Record<string, unknown>;
  const revalidation = (frontend.revalidation ?? {}) as Record<string, unknown>;
  const targets = Array.isArray(frontend.targets) ? frontend.targets : [];
  return {
    apiSlug: schema.apiSlug,
    schemaSlug: schema.schemaSlug,
    name: schema.name,
    description: schema.description ?? null,
    definition: schema.definition ?? {},
    llmInstructions: schema.llmInstructions ?? null,
    contentScope: schema.contentScope ?? 'page-collection',
    pageTarget: schema.pageTarget ?? null,
    entityKind: schema.entityKind ?? 'page',
    editorConfig: schema.editorConfig ?? {},
    integrationRequirements: schema.integrationRequirements ?? {},
    slugStructure: schema.slugStructure ?? '/:slug',
    attachedSpecs: {
      mainSpec: mapSpec(attached.mainSpec, true, 0),
      additionalSpecs: Array.isArray(attached.additionalSpecs)
        ? attached.additionalSpecs.map((spec, index) => mapSpec(spec, false, index + 1)).filter(Boolean)
        : [],
    },
    frontend: {
      url: frontend.url ?? null,
      targets: targets.map((target) => {
        const row = target as Record<string, unknown>;
        return {
          targetKey: row.targetKey ?? row.target_key,
          kind: row.kind,
          hostPath: row.hostPath ?? row.host_path,
          placementKey: row.placementKey ?? row.placement_key ?? null,
          supportsPreview: row.supportsPreview ?? row.supports_preview ?? false,
          isPrimary: row.isPrimary ?? row.is_primary ?? false,
          sortOrder: Number(row.sortOrder ?? row.sort_order ?? 0),
          enabled: row.enabled ?? true,
        };
      }),
      revalidation: { endpoint: revalidation.endpoint ?? null },
    },
  };
}

function environmentIds(source: RepositorySnapshotSource): Set<string> {
  const ids = new Set<string>([source.project.id, source.project.tenantId]);
  const add = (value: unknown) => {
    if (typeof value === 'string' && value) ids.add(value);
  };
  for (const binding of source.bindings) {
    add(binding.id);
    add(binding.providerResourceId);
  }
  for (const target of source.deployTargets) add(target.id);
  for (const input of source.schemas) {
    const exported = (input.export && typeof input.export === 'object' ? input.export : input) as Record<string, unknown>;
    add(exported.projectId);
    add(exported.tenantId);
    const schema = (exported.schema ?? {}) as Record<string, unknown>;
    add(schema.id);
    const attached = (exported.attachedSpecs ?? {}) as Record<string, unknown>;
    for (const spec of [attached.mainSpec, ...(Array.isArray(attached.additionalSpecs) ? attached.additionalSpecs : [])]) {
      if (spec && typeof spec === 'object') add((spec as Record<string, unknown>).id);
    }
    const frontend = (exported.frontend ?? {}) as Record<string, unknown>;
    if (Array.isArray(frontend.targets)) {
      for (const target of frontend.targets) {
        if (target && typeof target === 'object') {
          add((target as Record<string, unknown>).id);
          add((target as Record<string, unknown>).schema_id);
          add((target as Record<string, unknown>).tenant_id);
        }
      }
    }
  }
  for (const row of [...(source.pages ?? []), ...(source.objects ?? [])]) {
    for (const key of ['id', 'tenant_id', 'project_id', 'schema_id']) add(row[key]);
  }
  return ids;
}

function assertTrackedText(content: string, path: string, ids: Set<string>): void {
  for (const id of ids) {
    if (content.includes(id)) fail(`Umgebungs-ID in tracked Datei ${path} erkannt.`, 'snapshot_environment_leak', 409);
  }
}

/** Builds a deterministic, bounded archive. No compile receipt or deploy artifact is produced. */
export async function buildRepositorySnapshotArchive(source: RepositorySnapshotSource): Promise<BuiltRepositorySnapshot> {
  safeSnapshotSegment(source.snapshotId, 'snapshotId');
  const projectSlug = safeSnapshotSegment(source.project.slug, 'project.slug');
  const include = new Set(source.include ?? ['design', 'schemas', 'frontend']);
  if (Date.parse(source.expiresAt) <= Date.parse(source.createdAt)) fail('Snapshot-Ablauf muss nach der Erstellung liegen.', 'invalid_snapshot_expiry');
  const files = new Map<string, Uint8Array>();
  const knownEnvironmentIds = environmentIds(source);
  const add = (path: string, value: unknown, tracked = true) => {
    const safePath = safeSnapshotPath(path);
    if (files.has(safePath)) fail(`Doppelter Snapshot-Pfad: ${safePath}.`, 'snapshot_duplicate_path', 409);
    const content = text(value);
    if (content.byteLength > SNAPSHOT_LIMITS.fileBytes) fail(`Datei zu groß: ${safePath}.`, 'snapshot_file_too_large', 413);
    assertSnapshotPayloadSafe(value, safePath);
    if (tracked) assertTrackedText(typeof value === 'string' ? value : canonicalJson(value), safePath, knownEnvironmentIds);
    files.set(safePath, content);
    if (files.size > SNAPSHOT_LIMITS.entries) fail('Zu viele Snapshot-Dateien.', 'snapshot_too_many_entries', 413);
  };

  const projectPath = `projects/${projectSlug}/project.json`;
  if (include.has('design')) {
    add('specy.json', {
      manifestVersion: 1,
      repositoryProtocolVersion: REPOSITORY_SNAPSHOT_PROTOCOL_VERSION,
      workspaceSlug: source.workspaceSlug ?? projectSlug,
      projects: [{ slug: projectSlug, path: projectPath }],
      templates: [],
    });
  }
  const bindingRequirements = source.bindings.map((binding) => ({
    handle: safeSnapshotSegment(binding.handle, 'binding.handle'),
    kind: binding.kind,
    providerKey: binding.providerKey,
    required: true,
  }));
  const deployTargetRequirements = source.deployTargets.map((target) => ({
    publicTargetKey: safeSnapshotSegment(target.publicTargetKey ?? target.deployTargetKey, 'deployTarget.publicTargetKey'),
    isDefault: target.isDefault === true,
  }));

  const schemaReferences: Array<Record<string, unknown>> = [];
  const collectionReferences: Array<Record<string, unknown>> = [];
  const objectReferences: Array<Record<string, unknown>> = [];
  const revisions: Record<string, number> = {};
  const contentIds: Record<string, string> = {};

  for (const input of include.has('schemas') ? source.schemas : []) {
    const exported = (input.export && typeof input.export === 'object' ? input.export : input) as Record<string, unknown>;
    const rawSchema = (exported.schema ?? {}) as Record<string, unknown>;
    const apiSlug = safeSnapshotSegment(rawSchema.apiSlug, 'schema.apiSlug');
    const path = `projects/${projectSlug}/schemas/${apiSlug}/schema.json`;
    const tracked = trackedSchema(exported) as Record<string, unknown>;
    if (!include.has('frontend')) delete tracked.frontend;
    add(path, tracked);
    schemaReferences.push({ apiSlug, path: `schemas/${apiSlug}/schema.json` });
    const revision = Number(rawSchema.definitionRevision);
    if (Number.isSafeInteger(revision) && revision > 0) revisions[`schema:${apiSlug}`] = revision;
    if (typeof rawSchema.id === 'string') contentIds[`schema:${apiSlug}`] = rawSchema.id;
  }

  if (source.includeCollections) {
    for (const page of source.pages ?? []) {
      const schemaSlug = safeSnapshotSegment(page.schema_api_slug ?? page.schemaApiSlug, 'page.schemaApiSlug');
      const pageSlug = safeSnapshotSegment(page.slug, 'page.slug');
      const path = `projects/${projectSlug}/collections/${schemaSlug}/${pageSlug}.json`;
      add(path, {
        pageSlug,
        schemaApiSlug: schemaSlug,
        name: page.name,
        status: page.status,
        content: page.content ?? {},
      });
      collectionReferences.push({ apiSlug: schemaSlug, pageSlug, path: `collections/${schemaSlug}/${pageSlug}.json` });
      const version = Number(page.content_version ?? page.contentVersion);
      if (Number.isSafeInteger(version) && version >= 0) revisions[`page:${String(page.id)}`] = version;
      if (typeof page.id === 'string') contentIds[`page:${schemaSlug}:${pageSlug}`] = page.id;
    }
  }

  if (source.includeObjects) {
    for (const object of source.objects ?? []) {
      const objectSlug = safeSnapshotSegment(object.slug, 'object.slug');
      const path = `projects/${projectSlug}/objects/${objectSlug}.json`;
      add(path, {
        objectSlug,
        name: object.name,
        description: object.description ?? null,
        agentDescription: object.agent_description ?? object.agentDescription ?? null,
        objectType: object.object_type ?? object.objectType ?? 'json',
        schema: object.schema ?? {},
        data: object.data ?? {},
        status: object.status,
        requiresAuth: object.requires_auth ?? object.requiresAuth ?? false,
        apiEnabled: object.api_enabled ?? object.apiEnabled ?? true,
        apiTokenRequired: object.api_token_required ?? object.apiTokenRequired ?? false,
        shareEnabled: object.share_enabled ?? object.shareEnabled ?? false,
        shareSlug: object.share_slug ?? object.shareSlug ?? null,
      });
      objectReferences.push({ objectSlug, path: `objects/${objectSlug}.json` });
      const version = Number(object.version);
      if (Number.isSafeInteger(version) && version >= 0) revisions[`object:${String(object.id)}`] = version;
      if (typeof object.id === 'string') contentIds[`object:${objectSlug}`] = object.id;
    }
  }

  if (include.has('design')) {
    add(projectPath, {
      projectSlug,
      displayName: source.project.name,
      bindingRequirements,
      deployTargetRequirements,
      schemas: schemaReferences,
      collections: collectionReferences,
      objects: objectReferences,
    });
  }

  const environmentMapping = {
    repositoryProtocolVersion: REPOSITORY_SNAPSHOT_PROTOCOL_VERSION,
    snapshotId: source.snapshotId,
    projectId: source.project.id,
    tenantId: source.project.tenantId,
    workspaceId: source.project.tenantId,
    activeProjectSlug: projectSlug,
    resourceBindings: Object.fromEntries(source.bindings.map((binding) => [binding.handle, {
      providerResourceId: binding.providerResourceId,
      providerKey: binding.providerKey,
    }])),
    revisions,
    contentIds,
  };
  add('environment.mapping.json', environmentMapping, false);

  const fileMetadata: RepositorySnapshotFileMetadata[] = [];
  for (const [path, content] of files) {
    fileMetadata.push({ path, sha256: await sha256Hex(new TextDecoder().decode(content)), bytes: content.byteLength });
  }
  fileMetadata.sort((left, right) => left.path.localeCompare(right.path));
  const contentHash = await sha256Hex(canonicalJson(fileMetadata));
  const manifest = {
    repositoryProtocolVersion: REPOSITORY_SNAPSHOT_PROTOCOL_VERSION,
    snapshotId: source.snapshotId,
    createdAt: source.createdAt,
    expiresAt: source.expiresAt,
    include: [...include],
    includeCollections: source.includeCollections,
    includeObjects: source.includeObjects,
    files: fileMetadata,
    contentHash,
    versions: revisions,
  };
  const manifestBytes = text(manifest);
  if (manifestBytes.byteLength > SNAPSHOT_LIMITS.metadataBytes) fail('Snapshot-Metadaten sind zu groß.', 'snapshot_metadata_too_large', 413);
  files.set('manifest.json', manifestBytes);

  const uncompressedBytes = [...files.values()].reduce((total, content) => total + content.byteLength, 0);
  if (uncompressedBytes > SNAPSHOT_LIMITS.uncompressedBytes) fail('Snapshot ist unverpackt zu groß.', 'snapshot_uncompressed_too_large', 413);
  const archive = zipSync(Object.fromEntries(files), { level: 6 });
  if (archive.byteLength > SNAPSHOT_LIMITS.compressedBytes) fail('Snapshot-Archiv ist zu groß.', 'snapshot_compressed_too_large', 413);
  if (archive.byteLength + manifestBytes.byteLength > SNAPSHOT_LIMITS.totalRequestBytes) fail('Snapshot-Anfrage ist zu groß.', 'snapshot_request_too_large', 413);
  if (uncompressedBytes > 1024 && uncompressedBytes / Math.max(1, archive.byteLength) > SNAPSHOT_LIMITS.compressionRatio) {
    fail('Snapshot-Kompressionsverhältnis ist unzulässig.', 'snapshot_compression_ratio', 413);
  }

  return {
    archive,
    environmentMapping,
    metadata: {
      repositoryProtocolVersion: REPOSITORY_SNAPSHOT_PROTOCOL_VERSION,
      snapshotId: source.snapshotId,
      projectId: source.project.id,
      tenantId: source.project.tenantId,
      createdAt: source.createdAt,
      expiresAt: source.expiresAt,
      include: [...include],
      includeCollections: source.includeCollections,
      includeObjects: source.includeObjects,
      files: fileMetadata,
      fileCount: fileMetadata.length,
      totalBytes: uncompressedBytes,
      compressedBytes: archive.byteLength,
      contentHash,
      versions: revisions,
    },
  };
}
