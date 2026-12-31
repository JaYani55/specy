# Architecture Analysis - Mentor Booking Application

This document provides a comprehensive analysis of the frontend architecture, backend communication, and API structure of the Mentor Booking Application.

## Producer and deploy runtime (current)

For the current producer/deployment architecture, read [`deploy-runtime.md`](deploy-runtime.md): Core/provider ownership, artifact/build profiles, orchestration versus customer runtime, execution recovery, and independently controllable deploy paths. For every CLI command and option, read [`../agents/AGENT-DEV-README.md`](../agents/AGENT-DEV-README.md).

## Current Products × Pages implementation (2026-10)

The current code keeps developer-owned `page_schemas.schema`/`pages.content` separate from operational service-product and event rows. Tenant-owned product schemas use `entity_kind = service-product`; service-product create/update/publish/archive uses one transactional aggregate service. Operational events may optionally own one draft/published page in a separate tenant-owned `entity_kind = event` schema, with schedule facts projected from the event row. Both content types use the schema-driven PageBuilder, while the technical Schema Editor remains separate. The existing `mentorbooking_products` table remains a compatibility backing store with stable integer IDs; new product REST/MCP identities are UUIDs. Ordinary page CRUD refuses product/event classifications. Historical records are not converted into schema-backed Product/Event page aggregates; a generated Object read mirror is nevertheless created for every Product by the Product Object migration. Staff profiles, CRM redesign, dedicated event collection tools, typed handoff, and durable invalidation remain out of scope. See [`../features/page-builder.md`](../features/page-builder.md), [`../features/schema-editor.md`](../features/schema-editor.md), [`../features/service-products.md`](../features/service-products.md), [`../features/event-catalogue.md`](../features/event-catalogue.md), [`../features/schema-contracts.md`](../features/schema-contracts.md), and [`../plans/plans-archive/PRODUCT-INTEGRATION.md`](../plans/plans-archive/PRODUCT-INTEGRATION.md).

## 1. Frontend Architecture Analysis

The application is built using **React 18** with **Vite** as the build tool, following a modern component-based architecture with **TypeScript**.

### Current State
- **State Management:** Uses a hybrid approach with **React Context API** for global state (Auth, Theme, Data) and **TanStack Query (React Query)** for server-state management (caching and fetching).
- **UI & Styling:** Leverages **shadcn/ui** (built on Radix UI primitives) and **Tailwind CSS** for a consistent, accessible design system. **Framer Motion** is used for animations.
- **Form Handling:** Robust form management using **React Hook Form** integrated with **Zod** for schema-based validation.
- **Rich Content:** Features a complex "Page Builder" system that uses a JSONB content block structure, with **Tiptap** for rich text editing.

### Identified Problems
1.  **Large Feature Components:** Some page-level components (e.g., `App.tsx`, the schema content editor, and Schema Editor) remain large and need further decomposition. PageBuilder and Schema Editor now have separate feature entry points and a one-way content/schema hierarchy.
2.  **Inconsistent Fetching Patterns:** While TanStack Query is present, some hooks still use manual `useEffect` with `useState` for data fetching, leading to potential data staleness or redundant API calls.
3.  **Legacy Form Prop Drilling:** The isolated historical `LegacyProductContentEditor` still passes the `form` object down to nested Hero, CTA, Cards, Features, and FAQ sections. This does not participate in schema-bound content editing and can be retired after legacy data conversion.
4.  **No Internationalization (i18n):** User-facing strings and labels are hardcoded in German. While this is the current target language, it limits future expansion.
5.  **Complex Custom Storage:** `src/lib/supabase.ts` contains a manual implementation of storage to handle cross-browser session persistence, suggesting underlying issues with default session management.
6.  **Dependency Bloat:** (Fixed) The project previously had multiple redundant drag-and-drop libraries and unused UI packages.

### Applied Maintenance & Fixes
-   **Dependency Consolidation:**
    -   Successfully migrated from the deprecated `react-beautiful-dnd` to `@hello-pangea/dnd` in `src/components/admin/GroupMemberList.tsx`.
    -   Removed redundant `@dnd-kit` packages and unused `react-modal` / `react-device-detect`.
-   **Security Hardening:**
    -   Resolved 7 high-severity ReDoS vulnerabilities in `minimatch` by forcing version `^10.2.1` via `package.json` overrides.
    -   Updated `eslint` and `typescript-eslint` to latest stable versions.
