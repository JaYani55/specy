-- 202612140003_registration_link_token_display.sql
--
-- Chunk 1.6 (sub-workspace-lifecycle plan, owner decision 2026-12-14):
-- tenant registration links are PUBLIC distribution artifacts — tenant admins
-- must be able to copy the full link ANYTIME from the organization panel, not
-- only once at creation (previously the raw token was shown exactly once and
-- only its SHA-256 hash was persisted, K12).
--
--   * token_raw: the raw token, stored alongside the hash (which remains the
--     validation path — lookup/acceptance still hash the presented token).
--     Service-key only: column-level SELECT revoked from authenticated/anon,
--     mirroring the token_hash handling (202612080002). Only the
--     tenant-admin list route surfaces it, rebuilt into the full URL.
--   * Legacy links (created before this migration) have token_raw NULL —
--     their raw value is not recoverable from the hash; the UI shows the
--     creation-time-only hint for them.
--
-- Scope note (K12 override, D30): this weakens the at-rest posture for
-- REGISTRATION LINKS ONLY — they are meant to be shared publicly anyway and
-- are tenant-admin-gated, expiring and use-limited. Invitations, PATs and
-- publish tokens keep their hash-only semantics.
--
-- Idempotent.

alter table public.tenant_registration_links
  add column if not exists token_raw text null;

revoke select (token_raw) on public.tenant_registration_links from authenticated;
revoke select (token_raw) on public.tenant_registration_links from anon;
