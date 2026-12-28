# 2026-12-28 — Project content assignment fix and separated content surfaces

## Summary

Follow-up to the Core Projects implementation after a reported standard-form
assignment failure. Migration `202612280004` uses a typed standard-form path,
adds actionable safe error categories, and makes registration links/forms
project-assignable as an atomic pair. **Projektinhalte** now contains assigned
rows only; **Nicht zugewiesene Workspace-Inhalte** opens in a separate dialog.
Assigned content is exposed to PluraDash through an explicit safe projection for
graph-v3 content nodes. D8–D10 are recorded in the main plan.

## Files Added

- `api/lib/projectContentError.ts`
- `migrations/202612280004_project_content_assignment_registration.sql`
- `tests/projectContentAssignment.test.mjs`
- `specs/changes/2026-12-28-project-content-assignment-ux-fix.md`

## Files Changed

- **Core/API:** `api/lib/projectContent.ts`, `projectService.ts`,
  `projectTypes.ts`, `api/routes/projects.ts`,
  `scripts/lib/migration-order.mjs`
- **Core frontend:** `src/components/projects/ProjectContentInventory.tsx`,
  `src/pages/ProjectDetail.tsx`
- **Tests:** `tests/coreProjects.test.mjs`,
  `tests/ui/projectContentInventory.test.tsx`, `tests/ui/projects.test.tsx`
- **Contracts:** `specs/plans/project-edge-cloud-content-lifecycle.md`,
  `specs/platform/core-projects.md`
- **PluraDash:** separate change record
  `plugins/pluradash/specs/changes/2026-12-28-project-content-topology.md`

## Impact Analysis

- **Database:** one ordered, idempotent Core migration adds nullable
  `tenant_registration_links.project_id`, a restrictive composite FK, pair
  consistency triggers, typed standard-form assignment, atomic registration-pair
  RPC logic and registration-aware project deletion. Existing cross-tenant or
  divergent pairs abort migration for manual reconciliation. No plugin table is
  referenced and no token column is changed.
- **Runtime:** standard forms no longer use the former dynamic record path.
  Registration pairs lock form then link, check the selected optimistic version,
  and move/share in one transaction. Direct pair-splitting updates fail closed.
  Hard delete removes links before forms; share/reassign updates both scopes.
- **API surface:** inventory accepts `registration_links` and assignment results
  include `registrationAggregates`. Errors distinguish missing migration (503),
  permission (403), concurrency/scope conflicts (409), and missing content (404)
  without returning raw PostgreSQL details. `POST content-assignments` keeps its
  existing route and permission model.
- **Frontend:** assigned and unassigned inventories load independently. The main
  project section is assigned-only; the separate dialog loads available rows only
  when opened. Registration links/forms are selectable, duplicate pair selection
  is prevented, and counts include registration links.
- **Security:** inventory/topology queries use explicit column allowlists and
  tenant filters. Registration tokens, form schemas, page-schema secrets, raw
  configs and cross-tenant rows are excluded. Project scope is not a public
  registration credential.
- **Bundles:** total JS **3,996,797/4,000,000 bytes** (3,203 remaining), eager
  main **1,125,498/1,150,000 bytes** (24,502 remaining). No ceiling was raised.

## Verification

- `npm run typecheck`: passed. `npm run typecheck:api`: known **72**
  generated/plugin diagnostics only; none in changed files.
- `npm test` after `npm run build`: **953/953 passed**, including migration order
  and bundle budgets.
- `npm run test:ui`: **32/32 passed**. PluraDash: **50/50 passed**.
- Production build and **33** hook targets passed. ESLint: **0 errors**, 11
  pre-existing warnings outside these changes.
- Focused regressions cover safe error mapping, token-free projections,
  assigned/available separation, registration assignment, duplicate-pair
  rejection, share-back, graph content layout and accessible inspection.
- Performance: **1/1 passed** — FCP **404 ms**, LCP **624 ms**, JS **315 KB**.
  Core/PluraDash diff checks, hook lint and Markdown relative links passed.
- Dev smoke: frontend `/projects` returned **200**; unauthenticated assignment
  and graph probes returned expected **401**. Smoke processes were stopped.

## Open Gates and Rollback

`SUPABASE_ACCESS_TOKEN` is absent. The reported live error could not be replayed,
and no live migration, idempotency, RLS or concurrency test was run. Apply
`202612280004` twice on disposable staging, reload the PostgREST schema, then
retest standard forms and registration pairs with two workspaces/projects before
claiming the live fix.

Rollback is a controlled manual runbook, not an automatic downmigration: first
share every assigned registration pair in one maintenance transaction, then
restore the prior function/trigger definitions from migrations `202612280003`,
`202612270003` and `202612270002`. The nullable link column may remain during
compatibility; removing it requires a separate reviewed migration after all
assignment code has been rolled back. No rollback was executed.
