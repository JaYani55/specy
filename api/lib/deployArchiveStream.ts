import { Unzip, UnzipInflate, type UnzipFile } from 'fflate';
import { DeployExecutionError } from './deployExecutionEngine.ts';
import { canonicalJson, sha256Hex } from './bindingValidation.ts';

export const DEPLOY_ARCHIVE_LIMITS = Object.freeze({
  multipartRequestBytes: 40 * 1024 * 1024,
  compressedBytesPerArchive: 16 * 1024 * 1024,
  uncompressedBytesPerArchive: 32 * 1024 * 1024,
  fileBytes: 8 * 1024 * 1024,
  filesPerArchive: 5000,
  compressionRatio: 20,
  metadataBytes: 1024 * 1024,
});

export interface ArchiveFile {
  path: string;
  data: Uint8Array;
  contentType?: string;
}

export interface MultipartArchiveInput {
  receiptId: string;
  idempotencyKey: string;
  buildManifest: Record<string, unknown>;
  bundle: ArchiveFile[];
  reviewSource: ArchiveFile[];
}

function concat(left: Uint8Array, right: Uint8Array): Uint8Array {
  const result = new Uint8Array(left.byteLength + right.byteLength);
  result.set(left, 0);
  result.set(right, left.byteLength);
  return result;
}

function indexOf(haystack: Uint8Array, needle: Uint8Array): number {
  if (needle.byteLength === 0) return 0;
  outer: for (let index = 0; index <= haystack.byteLength - needle.byteLength; index += 1) {
    for (let offset = 0; offset < needle.byteLength; offset += 1) {
      if (haystack[index + offset] !== needle[offset]) continue outer;
    }
    return index;
  }
  return -1;
}

function ascii(value: Uint8Array): string {
  return new TextDecoder('latin1').decode(value);
}

function joinChunks(chunks: Uint8Array[]): Uint8Array {
  return chunks.reduce((result, chunk) => concat(result, chunk), new Uint8Array(0));
}

function assertArchivePath(path: string): string {
  if (!path || path.length > 512 || path.includes('\\') || path.includes('\0') || path.startsWith('/') || path.endsWith('/') || path.startsWith('../') || path.includes('/../') || path.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new DeployExecutionError(422, 'unsafe_archive_path', 'Unsafe archive path.');
  }
  for (let index = 0; index < path.length; index += 1) {
    const code = path.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) throw new DeployExecutionError(422, 'unsafe_archive_path', 'Archive path contains control characters.');
  }
  return path;
}

function assertForbiddenPath(path: string): void {
  const normalized = path.toLowerCase();
  const forbidden = [
    /(^|\/)\.env($|\.)/, /(^|\/)\.dev\.vars$/, /(^|\/)\.git(\/|$)/, /(^|\/)\.(wrangler|astro)(\/|$)/,
    /(^|\/)node_modules(\/|$)/, /(^|\/)\.specy\/(cli|legacy)(\/|$)/, /(^|\/)\.github\/workflows(\/|$)/,
    /(^|\/)(id_rsa|id_dsa|id_ecdsa|id_ed25519|.*\.pem)$/, /(^|\/)credential(s)?(\/|$)/,
  ];
  const forbiddenWrangler = normalized !== 'wrangler.jsonc' && /(^|\/)wrangler\.[^/]+$/.test(normalized);
  if (forbiddenWrangler || forbidden.some((pattern) => pattern.test(normalized))) {
    throw new DeployExecutionError(422, 'forbidden_archive_file', `Forbidden archive file: ${path}.`);
  }
}

class ZipArchiveBuilder {
  readonly files: ArchiveFile[] = [];
  private readonly paths = new Set<string>();
  private readonly pending = new Set<Promise<void>>();
  private readonly unzip: Unzip;
  private compressedBytes = 0;
  private uncompressedBytes = 0;
  private failure: unknown = null;

  private readonly kind: 'bundle' | 'reviewSource';

  constructor(kind: 'bundle' | 'reviewSource') {
    this.kind = kind;
    this.unzip = new Unzip((file) => this.onFile(file));
    this.unzip.register(UnzipInflate);
  }

