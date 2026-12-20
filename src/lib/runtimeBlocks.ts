/**
 * Core Tier 1 block registry (specs/plans/hook-registry-runtime-tiers.md §4).
 *
 * The declarative UI primitives runtime plugins may mount inside a
 * <RuntimeSlot />. Each block carries a strict props schema — the guardrail
 * engine validates (and whitelists) every block's props against it before
 * rendering, so a mis-configured installation can never inject unexpected
 * content. Fail-closed: invalid blocks are skipped, never rendered loosely.
 */

export interface RuntimeBlockPropsSchema {
  type: 'object';
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: false;
}

export interface RuntimeBlockDefinition {
  type: string;
  /** German label for admin surfaces. */
  label: string;
  propsSchema: RuntimeBlockPropsSchema;
}

export const RUNTIME_BLOCK_REGISTRY: RuntimeBlockDefinition[] = [
  {
    type: 'kpi_card',
    label: 'KPI-Karte',
    propsSchema: {
      type: 'object',
      properties: {
        label: { type: 'string', minLength: 1, maxLength: 120 },
        value: { type: ['string', 'number'], maxLength: 60 },
        hint: { type: 'string', maxLength: 200 },
      },
      required: ['label', 'value'],
      additionalProperties: false,
    },
  },
  {
    type: 'data_table',
    label: 'Datentabelle',
    propsSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', maxLength: 120 },
        columns: {
          type: 'array',
          maxItems: 12,
          items: {
            type: 'object',
            properties: {
              key: { type: 'string', minLength: 1, maxLength: 60 },
              label: { type: 'string', minLength: 1, maxLength: 80 },
            },
            required: ['key', 'label'],
            additionalProperties: false,
          },
        },
        rows: {
          type: 'array',
          maxItems: 100,
          items: { type: 'object' },
        },
      },
      required: ['columns', 'rows'],
      additionalProperties: false,
    },
  },
  {
    type: 'chart',
    label: 'Diagramm',
    propsSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', maxLength: 120 },
        series: {
          type: 'array',
          maxItems: 24,
          items: {
            type: 'object',
            properties: {
              label: { type: 'string', minLength: 1, maxLength: 80 },
              value: { type: 'number' },
            },
            required: ['label', 'value'],
            additionalProperties: false,
          },
        },
      },
      required: ['series'],
      additionalProperties: false,
    },
  },
  {
    type: 'schema_form',
    label: 'Schema-Formular',
    propsSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', maxLength: 120 },
        action_target: { type: 'string', minLength: 1, maxLength: 150 },
        submit_label: { type: 'string', maxLength: 60 },
        fields: {
          type: 'array',
          maxItems: 20,
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', minLength: 1, maxLength: 60 },
              label: { type: 'string', minLength: 1, maxLength: 120 },
              type: { type: 'string', enum: ['string', 'number', 'boolean'] },
              required: { type: 'boolean' },
            },
            required: ['name', 'label', 'type'],
            additionalProperties: false,
          },
        },
      },
      required: ['title', 'action_target', 'fields'],
      additionalProperties: false,
    },
  },
];

export function getRuntimeBlock(type: string): RuntimeBlockDefinition | null {
  return RUNTIME_BLOCK_REGISTRY.find((block) => block.type === type) ?? null;
}
