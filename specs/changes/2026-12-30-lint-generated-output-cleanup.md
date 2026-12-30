# 2026-12-30 — Lint and generated-output cleanup

## Summary

Fixed the reported ESLint failure without changing `@specy/cli` from **0.1.0 / protocol 1**.

- Excluded generated `dist/` directories from ESLint instead of editing generated declarations manually.
- Replaced inferred `{}` / `any` declaration output with explicit binding and frontend DTOs, nullable strings, and record arrays.
- Changed the OAuth refresh-token local to `const`.
- Left the 11 unrelated pre-existing React hook/fast-refresh warnings unchanged.

## Files Added

- `specs/changes/2026-12-30-lint-generated-output-cleanup.md` — this record.
- `plugins/specy-cli/specs/changes/2026-12-30-cli-lint-type-cleanup.md` — satellite record.

## Files Changed

- `eslint.config.js` — adds `**/dist` to generated-output ignores.
- `plugins/specy-cli/src/runtime.ts` — `refreshToken` is now `const`.
- `plugins/specy-cli/src/bindings.ts` — adds `AvailableBindings` and record normalization.
- `plugins/specy-cli/src/repositoryFrontend.ts` — adds explicit `FrontendStatus`, `RevalidationStatus`, and `RevalidationTestResult` DTOs plus string/record normalization.
- `plugins/specy-cli/specs/README.md` — registers the satellite record.
- `AGENTS.md` — registers this record.

## Impact Analysis

- **Runtime:** no intended behavior change. Frontend/revalidation responses now normalize nullable strings and record arrays explicitly instead of relying on inference.
- **API/package:** regenerated declarations expose precise DTOs rather than `{}` and `any`. Package version and protocol remain unchanged.
- **Lint:** generated output is excluded consistently at every directory depth. Source files remain fully linted.
- **Warnings:** 11 unrelated existing warnings remain in PluraDash admin pages, StaffCombobox, SchemaWaitingScreen, and context files; no warning suppressions were added.

## Verification

- `npm run lint` — **0 errors, 11 pre-existing warnings**; command exits successfully.
- CLI `npm run typecheck` and build — passed; regenerated declarations contain no `{}` / `any` regression.
- CLI tests — **58/58 passed**.
- Core typecheck and tests — **1009/1009 passed**.
- Root UI — **46/46 passed**.
- Core production build and post-build tests — passed, including bundle budgets.
- CLI `npm run pack:dry` — **103 files**, **109.8 kB packed / 550.8 kB unpacked**.