  push(chunk: Uint8Array, final = false): void {
    if (this.failure) return;
    this.compressedBytes += chunk.byteLength;
    if (this.compressedBytes > DEPLOY_ARCHIVE_LIMITS.compressedBytesPerArchive) {
      this.failure = new DeployExecutionError(413, 'archive_compressed_too_large', `${this.kind} exceeds the compressed archive limit.`);
      return;
    }
    try {
      this.unzip.push(chunk, final);
    } catch (error) {
      this.failure = error;
    }
  }

  async finish(): Promise<ArchiveFile[]> {
    await Promise.all([...this.pending]);
    if (this.failure) {
      if (this.failure instanceof DeployExecutionError) throw this.failure;
      throw new DeployExecutionError(422, 'invalid_zip_archive', 'Invalid or corrupted ZIP archive.');
    }
    if (this.uncompressedBytes > DEPLOY_ARCHIVE_LIMITS.uncompressedBytesPerArchive) {
      throw new DeployExecutionError(413, 'archive_uncompressed_too_large', `${this.kind} exceeds the uncompressed archive limit.`);
    }
    if (this.compressedBytes > 0 && this.uncompressedBytes / this.compressedBytes > DEPLOY_ARCHIVE_LIMITS.compressionRatio) {
      throw new DeployExecutionError(413, 'archive_compression_ratio', `${this.kind} exceeds the compression-ratio limit.`);
    }
    return this.files;
  }

  private onFile(file: UnzipFile): void {
    if (this.failure) return;
    try {
      if (file.name.endsWith('/')) return; // directory entry
      const path = assertArchivePath(file.name);
      assertForbiddenPath(path);
      if (this.paths.has(path)) throw new DeployExecutionError(422, 'duplicate_archive_path', `Duplicate archive path: ${path}.`);
      if (this.paths.size >= DEPLOY_ARCHIVE_LIMITS.filesPerArchive) {
        throw new DeployExecutionError(413, 'too_many_archive_files', `${this.kind} exceeds the file-count limit.`);
      }
      this.paths.add(path);
      this.pending.add(this.readFile(file, path));
    } catch (error) {
      this.failure = error;
    }
  }

  private async readFile(file: UnzipFile, path: string): Promise<void> {
    const chunks: Uint8Array[] = [];
    let fileBytes = 0;
    const declaredOriginal = file.originalSize ?? 0;
    if (declaredOriginal > DEPLOY_ARCHIVE_LIMITS.fileBytes) {
      throw new DeployExecutionError(413, 'archive_file_too_large', `Archive file exceeds 8 MiB: ${path}.`);
    }
    const completed = new Promise<void>((resolve, reject) => {
      file.ondata = (error, data, final) => {
        if (error) {
          reject(error);
          return;
        }
        try {
          fileBytes += data.byteLength;
          this.uncompressedBytes += data.byteLength;
          if (fileBytes > DEPLOY_ARCHIVE_LIMITS.fileBytes) {
            throw new DeployExecutionError(413, 'archive_file_too_large', `Archive file exceeds 8 MiB: ${path}.`);
          }
          if (this.uncompressedBytes > DEPLOY_ARCHIVE_LIMITS.uncompressedBytesPerArchive) {
            throw new DeployExecutionError(413, 'archive_uncompressed_too_large', `${this.kind} exceeds the uncompressed archive limit.`);
          }
          chunks.push(data);
          if (final) {
            this.files.push({ path, data: joinChunks(chunks) });
            resolve();
          }
        } catch (error) {
          reject(error);
        }
      };
    });
    this.pending.add(completed);
    try {
      file.start();
      await completed;
    } catch (error) {
      this.failure = error;
      throw error;
    }
  }
}

interface PartHandler {
  push(chunk: Uint8Array): void;
  finish(): Promise<void>;
}

function contentDisposition(header: string): { name: string; filename?: string } {
  const name = /content-disposition:[^\r\n]*\bname="([^"]+)"/i.exec(header)?.[1];
  if (!name) throw new DeployExecutionError(400, 'invalid_multipart', 'Multipart content-disposition name is missing.');
  const filename = /content-disposition:[^\r\n]*\bfilename="([^"]*)"/i.exec(header)?.[1];
  return { name, filename };
}

