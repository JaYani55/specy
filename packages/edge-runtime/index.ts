export type SpecyBindingEnv = Record<string, unknown>;

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  all<T = unknown>(): Promise<{ results: T[] }>;
  first<T = unknown>(): Promise<T | null>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
}

export interface SpecyAuthOptions {
  expectedTenantId: string;
  expectedIssuer: string;
  jwksUrl: string;
  jwksCacheTtlMs?: number;
  fetchFn?: typeof fetch;
  now?: () => number;
}

export interface SpecyD1BindingOptions extends SpecyAuthOptions {
  expectedProjectId: string;
  specyApiOrigin?: string;
}

export interface SpecyIdentity {
  userId: string;
  tenantId: string;
  projectId?: string;
  subTenantId: string | null;
  tenantRoles: string[];
  isTenantAdmin: boolean;
  audiences: string[];
  expiresAt: number;
  claims: Record<string, unknown>;
}

interface EntityRow {
  id: string;
  tenant_id: string;
  project_id?: string | null;
  sub_tenant_id: string | null;
  visibility?: string | null;
  requires_auth?: boolean | number | null;
  api_enabled?: boolean | number | null;
  status: string;
  data?: unknown;
  [key: string]: unknown;
}

interface GrantRow {
  entity_type: 'page' | 'object';
  entity_id: string;
  grantee_kind: 'tenant' | 'tenant_role' | 'user' | 'sub_tenant';
  grantee_id: string;
}

interface PolicyRow {
  scope_key: string;
  role_name: string;
  read_paths_json: string | string[];
}

export class SpecyAuthError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, code = 'unauthorized', status = 401) {
    super(message);
    this.name = 'SpecyAuthError';
    this.code = code;
    this.status = status;
  }
}

export class SpecyDataError extends Error {
  readonly code: string;

  constructor(message: string, code = 'invalid_data') {
    super(message);
    this.name = 'SpecyDataError';
    this.code = code;
  }
}

interface Jwk {
  kid?: string;
  kty?: string;
  alg?: string;
  use?: string;
  [key: string]: unknown;
}

interface JwksCacheEntry {
  keys: Jwk[];
  expiresAt: number;
}

const JWKS_CACHE = new Map<string, JwksCacheEntry>();

function base64UrlDecode(value: string): Uint8Array {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function base64UrlJson(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(new TextDecoder().decode(base64UrlDecode(value))) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    return parsed as Record<string, unknown>;
  } catch {
    throw new SpecyAuthError('JWT contains invalid JSON.', 'invalid_jwt');
  }
}

