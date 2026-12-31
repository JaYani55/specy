import { Hono, type Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { createSupabaseAdminClient, createSupabaseClient, hasSupabaseAdminCredential, type Env } from '../lib/supabase';
import { getOptionalAuthSession, parseBearerToken, requireAppRole, requireAuthSession } from '../lib/auth';
import { enforcePublishTokenGate } from '../lib/publishTokenGate';
import { validateOutboundHttpUrl } from '../lib/urlSafety';
import {
  buildRevalidationSecretName,
  deleteManagedSecret,
  getManagedSecretValue,
  upsertManagedSecret,
  getRevalidationSecretNamespace,
} from '../lib/managedSecrets';
import {
  normalizeSchemaIntegrationRequirements,
  type SchemaIntegrationRequirementsRecord,
} from '../lib/schemaRouting';
import {
  buildTargetRevalidationPath,
  completeSchemaRegistration,
  getSchemaFrontendTargets,
  replaceSchemaFrontendTargets,
  type SchemaRegistrationPayload,
  type SchemaFrontendTargetInput,
} from '../lib/schemaRegistration';
import { getSchemaSpecBundle } from '../lib/specRegistry';
import { getPublicWorkerUrl } from '../lib/systemConfig';
import { buildFrontendIntegrationManifest, type ManifestSchema } from '../lib/frontendManifest';
import { validateSchemaSystemDataPatch } from '../lib/schemaSystemData';
import { parseSchemaDefinitionPatch, updateSchemaDefinition } from '../lib/schemaDefinition';
import { normalizeSchemaPageSlug } from '../lib/schemaPages';
import { validateSchemaContent } from '../lib/schemaContentValidation';
import { sanitizeRevalidationDiagnostic } from '../lib/revalidationDiagnostics';
import {
  isRevalidationSecretValid,
  pageRevalidationEventName,
  triggerPageRevalidation,
  type PageRevalidationOutcome,
  type PageRevalidationTriggerInput,
} from '../lib/schemaRevalidation';
import { createEventPageAggregate, EventPageAggregateError, parseEventPageCreateInput, updateEventPageAggregate } from '../lib/eventPageAggregates';
import { resolvePublicSchema, schemaNotFoundMessage, type PublicSchemaRow } from '../lib/schemaLookup';
import { createRepositorySchema, getRepositorySchemaExport } from '../lib/repositorySchemas';
import { BindingValidationError } from '../lib/bindingValidation';
import { assertContentVersion, ContentVersionConflict, parseExpectedVersion } from '../lib/contentVersion';
import { authorizeContentRow, authorizeSchemaSlug } from '../lib/projectAuthz';
import {
  applyDefaultPublicEventInclude,
  parsePublicEntityIncludes,
  projectPublicEventRelations,
  projectPublicProductRelations,
  type PublicEventProduct,
  type PublicEventReference,
  type PublicPageRecord,
} from '../lib/publicEntityProjection';

const schemas = new Hono<{ Bindings: Env }>();

interface SchemaRow {
  slug: string;
  api_slug: string;
  name: string;
  description: string | null;
  registration_status: string | null;
  is_default: boolean | null;
  frontend_url: string | null;
  slug_structure: string | null;
  integration_requirements: SchemaIntegrationRequirementsRecord | null;
  content_scope?: 'page-collection' | 'single-page' | null;
  page_target?: Record<string, unknown> | null;
  entity_kind?: 'page' | 'service-product' | 'event';
  definition_revision?: number;
  editor_config?: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

interface SchemaSecretStatusRow {
  id: string;
  slug: string;
  frontend_url: string | null;
  revalidation_endpoint: string | null;
  revalidation_secret: string | null;
  revalidation_secret_name: string | null;
  registration_status: string;
  slug_structure?: string | null;
  integration_requirements?: SchemaIntegrationRequirementsRecord | null;
}

interface PublishedSchemaPageRow {
  id: string;
  slug: string;
  name: string;
  status: 'published';
  content: Record<string, unknown>;
  domain_url: string | null;
  updated_at: string;
  published_at: string | null;
}

function buildSpecSections(
  schema: {
    id: string;
    name: string;
    slug: string;
    api_slug: string;
    description: string | null;
    registration_status: string;
    is_default?: boolean | null;
    created_at?: string;
    updated_at?: string;
    schema: Record<string, unknown>;
    llm_instructions: string | null;
    frontend_url: string | null;
    revalidation_endpoint: string | null;
    registration_code: string | null;
    slug_structure: string;
    integration_requirements: SchemaIntegrationRequirementsRecord | null;
    entity_kind?: 'page' | 'service-product' | 'event';
    definition_revision?: number;
    editor_config?: Record<string, unknown>;
  },
  count: number,
  baseUrl: string,
  specBundle?: {
    main_spec: {
      slug: string;
      name: string;
      description: string | null;
      status: string;
      is_public: boolean;
    } | null;
    attached_specs: Array<{
      slug: string;
      name: string;
      description: string | null;
      status: string;
      is_public: boolean;
      is_main: boolean;
    }>;
  },
  targets: Array<{ target_key: string; kind: 'collection-slot' | 'detail-page'; host_path: string; placement_key: string | null }> = [],
): string[] {
  const requirements = normalizeSchemaIntegrationRequirements(schema.integration_requirements);
  const expectedSlugStructure = requirements.required_slug_structure || schema.slug_structure || '/:slug';
  const pagesUrl = `${baseUrl}/api/schemas/${schema.api_slug}/pages`;

  const lines: string[] = [
    '='.repeat(60),
    `SCHEMA SPECIFICATION: ${schema.name}`,
    '='.repeat(60),
    '',
    `Name: ${schema.name}`,
    `Slug: ${schema.slug}`,
    `API slug: ${schema.api_slug}`,
    `Status: ${schema.registration_status}`,
    `Entity kind: ${schema.entity_kind || 'page'}`,
    `Definition revision: ${schema.definition_revision || 1}`,
    `Editor hints: ${JSON.stringify(schema.editor_config || {})}`,
    `Default: ${schema.is_default ? 'Yes' : 'No'}`,
    `Pages using this schema: ${count ?? 0}`,
    schema.created_at ? `Created: ${schema.created_at}` : null,
    schema.updated_at ? `Updated: ${schema.updated_at}` : null,
    '',
  ].filter((line): line is string => line !== null);

  if (schema.description) {
    lines.push('--- DESCRIPTION ---', schema.description, '');
  }

  lines.push(
    '--- REQUIREMENTS ---',
    '',
    targets.length > 0
      ? '- Frontend targets: content may be rendered in collection slots and/or optional detail pages.'
      : `- Legacy public route shape: ${expectedSlugStructure}`,
    `- Route ownership: ${requirements.route_ownership}`,
    `- Canonical frontend URL: ${requirements.canonical_frontend_url || 'Not fixed by schema'}`,
    `- Temporary frontend URLs allowed: ${requirements.allow_temporary_frontend_urls ? 'Yes' : 'No'}`,
    `- Preferred page discovery: ${requirements.page_discovery_mode}`,
    `- Published pages API: ${pagesUrl}`,
    '',
  );

  if (targets.length > 0) {
    lines.push('Target contract:', ...targets.map((target) =>
      target.kind === 'collection-slot'
        ? `- ${target.target_key}: collection-slot at ${target.host_path}, placement key ${target.placement_key || '(missing)'}`
        : `- ${target.target_key}: detail-page at ${target.host_path}`,
    ), '');
  }

  if (requirements.schema_identification_hint) {
    lines.push(`- Schema identification hint: ${requirements.schema_identification_hint}`);
  }

  if (requirements.registration_notes) {
    lines.push(`- Registration notes: ${requirements.registration_notes}`);
  }

  lines.push('');

  lines.push(
    '--- DO NOT CHANGE ---',
    '',
    requirements.route_ownership === 'isolated'
      ? '- Keep the implementation isolated to the configured route space. Do not replace unrelated dynamic routes.'
      : requirements.route_ownership === 'shared-layout-only'
        ? '- Existing routes may only be touched for shared layout or styling concerns.'
        : '- Existing routes may be modified if required, but preserve the final route shape and registration contract.',
    requirements.canonical_frontend_url && !requirements.allow_temporary_frontend_urls
      ? `- Register only against the canonical frontend URL ${requirements.canonical_frontend_url}.`
      : '- Confirm the final production frontend URL before registration whenever possible.',
    '',
  );

  lines.push(
    '--- DATA SOURCE ---',
    '',
    'Use the schema-scoped published pages API instead of inferring schema membership from raw table reads whenever possible.',
    `GET ${pagesUrl}`,
    'Returns only these fields for published pages:',
    '  - id',
    '  - slug',
    '  - name',
    '  - status',
    '  - content',
    '  - domain_url',
    '  - updated_at',
    '',
  );
  if (schema.entity_kind === 'event') {
    lines.push(
      'Event Pages include a revalidation/build-time relations.event snapshot by default with allow-listed schedule, registration_status, participant_min, and participant_max fields.',
      'Use ?include=entity,event,product to request the event entity identity and an eligible published product relation. The generated Product Object is the canonical dynamic operational data stream.',
      'Operational facts are not copied into page content; private company, meeting, staff, and scheduler status fields are never public.',
      '',
    );
  }

  lines.push(
    '--- SCHEMA DEFINITION ---',
    '',
    JSON.stringify(schema.schema, null, 2),
    '',
  );

  if (specBundle?.main_spec || (specBundle?.attached_specs.length ?? 0) > 0) {
    const mainSpec = specBundle?.main_spec ?? null;
    const attachedSpecs = specBundle?.attached_specs ?? [];
    lines.push('--- SPEC REGISTRY ---', '');

    if (mainSpec) {
      lines.push(
        `Main spec: ${mainSpec.name} (${mainSpec.slug})`,
        `Main spec status: ${mainSpec.status}`,
        `Main spec visibility: ${mainSpec.is_public ? 'public' : 'private'}`,
      );

      if (mainSpec.description) {
        lines.push(`Main spec description: ${mainSpec.description}`);
      }

      lines.push('');
    }

    const secondarySpecs = attachedSpecs.filter((spec) => !spec.is_main);
    if (secondarySpecs.length > 0) {
      lines.push('Additional attached specs:');
      secondarySpecs.forEach((spec) => {
        lines.push(`- ${spec.name} (${spec.slug}) [${spec.status}${spec.is_public ? ', public' : ', private'}]`);
      });
      lines.push('');
    }
  }

  lines.push(
    '--- CONTENT BLOCK TYPES ---',
    '',
    'ContentBlock is a union type. Each block has { id: string, type: string } plus type-specific fields:',
    '',
    '  text:    { content: string }',
    '  heading: { content: string, level: "heading1" | "heading2" | "heading3" | "heading4" | "heading5" | "heading6" }',
    '  image:   { src: string, alt: string, caption?: string, width?: number, height?: number }',
    '  quote:   { text: string, author?: string, source?: string }',
    '  list:    { style: "ordered" | "unordered", items: string[] }',
    '  video:   { src: string, provider: "youtube" | "vimeo" | "other", caption?: string }',
    '',
    'Block IDs follow the pattern: ${prefix}-${timestamp}-${random}',
    '',
  );

  lines.push(
    '--- REVALIDATION ---',
    '',
    '- The CMS derives collection paths from target host_path and detail paths from the target host_path with :slug replaced.',
    '- A collection-slot revalidates its host path (for example /); URL fragments such as #posts are frontend-only and are never sent.',
    '- Your revalidation endpoint should accept Authorization: Bearer <secret>.',
    '- The CMS sends ?path=<full-route-path> and ?slug=<bare-page-slug>.',
    '- Use the full path as the primary invalidation target.',
    '',
  );

  if (schema.llm_instructions) {
    lines.push('--- LLM INSTRUCTIONS ---', '', schema.llm_instructions, '');
  }

  if (schema.frontend_url) {
    lines.push(
      '--- FRONTEND INFO ---',
      '',
      `Frontend URL: ${schema.frontend_url}`,
      `Slug Structure: ${schema.slug_structure}`,
      `Revalidation Endpoint: ${schema.revalidation_endpoint || 'Not configured'}`,
      '',
    );
  }

  if (schema.registration_status === 'waiting' && schema.registration_code) {
    lines.push(
      '--- REGISTRATION ---',
      '',
      `Registration Code: ${schema.registration_code}`,
      '',
      'Register only after the frontend is reachable and verified.',
      `POST ${baseUrl}/api/schemas/${schema.api_slug}/register`,
      '',
      'Request body (JSON):',
      JSON.stringify({
        code: schema.registration_code,
        frontend_url: requirements.canonical_frontend_url || 'https://your-frontend.com',
        revalidation_endpoint: '/api/revalidate',
        revalidation_secret: 'your-shared-secret',
        ...(targets.length > 0
          ? { targets: targets.map((target) => ({
            target_key: target.target_key,
            kind: target.kind,
            host_path: target.host_path,
            ...(target.kind === 'collection-slot' ? { placement_key: target.placement_key } : {}),
          })) }
          : { slug_structure: expectedSlugStructure }),
      }, null, 2),
      '',
    );
  }

  lines.push('='.repeat(60));
  return lines;
}

type ManagedSecretWarningCode = 'supabase_admin_credential' | 'secrets_encryption_key' | 'both_worker_keys' | 'managed_secret_access';

interface SchemaSecretStatusResult {
  schema: SchemaSecretStatusRow | null;
  managementAvailable: boolean;
  warning: string | null;
  warningCode: ManagedSecretWarningCode | null;
}

interface SchemaTemplateRow {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  icon: string | null;
  schema: Record<string, unknown>;
  llm_instructions: string | null;
  source_schema_id: string | null;
  external_source_url: string | null;
  created_at: string;
  updated_at: string;
}

interface SchemaTemplateInput {
  name: string;
  slug?: string;
  description?: string | null;
  icon?: string | null;
  schema: Record<string, unknown>;
  llm_instructions?: string | null;
  source_schema_id?: string | null;
  external_source_url?: string | null;
}

function generateSlug(value: string): string {
  return value
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'template';
}

async function ensureUniqueTemplateSlug(
  client: Awaited<ReturnType<typeof createSupabaseClient>>,
  requestedSlug: string,
): Promise<string> {
  const baseSlug = generateSlug(requestedSlug);
  let candidate = baseSlug;
  let suffix = 2;

  while (true) {
    const { data, error } = await client
      .from('page_schema_templates')
      .select('id')
      .eq('slug', candidate)
      .limit(1);

    if (error) {
      throw new Error(error.message);
    }

    if (!data || data.length === 0) {
      return candidate;
    }

    candidate = `${baseSlug}-${suffix}`;
    suffix += 1;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseTemplateInput(payload: unknown): SchemaTemplateInput {
  const raw = isRecord(payload) && isRecord(payload.template) ? payload.template : payload;

  if (!isRecord(raw)) {
    throw new Error('Template payload must be a JSON object.');
  }

  if (typeof raw.name !== 'string' || !raw.name.trim()) {
    throw new Error('Template name is required.');
  }

  if (!isRecord(raw.schema)) {
    throw new Error('Template schema must be a JSON object.');
  }

  return {
    name: raw.name.trim(),
    slug: typeof raw.slug === 'string' && raw.slug.trim() ? raw.slug.trim() : undefined,
    description: typeof raw.description === 'string' ? raw.description.trim() : null,
    icon: typeof raw.icon === 'string' && raw.icon.trim() ? raw.icon.trim() : null,
    schema: raw.schema,
    llm_instructions: typeof raw.llm_instructions === 'string' ? raw.llm_instructions : null,
    source_schema_id: typeof raw.source_schema_id === 'string' && raw.source_schema_id.trim() ? raw.source_schema_id.trim() : null,
    external_source_url: typeof raw.external_source_url === 'string' && raw.external_source_url.trim() ? raw.external_source_url.trim() : null,
  };
}

async function saveSchemaTemplate(
  client: Awaited<ReturnType<typeof createSupabaseClient>>,
  input: SchemaTemplateInput,
  options?: { preferProvidedSlug?: boolean },
): Promise<SchemaTemplateRow> {
  const slug = options?.preferProvidedSlug && input.slug
    ? generateSlug(input.slug)
    : await ensureUniqueTemplateSlug(client, input.slug || input.name);

  const { data, error } = await client
    .from('page_schema_templates')
    .insert({
      name: input.name,
      slug,
      description: input.description ?? null,
      icon: input.icon ?? '🧩',
      schema: input.schema,
      llm_instructions: input.llm_instructions ?? null,
      source_schema_id: input.source_schema_id ?? null,
      external_source_url: input.external_source_url ?? null,
    })
    .select('*')
    .single();

  if (error) {
    throw new Error(error.message);
  }

  return data as SchemaTemplateRow;
}

function isManagedSecretUnavailableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('SS_SUPABASE_SECRET_KEY is not bound')
    || message.includes('Secret "SUPABASE_SECRET_KEY" not found')
    || message.includes('SECRETS_ENCRYPTION_KEY is not configured');
}

function getManagedSecretUnavailableCode(env: Env, error?: unknown): ManagedSecretWarningCode {
  const message = error instanceof Error ? error.message : String(error ?? '');
  const adminMissing = !hasSupabaseAdminCredential(env)
    || message.includes('SS_SUPABASE_SECRET_KEY is not bound')
    || message.includes('Secret "SUPABASE_SECRET_KEY" not found');
  const encryptionKeyMissing = !env.SECRETS_ENCRYPTION_KEY
    || message.includes('SECRETS_ENCRYPTION_KEY is not configured');

  if (adminMissing && encryptionKeyMissing) return 'both_worker_keys';
  if (adminMissing) return 'supabase_admin_credential';
  if (encryptionKeyMissing) return 'secrets_encryption_key';
  return 'managed_secret_access';
}

function getManagedSecretUnavailableMessage(env: Env, error?: unknown): string {
  switch (getManagedSecretUnavailableCode(env, error)) {
    case 'supabase_admin_credential': return 'Worker Supabase admin credential is missing or unavailable.';
    case 'secrets_encryption_key': return 'Worker secret SECRETS_ENCRYPTION_KEY is missing.';
    case 'both_worker_keys': return 'Worker Supabase admin credential and SECRETS_ENCRYPTION_KEY are missing.';
    default: return 'Worker managed-secret access failed; check its bindings and secret store.';
  }
}

// `sessionToken` is always the caller's exchanged session JWT (auth.token);
// the raw `spc_…` bearer must never reach PostgREST
// (specs/auth/api-tokens.md §4 pitfall).
async function readSchemaSecretStatusWithUserToken(env: Env, slug: string, sessionToken: string): Promise<SchemaSecretStatusRow | null> {
  const supabase = await createSupabaseClient(env, sessionToken);
  const { data, error } = await supabase
    .from('page_schemas')
    .select('id, slug, frontend_url, revalidation_endpoint, revalidation_secret, revalidation_secret_name, registration_status')
    .eq('api_slug', slug)
    .single();

  if (error) {
    if (error.code === 'PGRST116') {
      return null;
    }
    throw new Error(error.message);
  }

  return data as SchemaSecretStatusRow;
}

async function migrateLegacyRevalidationSecret(env: Env, schema: SchemaSecretStatusRow): Promise<SchemaSecretStatusRow> {
  if (!schema.revalidation_secret || schema.revalidation_secret_name) {
    return schema;
  }

  const secretName = buildRevalidationSecretName(schema.id);
  await upsertManagedSecret(env, {
    name: secretName,
    namespace: getRevalidationSecretNamespace(),
    value: schema.revalidation_secret,
    metadata: {
      schema_id: schema.id,
      schema_slug: schema.slug,
      frontend_url: schema.frontend_url,
    },
  });

  const admin = await createSupabaseAdminClient(env);
  const { error } = await admin
    .from('page_schemas')
    .update({
      revalidation_secret_name: secretName,
      revalidation_secret: null,
    })
    .eq('id', schema.id);

  if (error) {
    throw new Error(error.message);
  }

  return {
    ...schema,
    revalidation_secret: null,
    revalidation_secret_name: secretName,
  };
}

/**
 * Backend-side ISR push after page writes (create/update/publish, drafts
 * included). Reads the schema's revalidation configuration with the admin
 * client and fires one POST per enabled frontend target. Never throws and
 * never blocks the write operation; failures are reported in the response.
 */
async function pushPageRevalidation(env: Env, schemaId: string, input: PageRevalidationTriggerInput): Promise<PageRevalidationOutcome | null> {
  const admin = await createSupabaseAdminClient(env);
  const { data: revalSchema } = await admin
    .from('page_schemas')
    .select('id, api_slug, frontend_url, revalidation_endpoint, revalidation_secret, revalidation_secret_name, registration_status, slug_structure')
    .eq('id', schemaId)
    .maybeSingle();
  if (!revalSchema) return null;
  return await triggerPageRevalidation(env, revalSchema, input);
}

/**
 * Stateless draft delivery check ("Variante B"): the request may read draft
 * content when it carries the schema's revalidation secret as a Bearer token
 * and asks for drafts (include_drafts=true or preview=1).
 */
async function hasDraftDeliveryAccess(
  env: Env,
  c: { req: { header: (name: string) => string | undefined } },
  schemaId: string,
): Promise<boolean> {
  const token = parseBearerToken(c.req.header('Authorization'));
  if (!token) return false;
  const admin = await createSupabaseAdminClient(env);
  const { data: secretRow } = await admin
    .from('page_schemas')
    .select('revalidation_secret, revalidation_secret_name')
    .eq('id', schemaId)
    .maybeSingle();
  if (!secretRow) return false;
  return await isRevalidationSecretValid(env, secretRow, token);
}

async function getSchemaSecretStatus(
  env: Env,
  slug: string,
  options?: { token?: string; allowReadonlyFallback?: boolean; migrateLegacy?: boolean },
): Promise<SchemaSecretStatusResult> {
  if (!hasSupabaseAdminCredential(env)) {
    if (options?.allowReadonlyFallback && options.token) {
      return {
        schema: await readSchemaSecretStatusWithUserToken(env, slug, options.token),
        managementAvailable: false,
        warning: getManagedSecretUnavailableMessage(env),
        warningCode: getManagedSecretUnavailableCode(env),
      };
    }

    throw new Error('SS_SUPABASE_SECRET_KEY is not bound and SUPABASE_SECRET_KEY fallback is missing.');
  }
  try {
    const admin = await createSupabaseAdminClient(env);
    const { data, error } = await admin
      .from('page_schemas')
      .select('id, slug, frontend_url, revalidation_endpoint, revalidation_secret, revalidation_secret_name, registration_status')
      .eq('api_slug', slug)
      .single();

    if (error) {
      if (error.code === 'PGRST116') {
        return {
          schema: null,
          managementAvailable: true,
          warning: null,
          warningCode: null,
        };
      }
      throw new Error(error.message);
    }

    const row = data as SchemaSecretStatusRow;
    if (options?.migrateLegacy === false || !row.revalidation_secret || row.revalidation_secret_name) {
      return {
        schema: row,
        managementAvailable: true,
        warning: null,
        warningCode: null,
      };
    }

    return {
      schema: await migrateLegacyRevalidationSecret(env, row),
      managementAvailable: true,
      warning: null,
      warningCode: null,
    };
  } catch (error) {
    if (options?.allowReadonlyFallback && options.token && isManagedSecretUnavailableError(error)) {
      return {
        schema: await readSchemaSecretStatusWithUserToken(env, slug, options.token),
        managementAvailable: false,
        warning: getManagedSecretUnavailableMessage(env, error),
        warningCode: getManagedSecretUnavailableCode(env, error),
      };
    }

    throw error;
  }
}

const PUBLIC_SPEC_COLUMNS = 'id, slug, api_slug, name, description, schema, llm_instructions, registration_status, frontend_url, revalidation_endpoint, slug_structure, integration_requirements, is_default, created_at, updated_at, tenant_id, entity_kind, definition_revision, editor_config, content_scope, api_token_required';

async function resolveRegisteredSpec(c: Context<{ Bindings: Env }>, slug: string): Promise<{ schema: PublicSchemaRow } | { response: Response }> {
  // Public specs and pages share the same admin resolver and publication gate.
  // The explicit projection never returns registration codes or revalidation secrets.
  const admin = await createSupabaseAdminClient(c.env);
  const resolution = await resolvePublicSchema(admin, slug, PUBLIC_SPEC_COLUMNS);
  if (!resolution.schema) return { response: c.json({ error: schemaNotFoundMessage(slug, resolution.hint) }, 404) };
  const schema = resolution.schema;
  if (schema.registration_status !== 'registered') {
    return { response: c.json({ error: `Schema "${slug}" is not publicly registered` }, 404) };
  }
  if (schema.tenant_id) {
    const gate = await enforcePublishTokenGate(c.env, c.req.header('Authorization'), {
      tenantId: schema.tenant_id,
      surface: 'pages',
      resourceId: schema.id,
      apiTokenRequired: schema.api_token_required,
    });
    if (!gate.ok) return { response: c.json({ error: gate.error }, gate.status) };
  }
  return { schema };
}

// POST /api/schemas — create in the authorized workspace and assign to one project.
schemas.post('/', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  try {
    const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
    if (!body) return c.json({ error: 'Invalid JSON body.' }, 400);
    return c.json(await createRepositorySchema(c.env, auth, body), 201);
  } catch (error) {
    if (error instanceof BindingValidationError) {
      return c.json({ error: error.message, code: error.code }, error.status as ContentfulStatusCode);
    }
    throw error;
  }
});

// GET /api/schemas — Discovery endpoint: list all available schemas
schemas.get('/', async (c) => {
  // Bearer values may be PATs (`spc_…`) — exchange via getOptionalAuthSession
  // so the client never sees a raw PAT (specs/auth/api-tokens.md §4 pitfall).
  // Anonymous access stays allowed (public discovery).
  const auth = await getOptionalAuthSession(c);
  if (auth instanceof Response) return auth;
  const supabase = await createSupabaseClient(c.env, auth?.token);

  const { data, error } = await supabase
    .from('page_schemas')
    .select('slug, api_slug, name, description, registration_status, is_default, frontend_url, slug_structure, integration_requirements, content_scope, page_target, entity_kind, definition_revision, editor_config, created_at, updated_at')
    .order('is_default', { ascending: false })
    .order('name', { ascending: true });

  if (error) {
    return c.json({ error: 'Failed to fetch schemas' }, 500);
  }

  const baseUrl = await getPublicWorkerUrl(c.env, new URL(c.req.url).origin);

  return c.json({
    service: 'specy-api',
    description: 'Available page schemas. Use the spec_url to fetch the full LLM-readable specification for any schema.',
    mcp_endpoint: `${baseUrl}/mcp`,
    schemas: ((data ?? []) as SchemaRow[]).map((s) => ({
      slug: s.api_slug,
      schema_slug: s.slug,
      api_slug: s.api_slug,
      name: s.name,
      description: s.description,
      status: s.registration_status,
      is_default: s.is_default,
      frontend_url: s.frontend_url,
      slug_structure: s.slug_structure,
      integration_requirements: normalizeSchemaIntegrationRequirements(s.integration_requirements),
      content_scope: s.content_scope || 'page-collection',
      page_target: s.page_target || null,
      entity_kind: s.entity_kind || 'page',
      definition_revision: s.definition_revision || 1,
      editor_config: s.editor_config || {},
      spec_url: `${baseUrl}/api/schemas/${s.api_slug}/spec.txt`,
      spec_json_url: `${baseUrl}/api/schemas/${s.api_slug}/spec`,
      pages_url: `${baseUrl}/api/schemas/${s.api_slug}/pages`,
      register_url: `${baseUrl}/api/schemas/${s.api_slug}/register`,
      created_at: s.created_at,
      updated_at: s.updated_at,
    })),
  });
});

schemas.get('/templates', async (c) => {
  const auth = await requireAppRole(c, 'user');
  if (auth instanceof Response) return auth;

  const supabase = await createSupabaseClient(c.env, auth.token);
  const { data, error } = await supabase
    .from('page_schema_templates')
    .select('*')
    .order('created_at', { ascending: true });

  if (error) {
    return c.json({ error: error.message }, 500);
  }

  return c.json({ templates: (data ?? []) as SchemaTemplateRow[] });
});

schemas.get('/templates/:slug', async (c) => {
  const auth = await requireAppRole(c, 'user');
  if (auth instanceof Response) return auth;

  const slug = c.req.param('slug');
  const supabase = await createSupabaseClient(c.env, auth.token);
  const { data, error } = await supabase
    .from('page_schema_templates')
    .select('*')
    .eq('slug', slug)
    .single();

  if (error || !data) {
    return c.json({ error: `Template "${slug}" not found` }, 404);
  }

  return c.json({ template: data as SchemaTemplateRow });
});

schemas.post('/templates', async (c) => {
  const auth = await requireAppRole(c, 'user');
  if (auth instanceof Response) return auth;

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  try {
    const supabase = await createSupabaseClient(c.env, auth.token);
    const template = await saveSchemaTemplate(supabase, parseTemplateInput(body));
    return c.json({ template }, 201);
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : 'Failed to create template' }, 400);
  }
});

