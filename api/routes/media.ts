/**
 * /api/media — Storage provider abstraction layer
 *
 * Supports multiple providers:
 *   • "supabase" (default primary) — proxies to Supabase Storage
 *   • "r2"                         — uses the native MEDIA_BUCKET R2 binding
 *   • "s3"                         — S3-compatible extra sources (aws4fetch)
 *
 * Endpoints:
 *   GET  /config            → { provider, bucket, configured, publicUrlConfigured? }
 *   GET  /sources           → { sources: MediaSourceInfo[] }
 *   GET  /list?path=&source=&scope=  → { items: MediaItem[] }        (scope: media|files, default: media)
 *   POST /upload?source=&scope=     → { url, path }   (multipart/form-data: file, path?, scope?)
 *   DELETE /file?path=&source=&scope= → { success: true }
 */

import { AwsClient } from 'aws4fetch';
import { Hono } from 'hono';
import { getOptionalAuthSession, requireAuthSession, type VerifiedAuthSession } from '../lib/auth';
import {
  buildMediaMountUrl,
  buildSignedWorkerMediaFileUrl,
  ensureSupabaseStorageBucket,
  resolveAllMediaSourceMounts,
  resolvePrimaryMediaConfig,
  verifySignedWorkerMediaFileUrl,
  type ResolvedMediaSourceMount,
} from '../lib/mediaStorage';
import { buildS3SecretName, getManagedSecretValue } from '../lib/managedSecrets';
import {
  assertTenantStorageAccess,
  assertTenantStorageQuota,
  buildTenantStorageObjectKey,
  deleteTenantStorageObject,
  ensureTenantStorageSummary,
  filterTenantStorageSources,
  getManagedTenantStorageObjectByKey,
  getTenantStorageObjectByKey,
  isManagedTenantStorageObject,
  isManagedTenantStorageObjectInScope,
  listTenantStorageItems,
  normalizeTenantStorageFolderPath,
  registerTenantStorageObject,
} from '../lib/tenantStorageMgt';
import { Env, createSupabaseClient, createSupabaseAdminClient } from '../lib/supabase';
import { getMediaSourceMounts, type ExtraMediaSource, type MediaSourceMount } from '../lib/systemConfig';
import { BindingValidationError } from '../lib/bindingValidation.ts';
import { parseTenantStorageScope, type TenantStorageScope } from '../lib/tenantStorageHooks';
import {
  getWorkspaceStorageUsage,
  withTenantStorageReservation,
} from '../lib/tenantStorageReservation.ts';
import { asStorageMountLabel, resolveTenantStorageMount } from '../lib/tenantStorageMount.ts';

const INVALID_SCOPE_ERROR = 'Invalid "scope" — expected "media" or "files".';

// File operations (list files, upload, delete) use the publishable key — bucket
// policies govern access so no service key is needed for those.
// Bucket management (listBuckets / createBucket) is admin-only and requires the
// service key via createSupabaseAdminClient.
const createStorageClient = createSupabaseClient;

export type MediaItem = {
  name: string;
  path: string;
  url: string;
  isFolder: boolean;
  size?: number;
  createdAt?: string;
};

export type MediaSourceInfo = {
  id: string;
  label: string;
  type: 'supabase' | 'r2' | 's3';
  configured: boolean;
  isDefault: boolean;
};

function getBearerToken(headerValue: string | undefined): string | undefined {
  if (!headerValue) return undefined;
  const match = headerValue.match(/^Bearer\s+(.+)$/i);
  return match?.[1];
}

function isVerifiedAuthSession(
  auth: Awaited<ReturnType<typeof getOptionalAuthSession>> | Awaited<ReturnType<typeof requireAuthSession>> | null | undefined,
): auth is VerifiedAuthSession {
  return Boolean(auth) && !(auth instanceof Response);
}

function isS3MediaMount(
  mount: ResolvedMediaSourceMount,
): mount is ResolvedMediaSourceMount & {
  type: 's3';
  provider: 's3';
  bucket: string;
  endpoint: string;
  accessKeyId: string;
} {
  return mount.type === 's3'
    && mount.provider === 's3'
    && typeof mount.bucket === 'string'
    && typeof mount.endpoint === 'string'
    && typeof mount.accessKeyId === 'string';
}

