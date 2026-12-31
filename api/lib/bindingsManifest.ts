import type { ProjectBindingRow } from './bindingHooks.ts';
import type { SpecyBindingsManifest } from './bindingValidation.ts';

/** Builds the compile-time default from current, non-detached project rows. */
export function defaultBindingsManifest(rows: ProjectBindingRow[]): SpecyBindingsManifest {
  return {
    version: 1,
    bindings: Object.fromEntries(rows
      .filter((row) => row.status !== 'detached')
      .map((row) => [row.handle, { kind: row.kind, providerKey: row.provider_key }])),
  };
}
