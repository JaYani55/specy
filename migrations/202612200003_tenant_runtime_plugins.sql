-- ============================================================
-- Tenant Runtime Plugins (specs/plans/hook-registry-runtime-tiers.md,
-- Phase 2): per-tenant runtime plugin INSTALLATIONS + the audit/quota
-- ledger for runtime actions.
--
-- Identity model (design fix 2026-12-20): an installation is keyed on
-- (tenant_id, plugin_slug) — the runtime plugin's OWN identity (e.g. a
-- custom dashboard) — NOT on a build-time provider. One installation may
-- mix targets across providers (a core slot + a pluradash action); each
-- target's provider is checked at runtime against the tenant's BUILD-TIME
-- plugin visibility (public.plugins status/required_roles) instead of
-- binding the installation to a single provider column.
--
-- RLS: enabled, NO policies — service_role / admin-client only. All reads
-- and writes flow through core API routes, never direct table access.
-- ============================================================

CREATE TABLE IF NOT EXISTS public.tenant_runtime_plugins (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID       NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  -- The runtime plugin's own identity (tenant-scoped), e.g. 'org-dashboard'.
  plugin_slug       TEXT       NOT NULL CHECK (plugin_slug ~ '^[a-z0-9][a-z0-9._-]{0,99}$'),
  title             TEXT       NOT NULL DEFAULT '',
  enabled           BOOLEAN    NOT NULL DEFAULT false,
  allowed_roles     TEXT[]     NOT NULL DEFAULT '{}',
  -- Least-privilege manifest — declared targets MAY span providers:
  -- { declared_slots: [...], declared_actions: [...],
  --   slot_config: { <target>: { mode: 'tier1'|'tier2', blocks: [...], iframe_url } } }
  manifest          JSONB      NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(manifest) = 'object'),
  daily_action_quota INTEGER   NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT tenant_runtime_plugins_tenant_slug_unique UNIQUE (tenant_id, plugin_slug)
);

CREATE INDEX IF NOT EXISTS idx_tenant_runtime_plugins_tenant
  ON public.tenant_runtime_plugins (tenant_id, enabled);

CREATE TABLE IF NOT EXISTS public.runtime_action_log (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID       NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  installation_id   UUID       NOT NULL REFERENCES public.tenant_runtime_plugins(id) ON DELETE CASCADE,
  -- The TARGET's provider (from public.core_hooks), not the installation's.
  provider          TEXT       NOT NULL,
  target            TEXT       NOT NULL,
  actor_user_id     TEXT       NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_runtime_action_log_installation_day
  ON public.runtime_action_log (installation_id, created_at);

ALTER TABLE public.tenant_runtime_plugins ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.runtime_action_log ENABLE ROW LEVEL SECURITY;

DROP TRIGGER IF EXISTS set_tenant_runtime_plugins_updated_at ON public.tenant_runtime_plugins;
CREATE TRIGGER set_tenant_runtime_plugins_updated_at
  BEFORE UPDATE ON public.tenant_runtime_plugins
  FOR EACH ROW
  EXECUTE FUNCTION set_current_timestamp_updated_at();