async function resolveMountSecret(env: Env, sourceId: string): Promise<string | null> {
  const secretName = buildS3SecretName(sourceId);
  return getManagedSecretValue(env, secretName);
}

async function resolveMediaMount(
  env: Env,
  requestUrl: string,
  sourceId: string | null | undefined,
  auth?: Awaited<ReturnType<typeof getOptionalAuthSession>> | Awaited<ReturnType<typeof requireAuthSession>> | null,
  objectKey?: string | null,
  operation: 'read' | 'delete' = 'read',
): Promise<ResolvedMediaSourceMount | null> {
  const mounts = await resolveAllMediaSourceMounts(env, requestUrl);
  const trackedObject = objectKey
    ? await getManagedTenantStorageObjectByKey(env, objectKey)
    : null;
  if (trackedObject && sourceId && sourceId !== 'primary' && sourceId !== trackedObject.source_mount_id) {
    throw new Error('Source does not match the tracked storage object.');
  }
  const resolvedSourceId = trackedObject?.source_mount_id
    ?? (sourceId && sourceId !== 'primary' ? sourceId : null);
  const sourceInfos = mounts
    .filter((mount) => mount.type !== 'unconfigured')
    .map((mount) => ({
      id: mount.id,
      label: mount.label,
      type: mount.type as 'supabase' | 'r2' | 's3',
      configured: mount.configured,
      isDefault: mount.isDefault,
    }));
  const allowedSources = isVerifiedAuthSession(auth)
    ? await filterTenantStorageSources(auth, sourceInfos)
    : sourceInfos;
  const allowedSourceIds = new Set(allowedSources.map((source) => source.id));

  if (!resolvedSourceId) {
    return mounts.find((mount) => allowedSourceIds.has(mount.id) && mount.isDefault)
      ?? mounts.find((mount) => allowedSourceIds.has(mount.id))
      ?? null;
  }

  const direct = mounts.find((mount) => mount.id === resolvedSourceId);
  if (direct) {
    if (allowedSourceIds.size > 0 && !allowedSourceIds.has(resolvedSourceId)) {
      throw new Error(`Source "${resolvedSourceId}" is not available for this account.`);
    }
    return direct;
  }
  if (!isVerifiedAuthSession(auth)) return null;
  const resolved = asStorageMountLabel(await resolveTenantStorageMount(env, auth, {
    sourceMountId: resolvedSourceId,
    operation,
    ...(objectKey ? { objectKey } : {}),
  }));
  if (resolved.bindingName === 'MEDIA_BUCKET') {
    return mounts.find((mount) => mount.bindingName === 'MEDIA_BUCKET' && mount.isDefault && allowedSourceIds.has(mount.id))
      ?? mounts.find((mount) => mount.bindingName === 'MEDIA_BUCKET' && allowedSourceIds.has(mount.id))
      ?? null;
  }
  // Provider-only delivery is intentionally not proxied through MEDIA_BUCKET.
  return null;
}

function toExtraMediaSource(
  mount: ResolvedMediaSourceMount & { type: 's3'; provider: 's3'; bucket: string; endpoint: string; accessKeyId: string },
): ExtraMediaSource {
  return {
    id: mount.id,
    label: mount.label,
    type: 's3',
    endpoint: mount.endpoint ?? '',
    bucket: mount.bucket,
    region: mount.region ?? '',
    publicUrl: mount.assetBaseUrl ?? '',
    accessKeyId: mount.accessKeyId ?? '',
  };
}

// ── S3 helpers (aws4fetch) ────────────────────────────────────────────────

/**
 * Parse the XML response from the S3 ListObjectsV2 API into MediaItem[].
 */
