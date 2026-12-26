export type BindingKind = 'sql' | 'kv' | 'blob' | 'secret' | 'http_service' | 'domain';
export type BindingStatus = 'pending' | 'ready' | 'degraded' | 'auth_error' | 'detached' | 'error';
export type LiveBindingStatus = Exclude<BindingStatus, 'detached'>;
export type ProviderHealthStatus = 'unknown' | 'active' | 'unconfigured' | 'auth_error' | 'degraded';

export const BINDING_KINDS: readonly BindingKind[] = ['sql', 'kv', 'blob', 'secret', 'http_service', 'domain'];
