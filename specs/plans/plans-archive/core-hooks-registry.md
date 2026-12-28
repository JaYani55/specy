# Plan: Core Hooks Registry (code-annotated, database-backed)

**Status:** planned → implemented (dev) 2026-12-20
**Related:** [`../agents/plugin-hooks.md`](../agents/plugin-hooks.md) (documentation contract registry),
[`../plugins/eupl-compliance.md`](../plugins/eupl-compliance.md) (provider/implementer model),
[`binding-management.md`](../platform/binding-management.md) (pattern precedent: intent validation at build time)

---

## 1. Problem

Core hook targets (the "empty slots" the core provides for plugins, per the EUPL
provider/implementer model) exist only as **string literals scattered across
dispatch call sites** (`getPluginHooks('…')` in `src/`,
`getRegisteredApiPluginHooks()` filters in `api/`) and as a hand-maintained
Markdown table in [`../agents/plugin-hooks.md`](../agents/plugin-hooks.md).

Consequences:

- No machine-readable list of targets — tooling, agents and plugin authors
  cannot programmatically discover valid targets.
- A typo'd target string compiles fine and the handler is **silently inert**.
- The Markdown dispatch table can (and did, see audit §3 in plugin-hooks.md)
  drift from the code.
- Nothing verifies that a target marked "wired" actually has a dispatch point.

## 2. Goal

A **central, dynamically updated registry of all core hook targets**:

1. **Source of truth in code** — every target is declared in a dedicated
   definition file, annotated with a structured comment that denotes what the
   hook does. Dispatch sites reference the exported constant, never a raw
   literal.
2. **Database projection** — the targets are backfilled into a
   `public.core_hooks` table so runtime surfaces (dashboard, API, future
   agents) can consume the registry without rebuilding anything.
3. **Consistency enforcement** — a script backfills and checks (code ↔ DB ↔
   dispatch sites); drift aborts, following the binding-intent precedent.
4. **Admin surface** — a `/admin/ui-hooks` documentation page styled like the
   existing `/admin/api` page.

## 3. Design

### 3.1 Code definitions with comments (source of truth)

**As-built refinement:** every target is annotated **colocated with its
dispatch module** — the existing `*_HOOK` constants keep their homes
(`defaultLandingService.ts`, `api/lib/mcpHooks.ts`, …) and receive the
structured comment block; only targets dispatched from several unrelated
modules get a shared file, `src/lib/coreHookTargets.ts`. (The frontend and
API are separate *entry builds*; value imports api/→src/lib are nonetheless
possible for pure, dependency-free modules — since 2026-12-20 the shared
JSON-Schema validator `src/lib/jsonSchemaValidate.ts` is imported by
`api/lib/runtimeActionGuards.ts`. What remains infeasible is importing
React/DOM-coupled or `@/`-aliased modules from `api/`.)

Each target is a plain exported string constant preceded by a structured
JSDoc comment block:

```ts
/**
 * Core hook target: `settings.defaultLanding.options`
 * Scope: ui · Kind: transform · Status: wired
 * Dispatch: src/services/defaultLandingService.ts → getLandingOptionHooks()
 * Context: DefaultLandingOptionsHookContext — { options: Array<{ value, label }> }
 *
 * Enriches the default-landing selector with plugin-provided view options.
 */
export const SETTINGS_DEFAULT_LANDING_OPTIONS = 'settings.defaultLanding.options';
```

Comment protocol (parsed by the sync script, lines in fixed order after the
`Core hook target:` header):

| Line | Meaning |
|---|---|
| `Core hook target: \`<target>\`` | unique target identifier |
| `Scope: ui\|api · Kind: transform\|observer · Status: wired\|unwired\|declared` | classification |
| `Dispatch: <file(s) / collector>` | where the core invokes the hook |
| `Context: <Type> — <shape summary>` | context type handed to handlers |
| free text | human description (rendered in the admin page) |

`Status` mirrors the ✅/❌/⚠️ legend of plugin-hooks.md §2: `wired` (dispatched),
`unwired` (collector exists, no call site), `declared` (no core definition yet).

### 3.2 Database registry

Migration `202612200001_core_hooks.sql` (idempotent):