function parseS3ListXml(xml: string, prefix: string, publicUrl: string): MediaItem[] {
  const items: MediaItem[] = [];

  // Common prefixes → folders
  const cpRegex = /<CommonPrefixes>\s*<Prefix>([^<]+)<\/Prefix>\s*<\/CommonPrefixes>/g;
  let cpMatch: RegExpExecArray | null;
  while ((cpMatch = cpRegex.exec(xml)) !== null) {
    const folderPath = cpMatch[1];
    const name = folderPath.replace(prefix, '').replace(/\/$/, '');
    if (name) {
      items.push({ name, path: folderPath, url: '', isFolder: true });
    }
  }

  // Contents → files
  const contentsRegex = /<Contents>([\s\S]*?)<\/Contents>/g;
  let contentsMatch: RegExpExecArray | null;
  while ((contentsMatch = contentsRegex.exec(xml)) !== null) {
    const block = contentsMatch[1];
    const keyMatch = /<Key>([^<]+)<\/Key>/.exec(block);
    const sizeMatch = /<Size>(\d+)<\/Size>/.exec(block);
    const dateMatch = /<LastModified>([^<]+)<\/LastModified>/.exec(block);
    if (!keyMatch) continue;
    const key = keyMatch[1];
    // Skip the folder placeholder itself and .placeholder files
    if (key === prefix || key.endsWith('/.placeholder') || key === '.placeholder') continue;
    const name = key.replace(prefix, '');
    if (!name) continue;
    const cleanPublicUrl = publicUrl.replace(/\/$/, '');
    items.push({
      name,
      path: key,
      url: `${cleanPublicUrl}/${key}`,
      isFolder: false,
      size: sizeMatch ? Number(sizeMatch[1]) : undefined,
      createdAt: dateMatch ? dateMatch[1] : undefined,
    });
  }

  return items;
}

async function s3List(
  source: ExtraMediaSource,
  secretAccessKey: string,
  path: string,
): Promise<MediaItem[]> {
  const prefix = path ? (path.endsWith('/') ? path : `${path}/`) : '';
  const endpoint = source.endpoint.replace(/\/$/, '');
  const url = `${endpoint}/${source.bucket}?list-type=2&prefix=${encodeURIComponent(prefix)}&delimiter=%2F`;

  const client = new AwsClient({
    accessKeyId: source.accessKeyId,
    secretAccessKey,
    region: source.region || 'us-east-1',
    service: 's3',
  });

  const res = await client.fetch(url, { method: 'GET' });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`S3 list failed (${res.status}): ${errText}`);
  }
  const xml = await res.text();
  return parseS3ListXml(xml, prefix, source.publicUrl);
}

async function s3Upload(
  source: ExtraMediaSource,
  secretAccessKey: string,
  key: string,
  body: ArrayBuffer,
  contentType: string,
): Promise<string> {
  const endpoint = source.endpoint.replace(/\/$/, '');
  const url = `${endpoint}/${source.bucket}/${key}`;

  const client = new AwsClient({
    accessKeyId: source.accessKeyId,
    secretAccessKey,
    region: source.region || 'us-east-1',
    service: 's3',
  });

  const res = await client.fetch(url, {
    method: 'PUT',
    body,
    headers: { 'Content-Type': contentType },
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`S3 upload failed (${res.status}): ${errText}`);
  }
  const cleanPublicUrl = source.publicUrl.replace(/\/$/, '');
  return `${cleanPublicUrl}/${key}`;
}

async function s3Delete(
  source: ExtraMediaSource,
  secretAccessKey: string,
  key: string,
): Promise<void> {
  const endpoint = source.endpoint.replace(/\/$/, '');
  const url = `${endpoint}/${source.bucket}/${key}`;

  const client = new AwsClient({
    accessKeyId: source.accessKeyId,
    secretAccessKey,
    region: source.region || 'us-east-1',
    service: 's3',
  });

  const res = await client.fetch(url, { method: 'DELETE' });
  if (!res.ok && res.status !== 204) {
    const errText = await res.text().catch(() => '');
    throw new Error(`S3 delete failed (${res.status}): ${errText}`);
  }
}

// ── router ────────────────────────────────────────────────────────────────
const media = new Hono<{ Bindings: Env }>();

// GET /api/media/config
media.get('/config', async (c) => {
  const cfg = await resolvePrimaryMediaConfig(c.env, c.req.url);
  const { r2PublicUrl: _omit, ...response } = cfg;
  return c.json(response);
});

// GET /api/media/sources — returns all configured sources for the media picker
media.get('/sources', async (c) => {
  const auth = await getOptionalAuthSession(c);
  if (auth instanceof Response) return auth;

  const allSources = (await resolveAllMediaSourceMounts(c.env, c.req.url))
    .filter((mount) => mount.type !== 'unconfigured')
    .map((mount) => ({
      id: mount.id,
      label: mount.label,
      type: mount.type as 'supabase' | 'r2' | 's3',
      configured: mount.configured,
      isDefault: mount.isDefault,
    }));

  const sources = auth
    ? await filterTenantStorageSources(auth, allSources)
    : allSources;

  return c.json({ sources });
});

