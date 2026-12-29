# 2026-12-29 — PAT-gated test API configuration via .env

## Summary

Added `SUPABASE_ACCESS_TOKEN` as an empty local `.env` setting and documented
the existing PAT resolution path for the Supabase Management API and Postgres
test suite. The variable is intentionally empty: no credential was invented or
embedded. Filling it with an `sbp_` or `sb_pat_` token enables the PAT-gated
API; leaving it empty preserves the masked-prompt/non-interactive fallback.

The documentation now distinguishes a **user-managed, gitignored `.env` file**
from the test runner, which never writes the PAT itself. `loadDotEnv()` also
accepts an optional root directory so this behavior can be tested without
reading or modifying a developer's real credentials.

## Files Added

- `tests/envLoader.test.mjs`
- `specs/changes/2026-12-29-pat-dotenv-test-api.md` (this record)

## Files Changed

- `.env` — local, gitignored; adds an empty `SUPABASE_ACCESS_TOKEN` setting.
- `.env.example` — documents the variable and token format without a real secret.
- `scripts/lib/env.mjs` — optional `rootDir` parameter for isolated loader tests;
  existing callers are unchanged.
- `scripts/lib/remote-sql.mjs` — clarifies process env / user-managed `.env` /
  prompt resolution and that the runner never writes the PAT itself.
- `scripts/run-postgres-tests.mjs` — same authentication documentation cleanup.
- `scripts/lib/postgres-test-harness.mjs` — same authentication documentation cleanup.
- `specs/platform/postgres-tests.md` — documents `.env.local` / `.env` support
  and the runner's no-write behavior.

## Impact Analysis

- **Runtime:** no production runtime or API route changed. Only tooling and
  documentation changed.
- **Test API:** `resolvePat()` already supported `.env`; this change exposes and
  tests that path. Process environment still wins, `.env.local` wins over
  `.env`, and an empty value falls back to the existing prompt/skip behavior.
- **Security:** `.env` remains gitignored. Only fake tokens are used in tests.
  No real PAT, publishable key, anon key, or service-role key was read or
  written. Users must fill the local value themselves.
- **Database:** no migration or live query was run.

## Validation

- Loader smoke check confirms the new local key exists and is empty.
- `tests/envLoader.test.mjs`: **2/2 passed**, covering `.env` parsing,
  `.env.local` precedence, quote handling, empty values, and
  process-environment PAT precedence.
- Frontend typecheck and production build passed.
- Core tests: **957/957 passed** before and after the build.
- Core UI: **32/32 passed**.
- Full lint: **0 errors**, 11 pre-existing warnings.
- `typecheck:api`: the same **72 pre-existing diagnostics**, none in changed
  files.
- `git diff --check` passes and `.env` remains gitignored.
- Live PAT authentication was intentionally not run because the local value is
  empty.

## Open Gate

Fill `.env` with a valid `sbp_` or `sb_pat_` token, then run
`npm run test:postgres -- connectivity`. Live Management API authentication has
not been tested because no real PAT was provided.
