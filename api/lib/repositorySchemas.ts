import type { VerifiedAuthSession } from './auth.ts';
import { BindingValidationError, safeErrorMessage } from './bindingValidation.ts';
import { createSupabaseClient, type Env } from './supabase.ts';
import { authorizeCoreProject, authorizeProjectActor } from './projectAuthz.ts';
import { isUuid } from './projectIdentity.ts';
import { assignContentScope } from './projectService.ts';
import { createPendingSchema, type CreatePendingSchemaInput } from './schemaCreation.ts';
import { getSchemaFrontendTargets } from './schemaRegistration.ts';
import { getSchemaSpecBundle } from './specRegistry.ts';
import { normalizeSchemaIntegrationRequirements } from './schemaRouting.ts';

function record(value: unknown, field: string, optional = false): Record<string, unknown> | null {
  if ((value === undefined || value === null) && optional) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new BindingValidationError(`${field} muss ein JSON-Objekt sein.`, 422, 'invalid_schema_input');
  }
  return value as Record<string, unknown>;
}

function optionalString(value: unknown, field: string, maxLength: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > maxLength) {
    throw new BindingValidationError(`${field} ist ungültig.`, 422, 'invalid_schema_input');
  }
  return value;
}

function mapSpec(row: unknown) {
  if (!row || typeof row !== 'object') return null;
  const value = row as Record<string, unknown>;
  return {
    id: String(value.id),
    slug: String(value.slug),
    name: String(value.name),
    description: value.description ?? null,
    status: String(value.status),
    isPublic: value.is_public === true,
    llmInstructions: value.llm_instructions ?? null,
    definition: value.definition ?? {},
    tags: Array.isArray(value.tags) ? value.tags : [],
    metadata: value.metadata ?? {},
    updatedAt: String(value.updated_at),
    isMain: value.is_main === true,
    sortOrder: Number(value.sort_order ?? 0),
  };
}

/** Safe pending+registered schema export. Secret values and registration codes stay out. */
export async function getRepositorySchemaExport(env: Env, auth: VerifiedAuthSession, slug: string) {
  const client = await createSupabaseClient(env, auth.token);
  const { data: row, error } = await client.from('page_schemas')
    .select('id, slug, api_slug, tenant_id, project_id, name, description, schema, llm_instructions, registration_status, frontend_url, revalidation_endpoint, revalidation_secret_name, revalidation_secret, slug_structure, integration_requirements, content_scope, page_target, entity_kind, definition_revision, editor_config, created_at, updated_at')
    .eq('api_slug', slug)
    .maybeSingle();
  if (error) throw new BindingValidationError(safeErrorMessage(error, 'Schema konnte nicht geladen werden.'), 500, 'schema_export_failed');
  if (!row) throw new BindingValidationError('Schema nicht gefunden.', 404, 'schema_not_found');
  const schema = row as Record<string, unknown>;

  if (typeof schema.project_id === 'string' && schema.project_id) {
    await authorizeCoreProject(env, auth, schema.project_id, 'read');
  } else {
    const tenantId = typeof schema.tenant_id === 'string' ? schema.tenant_id : auth.tenantId;
    if (!tenantId) throw new BindingValidationError('Eine aktuelle Root-Sitzung ist erforderlich.', 403, 'console_scope_required');
    await authorizeProjectActor(env, auth, tenantId, 'read');
  }

  const schemaId = String(schema.id);
  const [targets, bundle] = await Promise.all([
    getSchemaFrontendTargets(env, schemaId, auth.token),
    getSchemaSpecBundle(env, { id: schemaId }, { token: auth.token, publicOnly: false }),
  ]);
  const secretConfigured = Boolean(schema.revalidation_secret_name || schema.revalidation_secret);

  return {
    repositoryProtocolVersion: 1,
    projectId: typeof schema.project_id === 'string' ? schema.project_id : null,
    tenantId: typeof schema.tenant_id === 'string' ? schema.tenant_id : null,
    schema: {
      id: schemaId,
      apiSlug: String(schema.api_slug),
      schemaSlug: String(schema.slug),
      name: String(schema.name),
      description: schema.description ?? null,
      definition: schema.schema ?? {},
      llmInstructions: schema.llm_instructions ?? null,
      registrationStatus: String(schema.registration_status),
      contentScope: String(schema.content_scope ?? 'page-collection'),
      pageTarget: schema.page_target ?? null,
      entityKind: String(schema.entity_kind ?? 'page'),
      definitionRevision: Number(schema.definition_revision ?? 1),
      editorConfig: schema.editor_config ?? {},
      integrationRequirements: normalizeSchemaIntegrationRequirements(
        (schema.integration_requirements ?? null) as Record<string, unknown> | null,
      ),
      slugStructure: String(schema.slug_structure ?? '/:slug'),
      createdAt: String(schema.created_at),
      updatedAt: String(schema.updated_at),
    },
    attachedSpecs: {
      mainSpec: mapSpec(bundle.main_spec),
      additionalSpecs: bundle.attached_specs.map(mapSpec),
    },
    frontend: {
      url: schema.frontend_url ?? null,
      targets,
      revalidation: {
        enabled: Boolean(schema.frontend_url && schema.revalidation_endpoint),
        endpoint: schema.revalidation_endpoint ?? null,
        secretConfigured,
        secretName: schema.revalidation_secret_name ?? null,
      },
    },
  };
}

