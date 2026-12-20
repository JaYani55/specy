// Content Block Types
export type ContentBlock = TextBlock | HeadingBlock | ImageBlock | QuoteBlock | ListBlock | VideoBlock | FormBlock | AudioBlock;

export interface CodeBlockItem {
  id: string;
  language: string;
  code: string;
  label?: string;
  pattern?: string;
  frameworks?: string[];
}

export interface BaseBlock {
  id: string;
  type: string;
}

export interface TextBlock extends BaseBlock {
  type: 'text';
  content: string;
}

export interface HeadingBlock extends BaseBlock {
  type: 'heading';
  content: string;
  level: 'heading1' | 'heading2' | 'heading3' | 'heading4' | 'heading5' | 'heading6';
}

export interface ImageBlock extends BaseBlock {
  type: 'image';
  src: string;
  alt: string;
  caption?: string;
  width?: number;
  height?: number;
}

export interface QuoteBlock extends BaseBlock {
  type: 'quote';
  text: string;
  author?: string;
  source?: string;
}

export interface ListBlock extends BaseBlock {
  type: 'list';
  style: 'ordered' | 'unordered';
  items: string[];
}

export interface VideoBlock extends BaseBlock {
  type: 'video';
  src: string;
  provider: 'youtube' | 'vimeo' | 'other';
  caption?: string;
}

export interface FormBlock extends BaseBlock {
  type: 'form';
  form_id: string;
  form_slug: string;
  form_name: string;
  share_slug?: string;
  requires_auth?: boolean;
}

export interface AudioBlock extends BaseBlock {
  type: 'audio';
  src: string;
  caption?: string;
  contentType?: string;
  /** R2 object key for JWT-authenticated blob-fetch playback (preferred over signed src URL) */
  objectKey?: string;
}

// Page Builder Data Interfaces
export interface Cta {
  title: string;
  description: string;
  primaryButton: string;
}

export interface FaqItem {
  question: string;
  answer: ContentBlock[];
}

export interface HeroStat {
  label: string;
  value: string;
}

export interface Hero {
  image: string;
  stats: HeroStat[];
  title: string;
  description: ContentBlock[];
}

export interface CardItem {
  icon: string;
  color: string;
  items?: string[];
  content?: Array<ContentBlock | { type: 'bullet-point'; id: string; text: string }>;
  title: string;
  description: string;
}

export interface Feature {
  title: string;
  description: ContentBlock[];
  reverse?: boolean;
  alignment?: 'left' | 'center' | 'right';
}

export interface PageBuilderData {
  cta: Cta;
  faq: FaqItem[];
  hero: Hero;
  cards: CardItem[];
  features: Feature[];
  subtitle: string;
  'trainer-module': boolean;
}

// --- Schema-Driven PageBuilder Types ---

export type SchemaRegistrationStatus = 'pending' | 'waiting' | 'registered' | 'archived';

export type SchemaRouteOwnership = 'isolated' | 'shared-layout-only' | 'may-modify-existing';

export type SchemaPageDiscoveryMode = 'schema-scoped-api' | 'supabase-by-schema' | 'infer-content-shape';

export type SchemaFrontendTargetKind = 'collection-slot' | 'detail-page';
export type SchemaContentScope = 'page-collection' | 'single-page';
export type SchemaEntityKind = 'page' | 'service-product' | 'event';

/**
 * Describes where a registered frontend consumes a schema's published pages.
 * This is deliberately separate from the schema JSON and page content JSON.
 */
