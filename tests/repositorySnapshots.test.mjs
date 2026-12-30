import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { unzipSync } from 'fflate';
import {
  buildRepositorySnapshotArchive,
  safeSnapshotPath,
  SNAPSHOT_LIMITS,
} from '../api/lib/repositorySnapshotArchive.ts';
import { canonicalJson } from '../api/lib/bindingValidation.ts';
import { purgeExpiredRepositorySnapshots } from '../api/lib/repositorySnapshotExpiry.ts';

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const TENANT_ID = '22222222-2222-4222-8222-222222222222';
const SCHEMA_ID = '33333333-3333-4333-8333-333333333333';
const SPEC_ID = '44444444-4444-4444-8444-444444444444';
const PAGE_ID = '55555555-5555-4555-8555-555555555555';
const OBJECT_ID = '66666666-6666-4666-8666-666666666666';
const BINDING_ID = '77777777-7777-4777-8777-777777777777';
const RESOURCE_ID = '88888888-8888-4888-8888-888888888888';
const TARGET_ROW_ID = '99999999-9999-4999-8999-999999999999';
const SNAPSHOT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function source(overrides = {}) {
  return {
    snapshotId: SNAPSHOT_ID,
    createdAt: '2026-12-30T00:00:00.000Z',
    expiresAt: '2026-12-31T00:00:00.000Z',
    project: { id: PROJECT_ID, tenantId: TENANT_ID, slug: 'fieldnotes', name: 'Fieldnotes' },
    schemas: [{
      projectId: PROJECT_ID,
      tenantId: TENANT_ID,
      schema: {
        id: SCHEMA_ID,
        apiSlug: 'blog',
        schemaSlug: 'blog',
        name: 'Blog',
        description: 'Blog design',
        definition: { type: 'object', properties: { title: { type: 'string' } } },
        llmInstructions: 'Use the public API.',
        contentScope: 'page-collection',
        entityKind: 'page',
        definitionRevision: 3,
        editorConfig: {},
        integrationRequirements: {},
        slugStructure: '/blog/:slug',
      },
      attachedSpecs: {
        mainSpec: { id: SPEC_ID, slug: 'blog-main', name: 'Blog main', status: 'published', definition: { tools: [] }, isMain: true },
        additionalSpecs: [],
      },
      frontend: {
        url: 'https://frontend.example.com',
        targets: [{ id: TARGET_ROW_ID, target_key: 'blog', kind: 'detail-page', host_path: '/blog/:slug', enabled: true }],
        revalidation: { endpoint: '/api/revalidate', secretConfigured: true, secretName: 'must-not-export' },
      },
    }],
    pages: [{ id: PAGE_ID, slug: 'hello', name: 'Hello', status: 'draft', content: { title: 'Hello' }, schema_id: SCHEMA_ID, schema_api_slug: 'blog', content_version: 4 }],
    objects: [{ id: OBJECT_ID, slug: 'settings', name: 'Settings', object_type: 'json', schema: {}, data: { enabled: true }, status: 'published', version: 2 }],
    bindings: [{ id: BINDING_ID, handle: 'APP_DB', kind: 'sql', providerKey: 'pluradash.cf_d1', providerResourceId: RESOURCE_ID }],
    deployTargets: [{ id: TARGET_ROW_ID, publicTargetKey: 'pluracon-workers', isDefault: true }],
    include: ['design', 'schemas', 'frontend'],
    includeCollections: false,
    includeObjects: false,
    ...overrides,
  };
}

function entries(archive) {
  return unzipSync(archive);
}

function jsonEntry(files, path) {
  return JSON.parse(new TextDecoder().decode(files[path]));
}

function hash(value) {
  return createHash('sha256').update(value).digest('hex');
}

