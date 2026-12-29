/**
 * Dependency-free hook identity shared by Core and provider modules.
 * Keeping this constant outside deployTargetHooks.ts avoids a generated-registry
 * circular import during module evaluation.
 */
export const DEPLOY_TARGETS_HOOK = 'bindings.deployTargets';