media.get('/storage-usage', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  try {
    const usage = await getWorkspaceStorageUsage(c.env, auth, c.req.query('tenantId'));
    const mounts = await resolveAllMediaSourceMounts(c.env, c.req.url);
    const buckets = await Promise.all(usage.buckets.map(async (bucket) => {
      const direct = mounts.find((mount) => mount.id === bucket.sourceMountId);
      const resolved = direct
        ? {
          kind: direct.bindingName === 'MEDIA_BUCKET' ? 'specy-default' as const : 'other' as const,
          label: direct.label,
        }
        : asStorageMountLabel(await resolveTenantStorageMount(c.env, auth, {
          sourceMountId: bucket.sourceMountId,
          operation: 'usage',
        }));
      return {
        ...bucket,
        kind: resolved.kind ?? 'other',
        label: resolved.label ?? bucket.sourceMountId,
        projectId: resolved.projectId ?? null,
        projectName: resolved.projectName ?? null,
        bucketName: resolved.bucketName ?? null,
      };
    }));
    return c.json({ ...usage, buckets });
  } catch (error) {
    if (error instanceof BindingValidationError) {
      return c.json({ error: error.message, code: error.code }, error.status as 400 | 401 | 403 | 404 | 409 | 500);
    }
    return c.json({ error: 'Speicherusage konnte nicht geladen werden.' }, 500);
  }
});