test('default snapshot is read-scoped design only, hashed, and free of deploy artifacts or environment IDs', async () => {
  const built = await buildRepositorySnapshotArchive(source());
  const files = entries(built.archive);
  assert.equal(built.metadata.repositoryProtocolVersion, 1);
  assert.deepEqual(built.metadata.include, ['design', 'schemas', 'frontend']);
  assert.equal(built.metadata.includeCollections, false);
  assert.equal(built.metadata.includeObjects, false);
  assert.equal(files['specy.bindings.json'], undefined);
  assert.equal(files['.specy/generated/runtime.ts'], undefined);
  assert.equal(files['projects/fieldnotes/collections/blog/hello.json'], undefined);
  assert.equal(files['projects/fieldnotes/objects/settings.json'], undefined);

  const tracked = new TextDecoder().decode(files['projects/fieldnotes/schemas/blog/schema.json']);
  for (const forbidden of [PROJECT_ID, TENANT_ID, SCHEMA_ID, SPEC_ID, TARGET_ROW_ID, 'must-not-export', 'secretConfigured', 'definitionRevision']) {
    assert.equal(tracked.includes(forbidden), false, forbidden);
  }
  const mapping = jsonEntry(files, 'environment.mapping.json');
  assert.equal(mapping.projectId, PROJECT_ID);
  assert.equal(mapping.tenantId, TENANT_ID);
  assert.equal(mapping.resourceBindings.APP_DB.providerResourceId, RESOURCE_ID);
  assert.equal(mapping.revisions['schema:blog'], 3);
  assert.equal(mapping.contentIds['schema:blog'], SCHEMA_ID);

  const manifest = jsonEntry(files, 'manifest.json');
  assert.equal(manifest.contentHash, built.metadata.contentHash);
  assert.equal(manifest.contentHash, hash(canonicalJson(manifest.files)));
  for (const file of manifest.files) {
    assert.equal(file.sha256, hash(new TextDecoder().decode(files[file.path])), file.path);
    assert.equal(file.bytes, files[file.path].byteLength, file.path);
  }
});

test('live collections and Objects require explicit opt-in and retain integer base revisions only in mapping', async () => {
  const without = entries((await buildRepositorySnapshotArchive(source())).archive);
  assert.equal(without['projects/fieldnotes/collections/blog/hello.json'], undefined);
  assert.equal(without['projects/fieldnotes/objects/settings.json'], undefined);
  const withContent = entries((await buildRepositorySnapshotArchive(source({ includeCollections: true, includeObjects: true }))).archive);
  assert.ok(withContent['projects/fieldnotes/collections/blog/hello.json']);
  assert.ok(withContent['projects/fieldnotes/objects/settings.json']);
  const mapping = jsonEntry(withContent, 'environment.mapping.json');
  assert.equal(mapping.revisions[`page:${PAGE_ID}`], 4);
  assert.equal(mapping.revisions[`object:${OBJECT_ID}`], 2);
  assert.equal(mapping.contentIds['page:blog:hello'], PAGE_ID);
  assert.equal(mapping.contentIds['object:settings'], OBJECT_ID);
  const trackedPage = new TextDecoder().decode(withContent['projects/fieldnotes/collections/blog/hello.json']);
  assert.equal(trackedPage.includes(PAGE_ID), false);
  assert.equal(trackedPage.includes('content_version'), false);
});

test('include sets independently control design, schemas, and frontend metadata', async () => {
  const designOnly = entries((await buildRepositorySnapshotArchive(source({ include: ['design'] }))).archive);
  assert.ok(designOnly['specy.json']);
  assert.equal(designOnly['projects/fieldnotes/schemas/blog/schema.json'], undefined);
  const noFrontend = entries((await buildRepositorySnapshotArchive(source({ include: ['design', 'schemas'] }))).archive);
  const schema = jsonEntry(noFrontend, 'projects/fieldnotes/schemas/blog/schema.json');
  assert.equal(schema.frontend, undefined);
  assert.ok(schema.definition);
});

test('paths, duplicate entries, secret canaries, and environment leakage fail closed', async () => {
  for (const path of ['../outside.json', '/absolute.json', '..\\outside.json', 'a//b.json']) {
    assert.throws(() => safeSnapshotPath(path), /Snapshot-Pfad/);
  }
  const duplicate = source();
  duplicate.schemas.push(duplicate.schemas[0]);
  await assert.rejects(() => buildRepositorySnapshotArchive(duplicate), /Doppelter Snapshot-Pfad/);

  const secret = source();
  secret.schemas[0].schema.definition = { refreshToken: 'do-not-export' };
  await assert.rejects(() => buildRepositorySnapshotArchive(secret), /Sensibler Schlüssel/);

  const token = source();
  token.schemas[0].schema.definition = { value: 'spc_abcdefghijklmnopqrstuvwxyz123456' };
  await assert.rejects(() => buildRepositorySnapshotArchive(token), /Geheimer Wert/);

  const leaked = source();
  leaked.schemas[0].schema.definition = { owner: PROJECT_ID };
  await assert.rejects(() => buildRepositorySnapshotArchive(leaked), /Umgebungs-ID/);
});

