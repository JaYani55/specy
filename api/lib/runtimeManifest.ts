/**
 * Runtime hook manifest views (specs/plans/hook-registry-runtime-tiers.md §5).
 *
 * TWO deliberately different projections of the same registry — splitting
 * them fixes the discovery chicken-and-egg: a tenant WITHOUT any
 * tenant_runtime_plugins row must still be able to DISCOVER what it could
 * author (builder view), while the runtime execution view stays restricted
 * to what is actually installed and declared.
 *
 *   - `filterRuntimeManifest`  → EXECUTION view (GET /api/runtime-hooks/manifest,
 *     consumed by <RuntimeSlot />): only wired runtime-tier targets of
 *     visible providers that a visible installation actually declares.
 *   - `buildBuilderDiscovery`  → BUILDER DISCOVERY view (MCP tool
 *     `get_runtime_plugin_schema`): ALL wired tier1/tier2 targets of
 *     core + the tenant's enabled build-time plugins — regardless of whether
 *     an installation has declared them yet — plus the core Tier 1 block
 *     registry schemas, so a coding agent can author new manifests.
 *
 * Both views strip internal source paths (source_file / dispatch_point) and
 * fail closed: without tenant scope or visible providers the result is empty.
 */

import { RUNTIME_BLOCK_REGISTRY } from '../../src/lib/runtimeBlocks.ts';

export interface RuntimeManifestHook {
  target: string;
  provider: string;
  scope: string;
  kind: string;
  runtimeTiers: string[];
  contractVersion: string;
  contractSchema: Record<string, unknown> | null;
  requiredEntitlement: string | null;
  deprecatedSince: string | null;
  description: string;
}

export interface RuntimeManifestInstallation {
  installationId: string;
  pluginSlug: string;
  allowedRoles: string[];
  declaredSlots: string[];
  declaredActions: string[];
  slotConfig: Record<string, unknown>;
  dailyActionQuota: number | null;
}

export interface RuntimeManifest {
  hooks: RuntimeManifestHook[];
  installations: RuntimeManifestInstallation[];
}

export interface BuilderDiscovery extends RuntimeManifest {
  /** Core Tier 1 block primitives with their strict props schemas. */
  blocks: Array<{ type: string; label: string; propsSchema: Record<string, unknown> }>;
}

export interface RawCoreHookRow {
  target: string;
  scope: string;
  kind: string;
  status: string;
  description: string;
  provider: string;
  runtime_tiers: string[] | null;
  contract_version: string | null;
  contract_schema: Record<string, unknown> | null;
  required_entitlement: string | null;
  deprecated_since: string | null;
}

export interface RawInstallationRow {
  id: string;
  plugin_slug: string;
  enabled: boolean;
  allowed_roles: string[] | null;
  manifest: Record<string, unknown> | null;
  daily_action_quota: number | null;
}

export interface RuntimeManifestInput {
  hookRows: RawCoreHookRow[];
  installations: RawInstallationRow[];
  /** Workspace roles of the root-scoped caller. */
  callerTenantRoles: string[];
  /**
   * Slugs of build-time plugins VISIBLE to the tenant (public.plugins with
   * status='enabled' and required_roles satisfied by the caller) — the
   * provider-visibility source. 'core' is always visible.
   */
  enabledProviders: string[];
}

const RUNTIME_TIERS = ['tier1_slot', 'tier1_action', 'tier2_bridge'];

function isProviderVisible(provider: string, enabledProviders: string[]): boolean {
  return provider === 'core' || enabledProviders.includes(provider);
}

function roleAllowed(allowedRoles: string[] | null, callerTenantRoles: string[]): boolean {
  return !allowedRoles || allowedRoles.length === 0
    ? true
    : allowedRoles.some((role) => callerTenantRoles.includes(role));
}

function projectInstallation(installation: RawInstallationRow): RuntimeManifestInstallation {
  return {
    installationId: installation.id,
    pluginSlug: installation.plugin_slug,
    allowedRoles: installation.allowed_roles ?? [],
    declaredSlots: (installation.manifest?.declared_slots as string[] | undefined) ?? [],
    declaredActions: (installation.manifest?.declared_actions as string[] | undefined) ?? [],
    slotConfig: (installation.manifest?.slot_config as Record<string, unknown> | undefined) ?? {},
    dailyActionQuota: installation.daily_action_quota,
  };
}

function projectHook(row: RawCoreHookRow): RuntimeManifestHook {
  return {
    target: row.target,
    provider: row.provider,
    scope: row.scope,
    kind: row.kind,
    runtimeTiers: row.runtime_tiers ?? [],
    contractVersion: row.contract_version ?? '1.0.0',
    contractSchema: row.contract_schema ?? null,
    requiredEntitlement: row.required_entitlement,
    deprecatedSince: row.deprecated_since,
    description: row.description,
  };
}

function visibleInstallations(input: RuntimeManifestInput): RuntimeManifestInstallation[] {
  return input.installations
    .filter((installation) => installation.enabled)
    .filter((installation) => roleAllowed(installation.allowed_roles, input.callerTenantRoles))
    .map(projectInstallation);
}

/**
 * EXECUTION view — what <RuntimeSlot /> may mount and the action router may
 * execute right now: provider-visible AND declared by a visible installation.
 */
export function filterRuntimeManifest(input: RuntimeManifestInput): RuntimeManifest {
  const installations = visibleInstallations(input);
  const declared = new Set<string>();
  for (const installation of installations) {
    for (const target of [...installation.declaredSlots, ...installation.declaredActions]) declared.add(target);
  }

  const hooks = input.hookRows
    .filter((row) => row.status === 'wired')
    .filter((row) => (row.runtime_tiers ?? []).some((tier) => RUNTIME_TIERS.includes(tier)))
    .filter((row) => isProviderVisible(row.provider, input.enabledProviders))
    .filter((row) => row.provider === 'core' || declared.has(row.target))
    .map(projectHook);

  return { hooks, installations };
}

/**
 * BUILDER DISCOVERY view — what the MCP coding agent may author manifests
 * for: every wired runtime-tier target of a visible provider, WITHOUT the
 * installation/declaration requirement (fixes the discovery chicken-and-egg),
 * plus the core Tier 1 block registry schemas.
 */
export function buildBuilderDiscovery(input: RuntimeManifestInput): BuilderDiscovery {
  const installations = visibleInstallations(input);

  const hooks = input.hookRows
    .filter((row) => row.status === 'wired')
    .filter((row) => (row.runtime_tiers ?? []).some((tier) => RUNTIME_TIERS.includes(tier)))
    .filter((row) => isProviderVisible(row.provider, input.enabledProviders))
    .map(projectHook);

  return {
    hooks,
    installations,
    blocks: RUNTIME_BLOCK_REGISTRY.map((block) => ({
      type: block.type,
      label: block.label,
      propsSchema: block.propsSchema as unknown as Record<string, unknown>,
    })),
  };
}