-   **Stability & Refactoring:**
    -   **Full SeaTable Decommissioning:** Removed all legacy SeaTable library code, custom hooks, and type definitions. Verified codebase for 0 linting errors post-removal.
    -   **Context API Cleanup:** Refactored `AuthContext` and `DataContext` to eliminate third-party CRM initialization bottlenecks.
    -   **React 18 Named Export Fixes:** Standardized hook imports across high-traffic files (e.g., `App.tsx`) to resolve TS server resolution errors for `useEffect` and `useState`.
    -   **Auth-Gated Route Rendering:** `AppContent` now reads `loading` from `useAuth()` and renders a full-height `LoadingState` until auth hydration completes, before mounting any routes (including dynamic plugin routes). Previously, routes were rendered immediately with `user?.roles ?? []`, which meant plugin-contributed routes were absent during the auth hydration window and direct visits to plugin URLs (e.g. `/plugins/pluradash/isibot/flow`) fell through to the `*` `NotFound` route. The guard ensures role-based route filtering and `ProtectedRoute` checks operate on a fully-resolved auth state.
-   **Plugin-Contributed Entity Actions (Hook-Driven Button Row):** The `src/components/entity-actions/EntityActionsRow.tsx` component is a generic, pluggable action-row that appears inside core editor pages (Schema Page Builder, Form Editor, Object Editor, and Event Edit). It collects UI actions from plugins through the `knowledgeBase.entity.actions` hook target on mount: it calls `getPluginHooks('knowledgeBase.entity.actions', user.roles)`, walks every registered hook handler in the `transform` contract, and renders small action buttons (e.g. "KB Sync") with a loading spinner and toast-based success/error feedback. If no plugin contributes actions, the component renders nothing — no plugin dependency is hardcoded.
-   **AutoSync on Create (Plugin Hook):** The `knowledgeBase.entity.afterCreate` hook target (`src/services/knowledgeBaseSyncService.ts`) is fired fire-and-forget by the PageBuilder feature's `SchemaContentEditor`, FormEditor, ObjectEditor, and CreateEvent pages after a successful create operation. PluraDash registers a handler that checks `kb_enabled` and `kb_auto_sync_enabled` settings and triggers a synchronous KB document write if both are true. The hook scope is `ui` with `kind: observer`, meaning it never blocks or modifies the payload.
-   **Backend Sync Invocation (Generic API Gateway):** The core route `POST /api/knowledge-base/sync` (defined in `api/routes/knowledgeBase.ts`) accepts `{ sourceTable, sourceRecordId, tenantId }`, authenticates via `requireAuthSession`, then dispatches to the `knowledgeBase.sync.invoke` hook target. PluraDash implements the handler: it resolves the tenant, loads the source record with the caller's own JWT (RLS-respecting, no admin client), serializes the entity to markdown, writes it to R2, upserts the `knowledge_base_documents` row, and rebuilds chunk rows. If no plugin handles the hook, the endpoint returns 501. This keeps the core entirely plugin-agnostic while giving the KB feature a user-facing HTTP boundary. See [api/lib/knowledgeBaseHooks.ts](../../api/lib/knowledgeBaseHooks.ts) for the full hook context contracts and [plugins/pluradash/api/storageHooks.ts](../../plugins/pluradash/api/storageHooks.ts) for the PluraDash implementations.
-   **AuthContext Lifecycle Hardening:** Refactored `AuthProvider` to eliminate a critical async race condition between the `onAuthStateChange` listener and the manual `login()` function. The `isInitialAuthRef` flag is now explicitly set to `false` after the initial session check completes, preventing the listener from intercepting `SIGNED_IN` events triggered by manual logins. Added proper `subscription.unsubscribe()` cleanup in the `useEffect` return to fix a memory leak. Simplified `loadAppData` by removing an unnecessary `new Promise` wrapper around the synchronous `queryClient.setQueryData` call. Removed unreachable `window.location.reload()` call in `logout` (the preceding `window.location.href` assignment causes immediate navigation).
-   **Suggested Next Steps:**
    -   **Route Level Code-Splitting:** Implement `React.lazy` and `Suspense` in `App.tsx` to reduce the initial bundle size and improve load times.
    -   **Standardize Server State:** Categorize all API interactions into TanStack Query hooks (`useQuery`, `useMutation`) to ensure consistent caching and simplified error handling.
    -   **Use Form Context:** Refactor deep form structures to use `FormProvider` from `react-hook-form`, allowing nested components to consume the form state via `useFormContext`.
    -   **Introduce i18n Strategy:** Centralize all copy using a library like `react-i18next` to make the codebase more maintainable and ready for localization.
    -   **Refactor Content Block Logic:** Move the complex logic for generating and manipulating content block IDs/types into standalone utility functions or a dedicated custom hook.

