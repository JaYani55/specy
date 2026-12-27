/**
 * Merge generated install state with the dependency declarations in current
 * workspace manifests. Manifest entries win so a plugin dependency added in
 * plugin.json survives predev/prebuild even before the installer refreshes
 * gitignored plugin-deps.json.
 */
export function collectPluginDependencies(pluginDeps, plugins) {
  const merged = {};

  const assign = (dependencies) => {
    if (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies)) return;
    for (const [name, version] of Object.entries(dependencies)) {
      if (typeof name === 'string' && name.length > 0 && typeof version === 'string' && version.length > 0) {
        merged[name] = version;
      }
    }
  };

  if (pluginDeps && typeof pluginDeps === 'object' && !Array.isArray(pluginDeps)) {
    for (const dependencies of Object.values(pluginDeps)) assign(dependencies);
  }
  for (const plugin of plugins ?? []) {
    assign(plugin?.manifest?.required_npm_dependencies);
  }
  return merged;
}

/** Return only packages not already provided by Core or another plugin. */
export function selectMissingPluginDependencies(dependencies, isPresent) {
  return Object.entries(dependencies).filter(([name]) => !isPresent(name));
}
