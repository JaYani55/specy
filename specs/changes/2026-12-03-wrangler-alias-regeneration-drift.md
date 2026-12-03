# 2026-12-03 — wrangler.jsonc alias regeneration drift (deploy incident follow-up)

Follow-up to [`2026-10-24-dependency-audit-fix.md`](2026-10-24-dependency-audit-fix.md).

## Summary

A core deploy failed at Cloudflare workerd validation with
`Uncaught TypeError: Class2 is not a constructor` (error 10021) — the exact
incident the 2026-10-24 fix addressed. Root cause this time was **not** a
dependency version: the workspace's generated `wrangler.jsonc` predated commit
`3e5dc75` (2026-10-24) and therefore never contained the
`"alias": { "zod/v4": "zod" }` section. The committed template
(`wrangler.default.jsonc`) had the fix; the generated file the deploy actually
uses did not. Plugin-binding injection only appends its own section, so nothing
ever re-synced the missing key. The existing guard test only asserted the
**template**, so the drift was invisible.

Fix path applied locally: re-synced the alias block into `wrangler.jsonc`
(verbatim from the template). Verified with a `wrangler deploy --dry-run`
bundle inspection (the SDK now initializes via `require_zod()`, which runs the
zod classic init synchronously before its top-level `z.custom(...)`) and a
local `wrangler dev --local` boot (`/api/health` → 200, no workerd errors).

An alternative fix (import-order pinning in `api/routes/mcp.ts`) was evaluated,
verified working, then reverted in favor of the canonical alias — keeping the
mechanism single-sourced with the documented 2026-10-24 decision.

## Files Added

- `specs/changes/2026-12-03-wrangler-alias-regeneration-drift.md` (this file)

## Files Changed

- `wrangler.jsonc` — alias block re-synced from the template (generated,
  gitignored file — local workspaces must apply the same one-line patch or
  re-run `npm run setup`)
- `tests/dependencyIntegrity.test.mjs` — new guard assertion: the **generated**
  `wrangler.jsonc` (when present) must also carry the alias, parsed with
  `parseJsoncConfig` (comment-safe; the naive regex stripper breaks on `//`
  inside URL strings)

## Impact analysis

- **Database:** none.
- **Runtime:** none at request time; the fix changes only bundler resolution
  (`zod/v4` → root `zod` entry) so the init chunk runs before module evaluation.
- **API surface:** none.
- **Operational:** any other deployment workspace set up before 2026-10-24 will
  hit the same deploy failure on its next core update. `npm test` now fails
  with an actionable message for those workspaces before a deploy is attempted.