---

## 2. Backend Communication & Feature Packets

The application has been migrated to a **Supabase-only architecture**. Historically, the app used a dual-backend setup with SeaTable for mentor management, but this has been decommissioned to improve reliability and reduce technical debt.

### Core Backend (Supabase)
-   **Authentication (Supabase Auth):** Handles user sessions, registration, and role-based access control (RBAC). 
-   **Product & Page Management:** Manages core product data (`mentorbooking_products`) and dynamic page content stored as JSONB in the `products` table.
-   **Forms Management:** Stores reusable form definitions in `forms` and submissions in `forms_answers`, including share-link, auth, and agent/API access settings. **Poll System Extension:** Includes specialized data models for consensus voting, deadline management, and automated staff reminders via Cloudflare Workers `scheduled` handlers.
-   **Communication Logs & API Observability:** Request/response traffic for the schema API, config routes, forms API, and MCP transport is captured in `agent_logs` by the Worker-side `agentLogger` middleware. The super-admin-only API Administration page (`src/pages/VerwaltungApi.tsx`) acts as the operator surface for this feature: it documents the loggable endpoints, exposes filtering/search for the route catalog, and now provides per-endpoint verbosity settings backed by `system_config` instead of a dedicated settings table.
-   **Mentor & Staff Management:** 
    -   Supabase now acts as the primary source of truth for all users.
    -   Profile metadata (names, bios, initials) is retrieved from the `user_profile` table.
    -   Staff and Mentor identification is handled via the `user_roles` and `roles` tables.
-   **Event & Calendar System:** Facilitates the scheduling of mentoring sessions and tracks event participation. Event history uses Supabase to resolve staff identities.
-   **Media Library (Supabase Storage):** A centralized media management system. Users can browse and upload files (Profile Photos, Product Images) to the `booking_media` bucket.

### Legacy CRM Migration
-   **Decommissioned SeaTable Integration:** All direct connections to the SeaTable API have been removed. 
-   **Under Construction Notice:** Feature sections that relied exclusively on SeaTable data (e.g., detailed mentor bios, specific experience fields) currently display an "Under Construction" migration notice. Data is being transitioned to the `user_profile` table in Supabase.
-   **Fallback Names:** In areas where first/last names were previously sourced from SeaTable, the application now gracefully falls back to the Supabase `Username`.

### Agent Communication Logs
-   **Middleware Placement:** `api/index.ts` mounts `agentLogger` in front of `/api/*` and `/mcp*`, while explicitly mounting `/api/schemas/logs` first and skipping `/api/secrets*` inside the middleware to avoid recursive log creation and secret-adjacent payload capture.
-   **Captured Data:** Each log row stores request method/path, MCP logical operation name, effective status and outer transport status, duration, sanitized JSON request/response payloads, IP address, user agent, optional schema linkage, and an extracted error message. For verified bearer sessions it also stores the Supabase user ID and email claim; unverified credentials are never attributed.
-   **MCP Outcome Semantics:** A tool failure inside a successful JSON-RPC HTTP `200` is logged using the tool's actual inner status (for example, `404`) while retaining `transport_status_code = 200`. UI rows display the logical tool name instead of showing every MCP call only as `/mcp`.
-   **Persistence Model:** Logs are stored in `public.agent_logs`, linked to `page_schemas` when a schema identifier resolves, and hardened by `agent_logs_hardening.sql` so read/delete access is restricted to `super-admin`.
-   **Verbosity Controls:** The interface now derives the list of loggable endpoints dynamically from the API catalog entries marked with `logging: 'agentLogger'`. Super-admins can enable or disable individual endpoints with checkboxes in API Administration; the resulting allowlist is persisted in `system_config` (`logging.mode`, `logging.enabled_endpoints`) and consulted by the middleware through a short-lived cache.
-   **Intentional Exclusions:** `/api/secrets*` remains unlogged even though it is operator-facing, and `/api/schemas/logs*` is excluded to prevent the observability feature from logging itself.