schemas.post('/templates/import', async (c) => {
  const auth = await requireAppRole(c, 'user');
  if (auth instanceof Response) return auth;

  let body: { url?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  if (!body.url) {
    return c.json({ error: 'Missing required field: url' }, 400);
  }

  const validated = validateOutboundHttpUrl(body.url);
  if (!validated.ok) {
    return c.json({ error: validated.error }, 400);
  }

  try {
    const response = await fetch(validated.url.toString(), {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(10000),
    });

    if (!response.ok) {
      return c.json({ error: `Template download failed with status ${response.status}` }, 502);
    }

    const payload = await response.json();
    const supabase = await createSupabaseClient(c.env, auth.token);
    const template = await saveSchemaTemplate(supabase, {
      ...parseTemplateInput(payload),
      external_source_url: validated.url.toString(),
    });

    return c.json({ template }, 201);
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : 'Failed to import template' }, 400);
  }
});

// PATCH /api/schemas/:slug/definition — update the JSON contract with revision checks.
schemas.patch('/:slug/definition', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  await authorizeSchemaSlug(c.env, auth, c.req.param('slug'), 'contentManage');

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  const parsed = parseSchemaDefinitionPatch(body);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);

  const client = await createSupabaseClient(c.env, auth.token);
  const result = await updateSchemaDefinition(client, c.req.param('slug'), parsed.patch);
  return c.json(result.body, result.status as ContentfulStatusCode);
});