test('file, entry, metadata, uncompressed, compressed, and ratio limits are enforced', async () => {
  const largeFile = source({ includeCollections: true });
  largeFile.pages[0].content = { blob: 'x'.repeat(SNAPSHOT_LIMITS.fileBytes + 1) };
  await assert.rejects(() => buildRepositorySnapshotArchive(largeFile), /Datei zu groß/);

  const ratio = source({ includeCollections: true });
  ratio.pages[0].content = { blob: 'A'.repeat(100_000) };
  await assert.rejects(() => buildRepositorySnapshotArchive(ratio), /Kompressionsverhältnis/);

  const uncompressed = source({ includeCollections: true, include: ['design'] });
  uncompressed.pages = Array.from({ length: 5 }, (_, index) => ({
    ...uncompressed.pages[0], slug: `page-${index}`, content: { blob: 'x'.repeat(7 * 1024 * 1024) },
  }));
  await assert.rejects(() => buildRepositorySnapshotArchive(uncompressed), /unverpackt zu groß/);

  const compressed = source({ includeCollections: true, include: ['design'] });
  compressed.pages = Array.from({ length: 4 }, (_, index) => ({
    ...compressed.pages[0], slug: `random-${index}`, content: { blob: randomBytes(5 * 1024 * 1024).toString('base64') },
  }));
  await assert.rejects(() => buildRepositorySnapshotArchive(compressed), /Archiv ist zu groß/);

  const many = source({ include: ['schemas'] });
  many.schemas = Array.from({ length: 5001 }, (_, index) => {
    const copy = structuredClone(many.schemas[0]);
    copy.schema.apiSlug = `schema-${String(index).padStart(5, '0')}`;
    return copy;
  });
  await assert.rejects(() => buildRepositorySnapshotArchive(many), /Zu viele Snapshot-Dateien/);

  const metadata = source({ include: ['schemas'] });
  metadata.schemas = Array.from({ length: 4999 }, (_, index) => {
    const copy = structuredClone(metadata.schemas[0]);
    copy.schema.apiSlug = `${'s'.repeat(100)}-${String(index).padStart(5, '0')}`;
    return copy;
  });
  await assert.rejects(() => buildRepositorySnapshotArchive(metadata), /Metadaten sind zu groß/);
});

test('expiry purge deletes R2 before metadata and leaves failures retryable', async () => {
  const calls = [];
  const row = { id: SNAPSHOT_ID, storage_key: 'repository-snapshots/tenant/project/snapshot.zip', expires_at: '2026-12-30T00:00:00.000Z' };
  const query = {
    select() { return this; }, lte() { return this; }, order() { return this; },
    limit() { return Promise.resolve({ data: [row], error: null }); },
  };
  const admin = {
    from(table) {
      assert.equal(table, 'project_repository_snapshots');
      return {
        ...query,
        delete: () => ({ eq: (_column, value) => { calls.push(`db:${value}`); return Promise.resolve({ error: null }); } }),
      };
    },
  };
  const env = { MEDIA_BUCKET: { delete: async (key) => { calls.push(`r2:${key}`); } } };
  assert.equal(await purgeExpiredRepositorySnapshots(env, new Date('2026-12-31T00:00:00.000Z'), admin), 1);
  assert.deepEqual(calls, [`r2:${row.storage_key}`, `db:${SNAPSHOT_ID}`]);

  const failedCalls = [];
  const failingAdmin = {
    from: () => ({
      ...query,
      delete: () => ({ eq: () => { failedCalls.push('db'); return Promise.resolve({ error: null }); } }),
    }),
  };
  await assert.rejects(() => purgeExpiredRepositorySnapshots({
    MEDIA_BUCKET: { delete: async () => { throw new Error('R2 unavailable'); } },
  }, new Date(), failingAdmin), /R2 unavailable/);
  assert.deepEqual(failedCalls, []);
});

test('snapshot routes, scheduled purge, and migration order are wired above the repair tail', async () => {
  // Wiring contract: private snapshot routes must be mounted and expiry must run
  // in the Worker, while the new table remains above the catalogue repair tail.
  const [index, routes, order] = await Promise.all([
    readFile(new URL('../api/index.ts', import.meta.url), 'utf8'),
    readFile(new URL('../api/routes/repositorySnapshots.ts', import.meta.url), 'utf8'),
    readFile(new URL('../scripts/lib/migration-order.mjs', import.meta.url), 'utf8'),
  ]);
  assert.match(index, /app\.route\('\/api', repositorySnapshotsRoute\)/);
  assert.match(index, /purgeExpiredRepositorySnapshots\(env\)/);
  assert.match(routes, /repository-snapshots\/:snapshotId\/content/);
  assert.ok(order.indexOf('202612300002_repository_snapshots.sql') < order.indexOf('202610120001_repair_catalogue_product_aggregate_rpcs.sql'));
  assert.ok(order.indexOf('202612300002_repository_snapshots.sql') > order.indexOf('202612300001_project_control_center.sql'));
});
