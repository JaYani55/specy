# 2026-12-20 — Core Hooks Registry

Plan: [`specs/plans/core-hooks-registry.md`](../plans/core-hooks-registry.md) ·
Contract: [`specs/platform/core-hooks-registry.md`](../platform/core-hooks-registry.md)

## Summary

Every core hook target (the "empty slots" plugins fill under the EUPL
provider/implementer model) is now registered centrally, threefold:

1. **Code (source of truth):** each target is an exported `*_HOOK` constant
   preceded by a structured `Core hook target:` comment block (scope, kind,
   status, dispatch point, context type + description). Dispatch call sites
   reference the constant; the previously raw string literals at the
   `knowledgeBase.entity.actions` / `knowledgeBase.entity.afterCreate` /
   `knowledgeBase.sync.invoke` call sites were replaced by constants.
2. **Database:** new `public.core_hooks` table, backfilled by
   `npm run hooks:sync` (idempotent upsert), RLS enabled without policies
   (service-role only). 24 targets registered: 17 wired, 5 unwired
   (collectors without call sites), 2 declared (no core dispatch yet).
3. **Consistency gates:** `--check` (code ↔ DB drift), `--lint` (dispatch
   rules) — the lint runs on every `predev`/`prebuild` via
   `ensure-registry.mjs` and aborts on violations; the backfill runs in
   `scripts/setup.mjs` after core migrations. The backfill syncs in **one
   transaction** (upsert + `DELETE` of stale rows whose target no longer
   exists in code), so hook renames/retirements don't leave dead registry
   rows that would fail `--check` forever.

Plus the admin surface: `GET /api/core-hooks` (super-admin, read-only) and the
`/admin/ui-hooks` dashboard page styled like `/admin/api` (search, scope tabs,
accordion with dispatch point / context / status details).

AGENTS.md gained a "Core Hooks Registry" subsection in §3 making the
define-before-dispatch + backfill + docs-sync flow mandatory.

## Files Added

| File | Purpose |
|---|---|
| `migrations/202612200001_core_hooks.sql` | `public.core_hooks` registry table (idempotent, RLS, updated_at trigger) |
| `scripts/lib/core-hooks.mjs` | annotation parser, dispatch lint rules, upsert SQL builder, code ↔ DB diff |
| `scripts/sync-core-hooks.mjs` | `npm run hooks:sync` — backfill / `--check` / `--lint` |
| `src/lib/coreHookTargets.ts` | annotated constants for multi-dispatch UI targets (`knowledgeBase.entity.actions`, `knowledgeBase.entity.afterCreate`) + declared `workspace.organization` |
| `api/routes/coreHooks.ts` | `GET /api/core-hooks` (super-admin, admin-client read) |
| `src/services/coreHooksService.ts` | frontend service for the registry endpoint |
| `src/pages/VerwaltungUiHooks.tsx` | `/admin/ui-hooks` admin page |
| `tests/coreHooksRegistry.test.mjs` | parser + lint + diff behavior contracts |
| `specs/plans/core-hooks-registry.md`, `specs/platform/core-hooks-registry.md`, `specs/changes/2026-12-20-core-hooks-registry.md` | plan, contract, change record |

## Files Changed

| File | Change |
|---|---|
| `AGENTS.md` | §3 new "Core Hooks Registry" rule block |
| `scripts/lib/migration-order.mjs` | `202612200001_core_hooks.sql` registered (before the repair-RPC tail entry) |
| `scripts/ensure-registry.mjs` | predev/prebuild dispatch lint step (aborts on violations) |
| `scripts/setup.mjs` | backfill step after core migrations |
| `package.json` | `hooks:sync` script |
| `api/index.ts` | mount `app.route('/api/core-hooks', coreHooksRoute)` |
| `api/lib/mcpHooks.ts`, `api/lib/authzHooks.ts`, `api/lib/formFileUploadHooks.ts`, `api/lib/tenantStorageHooks.ts`, `api/lib/knowledgeBaseHooks.ts`, `api/lib/adminConnectionHooks.ts`, `api/lib/queueHooks.ts` | structured annotation blocks on the hook constants; `SYSTEM_SCHEDULED_HOOK` (declared) added to `queueHooks.ts` |
| `api/routes/knowledgeBase.ts` | `knowledgeBase.sync.invoke` literal → `KNOWLEDGE_BASE_SYNC_INVOKE_HOOK` constant |
| `src/services/defaultLandingService.ts`, `src/utils/mediaUrl.ts`, `src/services/formFileUploadHooks.ts`, `src/services/isibotFlowTypes.ts` | annotation blocks |
| `src/components/entity-actions/EntityActionsRow.tsx`, `src/features/page-builder/SchemaContentEditor.tsx`, `src/pages/CreateEvent.tsx`, `src/pages/FormEditor.tsx`, `src/pages/ObjectEditor.tsx` | dispatch literals → `@/lib/coreHookTargets` constants |
| `src/App.tsx` | lazy `/admin/ui-hooks` route |
| `src/pages/Verwaltung.tsx` | "Hook-Registry" admin tile (super-admin) |
| `specs/agents/plugin-hooks.md` | pointer to the machine-readable registry |
| `specs/platform/README.md`, `specs/plans/README.md` | registration |

## Impact Analysis

**Database:** additive — new table `public.core_hooks` with CHECK constraints,
RLS (no policies → service-role only), `updated_at` trigger. No existing table
touched; migration is idempotent and safe to re-run.

**Runtime:** none on the hot path. Hook dispatch semantics are unchanged — the
constants resolve to the same strings the literals held. The `queue.message`
observer, authz hooks etc. behave identically. `GET /api/core-hooks` is a new
super-admin-only read endpoint.

**API surface:** + `GET /api/core-hooks` (super-admin). No existing endpoint
changed.

**Build/CI:** predev/prebuild now also run the core-hook dispatch lint
(no DB access, deterministic); violations abort with plugin-referenced errors
as binding-intent validation already does. `npm test` gains
`tests/coreHooksRegistry.test.mjs`.

**Not in scope:** wiring the `unwired`/`declared` targets
(`knowledgeBase.sync.sources`, `knowledgeBase.prompt.context`,
`knowledgeBase.settings.sections`, `knowledgeBase.settings.visibility`,
`admin.connections.sections`, `system.scheduled`, `workspace.organization`) —
they are registered with their current status, not activated.