// GET /api/schemas/:slug/repository-export — safe Control Center export.
schemas.get('/:slug/repository-export', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  try {
    return c.json(await getRepositorySchemaExport(c.env, auth, c.req.param('slug')));
  } catch (error) {
    if (error instanceof BindingValidationError) {
      return c.json({ error: error.message, code: error.code }, error.status as ContentfulStatusCode);
    }
    throw error;
  }
});

// GET /api/schemas/:slug/spec.txt — LLM-ready plaintext schema specification
schemas.get('/:slug/spec.txt', async (c) => {
  const slug = c.req.param('slug');
  // Bearer values may be PATs — exchange first (specs/auth/api-tokens.md §4).
  const auth = await getOptionalAuthSession(c);
  if (auth instanceof Response) return auth;
  const resolved = await resolveRegisteredSpec(c, slug);
  if ('response' in resolved) return resolved.response;
  const schema = resolved.schema;

  // Count pages using this schema
  const admin = await createSupabaseAdminClient(c.env);
  const { count } = await admin
    .from('pages')
    .select('*', { count: 'exact', head: true })
    .eq('schema_id', schema.id);

  const specBundle = await getSchemaSpecBundle(c.env, { id: schema.id }, { publicOnly: true, token: auth?.token });
  const targets = await getSchemaFrontendTargets(c.env, schema.id, undefined, { publicRead: true });
  const baseUrl = await getPublicWorkerUrl(c.env, new URL(c.req.url).origin);
  const lines = buildSpecSections(schema, count ?? 0, baseUrl, specBundle, targets);
  lines.push(
    '--- CODE BLOCK FIELD TYPE ---',
    '',
    'Schemas may also use the custom field type "CodeBlock[]" for structured code examples.',
    'Each item is typically stored as:',
    '  { id: string, language: string, code: string, label?: string, pattern?: string, frameworks?: string[] }',
    '',
    'The optional items.properties definition can be used to configure placeholders, help text, required flags, and enum options for language, pattern, frameworks, or extra metadata fields.',
    'If frameworks.items.enum is provided, the Page Builder renders a multi-select checkbox group for frameworks.',
    '',
    '='.repeat(60),
  );

  return c.text(lines.join('\n'), 200, {
    'Content-Type': 'text/plain; charset=utf-8',
    'X-Spec-Format': 'raw-text',
  });
});

schemas.get('/:slug/spec', async (c) => {
  const slug = c.req.param('slug');
  // Bearer values may be PATs — exchange first (specs/auth/api-tokens.md §4).
  const auth = await getOptionalAuthSession(c);
  if (auth instanceof Response) return auth;
  const resolved = await resolveRegisteredSpec(c, slug);
  if ('response' in resolved) return resolved.response;
  const schema = resolved.schema;

  const admin = await createSupabaseAdminClient(c.env);
  const { count } = await admin
    .from('pages')
    .select('*', { count: 'exact', head: true })
    .eq('schema_id', schema.id);

  const specBundle = await getSchemaSpecBundle(c.env, { id: schema.id }, { publicOnly: true, token: auth?.token });
  const targets = await getSchemaFrontendTargets(c.env, schema.id, undefined, { publicRead: true });

  return c.json({
    schema: { ...schema, slug: schema.api_slug, schema_slug: schema.slug },
    page_count: count ?? 0,
    main_spec: specBundle.main_spec,
    attached_specs: specBundle.attached_specs,
    integration_requirements: normalizeSchemaIntegrationRequirements(schema.integration_requirements),
    targets,
    spec_text_url: `${await getPublicWorkerUrl(c.env, new URL(c.req.url).origin)}/api/schemas/${slug}/spec.txt`,
    pages_url: `${await getPublicWorkerUrl(c.env, new URL(c.req.url).origin)}/api/schemas/${slug}/pages`,
  });
});

schemas.get('/:slug/manifest', async (c) => {
  const slug = c.req.param('slug');
  const supabase = await createSupabaseAdminClient(c.env);
  const resolution = await resolvePublicSchema(supabase, slug, 'id, slug, api_slug, name, registration_status, content_scope, entity_kind, frontend_url, revalidation_endpoint, slug_structure, integration_requirements');
  if (!resolution.schema) {
    return c.json({ error: schemaNotFoundMessage(slug, resolution.hint) }, 404);
  }
  const schema = resolution.schema as unknown as ManifestSchema;
  if (schema.registration_status !== 'registered') {
    return c.json({ error: `Schema "${slug}" is not publicly registered` }, 404);
  }

  const baseUrl = await getPublicWorkerUrl(c.env, new URL(c.req.url).origin);
  return c.json(await buildFrontendIntegrationManifest(c.env, schema, baseUrl));
});

