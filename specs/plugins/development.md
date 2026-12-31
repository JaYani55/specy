# Plugin Development Guide

This document is the definitive reference for developing, installing, and maintaining plugins for this CMS.

---

## Table of Contents

1. [Overview](#1-overview)
2. [Plugin Directory Structure](#2-plugin-directory-structure)
3. [plugin.json Manifest](#3-pluginjson-manifest)
4. [Frontend Entrypoint (src/index.tsx)](#4-frontend-entrypoint-srcindextsx)
5. [Adding Pages and Routes](#5-adding-pages-and-routes)
6. [Adding Sidebar Items](#6-adding-sidebar-items)
7. [Adding API Routes](#7-adding-api-routes)
8. [Adding Database Migrations](#8-adding-database-migrations)
9. [Reading Plugin Configuration](#9-reading-plugin-configuration)
10. [Available Imports and Shared Infrastructure](#10-available-imports-and-shared-infrastructure)
11. [Installation Workflow](#11-installation-workflow)
12. [Security Requirements](#12-security-requirements)
13. [Licensing and EUPL Compliance](#13-licensing-and-eupl-compliance)
14. [Versioning and Compatibility](#14-versioning-and-compatibility)
15. [Complete Minimal Example](#15-complete-minimal-example)

---

## 1. Overview

The plugin system works similarly to WordPress plugins with a key difference: it is **build-time, not runtime**. The workspace source of truth is now the top-level `plugins/{slug}/` directory. Local plugins live there directly, and remote plugins are downloaded there by the installer. Generated registry files then wire those plugins into the build. A **rebuild and redeploy is required** after installing or updating a plugin.

```
local plugin or GitHub repo  →  plugins/{slug}/  →  register-plugins.mjs  →  generated registries  →  build  →  deploy
```

Plugins can contribute:
- **Frontend pages** (React components) registered as routes
- **Sidebar navigation items** (linked to those routes)
- **Build-time hook handlers** registered centrally and discovered via generated registries
- **API routes** (Hono handlers, mounted under `/api/plugin/{slug}/`)
- **Database migrations** (SQL files to apply to Supabase)
- **Configuration values** (key-value pairs stored in the `plugins` table)
- **Discovery metadata** for hooks, API surfaces, and plugin capabilities exposed via `/api/plugins`

### Central Registry Model

The CMS now maintains **multiple generated plugin registries** from the workspace plugin folder:

- `plugins/{slug}/` — workspace plugin source code and manifests
- `src/plugins/registry.ts` — generated plugin entrypoints (`PluginDefinition[]`)
- `src/plugins/hooks-registry.ts` — flattened build-time hook contributions (`PluginHookContribution[]`)
- `api/plugin-routes.ts` — generated Hono mount table for plugin APIs
- `api/plugin-hooks.ts` — generated backend hook contributions for core API/service hook runners
- `api/plugin-metadata.ts` — generated runtime-discovery metadata for hooks, APIs, and capabilities
- `wrangler.jsonc` — auto-generated plugin binding section (AI Gateway, KV, Durable Objects) injected from plugin manifests

This keeps the extension boundary centralized and explicit for EUPL-safe interoperability:

- executable plugin code is still integrated at build time
- runtime discovery is **descriptive**, not dynamic code loading
- plugin authors can add new interfaces and also declare attachments to clearly named core hook targets

> **Current rollout status:** the central registries and discovery metadata are live. Core hook targets are being adopted incrementally. Only rely on hook targets that are explicitly documented by the CMS.

Media-related hook targets currently available to plugins:

- `storage.tenant.policy` — backend entitlement and quota rules for tenant-managed storage
- `storage.tenant.sources` — backend filtering of media source visibility and source selection
- `media.url.resolve` — frontend normalization of persisted media URLs before rendering in authenticated UI surfaces

Media routing rule for plugin-owned tenant objects:

- If a plugin persists tenant-managed object keys such as `tenant/<tenant>/user/<user>/...`, frontend URL normalization must route those URLs onto the worker delivery surface instead of relying on raw Supabase public bucket URLs.
- Worker delivery must resolve the mount from the tracked `source_mount_id` in `public.tenant_storage_objects`; do not guess the provider from bucket names, URL prefixes, or whichever mount is currently marked as default.

Settings-related hook targets currently available to plugins:

- `settings.defaultLanding.options` — extend the selectable landing views shown in settings
- `settings.defaultLanding.resolve` — resolve the preferred landing view key for the current user
- `settings.defaultLanding.path` — map a resolved landing view key to the route path owned by the plugin

### Multi-Tenancy And Distribution Model

Plugin tenancy is not fully implemented yet, but new plugin work should follow the target model below.

There are currently two registry categories:

- `kind = 'webapp'`: external applications represented as links or registrations
- `kind = 'plugin'`: build-time addon packages installed into `plugins/{slug}/` and shipped with the CMS build

Target tenancy model:

- simple external webapp links should use normal tenant association
- registered webapps should be treated as tenant-scoped registrations, not one globally shared registration
- build-time plugins remain globally present in the deployed codebase once installed, but access to them should be controlled separately from installation
- paid addon plugins are intended to use plugin-specific active `user_roles` emitted by the auth hook so access can be granted per user even when the package is installed globally
- one tenant may provision the same addon package for multiple end users inside that tenant

Implication for plugin authors:

- do not assume package installation means every authenticated user may access the plugin
- design plugin pages and APIs so they can later honor plugin-specific entitlements from JWT claims or CMS permission helpers
- if your plugin stores tenant-owned business data, include `tenant_id` and tenant-aware RLS from the start

---

## 2. Plugin Directory Structure

Every plugin repository must follow this layout:

```
my-plugin/
├── plugin.json          ← REQUIRED: manifest file (see §3)
├── src/
│   ├── index.tsx        ← REQUIRED: exports PluginDefinition as default
│   └── pages/
│       └── Dashboard.tsx
├── api/
│   └── index.ts         ← OPTIONAL: Hono route file for API additions
├── migrations/
│   ├── 001_create_my_table.sql   ← OPTIONAL: forward migration
│   └── down/
│       └── 001_create_my_table.sql   ← REQUIRED when a forward migration exists
└── README.md
```

The only **strictly required** files are `plugin.json` and the entrypoint declared in it (defaults to `src/index.tsx`).

If a plugin ships any forward SQL migration, it must also ship a matching downmigration file under `migrations/down/` that cleanly reverses it.

---

## 3. plugin.json Manifest

This is the metadata file the install script reads and validates.

```json
{
  "id": "my-plugin",
  "name": "My Plugin",
  "version": "1.0.0",
  "description": "A short description shown in the Plugins admin page.",
  "author": "Your Name",
  "author_url": "https://github.com/yourname",
  "license": "MIT",
  "repository": "https://github.com/yourname/my-plugin",
  "entrypoint": "src/index.tsx",
  "api_entrypoint": "api/index.ts",
  "migrations": [
    "migrations/001_create_my_table.sql"
  ],
  "min_cms_version": ">=1.0.0",
  "required_npm_dependencies": {
    "some-library": "^2.0.0"
  },
  "hook_metadata": [
    {
      "key": "forms-audit-observer",
      "target": "forms.beforeCreate",
      "scope": "service",
      "kind": "observer",
      "order": 100,
      "description": "Records form-creation attempts for audit purposes."
    }
  ],
  "api_metadata": {
    "routes": [
      {
        "method": "GET",
        "path": "/data",
        "summary": "Returns plugin-owned records for the current user."
      }
    ]
  },
  "capabilities": [
    {
      "key": "my-plugin-dashboard",
      "kind": "interface",
      "targets": ["/plugins/my-plugin/dashboard"],
      "description": "Adds a dedicated plugin dashboard page."
    }
  },
  "config_schema": [
    {
      "key": "api_key",
      "type": "secret",
      "label": "API Key",
      "description": "Your service API key",
      "required": false
    }
  ],
  "wrangler_bindings": {
    "ai": {
      "binding": "AI"
    }
  }
}
```

### Required fields

| Field | Type | Description |
|---|---|---|
| `id` | `string` | Unique lowercase identifier. Used as directory name in `plugins/`. URL-safe characters only (`a-z`, `0-9`, `-`). |
| `name` | `string` | Human-readable display name. |
| `version` | `string` | Semantic version (e.g. `"1.2.0"`). |
| `author` | `string` | Author name. |
| `license` | `string` | SPDX license identifier (e.g. `"MIT"`, `"Apache-2.0"`). |
| `repository` | `string` | Full GitHub URL. |

### Optional fields

| Field | Type | Default | Description |
|---|---|---|---|
| `description` | `string` | — | Short description. |
| `author_url` | `string` | — | Author website or GitHub profile URL. |
| `entrypoint` | `string` | `"src/index.tsx"` | Path to the frontend TS/TSX entrypoint relative to the plugin root. |
| `api_entrypoint` | `string` | `"api/index.ts"` | Path to the Hono API route file (only needed if the plugin adds API routes). |
| `api_hooks_entrypoint` | `string` | — | Path to backend hook contributions consumed by Core services. |
| `workflow_exports` | `object` | `{}` | Workflow class name → provider-relative TypeScript module. Generated into `api/plugin-workflows.ts`; modules must exist and cannot escape the plugin root. |
| `deployTargetAliases` | `object[]` | `[]` | Public deploy-target alias, namespaced provider, contract/CLI versions, baseline, authorization/approval policy keys, capabilities, owner plugin, and execution-engine metadata. Public aliases are distinct from implementation-provider keys. |
| `migrations` | `string[]` | `[]` | Forward SQL migration file paths relative to the plugin root. The install script prints these — you must apply them manually. Every listed forward migration must have a matching rollback file under `migrations/down/` with the same filename, even though downmigrations are not listed in `plugin.json`. |
| `min_cms_version` | `string` | — | Minimum CMS version required (semver range). Informational only. |
| `required_npm_dependencies` | `object` | `{}` | npm packages this plugin requires, as `{"package-name": "semver-range"}`. The install script runs `npm install` for these automatically. |
| `hook_metadata` | `object[]` | `[]` | Optional descriptive hook registry metadata. Each entry declares `key`, `target`, `scope` (`"ui" | "page" | "service" | "api"`), `kind` (`"observer" | "validator" | "transform"`), optional `order`, and `description`. This metadata is exposed via `/api/plugins`. |
| `api_metadata` | `object` | — | Optional descriptive API metadata for runtime discovery. Supports `basePath` and `routes[]`, where each route declares `method`, `path`, and optional `summary`. |
| `capabilities` | `object[]` | `[]` | Optional high-level capability descriptors for discovery/admin tooling. Each entry declares `key`, `kind` (`"interface" | "hook" | "api"`), optional `targets[]`, and `description`. |
| `config_schema` | `object[]` | `[]` | Configuration fields the plugin needs. Each entry has `key`, `label`, optional `description`, `type` (`"text" | "textarea" | "url" | "secret"`), optional `required`, optional `placeholder`, and optional `expose_to_frontend`. The install script prints these at the end; values are set via the Plugins admin UI at `/plugins`. |
| `wrangler_bindings` | `object` | — | **Deprecated.** Concrete Cloudflare Worker binding entries injected verbatim into `wrangler.jsonc`. Point at account-global instances and break per-environment deployments — declare `wrangler_intents` instead. See [§3.1 — Wrangler Bindings (legacy)](#31-wrangler-bindings-legacy). |
| `wrangler_intents` | `object` | — | **Binding intents (preferred).** Declare *requirements* (binding + purpose + scope), never concrete instances; core resolves a per-environment instance name and provisions it. See [§3.2 — Binding Intents](#32-binding-intents). |
| `deployment_path` | `string` | `"cloudflare"` | The vendor cloud system the plugin's cloud bindings are declared against. **Binding management is part of a plugin: developers must declare their cloud system bindings based on the deployment path — `cloudflare` is the current default and only deployment path.** Unknown paths are rejected at build/install time. |

### 3.1 Wrangler Bindings (legacy — deprecated)

> **Deprecated:** `wrangler_bindings` declares **concrete instances** (account-global
> queue names, KV ids, store ids). Every deployment therefore shares one instance —
> which broke cross-environment deploys with cryptic consumer-registration errors and
> silently routed dev traffic into prod queues. Declare
> [`wrangler_intents`](#32-binding-intents) instead. Both forms are accepted during
> migration; `wrangler_intents` wins when both are present, and legacy-only manifests
> produce a deprecation warning on every build.

If your plugin needs Cloudflare Worker bindings (AI Gateway, KV namespaces, Durable Objects, Queues, Vars, Secrets Store), declare them in `plugin.json` under `wrangler_bindings`. The build system automatically injects these into `wrangler.jsonc` inside a dedicated auto-generated section.

> **Note:** `r2_buckets` is owned by the CMS core and cannot be declared in `wrangler_bindings` — plugins consume the shared `MEDIA_BUCKET` binding instead (see [r2-file-storage.md](../agents/r2-file-storage.md)). `vars` and `secrets_store_secrets` are merged into the core sections of `wrangler.jsonc` with per-name conflict detection: duplicate var keys or secret bindings across plugins abort the build.

#### Supported binding types

```typescript
interface PluginWranglerBindings {
  /** AI binding for Workers AI (singleton object, not array). */
  ai?: PluginWranglerAiBinding;
  /** KV namespace bindings. */
  kv_namespaces?: PluginWranglerKvBinding[];
  /** Durable Object bindings. */
  durable_objects?: PluginWranglerDurableObjectBinding[];
  /** Cloudflare Workflow engine bindings. */
  workflows?: PluginWranglerWorkflowBinding[];
  /** Queue producers/consumers (merged into the core queues config). */
  queues?: PluginWranglerQueuesBinding;
  /** Plain-text vars merged into the core "vars" object. Keys must be unique across all plugins. */
  vars?: Record<string, string>;
  /** Secrets Store bindings merged into the core "secrets_store_secrets" array. Binding names must be unique across all plugins. */
  secrets_store_secrets?: PluginWranglerSecretsStoreBinding[];
}

interface PluginWranglerAiBinding {
  binding: string;    // JS variable name, typically "AI"
}

interface PluginWranglerKvBinding {
  binding: string;       // JS variable name, e.g. "MY_PLUGIN_KV"
  namespace_id: string;  // KV namespace ID (32-char hex string)
}

interface PluginWranglerDurableObjectBinding {
  name: string;       // JS variable name, e.g. "MY_PLUGIN_DO"
  class_name: string; // Durable Object class name exported by the Worker
}

interface PluginWranglerWorkflowBinding {
  binding: string;       // JS variable name, e.g. "DURABLE_EXECUTION_RUNNER"
  name: string;          // Resolved per-environment Workflow name
  class_name: string;    // Workflow class exported by the provider module
  script_name?: string;  // Optional external Worker for Trustless v2
  limits?: { steps?: number };
}

interface PluginWranglerQueuesBinding {
  producers?: Array<{ queue: string; binding: string }>;
  consumers?: Array<{ queue: string; max_batch_size?: number; max_batch_timeout?: number }>;
}

interface PluginWranglerSecretsStoreBinding {
  binding: string;     // JS variable name, e.g. "SS_TWILIO_AUTH_SECRET"
  store_id: string;    // Cloudflare Secrets Store UUID
  secret_name: string; // Secret name inside the store
}
```

> Source of truth: `src/types/plugin.ts` (`PluginWranglerBindings` and the
> per-type interfaces). The type system also accepts `r2_buckets`, but the
> build rejects it with a warning — see the note above.

#### Example

```json
{
  "wrangler_bindings": {
    "ai": {
      "binding": "AI"
    },
    "kv_namespaces": [
      {
        "binding": "MY_PLUGIN_KV",
        "namespace_id": "0123456789abcdef0123456789abcdef"
      }
    ],
    "durable_objects": [
      {
        "name": "MY_PLUGIN_DO",
        "class_name": "MyDurableObject"
      }
    ]
  }
}
```

#### Conflict detection

The build system validates that no two plugins declare the same binding name within a given type. If a conflict is detected, the build fails with a clear error message pointing to the two plugins involved.

#### EUPL compliance

Declaring wrangler bindings in `plugin.json` keeps plugin infrastructure requirements in plugin code, never in core wrangler config files. The core provides only the merge mechanism — a build-time hook that reads plugin manifests and writes the auto-generated section in `wrangler.jsonc`. This follows the same pattern as `migrations[]` and `config_schema`.

### 3.2 Binding Intents (preferred)

The Binding Intent & Provisioning System (BIPS) implements the doctrine that **binding management is part of a plugin**: your plugin declares its cloud-system bindings **based on the deployment path** (`deployment_path` — `cloudflare` is the current default and only deployment path), as **intents** — requirements, never concrete instances. Core owns the mechanism: deterministic resolution, provisioning, a resource ledger, and injection into `wrangler.jsonc`.

```json
{
  "deployment_path": "cloudflare",
  "wrangler_intents": {
    "queues": [
      {
        "binding": "ISIBOT_SMS_QUEUE",
        "purpose": "sms-notifications",
        "scope": "environment",
        "consumer": { "max_batch_size": 5, "max_batch_timeout": 10 }
      }
    ],
    "kv_namespaces": [
      { "binding": "MY_PLUGIN_KV", "purpose": "cache" }
    ],
    "secrets_store_secrets": [
      { "binding": "SS_TWILIO_ACCOUNT_SID", "purpose": "twilio-account-sid", "scope": "shared" }
    ],
    "vars": { "MY_PLUGIN_LOG_LEVEL": "" }
  }
}
```

#### Intent fields

| Field | Meaning |
|---|---|
| `binding` | The JS identifier on `env` — your plugin code only ever reads `env.<BINDING>`. Unique across plugins per kind. |
| `purpose` | Semantic slug (`[a-z][a-z0-9-]*`); combined with the deployment worker name and your plugin id into the instance name. Single-source per plugin. |
| `scope` | `"environment"` (default) — every deployment gets its **own instance**, resolved as `{worker-name}--{plugin-id}--{purpose}` (e.g. `specy-dev--pluradash--sms-notifications`). `"shared"` — explicit opt-in to one account-global instance, resolved as `{plugin-id}--{purpose}`. |
| `consumer` (queues) | Consumer settings, registered against the **same resolved instance** as the producer. |
| `secret_name` / `store_id` (secrets) | Link target inside the Secrets Store; omit `store_id` to resolve the deployment's core store (`SECRETS_STORE_ID`). Values stay in the Secrets Store, never in the manifest. |

#### What core does for you

1. **Validate** (build and install time): kind whitelist, purpose slug, single-source purposes, cross-plugin binding conflicts, deployment path. `r2_buckets` remains core-owned.
2. **Resolve** deterministically per environment — two deployments of the same stack can never collide (this is what fixes the queue duplicate-consumer incident: the dev deploy gets its own queue instead of reusing prod's).
3. **Provision** (`npm run bindings:provision`, also attempted by the installer when `CF_API_TOKEN` is available): create-or-get via the Cloudflare API, recorded in the resource ledger. Run order: install → provision → build → deploy.
4. **Inject** the resolved entries into `wrangler.jsonc` — your runtime code is untouched (`env.ISIBOT_SMS_QUEUE`).

The full contract (ledger, teardown, Secrets Store verification, deployment-path extensibility) is specified in [`../platform/binding-management.md`](../platform/binding-management.md).

#### EUPL note

As with `wrangler_bindings`, intents keep plugin infrastructure requirements in `plugin.json` — but unlike the legacy form, the *instance* is core-resolved deployment configuration while the *requirement* stays plugin-declared. Plugins depend only on the shape of the mechanism, never on concrete cloud resource names.

### 3.3 Deploy-target aliases and execution-engine bindings

Deploy-target providers use the existing `bindings.deployTargets` hook; no additional hook target is required. Public aliases and engine implementations are separate concerns:

- `deployTargetAliases` supplies the public alias, namespaced implementation provider, target/CLI contract versions, baseline hash, authorization/approval policy keys, capabilities, owner plugin, and `executionEngine` metadata (`binding`, `purpose`, `kind`, `contractVersion`, and start/get/cancel/reconcile capabilities).
- `workflow_exports` maps each provider Workflow class to its provider-relative module. Core generates `api/plugin-workflows.ts` and the Wrangler `workflows` block from these declarations and `wrangler_intents.workflows`.
- `wrangler_intents.workflows` entries require `binding`, `class_name`, `purpose`, `scope: "environment"`, positive integer `contractVersion`, boolean start/get/cancel/reconcile capabilities, and optional `script_name`/`limits.steps`.

Core validates alias ownership and collisions, provider namespaces, baseline versions, and RPC/capability compatibility before syncing `public.deploy_target_aliases` through `register_deploy_target_alias`. Internal class names, script names, and binding mappings stay server-side; discovery exposes only engine kind, RPC contract version, and capabilities.

The engine RPC is `DeploymentExecutionEngine` with `startExecution`, `getExecution`, `cancelExecution`, and `reconcileExecution`. Core dispatches through that contract and never imports a provider engine class or calls DO/Workflow internals. DO, Workflow, and HTTP engines are composable alternatives. Compile-only aliases omit `executionEngine` and fail execution with `deploy_execute_unsupported`.

**Artifact boundary:** engine interoperability does not make every artifact format interchangeable. Current compile/upload/CLI behavior is Worker-specific. Additional paths must advertise a versioned artifact/build profile and independently control configuration, credentials, lifecycle, and trust topology. See [`../architecture/deploy-runtime.md`](../architecture/deploy-runtime.md).

Current BIPS Durable Object intents support only `name` and `class_name`; they do not provide complete cross-Worker export/migration wiring. `workflows` is a new intent kind and requires the schema/generator/provisioner/ledger/teardown extensions before use. Generated files, including `api/plugin-workflows.ts`, are gitignored and must never be edited manually. Execution-engine bindings are BIPS control-plane infrastructure, not `public.project_bindings` resources.

Provider uninstall/teardown is blocked while executions are active. Alias removal follows confirmed draining, and deployment audit history remains restrict-delete. Same-Worker generated exports retain the documented same-isolate risk; Trustless v2 requires a separate engine Worker, scoped resource access, and signed execution grants.

### Optional runtime access contract

`PluginDefinition` also supports an optional frontend access contract for JWT-claim-based visibility:

```typescript
access: {
  anyRole: ['support', 'super-admin'],
}
```

Use this when your plugin must only appear for a custom role that is outside the core `requiredRole` union (`user`, `admin`, `super-admin`).

Rules:

- `access.anyRole` is evaluated against the authenticated user's JWT `user_roles` claim
- when the user lacks those roles, the plugin's routes, navbar entry, sidebar items, and executable hooks are not registered into the active app surface
- keep route-level `requiredRole` for normal core-role gating; use `access.anyRole` for plugin-specific roles such as `support`

### Hook metadata vs. executable hooks

There are two separate concerns:

- `plugin.json` contains **descriptive metadata** (`hook_metadata`, `api_metadata`, `capabilities`) used for runtime discovery and admin inspection.
- `src/index.tsx` may export **executable build-time hook handlers** through the optional `hooks` field on `PluginDefinition`.

Use both when possible: the manifest tells operators and tooling what your plugin contributes, and the entrypoint provides the actual build-time handlers.

---

## 4. Frontend Entrypoint (src/index.tsx)

The entrypoint file must export a `PluginDefinition` object as its **default export**. This is the contract between the plugin and the CMS.

```typescript
// src/plugins/my-plugin/src/index.tsx
import type { PluginDefinition } from '@/types/plugin';
import { LayoutDashboard } from 'lucide-react';
import Dashboard from './pages/Dashboard';

const plugin: PluginDefinition = {
  // Must match plugin.json "id"
  id: 'my-plugin',
  // Must match plugin.json "name"
  name: 'My Plugin',
  // Must match plugin.json "version"
  version: '1.0.0',

  routes: [
    {
      path: '/plugins/my-plugin/dashboard',
      component: Dashboard,
      requiredRole: 'admin',  // 'super-admin' | 'admin' | 'user' | undefined
    },
  ],

  sidebarItems: [
    {
      key: 'my-plugin-dashboard',
      path: '/plugins/my-plugin/dashboard',
      label: 'My Plugin',
      icon: LayoutDashboard,
      group: 'admin',         // 'main' | 'admin'
      requiredRole: 'admin',
    },
  ],

  capabilities: [
    {
      key: 'my-plugin-dashboard',
      kind: 'interface',
      targets: ['/plugins/my-plugin/dashboard'],
      description: 'Adds a dedicated dashboard page for plugin users.',
    },
  ],
};

export default plugin;
```

> **Important**: All paths must be unique across all plugins. Always namespace your paths under `/plugins/{your-plugin-id}/`.

### Optional hook and discovery fields on `PluginDefinition`

The `PluginDefinition` contract now also supports these additive fields:

```typescript
interface PluginDefinition {
  id: string;
  name: string;
  version: string;
  routes: PluginRoute[];
  sidebarItems: PluginSidebarItem[];
  access?: {
    anyRole?: string[];
  };
  hooks?: PluginHookContribution[];
  apiMetadata?: PluginApiMetadata;
  capabilities?: PluginCapabilityDescriptor[];
}
```

- `hooks` registers executable build-time handlers into the centralized hooks registry
- `apiMetadata` mirrors your API surface for discovery consumers
- `capabilities` summarizes what the plugin adds at a high level

Example executable hook contribution:

```typescript
hooks: [
  {
    key: 'my-plugin-forms-observer',
    target: 'forms.beforeCreate',
    scope: 'service',
    kind: 'observer',
    order: 100,
    description: 'Records form-create attempts.',
    handler: async (context) => {
      console.log('Observed form create', context);
      return context;
    },
  },
]
```

### Core hook targets available today

The following UI hook targets are currently supported for default landing page integration:

1. `settings.defaultLanding.options`
2. `settings.defaultLanding.resolve`

Contracts:

```typescript
type DefaultLandingOptionsHookContext = {
  options: Array<{
    value: string;
    label: { en: string; de: string };
  }>;
  userRoles: string[];
};

type DefaultLandingResolveHookContext = {
  storedView: string;
  resolvedView: string;
  fallbackView: string;
  availableValues: string[];
  userRoles: string[];
};
```

Usage guidance:

- `settings.defaultLanding.options` should append or adjust selectable landing destinations shown in `/settings`
- `settings.defaultLanding.resolve` should normalize or override the final landing destination used by the root route after login
- hook handlers should return the full updated context object
- only rely on values present in `availableValues` when resolving a final landing route

> **Important:** the registry exists centrally, but core hook targets are still being adopted incrementally. Only use targets that the CMS explicitly documents as supported.

#### Isibot flow node-type catalog

Target: `isibot.flow.types` (scope: `api`).

Allows plugins to contribute node-type descriptors to the PluraDash Isibot
Flow Builder (see `specs/isibot-flows.md`). The core exposes an
abstract descriptor shape; the concrete node-type union (e.g. gather /
record / dial / hangup) is owned by the contributing plugin.

Contract:

```typescript
interface IsibotFlowTypesHookContext {
  descriptors: IsibotFlowTypeDescriptor[];
}

interface IsibotFlowTypeDescriptor {
  type: string;             // unique stable id, e.g. "pluradash.isibot.gather"
  label: string;            // German UI label
  iconName: string;         // Lucide icon name (resolved by the UI)
  color: string;            // badge color (CSS hex)
  description: string;
  defaultFields: Record<string, unknown>;
  schemaSummary: Array<{
    name: string;
    kind: 'string' | 'number' | 'boolean' | 'enum' | 'string-map' | 'string-list' | 'phone' | 'url';
    required?: boolean;
  }>;
}
```

The hook is consumed in two places:

- **API** — `getIsibotFlowTypeDescriptors()` (in `api/lib/isibotFlowTypes.ts`)
  walks `getRegisteredApiPluginHooks()` filtered by target and returns
  the aggregated array.
- **React** — `loadIsibotFlowTypeDescriptors(userRoles)` (in
  `src/services/isibotFlowTypes.ts`) returns the same array on the
  front-end.

Usage guidance:

- Each descriptor represents a single node type. To add a new type to
  the builder, append a descriptor to the returned `descriptors` array
  from your hook handler.
- The full Zod schema for the node (with type-specific fields) lives in
  the plugin and is consumed by the plugin's API + UI directly. The
  core only knows about the abstract descriptor.
- Use a namespaced `type` id (`<plugin-id>.isibot.<type>`) to avoid
  collisions across plugins.

Example handler:

```typescript
{
  key: 'pluradash-isibot-flow-types',
  target: 'isibot.flow.types',
  scope: 'api',
  kind: 'transform',
  order: 100,
  handler: async (context) => {
    const typed = context as IsibotFlowTypesHookContext;
    const existing = new Set(typed.descriptors.map((d) => d.type));
    const fresh = ISIBOT_FLOW_DESCRIPTORS.filter((d) => !existing.has(d.type));
    return { ...typed, descriptors: [...typed.descriptors, ...fresh] };
  },
}
```

---

## 5. Adding Pages and Routes

Declare routes in the `routes` array of your `PluginDefinition`. Each route maps a URL path to a React component.

```typescript
interface PluginRoute {
  path: string;              // URL path, e.g. "/plugins/my-plugin/settings"
  component: ComponentType;  // React page component
  requiredRole?: 'super-admin' | 'admin' | 'user';  // omit for any authenticated user
}
```

**Route namespacing rules:**
- All plugin routes MUST start with `/plugins/{plugin-id}/`
- This prevents conflicts with CMS-native routes

**Role gating:**
- `undefined` — any authenticated user can access
- `'user'` — any authenticated user
- `'admin'` — requires admin or super-admin role
- `'super-admin'` — requires SUPERADMIN role only

**Public routes (no auth gate):**

Plugins may also contribute routes that are reachable by **anonymous visitors** — for
example an invitation acceptance page. Declare them in the optional `publicRoutes`
array of the `PluginDefinition`:

```typescript
const plugin: PluginDefinition = {
  // ...
  routes: [ /* authenticated routes */ ],
  publicRoutes: [
    {
      path: '/invitation/accept',
      component: AcceptInvitationPage,
    },
  ],
};
```

Core renders these in `App.tsx` outside the authenticated layout and without any
`ProtectedRoute` (see `getPluginPublicRoutes()` in `src/plugins/loader.ts`). The
component itself is responsible for handling the unauthenticated state. Use this
slot sparingly — every entry is publicly reachable, must not assume a logged-in
user, and must be namespaced to avoid collisions with core routes (the CMS owns
`/login`, `/s/*`, `/o/*`, `/forms/share/*`, `/objects/share/*`, `/oauth/*`).

**Example page component:**

```typescript
// src/plugins/my-plugin/src/pages/Dashboard.tsx
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { useAuth } from '@/contexts/AuthContext';

export default function Dashboard() {
  const { user } = useAuth();

  return (
    <div className="space-y-6 p-6">
      <h1 className="text-2xl font-bold">My Plugin Dashboard</h1>
      <Card>
        <CardHeader>
          <CardTitle>Welcome, {user?.email}</CardTitle>
        </CardHeader>
        <CardContent>
          <p>Plugin content goes here.</p>
        </CardContent>
      </Card>
    </div>
  );
}
```

---

## 6. Adding Sidebar Items

Declare sidebar items in the `sidebarItems` array. Each item adds an entry to the application sidebar.

```typescript
interface PluginSidebarItem {
  key: string;               // Unique key, e.g. "my-plugin-dashboard"
  path: string;              // URL this item navigates to (must match a route path)
  label: string;             // Display label (English)
  icon: LucideIcon;          // Lucide icon component
  group: 'main' | 'admin';  // Sidebar section
  requiredRole?: 'super-admin' | 'admin' | 'user';
}
```

**Group behaviour:**
- `'main'` — appears alongside Events, Calendar, List (visible to all authenticated users by default)
- `'admin'` — appears alongside Pages, Administration (only shown when `canAccessVerwaltung` is true, i.e. staff+)

**Icon usage:**
Import icons from `lucide-react`. All icons in the lucide-react package installed in the CMS are available.

```typescript
import { LayoutDashboard, Settings, Database } from 'lucide-react';
```

---

## 7. Adding API Routes

If your plugin needs server-side functionality, create a Hono route file.

### File location

```
my-plugin/api/index.ts
```

Declare this path in `plugin.json` as `"api_entrypoint": "api/index.ts"`.

### Route file structure

```typescript
// src/plugins/my-plugin/api/index.ts
import { Hono } from 'hono';
import { getSupabaseClient, type PluginEnv } from './lib/supabase'; // see §7 "Accessing Supabase"

const myPlugin = new Hono<{ Bindings: PluginEnv }>();

myPlugin.get('/', async (c) => {
  return c.json({ plugin: 'my-plugin', status: 'ok' });
});

myPlugin.get('/data', async (c) => {
  const token = c.req.header('Authorization')?.slice(7) ?? '';
  if (!token) return c.json({ error: 'Unauthorized' }, 401);
  const supabase = getSupabaseClient(c.env, token);
  const { data, error } = await supabase.schema('my_plugin').from('my_plugin_table').select('*');
  if (error) return c.json({ error: 'Failed to fetch data' }, 500);
  return c.json({ data });
});

export default myPlugin;
```

### Mounting API routes

Plugin API routes are **mounted automatically** by the install script. When installed, `api/plugin-routes.ts` is regenerated and `api/index.ts` calls `mountPluginRoutes(app)` which wires up all active plugin routes at startup. No manual edit to `api/index.ts` is required.

The mount path is always:

```
/api/plugin/{plugin-id}/...
```

> **Note the singular `/api/plugin/`**, not `/api/plugins/`. The plural path `/api/plugins` is reserved for the plugin registry listing endpoint. Your plugin's own `API_BASE` constant (in `src/lib/api.ts` or equivalent) must use `/api/plugin/{slug}` — using `/api/plugins/{slug}` will result in 404 for all API calls.

Generated mount code (for reference):

```typescript
// api/plugin-routes.ts — AUTO-GENERATED, do not edit
import myPlugin from '../src/plugins/my-plugin/api/index';

export function mountPluginRoutes(app: Hono<{ Bindings: Env }>): void {
  app.route('/api/plugin/my-plugin', myPlugin);
}
```

### Declaring API discovery metadata

If your plugin exposes API routes, also declare `api_metadata` in `plugin.json` so runtime tooling can discover the surface without reading your source tree.

```json
{
  "api_entrypoint": "api/index.ts",
  "api_metadata": {
    "routes": [
      { "method": "GET", "path": "/", "summary": "Health check" },
      { "method": "GET", "path": "/data", "summary": "List plugin data" }
    ]
  }
}
```

The CMS exposes this metadata in the plugin registry response at `/api/plugins`.

### Accessing Supabase from API routes

#### Recommended pattern — ship your own `api/lib/supabase.ts`

Create a `lib/supabase.ts` file inside your plugin's `api/` directory. This keeps the plugin self-contained and avoids fragile relative paths back into the CMS internals.

Copy this template verbatim (it is the same pattern used internally by plugins in this CMS):

```typescript
// src/plugins/my-plugin/api/lib/supabase.ts
import { createClient } from '@supabase/supabase-js';

interface SecretsStoreBinding { get(): Promise<string>; }

export interface PluginEnv {
  SUPABASE_URL: string;
  SUPABASE_PUBLISHABLE_KEY: string;
  SS_SUPABASE_SECRET_KEY: SecretsStoreBinding;
}

/** User-scoped client — respects RLS using the caller's JWT. Use for ALL user-facing handlers. */
export function getSupabaseClient(env: PluginEnv, token: string) {
  return createClient(env.SUPABASE_URL, env.SUPABASE_PUBLISHABLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
}

/** Service-role client — bypasses RLS entirely. Use ONLY for privileged bootstrap operations. */
export async function getSupabaseAdminClient(env: PluginEnv) {
  const key = await env.SS_SUPABASE_SECRET_KEY.get();
  return createClient(env.SUPABASE_URL, key, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

/** Extract user ID from JWT payload without a network call. */
export function getUserIdFromToken(token: string): string {
  try {
    const payload = JSON.parse(atob(token.split('.')[1]));
    return payload.sub as string;
  } catch {
    return '';
  }
}
```

Import it in your route file:

```typescript
import { getSupabaseClient, type PluginEnv } from './lib/supabase';
// or from a subdirectory:
import { getSupabaseClient, type PluginEnv } from '../lib/supabase';
```

#### Alternative — import directly from the CMS lib

If you prefer not to ship your own lib, import from the CMS's `api/lib/supabase.ts`. The correct relative path from `src/plugins/my-plugin/api/index.ts` (four levels up to the workspace root, then into `api/`) is:

```typescript
import { createSupabaseClient, createSupabaseAdminClient, type Env } from '../../../../api/lib/supabase';
```

> **Warning:** `../../api/lib/supabase` is a common mistake — that path resolves to the non-existent `src/plugins/api/lib/supabase`. Always count four `../` levels from any file inside `src/plugins/{slug}/api/`.

#### Authentication in route handlers

The CMS API has **no authentication middleware**. There is no JWT verification in the Hono layer — all access control is enforced by Supabase RLS at the database level. Your route handlers **must** pass the user's JWT to the Supabase client so that `auth.uid()` and `request.jwt.claims` are set in PostgreSQL:

```typescript
// ✓ Correct — user context flows through to Supabase RLS
myPlugin.get('/data', async (c) => {
  const token = c.req.header('Authorization')?.slice(7) ?? '';
  if (!token) return c.json({ error: 'Unauthorized' }, 401);
  const supabase = getSupabaseClient(c.env, token); // token sets Authorization header
  const { data, error } = await supabase.schema('my_plugin').from('my_plugin_table').select('*');
  // RLS ensures this user can only see their own rows
  if (error) return c.json({ error: error.message }, 500);
  return c.json({ data });
});

// ✗ Wrong — no user context; RLS blocks authenticated-only rows
myPlugin.get('/data', async (c) => {
  const supabase = getSupabaseClient(c.env, ''); // empty token → anon user
  ...
});
```

The admin client (`getSupabaseAdminClient` / `createSupabaseAdminClient`) bypasses RLS entirely and must only be used for **privileged bootstrap operations** that cannot run as a regular user — for example, provisioning an initial user profile on first visit. Use it sparingly.

#### Roles and authorization

Do **not** implement role checks in your API route handlers. The CMS uses a JWT claims injection hook (`custom_access_token_hook` in `migrations/Auth/Access_hook.sql`) that injects a `user_roles` array into every Supabase JWT at sign-in. Authorization belongs in RLS policies:

```sql
-- Check roles in an RLS policy
CREATE POLICY "admins_can_delete"
  ON my_plugin.my_plugin_data
  FOR DELETE TO authenticated
  USING (
    (current_setting('request.jwt.claims', true))::jsonb -> 'user_roles' ?| array['admin', 'super-admin']
  );
```

---

## 8. Adding Database Migrations

If your plugin requires new database tables or schema changes:

1. Create a SQL file in `my-plugin/migrations/`, e.g. `001_create_my_table.sql`
2. Create the matching downmigration file in `my-plugin/migrations/down/001_create_my_table.sql`
3. Declare only the forward migration in `plugin.json` under `"migrations"`
4. When the install script runs, it detects and **prints** the forward migration files — you must apply them manually

### Downmigration requirement

**Downmigrations are mandatory for every plugin-managed schema change.** If your plugin adds or changes any database object, you must provide a matching rollback file under `migrations/down/` so uninstall and rollback can be completed safely.

Required rules:

- Every forward migration `NNN_description.sql` must have a paired `migrations/down/NNN_description.sql`
- Downmigrations must be runnable in reverse order during uninstall or rollback
- Downmigrations must drop dependent policies, triggers, views, and functions before the objects they depend on
- Plugin removal is not considered complete until the matching downmigrations have either been applied or the operator has explicitly decided to retain the schema and data

### Schema ownership requirement

**Plugin migrations must create and modify objects only inside a dedicated plugin schema.** The `public` schema is reserved for the CMS core.

Required rules:

- Create your plugin schema explicitly with `CREATE SCHEMA IF NOT EXISTS your_plugin_schema`
- Store plugin-owned tables, views, functions, types, triggers, sequences, and policies in that plugin schema, not `public`
- If your plugin id contains `-`, use a Postgres-safe schema name derived from it, typically with underscores instead of dashes, e.g. `my-plugin` → `my_plugin`
- Cross-schema references to core objects may exist where necessary, but the plugin must not create or mutate core-owned objects in `public`

### API exposure requirement

**If plugin code accesses a dedicated schema through Supabase's REST API or `supabase-js` with `.schema('your_plugin_schema')`, that schema must also be exposed in the Supabase API settings.** Creating the schema in Postgres is not sufficient on its own.

Required rules:

- Add the plugin schema to Supabase `API > Exposed schemas` in every environment that will use the plugin — **automated**: `scripts/install-plugins.mjs` adds it to the in-DB PostgREST config (`pgrst.db_schemas`) via the Management API and reloads PostgREST config when a PAT is available; the manual dashboard step is only the fallback when no PAT is available or the update fails
- Do this before testing any route that calls `.schema('your_plugin_schema')`, otherwise PostgREST returns errors such as `Invalid schema: your_plugin_schema`
- Service-role clients do not bypass the exposed-schema requirement for PostgREST-backed queries
- Symmetrically, `scripts/uninstall-plugin.mjs` **removes** the schema from the exposed list (an exposed schema whose objects were dropped/revoked wedges PostgREST's schema cache — `PGRST002`, all REST queries 503)
- If the schema cannot be exposed, plugin routes must use an alternative access path, such as `public` RPC functions or core-owned tables, instead of direct `.schema(...)` queries

### Migration file conventions

Follow the same patterns used in the CMS's own migrations:
- Create and use your plugin schema, e.g. `yatda.` or `my_plugin.`; do not create plugin-owned objects in `public.`
- Enable RLS and add appropriate policies
- Reference the `set_current_timestamp_updated_at()` trigger for `updated_at` columns
- Prefix object names with your plugin slug where it improves readability, even inside the plugin schema
- Keep forward and down migrations in sync whenever later changes add policies, triggers, helper functions, or other dependencies

### Idempotency requirement

**All migration files must be safe to run more than once.** The install script may apply a migration, fail partway through, and then be run again on a reinstall. Non-idempotent migrations cascade-fail: if migration 003 fails because a trigger already exists, migrations 004–015 will all fail because the table created in 003 doesn't exist.

Key patterns:

```sql
-- Trigger functions: always use CREATE OR REPLACE
CREATE OR REPLACE FUNCTION my_plugin.my_plugin_on_insert() ...

-- Triggers: drop before creating (works on Postgres 14+)
DROP TRIGGER IF EXISTS trg_my_plugin_insert ON my_plugin.my_plugin_data;
CREATE TRIGGER trg_my_plugin_insert
  AFTER INSERT ON my_plugin.my_plugin_data
  FOR EACH ROW EXECUTE FUNCTION my_plugin.my_plugin_on_insert();

-- Create the plugin schema first
CREATE SCHEMA IF NOT EXISTS my_plugin;

-- Tables: use IF NOT EXISTS inside the plugin schema
CREATE TABLE IF NOT EXISTS my_plugin.my_plugin_data ( ... );

-- ENUM types: guard with a DO block
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'my_status_enum') THEN
    CREATE TYPE my_plugin.my_status_enum AS ENUM ('open', 'closed');
  END IF;
END $$;

-- Indexes: use IF NOT EXISTS
CREATE INDEX IF NOT EXISTS idx_my_plugin_data_user_id ON my_plugin.my_plugin_data(user_id);

-- Policies: drop before recreating
DROP POLICY IF EXISTS "my_policy" ON my_plugin.my_plugin_data;
CREATE POLICY "my_policy" ON my_plugin.my_plugin_data ...
```

> **Why this matters**: Postgres does not support `CREATE TRIGGER IF NOT EXISTS` (before Postgres 17) or `CREATE TYPE IF NOT EXISTS`. Always use the patterns above — bare `CREATE TRIGGER` and `CREATE TYPE` will error on second run.

```sql
-- migrations/001_create_my_table.sql
CREATE SCHEMA IF NOT EXISTS my_plugin;

CREATE TABLE my_plugin.my_plugin_data (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    UUID REFERENCES auth.users(id) ON DELETE CASCADE,
  content    TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TRIGGER trg_my_plugin_data_updated_at
  BEFORE UPDATE ON my_plugin.my_plugin_data
  FOR EACH ROW EXECUTE FUNCTION public.set_current_timestamp_updated_at();

ALTER TABLE my_plugin.my_plugin_data ENABLE ROW LEVEL SECURITY;

CREATE POLICY "users_select_own_my_plugin_data"
  ON my_plugin.my_plugin_data
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

CREATE POLICY "users_insert_my_plugin_data"
  ON my_plugin.my_plugin_data
  FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id);
```

---

## 9. Reading Plugin Configuration

Admins can set key-value configuration pairs via the Plugins admin page (`/plugins`). These are stored as JSONB in the `plugins` database table.

To read config from your plugin, query the `plugins` table:

```typescript
import { supabase } from '@/lib/supabase';

async function getPluginConfig(pluginSlug: string): Promise<Record<string, string>> {
  const { data } = await supabase
    .from('plugins')
    .select('config')
    .eq('slug', pluginSlug)
    .single();
  return (data?.config as Record<string, string>) ?? {};
}

// Usage
const config = await getPluginConfig('my-plugin');
const apiKey = config['api_key'] ?? '';
```

> **Security**: Never store secrets (API keys, passwords) as plain config values. Use Supabase Secrets or the CMS's built-in secrets management (`/verwaltung/connections`) for sensitive credentials.

---

## 9.1 Runtime Registry Discovery

The CMS exposes a central plugin registry at `/api/plugins`.

That response now contains two layers:

- `plugins[]` — installed/registered plugin records from the database
- `registry[]` — generated discovery metadata for each installed plugin's hooks, APIs, and capabilities

Typical use cases:

- admin tooling that wants to inspect what a plugin contributes
- debugging API mount paths and declared hook targets
- external tooling that needs descriptive metadata without loading plugin source code

Example shape:

```json
{
  "plugins": [
    {
      "slug": "my-plugin",
      "name": "My Plugin"
    }
  ],
  "registry": [
    {
      "pluginId": "my-plugin",
      "hook_metadata": [
        {
          "key": "forms-audit-observer",
          "target": "forms.beforeCreate",
          "scope": "service",
          "kind": "observer"
        }
      ],
      "api_metadata": {
        "basePath": "/api/plugin/my-plugin",
        "routes": [
          { "method": "GET", "path": "/data" }
        ]
      },
      "capabilities": [
        {
          "key": "my-plugin-dashboard",
          "kind": "interface"
        }
      ]
    }
  ]
}
```

This is discovery metadata only. It does **not** imply runtime plugin loading.

---

## 10. Available Imports and Shared Infrastructure

Plugins can import from the CMS's shared code using the `@/` path alias, which resolves to `src/`.

### Always available

```typescript
// Authentication + user state
import { useAuth } from '@/contexts/AuthContext';
import { usePermissions } from '@/hooks/usePermissions';

// Theme + language
import { useTheme } from '@/contexts/ThemeContext';

// Data context
import { useData } from '@/contexts/DataContext';

// Supabase client (authenticated, respects RLS)
import { supabase } from '@/lib/supabase';

// File upload client (for Supabase Storage)
import { fileUploadClient } from '@/lib/fileUploadClient';

// shadcn/ui components (the full library is available)
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { toast } from 'sonner';

// Type definitions
import type { User, UserRole } from '@/types/auth';
import type { PluginDefinition, PluginManifest } from '@/types/plugin';

// Icons
import { SomeIcon } from 'lucide-react';
```

### Do not import

- Do **not** re-initialise the Supabase client. Always import the existing `supabase` from `@/lib/supabase`.
- Do **not** import the file upload client for non-storage operations.
- Do **not** import internal implementation details from other pages (treat them as private).

---

## 11. Installation Workflow

The full installation workflow — including registering via the UI, running the install script, applying migrations, mounting API routes, configuring secrets, building, deploying, updating, and removing — is documented in **[Plugin_Installation.md](installation.md)**.

Quick reference:

```bash
# Install a plugin from GitHub
node scripts/install-plugins.mjs --add https://github.com/owner/my-plugin

# Then build and deploy
npm run build
npx wrangler deploy
```

---

## 12. Security Requirements

All plugins must comply with these rules:

### Code safety
- **No `eval()`** or `new Function()` with dynamic strings
- **No dynamic script loading** (`document.createElement('script')`, `import()` with user-supplied paths)
- **No `dangerouslySetInnerHTML`** unless content is sanitised (use DOMPurify)
- **No XSS vectors** — always escape user input in rendered output

### Data access
- **Respect RLS** — use the authenticated Supabase client (`@/lib/supabase`), not a raw service key
- **Admin client** (`createSupabaseAdminClient` in API routes) should only be used for operations that legitimately bypass RLS
- **No SSRF** — do not make server-side HTTP requests to user-supplied URLs without validation
- **Input validation** — validate all user input at the API boundary using Zod or equivalent

### Secrets
- **Never hardcode secrets** in plugin source code
- **Never commit `.env` files** or API keys to the plugin repository
- Use plugin config (§9) for non-sensitive settings
- Use the CMS secrets management for sensitive credentials

### Tenancy and entitlement safety
- Do not treat plugin package presence as a sufficient authorization check
- Plan for plugin-specific role or entitlement checks once addon access is enforced through the auth hook
- If the plugin stores tenant-owned data, model it explicitly with `tenant_id` and tenant-aware RLS

### Dependencies
- Keep npm dependencies minimal and well-maintained
- Avoid packages with known CVEs
- Do not add `devDependencies` that are not already in the CMS's `package.json` as production dependencies

---

## 13. Licensing and EUPL Compliance

The CMS core is licensed under the **European Union Public Licence (EUPL) v1.2**. This license includes a "copyleft" clause, but the plugin system is architected to ensure that your plugin code remains a **Separate Work**.

To maintain compliance and avoid the copyleft clause:
- **Always use the plugin registry** for integration.
- **Do not modify the CMS core** (anything outside of `src/plugins/{slug}/`) for your plugin's logic.
- **Use the provided interfaces** (`PluginDefinition`, `PluginRoute`) for all interaction points.

For more detailed information, see the [EUPL Compliance Guide](eupl-compliance.md).

---

## 14. Versioning and Compatibility

### Plugin versioning
- Use [Semantic Versioning](https://semver.org/): `MAJOR.MINOR.PATCH`
  - `PATCH` — bug fixes, no API or schema changes
  - `MINOR` — new features, backward compatible
  - `MAJOR` — breaking changes (route paths changed, table columns removed, etc.)

### CMS compatibility
- Declare `min_cms_version` in `plugin.json` using semver range syntax
- Breaking CMS updates that affect the plugin API will be documented in this repo's changelog

### Database migration versioning
- Prefix migration files with a zero-padded sequence: `001_`, `002_`, etc.
- Never modify an already-applied migration — create a new one instead
- For every `NNN_name.sql`, include `migrations/down/NNN_name.sql` that reverses it

---

## 14. Complete Minimal Example

This is a fully functional plugin that adds a simple admin page.

### plugin.json
```json
{
  "id": "hello-plugin",
  "name": "Hello Plugin",
  "version": "1.0.0",
  "description": "A minimal example plugin.",
  "author": "Your Name",
  "license": "MIT",
  "repository": "https://github.com/yourname/hello-plugin",
  "entrypoint": "src/index.tsx"
}
```

### src/index.tsx
```typescript
import type { PluginDefinition } from '@/types/plugin';
import { Smile } from 'lucide-react';
import HelloPage from './pages/HelloPage';

const plugin: PluginDefinition = {
  id: 'hello-plugin',
  name: 'Hello Plugin',
  version: '1.0.0',
  routes: [
    {
      path: '/plugins/hello-plugin',
      component: HelloPage,
      requiredRole: 'admin',
    },
  ],
  sidebarItems: [
    {
      key: 'hello-plugin-main',
      path: '/plugins/hello-plugin',
      label: 'Hello Plugin',
      icon: Smile,
      group: 'admin',
      requiredRole: 'admin',
    },
  ],
  capabilities: [
    {
      key: 'hello-plugin-interface',
      kind: 'interface',
      targets: ['/plugins/hello-plugin'],
      description: 'Adds a minimal admin-facing plugin page.',
    },
  ],
};

export default plugin;
```

### src/pages/HelloPage.tsx
```typescript
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { useAuth } from '@/contexts/AuthContext';

export default function HelloPage() {
  const { user } = useAuth();

  return (
    <div className="space-y-6 p-6">
      <h1 className="text-2xl font-bold">Hello Plugin</h1>
      <Card>
        <CardHeader>
          <CardTitle>Hello, {user?.email}!</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-muted-foreground">
            This is a minimal plugin page. Extend it to build your feature.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
```

### Installation

```bash
node scripts/install-plugins.mjs --add https://github.com/yourname/hello-plugin
npm run build
npx wrangler deploy
```

After deployment, navigate to `/plugins/hello-plugin` as a staff user to see the page. The sidebar item "Hello Plugin" will appear under the Administration section.
