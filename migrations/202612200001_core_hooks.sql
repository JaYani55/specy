-- ============================================================
-- Core Hooks Registry (specs/platform/core-hooks-registry.md)
-- Database projection of all core hook targets ("empty slots"
-- the core provides for plugins, EUPL provider/implementer model).
--
-- Source of truth: the annotated constants in src/ and api/
-- (comment blocks starting with "Core hook target:"). They are
-- backfilled into this table by scripts/sync-core-hooks.mjs
-- (npm run hooks:sync) and verified by --check / --lint.
-- ============================================================

CREATE TABLE IF NOT EXISTS public.core_hooks (
  target         VARCHAR(150) PRIMARY KEY,
  scope          VARCHAR(10)  NOT NULL CHECK (scope IN ('ui', 'api')),
  kind           VARCHAR(20)  NOT NULL CHECK (kind IN ('transform', 'observer')),
  status         VARCHAR(20)  NOT NULL DEFAULT 'wired'
                   CHECK (status IN ('wired', 'unwired', 'declared')),
  description    TEXT         NOT NULL,
  dispatch_point TEXT         NOT NULL,
  context_type   TEXT,
  source_file    TEXT         NOT NULL,
  updated_at     TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- Registry metadata is platform-global (not tenant-scoped) and is read
-- exclusively through the Worker API with the service role — RLS enabled
-- without policies denies authenticated/anon access by design.
ALTER TABLE public.core_hooks ENABLE ROW LEVEL SECURITY;

DROP TRIGGER IF EXISTS set_core_hooks_updated_at ON public.core_hooks;
CREATE TRIGGER set_core_hooks_updated_at
  BEFORE UPDATE ON public.core_hooks
  FOR EACH ROW
  EXECUTE FUNCTION set_current_timestamp_updated_at();
