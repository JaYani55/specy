# 2026-12-28 — Project review regression fixes

## Summary

Fixed five review findings in the Core Projects implementation: invalid slug
suffixes at the 80-character boundary, missing admin gating on archived cards,
stale plugin-section context, missing section-level `requiredRole` enforcement,
and absent project-list pagination. Filter controls now remain mounted during
reloads and stale list responses are ignored.

## Files Added

- `specs/changes/2026-12-28-project-review-regression-fixes.md`

## Files Changed

- `api/lib/projectSlug.ts` — strips trailing separators from the truncated base
  before appending a collision suffix.
- `src/pages/Projects.tsx` — gates archived-card actions on `capabilities.admin`,
  adds 50-row previous/next pagination, resets offsets on filter/workspace
  changes, handles restore on a last-row page, and sequences list requests.
- `src/services/projectService.ts` — serializes the existing `limit` and `offset`
  list query parameters.
- `src/components/projects/ProjectSections.tsx` — keys reloads by complete safe
  project content and user identity, and enforces descriptor `requiredRole` via
  the shared role hierarchy.
- `src/types/project.ts` — adds the optional `requiredRole` descriptor contract.
- `src/lib/coreHookTargets.ts`, `specs/agents/plugin-hooks.md`,
  `specs/platform/core-projects.md` — synchronize the hook and dashboard
  contracts with the implementation.
- `tests/coreProjects.test.mjs`, `tests/ui/projects.test.tsx` — add behavioral
  regressions for every review finding and for equivalent-content rerenders.

## Impact Analysis

- **Database:** none. No migration or stored-data change.
- **Runtime / Worker API:** automatic slug generation now always preserves the
  existing slug syntax when a collision suffix is truncated to 80 characters.
  Authorization and lifecycle RPCs are unchanged.
- **Frontend:** archived restore/delete controls are hidden from non-admins;
  plugin sections refresh on real project-content changes without reintroducing
  inline-literal effect loops; project lists can navigate beyond the first 50
  rows. Role and capability checks remain UI filters, not authorization
  boundaries.
- **API surface:** no endpoint, route, or DTO shape changed. The dashboard now
  uses the list endpoint's existing `limit`/`offset` parameters. The build-time
  `ProjectSectionDescriptor` gained optional `requiredRole`; runtime-tier hook
  exposure is unchanged.
- **Bundles:** total JS **3,974,912/4,000,000 bytes**, eager main
  **1,124,040/1,150,000 bytes**. No budget was changed.

## Verification

- New regressions reproduced before the fix: one Core slug failure and four
  focused UI failures. After the fix: Core Projects **8/8**, focused Projects UI
  **9/9**.
- `npm run typecheck` passed. `npm run typecheck:api` still reports the known
  **72** diagnostics in generated/plugin files; none reference the files changed
  here.
- `npm test` passed **942/942** both before and after the production build,
  including migration-order and bundle-budget contracts.
- `npm run test:ui` passed **28/28**. `npm run build` passed, including Core hook
  lint for **32 targets**. `npm run lint` completed with **0 errors** and 11
  existing warnings outside these changes.
- `npm run test:perf` passed **1/1**: FCP **660 ms**, LCP **660 ms**, JS
  **315 KB**, one long task.
- Dev smoke: Vite served `/projects` with HTTP **200**; Wrangler started and an
  unauthenticated project-create request returned HTTP **401** with
  `Authentication required`.
- Authenticated browser flows and live Supabase/provider checks were not run;
  the existing production rollout gates remain open.