---

## 3. API Structure & Environment Variables

The application uses specialized clients to interact with Supabase services:

### API Clients
1.  **Supabase Client (`src/lib/supabase.ts`):** The primary client for database operations, authentication, and standard storage tasks.
2.  **FileUpload Client (`src/lib/fileUploadClient.ts`):** A specialized configuration for the Supabase storage bucket that allows for multipart file uploads without manual `Content-Type` boundary management.
3.  **Worker Config Endpoints (`api/routes/config.ts` + `src/services/connectionsService.ts`):** Super-admin-only endpoints for reading and updating non-secret runtime settings in `system_config`, including storage settings, mail transport settings, and communication log verbosity.

### Required Environment Variables
To run the application, only the standard Supabase credentials are required. SeaTable environmental variables are no longer used.

| Variable | Description |
| :--- | :--- |
| `VITE_SUPABASE_URL` | The URL of your Supabase project (e.g., `https://xyz.supabase.co`). |
| `VITE_SUPABASE_PUBLISHABLE_KEY` | The publishable key for your Supabase project. |

### Secrets and encryption

Specy uses separate storage mechanisms for public configuration, runtime secrets, and encrypted application-managed secrets. Sensitive values must never be committed to the repository, placed in the browser bundle, or written to `wrangler.jsonc`.

#### Cloudflare Worker secrets

The following values are stored as encrypted Cloudflare Worker secrets and are available only to server-side Worker code:

| Secret | Purpose |
| :--- | :--- |
| `SUPABASE_PUBLISHABLE_KEY` | Publishable Supabase key used by Worker-side client requests. |
| `CF_API_TOKEN` | Used by the connections/configuration surface for permitted Cloudflare operations. |
| `SECRETS_ENCRYPTION_KEY` | Root key used to encrypt and decrypt values stored in `managed_secrets`. |

`SECRETS_ENCRYPTION_KEY` is generated during `npm run setup` with cryptographically secure random bytes. The setup wizard displays the generated value once and instructs the operator to copy it into a secure password manager or secrets vault before storing it with:

```text
npx wrangler secret put SECRETS_ENCRYPTION_KEY
```

The same key must be retained for the lifetime of the installation. If it is lost or replaced, existing encrypted values cannot be decrypted. This affects revalidation secrets, mail credentials, S3 credentials, and any other records in `public.managed_secrets`.

#### Cloudflare Secrets Store

The Supabase server-side secret is stored in the Cloudflare Secrets Store and bound to the Worker through `SS_SUPABASE_SECRET_KEY`:

| Secret | Storage | Purpose |
| :--- | :--- | :--- |
| `SUPABASE_SECRET_KEY` | Cloudflare Secrets Store | Server-side Supabase access that bypasses RLS. Never expose to clients. |

The Secrets Store binding is configured in the generated, git-ignored `wrangler.jsonc`. The committed `wrangler.default.jsonc` contains only placeholders and binding metadata.

#### Application-managed secrets

Secrets such as frontend revalidation tokens, SMTP passwords, Resend API keys, and S3 access keys are stored in `public.managed_secrets` as AES-GCM encrypted payloads. The encryption key is derived from `SECRETS_ENCRYPTION_KEY` using SHA-256 and is used only inside Worker/server-side code.

The application stores metadata and encrypted values, but never returns plaintext secrets through public API responses. Secret-management endpoints are authenticated and excluded from agent request logging to prevent secret-adjacent payload capture.

#### Local development

For local Wrangler development, the setup wizard writes `.dev.vars` with local-only secret values. `.dev.vars`, `.env`, and generated `wrangler.jsonc` files are git-ignored and must not be committed. Vite receives only the `VITE_` values required for the browser; server-only secrets remain in Worker bindings or local development variables.

#### Rotation policy

Application-managed secrets can be rotated through the authenticated connections/secret-management UI. Rotate individual managed values without changing `SECRETS_ENCRYPTION_KEY`. Rotate the encryption key only with a planned migration that decrypts and re-encrypts every `managed_secrets` row; changing it directly makes existing ciphertext unreadable.

---

## 4. Database Schema & Migrations

