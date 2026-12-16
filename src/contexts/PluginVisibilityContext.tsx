import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useAuth } from './AuthContext';
import { fetchPluginVisibility, type PluginVisibilityMap } from '@/services/pluginVisibilityService';

interface PluginVisibilityContextValue {
  overrides: PluginVisibilityMap;
  loading: boolean;
  /** Re-fetches after a super-admin edit (or external change). */
  reload: () => Promise<void>;
}

const PluginVisibilityContext = createContext<PluginVisibilityContextValue | undefined>(undefined);

/**
 * Per-plugin role-visibility overrides (Chunk 1.7 §2.7/D43): super-admin-
 * managed `plugins.required_roles`, consumed by `isPluginAccessible` so the
 * operator can hide/show plugins per `user_roles` without plugin source
 * changes. Fail-open ({} = plugin-declared baselines) when the registry is
 * unavailable.
 */
export function PluginVisibilityProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const [overrides, setOverrides] = useState<PluginVisibilityMap>({});
  const [loading, setLoading] = useState(true);

  const load = async () => {
    setLoading(true);
    try {
      setOverrides(await fetchPluginVisibility());
    } catch {
      setOverrides({});
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!user) {
      setOverrides({});
      setLoading(false);
      return;
    }
    void load();
  }, [user?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const value = useMemo<PluginVisibilityContextValue>(() => ({
    overrides,
    loading,
    reload: load,
  }), [overrides, loading]);

  return <PluginVisibilityContext.Provider value={value}>{children}</PluginVisibilityContext.Provider>;
}

export function usePluginVisibility(): PluginVisibilityContextValue {
  const context = useContext(PluginVisibilityContext);
  if (!context) throw new Error('usePluginVisibility must be used within PluginVisibilityProvider');
  return context;
}
