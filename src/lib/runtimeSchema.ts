/**
 * Runtime contract enforcement helpers (specs/plans/hook-registry-runtime-tiers.md §4).
 *
 * Pure functions — no React, no fetches — so the whitelisting semantics are
 * unit-testable and shared between the RuntimeSlot guardrail engine and tests.
 */

/**
 * Explicit context whitelisting: strips ANY value down to exactly the fields
 * declared in the slot's JSON Schema contract (recursively — undeclared
 * properties of nested objects are dropped too). Even if a developer passes a
 * broad React state object to <RuntimeSlot>, extra fields never reach a
 * Tier 1 block or the Tier 2 postMessage bridge.
 *
 * Fail-closed: without a schema (or without declared `properties`), an empty
 * object is passed on — a runtime surface never receives uncontracted data.
 */
export function whitelistContextAgainstSchema(
  context: unknown,
  schema: unknown,
  depth = 0,
): Record<string, unknown> {
  const MAX_DEPTH = 12;
  if (depth > MAX_DEPTH) return {};
  if (!context || typeof context !== 'object' || Array.isArray(context)) return {};
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return {};

  const node = schema as Record<string, unknown>;
  const properties = (node.properties ?? null) as Record<string, unknown> | null;
  if (!properties) return {};

  const source = context as Record<string, unknown>;
  const result: Record<string, unknown> = {};

  for (const [key, propertySchema] of Object.entries(properties)) {
    if (!(key in source)) continue;
    const value = source[key];

    const propertyNode = (propertySchema ?? {}) as Record<string, unknown>;
    const propertyType = typeof propertyNode.type === 'string' ? propertyNode.type : null;

    if (propertyType === 'object' || (propertyType === null && value && typeof value === 'object' && !Array.isArray(value))) {
      result[key] = whitelistContextAgainstSchema(value, propertySchema, depth + 1);
      continue;
    }

    if (propertyType === 'array' && Array.isArray(value)) {
      const items = propertyNode.items;
      result[key] = items
        ? value.map((item) =>
            item && typeof item === 'object' && !Array.isArray(item)
              ? whitelistContextAgainstSchema(item, items, depth + 1)
              : item,
          )
        : value;
      continue;
    }

    // Primitives pass through — schema validators still gate them downstream.
    result[key] = value;
  }

  return result;
}
