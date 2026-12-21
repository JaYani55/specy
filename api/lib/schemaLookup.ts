import type { SupabaseClient } from '@supabase/supabase-js';
import type { SchemaIntegrationRequirementsRecord } from './schemaRouting';

/**
 * Public schema resolution for delivery endpoints (/spec, /spec.txt, /manifest,
 * /pages, /pages/:pageSlug).
 *
 * Schemas are addressed by their globally unique `api_slug`. Since
 * 202609300001 the human-facing `slug` is only unique per tenant — schemas
 * created from templates (e.g. a workspace copy of the bundled 'blog'
 * template) receive a UUID api_slug, so addressing them by their human slug
 * 404s even though the console resolves them by (tenant, slug).
 *
 * Resolution order:
 *  1. `api_slug = slug` — the authoritative public identifier.
 *  2. `slug = slug AND tenant_id IS NULL` — legacy/global default schemas
 *     (seeded 'blog', 'service-product', …) whose api_slug may differ from
 *     their human slug. At most one row exists per human slug among global
 *     schemas (partial unique index).
 *  3. Not found — with a diagnostic hint when a workspace-owned schema uses
 *     the same human slug (never reveals the other tenant's api_slug).
 *
 * When the caller is unauthenticated (anon client), RLS filters rows exactly
 * as before — the fallback cannot expose schemas the caller must not see.
 */
export interface PublicSchemaResolution {
  schema: PublicSchemaRow | null;
  /** True when resolved via the legacy global human-slug fallback. */
  resolvedByHumanSlug?: boolean;
  /** 404 hint when a workspace-owned schema uses the requested human slug. */
  hint?: string;
}

/**
 * Loose row shape of public.page_schemas as delivered by the untyped Supabase
 * clients used across the delivery routes. Narrower endpoint select lists are
 * subsets; unknown extra columns flow through the index signature.
 */
export interface PublicSchemaRow {
  id: string;
  slug: string;
  api_slug: string;
  name: string;
  description: string | null;
  schema: Record<string, unknown>;
  llm_instructions: string | null;
  registration_code: string | null;
  registration_status: string;
  frontend_url: string | null;
  revalidation_endpoint: string | null;
  slug_structure: string;
  integration_requirements: SchemaIntegrationRequirementsRecord | null;
  is_default: boolean;
  created_at: string;
  updated_at: string;
  tenant_id: string | null;
  entity_kind?: 'page' | 'service-product' | 'event';
  definition_revision?: number;
  editor_config?: Record<string, unknown>;
  api_token_required?: boolean | null;
  content_scope?: 'page-collection' | 'single-page' | null;
  [key: string]: unknown;
}

export const schemaNotFoundMessage = (slug: string, hint?: string): string => (
  hint
    ? `Schema "${slug}" not found. ${hint}`
    : `Schema "${slug}" not found`
);

export const resolvePublicSchema = async (
  client: SupabaseClient,
  slug: string,
  select: string,
): Promise<PublicSchemaResolution> => {
  const byApiSlug = await client
    .from('page_schemas')
    .select(select)
    .eq('api_slug', slug)
    .maybeSingle();
  const apiSlugRow = (byApiSlug.data ?? null) as unknown as PublicSchemaRow | null;
  if (apiSlugRow) {
    return { schema: apiSlugRow };
  }

  const globalBySlug = await client
    .from('page_schemas')
    .select(select)
    .eq('slug', slug)
    .is('tenant_id', null)
    .maybeSingle();
  const globalSlugRow = (globalBySlug.data ?? null) as unknown as PublicSchemaRow | null;
  if (globalSlugRow) {
    return { schema: globalSlugRow, resolvedByHumanSlug: true };
  }

  const tenantOwnedMatch = await client
    .from('page_schemas')
    .select('id', { count: 'exact', head: true })
    .eq('slug', slug)
    .not('tenant_id', 'is', null);
  const hasTenantOwnedMatch = !tenantOwnedMatch.error && (tenantOwnedMatch.count ?? 0) > 0;

  return {
    schema: null,
    hint: hasTenantOwnedMatch
      ? 'A workspace-owned schema uses this human slug. Public delivery addresses schemas by their API slug — copy it from the schema settings in the console.'
      : undefined,
  };
};