All database tables are defined as plain SQL files under `migrations/`. They are applied in dependency order by the interactive setup wizard (`scripts/setup.mjs`) via the **Supabase Management API**.

### Migration Files

| File | Description |
| :--- | :--- |
| `preamble.sql` | **Must run first.** Defines shared types (`app_enum`) and all trigger functions used by later migrations. Fully idempotent via `CREATE OR REPLACE` / `DO $$ … EXCEPTION WHEN duplicate_object`. |
| `user_profile.sql` | User profile table (`public.user_profile`). No foreign-key dependencies outside `auth.users`. |
| `roles.sql` | Application roles table (`public.roles`). Uses the `app_enum[]` type defined in `preamble.sql`. |
| `employers.sql` | Employer organisation table (`public.employers`). Has a FK to `user_profile`. |
| `user_roles.sql` | Many-to-many join between `user_profile` and `roles`. |
| `mentor_groups.sql` | Mentor group definitions. No external FK dependencies. |
| `products.sql` | Product/page records stored as JSONB (`public.products`). Uses `set_current_timestamp_updated_at` and `sync_is_draft_with_status` trigger functions. **Note:** this table is renamed to `pages` by `pages.sql`. |
| `page_schemas.sql` | Schema registry for the dynamic page-builder (`public.page_schemas`). Seeded with the default `service-product` schema. Uses `set_current_timestamp_updated_at`. |
| `forms.sql` | Form definitions table (`public.forms`) with JSONB schema, LLM instructions, share-link settings, API access flags, and RLS policies. |
| `forms_answers.sql` | Form submission storage (`public.forms_answers`) keyed to `forms`, including `source_slug`, submission channel, and RLS policies. |
| `mentorbooking_products.sql` | Booking products / pillars (`public.mentorbooking_products`). FK to `products`. |
| `pages.sql` | Renames `products` → `pages`, adds `schema_id` FK to `page_schemas`, and renames the FK constraint on `mentorbooking_products`. **Must run after `mentorbooking_products.sql`** so the constraint to rename already exists. |
| `mentorbooking_events.sql` | Event scheduling table. FKs to `employers` and `mentorbooking_products`. Uses `update_event_status` and `update_event_status_on_request` trigger functions. |
| `mentorbooking_events_archive.sql` | Archived events table. Same FK requirements as `mentorbooking_events`. Tenancy columns + RLS land via `202612160001_events_archive_tenant_rls.sql`. |
| `mentorbooking_notifications.sql` | Per-user event notifications. FK to `user_profile`. |
| `agent_logs.sql` | Page-builder AI agent request/response log. FK to `page_schemas`. |
| `agent_logs_hardening.sql` | Tightens `agent_logs` access so only `super-admin` can read/delete operational logs. |
| `202610010001_agent_logs_mcp_context.sql` | Adds verified user attribution, logical MCP operation names, and separate tool/transport status columns to `agent_logs`. |
| `202610020001_schema_entity_contract.sql` | Adds schema entity classification, definition revisions, and non-executable editor hints. |
| `202610020002_product_page_delete_safety.sql` | Restricts product/page and event/archive references and adds atomic tenant-scoped product/page deletion. |
| `202610020003_service_product_aggregates.sql` | Adds UUID service-product IDs, versioning, an allow-listed compatibility view, transactional aggregate RPCs, and page/product completeness. |
| `202610020004_product_content_validation.sql` | Validates product content inside database update/publication RPCs. |
| `202610030001_event_page_aggregates.sql` | Adds optional event-page ownership, tenant/entity checks, aggregate RPCs, timezone validation, and event-page public lifecycle safeguards. |
| `202610040004_product_scoped_fields_and_object_sources.sql` | Adds Product-owned Product/Event field definitions and protects generated Object source links. |
| `202610040005_product_object_projection.sql` | Adds transaction-synchronized generated Product Objects and their public allow-listed Product/Event read model. |
| `202610040006_product_event_dynamic_data_contract.sql` | Separates Page editorial/revalidation payloads from dynamic Product Object data and adds typed Event registration/capacity fields. |
| `202610040007_product_object_api_access.sql` | Adds source-owned API visibility preferences for generated Product Objects while preserving page publication and schema-registration gates. |
| `202610050001_backfill_event_registration_capacity.sql` | Backfills typed Event registration/capacity fields from explicit, recognized legacy values and refreshes generated Product Objects via Event triggers. |
| `202610050002_product_delete_with_events.sql` | Adds tenant/version-checked hard Product deletion with linked active Events, archived Event history, Event Pages, Product Page, and generated Object cleanup. |
| `202612160001_events_archive_tenant_rls.sql` | Close-out: adds `owner_user_id`/`tenant_id` (+FKs, DEFAULTs), backfills from company → product → coach, and enables RLS on the legacy archive with the post-cutover hard-tenancy policy template. |
| `202610050003_product_object_api_independent_from_pages.sql` | Makes generated Product Object API access follow Object settings independently from Page publication/schema registration. |
| `objects.sql` | Arbitrarily-definable data objects (`public.objects`). Each row stores a schema JSONB (field definitions) and a data JSONB payload. Access controlled via `requires_auth` and `api_enabled`. Admin/super-admin can write; super-admin can delete. Uses `set_current_timestamp_updated_at` trigger. |
| `system_config.sql` | Generic key/value store for non-sensitive runtime settings such as storage configuration and communication-log verbosity. |
| `Auth/Access_hook.sql` | Supabase Auth hook function (`custom_access_token_hook`) that injects `user_roles` into JWT claims. Requires `roles` and `user_roles` tables to exist. Also includes `GRANT EXECUTE … TO supabase_auth_admin`, `GRANT USAGE ON SCHEMA public`, and the corresponding `REVOKE` from `authenticated`, `anon`, `public` — required for the hook to be callable by Supabase Auth internals. |
| `storage.default.sql` _(template)_ | **Template only — not applied directly.** Defines four RLS policies for Supabase Storage (`public read`, `authenticated insert/update/delete`) using the placeholder `REPLACE_WITH_STORAGE_BUCKET`. The wizard substitutes the user-chosen bucket name and applies the result. **Skipped entirely when `STORAGE_PROVIDER = r2`** — Cloudflare R2 manages its own permissions outside Supabase. |

