import { BINDING_KINDS } from './bindingTypes.ts';
import type { BindingProvider, RegisteredBindingProvider } from './bindingHooks.ts';

const PROVIDER_KEY_RE = /^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9_.-]*$/;
const REQUIRED_METHODS = [
  'checkHealth',
  'describeBindings',
  'beginVerification',
  'verifyBinding',
  'resolveForDeploy',
] as const;

/** Lightweight validation with no generated-registry runtime imports. */
export function validateBindingProvider(
  candidate: unknown,
  pluginId: string,
): { provider?: RegisteredBindingProvider; errors: string[] } {
  const errors: string[] = [];
  if (!candidate || typeof candidate !== 'object') {
    return { errors: [`${pluginId}: provider contribution is not an object`] };
  }
  const raw = candidate as Partial<BindingProvider<Record<string, unknown>>>;
  const providerKey = typeof raw.providerKey === 'string' ? raw.providerKey : '';
  const expectedPrefix = pluginId === 'core' ? 'core.' : `${pluginId}.`;
  if (!PROVIDER_KEY_RE.test(providerKey) || !providerKey.startsWith(expectedPrefix)) {
    errors.push(`${pluginId}: providerKey '${providerKey}' must be namespaced as '${expectedPrefix}*'`);
  }
  if (typeof raw.displayName !== 'string' || raw.displayName.trim() === '') {
    errors.push(`${providerKey || pluginId}: displayName is required`);
  }
  if (!Array.isArray(raw.supportedKinds) || raw.supportedKinds.length === 0
    || raw.supportedKinds.some((kind) => !BINDING_KINDS.includes(kind))) {
    errors.push(`${providerKey || pluginId}: supportedKinds is empty or invalid`);
  }
  if (!raw.configSchema || typeof raw.configSchema.parse !== 'function') {
    errors.push(`${providerKey || pluginId}: configSchema must be a Zod schema`);
  }
  if (raw.resourceIdSchema && typeof raw.resourceIdSchema.parse !== 'function') {
    errors.push(`${providerKey || pluginId}: resourceIdSchema must be a Zod schema`);
  }
  if (raw.resourceSharing && !['shared', 'exclusive'].includes(raw.resourceSharing)) {
    errors.push(`${providerKey || pluginId}: invalid resourceSharing`);
  }
  for (const method of REQUIRED_METHODS) {
    if (typeof raw[method] !== 'function') {
      errors.push(`${providerKey || pluginId}: missing required method ${method}()`);
    }
  }
  for (const method of ['getInventorySummary', 'recover', 'resolveSecretsForDeploy', 'deleteExternalResource', 'describeProjectLifecycle', 'finalizeProjectResource', 'compileArtifacts'] as const) {
    if (raw[method] !== undefined && typeof raw[method] !== 'function') {
      errors.push(`${providerKey || pluginId}: ${method} must be a function when provided`);
    }
  }
  if (errors.length > 0) return { errors };

  return {
    provider: {
      ...(raw as BindingProvider<Record<string, unknown>>),
      pluginId,
      ownership: pluginId === 'core' ? 'core' : 'plugin',
      resourceSharing: raw.resourceSharing ?? 'shared',
    },
    errors: [],
  };
}