// GET /api/media/list?path=&source=&scope=
media.get('/list', async (c) => {
  const path = c.req.query('path') ?? '';
  const sourceParam = c.req.query('source');
  const scope = parseTenantStorageScope(c.req.query('scope'));
  if (!scope) return c.json({ error: INVALID_SCOPE_ERROR }, 400);

  const token = getBearerToken(c.req.header('Authorization'));
  const auth = token ? await getOptionalAuthSession(c) : null;
  if (auth instanceof Response) return auth;

  const cfg = await resolveMediaMount(c.env, c.req.url, sourceParam, auth);

  if (!cfg || !cfg.configured || cfg.provider === 'unconfigured') {
    return c.json({ error: 'Storage not configured' }, 503);
  }

  try {
    if (cfg.provider === 's3') {
      if (!isS3MediaMount(cfg)) {
        return c.json({ error: `Source "${cfg.id}" is not a valid S3 mount` }, 500);
      }

      const secretAccessKey = await resolveMountSecret(c.env, cfg.id);
      if (!secretAccessKey) {
        return c.json({ error: `Source "${cfg.id}" is missing its secret access key` }, 503);
      }

      const items = await s3List(toExtraMediaSource(cfg), secretAccessKey, path);
      return c.json({ items });
    }

    if (cfg.provider === 'r2') {
      const requiredAuth = auth ?? await requireAuthSession(c);
      if (requiredAuth instanceof Response) return requiredAuth;

      const { items, summary } = await listTenantStorageItems(c.env, requiredAuth, {
        scope,
        folderPath: path,
        requestUrl: c.req.url,
      });

      return c.json({ items, storage: summary });
    } else {
      // ── Supabase Storage ────────────────────────────────────────────────
      // auth.token (exchanged session) — the raw `spc_…` bearer must never
      // reach Supabase (specs/auth/api-tokens.md §4 pitfall).
      const supabase = await createStorageClient(c.env, auth?.token);
      const bucketName = cfg.bucket!;

      // Auto-create bucket if missing — requires admin client (service key).
      // Silently skipped when SS_SUPABASE_SECRET_KEY is not bound (e.g. local dev
      // without a secret key configured).
      await ensureSupabaseStorageBucket(c.env, bucketName);

      const { data, error } = await supabase.storage.from(bucketName).list(path || undefined, {
        limit: 200,
        sortBy: { column: 'created_at', order: 'desc' },
      });

      if (error) return c.json({ error: error.message }, 500);

      const items: MediaItem[] = (data ?? []).map((entry) => {
        const isFolder = !entry.id;
        const entryPath = path ? `${path}/${entry.name}` : entry.name;
        let url = '';
        if (!isFolder) {
          const { data: pub } = supabase.storage.from(cfg.bucket!).getPublicUrl(entryPath);
          url = pub?.publicUrl ?? '';
        }
        return {
          name: entry.name,
          path: entryPath,
          url,
          isFolder,
          size: entry.metadata?.size,
          createdAt: entry.created_at,
        };
      });

      return c.json({ items });
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Unknown error';
    return c.json({ error: msg }, 500);
  }
});

// POST /api/media/upload  (multipart/form-data: file, path?, source?, scope?)
media.post('/upload', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;

  let formData: FormData;
  try {
    formData = await c.req.formData();
  } catch {
    return c.json({ error: 'Invalid multipart body' }, 400);
  }

  const file = formData.get('file') as File | null;
  if (!file) return c.json({ error: 'No file provided' }, 400);

  const folder = normalizeTenantStorageFolderPath((formData.get('path') as string | null) ?? '');
  const sourceParam = (formData.get('source') as string | null) ?? c.req.query('source');
  // Scope is chosen at upload time — it decides the scope segment of the object key
  // (see specs/agents/r2-file-storage.md §5 and §8.1).
  const scope: TenantStorageScope | null = parseTenantStorageScope(
    formData.get('scope') ?? c.req.query('scope'),
  );
  if (!scope) return c.json({ error: INVALID_SCOPE_ERROR }, 400);
  const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
  const key = folder ? `${folder.replace(/\/$/, '')}/${safeName}` : safeName;

  const cfg = await resolveMediaMount(c.env, c.req.url, sourceParam, auth);
  if (!cfg || !cfg.configured || cfg.provider === 'unconfigured') {
    return c.json({ error: 'Storage not configured' }, 503);
  }
  // Exchanged session JWT (PATs already exchanged by requireAuthSession) —
  // the raw `spc_…` bearer must never reach Supabase
  // (specs/auth/api-tokens.md §4 pitfall).
  const sessionToken = auth.token;

  try {
    if (cfg.provider === 's3') {
      if (!isS3MediaMount(cfg)) {
        return c.json({ error: `Source "${cfg.id}" is not a valid S3 mount` }, 500);
      }

      const secretAccessKey = await resolveMountSecret(c.env, cfg.id);
      if (!secretAccessKey) {
        return c.json({ error: `Source "${cfg.id}" is missing its secret access key` }, 503);
      }

      const buf = await file.arrayBuffer();
      const url = await s3Upload(toExtraMediaSource(cfg), secretAccessKey, key, buf, file.type || 'application/octet-stream');
      return c.json({ url, path: key });
    }

    if (cfg.provider === 'r2') {
      const summary = await ensureTenantStorageSummary(c.env, auth, { scope });
      assertTenantStorageAccess(summary);
      const buf = await file.arrayBuffer();
      assertTenantStorageQuota(summary, buf.byteLength);

      const scoped = buildTenantStorageObjectKey({
        tenantId: summary.tenantId,
        userId: summary.userId,
        scope,
        folderPath: folder,
        filename: safeName,
      });

      const bucket = c.env.MEDIA_BUCKET!;
      await withTenantStorageReservation(c.env, {
        reservationKey: crypto.randomUUID(),
        tenantId: summary.tenantId,
        userId: summary.userId,
        scope,
        sourceMountId: cfg.id,
        folderPath: scoped.folderPath,
        objectKey: scoped.objectKey,
        filename: scoped.filename,
        contentType: file.type || null,
        sizeBytes: buf.byteLength,
        createdBy: auth.userId!,
      }, async () => bucket.put(scoped.objectKey, buf, { httpMetadata: { contentType: file.type } }), async () => {
        await bucket.delete(scoped.objectKey);
      });

      const url = await buildSignedWorkerMediaFileUrl(c.env, c.req.url, scoped.objectKey, cfg.id);
      return c.json({ url, path: scoped.objectKey });
    } else {
      // ── Supabase Storage ────────────────────────────────────────────────
      const supabase = await createStorageClient(c.env, sessionToken);
      const buf = await file.arrayBuffer();
      const { error } = await supabase.storage
        .from(cfg.bucket!)
        .upload(key, buf, { contentType: file.type, upsert: true });
      if (error) return c.json({ error: error.message }, 500);

      const { data: pub } = supabase.storage.from(cfg.bucket!).getPublicUrl(key);
      return c.json({ url: pub?.publicUrl ?? '', path: key });
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Unknown error';
    return c.json({ error: msg }, 500);
  }
});

// DELETE /api/media/file?path=&scope=
media.delete('/file', async (c) => {
  const path = c.req.query('path');
  if (!path) return c.json({ error: 'path query param required' }, 400);

  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;

  const scope = parseTenantStorageScope(c.req.query('scope'));
  if (!scope) return c.json({ error: INVALID_SCOPE_ERROR }, 400);

  const sourceParam = c.req.query('source');
  const cfg = await resolveMediaMount(c.env, c.req.url, sourceParam, auth, path, 'delete');
  if (!cfg || !cfg.configured || cfg.provider === 'unconfigured') {
    return c.json({ error: 'Storage not configured' }, 503);
  }
  // Exchanged session JWT (see the upload route comment).
  const sessionToken = auth.token;

  try {
    if (cfg.provider === 's3') {
      if (!isS3MediaMount(cfg)) {
        return c.json({ error: `Source "${cfg.id}" is not a valid S3 mount` }, 500);
      }

      const secretAccessKey = await resolveMountSecret(c.env, cfg.id);
      if (!secretAccessKey) {
        return c.json({ error: `Source "${cfg.id}" is missing its secret access key` }, 503);
      }

      await s3Delete(toExtraMediaSource(cfg), secretAccessKey, path);
    } else if (cfg.provider === 'r2') {
      const summary = await ensureTenantStorageSummary(c.env, auth, { scope });
      assertTenantStorageAccess(summary);
      await deleteTenantStorageObject(c.env, auth, path);
    } else {
      const supabase = await createStorageClient(c.env, sessionToken);
      const { error } = await supabase.storage.from(cfg.bucket!).remove([path]);
      if (error) return c.json({ error: error.message }, 500);
    }
    return c.json({ success: true });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Unknown error';
    return c.json({ error: msg }, 500);
  }
});

media.get('/file', async (c) => {
  const path = c.req.query('path');
  if (!path) return c.json({ error: 'path query param required' }, 400);

  const sourceParam = c.req.query('source');
  const auth = await getOptionalAuthSession(c);
  if (auth instanceof Response) return auth;

  const cfg = await resolveMediaMount(c.env, c.req.url, sourceParam, auth, path);
  if (!cfg || !cfg.configured || cfg.provider === 'unconfigured') {
    return c.json({ error: 'Storage not configured' }, 503);
  }

  if (cfg.provider === 'supabase') {
    const supabase = await createStorageClient(c.env);
    const { data } = supabase.storage.from(cfg.bucket!).getPublicUrl(path);
    if (!data?.publicUrl) {
      return c.json({ error: 'File not found' }, 404);
    }
    return c.redirect(data.publicUrl, 302);
  }

  if (cfg.provider === 's3') {
    const url = buildMediaMountUrl(cfg, c.req.url, path);
    if (!url) {
      return c.json({ error: 'File delivery URL is not configured for this source' }, 503);
    }
    return c.redirect(url, 302);
  }

  const hasValidSignature = await verifySignedWorkerMediaFileUrl(c.env, path, c.req.query('sig'), cfg.id, cfg.isDefault);

  if (!auth) {
    const isManagedMediaObject = await isManagedTenantStorageObjectInScope(c.env, path, 'media');
    if (!isManagedMediaObject) {
      const isManagedObject = await isManagedTenantStorageObject(c.env, path);
      if (isManagedObject) {
        if (!hasValidSignature) {
          return c.json({ error: 'Authentication required.' }, 401);
        }
      } else {
        if (!hasValidSignature) {
          return c.json({ error: 'Authentication required.' }, 401);
        }

        return c.json({ error: 'File not found' }, 404);
      }
    }
  } else {
    // Authenticated lookups are not restricted to the 'media' scope — users may
    // fetch their own 'files'-scope documents without a signature as well.
    const trackedObject = await getTenantStorageObjectByKey(c.env, auth, path);
    if (!trackedObject) {
      return c.json({ error: 'File not found' }, 404);
    }
  }

  const object = await c.env.MEDIA_BUCKET!.get(path);
  if (!object) {
    return c.json({ error: 'File not found' }, 404);
  }

  const headers = new Headers();
  if (object.httpMetadata?.contentType) {
    headers.set('Content-Type', object.httpMetadata.contentType);
  }
  headers.set('Cache-Control', 'public, max-age=300');

  return new Response(await object.arrayBuffer(), { headers });
});

export default media;