### Dependency Order

```
preamble.sql                    (app_enum, trigger functions)
  └─ user_profile.sql
       └─ employers.sql
       └─ user_roles.sql
  └─ roles.sql
       └─ user_roles.sql
  └─ products.sql
       └─ mentorbooking_products.sql
            └─ pages.sql        (renames products + FK on mentorbooking_products)
            └─ mentorbooking_events.sql
            └─ mentorbooking_events_archive.sql
  └─ forms.sql
      └─ forms_answers.sql
  └─ page_schemas.sql
       └─ pages.sql
       └─ agent_logs.sql
      └─ agent_logs_hardening.sql
  mentor_groups.sql             (standalone)
  mentorbooking_notifications.sql  (← user_profile)
  system_config.sql             (standalone runtime settings store)
  objects.sql                   (standalone; needs preamble trigger function only)
  Auth/Access_hook.sql          (← roles + user_roles — must be last)
  storage.sql                   (generated from storage.default.sql — Supabase provider only)
```

### Shared Types & Trigger Functions (`preamble.sql`)

| Symbol | Type | Used by |
| :--- | :--- | :--- |
| `public.app_enum` | `ENUM` | `roles.sql` (`app app_enum[]` column) |
| `set_current_timestamp_updated_at()` | trigger fn | `products.sql`, `page_schemas.sql` |
| `set_current_timestamp_updated_at()` | trigger fn | `forms.sql` |
| `set_current_timestamp_updated_at()` | trigger fn | `objects.sql` |
| `sync_is_draft_with_status()` | trigger fn | `products.sql` (keeps `is_draft` ↔ `status` in sync) |
| `update_event_status()` | trigger fn | `mentorbooking_events.sql` (INSERT / UPDATE trigger) |
| `update_event_status_on_request()` | trigger fn | `mentorbooking_events.sql` (UPDATE trigger) |

---

## 5. Setup Wizard (`scripts/setup.mjs`)