schemas.post('/:slug/pages', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  let body: unknown;
  try { body = await c.req.json(); } catch { return c.json({ error: 'Invalid JSON body.' }, 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json({ error: 'Request body must be an object.' }, 400);
  const input = body as Record<string, unknown>;
  const client = await createSupabaseClient(c.env, auth.token);
  const { data: schema, error: schemaError } = await client.from('page_schemas')
    .select('id, api_slug, slug, tenant_id, project_id, name, entity_kind, content_scope, definition_revision, schema, frontend_url, slug_structure')
    .eq('api_slug', c.req.param('slug'))
    .maybeSingle();
  if (schemaError) return c.json({ error: schemaError.message }, 500);
  if (!schema) return c.json({ error: 'Schema not found.' }, 404);
  await authorizeContentRow(c.env, auth, schema, 'contentManage');
  if (schema.content_scope === 'single-page') return c.json({ error: 'This is a single-page schema; it cannot receive additional entries.' }, 409);

  if (schema.entity_kind === 'event' || schema.entity_kind === 'service-product') {
    if (input.domain_url !== undefined) return c.json({ error: 'domain_url is not supported for event aggregate creation.' }, 400);
    if (input.status !== undefined && input.status !== 'draft') {
      return c.json({ error: 'Event pages are created as drafts and published separately.' }, 400);
    }
    const parsed = parseEventPageCreateInput(input);
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    try {
      const aggregate = await createEventPageAggregate(client, schema, parsed.value) as {
        event_id: string; page_id: string; page_slug: string; page_status: 'draft'; page_updated_at: string;
      };
      const { data: tenant } = schema.tenant_id
        ? await client.from('tenants').select('slug').eq('id', schema.tenant_id).maybeSingle()
        : { data: null };
      const editorPath = tenant?.slug
        ? `/pages/schema/${encodeURIComponent(tenant.slug)}/${encodeURIComponent(schema.slug)}/edit/${aggregate.page_id}`
        : `/pages/schema/${encodeURIComponent(schema.api_slug)}/edit/${aggregate.page_id}`;
      return c.json({
        success: true,
        event: { id: aggregate.event_id, tenant_id: schema.tenant_id, page_id: aggregate.page_id },
        page: {
          id: aggregate.page_id, schema_id: schema.id, tenant_id: schema.tenant_id,
          name: parsed.value.name, slug: aggregate.page_slug, status: 'draft',
          content: parsed.value.content, updated_at: aggregate.page_updated_at,
        },
        editor_url: `${await getPublicWorkerUrl(c.env, new URL(c.req.url).origin)}${editorPath}`,
      }, 201);
    } catch (error) {
      if (error instanceof EventPageAggregateError) {
        return c.json({ error: error.message, ...(error.code ? { code: error.code } : {}) }, error.status as ContentfulStatusCode);
      }
      return c.json({ error: error instanceof Error ? error.message : 'Event page creation failed.' }, 500);
    }
  }

  if (schema.entity_kind === 'event' || schema.entity_kind === 'service-product') {
    return c.json({ error: 'Catalogue pages are created through the event or product aggregate APIs.', code: 'aggregate_operation_required' }, 409);
  }
  if (Object.prototype.hasOwnProperty.call(input, 'event')) {
    return c.json({ error: 'event details are accepted only by event-classified schemas.' }, 400);
  }
  if (Object.prototype.hasOwnProperty.call(input, 'tenant_id') && input.tenant_id !== schema.tenant_id) {
    return c.json({ error: 'Page tenant must match the owning schema workspace.' }, 409);
  }
  if (typeof input.name !== 'string' || !input.name.trim() || !input.content || typeof input.content !== 'object' || Array.isArray(input.content)) {
    return c.json({ error: 'name and object content are required.' }, 400);
  }
  if (input.status !== undefined && !['draft', 'published'].includes(String(input.status))) {
    return c.json({ error: 'status must be draft or published.' }, 400);
  }
  const pageContent = input.content as Record<string, unknown>;
  if (input.status === 'published') {
    const validation = validateSchemaContent(schema.schema, pageContent);
    if (!validation.ok) return c.json({ error: 'Page content does not satisfy its schema.', details: validation.errors }, 400);
  }
  const requestedSlug = normalizeSchemaPageSlug(typeof input.slug === 'string' && input.slug.trim() ? input.slug : input.name);
  let uniqueSlug = requestedSlug;
  for (let suffix = 2; suffix <= 100; suffix += 1) {
    const { data: matches, error } = await client.from('pages').select('id').eq('slug', uniqueSlug).limit(1);
    if (error) return c.json({ error: error.message }, 500);
    if (!matches?.length) break;
    uniqueSlug = `${requestedSlug}-${suffix}`;
  }
  const pageInsert: Record<string, unknown> = {
    name: input.name.trim(), slug: uniqueSlug, content: pageContent,
    status: input.status ?? 'draft', schema_id: schema.id, owner_user_id: auth.userId,
    ...(typeof schema.project_id === 'string' && schema.project_id ? { project_id: schema.project_id } : {}),
    ...(input.domain_url !== undefined ? { domain_url: input.domain_url } : {}),
  };
  if (schema.tenant_id) pageInsert.tenant_id = schema.tenant_id;
  const { data: page, error: pageError } = await client.from('pages').insert(pageInsert)
    .select('id, slug, name, status, content, schema_id, tenant_id, domain_url, content_version, updated_at, published_at')
    .single();
  if (pageError || !page) return c.json({ error: pageError?.message || 'Failed to create page.' }, pageError?.code === '23505' ? 409 : 500);
  // ISR push: also for draft pages, so the frontend can (re)build preview routes.
  const revalidation = await pushPageRevalidation(c.env, schema.id, {
    page_id: page.id,
    page_slug: page.slug,
    status: page.status as 'draft' | 'published',
    event: 'created',
    content: (page.content ?? null) as Record<string, unknown> | null,
  });
  return c.json({ success: true, page, ...(revalidation ? { revalidation } : {}) }, 201);
});

schemas.get('/:slug/pages', async (c) => {
  const slug = c.req.param('slug');
  // Public delivery must work for tenant-owned schemas without requiring the
  // frontend to have a CMS user JWT. Use the server client for this read path;
  // the query still restricts returned pages to published content below.
  const supabase = await createSupabaseAdminClient(c.env);

  const resolution = await resolvePublicSchema(supabase, slug, 'id, slug, api_slug, tenant_id, name, registration_status, entity_kind, slug_structure, integration_requirements, api_token_required');
  if (!resolution.schema) {
    return c.json({ error: schemaNotFoundMessage(slug, resolution.hint) }, 404);
  }
  const schema = resolution.schema as {
    id: string; slug: string; api_slug: string; tenant_id: string | null;
    name: string; registration_status: string; entity_kind: string | null;
    slug_structure: string; integration_requirements: SchemaIntegrationRequirementsRecord | null; api_token_required?: boolean | null;
  };

  if (schema.registration_status !== 'registered') {
    return c.json({ error: `Schema "${slug}" is not publicly registered` }, 404);
  }
  // Opt-in publish-token gate (read-only; pages surface).
  if (schema.tenant_id) {
    const gate = await enforcePublishTokenGate(c.env, c.req.header('Authorization'), {
      tenantId: schema.tenant_id,
      surface: 'pages',
      resourceId: schema.id,
      apiTokenRequired: (schema as { api_token_required?: boolean | null }).api_token_required,
    });
    if (!gate.ok) return c.json({ error: gate.error }, gate.status);
  }
  const entityKind = (schema.entity_kind || 'page') as 'page' | 'service-product' | 'event';
  const includeQuery = c.req.query('include');
  const includeResult = parsePublicEntityIncludes(includeQuery, entityKind);
  if (!includeResult.ok) return c.json({ error: includeResult.error }, 400);
  const publicIncludes = entityKind === 'event' || entityKind === 'service-product'
    ? applyDefaultPublicEventInclude(includeResult.includes, includeQuery)
    : includeResult.includes;

  let pageQuery = supabase
    .from('pages')
    .select('id, slug, name, status, content, domain_url, updated_at, published_at')
    .eq('schema_id', schema.id)
    .order('updated_at', { ascending: false });
  // Draft delivery ("Variante B"): a frontend presenting the schema's
  // revalidation secret as a Bearer token may fetch drafts (stateless preview
  // rendering). Anonymous and user-session callers only see published pages.
  const draftsAuthorized = (c.req.query('include_drafts') === 'true' || c.req.query('preview') === '1')
    && await hasDraftDeliveryAccess(c.env, c, schema.id);
  pageQuery = draftsAuthorized ? pageQuery.in('status', ['published', 'draft']) : pageQuery.eq('status', 'published');
  if (schema.tenant_id) pageQuery = pageQuery.eq('tenant_id', schema.tenant_id);
  const { data, error } = await pageQuery;

  if (error) return c.json({ error: error.message }, 500);

  let publicPages = (data ?? []) as PublicPageRecord[];
  if (entityKind === 'service-product') {
    const { data: productsData, error: productsError } = await supabase
      .from('service_products')
      .select('id, page_id')
      .eq('tenant_id', schema.tenant_id)
      .is('retired_at', null);
    if (productsError) return c.json({ error: productsError.message }, 500);
    const productRefs = (productsData ?? []).filter((product): product is { id: string; page_id: string } => Boolean(product.page_id));
    const activePageIds = new Set(productRefs.map((product) => product.page_id));
    publicPages = publicPages.filter((page) => activePageIds.has(page.id));
    if (publicIncludes.includeEntity) publicPages = projectPublicProductRelations(publicPages, productRefs);
  } else if (entityKind === 'event') {
    if (!schema.tenant_id) return c.json({ error: 'Event schema is not assigned to a workspace.' }, 404);
    const pageIds = publicPages.map((page) => page.id);
    const { data: eventRows, error: eventError } = pageIds.length
      ? await supabase.from('mentorbooking_events')
        .select('id, page_id, date, time, end_time, duration_minutes, mode, timezone, product_id, registration_status, participant_min, participant_max')
        .eq('tenant_id', schema.tenant_id)
        .in('page_id', pageIds)
      : { data: [], error: null };
    if (eventError) return c.json({ error: eventError.message }, 500);
    const eventRefs = (eventRows ?? []) as PublicEventReference[];
    let eventProducts: PublicEventProduct[] = [];
    if (publicIncludes.includeProduct) {
      const productIds = [...new Set(eventRefs.map((event) => event.product_id).filter((id): id is number => typeof id === 'number'))];
      if (productIds.length) {
        const { data: productRows, error: productError } = await supabase.from('mentorbooking_products')
          .select('id, integration_id, name, product_page_id')
          .eq('tenant_id', schema.tenant_id)
          .is('retired_at', null)
          .in('id', productIds);
        if (productError) return c.json({ error: productError.message }, 500);
        const productPages = (productRows ?? []).filter((product) => typeof product.product_page_id === 'string');
        const productPageIds = productPages.map((product) => product.product_page_id as string);
        const { data: visibleProductPages, error: productPageError } = productPageIds.length
          ? await supabase.from('pages').select('id, slug, schema_id').eq('tenant_id', schema.tenant_id).eq('status', 'published').in('id', productPageIds)
          : { data: [], error: null };
        if (productPageError) return c.json({ error: productPageError.message }, 500);
        const productSchemaIds = [...new Set((visibleProductPages ?? []).map((productPage) => productPage.schema_id).filter((id): id is string => typeof id === 'string'))];
        const { data: visibleProductSchemas, error: productSchemaError } = productSchemaIds.length
          ? await supabase.from('page_schemas').select('id, api_slug').eq('tenant_id', schema.tenant_id).in('entity_kind', ['event', 'service-product']).eq('registration_status', 'registered').in('id', productSchemaIds)
          : { data: [], error: null };
        if (productSchemaError) return c.json({ error: productSchemaError.message }, 500);
        const publicProductSchemaById = new Map((visibleProductSchemas ?? []).map((productSchema) => [productSchema.id, productSchema.api_slug]));
        const visiblePageById = new Map((visibleProductPages ?? []).flatMap((productPage) => {
          const schemaApiSlug = publicProductSchemaById.get(productPage.schema_id);
          return schemaApiSlug ? [[productPage.id, { slug: productPage.slug, schemaApiSlug }] as const] : [];
        }));
        eventProducts = productPages.flatMap((product) => {
          const publicPage = product.product_page_id ? visiblePageById.get(product.product_page_id) : undefined;
          return publicPage
            ? [{ legacy_id: product.id, id: product.integration_id, name: product.name, page_slug: publicPage.slug, schema_api_slug: publicPage.schemaApiSlug }]
            : [];
        });
      }
    }
    publicPages = projectPublicEventRelations(publicPages, eventRefs, eventProducts, publicIncludes);

    // Catalogue: also deliver product-owned pages with product relations.
    const { data: catalogueProducts, error: catalogueProductsError } = await supabase
      .from('service_products')
      .select('id, page_id')
      .eq('tenant_id', schema.tenant_id)
      .is('retired_at', null);
    if (catalogueProductsError) return c.json({ error: catalogueProductsError.message }, 500);
    const catalogueProductRefs = (catalogueProducts ?? []).filter((product): product is { id: string; page_id: string } => Boolean(product.page_id));
    const deliveredPageIds = new Set(publicPages.map((deliveredPage) => deliveredPage.id));
    const productOwnedPages = (data ?? [] as PublicPageRecord[]).filter((cataloguePage) => {
      const owned = catalogueProductRefs.some((catalogueProduct) => catalogueProduct.page_id === cataloguePage.id);
      return owned && !deliveredPageIds.has(cataloguePage.id);
    });
    if (productOwnedPages.length) {
      const projectedProductPages = publicIncludes.includeEntity
        ? projectPublicProductRelations(productOwnedPages, catalogueProductRefs)
        : productOwnedPages;
      publicPages = [...publicPages, ...projectedProductPages];
    }
  }

  const targets = await getSchemaFrontendTargets(c.env, schema.id, undefined, { publicRead: true });

  return c.json({
    schema: {
      slug: schema.api_slug,
      schema_slug: schema.slug,
      api_slug: schema.api_slug,
      name: schema.name,
      entity_kind: entityKind,
      supported_includes: entityKind === 'event' || entityKind === 'service-product' ? ['entity', 'event', 'product'] : [],
      slug_structure: schema.slug_structure,
      integration_requirements: normalizeSchemaIntegrationRequirements(schema.integration_requirements),
      targets,
    },
    pages: publicPages,
    drafts_included: draftsAuthorized,
  });
});

schemas.patch('/:slug/pages/:pageId', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  let body: unknown;
  try { body = await c.req.json(); } catch { return c.json({ error: 'Invalid JSON body.' }, 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json({ error: 'Request body must be an object.' }, 400);
  const input = body as Record<string, unknown>;
  const client = await createSupabaseClient(c.env, auth.token);
  const { data: schema, error: schemaError } = await client.from('page_schemas')
    .select('id, api_slug, tenant_id, project_id, entity_kind, definition_revision, schema')
    .eq('api_slug', c.req.param('slug'))
    .maybeSingle();
  if (schemaError) return c.json({ error: schemaError.message }, 500);
  if (!schema) return c.json({ error: 'Schema not found.' }, 404);
  await authorizeContentRow(c.env, auth, schema, 'contentManage');

  if (schema.entity_kind === 'event' || schema.entity_kind === 'service-product') {
    if (input.event !== undefined) return c.json({ error: 'Operational event schedule changes are managed through the event editor; Pages PATCH updates page content and publication only.' }, 400);
    if (typeof input.tenant_id !== 'string' || input.tenant_id !== schema.tenant_id
      || !Number.isSafeInteger(input.expected_definition_revision) || Number(input.expected_definition_revision) < 1
      || typeof input.expected_page_updated_at !== 'string' || !Number.isFinite(Date.parse(input.expected_page_updated_at))
      || (input.status !== undefined && !['draft', 'published', 'archived'].includes(String(input.status)))
      || (input.domain_url !== undefined)) {
      return c.json({ error: 'Event page updates require the matching tenant_id, expected_definition_revision and expected_page_updated_at; domain_url is not supported.' }, 400);
    }
    if (input.content === undefined && input.name === undefined && input.slug === undefined && input.status === undefined) {
      return c.json({ error: 'Provide content, name, slug, or status to update.' }, 400);
    }
    if (input.content !== undefined && (typeof input.content !== 'object' || input.content === null || Array.isArray(input.content))) {
      return c.json({ error: 'content must be a JSON object.' }, 400);
    }
    if (input.name !== undefined && (typeof input.name !== 'string' || !input.name.trim())) return c.json({ error: 'name must be a non-empty string.' }, 400);
    if (input.slug !== undefined && (typeof input.slug !== 'string' || !input.slug.trim())) return c.json({ error: 'slug must be a non-empty string.' }, 400);
    const { data: eventPageBefore } = await client.from('pages').select('id, slug, status').eq('id', c.req.param('pageId')).maybeSingle();
    try {
      const page = await updateEventPageAggregate(client, schema, c.req.param('pageId'), {
        tenant_id: input.tenant_id,
        expected_definition_revision: Number(input.expected_definition_revision),
        expected_page_updated_at: input.expected_page_updated_at,
        ...(input.content !== undefined ? { content: input.content as Record<string, unknown> } : {}),
        ...(typeof input.name === 'string' ? { name: input.name } : {}),
        ...(typeof input.slug === 'string' ? { slug: input.slug } : {}),
        ...(typeof input.status === 'string' ? { status: input.status as 'draft' | 'published' | 'archived' } : {}),
      });
      const aggregatePage = page as { id?: string; slug?: string; status?: string; content?: Record<string, unknown> | null };
      const revalidation = await pushPageRevalidation(c.env, schema.id, {
        page_id: c.req.param('pageId'),
        page_slug: aggregatePage.slug ?? '',
        status: (aggregatePage.status ?? 'draft') as 'draft' | 'published' | 'archived',
        event: pageRevalidationEventName(eventPageBefore?.status, aggregatePage.status ?? 'draft'),
        content: (aggregatePage.content ?? null) as Record<string, unknown> | null,
      });
      return c.json({ success: true, page, ...(revalidation ? { revalidation } : {}) });
    } catch (error) {
      if (error instanceof EventPageAggregateError) {
        return c.json({ error: error.message, ...(error.code ? { code: error.code } : {}) }, error.status as ContentfulStatusCode);
      }
      return c.json({ error: error instanceof Error ? error.message : 'Event page update failed.' }, 500);
    }
  }
  if (schema.entity_kind === 'event' || schema.entity_kind === 'service-product') {
    return c.json({ error: 'Use the product aggregate API to update product pages.', code: 'aggregate_operation_required' }, 409);
  }
  let expectedVersion: number | undefined;
  try {
    expectedVersion = parseExpectedVersion(input.expected_version);
  } catch (error) {
    if (error instanceof BindingValidationError) {
      return c.json({ error: error.message, code: error.code }, error.status as ContentfulStatusCode);
    }
    throw error;
  }

  const pageId = c.req.param('pageId');
  const { data: currentPage, error: pageError } = await client.from('pages')
    .select('id, slug, name, content, status, tenant_id, project_id, schema_id, content_version')
    .eq('id', pageId).eq('schema_id', schema.id).maybeSingle();
  if (pageError) return c.json({ error: pageError.message }, 500);
  if (!currentPage) return c.json({ error: 'Page not found in the requested schema.' }, 404);
  await authorizeContentRow(c.env, auth, currentPage, 'contentManage');
  try {
    assertContentVersion(currentPage.content_version, expectedVersion);
  } catch (error) {
    if (error instanceof ContentVersionConflict) {
      return c.json({ error: error.message, code: error.code, current_version: error.currentVersion }, 409);
    }
    if (error instanceof BindingValidationError) {
      return c.json({ error: error.message, code: error.code }, error.status as ContentfulStatusCode);
    }
    throw error;
  }
  if (Object.prototype.hasOwnProperty.call(input, 'tenant_id') && input.tenant_id !== currentPage.tenant_id) {
    return c.json({ error: 'Page tenant cannot be reassigned.' }, 409);
  }
  const patch: Record<string, unknown> = {};
  if (input.content !== undefined) {
    if (typeof input.content !== 'object' || input.content === null || Array.isArray(input.content)) return c.json({ error: 'content must be a JSON object.' }, 400);
    patch.content = input.content;
  }
  if (input.name !== undefined) {
    if (typeof input.name !== 'string' || !input.name.trim()) return c.json({ error: 'name must be a non-empty string.' }, 400);
    patch.name = input.name.trim();
  }
  if (input.slug !== undefined) {
    if (typeof input.slug !== 'string' || !input.slug.trim()) return c.json({ error: 'slug must be a non-empty string.' }, 400);
    const normalizedSlug = normalizeSchemaPageSlug(input.slug);
    const { data: duplicate, error } = await client.from('pages').select('id').eq('slug', normalizedSlug).neq('id', pageId).limit(1);
    if (error) return c.json({ error: error.message }, 500);
    if (duplicate?.length) return c.json({ error: `Page slug "${normalizedSlug}" is already in use.` }, 409);
    patch.slug = normalizedSlug;
  }
  if (input.status !== undefined) {
    if (!['draft', 'published', 'archived'].includes(String(input.status))) return c.json({ error: 'Unsupported page status.' }, 400);
    patch.status = input.status;
  }
  if (input.domain_url !== undefined) patch.domain_url = input.domain_url;
  if (!Object.keys(patch).length) return c.json({ error: 'Provide at least one page field to update.' }, 400);
  if (patch.status === 'published' || currentPage.status === 'published') {
    const content = (patch.content ?? currentPage.content) as Record<string, unknown>;
    const validation = validateSchemaContent(schema.schema, content);
    if (!validation.ok) return c.json({ error: 'Page content does not satisfy its schema.', details: validation.errors }, 400);
  }
  let updateQuery = client.from('pages').update(patch)
    .eq('id', pageId).eq('schema_id', schema.id).eq('tenant_id', currentPage.tenant_id);
  if (expectedVersion !== undefined) updateQuery = updateQuery.eq('content_version', expectedVersion);
  const { data: page, error } = await updateQuery
    .select('id, slug, name, status, content, schema_id, tenant_id, domain_url, content_version, updated_at, published_at').single();
  if (expectedVersion !== undefined && (error?.code === 'PGRST116' || !page)) {
    return c.json({ error: 'Version conflict.', code: 'version_conflict' }, 409);
  }
  if (error || !page) return c.json({ error: error?.message || 'Page update failed.' }, 500);
  // ISR push: drafts and publication transitions alike, so the frontend can
  // (re)build preview and public routes from API-driven updates.
  const nextStatus = (page.status ?? 'draft') as 'draft' | 'published' | 'archived';
  const revalidation = await pushPageRevalidation(c.env, schema.id, {
    page_id: page.id,
    page_slug: page.slug,
    status: nextStatus,
    event: pageRevalidationEventName(currentPage.status, nextStatus),
    content: (page.content ?? null) as Record<string, unknown> | null,
  });
  return c.json({ success: true, page, ...(revalidation ? { revalidation } : {}) });
});

schemas.get('/:slug/pages/:pageSlug', async (c) => {
  const slug = c.req.param('slug');
  const pageSlug = c.req.param('pageSlug');
  // As with the collection endpoint, public detail delivery must not depend
  // on the visitor having an authenticated CMS session.
  const supabase = await createSupabaseAdminClient(c.env);

  const resolution = await resolvePublicSchema(supabase, slug, 'id, slug, api_slug, tenant_id, name, registration_status, entity_kind, api_token_required');
  if (!resolution.schema) {
    return c.json({ error: schemaNotFoundMessage(slug, resolution.hint) }, 404);
  }
  const schema = resolution.schema as {
    id: string; slug: string; api_slug: string; tenant_id: string | null;
    name: string; registration_status: string; entity_kind: string | null;
    api_token_required?: boolean | null;
  };
  if (schema.registration_status !== 'registered') {
    return c.json({ error: `Schema "${slug}" is not publicly registered` }, 404);
  }
  // Opt-in publish-token gate (read-only; pages surface).
  if (schema.tenant_id) {
    const gate = await enforcePublishTokenGate(c.env, c.req.header('Authorization'), {
      tenantId: schema.tenant_id,
      surface: 'pages',
      resourceId: schema.id,
      apiTokenRequired: (schema as { api_token_required?: boolean | null }).api_token_required,
    });
    if (!gate.ok) return c.json({ error: gate.error }, gate.status);
  }
  const entityKind = (schema.entity_kind || 'page') as 'page' | 'service-product' | 'event';
  const includeQuery = c.req.query('include');
  const includeResult = parsePublicEntityIncludes(includeQuery, entityKind);
  if (!includeResult.ok) return c.json({ error: includeResult.error }, 400);
  const publicIncludes = entityKind === 'event' || entityKind === 'service-product'
    ? applyDefaultPublicEventInclude(includeResult.includes, includeQuery)
    : includeResult.includes;

  let pageQuery = supabase
    .from('pages')
    .select('id, slug, name, status, content, domain_url, updated_at, published_at')
    .eq('schema_id', schema.id)
    .eq('slug', pageSlug);
  // Draft delivery ("Variante B"): with the schema's revalidation secret as a
  // Bearer token and include_drafts=true/preview=1, a draft page is served so
  // the frontend can render the preview route statelessly.
  const draftsAuthorized = (c.req.query('include_drafts') === 'true' || c.req.query('preview') === '1')
    && await hasDraftDeliveryAccess(c.env, c, schema.id);
  pageQuery = draftsAuthorized ? pageQuery : pageQuery.eq('status', 'published');
  if (schema.tenant_id) pageQuery = pageQuery.eq('tenant_id', schema.tenant_id);
  const { data: page, error } = await pageQuery.maybeSingle();

  if (error) return c.json({ error: error.message }, 500);
  if (!page) return c.json({ error: draftsAuthorized ? 'Page not found' : 'Published page not found' }, 404);

  let deliveredPage: Record<string, unknown> = page as Record<string, unknown>;
  // Catalogue pages are classified by their linked aggregate: event first, then product.
  let aggregateKind: 'event' | 'product' | null = null;
  if (entityKind === 'event' || entityKind === 'service-product') {
    if (!schema.tenant_id) return c.json({ error: 'Catalogue schema is not assigned to a workspace.' }, 404);
    const { data: linkedEvent, error: linkedEventError } = await supabase.from('mentorbooking_events')
      .select('id')
      .eq('tenant_id', schema.tenant_id)
      .eq('page_id', page.id)
      .maybeSingle();
    if (linkedEventError) return c.json({ error: linkedEventError.message }, 500);
    aggregateKind = linkedEvent ? 'event' : 'product';
  }
  if (aggregateKind === 'product') {
    const { data: product, error: productError } = await supabase
      .from('service_products')
      .select('id, page_id')
      .eq('tenant_id', schema.tenant_id)
      .eq('page_id', page.id)
      .is('retired_at', null)
      .maybeSingle();
    if (productError) return c.json({ error: productError.message }, 500);
    if (!product) return c.json({ error: 'Published product not found' }, 404);
    if (publicIncludes.includeEntity) {
      deliveredPage = { ...page, relations: { entity: { kind: 'service-product', id: product.id } } };
    }
  } else if (aggregateKind === 'event') {
    const { data: event, error: eventError } = await supabase.from('mentorbooking_events')
      .select('id, page_id, date, time, end_time, duration_minutes, mode, timezone, product_id, registration_status, participant_min, participant_max')
      .eq('tenant_id', schema.tenant_id)
      .eq('page_id', page.id)
      .maybeSingle();
    if (eventError) return c.json({ error: eventError.message }, 500);
    if (!event || !event.timezone) return c.json({ error: 'Published event not found' }, 404);
    const [projected] = projectPublicEventRelations([page as PublicPageRecord], [event as PublicEventReference], [], publicIncludes);
    if (!projected) return c.json({ error: 'Published event not found' }, 404);
    deliveredPage = projected as unknown as Record<string, unknown>;
    if (publicIncludes.includeProduct && event.product_id !== null) {
      const { data: product, error: productError } = await supabase.from('mentorbooking_products')
        .select('id, integration_id, name, product_page_id')
        .eq('id', event.product_id)
        .eq('tenant_id', schema.tenant_id)
        .is('retired_at', null)
        .maybeSingle();
      if (productError) return c.json({ error: productError.message }, 500);
      if (product?.product_page_id) {
        const { data: productPage, error: productPageError } = await supabase.from('pages').select('slug, schema_id')
          .eq('id', product.product_page_id).eq('tenant_id', schema.tenant_id).eq('status', 'published').maybeSingle();
        if (productPageError) return c.json({ error: productPageError.message }, 500);
        const { data: productSchema, error: productSchemaError } = productPage
          ? await supabase.from('page_schemas').select('id, api_slug').eq('id', productPage.schema_id).eq('tenant_id', schema.tenant_id).in('entity_kind', ['event', 'service-product']).eq('registration_status', 'registered').maybeSingle()
          : { data: null, error: null };
        if (productSchemaError) return c.json({ error: productSchemaError.message }, 500);
        if (productPage && productSchema) {
          const relations = deliveredPage.relations && typeof deliveredPage.relations === 'object'
            ? deliveredPage.relations as Record<string, unknown>
            : {};
          deliveredPage = {
            ...deliveredPage,
            relations: {
              ...relations,
              product: { id: product.integration_id, name: product.name, slug: productPage.slug, schema_api_slug: productSchema.api_slug },
            },
          };
        }
      }
    }
  }

  return c.json({ schema: { slug: schema.api_slug, schema_slug: schema.slug, api_slug: schema.api_slug, name: schema.name, entity_kind: entityKind, supported_includes: entityKind === 'event' || entityKind === 'service-product' ? ['entity', 'event', 'product'] : [] }, page: deliveredPage, drafts_included: draftsAuthorized });
});

// POST /api/schemas/:slug/register — Frontend registration callback
schemas.post('/:slug/register', async (c) => {
  const slug = c.req.param('slug');

  let body: SchemaRegistrationPayload;

  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  if (!body.code || !body.frontend_url) {
    return c.json({ error: 'Missing required fields: code, frontend_url' }, 400);
  }

  const result = await completeSchemaRegistration(c.env, slug, body);
  return c.json(result.body, result.status);
});

// PUT /api/schemas/:slug/frontend-targets — replace target metadata atomically
schemas.put('/:slug/frontend-targets', async (c) => {
  // MCP OAuth agent accounts are not in the human AppRole ladder; row-level
  // security on page_schemas still determines which schemas they can mutate.
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  await authorizeSchemaSlug(c.env, auth, c.req.param('slug'), 'contentManage');

  const slug = c.req.param('slug');
  let body: { targets?: SchemaFrontendTargetInput[] };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  if (!Array.isArray(body.targets)) {
    return c.json({ error: 'targets must be an array' }, 400);
  }

  const result = await replaceSchemaFrontendTargets(c.env, slug, body.targets, auth.token);
  return c.json(result.body, result.status as ContentfulStatusCode);
});

// PATCH /api/schemas/:slug/system-data — repair non-secret schema integration metadata.
schemas.patch('/:slug/system-data', async (c) => {
  // Allow user and OAuth agent sessions; RLS remains the authoritative scope.
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  await authorizeSchemaSlug(c.env, auth, c.req.param('slug'), 'contentManage');

  const slug = c.req.param('slug');
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const client = await createSupabaseClient(c.env, auth.token);
  const { data: schema, error: schemaError } = await client
    .from('page_schemas')
    .select('id, slug, api_slug, integration_requirements')
    .eq('api_slug', slug)
    .single();

  if (schemaError || !schema) return c.json({ error: `Schema "${slug}" not found` }, 404);

  const validation = validateSchemaSystemDataPatch(body, schema.integration_requirements);
  if (!validation.ok) return c.json({ error: validation.error }, 400);

  const { data, error } = await client
    .from('page_schemas')
    .update(validation.patch)
    .eq('id', schema.id)
    .select('id, slug, api_slug, registration_status, frontend_url, revalidation_endpoint, slug_structure, integration_requirements, content_scope, page_target, updated_at')
    .single();

  if (error || !data) return c.json({ error: error?.message || 'Failed to update schema system data.' }, 500);

  return c.json({
    success: true,
    schema: { ...data, slug: data.api_slug, schema_slug: data.slug },
  });
});

schemas.get('/:slug/revalidation-secret/status', async (c) => {
  const auth = await requireAppRole(c, 'admin');
  if (auth instanceof Response) return auth;
  await authorizeSchemaSlug(c.env, auth, c.req.param('slug'), 'read');

  const slug = c.req.param('slug');
  const { schema, managementAvailable, warning, warningCode } = await getSchemaSecretStatus(c.env, slug, {
    token: auth.token,
    allowReadonlyFallback: true,
  });

  if (!schema) {
    return c.json({ error: `Schema "${slug}" not found` }, 404);
  }

  return c.json({
    configured: Boolean(schema.revalidation_secret_name || schema.revalidation_secret),
    secret_name: schema.revalidation_secret_name,
    legacy_plaintext: Boolean(schema.revalidation_secret && !schema.revalidation_secret_name),
    registration_status: schema.registration_status,
    frontend_url: schema.frontend_url,
    revalidation_endpoint: schema.revalidation_endpoint,
    management_available: managementAvailable,
    readonly_fallback: !managementAvailable,
    warning: managementAvailable ? null : warning,
    warning_code: managementAvailable ? null : warningCode,
  });
});

schemas.put('/:slug/revalidation-secret', async (c) => {
  const auth = await requireAppRole(c, 'admin');
  if (auth instanceof Response) return auth;
  await authorizeSchemaSlug(c.env, auth, c.req.param('slug'), 'contentManage');

  const slug = c.req.param('slug');
  let schema: SchemaSecretStatusRow | null;
  try {
    ({ schema } = await getSchemaSecretStatus(c.env, slug, { migrateLegacy: false }));
  } catch (error) {
    if (isManagedSecretUnavailableError(error)) {
      return c.json({ error: getManagedSecretUnavailableMessage(c.env, error) }, 503);
    }
    throw error;
  }

  if (!schema) {
    return c.json({ error: `Schema "${slug}" not found` }, 404);
  }

  let body: { secret: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const secret = body.secret?.trim();
  if (!secret) {
    return c.json({ error: 'Missing required field: secret' }, 400);
  }

  const secretName = schema.revalidation_secret_name || buildRevalidationSecretName(schema.id);
  await upsertManagedSecret(c.env, {
    name: secretName,
    namespace: getRevalidationSecretNamespace(),
    value: secret,
    metadata: {
      schema_id: schema.id,
      schema_slug: schema.slug,
      frontend_url: schema.frontend_url,
    },
  });

  const admin = await createSupabaseAdminClient(c.env);
  const { error } = await admin
    .from('page_schemas')
    .update({
      revalidation_secret_name: secretName,
      revalidation_secret: null,
    })
    .eq('id', schema.id);

  if (error) {
    return c.json({ error: error.message }, 500);
  }

  return c.json({ success: true, secret_name: secretName });
});

schemas.post('/revalidation-secrets/backfill', async (c) => {
  const auth = await requireAppRole(c, 'super-admin');
  if (auth instanceof Response) return auth;

  const admin = await createSupabaseAdminClient(c.env);
  const { data, error } = await admin
    .from('page_schemas')
    .select('id, slug, frontend_url, revalidation_endpoint, revalidation_secret, revalidation_secret_name, registration_status')
    .not('revalidation_secret', 'is', null);

  if (error) {
    return c.json({ error: error.message }, 500);
  }

  const rows = (data ?? []) as SchemaSecretStatusRow[];
  let migrated = 0;

  for (const row of rows) {
    const before = row.revalidation_secret_name;
    const result = await migrateLegacyRevalidationSecret(c.env, row);
    if (!before && result.revalidation_secret_name) {
      migrated += 1;
    }
  }

  return c.json({ success: true, migrated, total: rows.length });
});

schemas.delete('/:slug/revalidation-secret', async (c) => {
  const auth = await requireAppRole(c, 'admin');
  if (auth instanceof Response) return auth;
  await authorizeSchemaSlug(c.env, auth, c.req.param('slug'), 'contentManage');

  const slug = c.req.param('slug');
  let schema: SchemaSecretStatusRow | null;
  try {
    ({ schema } = await getSchemaSecretStatus(c.env, slug, { migrateLegacy: false }));
  } catch (error) {
    if (isManagedSecretUnavailableError(error)) {
      return c.json({ error: getManagedSecretUnavailableMessage(c.env, error) }, 503);
    }
    throw error;
  }

  if (!schema) {
    return c.json({ error: `Schema "${slug}" not found` }, 404);
  }

  if (schema.revalidation_secret_name) {
    await deleteManagedSecret(c.env, schema.revalidation_secret_name);
  }

  const admin = await createSupabaseAdminClient(c.env);
  const { error } = await admin
    .from('page_schemas')
    .update({
      revalidation_secret_name: null,
      revalidation_secret: null,
    })
    .eq('id', schema.id);

  if (error) {
    return c.json({ error: error.message }, 500);
  }

  return c.json({ success: true });
});

schemas.post('/:slug/unhook', async (c) => {
  const auth = await requireAppRole(c, 'admin');
  if (auth instanceof Response) return auth;
  await authorizeSchemaSlug(c.env, auth, c.req.param('slug'), 'contentManage');

  const slug = c.req.param('slug');
  let schema: SchemaSecretStatusRow | null;
  try {
    ({ schema } = await getSchemaSecretStatus(c.env, slug, { migrateLegacy: false }));
  } catch (error) {
    if (isManagedSecretUnavailableError(error)) {
      return c.json({ error: getManagedSecretUnavailableMessage(c.env, error) }, 503);
    }
    throw error;
  }

  if (!schema) {
    return c.json({ error: `Schema "${slug}" not found` }, 404);
  }

  if (schema.revalidation_secret_name) {
    await deleteManagedSecret(c.env, schema.revalidation_secret_name);
  }

  const admin = await createSupabaseAdminClient(c.env);
  const { error } = await admin
    .from('page_schemas')
    .update({
      registration_status: 'pending',
      frontend_url: null,
      revalidation_endpoint: null,
      revalidation_secret: null,
      revalidation_secret_name: null,
    })
    .eq('id', schema.id);

  if (error) {
    return c.json({ error: error.message }, 500);
  }

  return c.json({ success: true });
});

// POST /api/schemas/:slug/revalidate — Trigger ISR on the registered frontend
// DELETE /api/schemas/:slug — Permanently delete an unused schema (super-admin)
schemas.delete('/:slug', async (c) => {
  const auth = await requireAppRole(c, 'super-admin');
  if (auth instanceof Response) return auth;
  await authorizeSchemaSlug(c.env, auth, c.req.param('slug'), 'contentManage');

  const slug = c.req.param('slug');
  const admin = await createSupabaseAdminClient(c.env);
  const { data: schema } = await admin
    .from('page_schemas')
    .select('id, slug, api_slug, is_default, registration_status, revalidation_secret_name')
    .eq('api_slug', slug)
    .maybeSingle();
  if (!schema) {
    return c.json({ error: `Schema "${slug}" not found` }, 404);
  }

  // Default schemas form the always-available onboarding set and cannot be
  // removed.
  if (schema.is_default) {
    return c.json({ error: 'Default schemas cannot be deleted.' }, 409);
  }

  // Deletion must not orphan pages: a schema with pages is not unused. The
  // FK would set pages.schema_id to null and silently detach them from their
  // content contract — refuse with an actionable message instead.
  const { count: pageCount, error: countError } = await admin
    .from('pages')
    .select('id', { count: 'exact', head: true })
    .eq('schema_id', schema.id);
  if (countError) return c.json({ error: countError.message }, 500);
  if (pageCount && pageCount > 0) {
    return c.json({
      error: `Schema is in use by ${pageCount} page${pageCount === 1 ? '' : 's'}; delete those pages first (a product/event page delete removes its aggregate with it).`,
    }, 409);
  }

  if (schema.revalidation_secret_name) {
    await deleteManagedSecret(c.env, schema.revalidation_secret_name);
  }

  // Cascades remove schema_frontend_targets, page_schema_specs and
  // page_content_templates; page_schema_templates and agent_logs reference
  // the schema with set null. The page_domains registry row is kept so a
  // later registration preserves ownership and display name.
  const { error: deleteError } = await admin
    .from('page_schemas')
    .delete()
    .eq('id', schema.id);
  if (deleteError) return c.json({ error: deleteError.message }, 500);

  return c.json({ success: true });
});

schemas.post('/:slug/revalidate', async (c) => {
  const slug = c.req.param('slug');
  // Bearer values may be PATs — exchange first (specs/auth/api-tokens.md §4).
  const auth = await getOptionalAuthSession(c);
  if (auth instanceof Response) return auth;
  const supabase = await createSupabaseClient(c.env, auth?.token);

  let body: { page_slug: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  if (!body.page_slug) {
    return c.json({ error: 'Missing required field: page_slug' }, 400);
  }
  if (!auth) return c.json({ error: 'Authentication required.' }, 401);
  await authorizeSchemaSlug(c.env, auth, slug, 'contentManage');

  const { data: schema, error } = await supabase
    .from('page_schemas')
    .select('id, slug, api_slug, frontend_url, revalidation_endpoint, revalidation_secret, revalidation_secret_name, registration_status, slug_structure, integration_requirements')
    .eq('api_slug', slug)
    .single();

  if (error || !schema) {
    return c.json({ error: `Schema "${slug}" not found` }, 404);
  }

  let resolvedSchema = {
    id: schema.id,
    slug,
    frontend_url: schema.frontend_url,
    revalidation_endpoint: schema.revalidation_endpoint,
    revalidation_secret: schema.revalidation_secret,
    revalidation_secret_name: schema.revalidation_secret_name,
    registration_status: schema.registration_status,
    slug_structure: schema.slug_structure,
    integration_requirements: schema.integration_requirements,
  } as SchemaSecretStatusRow;

  try {
    resolvedSchema = await migrateLegacyRevalidationSecret(c.env, resolvedSchema);
  } catch (error) {
    if (!isManagedSecretUnavailableError(error)) {
      return c.json({
        success: false,
        status: 500,
        message: 'Could not prepare the configured revalidation secret.',
        error: sanitizeRevalidationDiagnostic(
          error instanceof Error ? error.message : 'Unknown secret-store error',
          resolvedSchema.revalidation_secret,
        ),
      }, 500);
    }
  }

  if (resolvedSchema.registration_status !== 'registered') {
    return c.json({ error: 'Schema does not have a registered frontend' }, 400);
  }

  if (!resolvedSchema.frontend_url || !resolvedSchema.revalidation_endpoint) {
    return c.json({ error: 'Frontend revalidation not configured' }, 400);
  }

  const targetRows = await getSchemaFrontendTargets(c.env, schema.id);
  const targets = targetRows.length > 0
    ? targetRows
    : [{ target_key: 'default', kind: 'detail-page' as const, host_path: resolvedSchema.slug_structure || '/:slug' }];
  const routePaths = targets.map((target) => ({
    target_key: target.target_key,
    kind: target.kind,
    path: buildTargetRevalidationPath(target, body.page_slug),
  }));

  let secretValue: string | null = null;
  try {
    if (resolvedSchema.revalidation_secret_name) {
      secretValue = await getManagedSecretValue(c.env, resolvedSchema.revalidation_secret_name);
    } else if (resolvedSchema.revalidation_secret) {
      // Legacy compatibility for schemas that still store a plaintext secret.
      secretValue = resolvedSchema.revalidation_secret;
    }
  } catch (error) {
    return c.json({
      success: false,
      status: 500,
      message: 'Could not access the configured revalidation secret.',
      error: sanitizeRevalidationDiagnostic(error instanceof Error ? error.message : 'Unknown secret-store error', null),
    }, 500);
  }

  if (!secretValue) {
    return c.json({
      success: false,
      status: 400,
      message: 'Revalidation secret is not configured for this schema',
      schema: slug,
    }, 400);
  }

  const buildHeaders = (secret: string | null): Record<string, string> => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (secret) {
      headers.Authorization = `Bearer ${secret}`;
    }
    return headers;
  };

  const parseUpstreamBody = async (response: Response): Promise<string | null> => {
    const bodyText = (await response.text().catch(() => '')).slice(0, 4096);
    if (!bodyText) return null;

    try {
      const parsed = JSON.parse(bodyText) as { error?: string; message?: string };
      return sanitizeRevalidationDiagnostic(parsed.error || parsed.message || bodyText, secretValue);
    } catch {
      return sanitizeRevalidationDiagnostic(bodyText, secretValue);
    }
  };

  const results = await Promise.all(routePaths.map(async (route) => {
    const revalidateUrl = new URL(resolvedSchema.revalidation_endpoint as string, resolvedSchema.frontend_url as string);
    revalidateUrl.searchParams.set('path', route.path);
    revalidateUrl.searchParams.set('slug', body.page_slug);
    const endpoint = `${revalidateUrl.origin}${revalidateUrl.pathname}`;
    const request = async (url: URL) => fetch(url.toString(), {
      method: 'POST',
      headers: buildHeaders(secretValue),
      signal: AbortSignal.timeout(10000),
    });

    try {
      let response = await request(revalidateUrl);
      let upstreamMessage = await parseUpstreamBody(response);

      if (!response.ok && response.status === 401 && !revalidateUrl.searchParams.has('secret')) {
        const legacyUrl = new URL(revalidateUrl.toString());
        legacyUrl.searchParams.set('secret', secretValue as string);
        response = await request(legacyUrl);
        upstreamMessage = await parseUpstreamBody(response);
      }

      return {
        target_key: route.target_key,
        path: route.path,
        status: response.status,
        success: response.ok,
        endpoint,
        message: response.ok ? 'Revalidation triggered successfully' : upstreamMessage || `Frontend returned HTTP ${response.status}`,
      };
    } catch (error) {
      return {
        target_key: route.target_key,
        path: route.path,
        status: 0,
        success: false,
        endpoint,
        message: sanitizeRevalidationDiagnostic(error instanceof Error ? error.message : 'Unknown network error', secretValue),
      };
    }
  }));

  const success = results.every((result) => result.success);
  return c.json({
    success,
    slug: body.page_slug,
    targets: routePaths,
    results,
    message: success ? 'Revalidation triggered successfully' : 'One or more target revalidation requests failed',
  });
});

// ─── Super-admin: page-domain (TLD) ownership & naming ────────────────────
// A TLD is a frontend origin registered against one or more schemas. The
// registry row (public.page_domains) is created at registration time; these
// endpoints let a super-admin list the registry, move a TLD's ownership to
// another tenant (atomic cascading move) and set an arbitrary display name
// that is independent of the domain URL itself.

schemas.get('/admin/domains', async (c) => {
  const auth = await requireAppRole(c, 'super-admin');
  if (auth instanceof Response) return auth;

  const admin = await createSupabaseAdminClient(c.env);
  const { data: domains, error } = await admin
    .from('page_domains')
    .select('id, domain_url, tenant_id, display_name, created_at, updated_at')
    .order('domain_url', { ascending: true });
  if (error) return c.json({ error: error.message }, 500);

  const { data: schemaRows, error: schemaError } = await admin
    .from('page_schemas')
    .select('id, frontend_url, tenant_id')
    .not('frontend_url', 'is', null);
  if (schemaError) return c.json({ error: schemaError.message }, 500);

  const usage = new Map<string, { schemas: number; tenants: Set<string> }>();
  const schemaIdsByDomain = new Map<string, string[]>();
  const allSchemaIds: string[] = [];
  for (const row of schemaRows ?? []) {
    if (!row.frontend_url) continue;
    const entry = usage.get(row.frontend_url) ?? { schemas: 0, tenants: new Set<string>() };
    entry.schemas += 1;
    if (row.tenant_id) entry.tenants.add(row.tenant_id);
    usage.set(row.frontend_url, entry);

    const ids = schemaIdsByDomain.get(row.frontend_url) ?? [];
    ids.push(row.id);
    schemaIdsByDomain.set(row.frontend_url, ids);
    allSchemaIds.push(row.id);
  }

  // ── Migration-scope preview per domain (pages, products, events, companies
  //    plus companies/products that would block the move). Powers the
  //    dashboard move dialog; every count mirrors exactly what the
  //    reassignment RPC moves — including products referenced by moved events
  //    that have no canonical page of their own.
  const domainUrls = (domains ?? []).map((d) => d.domain_url);
  const scope = new Map<string, {
    pages: string[];
    products: string[];
    events: number;
    companies: string[];
    blockingCompanies: string[];
    blockingProducts: string[];
    suggestedDomains: string[];
  }>();
  const emptyScopeEntry = (): { pages: string[]; products: string[]; events: number; companies: string[]; blockingCompanies: string[]; blockingProducts: string[]; suggestedDomains: string[] } => ({
    pages: [], products: [], events: 0, companies: [], blockingCompanies: [], blockingProducts: [], suggestedDomains: [],
  });

  if (allSchemaIds.length > 0) {
    const { data: pageRows } = await admin
      .from('pages')
      .select('id, schema_id, domain_url')
      .or(
        `schema_id.in.(${allSchemaIds.join(',')}),domain_url.in.(${domainUrls.map((u) => `"${u}"`).join(',')})`,
      );

    const schemaIdToDomain = new Map<string, string>();
    for (const [domain, ids] of schemaIdsByDomain) {
      for (const id of ids) schemaIdToDomain.set(id, domain);
    }
    const pageIdToDomain = new Map<string, string>();

    for (const page of pageRows ?? []) {
      const domain = page.schema_id
        ? schemaIdToDomain.get(page.schema_id)
        : (page.domain_url ?? undefined);
      if (!domain) continue;
      const entry = scope.get(domain) ?? emptyScopeEntry();
      entry.pages.push(page.id);
      pageIdToDomain.set(page.id, domain);
      scope.set(domain, entry);
    }

    const allPageIds = [...scope.values()].flatMap((entry) => entry.pages);
    if (allPageIds.length > 0) {
      // Products whose canonical page lives on the domain…
      const { data: pageProductRows } = await admin
        .from('mentorbooking_products')
        .select('id, product_page_id')
        .in('product_page_id', allPageIds);
      for (const product of pageProductRows ?? []) {
        const domain = product.product_page_id ? pageIdToDomain.get(product.product_page_id) : undefined;
        if (!domain) continue;
        const entry = scope.get(domain);
        if (entry) entry.products.push(String(product.id));
      }

      // …and products referenced by the domain's moved events (they follow
      // their events even without a canonical page).
      const { data: eventRows } = await admin
        .from('mentorbooking_events')
        .select('id, page_id, company_id, product_id')
        .in('page_id', allPageIds);
      for (const event of eventRows ?? []) {
        const domain = event.page_id ? pageIdToDomain.get(event.page_id) : undefined;
        if (!domain) continue;
        const entry = scope.get(domain);
        if (!entry) continue;
        entry.events += 1;
        if (event.company_id) entry.companies.push(event.company_id);
        if (event.product_id != null) entry.products.push(String(event.product_id));
      }

      const movedPageIds = new Set(allPageIds);
      const companyOutsideDomains = new Map<string, Set<string>>();
      const productOutsideDomains = new Map<string, Set<string>>();
      const referencingEvents: Array<{ company_id: string | null; page_id: string | null }> = [];
      const blockingByCompany = new Map<string, boolean>();
      const productMeta: Array<{ id: number; name: string; product_page_id: string | null }> = [];
      const productReferencingEvents: Array<{ product_id: number | null; page_id: string | null }> = [];
      const productReferencedOutside = new Set<string>();
      const blockingProductIds = new Set<string>();

      // ── Blocking companies: an event outside the moved page set also
      //    references them (the RPC pre-check aborts on those).
      const companyIds = [...new Set([...scope.values()].flatMap((e) => e.companies))];
      let blockingProductNamesByDomain = new Map<string, string[]>();
      let blockingCompanyNamesByDomain = new Map<string, string[]>();

      if (companyIds.length > 0) {
        const { data: companyEventRows } = await admin
          .from('mentorbooking_events')
          .select('company_id, page_id')
          .in('company_id', companyIds);
        referencingEvents.push(...(companyEventRows ?? []));
        for (const row of referencingEvents) {
          if (!row.company_id) continue;
          const isOutside = !row.page_id || !movedPageIds.has(row.page_id);
          blockingByCompany.set(row.company_id, (blockingByCompany.get(row.company_id) ?? false) || isOutside);
        }
        const companyNames = (await admin.from('companies').select('id, name').in('id', companyIds)).data ?? [];
        const nameById = new Map(companyNames.map((c) => [c.id, c.name]));
        blockingCompanyNamesByDomain = new Map();
        for (const [domain, entry] of scope) {
          const names = [...new Set(entry.companies)]
            .filter((id) => blockingByCompany.get(id))
            .map((id) => nameById.get(id) ?? id);
          blockingCompanyNamesByDomain.set(domain, names);
        }
      }

      // ── Blocking products: a product referenced by the domain's events
      //    cannot follow when (a) its canonical page lives outside the domain
      //    or (b) an event outside the moved page set also references it.
      const allProductIds = [...new Set([...scope.values()].flatMap((e) => e.products))];
      if (allProductIds.length > 0) {
        const metaRows = (await admin
          .from('mentorbooking_products')
          .select('id, name, product_page_id')
          .in('id', allProductIds)).data ?? [];
        productMeta.push(...metaRows);
        const { data: productEventRows } = await admin
          .from('mentorbooking_events')
          .select('product_id, page_id')
          .in('product_id', allProductIds);
        productReferencingEvents.push(...(productEventRows ?? []));
        for (const row of productReferencingEvents) {
          if (row.product_id == null) continue;
          if (!row.page_id || !movedPageIds.has(row.page_id)) productReferencedOutside.add(String(row.product_id));
        }
        for (const p of productMeta) {
          if ((p.product_page_id && !movedPageIds.has(p.product_page_id)) || productReferencedOutside.has(String(p.id))) {
            blockingProductIds.add(String(p.id));
          }
        }
        const productNames = new Map(productMeta.map((p) => [String(p.id), p.name]));
        blockingProductNamesByDomain = new Map();
        for (const [domain, entry] of scope) {
          const names = [...new Set(entry.products)]
            .filter((id) => blockingProductIds.has(id))
            .map((id) => productNames.get(id) ?? id);
          blockingProductNamesByDomain.set(domain, names);
        }
      }

      // ── Domains to offer as "include in this move": the outside pages that
      //    make the blocking entities block (a blocking product's canonical
      //    page, or the pages of the outside events referencing it). Moving
      //    those domains together resolves the block atomically.
      const outsidePageIds = new Set<string>();
      for (const row of referencingEvents) {
        if (row.company_id && row.page_id && !movedPageIds.has(row.page_id) && blockingByCompany.get(row.company_id)) {
          outsidePageIds.add(row.page_id);
        }
      }
      for (const row of productReferencingEvents) {
        if (row.product_id != null && row.page_id && !movedPageIds.has(row.page_id) && blockingProductIds.has(String(row.product_id))) {
          outsidePageIds.add(row.page_id);
        }
      }
      for (const p of productMeta) {
        if (p.product_page_id && !movedPageIds.has(p.product_page_id) && blockingProductIds.has(String(p.id))) {
          outsidePageIds.add(p.product_page_id);
        }
      }
      if (outsidePageIds.size > 0) {
        const { data: outsidePages } = await admin
          .from('pages')
          .select('id, schema_id, domain_url')
          .in('id', [...outsidePageIds]);
        const domainByPage = new Map<string, string>();
        for (const p of outsidePages ?? []) {
          const domain = p.schema_id ? schemaIdToDomain.get(p.schema_id) : p.domain_url ?? undefined;
          if (domain) domainByPage.set(p.id, domain);
        }
        for (const row of referencingEvents) {
          const domain = row.page_id ? domainByPage.get(row.page_id) : undefined;
          if (row.company_id && domain && blockingByCompany.get(row.company_id)) {
            const set = companyOutsideDomains.get(row.company_id) ?? new Set<string>();
            set.add(domain);
            companyOutsideDomains.set(row.company_id, set);
          }
        }
        for (const row of productReferencingEvents) {
          const domain = row.page_id ? domainByPage.get(row.page_id) : undefined;
          if (row.product_id != null && domain && blockingProductIds.has(String(row.product_id))) {
            const set = productOutsideDomains.get(String(row.product_id)) ?? new Set<string>();
            set.add(domain);
            productOutsideDomains.set(String(row.product_id), set);
          }
        }
        for (const p of productMeta) {
          const domain = p.product_page_id ? domainByPage.get(p.product_page_id) : undefined;
          if (domain && blockingProductIds.has(String(p.id))) {
            const set = productOutsideDomains.get(String(p.id)) ?? new Set<string>();
            set.add(domain);
            productOutsideDomains.set(String(p.id), set);
          }
        }
      }

      const registryDomainSet = new Set(domainUrls);
      for (const [domain, entry] of scope) {
        entry.companies = [...new Set(entry.companies)];
        entry.products = [...new Set(entry.products)];
        entry.blockingCompanies = blockingCompanyNamesByDomain.get(domain) ?? [];
        entry.blockingProducts = blockingProductNamesByDomain.get(domain) ?? [];
        const suggested = new Set<string>();
        for (const id of entry.companies) {
          for (const d of companyOutsideDomains.get(id) ?? []) suggested.add(d);
        }
        for (const id of entry.products) {
          for (const d of productOutsideDomains.get(id) ?? []) suggested.add(d);
        }
        suggested.delete(domain);
        entry.suggestedDomains = [...suggested].filter((d) => registryDomainSet.has(d));
      }
    }
  }

  return c.json({
    domains: (domains ?? []).map((domain) => {
      const domainUsage = usage.get(domain.domain_url);
      const schemaTenants = [...(domainUsage?.tenants ?? [])];
      return {
        ...domain,
        schema_count: domainUsage?.schemas ?? 0,
        schema_tenant_ids: schemaTenants,
        ownership_consistent:
          schemaTenants.length === 0
            || (schemaTenants.length === 1 && schemaTenants[0] === (domain.tenant_id ?? '')),
        page_count: scope.get(domain.domain_url)?.pages.length ?? 0,
        product_count: scope.get(domain.domain_url)?.products.length ?? 0,
        event_count: scope.get(domain.domain_url)?.events ?? 0,
        company_count: scope.get(domain.domain_url)?.companies.length ?? 0,
        blocking_company_names: scope.get(domain.domain_url)?.blockingCompanies ?? [],
        blocking_product_names: scope.get(domain.domain_url)?.blockingProducts ?? [],
        suggested_move_domain_urls: scope.get(domain.domain_url)?.suggestedDomains ?? [],
      };
    }),
  });
});

schemas.patch('/admin/domains/:id', async (c) => {
  const auth = await requireAppRole(c, 'super-admin');
  if (auth instanceof Response) return auth;

  const domainId = c.req.param('id');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(domainId)) {
    return c.json({ error: 'Invalid page-domain id' }, 400);
  }

  let body: { tenant_id?: unknown; display_name?: unknown; additional_domain_ids?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  if (!Object.prototype.hasOwnProperty.call(body, 'tenant_id')
    && !Object.prototype.hasOwnProperty.call(body, 'display_name')) {
    return c.json({ error: 'Provide tenant_id and/or display_name' }, 400);
  }

  const admin = await createSupabaseAdminClient(c.env);
  const { data: domain } = await admin
    .from('page_domains')
    .select('id, domain_url, tenant_id, display_name')
    .eq('id', domainId)
    .maybeSingle();
  if (!domain) return c.json({ error: 'Page domain not found' }, 404);

  // Ownership change: atomic cascading RPC covering every schema registered
  // on the domain(s), their pages, frontend targets, content templates and
  // tenant-locked aggregates, plus the registry rows themselves. Entities
  // shared between the primary domain and `additional_domain_ids` (products,
  // companies, events spanning domains) move together in ONE transaction —
  // that is how a product “taken along” keeps its page/aggregate consistency.
  if (Object.prototype.hasOwnProperty.call(body, 'tenant_id')) {
    const tenantId = body.tenant_id;
    if (typeof tenantId !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tenantId)) {
      return c.json({ error: 'tenant_id must be a tenant UUID; page domains cannot be unassigned' }, 400);
    }
    let domainIds = [domainId];
    if (Object.prototype.hasOwnProperty.call(body, 'additional_domain_ids')) {
      const extra = body.additional_domain_ids;
      if (!Array.isArray(extra)
        || extra.some((x) => typeof x !== 'string'
          || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(x))) {
        return c.json({ error: 'additional_domain_ids must be an array of page-domain UUIDs' }, 400);
      }
      domainIds = [...new Set([domainId, ...(extra as string[])])];
    }
    // The RPC re-checks the super-admin role from the invoker's JWT inside
    // the database (same pattern as the /admin logs routes): it must be
    // invoked with the user's bearer token, not the service client, or
    // is_super_admin() would evaluate against an empty claim set.
    const supabase = await createSupabaseClient(c.env, auth.token);
    const { error: rpcError } = await supabase.rpc('reassign_page_domains_tenant', {
      p_domain_ids: domainIds,
      p_target_tenant_id: tenantId,
    });
    if (rpcError) {
      return c.json({ error: `Tenant reassignment failed: ${rpcError.message}` }, 409);
    }
  }

  // Display name: arbitrary label, independent of the domain URL (which stays
  // the default assigned name). Empty string clears back to the default.
  if (Object.prototype.hasOwnProperty.call(body, 'display_name')) {
    const raw = body.display_name;
    if (raw !== null && typeof raw !== 'string') {
      return c.json({ error: 'display_name must be a string or null' }, 400);
    }
    const trimmed = typeof raw === 'string' ? raw.trim() : null;
    const displayName = trimmed === '' ? null : trimmed;
    if (displayName && displayName.length > 120) {
      return c.json({ error: 'display_name must be 120 characters or fewer' }, 400);
    }
    const { error: updateError } = await admin
      .from('page_domains')
      .update({ display_name: displayName })
      .eq('id', domainId);
    if (updateError) return c.json({ error: updateError.message }, 500);
  }

  const { data: updated } = await admin
    .from('page_domains')
    .select('id, domain_url, tenant_id, display_name, created_at, updated_at')
    .eq('id', domainId)
    .single();

  return c.json({ success: true, domain: updated ?? null });
});

export default schemas;
