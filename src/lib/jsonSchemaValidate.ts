/**
 * JSON Schema validation — documented subset, shared by the API runtime
 * action router and the frontend runtime block registry so both surfaces
 * enforce identical semantics (single implementation, no drift).
 *
 * Supported keywords: type (string or array), enum, required, properties,
 * additionalProperties:false, items, min/max, minLength/maxLength,
 * minItems/maxItems. Unsupported keywords are ignored; unknown TYPES fail
 * closed.
 */

export interface SchemaValidationIssue {
  path: string;
  message: string;
}

const SCHEMA_TYPES: Record<string, (value: unknown) => boolean> = {
  string: (v) => typeof v === 'string',
  number: (v) => typeof v === 'number' && Number.isFinite(v),
  integer: (v) => typeof v === 'number' && Number.isInteger(v),
  boolean: (v) => typeof v === 'boolean',
  object: (v) => v !== null && typeof v === 'object' && !Array.isArray(v),
  array: (v) => Array.isArray(v),
  null: (v) => v === null,
};

function typeMatches(typeNames: string[], value: unknown): boolean {
  return typeNames.some((name) => SCHEMA_TYPES[name]?.(value) ?? false);
}

export function validateAgainstSchema(value: unknown, schema: unknown, path = '$'): SchemaValidationIssue[] {
  const issues: SchemaValidationIssue[] = [];
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    // No usable schema fragment — fail closed for runtime input.
    return [{ path, message: 'invalid schema fragment' }];
  }
  const node = schema as Record<string, unknown>;

  if (typeof node.type === 'string') {
    if (!(node.type in SCHEMA_TYPES)) {
      return [{ path, message: `unsupported schema type '${node.type}'` }];
    }
    if (!SCHEMA_TYPES[node.type](value)) {
      return [{ path, message: `expected ${node.type}` }];
    }
  } else if (Array.isArray(node.type)) {
    const names = node.type.filter((t): t is string => typeof t === 'string');
    if (names.length === 0 || names.some((name) => !(name in SCHEMA_TYPES))) {
      return [{ path, message: 'unsupported schema type list' }];
    }
    if (!typeMatches(names, value)) {
      return [{ path, message: `expected one of ${names.join(' | ')}` }];
    }
  }

  if (Array.isArray(node.enum) && node.enum.length > 0 && !node.enum.some((option) => JSON.stringify(option) === JSON.stringify(value))) {
    issues.push({ path, message: 'value not in enum' });
    return issues;
  }

  if (typeof value === 'string') {
    if (typeof node.minLength === 'number' && value.length < node.minLength) {
      issues.push({ path, message: `shorter than minLength ${node.minLength}` });
    }
    if (typeof node.maxLength === 'number' && value.length > node.maxLength) {
      issues.push({ path, message: `longer than maxLength ${node.maxLength}` });
    }
  }

  if (typeof value === 'number') {
    if (typeof node.minimum === 'number' && value < node.minimum) issues.push({ path, message: `below minimum ${node.minimum}` });
    if (typeof node.maximum === 'number' && value > node.maximum) issues.push({ path, message: `above maximum ${node.maximum}` });
  }

  if (Array.isArray(value)) {
    if (typeof node.minItems === 'number' && value.length < node.minItems) issues.push({ path, message: `fewer than minItems ${node.minItems}` });
    if (typeof node.maxItems === 'number' && value.length > node.maxItems) issues.push({ path, message: `more than maxItems ${node.maxItems}` });
    if (node.items) {
      value.forEach((item, index) => issues.push(...validateAgainstSchema(item, node.items, `${path}[${index}]`)));
    }
    return issues;
  }

  if (value !== null && typeof value === 'object') {
    const properties = (node.properties ?? null) as Record<string, unknown> | null;
    const required = Array.isArray(node.required) ? (node.required as string[]) : [];

    for (const key of required) {
      if (!(key in (value as Record<string, unknown>))) {
        issues.push({ path: `${path}.${key}`, message: 'missing required property' });
      }
    }

    if (properties) {
      for (const [key, propertySchema] of Object.entries(properties)) {
        if (key in (value as Record<string, unknown>)) {
          issues.push(...validateAgainstSchema((value as Record<string, unknown>)[key], propertySchema, `${path}.${key}`));
        }
      }
    }

    // additionalProperties: false — undeclared keys are rejected outright.
    if (node.additionalProperties === false && properties) {
      for (const key of Object.keys(value as Record<string, unknown>)) {
        if (!(key in properties)) {
          issues.push({ path: `${path}.${key}`, message: 'additional property not allowed' });
        }
      }
    }
  }

  return issues;
}