Run with `npm run setup`. An interactive CLI wizard ([@clack/prompts](https://github.com/natemoo-re/clack) + [picocolors](https://github.com/alexeyraspopov/picocolors)) that provisions a fresh Cloudflare Workers deployment end-to-end.

### Wizard Steps

| Step | Function | What it does |
| :--- | :--- | :--- |
| 1 | `stepLogin()` | Runs `wrangler login` if not already authenticated. |
| 2 | `detectAccountId()` | Lists Cloudflare account memberships from `wrangler whoami` and lets the user choose one, or enter an Account ID manually. |
| 3 | `stepSecretsStore()` | Lists existing Secrets Stores via `wrangler secrets-store store list`. Creates one named `specy` if none exist. |
| 4 | `patchWranglerJsonc()` | Copies `wrangler.default.jsonc` → `wrangler.jsonc` and substitutes `CF_ACCOUNT_ID` + `SECRETS_STORE_ID`. |
| 5 | `stepApiToken()` | Prompts for a Cloudflare API token and stores it as a Worker secret via `wrangler secret put CF_API_TOKEN`. |
| 6 | `stepSupabaseSecrets()` | Collects Supabase URL, publishable key, secret key, and storage config. Stores: `SUPABASE_PUBLISHABLE_KEY` as a Worker secret; `SUPABASE_SECRET_KEY` in the Secrets Store. Calls `writeEnvFile()` to write `.env` with `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` for Vite build-time substitution. |
| 6b | `patchWranglerVars()` | Writes `SUPABASE_URL`, `STORAGE_PROVIDER`, `STORAGE_BUCKET`, `R2_PUBLIC_URL` into the `vars` block of `wrangler.jsonc`. |
| 7 | `stepMigrations()` | Applies all SQL migrations via the Supabase Management API (see below). When `STORAGE_PROVIDER = supabase`, also generates and applies storage RLS policies from `storage.default.sql` with the user-chosen bucket name substituted. Skips storage policies entirely for R2. After all migrations succeed, automatically registers `custom_access_token_hook` as the Supabase JWT claims hook via `PATCH /v1/projects/{ref}/config/auth`. |
| 8 | `stepFirstAdmin()` | Optionally creates the first super-admin user. Creates an auth user with `email_confirm: true` (immediately active), upserts a `super-admin` role with `app: ["mentorbooking"]`, creates a `user_profile` row, and assigns the role via `user_roles`. |
| 9 | `stepBuild()` | Runs `npm run build`. Vite reads `.env` written in step 6 and bakes `VITE_` variables into the browser bundle. |
| 10 | `stepDeploy()` | Runs `wrangler deploy`. |

### Secret Storage Strategy

| Value | Where stored | Reason |
| :--- | :--- | :--- |
| `CF_API_TOKEN` | Worker secret (`wrangler secret put`) | Used by the deployed Worker at runtime for the `/verwaltung/connections` UI |
| `SUPABASE_PUBLISHABLE_KEY` | Worker secret (`wrangler secret put`) | Safe for client use but kept out of source control |
| `SUPABASE_SECRET_KEY` | Cloudflare Secrets Store | Bypasses RLS — must be kept strictly server-side |
| `SUPABASE_URL`, `STORAGE_*` | `wrangler.jsonc` `vars` block (git-ignored) | Non-sensitive; written once by the wizard |

### `wrangler.jsonc` Template System

`wrangler.default.jsonc` is the **committed** template. It contains placeholder strings (`REPLACE_WITH_YOUR_CF_ACCOUNT_ID`, etc.) and defines only the `SS_SUPABASE_SECRET_KEY` binding under `secrets_store_secrets`. The wizard generates `wrangler.jsonc` (git-ignored) by substituting real values — it is never committed.

### Migration Step Detail (`stepMigrations`)

1. **Schema check** — queries the Supabase REST API with the secret key to see if `pages` already exists. If so, offers to skip.
2. **PAT prompt** — asks for a Supabase personal access token (must start with `sb_pat_` or `sbp_`). The PAT is used only during setup and is never stored.
3. **Sequential execution** — applies each file in the [dependency order](#dependency-order) above via `POST https://api.supabase.com/v1/projects/{ref}/database/query`.
4. **Interactive failure handling** — if a migration fails, the error is displayed in full and the user is asked `Continue with remaining migrations? (y/N)` (default: No) before proceeding.
5. **Auth hook registration** — after all migrations succeed, sends `PATCH https://api.supabase.com/v1/projects/{ref}/config/auth` with `hook_custom_access_token_enabled: true` and `hook_custom_access_token_uri: "pg-functions://postgres/public/custom_access_token_hook"`. Equivalent to registering the hook manually in **Authentication → Auth Hooks** in the Supabase dashboard.
