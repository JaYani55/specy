/**
 * Runtime action guards (specs/plans/hook-registry-runtime-tiers.md §4).
 *
 * Pure, dependency-free enforcement logic for the runtime action router —
 * every boundary the spec demands is implemented here so it can be
 * unit-tested without a database:
 *
 *   - root-scope check (sub_tenant_id == null, K9),
 *   - manifest allowlisting (least privilege),
 *   - namespace ownership for runtime calls,
 *   - JSON Schema input validation (documented subset),
 *   - entitlement gate (K10, fail-closed),
 *   - daily quota evaluation.
 *
 * Fail-closed doctrine: every check that cannot be evaluated DENIES.
 */

export interface RuntimeActionCallerRef {
  userId: string | null;
  tenantId: string | null;
  subTenantId: string | null;
  tenantRoles: string[];
  /** Entitlement markers from the verified session (empty when absent). */
  entitlements: string[];
}

export interface RuntimeInstallationRef {
  id: string;
  tenant_id: string;
  /** The runtime plugin's own tenant-scoped identity (NOT a provider). */
  plugin_slug: string;
  enabled: boolean;
  allowed_roles: string[];
  manifest: {
    declared_slots?: string[];
    declared_actions?: string[];
    slot_config?: Record<string, unknown>;
  } | null;
  daily_action_quota: number | null;
}

export interface RuntimeHookContractRef {
  target: string;
  provider: string;
  status: string;
  runtime_tiers: string[] | null;
  contract_schema: Record<string, unknown> | null;
  required_entitlement: string | null;
}

const RUNTIME_ACTION_TIERS = ['tier1_action', 'tier2_bridge'];

/**
 * Root scope (K9): runtime actions are only available to root-scoped
 * console sessions — a sub-workspace identity can never invoke them.
 */
export function isRootScope(caller: Pick<RuntimeActionCallerRef, 'subTenantId'>): boolean {
  return caller.subTenantId === null;
}

/**
 * Roles gate: an empty allowed_roles list admits every workspace member;
 * otherwise the caller must hold at least one of the listed roles.
 */
export function passesAllowedRoles(callerRoles: string[], allowedRoles: string[]): boolean {
  if (!allowedRoles || allowedRoles.length === 0) return true;
  return allowedRoles.some((role) => callerRoles.includes(role));
}

/**
 * Manifest allowlisting (least privilege): the target must be declared in the
 * installation's own approved manifest — being enabled for a provider does
 * NOT grant access to every build-time hook of that provider.
 */
export function isDeclaredAction(installation: RuntimeInstallationRef, target: string): boolean {
  return (installation.manifest?.declared_actions ?? []).includes(target);
}

/**
 * Provider visibility at runtime: the TARGET's provider (from the
 * public.core_hooks registry) must be core or a build-time plugin enabled for
 * the tenant. An installation may mix providers — visibility is evaluated per
 * target, never bound to the installation row.
 */
export function isProviderVisibleForTenant(provider: string, enabledProviders: string[]): boolean {
  return provider === 'core' || enabledProviders.includes(provider);
}

/**
 * The hook contract must exist, be wired, and actually be runtime-exposed as
 * an action tier. Everything else fails closed (404 semantics upstream).
 */
export function isInvokableActionContract(contract: RuntimeHookContractRef | null | undefined): boolean {
  if (!contract) return false;
  if (contract.status !== 'wired') return false;
  return RUNTIME_ACTION_TIERS.some((tier) => (contract.runtime_tiers ?? []).includes(tier));
}

/**
 * Entitlement gate (K10, fail-closed): when a hook declares
 * `required_entitlement`, the caller's verified session must carry it in the
 * `entitlements` claim. Sessions without the claim (legacy or not yet
 * entitled) are denied — the gate never "grants by default".
 */
export function hasEntitlement(caller: RuntimeActionCallerRef, requiredEntitlement: string | null): boolean {
  if (!requiredEntitlement) return true;
  return caller.entitlements.includes(requiredEntitlement);
}

/**
 * Daily quota: null quota = unlimited; otherwise the number of actions
 * already logged today must stay below the quota.
 */