```sql
CREATE TABLE IF NOT EXISTS public.core_hooks (
  target         VARCHAR(150) PRIMARY KEY,
  scope          VARCHAR(10) NOT NULL CHECK (scope IN ('ui','api')),
  kind           VARCHAR(20) NOT NULL CHECK (kind IN ('transform','observer')),
  status         VARCHAR(20) NOT NULL DEFAULT 'wired'
                   CHECK (status IN ('wired','unwired','declared')),
  description    TEXT NOT NULL,
  dispatch_point TEXT NOT NULL,
  context_type   TEXT,
  source_file    TEXT NOT NULL,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

- RLS **enabled, no policies** — only the service role / PAT SQL channel reads
  or writes; consumption happens through the Worker API (admin client).
- `set_current_timestamp_updated_at()` trigger for `updated_at`.
- Registered in `scripts/lib/migration-order.mjs` → `MIGRATION_ORDER_CORE`.

### 3.3 Sync / consistency script

`scripts/sync-core-hooks.mjs` (+ parser in `scripts/lib/core-hooks.mjs`),
exposed as `npm run hooks:sync`:

- **Default (backfill):** parse **all** annotated hook constants across the
  whole `src/` + `api/` trees (`collectCoreHookSourceFiles()` walks both
  recursively — colocated annotations in any dispatch module are picked up,
  not just central definition files) → sync every target into
  `public.core_hooks` **in one transaction**: idempotent upsert
  (`ON CONFLICT (target) DO UPDATE`) plus deletion of stale rows whose target
  is no longer defined in code (renamed/retired hooks) — write-after-parse,
  no secrets, state only reflects code, and `--check` stays green across
  renames.
- **`--check`:** connect to Supabase, compare parsed code targets against the
  table; exit 1 on (a) missing rows, (b) stale rows not in code, (c) field
  drift. Non-destructive.
- **`--lint` (no DB):** scan `src/` + `api/` dispatch call sites
  (`getPluginHooks('…'`, `hook.target === '…'`) — every dispatched literal must
  be a declared target, and every `wired` target must appear at ≥ 1 dispatch
  site (as literal or via its exported constant). Exit 1 on violation.

Wiring:

- `ensure-registry.mjs` (predev/prebuild) runs the **lint** step — no DB
  dependency, aborts on drift, same philosophy as binding-intent validation.
- `scripts/setup.mjs` runs the **backfill** after the migration step.
- New tests in `tests/coreHooksRegistry.test.mjs`: parser behavior on the real
  definition files, dispatch-lint rules, and drift classification.

### 3.4 API surface

`api/routes/coreHooks.ts`, mounted at `GET /api/core-hooks`:

- `requireAnyJwtRole(c, ['super-admin'])` (read-only registry metadata,
  super-admin only — matches the plugin-visibility route's authority model).
- Reads via `createSupabaseAdminClient` (RLS: no policies → service role only).

### 3.5 Admin page `/admin/ui-hooks`

`src/pages/VerwaltungUiHooks.tsx`, designed like `src/pages/VerwaltungApi.tsx`:

- Header with back navigation to `/admin`, Card-based layout, search input,
  scope tabs (Alle / UI / API), Accordion of targets.
- Per target: mono target name, badges for scope/kind/status, description,
  dispatch point, context type, source file.
- Data via `src/services/coreHooksService.ts` → `GET /api/core-hooks`.
- Route registered lazy in `src/App.tsx` (no static page import — bundle-budget
  contract), tile in `src/pages/Verwaltung.tsx` with `isSuperAdmin` gating.

### 3.6 Governance rule (AGENTS.md)

New subsection in §3: every core hook target **must** be declared in the
definition files with its comment block **before** it is dispatched; dispatch
sites use the constant; `hooks:sync --check` must be green; the Markdown
contract registry in `specs/agents/plugin-hooks.md` stays in sync.

## 4. Deliverables

| # | Deliverable | File |
|---|---|---|
| 1 | This plan | `specs/plans/core-hooks-registry.md` |
| 2 | Annotated hook constants (all current targets) | colocated in the dispatch modules of `src/` + `api/`, plus `src/lib/coreHookTargets.ts` for multi-dispatch UI targets |
| 3 | Dispatch sites use constants | touched call-site files (see §5) |
| 4 | Migration + order registration | `migrations/202612200001_core_hooks.sql`, `scripts/lib/migration-order.mjs` |
| 5 | Parser lib + sync/check/lint script | `scripts/lib/core-hooks.mjs`, `scripts/sync-core-hooks.mjs` |
| 6 | Wiring: predev/prebuild lint, setup backfill, npm scripts | `scripts/ensure-registry.mjs`, `scripts/setup.mjs`, `package.json` |
| 7 | API route | `api/routes/coreHooks.ts`, `api/index.ts` |
| 8 | Admin page + service + route + tile | `src/pages/VerwaltungUiHooks.tsx`, `src/services/coreHooksService.ts`, `src/App.tsx`, `src/pages/Verwaltung.tsx` |
| 9 | AGENTS.md rule | `AGENTS.md` |
| 10 | Contract doc + README registration | `specs/platform/core-hooks-registry.md`, `specs/platform/README.md` |
| 11 | Change record | `specs/changes/2026-12-20-core-hooks-registry.md` |
| 12 | Tests | `tests/coreHooksRegistry.test.mjs` |

## 5. Affected dispatch sites (constant replacement)

UI: `src/services/defaultLandingService.ts`, `src/utils/mediaUrl.ts`,
`src/services/formFileUploadHooks.ts`, `src/services/isibotFlowTypes.ts`,
`src/components/entity-actions/EntityActionsRow.tsx`,
`src/features/page-builder/SchemaContentEditor.tsx`, `src/pages/CreateEvent.tsx`,
`src/pages/FormEditor.tsx`, `src/pages/ObjectEditor.tsx`.

API: annotations on the existing constants in `api/lib/mcpHooks.ts`,
`api/lib/authzHooks.ts`, `api/lib/tenantStorageHooks.ts`,
`api/lib/formFileUploadHooks.ts`, `api/lib/knowledgeBaseHooks.ts`,
`api/lib/adminConnectionHooks.ts`, `api/lib/queueHooks.ts` (+ new declared
`SYSTEM_SCHEDULED_HOOK`); `api/routes/knowledgeBase.ts` literal → constant.

## 6. Explicitly out of scope

- Wiring the unwired targets (`knowledgeBase.sync.sources`, `system.scheduled`,
  …) — they are **registered with `unwired`/`declared` status**, not activated.
- Runtime plugin-loading or dynamic dispatch changes — the build-time registries
  (`hooks-registry.ts`, `api/plugin-hooks.ts`) stay as they are.
- Plugin-side hook handler changes (plugins are separate repositories).