/** Creates a schema in the authorized workspace and assigns it to one project. */
export async function createRepositorySchema(
  env: Env,
  auth: VerifiedAuthSession,
  input: Record<string, unknown>,
) {
  const projectId = typeof input.projectId === 'string' ? input.projectId : '';
  if (!isUuid(projectId)) throw new BindingValidationError('projectId muss eine UUID sein.', 422, 'invalid_schema_input');
  const { project } = await authorizeCoreProject(env, auth, projectId, 'contentManage');
  const name = optionalString(input.name, 'name', 120);
  if (!name?.trim()) throw new BindingValidationError('name ist erforderlich.', 422, 'invalid_schema_input');
  const definition = record(input.schema, 'schema');
  if (!definition) throw new BindingValidationError('schema ist erforderlich.', 422, 'invalid_schema_input');
  const integrationRequirements = record(input.integration_requirements, 'integration_requirements', true);
  const editorConfig = record(input.editor_config, 'editor_config', true) ?? {};
  const contentScope = input.content_scope === undefined ? 'page-collection' : input.content_scope;
  if (contentScope !== 'page-collection' && contentScope !== 'single-page') {
    throw new BindingValidationError('content_scope ist ungültig.', 422, 'invalid_schema_input');
  }
  const entityKind = input.entity_kind === undefined ? 'page' : input.entity_kind;
  if (entityKind !== 'page' && entityKind !== 'service-product' && entityKind !== 'event') {
    throw new BindingValidationError('entity_kind ist ungültig.', 422, 'invalid_schema_input');
  }

  try {
    const result = await createPendingSchema(env, auth.token, {
      name: name.trim(),
      slug: optionalString(input.slug, 'slug', 80) ?? undefined,
      description: optionalString(input.description, 'description', 2000),
      schema: definition,
      llm_instructions: optionalString(input.llm_instructions, 'llm_instructions', 100_000),
      integration_requirements: integrationRequirements as CreatePendingSchemaInput['integration_requirements'],
      content_scope: contentScope,
      page_target: (input.page_target ?? integrationRequirements?.page_target ?? null) as CreatePendingSchemaInput['page_target'],
      entity_kind: entityKind,
      editor_config: editorConfig,
      tenant_id: project.tenant_id,
    });
    await assignContentScope(env, auth, projectId, {
      table: 'page_schemas',
      entryId: result.schema.id,
      projectId,
    });

    return {
      projectId,
      schema: {
        id: result.schema.id,
        apiSlug: result.schema.api_slug,
        schemaSlug: result.schema.slug,
        name: result.schema.name,
        description: result.schema.description,
        registrationStatus: result.schema.registration_status,
        entityKind: result.schema.entity_kind,
        definitionRevision: result.schema.definition_revision,
        editorConfig: result.schema.editor_config,
      },
      mainSpec: result.mainSpec,
      createdMainSpec: result.createdMainSpec,
    };
  } catch (error) {
    if (error instanceof BindingValidationError) throw error;
    throw new BindingValidationError(safeErrorMessage(error, 'Schema konnte nicht erstellt werden.'), 400, 'schema_create_failed');
  }
}