function metadataPart(name: string, onValue: (value: string) => void): PartHandler {
  let size = 0;
  let text = '';
  const decoder = new TextDecoder();
  return {
    push(chunk) {
      size += chunk.byteLength;
      if (size > DEPLOY_ARCHIVE_LIMITS.metadataBytes) throw new DeployExecutionError(413, 'metadata_too_large', `${name} exceeds the metadata limit.`);
      text += decoder.decode(chunk, { stream: true });
    },
    async finish() {
      text += decoder.decode();
      onValue(text);
    },
  };
}

/**
 * Streaming multipart reader. Only multipart framing and one ZIP entry are buffered;
 * complete ZIP archives and uncompressed trees are never materialized in the Worker.
 */
export async function parseMultipartArchives(request: Request): Promise<MultipartArchiveInput> {
  const contentType = request.headers.get('content-type') ?? '';
  const boundaryValue = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType)?.slice(1).find(Boolean)?.trim();
  if (!boundaryValue) throw new DeployExecutionError(400, 'multipart_boundary_required', 'Multipart boundary is required.');
  if (!request.body) throw new DeployExecutionError(400, 'multipart_body_required', 'Multipart body is required.');
  const boundary = new TextEncoder().encode(`--${boundaryValue}`);
  const marker = new TextEncoder().encode(`\r\n--${boundaryValue}`);
  const headerEnd = new TextEncoder().encode('\r\n\r\n');
  let pending = new Uint8Array(0);
  let totalBytes = 0;
  let started = false;
  let finished = false;
  let current: PartHandler | null = null;
  let receiptId = '';
  let idempotencyKey = '';
  let buildManifest: Record<string, unknown> | null = null;
  const builders: Partial<Record<'bundle' | 'reviewSource', ZipArchiveBuilder>> = {};

  const startPart = (header: string): PartHandler => {
    const { name } = contentDisposition(header);
    if (name === 'bundle' || name === 'reviewSource') {
      const builder = new ZipArchiveBuilder(name);
      builders[name] = builder;
      return {
        push: (chunk) => builder.push(chunk),
        finish: async () => {
          builder.push(new Uint8Array(0), true);
          await builder.finish();
        },
      };
    }
    if (name === 'receiptId' || name === 'idempotencyKey' || name === 'buildManifest') {
      return metadataPart(name, (value) => {
        if (name === 'receiptId') receiptId = value.trim();
        else if (name === 'idempotencyKey') idempotencyKey = value.trim();
        else {
          let parsed: unknown;
          try {
            parsed = JSON.parse(value) as unknown;
          } catch {
            throw new DeployExecutionError(422, 'invalid_build_manifest', 'buildManifest must contain valid JSON.');
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new DeployExecutionError(422, 'invalid_build_manifest', 'buildManifest must be a JSON object.');
          buildManifest = parsed as Record<string, unknown>;
        }
      });
    }
    throw new DeployExecutionError(400, 'unexpected_multipart_field', `Unexpected multipart field: ${name}.`);
  };

  const emit = (chunk: Uint8Array): void => {
    if (chunk.byteLength > 0 && current) current.push(chunk);
  };

  const reader = request.body.getReader();
  while (!finished) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    totalBytes += value.byteLength;
    if (totalBytes > DEPLOY_ARCHIVE_LIMITS.multipartRequestBytes) {
      throw new DeployExecutionError(413, 'multipart_too_large', 'Multipart request exceeds 40 MiB.');
    }
    pending = concat(pending, value);
    while (true) {
      if (!started) {
        const index = indexOf(pending, boundary);
        if (index < 0) {
          if (pending.byteLength > boundary.byteLength + 65_536) throw new DeployExecutionError(400, 'invalid_multipart', 'Multipart boundary was not found.');
          break;
        }
        pending = pending.slice(index + boundary.byteLength);
        started = true;
      }
      if (finished) break;
      if (pending.byteLength >= 2 && pending[0] === 45 && pending[1] === 45) {
        finished = true;
        pending = new Uint8Array(0);
        break;
      }
      if (pending.byteLength >= 2 && pending[0] === 13 && pending[1] === 10) pending = pending.slice(2);
      if (!current) {
        const index = indexOf(pending, headerEnd);
        if (index < 0) {
          if (pending.byteLength > 65_536) throw new DeployExecutionError(400, 'invalid_multipart_headers', 'Multipart headers are too large.');
          break;
        }
        const header = ascii(pending.slice(0, index));
        pending = pending.slice(index + headerEnd.byteLength);
        current = startPart(header);
      }
      const index = indexOf(pending, marker);
      if (index >= 0) {
        emit(pending.slice(0, index));
        pending = pending.slice(index + marker.byteLength);
        await current.finish();
        current = null;
        continue;
      }
      const keep = marker.byteLength - 1;
      if (pending.byteLength > keep) {
        emit(pending.slice(0, pending.byteLength - keep));
        pending = pending.slice(pending.byteLength - keep);
      }
      if (pending.byteLength > 1_048_576) throw new DeployExecutionError(400, 'invalid_multipart', 'Multipart framing exceeds the buffer limit.');
      break;
    }
  }
  if (current) await current.finish();
  if (!started || !finished) throw new DeployExecutionError(400, 'invalid_multipart', 'Multipart final boundary is missing.');
  if (!receiptId || !idempotencyKey || !buildManifest || !builders.bundle || !builders.reviewSource) {
    throw new DeployExecutionError(422, 'multipart_fields_required', 'receiptId, idempotencyKey, buildManifest, bundle, and reviewSource are required.');
  }
  const [bundle, reviewSource] = await Promise.all([builders.bundle.finish(), builders.reviewSource.finish()]);
  return { receiptId, idempotencyKey, buildManifest, bundle, reviewSource };
}

