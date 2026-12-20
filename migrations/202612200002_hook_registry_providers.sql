-- ============================================================
-- Hook Registry — Provider Ownership & Runtime Tiers
-- (specs/plans/hook-registry-runtime-tiers.md, Phase 1)
--
-- Additive extension of public.core_hooks (202612200001_core_hooks.sql):
-- build-time plugins and runtime tiers live in ONE authoritative table.
--
--   provider          'core' or the build-time plugin ID (strict namespace
--                     ownership: plugin targets MUST be prefixed '<id>.').
--   runtime_tiers     'build_time' (default, imperative TS hooks) and/or
--                     'tier1_slot' / 'tier1_action' / 'tier2_bridge'
--                     (declarative / sandboxed surfaces for runtime builders
--                     and the MCP coding agent).
--   contract_version  semver of the JSON Schema contract.
--   contract_schema   strict JSON Schema — REQUIRED (jsonb object) whenever
--                     the target is exposed beyond 'build_time'.
--   required_entitlement  optional entitlement gate (K10, e.g. 'paid_seat').
--   deprecated_since  optional semver/date marker for deprecation.
-- ============================================================

ALTER TABLE public.core_hooks
  ADD COLUMN IF NOT EXISTS provider text NOT NULL DEFAULT 'core',
  ADD COLUMN IF NOT EXISTS runtime_tiers text[] NOT NULL DEFAULT ARRAY['build_time'],
  ADD COLUMN IF NOT EXISTS contract_version text NOT NULL DEFAULT '1.0.0',
  ADD COLUMN IF NOT EXISTS contract_schema jsonb NULL,
  ADD COLUMN IF NOT EXISTS required_entitlement text NULL,
  ADD COLUMN IF NOT EXISTS deprecated_since text NULL;

-- kind gains the declarative kinds ('slot' renders UI; 'action' is a
-- tenant-invokable operation). Idempotent via DROP + CREATE.
ALTER TABLE public.core_hooks
  DROP CONSTRAINT IF EXISTS core_hooks_kind_check;
ALTER TABLE public.core_hooks
  ADD CONSTRAINT core_hooks_kind_check
    CHECK (kind IN ('transform', 'observer', 'slot', 'action'));

-- Enforce valid tiers and require a JSON Schema whenever a hook is exposed
-- to runtime builders (tier1_*/tier2_*). Idempotent constraint re-creation.
ALTER TABLE public.core_hooks
  DROP CONSTRAINT IF EXISTS core_hooks_runtime_tiers_check;
ALTER TABLE public.core_hooks
  ADD CONSTRAINT core_hooks_runtime_tiers_check
    CHECK (runtime_tiers <@ ARRAY['build_time', 'tier1_slot', 'tier1_action', 'tier2_bridge']
           AND array_length(runtime_tiers, 1) >= 1);

ALTER TABLE public.core_hooks
  DROP CONSTRAINT IF EXISTS core_hooks_runtime_schema_check;
ALTER TABLE public.core_hooks
  ADD CONSTRAINT core_hooks_runtime_schema_check
    CHECK (
      (runtime_tiers = ARRAY['build_time'])
      OR (contract_schema IS NOT NULL AND jsonb_typeof(contract_schema) = 'object')
    );

-- Runtime-manifest query path: only non-build-time rows matter there.
CREATE INDEX IF NOT EXISTS idx_core_hooks_provider_runtime
  ON public.core_hooks (provider, status)
  WHERE NOT (runtime_tiers = ARRAY['build_time']);

-- RLS policy state unchanged: enabled, no policies (service_role only).
