# 2026-12-29 — Project App kinds and topology completion

## Summary

Added PluraDash Apps to project resource presentation with generic `isolate`/`container` metadata. Assigned and unassigned Apps now retain their classification through the graph DTO, lifecycle projection, lazy project section, canvas, accessible list and inspector. Core keeps `resourceKind` limited to `binding`/`deploy_target` and contains no vendor-specific App UI.

`pluracon-workers` is explicitly documented as **isolate-only**. Container classification is topology metadata, not container deployment support.

Also completed server-side current-baseline fallback for target reconfiguration, corrected the project-UI documentation, recorded the content-assignment trigger repair runbook, and raised only the total-JS ceiling to 4,100,000 bytes with owner approval after measuring 4,001,052 bytes. Eager and lazy chunk ceilings were not changed.

## Files Added

- `tests/projectAppKinds.test.mjs` — migration wiring, label behavior, safe lifecycle projection and Core-boundary regressions.
- `plugins/pluradash/migrations/047_workspace_repo_app_kinds.sql` and matching `migrations/down/` file — idempotent plugin-owned App classification.
- `specs/changes/2026-12-29-project-app-kinds.md` — this Core record.
- `plugins/pluradash/specs/changes/2026-12-29-project-app-kinds.md` — satellite record.

## Files Changed

- `api/lib/bindingHooks.ts`, `projectTypes.ts`, `resourceLifecycle.ts` — optional generic `appKind`, safe projection, registry-lane enforcement and metadata validation.
- `api/routes/deployExecutions.ts` — reuse the existing target ID/baseline when reconfiguration omits them; RPC drift checks remain authoritative.
- `src/pages/ProjectDetail.tsx`, `Projects.tsx` — generic hash scrolling, deploy-target counts and Apps/deploy-target links.
- PluraDash graph queries/DTO/types, lifecycle provider, flow mapper, inspector, project section, page and service — propagate and display App kinds and lightweight target configuration.
- `tests/frontendBundleBudget.test.mjs` — owner-approved total ceiling 4,000,000 → 4,100,000 with measured rationale; all other ceilings unchanged.
- Core/PluraDash project, binding and deploy-engine specs — document the actual UI, baseline behavior, isolate-only boundary and trigger repair runbook.

## Impact Analysis

- **Database:** adds plugin migration `047_workspace_repo_app_kinds.sql` plus downmigration. It defaults existing rows to `isolate`, backfills NULLs, enforces NOT NULL and constrains values to `isolate`/`container`. Not applied live.
- **Runtime:** classification and presentation only. No container runtime, provider engine or deployment behavior was added; `pluracon-workers` remains isolate-only.
- **API:** graph/lifecycle responses carry optional safe `appKind`. Target reconfiguration can omit `expectedBaselineHash`; the server reads the current target and the restricted RPC rechecks it. No new authorization path.
- **Frontend:** Apps and target management remain in lazy PluraDash/Core route chunks. Total JS measured 4,001,052 bytes; main 1,125,498 and largest lazy 558,175 bytes. Owner approved total ceiling 4,100,000; other budgets unchanged.
- **Operations:** documents replay of existing idempotent Core migration `202612280005_fix_content_scope_trigger_fields.sql` for the live content-assignment trigger error. Do not replay older `202612280004`. No live replay was performed.

## Validation

- Frontend typecheck passed; touched API files produced no filtered API-typecheck diagnostics. Full API typecheck retains unrelated generated/plugin diagnostics.
- Focused Core tests: **10/10 passed**.
- Focused PluraDash tests: **36/36 passed**.
- Production build passed; bundle-budget tests: **7/7 passed** at the approved 4,100,000-byte total ceiling.
- Full Core suite: **986/986 passed**.
- Root UI: **33/33 passed**; PluraDash: **102/102 passed**; CLI typecheck/tests: **26/26 passed**.
- Playwright performance: **1/1 passed** — FCP 636 ms, LCP 928 ms, JS 315 KB, 2 long tasks.
- Actual `npm pack` and clean `--ignore-scripts` tarball installation passed; `specy --version` and `specy --help` passed.
- Vite `/projects` and Wrangler `/` startup probes returned HTTP 200.
- Changed-document links: **32/32 resolved**; JSON parsing and diff hygiene passed.

## Open Gates

No live migration, Postgres/RLS/RPC test, Cloudflare deployment, real-TTY/all-OS validation or npm publication was performed. Those external gates remain unchanged.
