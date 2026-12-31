import test from 'node:test';
import assert from 'node:assert/strict';
import { zipSync, strToU8 } from 'fflate';
import {
  createBundleManifest,
  hashArchiveFiles,
  parseMultipartArchives,
} from '../api/lib/deployArchiveStream.ts';

function join(chunks) {
  const size = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function multipart({ bundle, reviewSource, finalBoundary = true }) {
  const boundary = '----specy-contract-boundary';
  const chunks = [];
  const text = (value) => strToU8(value);
  const field = (name, value) => {
    chunks.push(text(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  };
  const file = (name, filename, bytes) => {
    chunks.push(text(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${filename}"\r\nContent-Type: application/zip\r\n\r\n`));
    chunks.push(bytes);
    chunks.push(text('\r\n'));
  };
  field('receiptId', 'receipt-1');
  field('idempotencyKey', 'deploy-1');
  field('buildManifest', JSON.stringify({ receiptHash: 'a'.repeat(64), command: 'npm run build' }));
  file('bundle', 'bundle.zip', bundle);
  file('reviewSource', 'review-source.zip', reviewSource);
  if (finalBoundary) chunks.push(text(`--${boundary}--\r\n`));
  return new Request('https://example.test/upload', {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body: join(chunks),
  });
}

const bundleZip = () => zipSync({
  'worker.mjs': strToU8('export default {};'),
  'assets/index.html': strToU8('<h1>Ok</h1>'),
});
const reviewZip = () => zipSync({
  'specy.bindings.json': strToU8('{"bindings":[]}'),
  '.specy/generated/bindings/D1.ts': strToU8('export const binding = true;'),
});

test('streams multipart ZIPs and preserves files and metadata', async () => {
  const parsed = await parseMultipartArchives(multipart({ bundle: bundleZip(), reviewSource: reviewZip() }));
  assert.equal(parsed.receiptId, 'receipt-1');
  assert.equal(parsed.idempotencyKey, 'deploy-1');
  assert.equal(parsed.buildManifest.command, 'npm run build');
  assert.deepEqual(parsed.bundle.map((file) => file.path).sort(), ['assets/index.html', 'worker.mjs']);
  assert.deepEqual(parsed.reviewSource.map((file) => file.path).sort(), ['.specy/generated/bindings/D1.ts', 'specy.bindings.json']);
  assert.equal(new TextDecoder().decode(parsed.bundle.find((file) => file.path === 'worker.mjs').data), 'export default {};');
});

test('archive hashing is deterministic and independent of input order', async () => {
  const files = [
    { path: 'b.txt', data: strToU8('b') },
    { path: 'a.txt', data: strToU8('a') },
  ];
  const first = await hashArchiveFiles(files);
  const second = await hashArchiveFiles([...files].reverse());
  assert.equal(first, second);
  assert.match(first, /^[0-9a-f]{64}$/);
});

test('empty files and nested paths are supported', async () => {
  const parsed = await parseMultipartArchives(multipart({
    bundle: zipSync({ 'nested/empty.txt': new Uint8Array(0) }),
    reviewSource: reviewZip(),
  }));
  const empty = parsed.bundle.find((file) => file.path === 'nested/empty.txt');
  assert.equal(empty.data.byteLength, 0);
});

test('forbidden files and missing final boundaries are rejected', async () => {
  await assert.rejects(() => parseMultipartArchives(multipart({
    bundle: zipSync({ '.env': strToU8('SECRET=1') }),
    reviewSource: reviewZip(),
  })), /Forbidden archive file/);
  await assert.rejects(() => parseMultipartArchives(multipart({
    bundle: bundleZip(), reviewSource: reviewZip(), finalBoundary: false,
  })), /final boundary/);
});

test('only the root scrubbed Wrangler JSONC baseline is allowed', async () => {
  const parsed = await parseMultipartArchives(multipart({
    bundle: bundleZip(),
    reviewSource: zipSync({ 'wrangler.jsonc': strToU8('{"name":"field-notes"}') }),
  }));
  assert.equal(parsed.reviewSource.some((file) => file.path === 'wrangler.jsonc'), true);
  await assert.rejects(() => parseMultipartArchives(multipart({
    bundle: bundleZip(),
    reviewSource: zipSync({ 'dist/server/wrangler.json': strToU8('{}') }),
  })), /Forbidden archive file/);
  await assert.rejects(() => parseMultipartArchives(multipart({
    bundle: bundleZip(),
    reviewSource: zipSync({ 'config/wrangler.jsonc': strToU8('{}') }),
  })), /Forbidden archive file/);
  await assert.rejects(() => parseMultipartArchives(multipart({
    bundle: bundleZip(),
    reviewSource: zipSync({ '.specy/legacy/config.json': strToU8('{}') }),
  })), /Forbidden archive file/);
  await assert.rejects(() => parseMultipartArchives(multipart({
    bundle: bundleZip(),
    reviewSource: zipSync({ '.wrangler/cache/wrangler-account.json': strToU8('{}') }),
  })), /Forbidden archive file/);
  await assert.rejects(() => parseMultipartArchives(multipart({
    bundle: bundleZip(),
    reviewSource: zipSync({ '.astro/types.d.ts': strToU8('{}') }),
  })), /Forbidden archive file/);
});

test('large files and compression bombs are rejected before persistence', async () => {
  await assert.rejects(() => parseMultipartArchives(multipart({
    bundle: zipSync({ 'large.bin': new Uint8Array(9 * 1024 * 1024) }),
    reviewSource: reviewZip(),
  })), /8 MiB|compression-ratio|uncompressed/);
});

test('bundle manifest separates multi-module Workers from client assets', () => {
  const manifest = createBundleManifest([
    { path: 'dist/server/entry.mjs', data: strToU8('import "./chunks/dep.mjs";') },
    { path: 'dist/server/chunks/dep.mjs', data: strToU8('export const dep = true;') },
    { path: 'assets/index.html', data: strToU8('<h1>Ok</h1>') },
    { path: 'assets/_astro/app.js', data: strToU8('console.log("ok");') },
  ], 'dist/server/entry.mjs', { compatibilityDate: '2026-12-29', compatibilityFlags: ['nodejs_compat'] });
  assert.equal(manifest.mainModule, 'dist/server/entry.mjs');
  assert.deepEqual(manifest.modules.map((module) => module.path), ['dist/server/entry.mjs', 'dist/server/chunks/dep.mjs']);
  assert.deepEqual(manifest.modules.map((module) => module.contentType), ['application/javascript+module', 'application/javascript+module']);
  assert.deepEqual(manifest.assets.map((asset) => asset.path), ['/index.html', '/_astro/app.js']);
  assert.deepEqual(manifest.assets.map((asset) => asset.contentType), ['text/html', 'application/javascript']);
});

test('bundle manifest maps worker modules and public asset paths', () => {
  const manifest = createBundleManifest([
    { path: 'worker.mjs', data: strToU8('export default {};') },
    { path: 'assets/index.html', data: strToU8('<h1>Ok</h1>') },
  ], 'worker.mjs', { compatibilityDate: '2026-12-29', compatibilityFlags: [] });
  assert.equal(manifest.mainModule, 'worker.mjs');
  assert.equal(manifest.modules[0].path, 'worker.mjs');
  assert.equal(manifest.assets[0].path, '/index.html');
  assert.throws(() => createBundleManifest([], 'missing.mjs', { compatibilityDate: '2026-12-29', compatibilityFlags: [] }), /entry module/);
});