function stringClaim(claims: Record<string, unknown>, key: string): string | null {
  const value = claims[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function stringArrayClaim(claims: Record<string, unknown>, key: string): string[] {
  const value = claims[key];
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function audienceClaim(claims: Record<string, unknown>): string[] {
  const custom = stringArrayClaim(claims, 'token_audiences');
  const standard = claims.aud;
  return [...custom, ...(typeof standard === 'string' ? [standard] : stringArrayClaim(claims, 'aud'))];
}

/** Shared ES256/JWKS/issuer/audience/tenant authentication for D1 and R2 adapters. */
export class SpecyAuthenticator {
  protected readonly options: SpecyAuthOptions;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;

  constructor(options: SpecyAuthOptions) {
    const expectedIssuer = options.expectedIssuer?.trim().replace(/\/+$/, '');
    if (!options.expectedTenantId || !expectedIssuer || !options.jwksUrl) {
      throw new SpecyDataError('expectedTenantId, expectedIssuer and jwksUrl are required.', 'invalid_runtime_config');
    }
    this.options = { ...options, expectedIssuer };
    this.fetchFn = options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
    this.now = options.now ?? Date.now;
  }

  private async jwks(): Promise<Jwk[]> {
    const ttl = this.options.jwksCacheTtlMs ?? 300_000;
    const cached = JWKS_CACHE.get(this.options.jwksUrl);
    if (cached && cached.expiresAt > this.now()) return cached.keys;
    const response = await this.fetchFn(this.options.jwksUrl, { headers: { Accept: 'application/json' } });
    if (!response.ok) throw new SpecyAuthError('JWKS endpoint is unavailable.', 'jwks_unavailable', 503);
    const payload = await response.json() as { keys?: Jwk[] };
    if (!Array.isArray(payload.keys)) throw new SpecyAuthError('JWKS response is invalid.', 'jwks_invalid', 503);
    JWKS_CACHE.set(this.options.jwksUrl, { keys: payload.keys, expiresAt: this.now() + ttl });
    return payload.keys;
  }

  private async verificationKey(kid: string, refresh = false): Promise<CryptoKey> {
    if (refresh) JWKS_CACHE.delete(this.options.jwksUrl);
    const keys = await this.jwks();
    const jwk = keys.find((key) => key.kid === kid && key.kty === 'EC' && key.crv === 'P-256'
      && (key.alg === undefined || key.alg === 'ES256') && (key.use === undefined || key.use === 'sig'));
    if (!jwk) throw new SpecyAuthError('JWT signing key was not found.', 'jwks_key_not_found');
    return crypto.subtle.importKey(
      'jwk',
      jwk as JsonWebKey,
      { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' },
      false,
      ['verify'],
    );
  }

  async authenticate(request: Request): Promise<SpecyIdentity> {
    const authorization = request.headers.get('Authorization') ?? '';
    const match = authorization.match(/^Bearer\s+([^\s]+)$/i);
    if (!match) throw new SpecyAuthError('Bearer token required.', 'missing_bearer');
    const parts = match[1].split('.');
    if (parts.length !== 3) throw new SpecyAuthError('Malformed JWT.', 'invalid_jwt');
    const [headerPart, payloadPart, signaturePart] = parts;
    const header = base64UrlJson(headerPart);
    const claims = base64UrlJson(payloadPart);
    if (header.alg !== 'ES256' || typeof header.kid !== 'string' || !header.kid) {
      throw new SpecyAuthError('Only ES256 JWTs with a key id are accepted.', 'invalid_jwt_algorithm');
    }

    const signature = base64UrlDecode(signaturePart);
    if (signature.byteLength !== 64) throw new SpecyAuthError('JWT signature is invalid.', 'invalid_signature');
    const data = new TextEncoder().encode(`${headerPart}.${payloadPart}`);
    let refreshed = false;
    let key: CryptoKey;
    try {
      key = await this.verificationKey(header.kid);
    } catch (error) {
      if (!(error instanceof SpecyAuthError) || error.code !== 'jwks_key_not_found') throw error;
      refreshed = true;
      key = await this.verificationKey(header.kid, true);
    }
    let valid = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature, data);
    if (!valid && !refreshed) {
      refreshed = true;
      key = await this.verificationKey(header.kid, true);
      valid = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature, data);
    }
    if (!valid) throw new SpecyAuthError('JWT signature is invalid.', 'invalid_signature');

    const issuer = stringClaim(claims, 'iss');
    if (!issuer || issuer !== this.options.expectedIssuer) {
      throw new SpecyAuthError('JWT issuer does not match this binding.', 'issuer_mismatch', 403);
    }

    const nowSeconds = Math.floor(this.now() / 1000);
    const exp = typeof claims.exp === 'number' ? claims.exp : null;
    const nbf = typeof claims.nbf === 'number' ? claims.nbf : null;
    const iat = typeof claims.iat === 'number' ? claims.iat : null;
    if (exp === null || exp <= nowSeconds + 30) throw new SpecyAuthError('JWT is expired.', 'token_expired');
    if (nbf !== null && nbf > nowSeconds + 30) throw new SpecyAuthError('JWT is not active yet.', 'token_not_active');
    if (iat !== null && exp - iat > 3_630) throw new SpecyAuthError('JWT lease is too long.', 'token_lease_too_long');

    const audiences = audienceClaim(claims);
    if (!audiences.includes('specy-customer-app') || !audiences.includes('authenticated')) {
      throw new SpecyAuthError('JWT is not entitled for this customer app.', 'audience_denied', 403);
    }
    const tenantId = stringClaim(claims, 'tenant_id');
    if (!tenantId || tenantId !== this.options.expectedTenantId) {
      throw new SpecyAuthError('JWT tenant does not match this binding.', 'tenant_mismatch', 403);
    }
    const userId = stringClaim(claims, 'sub');
    if (!userId) throw new SpecyAuthError('JWT subject is missing.', 'invalid_subject');
    return {
      userId,
      tenantId,
      subTenantId: stringClaim(claims, 'sub_tenant_id'),
      tenantRoles: stringArrayClaim(claims, 'tenant_roles'),
      isTenantAdmin: claims.is_tenant_admin === true,
      audiences,
      expiresAt: exp,
      claims,
    };
  }
}

async function assertProjectConfig(
  database: D1DatabaseLike,
  expectedTenantId: string,
  expectedProjectId: string,
): Promise<void> {
  const read = async (key: string): Promise<string | null> => {
    const row = await database.prepare('SELECT value FROM _specy_project_config WHERE key = ?').bind(key).first<{ value: string }>();
    return row?.value ?? null;
  };
  const [tenantId, projectId] = await Promise.all([read('expected_tenant_id'), read('expected_project_id')]);
  if (tenantId !== expectedTenantId || projectId !== expectedProjectId) {
    throw new SpecyAuthError('Binding tenant/project configuration does not match.', 'project_config_mismatch', 403);
  }
}

function pointerEscape(value: string): string {
  return value.replace(/~/g, '~0').replace(/\//g, '~1');
}

function fullyCovered(target: string, paths: string[]): boolean {
  return paths.some((path) => path === '' || path === '/' || target === path || target.startsWith(`${path}/`));
}

function overlaps(target: string, paths: string[]): boolean {
  return paths.some((path) => path === '' || path === '/' || target === path
    || target.startsWith(`${path}/`) || path.startsWith(`${target}/`));
}

/** Recursive JSON-pointer read projection; uncovered object keys are omitted. */
export function projectByReadPaths<T>(value: T, paths: string[], base = ''): T | undefined {
  if (value === null || value === undefined) return value;
  if (fullyCovered(base, paths)) return value;
  if (Array.isArray(value)) {
    const result: unknown[] = [];
    value.forEach((entry, index) => {
      const child = `${base}/${index}`;
      if (fullyCovered(child, paths)) result.push(entry);
      else if (overlaps(child, paths)) {
        const projected = projectByReadPaths(entry, paths, child);
        if (projected !== undefined) result.push(projected);
      }
    });
    return result as T;
  }
  if (typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const child = `${base}/${pointerEscape(key)}`;
      if (fullyCovered(child, paths)) result[key] = entry;
      else if (overlaps(child, paths)) {
        const projected = projectByReadPaths(entry, paths, child);
        if (projected !== undefined) result[key] = projected;
      }
    }
    return result as T;
  }
  return undefined;
}

function parseJsonData(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new SpecyDataError('Mirrored JSON data is malformed.', 'invalid_mirror_json');
  }
}

function grantMatches(grant: GrantRow, identity: SpecyIdentity): boolean {
  switch (grant.grantee_kind) {
    case 'tenant': return grant.grantee_id === identity.tenantId;
    case 'user': return grant.grantee_id === identity.userId;
    case 'sub_tenant': return identity.subTenantId !== null && grant.grantee_id === identity.subTenantId;
    case 'tenant_role': return identity.tenantRoles.includes(grant.grantee_id);
    default: return false;
  }
}

export function canAccessEntity(
  row: EntityRow,
  entityType: 'page' | 'object',
  identity: SpecyIdentity,
  grants: GrantRow[],
): boolean {
  if (row.tenant_id !== identity.tenantId || row.status !== 'published') return false;
  const rowProjectId = row.project_id ?? null;
  if (identity.projectId && rowProjectId !== null && rowProjectId !== identity.projectId) return false;
  if (entityType === 'object' && !(row.api_enabled === true || row.api_enabled === 1)) return false;
  const explicit = grants.some((grant) => grant.entity_type === entityType
    && grant.entity_id === row.id && grantMatches(grant, identity));
  if (explicit) return true;
  if (row.sub_tenant_id !== null) {
    return identity.subTenantId === row.sub_tenant_id
      && (row.visibility === 'sub_tenant' || row.visibility === 'public');
  }
  if (row.visibility === 'granted') return false;
  if (row.visibility !== 'public') return false;
  return entityType === 'page' || row.requires_auth === false || row.requires_auth === 0;
}

export class SpecyD1Binding {
  private readonly database: D1DatabaseLike;
  private readonly options: SpecyD1BindingOptions;
  private readonly authenticator: SpecyAuthenticator;
  private configPromise?: Promise<void>;

  constructor(database: unknown, options: SpecyD1BindingOptions) {
    if (!database || typeof database !== 'object' || typeof (database as D1DatabaseLike).prepare !== 'function') {
      throw new SpecyDataError('A native D1 database binding is required.', 'invalid_d1_binding');
    }
    if (!options.expectedProjectId) {
      throw new SpecyDataError('expectedProjectId is required.', 'invalid_runtime_config');
    }
    this.database = database as D1DatabaseLike;
    this.options = options;
    this.authenticator = new SpecyAuthenticator(options);
  }

  private async all<T>(sql: string, params: unknown[]): Promise<T[]> {
    const result = await this.database.prepare(sql).bind(...params).all<T>();
    return result.results ?? [];
  }

  private async first<T>(sql: string, params: unknown[]): Promise<T | null> {
    return this.database.prepare(sql).bind(...params).first<T>();
  }

  private assertIdentity(identity: SpecyIdentity): void {
    if (identity.tenantId !== this.options.expectedTenantId || identity.projectId !== this.options.expectedProjectId) {
      throw new SpecyAuthError('Identity does not match this D1 binding.', 'tenant_mismatch', 403);
    }
  }

  async authenticate(request: Request): Promise<SpecyIdentity> {
    const identity = await this.authenticator.authenticate(request);
    this.configPromise ??= assertProjectConfig(this.database, this.options.expectedTenantId, this.options.expectedProjectId);
    await this.configPromise;
    return { ...identity, projectId: this.options.expectedProjectId };
  }

  private scope(): string {
    return 'tenant_id = ? AND (project_id IS NULL OR project_id = ?)';
  }

  private scopeParams(): unknown[] {
    return [this.options.expectedTenantId, this.options.expectedProjectId];
  }

  private async grants(entityType: 'page' | 'object', identity: SpecyIdentity): Promise<GrantRow[]> {
    this.assertIdentity(identity);
    const table = entityType === 'page' ? 'pages' : 'objects';
    return this.all<GrantRow>(
      `SELECT g.entity_type, g.entity_id, g.grantee_kind, g.grantee_id
       FROM _specy_entry_grants g
       JOIN ${table} e ON e.id = g.entity_id AND g.entity_type = '${entityType}'
       WHERE e.tenant_id = ? AND (e.project_id IS NULL OR e.project_id = ?)`,
      this.scopeParams(),
    );
  }

  async listPages(identity: SpecyIdentity): Promise<EntityRow[]> {
    this.assertIdentity(identity);
    const [rows, grants] = await Promise.all([
      this.all<EntityRow>(`SELECT * FROM pages WHERE ${this.scope()} AND status = 'published'`, this.scopeParams()),
      this.grants('page', identity),
    ]);
    return rows.filter((row) => canAccessEntity(row, 'page', identity, grants));
  }

  async getPage(identity: SpecyIdentity, pageId: string): Promise<EntityRow | null> {
    this.assertIdentity(identity);
    const row = await this.first<EntityRow>(
      `SELECT * FROM pages WHERE ${this.scope()} AND id = ? AND status = 'published'`,
      [...this.scopeParams(), pageId],
    );
    if (!row) return null;
    const grants = await this.grants('page', identity);
    return canAccessEntity(row, 'page', identity, grants) ? row : null;
  }

  private async readPaths(identity: SpecyIdentity): Promise<string[] | null> {
    this.assertIdentity(identity);
    if (identity.subTenantId === null || identity.isTenantAdmin) return null;
    const scopes = ['', identity.subTenantId];
    const policies = await this.all<PolicyRow>(
      'SELECT scope_key, role_name, read_paths_json FROM _specy_role_policies WHERE scope_key IN (?, ?)',
      scopes,
    );
    const paths = new Set<string>();
    for (const policy of policies) {
      if (!identity.tenantRoles.includes(policy.role_name)) continue;
      const parsed = typeof policy.read_paths_json === 'string'
        ? JSON.parse(policy.read_paths_json) as unknown
        : policy.read_paths_json;
      if (Array.isArray(parsed)) {
        for (const path of parsed) if (typeof path === 'string') paths.add(path);
      }
    }
    return [...paths];
  }

  private async projectObject(row: EntityRow, identity: SpecyIdentity, paths?: string[] | null): Promise<EntityRow> {
    const resolvedPaths = paths === undefined ? await this.readPaths(identity) : paths;
    const data = parseJsonData(row.data);
    return { ...row, data: resolvedPaths === null ? data : projectByReadPaths(data, resolvedPaths) };
  }

  async listObjects(identity: SpecyIdentity): Promise<EntityRow[]> {
    this.assertIdentity(identity);
    const [rows, grants, paths] = await Promise.all([
      this.all<EntityRow>(`SELECT * FROM objects WHERE ${this.scope()} AND status = 'published' AND api_enabled = 1`, this.scopeParams()),
      this.grants('object', identity),
      this.readPaths(identity),
    ]);
    const accessible = rows.filter((row) => canAccessEntity(row, 'object', identity, grants));
    const projected: EntityRow[] = [];
    for (const row of accessible) projected.push(await this.projectObject(row, identity, paths));
    return projected;
  }

  async getObject(identity: SpecyIdentity, objectId: string): Promise<EntityRow | null> {
    this.assertIdentity(identity);
    const row = await this.first<EntityRow>(
      `SELECT * FROM objects WHERE ${this.scope()} AND id = ? AND status = 'published' AND api_enabled = 1`,
      [...this.scopeParams(), objectId],
    );
    if (!row) return null;
    const grants = await this.grants('object', identity);
    return canAccessEntity(row, 'object', identity, grants) ? this.projectObject(row, identity) : null;
  }
}

export type SpecyR2Operation = 'read' | 'write' | 'delete' | 'list';

export interface R2ObjectBodyLike {
  key: string;
  size: number;
  uploaded: Date;
  httpMetadata?: { contentType?: string };
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
  blob(): Promise<Blob>;
}

export interface R2BucketLike {
  get?(key: string): Promise<R2ObjectBodyLike | null>;
  put?(key: string, value: ArrayBuffer | ArrayBufferView | string | Blob, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
  delete?(keys: string | string[]): Promise<void>;
  list?(options?: { prefix?: string; delimiter?: string; limit?: number }): Promise<{ objects: Array<{ key: string; size: number; uploaded: Date }>; truncated: boolean }>;
}

export interface SpecyR2CatalogReservation {
  id: string;
  generation: number;
  reservationKey: string;
}

export interface SpecyR2Catalog {
  reserve(input: {
    request: Request;
    key: string;
    sizeBytes: number;
    contentType?: string;
    reservationKey: string;
  }): Promise<SpecyR2CatalogReservation>;
  finalize(input: { request: Request; reservation: SpecyR2CatalogReservation }): Promise<void>;
  release(input: { request: Request; reservation: SpecyR2CatalogReservation }): Promise<void>;
  onDelete(input: { request: Request; key: string }): Promise<void>;
}

export interface SpecyR2BindingOptions extends SpecyAuthOptions {
  expectedProjectId: string;
  /** Prefixes default to only this project's namespace. Shared prefixes require explicit opt-in. */
  allowedPrefixes?: readonly string[];
  /** Defaults to read/list only. Write/delete require explicit opt-in. */
  allowedOperations?: readonly SpecyR2Operation[];
  /** Optional D1 config cross-check for installations that also bind the config DB. */
  configDatabase?: D1DatabaseLike;
  /** Optional shared Specy storage catalog for write/delete accounting. */
  catalog?: SpecyR2Catalog;
}

/** C0 controls and DEL are rejected by char code, keeping regexes control-free. */
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function validKey(key: string): boolean {
  return key.length > 0 && key.length <= 1024 && !key.startsWith('/') && !key.includes('\\')
    && !key.split('/').includes('..') && !hasControlCharacter(key);
}

export class SpecyR2Binding {
  private readonly bucket: R2BucketLike;
  private readonly options: SpecyR2BindingOptions;
  private readonly authenticator: SpecyAuthenticator;
  private readonly prefixes: string[];
  private readonly operations: Set<SpecyR2Operation>;
  private configPromise?: Promise<void>;

  constructor(bucket: unknown, options: SpecyR2BindingOptions) {
    if (!bucket || typeof bucket !== 'object') throw new SpecyDataError('An R2 bucket binding is required.', 'invalid_r2_binding');
    if (!options.expectedProjectId) throw new SpecyDataError('expectedProjectId is required.', 'invalid_runtime_config');
    this.bucket = bucket as R2BucketLike;
    this.options = options;
    this.authenticator = new SpecyAuthenticator(options);
    this.prefixes = [...(options.allowedPrefixes ?? [`tenants/${options.expectedTenantId}/projects/${options.expectedProjectId}/`])];
    if (this.prefixes.length === 0 || this.prefixes.some((prefix) => !validKey(prefix) || !prefix.endsWith('/'))) {
      throw new SpecyDataError('R2 prefixes must be non-empty, safe, relative paths ending in /.', 'invalid_r2_prefix');
    }
    this.operations = new Set(options.allowedOperations ?? ['read', 'list']);
    for (const operation of this.operations) {
      if (!['read', 'write', 'delete', 'list'].includes(operation)) {
        throw new SpecyDataError('Unsupported R2 operation.', 'invalid_r2_operation');
      }
    }
    if (this.operations.has('read') && typeof this.bucket.get !== 'function'
      || this.operations.has('write') && typeof this.bucket.put !== 'function'
      || this.operations.has('delete') && typeof this.bucket.delete !== 'function'
      || this.operations.has('list') && typeof this.bucket.list !== 'function') {
      throw new SpecyDataError('R2 binding does not implement an allowed operation.', 'invalid_r2_binding');
    }
  }

  async authenticate(request: Request): Promise<SpecyIdentity> {
    const identity = await this.authenticator.authenticate(request);
    if (this.options.configDatabase) {
      this.configPromise ??= assertProjectConfig(
        this.options.configDatabase,
        this.options.expectedTenantId,
        this.options.expectedProjectId,
      );
      await this.configPromise;
    }
    return { ...identity, projectId: this.options.expectedProjectId };
  }

  private authorize(identity: SpecyIdentity, operation: SpecyR2Operation, key: string, allowExactPrefix = false): void {
    if (identity.tenantId !== this.options.expectedTenantId || identity.projectId !== this.options.expectedProjectId) {
      throw new SpecyAuthError('Identity does not match this R2 binding.', 'tenant_mismatch', 403);
    }
    if (!this.operations.has(operation)) throw new SpecyAuthError('R2 operation is not allowed.', 'operation_denied', 403);
    if (!validKey(key)) throw new SpecyDataError('Invalid R2 key.', 'invalid_r2_key');
    const allowed = this.prefixes.some((prefix) => key.startsWith(prefix) && (allowExactPrefix || key.length > prefix.length));
    if (!allowed) throw new SpecyAuthError('R2 key prefix is not allowed.', 'prefix_denied', 403);
  }

  async get(request: Request, key: string): Promise<R2ObjectBodyLike | null> {
    const identity = await this.authenticate(request);
    this.authorize(identity, 'read', key);
    return this.bucket.get!(key);
  }

  async put(request: Request, key: string, value: ArrayBuffer | ArrayBufferView | string | Blob, options?: { httpMetadata?: { contentType?: string }; reservationKey?: string }): Promise<unknown> {
    const identity = await this.authenticate(request);
    this.authorize(identity, 'write', key);
    const catalog = this.options.catalog;
    if (!catalog) return this.bucket.put!(key, value, options);
    const sizeBytes = typeof value === 'string'
      ? new TextEncoder().encode(value).byteLength
      : value instanceof Blob ? value.size : value.byteLength;
    const reservation = await catalog.reserve({
      request,
      key,
      sizeBytes,
      contentType: options?.httpMetadata?.contentType,
      reservationKey: options?.reservationKey ?? crypto.randomUUID(),
    });
    try {
      const result = await this.bucket.put!(key, value, options);
      await catalog.finalize({ request, reservation });
      return result;
    } catch (error) {
      await catalog.release({ request, reservation });
      throw error;
    }
  }

  async delete(request: Request, keys: string | string[]): Promise<void> {
    const identity = await this.authenticate(request);
    const values = Array.isArray(keys) ? keys : [keys];
    if (values.length === 0 || values.length > 100) throw new SpecyDataError('Invalid R2 delete batch.', 'invalid_r2_batch');
    for (const key of values) this.authorize(identity, 'delete', key);
    await this.bucket.delete!(values);
    if (this.options.catalog) {
      for (const key of values) await this.options.catalog.onDelete({ request, key });
    }
  }

  async list(request: Request, prefix?: string): Promise<{ objects: Array<{ key: string; size: number; uploaded: Date }>; truncated: boolean }> {
    const identity = await this.authenticate(request);
    const effective = prefix ?? this.prefixes[0];
    this.authorize(identity, 'list', effective, true);
    return this.bucket.list!({ prefix: effective, limit: 100 });
  }
}

export interface HttpSpecyR2CatalogOptions {
  apiOrigin: string;
  registryId: string;
  projectId: string;
  fetchFn?: typeof fetch;
}

/** HTTP catalog adapter for customer workers; object bytes never pass through Core. */
export function createHttpSpecyR2Catalog(options: HttpSpecyR2CatalogOptions): SpecyR2Catalog {
  const fetchFn = options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
  const origin = options.apiOrigin.replace(/\/$/, '');
  const call = async (request: Request, path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const authorization = request.headers.get('Authorization');
    if (!authorization) throw new SpecyAuthError('Catalog request requires authentication.', 'catalog_auth_required', 401);
    const response = await fetchFn(`${origin}/api/plugin/pluradash/r2/storage${path}`, {
      method: 'POST',
      headers: { Authorization: authorization, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ ...body, registryId: options.registryId, projectId: options.projectId }),
    });
    const payload = await response.json().catch(() => null) as (Record<string, unknown> & { error?: string; code?: string }) | null;
    if (!response.ok) {
      throw new SpecyAuthError(
        payload?.error ?? `Catalog request failed with HTTP ${response.status}.`,
        payload?.code ?? 'catalog_request_failed',
        response.status,
      );
    }
    return payload ?? {};
  };
  return {
    async reserve({ request, key, sizeBytes, contentType, reservationKey }) {
      const result = await call(request, '/reservations', {
        objectKey: key,
        sizeBytes,
        contentType,
        reservationKey,
      });
      return {
        id: String(result.id ?? ''),
        generation: Number(result.generation ?? 0),
        reservationKey: String(result.reservationKey ?? reservationKey),
      };
    },
    async finalize({ request, reservation }) {
      await call(request, `/${encodeURIComponent(reservation.id)}/finalize`, { generation: reservation.generation });
    },
    async release({ request, reservation }) {
      await call(request, `/${encodeURIComponent(reservation.id)}/release`, { generation: reservation.generation });
    },
    async onDelete({ request, key }) {
      await call(request, '/objects/delete', { objectKey: key });
    },
  };
}

export function createSpecyD1Binding(database: unknown, options: SpecyD1BindingOptions): SpecyD1Binding {
  return new SpecyD1Binding(database, options);
}

export function createSpecyR2Binding(bucket: unknown, options: SpecyR2BindingOptions): SpecyR2Binding {
  return new SpecyR2Binding(bucket, options);
}
