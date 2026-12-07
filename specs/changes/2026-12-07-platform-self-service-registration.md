# 2026-12-07 — Platform Self-Service Registration (Phase A)

## Summary

Implements **Phase A** of [`../plans/tenant-roles-and-self-service-registration.md`](../plans/tenant-roles-and-self-service-registration.md):
an opt-in public sign-up form (`/register` + `POST /api/auth/register`), **off by
default**, super-admin-controlled, with a deployment-derived (TLD-aware) registration
link resolved strictly from `system_config` — never from client-controlled request
headers. New accounts get the base `user` role and their personal default workspace
(profile trigger, K13) and **no tenant membership**; tenant joins remain exclusive to
invitations/tenant links (Phases B/C). Validation and account-creation semantics reuse
the hardened invitation lifecycle (username 3–40, password ≥ 8, duplicate-e-mail
rejection) — no parallel, weaker registration rule set (K12).

Phases B (tenant links), C (tenant roles) and D (entry grants) of the plan are **not**
part of this change.

## Files Added

- `api/lib/registration.ts` — pure validation (invitation-lifecycle rules), config
  normalization, origin resolution, link building, override validation
- `api/lib/rateLimit.ts` — in-memory fixed-window per-IP rate limiter for public surfaces
- `api/routes/auth.ts` — `GET /api/auth/register-status` (public flag probe) and
  `POST /api/auth/register` (guarded flow: flag → rate limit → validation → duplicate
  check → account creation → optional confirmation mail via the mail queue, with
  rollback on post-creation failure)
- `src/pages/Register.tsx` — public `/register` route (flag off → login page with notice;
  flag on → form + success panel)
- `src/services/registrationService.ts` — public status/register client + super-admin
  settings client
- `tests/registration.test.mjs` — 21 unit tests (validation boundaries, config defaults,
  origin precedence, rate limiter, IP resolution)
- `specs/auth/self-service-registration.md` — authoritative contract

## Files Changed

- `api/index.ts` — mounted `/api/auth`
- `api/lib/systemConfig.ts` — `getRegistrationConfig` / `upsertRegistrationConfig` /
  `getRegistrationLink` (system_config keys `core.registration.*`; pure helpers imported
  from `api/lib/registration.ts`)
- `api/routes/config.ts` — `GET/PUT /api/config/registration` (super-admin; link resolved
  server-side)
- `src/App.tsx` — public `/register` route
- `src/pages/Login.tsx` — optional `notice` prop (used by the flag-off `/register`
  fallback) + "Registrieren" link shown only while the flag is on
- `src/pages/VerwaltungAccounts.tsx` — "Registrierung" card (super-admin): on/off switch,
  e-mail-confirmation switch, resolved link with copy button, optional origin override
- `specs/auth/README.md` — registered the new doc

## Impact Analysis

- **Database:** none — the flags live in the existing `system_config` KV table with
  code-level defaults (off / confirmation required / no override); no migration.
- **Runtime:** two new public API surfaces on the Worker, both cheap; the register
  endpoint performs a paginated auth-user scan for duplicate detection (bounded, 20
  pages × 1000). Rate limiting is per-isolate in memory — documented approximation for
  abuse mitigation.
- **API surface:** `/api/auth/register-status`, `/api/auth/register` (public);
  `/api/config/registration` GET/PUT (super-admin). No existing endpoint changed.
- **Mail:** new `mail_delivery_jobs` `event_type: 'registration_confirmation'`; delivery
  reuses the existing `send_email` pipeline unchanged (payload keys `html`/`text`).
- **Audit:** registration attempts/outcomes are covered by the existing append-only
  `agent_logs` middleware trail (action-logs pattern); no new audit table.
- **Frontend:** one new public route; login page gains a conditional link; no protected
  surface touched.

## Invariants Honored

- CI-11: flag off → `404` at the API (server-side gate, SPA merely hides the entry point).
- CI-16: new users = base `user` role + personal default workspace; no tenant membership.
- K9/K10: platform roles, `user_roles`, and paid-tier entitlements untouched.

## Verification

- `npm run typecheck` (app) — clean; `typecheck:api` reports only the pre-existing
  plugin-workspace/generated-registry errors present on the unmodified baseline.
- `npm test` — 660/660 green (incl. 21 new).
- `npm run build` — succeeds end to end.