export function isWithinDailyQuota(dailyActionQuota: number | null, actionsLoggedToday: number): boolean {
  if (dailyActionQuota === null || dailyActionQuota === undefined) return true;
  return actionsLoggedToday < dailyActionQuota;
}

// ─── JSON Schema input validation ───────────────────────────────────────────
// The documented-subset validator lives in src/lib/jsonSchemaValidate.ts so
// the frontend block registry validates with the exact same semantics — one
// implementation, no drift between API and UI enforcement.

import { validateAgainstSchema } from '../../src/lib/jsonSchemaValidate.ts';

export { validateAgainstSchema, type SchemaValidationIssue } from '../../src/lib/jsonSchemaValidate.ts';

/**
 * Guard chain for a runtime action call. Returns an error code + HTTP status
 * on the first failed boundary, or null when every gate passes.
 */
export interface RuntimeActionGuardInput {
  caller: RuntimeActionCallerRef;
  installation: RuntimeInstallationRef | null;
  contract: RuntimeHookContractRef | null;
  target: string;
  input: unknown;
  actionsLoggedToday: number;
  /** Whether the target's provider is visible to the caller's tenant. */
  providerEnabledForTenant: boolean;
}

export interface RuntimeActionGuardFailure {
  code: string;
  status: number;
  message: string;
}

export function evaluateRuntimeActionGuards(guard: RuntimeActionGuardInput): RuntimeActionGuardFailure | null {
  // 1. Root scope (K9).
  if (!isRootScope(guard.caller)) {
    return { code: 'sub_scope_forbidden', status: 403, message: 'Runtime actions require a root-scoped session.' };
  }
  // 2. Installation exists, belongs to the caller's tenant and is enabled —
  //    anything else is 404 (fail-closed: disabled providers "vanish").
  if (!guard.installation) {
    return { code: 'installation_not_found', status: 404, message: 'Runtime plugin installation not found.' };
  }
  if (!guard.installation.enabled) {
    return { code: 'installation_not_found', status: 404, message: 'Runtime plugin installation not found.' };
  }
  if (guard.caller.tenantId === null || guard.installation.tenant_id !== guard.caller.tenantId) {
    return { code: 'installation_not_found', status: 404, message: 'Runtime plugin installation not found.' };
  }
  // 3. Role gate.
  if (!passesAllowedRoles(guard.caller.tenantRoles, guard.installation.allowed_roles)) {
    return { code: 'role_denied', status: 403, message: 'Insufficient workspace role for this runtime plugin.' };
  }
  // 4. Manifest allowlist (least privilege): the installation must declare
  //    the target — installations MAY mix providers.
  if (!isDeclaredAction(guard.installation, guard.target)) {
    return { code: 'target_not_declared', status: 404, message: 'Action target not declared for this installation.' };
  }
  // 5. Hook contract: exists, wired, runtime action tier.
  const contract = guard.contract;
  if (!contract || !isInvokableActionContract(contract)) {
    return { code: 'target_not_found', status: 404, message: 'Action target is not a runtime-exposed action.' };
  }
  // 5b. Provider visibility: the TARGET's provider must be core or an
  //     enabled build-time plugin for the tenant (fail-closed → vanish).
  if (!guard.providerEnabledForTenant) {
    return { code: 'target_not_found', status: 404, message: 'Action target is not available for this workspace.' };
  }
  // 6. Entitlement gate (K10).
  if (!hasEntitlement(guard.caller, contract.required_entitlement)) {
    return { code: 'entitlement_required', status: 403, message: `This action requires the '${contract.required_entitlement}' entitlement.` };
  }
  // 7. Input contract validation.
  if (contract.contract_schema) {
    const issues = validateAgainstSchema(guard.input, contract.contract_schema);
    if (issues.length > 0) {
      return {
        code: 'invalid_input',
        status: 400,
        message: `Input does not satisfy the action contract: ${issues.map((i) => `${i.path} ${i.message}`).join('; ')}`,
      };
    }
  }
  // 8. Per-installation daily quota.
  if (!isWithinDailyQuota(guard.installation.daily_action_quota, guard.actionsLoggedToday)) {
    return { code: 'quota_exhausted', status: 429, message: 'Daily action quota exhausted for this runtime plugin.' };
  }
  return null;
}
