import { getRegisteredApiPluginHooks } from '../plugin-hooks.ts';
import type { VerifiedAuthSession } from './auth.ts';
import type { Env } from './supabase.ts';
import { BindingValidationError } from './bindingValidation.ts';
import {
  STORAGE_MOUNT_RESOLVE_HOOK,
  type TenantStorageMountOperation,
  type TenantStorageMountResolveContext,
  asStorageMountLabel,
} from './tenantStorageHooks.ts';

export { asStorageMountLabel } from './tenantStorageHooks.ts';
export type { ResolvedStorageMountLabel } from './tenantStorageHooks.ts';

/** Fail-closed provider mount resolution; unhandled external mounts stay denied. */
export async function resolveTenantStorageMount(
  env: Env,
  auth: VerifiedAuthSession,
  input: {
    sourceMountId: string;
    operation: TenantStorageMountOperation;
    objectKey?: string;
  },
): Promise<unknown> {
  const hooks = getRegisteredApiPluginHooks()
    .filter((hook) => hook.target === STORAGE_MOUNT_RESOLVE_HOOK)
    .sort((left, right) => (left.order ?? 100) - (right.order ?? 100))
    .slice(0, 20);
  for (const hook of hooks) {
    const context: TenantStorageMountResolveContext = {
      env,
      auth,
      sourceMountId: input.sourceMountId,
      operation: input.operation,
      ...(input.objectKey ? { objectKey: input.objectKey } : {}),
      handled: false,
    };
    let returned: unknown;
    try {
      returned = await hook.handler(context);
    } catch {
      throw new BindingValidationError('Speicher-Mount konnte nicht aufgelöst werden.', 502, 'storage_mount_resolution_failed');
    }
    const result = (returned ?? context) as TenantStorageMountResolveContext;
    if (result.handled === true) return result.result;
  }
  return undefined;
}