export interface SchemaFrontendTarget {
  id: string;
  schema_id: string;
  tenant_id?: string | null;
  target_key: string;
  kind: SchemaFrontendTargetKind;
  host_path: string;
  placement_key: string | null;
  supports_preview: boolean;
  is_primary: boolean;
  sort_order: number;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

export interface SchemaFrontendTargetInput {
  target_key: string;
  kind: SchemaFrontendTargetKind;
  host_path: string;
  placement_key?: string | null;
  supports_preview?: boolean;
  is_primary?: boolean;
  sort_order?: number;
  enabled?: boolean;
}

export interface SchemaFrontendTargetRevalidationResult {
  target_key: string;
  kind: SchemaFrontendTargetKind;
  path: string;
  ok: boolean;
  status?: number;
  error?: string;
}

export interface SchemaIntegrationRequirements {
  content_scope?: SchemaContentScope | null;
  page_target?: SchemaPageTarget | null;
  canonical_frontend_url: string | null;
  required_slug_structure: string | null;
  /** Optional separate route template for non-public preview targets (supports_preview: true). */
  preview_slug_structure?: string | null;
  route_base_path: string | null;
  route_ownership: SchemaRouteOwnership;
  allow_temporary_frontend_urls: boolean;
  page_discovery_mode: SchemaPageDiscoveryMode;
  schema_identification_hint: string | null;
  registration_notes: string | null;
}

export interface SchemaPageTarget {
  target_key: string;
  host_path: string;
  page_slug?: string | null;
  is_primary?: boolean;
  enabled?: boolean;
}

export const DEFAULT_SCHEMA_INTEGRATION_REQUIREMENTS: SchemaIntegrationRequirements = {
  canonical_frontend_url: null,
  required_slug_structure: null,
  route_base_path: null,
  route_ownership: 'isolated',
  allow_temporary_frontend_urls: true,
  page_discovery_mode: 'schema-scoped-api',
  schema_identification_hint: null,
  registration_notes: null,
};

export interface PageSchema {
  id: string;
  name: string;
  /** Tenant-local human-facing schema slug. */
  slug: string;
  /** Stable globally unique API identifier; pre-migration values equal the old slug. */
  api_slug: string;
  tenant_slug?: string | null;
  description: string | null;
  schema: Record<string, unknown>;
  llm_instructions: string | null;
  registration_code: string | null;
  registration_status: SchemaRegistrationStatus;
  frontend_url: string | null;
  revalidation_endpoint: string | null;
  revalidation_secret: string | null;
  revalidation_secret_name: string | null;
  slug_structure: string;
  integration_requirements: SchemaIntegrationRequirements | null;
  is_default: boolean;
  tenant_id?: string | null;
  owner_user_id?: string | null;
  created_at: string;
  updated_at: string;
  frontend_targets?: SchemaFrontendTarget[];
  content_scope?: SchemaContentScope;
  page_target?: SchemaPageTarget | null;
  entity_kind?: SchemaEntityKind;
  definition_revision?: number;
  editor_config?: Record<string, unknown>;
}

export interface PageSchemaTemplate {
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

export interface SchemaTemplateDefinition {
  id: string;
  name: string;
  nameDe: string;
  slug: string;
  description: string;
  descriptionDe: string;
  icon: string;
  schema: Record<string, unknown>;
  llm_instructions?: string;
  source: 'bundled' | 'stored';
  external_source_url?: string | null;
}

export interface PageRecord {
  id: string;
  slug: string;
  name: string;
  status: 'draft' | 'published' | 'archived';
  is_draft: boolean;
  content: Record<string, unknown>;
  schema_id: string | null;
  tenant_id?: string | null;
  owner_user_id?: string | null;
  domain_url: string | null;
  updated_at: string;
  published_at: string | null;
}

export interface SchemaFieldDefinition {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'array' | 'object' | 'ContentBlock[]' | 'CodeBlock[]' | 'media';
  /** Help text shown below the field in the Page Builder */
  description?: string;
  /** Input placeholder shown inside the input in the Page Builder */
  placeholder?: string;
  /**
   * Developer / LLM context about the intended function and design of this field.
   * NOT rendered in the Page Builder — exposed only via the schema API and spec.txt.
   */
  meta_description?: string;
  required?: boolean;
  nullable?: boolean;
  properties?: SchemaFieldDefinition[];
  items?: SchemaFieldDefinition;
  enum?: string[];
}

/** Grouping of schemas by their frontend domain (TLD). */
export interface TLDGroup {
  /** The domain URL, or null for unassigned schemas */
  domain: string | null;
  /** Health status of the domain */
  health: 'online' | 'offline' | 'checking' | 'unknown';
  /** Latency in ms (only when online) */
  latency_ms?: number;
  /** All schemas registered to this TLD */
  schemas: PageSchema[];
  /** Page-domain registry row (super-admin management), when known */
  domain_registry?: TLDRegistryEntry | null;
}

/** A row of the page-domain (TLD) registry managed by super-admins. */
export interface TLDRegistryEntry {
  id: string;
  domain_url: string;
  /** Owning tenant — moved via the cascading reassignment RPC */
  tenant_id: string | null;
  /** Arbitrary display name; falls back to the domain URL */
  display_name: string | null;
  schema_count: number;
  /** Whether the registered schemas all belong to the owning tenant */
  ownership_consistent: boolean;
  /** Migration-scope preview: what the reassignment RPC would move */
  page_count?: number;
  product_count?: number;
  event_count?: number;
  /** Distinct companies assigned to the moved events (they move along) */
  company_count?: number;
  /** Companies also referenced by events OUTSIDE the domain — these block the move */
  blocking_company_names?: string[];
  /** Products whose canonical page is outside the domain or referenced by outside events — these block the move */
  blocking_product_names?: string[];
  /** Domains hosting the blocking entities — including them in the move resolves the block */
  suggested_move_domain_urls?: string[];
}

// --- Agent Log Types ---

export interface AgentLog {
  id: string;
  schema_id: string | null;
  schema_slug: string | null;
  tenant_id: string | null;
  method: string;
  path: string;
  status_code: number | null;
  transport_status_code: number | null;
  operation_name: string | null;
  user_id: string | null;
  user_email: string | null;
  request_body: Record<string, unknown> | null;
  response_body: Record<string, unknown> | null;
  duration_ms: number | null;
  ip_address: string | null;
  user_agent: string | null;
  error: string | null;
  created_at: string;
}

export interface AgentLogStats {
  total: number;
  last_24h: number;
  errors: number;
  unique_agents: number;
}

export interface AgentLogPagination {
  page: number;
  limit: number;
  total: number;
  pages: number;
}
