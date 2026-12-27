# 2026-12-27 — Project slug automation and archived-project UX

## Summary

Added German-aware automatic project slug generation with deterministic duplicate
suffixes, separate active/archived tabs, and visible restore/hard-delete actions.
Manual slug editing and all hard-delete safeguards remain intact.

## Files Added

- `api/lib/projectSlug.ts`
- `src/lib/projectSlug.ts`
- `specs/changes/2026-12-27-project-slug-and-archive-ux.md`

## Files Changed

- `api/lib/projectService.ts` — optional requested slug, automatic name-derived
  slug and bounded existing-slug lookup with unique suffixes.
- `api/routes/projects.ts` — accepts an omitted slug.
- `src/pages/Projects.tsx` — auto-slug until manual edit, active/archived tabs,
  archived-card restore and hard-delete actions.
- `src/pages/ProjectDetail.tsx` — header hard-delete action and `#project-delete`
  scrolling to the explicit disposition form.
- `src/services/projectService.ts` — optional slug input type.
- `tests/coreProjects.test.mjs`, `tests/ui/projects.test.tsx`
- `specs/platform/core-projects.md`
- `specs/plans/core-projects-resource-access.md`

## Impact Analysis

- **Slugs:** names such as `Ärger im Portal` become `aerger-im-portal`; empty
  names fall back to `projekt`. Collisions choose `-2`, `-3`, … with the 80-character
  cap preserved. Untouched auto-slugs are omitted from the request so the backend
  can assign the unique suffix; only manually edited slugs are sent explicitly.
  Manual slugs keep the previous validation/conflict behavior.
- **Archived UX:** active is the default tab; archived projects are separate and
  out of the default view. Restore and hard-delete actions are visible on cards
  and the detail header.
- **Safety:** hard delete navigates to the explicit content/resource disposition
  form; it does not auto-share, auto-detach or auto-delete external resources.
- **Bundles:** final total JS **3,973,563/4,000,000** and eager main
  **1,123,877/1,150,000** bytes; no ceiling changed.

## Verification

- Slug helper tests cover umlauts, fallback and duplicate suffixes; UI tests cover
  auto-generation, manual override, archived tabs and restore/delete actions.
- Core project tests **8/8**, root UI **25/25**, full Core **942/942**, plugin
  **43/43**. Typechecks, lint with zero errors, build and bundle budgets passed.
- Authenticated live create/rename/archive/restore/delete flows remain pending.
