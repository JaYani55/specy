# Self-Service Registration (Phase A)

> **Status:** Shipped (Phase A of [`../plans/tenant-roles-and-self-service-registration.md`](../plans/tenant-roles-and-self-service-registration.md))
> **Related:** [`authentication-authorization.md`](authentication-authorization.md) · [`../platform/multi-tenancy.md`](../platform/multi-tenancy.md)

Platform-level opt-in public sign-up. Off by default, super-admin-controlled, with a
deployment-derived registration link. Tenant-scoped registration links (Phase B) build on
these primitives and are documented in the plan until they ship.

## Flag & Link

| `system_config` key (namespace `core`) | Default | Purpose |
|---|---|---|
| `registration.enabled` | `'false'` | Master switch for the public sign-up surface |
| `registration.require_email_confirmation` | `'true'` | Off = admin-created-style confirmed account; on = Supabase confirmation e-mail before first login |
| `registration.origin_override` | *(empty)* | Optional origin override for the registration link (absolute HTTPS URL) |

**Registration link:** `{origin}/register` where `{origin}` resolves strictly from
`system_config`: `registration.origin_override` → the configured public Worker URL
(`core.public_url`) → the Worker's own request-URL origin. **Never from incoming request
headers** (`Origin`/`Referer` are client-controlled and would let a crafted request spoof
the generated link). The SPA never stores the link; the admin-settings API returns it
resolved server-side.

## API Surface

### `GET /api/auth/register-status` (public)

Returns `{ enabled, requireEmailConfirmation }` — flag probe for the SPA only. The SPA
merely hides the entry point based on this; the API remains the gate.

### `POST /api/auth/register` (public, rate-limited)

Guard order (K11 in the plan):

1. **Server-side flag check** — flag off → `404` (no existence leak beyond what the
   login page already shows; a disabled flag is never a `403`).
2. **Per-IP rate limit** — in-memory fixed-window limiter (`api/lib/rateLimit.ts`),
   5 attempts / 10 minutes, keyed by `CF-Connecting-IP` (fallback: first
   `x-forwarded-for` entry, else a shared bucket). `429` with `Retry-After` on excess.
   Per-isolate scope is a documented, accepted approximation for abuse mitigation.
3. **Input validation** — reuses the hardened invitation-lifecycle rules (K12):
   e-mail format, username 3–40 characters, password ≥ 8 characters. German error
   messages identical in semantics to the invitation acceptance path.
4. **Duplicate e-mail rejection** — `409` with the invitation-path message semantics
   (scan of auth users by normalized e-mail).
5. **Account creation** — admin-client `auth.admin.createUser` with
   `email_confirm: !require_email_confirmation`, `user_metadata.username`;
   `user_profile` insert (its trigger bootstraps the personal default workspace, K13);
   base `user` role from `public.roles`. On any post-creation failure the auth user and
   profile row are rolled back and `500` is returned — no half-created accounts.
6. **Confirmation e-mail** — when the flag is on: admin `generateLink({ type: 'signup' })`
   yields the action link, which is queued as `mail_delivery_jobs` row with
   `event_type: 'registration_confirmation'`
   (delivered by the existing `send_email` pipeline). The mail content is
   **customizable by super-admins** (Verwaltung → Konten → Registrierung →
   *Bestätigungsmail* → *Anpassen*, via the shared `NotificationMessageEditor`):
   subject and body support the tokens `$confirmation_url`, `$username` and
   `$email`, rendered through the shared `formMessageTemplate` pipeline
   (rendered by `renderPlatformRegistrationConfirmationMail` in
   `api/lib/registration.ts`). Unset values fall back to the built-in default
   (welcome text + confirmation link). A queueing failure rolls the account back.
   *Caveat:* on deployments where Supabase's built-in auth SMTP is also configured,
   GoTrue may send its own signup mail in addition to the queued one — operators relying
   on the managed mail queue should keep built-in auth SMTP unset.

**Result:** the registrant ends with **their own personal workspace only** — no tenant
membership. Tenant joins happen exclusively through invitations/tenant links (Phases B/C).

### Admin settings (super-admin)

- `GET /api/config/registration` — returns `{ enabled, requireEmailConfirmation, originOverride, registrationUrl }` (link resolved server-side).
- `PUT /api/config/registration` — toggles the flags / sets the origin override (validated absolute HTTPS URL or empty).

## Dashboard

- **`/register`** — public SPA route (`src/pages/Register.tsx`). Flag off → renders the
  login page with a notice. Flag on → e-mail + username + password form; success panel
  distinguishes confirmed vs. confirmation-pending accounts.
- **Login page** — shows a "Registrieren" link only while the flag is on.
- **`/admin/accounts` → "Registrierung" card** (super-admin only) — on/off switch,
  e-mail-confirmation switch, confirmation-mail editor (subject/body with the tokens
  above; *Zurücksetzen* resets to the built-in default), resolved registration link
  with copy button, optional origin override.
- **Storage**: the mail customization lives in `system_config` as
  `core.registration.confirmation_subject` / `core.registration.confirmation_message_html`
  (empty = built-in default). `RegistrationConfigValues` carries both fields; the
  config route (`GET/PUT /api/config/registration`) round-trips them — `null` in a
  PUT body resets a field to the default, an absent field keeps the stored value
  (all fields fall back to the stored value on partial updates).

## Audit Trail

Every request through `/api/*` — including registration attempts, bodies (secrets
redacted) and response statuses — is recorded append-only by the `agentLogger` middleware
(action-logs pattern from `2026-09-11-db-snapshots-action-logs`). No separate audit table.

## Invariants

- **CI-11:** registration off by default; flag-off = `404` at the API for every
  registration surface (server-side, K11).
- **CI-16:** new-user bootstrap invariants hold — base `user` role, personal default
  workspace via the profile trigger; no tenant membership is created.
- Tenant roles / paid tiers are untouched (K9/K10) — registration creates plain users.

## Test Coverage

`tests/registration.test.mjs` — validation rules and boundary values, config
normalization defaults, origin resolution precedence (override → configured URL →
request URL origin; headers never consulted), link building, override validation,
rate-limit window behavior/keys/retry-after, client-IP resolution.
