# 2026-12-16 — PluraDash Workspace-Repos View: security_invoker Fix

## Summary

The Supabase linter flagged `pluradash.pluradash_workspace_repos` as a view
defined with the SECURITY DEFINER property. Postgres views execute with the
view **owner's** privileges by default; the view was created by a privileged
migration role, so querying it enforced the owner's permissions and RLS
instead of the querying user's — bypassing the RLS policies on the underlying
`pluradash.workspace_repos` table.

The fix lives entirely in the plugin workspace (separate repository, per the
core/plugin boundary):

- `plugins/pluradash/migrations/035_workspace_repos_view_security_invoker.sql`
  — `ALTER VIEW pluradash.pluradash_workspace_repos SET (security_invoker =
  true)`. The view is a backward-compatible alias (`select * from
  pluradash.workspace_repos`) with no internal consumers; with
  `security_invoker` it now enforces the querying user's permissions and the
  table's RLS policies (`tenant_members_select_workspace_repos`,
  `super_admins_all_workspace_repos`, `tenant_admins_manage_workspace_repos`
  from plugin migrations 020/021).
- `plugins/pluradash/migrations/down/035_workspace_repos_view_security_invoker.sql`
  — downmigration restoring the default owner-definer semantics.
- Plugin change record:
  `plugins/pluradash/specs/changes/2026-12-16-workspace-repos-view-security-invoker.md`.

Core documentation updated:

- `specs/features/pluradash-github-app-integration.md` — view note now states
  the `security_invoker` property and its migration.

## Files Added

- None in core (plugin files listed above).

## Files Changed

- `specs/features/pluradash-github-app-integration.md`

## Impact analysis

- **Database:** plugin schema (`pluradash`) only; idempotent
  `ALTER VIEW … SET (security_invoker = true)`. No core schema changes.
- **Runtime:** authorized paths unchanged (tenant members see only their
  workspace's rows; tenant admins/super-admins keep management access via the
  table policies). The RLS bypass for non-members is closed.
- **API surface:** no route changes.