export async function hashArchiveFile(file: ArchiveFile): Promise<string> {
  return sha256Bytes(file.data);
}

async function sha256Bytes(data: Uint8Array): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function hashArchiveFiles(files: ArchiveFile[]): Promise<string> {
  const sorted = [...files].sort((left, right) => left.path.localeCompare(right.path));
  const manifest: Array<{ path: string; sha256: string; size: number }> = [];
  for (const file of sorted) {
    manifest.push({ path: file.path, sha256: await sha256Bytes(file.data), size: file.data.byteLength });
  }
  return sha256Hex(canonicalJson(manifest));
}

export function contentTypeForPath(path: string): string {
  const extension = path.split('.').pop()?.toLowerCase();
  const types: Record<string, string> = {
    html: 'text/html', htm: 'text/html', js: 'application/javascript', mjs: 'application/javascript',
    css: 'text/css', json: 'application/json', svg: 'image/svg+xml', png: 'image/png',
    jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
    ico: 'image/x-icon', txt: 'text/plain', wasm: 'application/wasm', xml: 'application/xml',
    pdf: 'application/pdf', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  };
  return types[extension ?? ''] ?? 'application/octet-stream';
}

export function createBundleManifest(files: ArchiveFile[], workerEntryPath: string, options: {
  compatibilityDate: string;
  compatibilityFlags: string[];
  assetsConfig?: Record<string, unknown>;
  workerSettings?: Record<string, unknown>;
}): Record<string, unknown> {
  const modulePath = assertArchivePath(workerEntryPath);
  if (!files.some((file) => file.path === modulePath)) throw new DeployExecutionError(422, 'main_module_missing', 'Worker entry module is missing from bundle.zip.');
  const modules = files.filter((file) => !file.path.startsWith('assets/')).map((file) => {
    const contentType = file.contentType ?? contentTypeForPath(file.path);
    return {
      path: file.path,
      contentType: contentType === 'application/javascript' ? 'application/javascript+module' : contentType,
    };
  });
  const assets = files.filter((file) => file.path.startsWith('assets/')).map((file) => ({
    path: `/${file.path.slice('assets/'.length)}`,
    contentType: file.contentType ?? contentTypeForPath(file.path),
  }));
  return {
    mainModule: modulePath,
    compatibilityDate: options.compatibilityDate,
    compatibilityFlags: options.compatibilityFlags,
    modules,
    assets,
    ...(options.assetsConfig ? { assetsConfig: options.assetsConfig } : {}),
    ...(options.workerSettings ? { workerSettings: options.workerSettings } : {}),
  };
}
