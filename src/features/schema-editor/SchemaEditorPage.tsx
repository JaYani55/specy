import React, { useEffect, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { ArrowLeft, Plus, Trash2, Loader2, Eye, Save, ChevronDown, ChevronUp, FileJson, AlertTriangle, CheckCircle2, Info, Upload, Layers } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import { Separator } from '@/components/ui/separator';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Checkbox } from '@/components/ui/checkbox';
import { Badge } from '@/components/ui/badge';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import {
  createSchema,
  createSchemaTemplate,
  getSchemaTemplates,
  updateSchema,
  getSchema,
  startSchemaRegistration,
  saveSchemaFrontendTargets,
} from '@/services/pageService';
import { getSchemaSpecBundle, getSpecs, updateSchemaSpecAttachments } from '@/services/specService';
import {
  DEFAULT_SCHEMA_INTEGRATION_REQUIREMENTS,
  type SchemaFieldDefinition,
  type PageSchema,
  type PageSchemaTemplate,
  type SchemaTemplateDefinition,
  type SchemaIntegrationRequirements,
  type SchemaFrontendTargetInput,
  type SchemaFrontendTargetKind,
} from '@/types/pagebuilder';
import type { SchemaSpecBundle, SpecRecord } from '@/types/specs';
import { useTheme } from '@/contexts/ThemeContext';
import { useActiveWorkspace } from '@/contexts/ActiveWorkspaceContext';
import { useAuth } from '@/contexts/AuthContext';
import { getTenantOptions, pickInitialTenantId, type TenantOption } from '@/services/tenantService';
import { toast } from 'sonner';
import { SCHEMA_TEMPLATES, type SchemaTemplate } from '@/config/schemaTemplates';
import { normalizeSchemaIntegrationRequirements } from '@/utils/schemaRouting';
import { getSchemaConsolePath } from '@/utils/schemaPaths';
import WhoCanViewPanel from '@/components/visibility/WhoCanViewPanel';

const FIELD_TYPES = ['string', 'number', 'boolean', 'array', 'object', 'ContentBlock[]', 'CodeBlock[]', 'media'] as const;

type SchemaEntityKindValue = 'page' | 'service-product' | 'event';

const entityKindLabel = (kind: SchemaEntityKindValue, language: string): string => {
  if (kind === 'event' || kind === 'service-product') return language === 'en' ? 'Catalogue schema' : 'Katalogschema';
  return language === 'en' ? 'Page schema' : 'Seitenschema';
};
const VALID_SCHEMA_TYPES = new Set<string>(FIELD_TYPES);

const toStoredTemplateDefinition = (template: PageSchemaTemplate): SchemaTemplateDefinition => ({
  id: template.id,
  slug: template.slug,
  name: template.name,
  nameDe: template.name,
  description: template.description || '',
  descriptionDe: template.description || '',
  icon: template.icon || '🧩',
  schema: template.schema,
  llm_instructions: template.llm_instructions || undefined,
  source: 'stored',
  external_source_url: template.external_source_url,
});

const mergeTemplates = (
  bundled: SchemaTemplateDefinition[],
  stored: SchemaTemplateDefinition[],
): SchemaTemplateDefinition[] => {
  const merged = new Map<string, SchemaTemplateDefinition>();

  for (const template of bundled) {
    merged.set(template.slug, template);
  }

  for (const template of stored) {
    merged.set(template.slug, template);
  }

  return [...merged.values()];
};

interface EditorSchemaFieldDefinition extends Omit<SchemaFieldDefinition, 'properties' | 'items'> {
  editorId: string;
  /** Original field definition retained so unsupported developer metadata survives visual edits. */
  rawAttributes?: Record<string, unknown>;
  properties?: EditorSchemaFieldDefinition[];
  items?: EditorSchemaFieldDefinition;
}

const createEditorFieldId = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `schema-field-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
};

const emptyField = (): EditorSchemaFieldDefinition => ({
  editorId: createEditorFieldId(),
  name: '',
  type: 'string',
  description: '',
  placeholder: '',
  meta_description: '',
  required: false,
});

const defaultCodeBlockItemsField = (): EditorSchemaFieldDefinition => ({
  editorId: createEditorFieldId(),
  name: 'item',
  type: 'object',
  required: false,
  properties: [
    {
      editorId: createEditorFieldId(),
      name: 'label',
      type: 'string',
      description: 'Optional display label for this code variant.',
      placeholder: 'e.g. React Hook',
      meta_description: 'Short label describing this code variant or implementation style.',
      required: false,
    },
    {
      editorId: createEditorFieldId(),
      name: 'language',
      type: 'string',
      description: 'Programming language used for syntax highlighting.',
      placeholder: 'e.g. typescript',
      meta_description: 'Syntax highlighting token used by the frontend renderer. Prefer canonical identifiers like typescript, javascript, python, or bash.',
      required: true,
    },
    {
      editorId: createEditorFieldId(),
      name: 'pattern',
      type: 'string',
      description: 'Optional implementation pattern or style.',
      placeholder: 'e.g. async server action',
      meta_description: 'Optional label describing the implementation pattern, framework convention, or architectural style used by this code example.',
      required: false,
    },
    {
      editorId: createEditorFieldId(),
      name: 'frameworks',
      type: 'array',
      description: 'Optional framework tags for filtering or variant selection.',
      meta_description: 'Optional list of frameworks or runtimes this snippet applies to. When enum options are provided, the Page Builder renders this as a multi-select control.',
      required: false,
      items: {
        editorId: createEditorFieldId(),
        name: 'item',
        type: 'string',
        description: 'Framework or runtime name.',
        placeholder: 'e.g. nextjs',
        meta_description: 'One framework or runtime tag such as react, nextjs, hono, express, or node.',
        required: false,
      },
    },
    {
      editorId: createEditorFieldId(),
      name: 'code',
      type: 'string',
      description: 'Source code for this variant.',
      placeholder: 'Paste code here...',
      meta_description: 'The full code snippet. Preserve indentation and exact syntax. This field is typically rendered in a monospace code editor or code block preview.',
      required: true,
    },
  ],
});

interface SchemaJsonParseResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  fields: EditorSchemaFieldDefinition[];
  normalizedSchema: Record<string, unknown> | null;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
};

const validateOptionalString = (
  value: unknown,
  path: string,
  label: string,
  errors: string[],
): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    errors.push(`${path}.${label} must be a string.`);
    return undefined;
  }
  return value;
};

const validateOptionalBoolean = (
  value: unknown,
  path: string,
  label: string,
  errors: string[],
): boolean | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    errors.push(`${path}.${label} must be true or false.`);
    return undefined;
  }
  return value;
};

const parseSchemaFieldEntry = (
  fieldName: string,
  value: unknown,
  path: string,
): { field: EditorSchemaFieldDefinition | null; errors: string[]; warnings: string[] } => {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!fieldName.trim()) {
    errors.push(`${path} field name must not be empty.`);
    return { field: null, errors, warnings };
  }

  if (!isPlainObject(value)) {
    errors.push(`${path} must be an object with at least a valid type.`);
    return { field: null, errors, warnings };
  }

  const rawType = value.type;
  if (typeof rawType !== 'string' || rawType.trim() === '') {
    errors.push(`${path}.type is required and must be a string.`);
    return { field: null, errors, warnings };
  }

  let normalizedType = rawType;
  if (rawType === 'string[]') {
    normalizedType = 'array';
    warnings.push(`${path}.type "string[]" was normalized to "array" with string items.`);
  }

  if (!VALID_SCHEMA_TYPES.has(normalizedType)) {
    errors.push(
      `${path}.type must be one of: ${Array.from(VALID_SCHEMA_TYPES).join(', ')}. Received: ${rawType}.`
    );
    return { field: null, errors, warnings };
  }

  const field: EditorSchemaFieldDefinition = {
    editorId: createEditorFieldId(),
    name: fieldName,
    rawAttributes: { ...value },
    type: normalizedType as SchemaFieldDefinition['type'],
    description: validateOptionalString(value.description, path, 'description', errors),
    placeholder: validateOptionalString(value.placeholder, path, 'placeholder', errors),
    meta_description: validateOptionalString(value.meta_description, path, 'meta_description', errors),
    required: validateOptionalBoolean(value.required, path, 'required', errors) ?? false,
    nullable: validateOptionalBoolean(value.nullable, path, 'nullable', errors) ?? false,
  };

  if (value.enum !== undefined) {
    if (!Array.isArray(value.enum) || value.enum.some((entry) => typeof entry !== 'string')) {
      errors.push(`${path}.enum must be an array of strings.`);
    } else if (field.type !== 'string' && field.type !== 'media') {
      errors.push(`${path}.enum is only supported for string or media fields.`);
    } else {
      field.enum = value.enum;
    }
  }

  if (field.type === 'object') {
    if (value.properties === undefined) {
      field.properties = [];
    } else if (!isPlainObject(value.properties)) {
      errors.push(`${path}.properties must be an object whose keys are nested field names.`);
    } else {
      const nestedFields: EditorSchemaFieldDefinition[] = [];
      for (const [nestedName, nestedValue] of Object.entries(value.properties)) {
        const nestedResult = parseSchemaFieldEntry(nestedName, nestedValue, `${path}.properties.${nestedName}`);
        errors.push(...nestedResult.errors);
        warnings.push(...nestedResult.warnings);
        if (nestedResult.field) {
          nestedFields.push(nestedResult.field);
        }
      }
      field.properties = nestedFields;
    }
  } else if (value.properties !== undefined) {
    errors.push(`${path}.properties is only allowed for object fields.`);
  }

  if (field.type === 'array') {
    if (rawType === 'string[]') {
      field.items = {
        editorId: createEditorFieldId(),
        name: 'item',
        type: 'string',
        description: '',
        placeholder: '',
        meta_description: '',
        required: false,
      };
    } else if (value.items === undefined) {
      errors.push(`${path}.items is required for array fields.`);
    } else {
      const itemResult = parseSchemaFieldEntry('item', value.items, `${path}.items`);
      errors.push(...itemResult.errors);
      warnings.push(...itemResult.warnings);
      if (itemResult.field) {
        field.items = itemResult.field;
      }
    }
  } else if (field.type === 'CodeBlock[]') {
    if (value.items === undefined) {
      field.items = defaultCodeBlockItemsField();
    } else {
      const itemResult = parseSchemaFieldEntry('item', value.items, `${path}.items`);
      errors.push(...itemResult.errors);
      warnings.push(...itemResult.warnings);
      if (itemResult.field) {
        field.items = itemResult.field;
      }
    }
  } else if (value.items !== undefined) {
    errors.push(`${path}.items is only allowed for array fields.`);
  }

  return { field, errors, warnings };
};

const parseSchemaJsonDefinition = (raw: string): SchemaJsonParseResult => {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      valid: false,
      errors: [],
      warnings: [],
      fields: [],
      normalizedSchema: null,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    return {
      valid: false,
      errors: [error instanceof Error ? error.message : 'Invalid JSON.'],
      warnings: [],
      fields: [],
      normalizedSchema: null,
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      valid: false,
      errors: ['The schema definition must be a JSON object at the root.'],
      warnings: [],
      fields: [],
      normalizedSchema: null,
    };
  }

  const fields: EditorSchemaFieldDefinition[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];

  for (const [fieldName, fieldValue] of Object.entries(parsed)) {
    const result = parseSchemaFieldEntry(fieldName, fieldValue, fieldName);
    errors.push(...result.errors);
    warnings.push(...result.warnings);
    if (result.field) {
      fields.push(result.field);
    }
  }

  const normalizedSchema = errors.length === 0 ? fieldsToJsonSchema(fields) : null;

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    fields,
    normalizedSchema,
  };
};

const fieldsToJsonSchema = (fields: EditorSchemaFieldDefinition[]): Record<string, unknown> => {
  const result: Record<string, unknown> = {};
  for (const field of fields) {
    if (!field.name.trim()) continue;

    const entry: Record<string, unknown> = {
      ...(field.rawAttributes ?? {}),
      type: field.type,
      description: field.description || undefined,
      placeholder: field.placeholder || undefined,
      meta_description: field.meta_description || undefined,
      required: field.required || undefined,
      nullable: field.nullable || undefined,
    };

    if (field.enum && field.enum.length > 0) {
      entry.enum = field.enum;
    }

    if (field.type === 'object') {
      entry.properties = fieldsToJsonSchema(field.properties ?? []);
    } else {
      delete entry.properties;
    }

    if ((field.type === 'array' || field.type === 'CodeBlock[]') && field.items) {
      const [items] = Object.entries(fieldsToJsonSchema([field.items]));
      entry.items = items?.[1] ?? { type: field.items.type };
    } else {
      delete entry.items;
    }

    result[field.name] = entry;
  }
  return result;
};

const jsonSchemaToFields = (schema: Record<string, unknown>): EditorSchemaFieldDefinition[] => {
  const fields: EditorSchemaFieldDefinition[] = [];
  for (const [name, value] of Object.entries(schema)) {
    const entry = value as Record<string, unknown>;
    const field: EditorSchemaFieldDefinition = {
      editorId: createEditorFieldId(),
      name,
      rawAttributes: { ...entry },
      type: (entry.type as SchemaFieldDefinition['type']) || 'string',
      description: (entry.description as string) || '',
      placeholder: (entry.placeholder as string) || '',
      meta_description: (entry.meta_description as string) || '',
      required: (entry.required as boolean) || false,
      nullable: (entry.nullable as boolean) || false,
    };

    if (entry.enum) {
      field.enum = entry.enum as string[];
    }

    if (entry.properties && typeof entry.properties === 'object') {
      field.properties = jsonSchemaToFields(entry.properties as Record<string, unknown>);
    }

    if (entry.items && typeof entry.items === 'object') {
      const items = entry.items as Record<string, unknown>;
      field.items = {
        editorId: createEditorFieldId(),
        name: 'item',
        rawAttributes: { ...items },
        type: (items.type as SchemaFieldDefinition['type']) || 'string',
        description: (items.description as string) || '',
        placeholder: (items.placeholder as string) || '',
        meta_description: (items.meta_description as string) || '',
        required: (items.required as boolean) || false,
        nullable: (items.nullable as boolean) || false,
        ...(items.enum ? { enum: items.enum as string[] } : {}),
        ...(items.properties
          ? { properties: jsonSchemaToFields(items.properties as Record<string, unknown>) }
          : {}),
      };
    }

    fields.push(field);
  }
  return fields;
};

interface FieldEditorProps {
  field: EditorSchemaFieldDefinition;
  onChange: (field: EditorSchemaFieldDefinition) => void;
  onRemove: () => void;
  depth?: number;
}

const FieldEditor: React.FC<FieldEditorProps> = ({ field, onChange, onRemove, depth = 0 }) => {
  const [expanded, setExpanded] = useState(true);
  const hasChildren = field.type === 'object' || field.type === 'array' || field.type === 'CodeBlock[]';

  return (
    <div className={`border rounded-lg p-3 space-y-3 ${depth > 0 ? 'ml-6 border-dashed' : ''}`}>
      <div className="flex items-start gap-2">
        <div className="flex-1 space-y-2">
          <div className="grid grid-cols-3 gap-2">
            <div>
              <Label className="text-xs text-muted-foreground">Name</Label>
              <Input
                value={field.name}
                onChange={(e) => onChange({ ...field, name: e.target.value })}
                placeholder="field_name"
                className="h-8 text-sm font-mono"
              />
            </div>
            <div>
              <Label className="text-xs text-muted-foreground">Type</Label>
              <Select
                value={field.type}
                onValueChange={(value) => onChange({
                  ...field,
                  type: value as SchemaFieldDefinition['type'],
                  properties: value === 'object' ? field.properties || [] : undefined,
                  items:
                    value === 'array'
                      ? field.items || emptyField()
                      : value === 'CodeBlock[]'
                        ? field.items || defaultCodeBlockItemsField()
                        : undefined,
                })}
              >
                <SelectTrigger className="h-8 text-sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {FIELD_TYPES.map((type) => (
                    <SelectItem key={type} value={type}>{type}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label className="text-xs text-muted-foreground">Help Text (PageBuilder)</Label>
              <Input
                value={field.description || ''}
                onChange={(e) => onChange({ ...field, description: e.target.value })}
                placeholder="Displayed below the field"
                className="h-8 text-sm"
              />
            </div>
          </div>
          <div>
            <Label className="text-xs text-muted-foreground">Placeholder (PageBuilder)</Label>
            <Input
              value={field.placeholder || ''}
              onChange={(e) => onChange({ ...field, placeholder: e.target.value })}
              placeholder="e.g. Enter title..."
              className="h-8 text-sm"
            />
          </div>
          <div className="space-y-1">
            <Label className="text-xs text-muted-foreground flex items-center gap-1">
              <span>Meta Description</span>
              <span className="font-normal">(Fetched via API)</span>
            </Label>
            <Textarea
              value={field.meta_description || ''}
              onChange={(e) => onChange({ ...field, meta_description: e.target.value })}
              placeholder="Purpose, design intent, and notes for developers or AI agents..."
              className="text-sm min-h-[56px] resize-y"
              rows={2}
            />
          </div>
        </div>
        <div className="flex items-center gap-1 pt-5">
          <div className="flex items-center gap-1">
            <Checkbox
              id={`req-${field.editorId}`}
              checked={field.required || false}
              onCheckedChange={(checked) => onChange({ ...field, required: checked as boolean })}
            />
            <Label htmlFor={`req-${field.editorId}`} className="text-xs cursor-pointer">Req</Label>
          </div>
          <div className="flex items-center gap-1">
            <Checkbox
              id={`nullable-${field.editorId}`}
              checked={field.nullable || false}
              onCheckedChange={(checked) => onChange({ ...field, nullable: Boolean(checked) })}
            />
            <Label htmlFor={`nullable-${field.editorId}`} className="text-xs cursor-pointer">Null</Label>
          </div>
          {hasChildren && (
            <Button variant="ghost" size="icon" className="h-6 w-6" onClick={() => setExpanded(!expanded)}>
              {expanded ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
            </Button>
          )}
          <Button variant="ghost" size="icon" className="h-6 w-6 text-destructive" onClick={onRemove}>
            <Trash2 className="h-3 w-3" />
          </Button>
        </div>
      </div>

      {/* Nested properties for object type */}
      {hasChildren && expanded && field.type === 'object' && (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <Label className="text-xs font-medium text-muted-foreground">Properties</Label>
            <Button
              variant="ghost"
              size="sm"
              className="h-6 text-xs"
              onClick={() => onChange({
                ...field,
                properties: [...(field.properties || []), emptyField()],
              })}
            >
              <Plus className="h-3 w-3 mr-1" /> Field
            </Button>
          </div>
          {(field.properties || []).map((prop) => (
            <FieldEditor
              key={prop.editorId}
              field={prop}
              depth={depth + 1}
              onChange={(updated) => {
                const newProps = (field.properties || []).map((existingProp) => (
                  existingProp.editorId === prop.editorId ? updated : existingProp
                ));
                onChange({ ...field, properties: newProps });
              }}
              onRemove={() => {
                const newProps = (field.properties || []).filter((existingProp) => existingProp.editorId !== prop.editorId);
                onChange({ ...field, properties: newProps });
              }}
            />
          ))}
        </div>
      )}

      {/* Item definition for array type */}
      {hasChildren && expanded && (field.type === 'array' || field.type === 'CodeBlock[]') && field.items && (
        <div className="space-y-2">
          <Label className="text-xs font-medium text-muted-foreground">
            {field.type === 'CodeBlock[]' ? 'Code Block Item Definition' : 'Array Item Type'}
          </Label>
          <FieldEditor
            key={field.items.editorId}
            field={field.items}
            depth={depth + 1}
            onChange={(updated) => onChange({ ...field, items: updated })}
            onRemove={() => onChange({
              ...field,
              items: field.type === 'CodeBlock[]' ? defaultCodeBlockItemsField() : emptyField(),
            })}
          />
        </div>
      )}
    </div>
  );
};

const SchemaEditor: React.FC = () => {
  const { schemaSlug, tenantSlug } = useParams<{ schemaSlug: string; tenantSlug?: string }>();
  const navigate = useNavigate();
  const { language } = useTheme();
  const { loading: authLoading, user } = useAuth();
  const isEditing = !!schemaSlug && schemaSlug !== 'new';

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [llmInstructions, setLlmInstructions] = useState('');
  const [fields, setFields] = useState<EditorSchemaFieldDefinition[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  const [existingSchema, setExistingSchema] = useState<(PageSchema & { page_count?: number }) | null>(null);
  const [integrationRequirements, setIntegrationRequirements] = useState<SchemaIntegrationRequirements>(DEFAULT_SCHEMA_INTEGRATION_REQUIREMENTS);
  const [schemaJsonInput, setSchemaJsonInput] = useState('');
  const [schemaJsonResult, setSchemaJsonResult] = useState<SchemaJsonParseResult | null>(null);
  const [availableTemplates, setAvailableTemplates] = useState<SchemaTemplateDefinition[]>(SCHEMA_TEMPLATES);
  const [isSavingTemplate, setIsSavingTemplate] = useState(false);
  const [tenantId, setTenantId] = useState('');
  const [entityKind, setEntityKind] = useState<'page' | 'service-product' | 'event'>('page');
  const [conversionOpen, setConversionOpen] = useState(false);
  const [conversionKind, setConversionKind] = useState<'page' | 'service-product' | 'event'>('page');
  const [isConverting, setIsConverting] = useState(false);
  const [tenantOptions, setTenantOptions] = useState<TenantOption[]>([]);
  const [tenantOptionsLoading, setTenantOptionsLoading] = useState(false);
  const [availableSpecs, setAvailableSpecs] = useState<SpecRecord[]>([]);
  const [schemaSpecBundle, setSchemaSpecBundle] = useState<SchemaSpecBundle | null>(null);
  const [selectedMainSpecId, setSelectedMainSpecId] = useState<string>('');
  const [selectedAdditionalSpecIds, setSelectedAdditionalSpecIds] = useState<string[]>([]);
  const [isLoadingSpecs, setIsLoadingSpecs] = useState(false);
  const [isSavingSpecAssignments, setIsSavingSpecAssignments] = useState(false);
  const [frontendTargets, setFrontendTargets] = useState<SchemaFrontendTargetInput[]>([]);
  const { activeTenantId } = useActiveWorkspace();

  useEffect(() => {
    const loadTenantOptions = async () => {
      try {
        setTenantOptionsLoading(true);
        const options = await getTenantOptions();
        setTenantOptions(options);
        setTenantId((current) => pickInitialTenantId(options, current || activeTenantId));
      } catch (error) {
        toast.error(error instanceof Error ? error.message : 'Failed to load workspaces.');
      } finally {
        setTenantOptionsLoading(false);
      }
    };

    void loadTenantOptions();
  }, [activeTenantId]);

  useEffect(() => {
    if (isEditing && schemaSlug) {
      setIsLoading(true);
      getSchema(schemaSlug, tenantSlug)
        .then((data) => {
          setExistingSchema(data);
          setName(data.name);
          setDescription(data.description || '');
          setLlmInstructions(data.llm_instructions || '');
          setTenantId(data.tenant_id ?? '');
          setEntityKind(data.entity_kind ?? 'page');
          setIntegrationRequirements(normalizeSchemaIntegrationRequirements(data.integration_requirements));
          setFrontendTargets((data.frontend_targets ?? []).map((target) => ({
            target_key: target.target_key,
            kind: target.kind,
            host_path: target.host_path,
            placement_key: target.placement_key,
            supports_preview: target.supports_preview,
            is_primary: target.is_primary,
            sort_order: target.sort_order,
            enabled: target.enabled,
          })));
          setFields(jsonSchemaToFields(data.schema as Record<string, unknown>));
        })
        .catch((err) => {
          toast.error(err.message);
          navigate('/pages');
        })
        .finally(() => setIsLoading(false));
    }
  }, [isEditing, schemaSlug, tenantSlug, navigate]);

  useEffect(() => {
    if (authLoading || !user) {
      return;
    }

    getSchemaTemplates()
      .then((templates) => setAvailableTemplates(mergeTemplates(SCHEMA_TEMPLATES, templates.map(toStoredTemplateDefinition))))
      .catch(() => setAvailableTemplates(SCHEMA_TEMPLATES));
  }, [authLoading, user]);

  useEffect(() => {
    if (!isEditing || !schemaSlug || !existingSchema || authLoading || !user) {
      return;
    }

    const loadSpecsData = async () => {
      try {
        setIsLoadingSpecs(true);
        const [specs, bundle] = await Promise.all([
          getSpecs(),
          getSchemaSpecBundle(existingSchema.api_slug),
        ]);

        setAvailableSpecs(specs.filter((spec) => spec.status !== 'archived'));
        setSchemaSpecBundle(bundle);
        setSelectedMainSpecId(bundle.main_spec?.id ?? '');
        setSelectedAdditionalSpecIds(bundle.attached_specs.filter((spec) => !spec.is_main).map((spec) => spec.id));
      } catch (error) {
        toast.error(error instanceof Error ? error.message : 'Failed to load schema specs');
      } finally {
        setIsLoadingSpecs(false);
      }
    };

    void loadSpecsData();
  }, [authLoading, isEditing, schemaSlug, tenantSlug, user, existingSchema]);

  const handleSave = async () => {
    if (!name.trim()) {
      toast.error(language === 'en' ? 'Name is required' : 'Name ist erforderlich');
      return;
    }

    if (fields.length === 0) {
      toast.error(language === 'en' ? 'At least one field is required' : 'Mindestens ein Feld ist erforderlich');
      return;
    }
    if (tenantOptions.length > 0 && !tenantId) {
      toast.error(language === 'en' ? 'Select a workspace first.' : 'Bitte zuerst einen Workspace auswählen.');
      return;
    }

    const normalizedIntegrationRequirements = normalizeSchemaIntegrationRequirements(integrationRequirements);
    if (entityKind !== 'page' && !tenantId) {
      toast.error(language === 'en' ? 'Product and event schemas need a workspace.' : 'Produkt- und Veranstaltungsschemata benötigen einen Workspace.');
      return;
    }
    // Product and event catalogues always require the collection scope. Restore it
    // automatically instead of blocking the save when a schema was misconfigured.
    const effectiveIntegrationRequirements = entityKind !== 'page' && normalizedIntegrationRequirements.content_scope !== 'page-collection'
      ? { ...normalizedIntegrationRequirements, content_scope: 'page-collection' as const }
      : normalizedIntegrationRequirements;
    if (effectiveIntegrationRequirements !== normalizedIntegrationRequirements) {
      toast.info(language === 'en'
        ? 'Page-collection scope was restored so this schema can be used as a catalogue.'
        : 'Der Sammlungsscope wurde wiederhergestellt, damit dieses Schema als Katalog verwendet werden kann.');
    }
    if (normalizedIntegrationRequirements.required_slug_structure
      && normalizedIntegrationRequirements.required_slug_structure !== '/'
      && !normalizedIntegrationRequirements.required_slug_structure.includes(':slug')) {
      toast.error(language === 'en'
        ? 'Required detail route must contain :slug, or use / for a collection slot'
        : 'Eine Detailroute muss :slug enthalten oder / für einen Sammlungsslot verwenden');
      return;
    }

    if (normalizedIntegrationRequirements.canonical_frontend_url) {
      try {
        new URL(normalizedIntegrationRequirements.canonical_frontend_url);
      } catch {
        toast.error(language === 'en'
          ? 'Canonical frontend URL must be a valid absolute URL'
          : 'Die kanonische Frontend-URL muss eine gültige absolute URL sein');
        return;
      }
    }

    setIsSaving(true);
    try {
      const schemaJson = fieldsToJsonSchema(fields);

      if (isEditing && existingSchema) {
        const updatedSchema = await updateSchema(existingSchema.id, {
          name,
          description,
          schema: schemaJson,
          llm_instructions: llmInstructions,
          integration_requirements: effectiveIntegrationRequirements,
          tenant_id: tenantId || null,
          entity_kind: entityKind,
        }, existingSchema.definition_revision ?? 1);
        await saveSchemaFrontendTargets(existingSchema.api_slug, frontendTargets);
        const updatedTenantSlug = tenantOptions.find((option) => option.id === updatedSchema.tenant_id)?.slug ?? existingSchema.tenant_slug;
        toast.success(language === 'en' ? 'Schema updated' : 'Schema aktualisiert');
        navigate(getSchemaConsolePath({ ...updatedSchema, tenant_slug: updatedTenantSlug }));
      } else {
        const newSchema = await createSchema({
          name,
          description,
          schema: schemaJson,
          llm_instructions: llmInstructions,
          integration_requirements: effectiveIntegrationRequirements,
          tenant_id: tenantId || null,
          entity_kind: entityKind,
        });
        await saveSchemaFrontendTargets(newSchema.api_slug, frontendTargets);
        const newTenantSlug = tenantOptions.find((option) => option.id === newSchema.tenant_id)?.slug ?? null;
        toast.success(language === 'en' ? 'Schema created' : 'Schema erstellt');
        navigate(getSchemaConsolePath({ ...newSchema, tenant_slug: newTenantSlug }));
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save schema');
    } finally {
      setIsSaving(false);
    }
  };

  const handleConvertEntityKind = async () => {
    if (!existingSchema || conversionKind === entityKind) return;
    setIsConverting(true);
    try {
      const requirements = conversionKind !== 'page'
        ? { ...integrationRequirements, content_scope: 'page-collection' as const }
        : integrationRequirements;
      const updated = await updateSchema(existingSchema.id, {
        entity_kind: conversionKind,
        integration_requirements: requirements,
        allow_reclassification: true,
        expected_page_count: existingSchema.page_count ?? 0,
      }, existingSchema.definition_revision ?? 1);
      setEntityKind(updated.entity_kind ?? conversionKind);
      setIntegrationRequirements(normalizeSchemaIntegrationRequirements(updated.integration_requirements));
      const refreshed = await getSchema(existingSchema.api_slug, existingSchema.tenant_slug ?? undefined);
      setExistingSchema(refreshed);
      setConversionOpen(false);
      toast.success(language === 'en' ? 'Schema purpose changed.' : 'Schema-Zweck geändert.');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : (language === 'en' ? 'Schema purpose could not be changed.' : 'Schema-Zweck konnte nicht geändert werden.'));
    } finally {
      setIsConverting(false);
    }
  };

  const handleSaveSpecAssignments = async () => {
    if (!existingSchema) {
      return;
    }

    if (!selectedMainSpecId) {
      toast.error(language === 'en' ? 'Select a main MCP first.' : 'Bitte zuerst ein Haupt-MCP auswählen.');
      return;
    }

    setIsSavingSpecAssignments(true);
    try {
      const bundle = await updateSchemaSpecAttachments(existingSchema.id, {
        main_spec_id: selectedMainSpecId,
        additional_spec_ids: selectedAdditionalSpecIds,
      });
      setSchemaSpecBundle(bundle);
      setSelectedMainSpecId(bundle.main_spec?.id ?? selectedMainSpecId);
      setSelectedAdditionalSpecIds(bundle.attached_specs.filter((spec) => !spec.is_main).map((spec) => spec.id));
      toast.success(language === 'en' ? 'MCP exposure updated' : 'MCP-Freigabe aktualisiert');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to save schema specs');
    } finally {
      setIsSavingSpecAssignments(false);
    }
  };

  const toggleAdditionalSpec = (specId: string, checked: boolean) => {
    setSelectedAdditionalSpecIds((current) => {
      if (checked) {
        return Array.from(new Set([...current, specId])).filter((id) => id !== selectedMainSpecId);
      }

      return current.filter((id) => id !== specId);
    });
  };

  const handleStartRegistration = async () => {
    if (!existingSchema) return;
    try {
      await startSchemaRegistration(existingSchema.id);
      toast.success(language === 'en' ? 'Registration started' : 'Registrierung gestartet');
      navigate(getSchemaConsolePath(existingSchema));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to start registration');
    }
  };

  const handleCreateTemplate = async () => {
    if (!name.trim()) {
      toast.error(language === 'en' ? 'Name is required before creating a template' : 'Name ist erforderlich, bevor eine Vorlage erstellt werden kann');
      return;
    }

    if (fields.length === 0) {
      toast.error(language === 'en' ? 'Add at least one field before creating a template' : 'Füge mindestens ein Feld hinzu, bevor du eine Vorlage erstellst');
      return;
    }

    setIsSavingTemplate(true);
    try {
      const createdTemplate = await createSchemaTemplate({
        name,
        description,
        schema: generatedSchema,
        llm_instructions: llmInstructions,
        source_schema_id: existingSchema?.id,
      });

      const templateDefinition = toStoredTemplateDefinition(createdTemplate);
      setAvailableTemplates((current) => mergeTemplates(current, [templateDefinition]));
      toast.success(language === 'en'
        ? `Template "${createdTemplate.name}" created`
        : `Vorlage "${createdTemplate.name}" erstellt`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to create template');
    } finally {
      setIsSavingTemplate(false);
    }
  };

  const applyTemplate = (template: SchemaTemplateDefinition) => {
    setName(language === 'en' ? template.name : template.nameDe);
    setDescription(language === 'en' ? template.description : template.descriptionDe);
    setFields(jsonSchemaToFields(template.schema));
    toast.info(language === 'en'
      ? `Template "${template.name}" applied`
      : `Vorlage "${template.nameDe}" angewendet`);
  };

  const handleSchemaJsonChange = (value: string) => {
    setSchemaJsonInput(value);
    if (!value.trim()) {
      setSchemaJsonResult(null);
      return;
    }
    setSchemaJsonResult(parseSchemaJsonDefinition(value));
  };

  const loadCurrentSchemaIntoParser = () => {
    const current = JSON.stringify(generatedSchema, null, 2);
    setSchemaJsonInput(current);
    setSchemaJsonResult(parseSchemaJsonDefinition(current));
  };

  const applyParsedSchemaToEditor = () => {
    if (!schemaJsonResult?.valid) {
      return;
    }
    setFields(schemaJsonResult.fields);
    toast.success(language === 'en' ? 'JSON schema loaded into the editor' : 'JSON-Schema in den Editor geladen');
  };

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-64">
        <Loader2 className="h-8 w-8 animate-spin" />
      </div>
    );
  }

  const generatedSchema = fieldsToJsonSchema(fields);

  return (
    <div className="container mx-auto py-8 space-y-6 max-w-5xl">
      <WhoCanViewPanel
        entityType="page_schema"
        entityId={existingSchema?.id ?? null}
        entityName={existingSchema?.name ?? null}
      />
      {/* Header */}
      <div className="flex items-center gap-4">
        <Button variant="ghost" size="icon" onClick={() => navigate('/pages')}>
          <ArrowLeft className="h-4 w-4" />
        </Button>
        <h1 className="text-3xl font-bold">
          {isEditing
            ? (language === 'en' ? 'Edit Schema' : 'Schema bearbeiten')
            : (language === 'en' ? 'New Schema' : 'Neues Schema')}
        </h1>
      </div>

      {/* Templates Selection (only when creating new) */}
      {!isEditing && (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {availableTemplates.map((template) => (
            <Card
              key={template.id}
              className="hover:border-primary cursor-pointer transition-colors border-2 border-transparent"
              onClick={() => applyTemplate(template)}
            >
              <CardHeader className="p-4 pb-2">
                <div className="flex items-center justify-between">
                  <span className="text-2xl">{template.icon}</span>
                  <Badge variant="secondary" className="text-[10px] uppercase tracking-wider">
                    {template.source === 'stored'
                      ? (language === 'en' ? 'Saved Template' : 'Gespeicherte Vorlage')
                      : (language === 'en' ? 'Template' : 'Vorlage')}
                  </Badge>
                </div>
                <CardTitle className="text-base mt-2">
                  {language === 'en' ? template.name : template.nameDe}
                </CardTitle>
              </CardHeader>
              <CardContent className="p-4 pt-0">
                <p className="text-xs text-muted-foreground line-clamp-2">
                  {language === 'en' ? template.description : template.descriptionDe}
                </p>
                {template.external_source_url && (
                  <p className="text-[11px] text-muted-foreground mt-2 line-clamp-1">
                    {template.external_source_url}
                  </p>
                )}
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      {/* Basic Info */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <span>📋</span>
            <span>{language === 'en' ? 'Schema Information' : 'Schema-Informationen'}</span>
          </CardTitle>
          <CardDescription>
            {language === 'en'
              ? 'Basic details about this page schema'
              : 'Grundlegende Details zu diesem Seitenschema'}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-1 gap-4">
            <div className="space-y-2">
              <Label htmlFor="schema-name" className="text-base font-semibold">Name</Label>
              <Input
                id="schema-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={language === 'en' ? 'e.g., Landing Page' : 'z.B. Landing Page'}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="schema-desc" className="text-base font-semibold">
                {language === 'en' ? 'Description' : 'Beschreibung'}
              </Label>
              <Textarea
                id="schema-desc"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={language === 'en' ? 'What is this schema for?' : 'Wofür ist dieses Schema gedacht?'}
                rows={3}
              />
            </div>

            <div className="space-y-2">
              <Label className="text-base font-semibold">
                {language === 'en' ? 'Workspace' : 'Workspace'}
              </Label>
              <Select value={tenantId} onValueChange={setTenantId} disabled={tenantOptionsLoading || tenantOptions.length === 0}>
                <SelectTrigger>
                  <SelectValue placeholder={language === 'en' ? 'Select workspace...' : 'Workspace auswählen...'} />
                </SelectTrigger>
                <SelectContent>
                  {tenantOptions.map((option) => (
                    <SelectItem key={option.id} value={option.id}>
                      {option.name}{option.is_default ? (language === 'en' ? ' (default)' : ' (Standard)') : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                {language === 'en'
                  ? 'Registered schemas and the pages created from them inherit this tenant so other members can see the connections.'
                  : 'Registrierte Schemata und die daraus erstellten Seiten erben diesen Tenant, damit andere Mitglieder die Verknüpfungen sehen können.'}
              </p>
            </div>
          </div>
          <div className="space-y-2">
            <Label className="text-base font-semibold">{language === 'en' ? 'Schema purpose' : 'Schema-Zweck'}</Label>
            <Select
              value={entityKind === 'page' ? 'page' : 'catalogue'}
              onValueChange={(value) => setEntityKind(value === 'catalogue' ? 'event' : 'page')}
              disabled={Boolean(existingSchema?.page_count)}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="page">{language === 'en' ? 'Page schema' : 'Seitenschema'}</SelectItem>
                <SelectItem value="catalogue">{language === 'en' ? 'Catalogue schema (product + event pages)' : 'Katalogschema (Produkt- und Veranstaltungsseiten)'}</SelectItem>
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              {entityKind === 'page'
                ? (language === 'en'
                  ? 'Page schemas are for ordinary editorial pages.'
                  : 'Seitenschemata sind für normale redaktionelle Seiten.')
                : (language === 'en'
                  ? 'Catalogue schemas hold the canonical product page and its event pages. Each page is classified by its linked product or event.'
                  : 'Katalogschemata enthalten die Produktseite und die zugehörigen Veranstaltungsseiten. Jede Seite wird über ihre Verknüpfung klassifiziert.')}
            </p>
            {existingSchema?.page_count ? (
              <div className="space-y-2">
                <p className="text-xs text-amber-700 dark:text-amber-400">
                  {language === 'en'
                    ? `This schema has ${existingSchema.page_count} pages. Changing its purpose requires an explicit, confirmed reclassification.`
                    : `Dieses Schema enthält ${existingSchema.page_count} Seiten. Eine Zweckänderung erfordert eine ausdrückliche, bestätigte Umstellung.`}
                </p>
                <Button variant="outline" size="sm" onClick={() => { setConversionKind(entityKind === 'page' ? 'event' : 'page'); setConversionOpen(true); }}>
                  {language === 'en' ? 'Change purpose…' : 'Zweck ändern…'}
                </Button>
              </div>
            ) : null}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <span>🧭</span>
            <span>{language === 'en' ? 'Frontend Integration Contract' : 'Frontend-Integrationsvertrag'}</span>
          </CardTitle>
          <CardDescription>
            {language === 'en'
              ? 'Define the frontend target, domain policy, and page discovery expectations before registration starts. A schema may render in a collection slot without a :slug route.'
              : 'Definiere das Frontend-Ziel, die Domain-Richtlinie und Erwartungen an die Seitenermittlung. Ein Schema kann ohne :slug-Route in einem Sammlungsslot dargestellt werden.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label htmlFor="canonical-frontend-url" className="text-base font-semibold">
                {language === 'en' ? 'Canonical Frontend URL' : 'Kanonische Frontend-URL'}
              </Label>
              <Input
                id="canonical-frontend-url"
                value={integrationRequirements.canonical_frontend_url || ''}
                onChange={(event) => setIntegrationRequirements((current) => ({
                  ...current,
                  canonical_frontend_url: event.target.value,
                }))}
                placeholder="https://service-cms.com"
              />
              <p className="text-xs text-muted-foreground">
                {language === 'en'
                  ? 'Used as the expected production origin during registration when temporary domains are disallowed.'
                  : 'Wird während der Registrierung als erwartete Produktions-Origin verwendet, wenn temporäre Domains nicht erlaubt sind.'}
              </p>
            </div>

            <div className="space-y-2">
              <Label htmlFor="required-slug-structure" className="text-base font-semibold">
                {language === 'en' ? 'Required Slug Structure' : 'Erforderliche Slug-Struktur'}
              </Label>
              <Input
                id="required-slug-structure"
                value={integrationRequirements.required_slug_structure || ''}
                onChange={(event) => setIntegrationRequirements((current) => ({
                  ...current,
                  required_slug_structure: event.target.value,
                }))}
                placeholder="/docs/:slug"
              />
              <p className="text-xs text-muted-foreground">
                {language === 'en'
                  ? 'Use a detail route such as /posts/:slug, or use / when content is rendered as a collection slot on an existing page.'
                  : 'Verwende eine Detailroute wie /posts/:slug oder /, wenn Inhalte als Sammlungsslot auf einer bestehenden Seite dargestellt werden.'}
              </p>
            </div>

            <div className="space-y-2">
              <Label htmlFor="preview-slug-structure" className="text-base font-semibold">
                {language === 'en' ? 'Preview Slug Structure' : 'Vorschau-Slug-Struktur'}
              </Label>
              <Input
                id="preview-slug-structure"
                value={integrationRequirements.preview_slug_structure || ''}
                onChange={(event) => setIntegrationRequirements((current) => ({
                  ...current,
                  preview_slug_structure: event.target.value || null,
                }))}
                placeholder="/preview/:slug"
              />
              <p className="text-xs text-muted-foreground">
                {language === 'en'
                  ? 'Separate non-public preview route (must contain :slug exactly once). Preview targets with supports_preview resolve against this structure and are exempt from the public route base path.'
                  : 'Separate, nicht öffentliche Vorschau-Route (muss :slug genau einmal enthalten). Vorschau-Ziele mit supports_preview lösen gegen diese Struktur auf und sind vom öffentlichen Routen-Basispfad ausgenommen.'}
              </p>
            </div>

            <div className="space-y-2">
              <Label htmlFor="route-base-path" className="text-base font-semibold">
                {language === 'en' ? 'Route Base Path' : 'Routen-Basispfad'}
              </Label>
              <Input
                id="route-base-path"
                value={integrationRequirements.route_base_path || ''}
                onChange={(event) => setIntegrationRequirements((current) => ({
                  ...current,
                  route_base_path: event.target.value,
                }))}
                placeholder="/docs"
              />
              <p className="text-xs text-muted-foreground">
                {language === 'en'
                  ? 'Use this when the schema must stay inside a dedicated route segment such as /docs.'
                  : 'Verwende dies, wenn das Schema in einem dedizierten Routensegment wie /docs bleiben muss.'}
              </p>
            </div>

            <div className="space-y-2">
              <Label className="text-base font-semibold">
                {language === 'en' ? 'Route Ownership' : 'Routen-Verantwortung'}
              </Label>
              <Select
                value={integrationRequirements.route_ownership}
                onValueChange={(value) => setIntegrationRequirements((current) => ({
                  ...current,
                  route_ownership: value as SchemaIntegrationRequirements['route_ownership'],
                }))}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="isolated">{language === 'en' ? 'Isolated route only' : 'Nur isolierte Route'}</SelectItem>
                  <SelectItem value="shared-layout-only">{language === 'en' ? 'Shared layout or styling only' : 'Nur gemeinsames Layout oder Styling'}</SelectItem>
                  <SelectItem value="may-modify-existing">{language === 'en' ? 'Existing routes may be modified' : 'Bestehende Routen dürfen angepasst werden'}</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-2">
              <Label className="text-base font-semibold">
                {language === 'en' ? 'Page Discovery Mode' : 'Seiten-Ermittlungsmodus'}
              </Label>
              <Select
                value={integrationRequirements.page_discovery_mode}
                onValueChange={(value) => setIntegrationRequirements((current) => ({
                  ...current,
                  page_discovery_mode: value as SchemaIntegrationRequirements['page_discovery_mode'],
                }))}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="schema-scoped-api">{language === 'en' ? 'Schema-scoped API' : 'Schema-spezifische API'}</SelectItem>
                  <SelectItem value="supabase-by-schema">{language === 'en' ? 'Supabase by schema_id' : 'Supabase über schema_id'}</SelectItem>
                  <SelectItem value="infer-content-shape">{language === 'en' ? 'Infer from content shape' : 'Aus Content-Struktur ableiten'}</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="flex items-end">
              <label className="flex items-center gap-3 rounded-lg border px-4 py-3 w-full cursor-pointer">
                <Checkbox
                  checked={integrationRequirements.allow_temporary_frontend_urls}
                  onCheckedChange={(checked) => setIntegrationRequirements((current) => ({
                    ...current,
                    allow_temporary_frontend_urls: Boolean(checked),
                  }))}
                />
                <div>
                  <div className="font-medium text-sm">
                    {language === 'en' ? 'Allow temporary domains' : 'Temporäre Domains erlauben'}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {language === 'en'
                      ? 'Disable this to force registration against the canonical production URL only.'
                      : 'Deaktivieren, um die Registrierung nur gegen die kanonische Produktions-URL zu erlauben.'}
                  </div>
                </div>
              </label>
            </div>
          </div>

          <div className="space-y-2">
            <Label htmlFor="schema-identification-hint" className="text-base font-semibold">
              {language === 'en' ? 'Schema Identification Hint' : 'Hinweis zur Schema-Erkennung'}
            </Label>
            <Textarea
              id="schema-identification-hint"
              value={integrationRequirements.schema_identification_hint || ''}
              onChange={(event) => setIntegrationRequirements((current) => ({
                ...current,
                schema_identification_hint: event.target.value,
              }))}
              rows={2}
              placeholder={language === 'en'
                ? 'Example: Use GET /api/schemas/<slug>/pages. Do not infer membership from overlapping content shapes.'
                : 'Beispiel: Verwende GET /api/schemas/<slug>/pages. Leite die Zugehörigkeit nicht aus überlappenden Content-Strukturen ab.'}
            />
          </div>

          <div className="space-y-2">
            <Label htmlFor="registration-notes" className="text-base font-semibold">
              {language === 'en' ? 'Registration Notes' : 'Registrierungsnotizen'}
            </Label>
            <Textarea
              id="registration-notes"
              value={integrationRequirements.registration_notes || ''}
              onChange={(event) => setIntegrationRequirements((current) => ({
                ...current,
                registration_notes: event.target.value,
              }))}
              rows={3}
              placeholder={language === 'en'
                ? 'Example: Do not register until https://service-cms.com/docs returns 200.'
                : 'Beispiel: Nicht registrieren, bevor https://service-cms.com/docs den Status 200 liefert.'}
            />
          </div>
        </CardContent>
      </Card>

      {/* Frontend Targets */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Layers className="h-5 w-5" />
            <span>{language === 'en' ? 'Frontend Targets' : 'Frontend-Ziele'}</span>
          </CardTitle>
          <CardDescription>
            {language === 'en'
              ? 'Define collection slots and optional detail routes. These settings are separate from the schema JSON and page content.'
              : 'Definiere Sammlungsslots und optionale Detailrouten. Diese Einstellungen sind vom Schema-JSON und Seiteninhalt getrennt.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {frontendTargets.map((target, index) => (
            <div key={`${target.target_key}-${index}`} className="rounded-lg border p-4 space-y-3">
              <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
                <Input
                  value={target.target_key}
                  placeholder="home.posts"
                  onChange={(event) => setFrontendTargets((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, target_key: event.target.value } : item))}
                />
                <Select
                  value={target.kind}
                  onValueChange={(value) => setFrontendTargets((current) => current.map((item, itemIndex) => itemIndex === index ? {
                    ...item,
                    kind: value as SchemaFrontendTargetKind,
                    placement_key: value === 'collection-slot' ? (item.placement_key || item.target_key) : null,
                  } : item))}
                >
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="collection-slot">{language === 'en' ? 'Collection slot' : 'Sammlungsslot'}</SelectItem>
                    <SelectItem value="detail-page">{language === 'en' ? 'Detail page' : 'Detailseite'}</SelectItem>
                  </SelectContent>
                </Select>
                <Input
                  value={target.host_path}
                  placeholder={target.kind === 'detail-page' ? '/posts/:slug' : '/'}
                  onChange={(event) => setFrontendTargets((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, host_path: event.target.value } : item))}
                />
                <Button type="button" variant="outline" onClick={() => setFrontendTargets((current) => current.filter((_, itemIndex) => itemIndex !== index))}>
                  <Trash2 className="h-4 w-4 mr-2" />
                  {language === 'en' ? 'Remove' : 'Entfernen'}
                </Button>
              </div>
              {target.kind === 'collection-slot' && (
                <Input
                  value={target.placement_key || ''}
                  placeholder="home.posts"
                  onChange={(event) => setFrontendTargets((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, placement_key: event.target.value } : item))}
                />
              )}
              <div className="flex items-center gap-4 text-sm">
                <label className="flex items-center gap-2">
                  <Checkbox checked={target.is_primary !== false} onCheckedChange={(checked) => setFrontendTargets((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, is_primary: Boolean(checked) } : item))} />
                  {language === 'en' ? 'Primary target' : 'Primäres Ziel'}
                </label>
                <label className="flex items-center gap-2">
                  <Checkbox checked={target.enabled !== false} onCheckedChange={(checked) => setFrontendTargets((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, enabled: Boolean(checked) } : item))} />
                  {language === 'en' ? 'Enabled' : 'Aktiv'}
                </label>
                {target.kind === 'detail-page' && (
                  <label className="flex items-center gap-2">
                    <Checkbox checked={Boolean(target.supports_preview)} onCheckedChange={(checked) => setFrontendTargets((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, supports_preview: Boolean(checked) } : item))} />
                    {language === 'en' ? 'Preview target' : 'Vorschau-Ziel'}
                  </label>
                )}
              </div>
              {target.kind === 'detail-page' && (
                <p className="text-xs text-muted-foreground">
                  {language === 'en'
                    ? 'Preview targets (supports_preview) resolve against preview_slug_structure when set and are exempt from the public route base path.'
                    : 'Vorschau-Ziele (supports_preview) lösen gegen preview_slug_structure auf, wenn gesetzt, und sind vom öffentlichen Routen-Basispfad ausgenommen.'}
                  {target.supports_preview && integrationRequirements.preview_slug_structure && target.host_path.includes(':slug') && (
                    <>
                      {' '}
                      <span className="font-medium">
                        {language === 'en' ? 'Preview slug:' : 'Vorschau-Slug:'}{' '}
                        <code className="font-mono">{integrationRequirements.preview_slug_structure}</code>
                      </span>
                    </>
                  )}
                </p>
              )}
            </div>
          ))}
          <Button type="button" variant="outline" onClick={() => setFrontendTargets((current) => [...current, {
            target_key: current.length === 0 ? 'home.content' : `target-${current.length + 1}`,
            kind: 'collection-slot',
            host_path: '/',
            placement_key: 'home.content',
            supports_preview: false,
            is_primary: current.length === 0,
            sort_order: current.length,
            enabled: true,
          }])}>
            <Plus className="h-4 w-4 mr-2" />
            {language === 'en' ? 'Add frontend target' : 'Frontend-Ziel hinzufügen'}
          </Button>
        </CardContent>
      </Card>

      {/* Schema Fields */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <span>🏗️</span>
            <span>{language === 'en' ? 'Schema Structure' : 'Schema-Struktur'}</span>
          </CardTitle>
          <CardDescription>
            {language === 'en'
              ? 'Define the JSON fields that make up this page schema'
              : 'Definiere die JSON-Felder, die dieses Seitenschema ausmachen'}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {fields.map((field) => (
            <FieldEditor
              key={field.editorId}
              field={field}
              onChange={(updated) => {
                const newFields = fields.map((existingField) => (
                  existingField.editorId === field.editorId ? updated : existingField
                ));
                setFields(newFields);
              }}
              onRemove={() => setFields(fields.filter((existingField) => existingField.editorId !== field.editorId))}
            />
          ))}

          <Button
            variant="outline"
            className="w-full border-dashed"
            onClick={() => setFields([...fields, emptyField()])}
          >
            <Plus className="h-4 w-4 mr-2" />
            {language === 'en' ? 'Add Field' : 'Feld hinzufügen'}
          </Button>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <FileJson className="h-5 w-5" />
            <span>{language === 'en' ? 'Schema JSON Parser' : 'Schema-JSON-Parser'}</span>
          </CardTitle>
          <CardDescription>
            {language === 'en'
              ? 'Paste a schema JSON object to define fields in bulk. The parser validates types, nested structures, and legacy aliases before loading the result into the editor.'
              : 'Füge ein Schema-JSON-Objekt ein, um Felder gesammelt zu definieren. Der Parser validiert Typen, verschachtelte Strukturen und Legacy-Aliase, bevor das Ergebnis in den Editor geladen wird.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={loadCurrentSchemaIntoParser}>
              <Eye className="h-4 w-4 mr-2" />
              {language === 'en' ? 'Load Current Schema JSON' : 'Aktuelles Schema-JSON laden'}
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={applyParsedSchemaToEditor}
              disabled={!schemaJsonResult?.valid}
            >
              <Upload className="h-4 w-4 mr-2" />
              {language === 'en' ? 'Load into Field Editor' : 'In Feld-Editor laden'}
            </Button>
          </div>

          <div className="space-y-2">
            <Label htmlFor="schema-json-input" className="text-base font-semibold">
              {language === 'en' ? 'Schema Definition JSON' : 'Schema-Definitions-JSON'}
            </Label>
            <Textarea
              id="schema-json-input"
              value={schemaJsonInput}
              onChange={(e) => handleSchemaJsonChange(e.target.value)}
              rows={14}
              spellCheck={false}
              className={`font-mono text-sm ${
                !schemaJsonInput.trim()
                  ? ''
                  : schemaJsonResult?.valid
                    ? 'border-green-500'
                    : 'border-destructive'
              }`}
              placeholder={`{
  "title": {
    "type": "string",
    "description": "Main page heading",
    "required": true
  },
  "gallery": {
    "type": "array",
    "items": {
      "type": "media"
    }
  }
}`}
            />
            <div className="flex items-center gap-2 min-h-[1.5rem]">
              {!schemaJsonInput.trim() && (
                <span className="text-xs text-muted-foreground flex items-center gap-1">
                  <Info className="h-3 w-3" />
                  {language === 'en'
                    ? 'Paste a JSON object with field definitions to validate it live.'
                    : 'Füge ein JSON-Objekt mit Felddefinitionen ein, um es live zu validieren.'}
                </span>
              )}
              {schemaJsonInput.trim() && schemaJsonResult?.valid && (
                <Badge variant="outline" className="text-green-700 border-green-400 dark:text-green-400 gap-1 text-xs">
                  <CheckCircle2 className="h-3 w-3" />
                  {language === 'en' ? 'Valid schema JSON' : 'Gültiges Schema-JSON'}
                </Badge>
              )}
              {schemaJsonInput.trim() && schemaJsonResult && !schemaJsonResult.valid && (
                <Badge variant="destructive" className="gap-1 text-xs">
                  <AlertTriangle className="h-3 w-3" />
                  {schemaJsonResult.errors.length === 1
                    ? (language === 'en' ? '1 error' : '1 Fehler')
                    : language === 'en'
                      ? `${schemaJsonResult.errors.length} errors`
                      : `${schemaJsonResult.errors.length} Fehler`}
                </Badge>
              )}
            </div>
          </div>

          {schemaJsonResult && (schemaJsonResult.errors.length > 0 || schemaJsonResult.warnings.length > 0) && (
            <Alert variant={schemaJsonResult.errors.length > 0 ? 'destructive' : 'default'}>
              {schemaJsonResult.errors.length > 0 ? (
                <AlertTriangle className="h-4 w-4" />
              ) : (
                <Info className="h-4 w-4" />
              )}
              <AlertTitle>
                {schemaJsonResult.errors.length > 0
                  ? (language === 'en' ? 'Parser feedback' : 'Parser-Feedback')
                  : (language === 'en' ? 'Warnings' : 'Warnungen')}
              </AlertTitle>
              <AlertDescription>
                <div className="space-y-2">
                  {schemaJsonResult.errors.map((error, index) => (
                    <p key={`schema-json-error-${index}`} className="text-sm">{error}</p>
                  ))}
                  {schemaJsonResult.warnings.map((warning, index) => (
                    <p key={`schema-json-warning-${index}`} className="text-sm text-amber-700 dark:text-amber-400">
                      {warning}
                    </p>
                  ))}
                </div>
              </AlertDescription>
            </Alert>
          )}

          {schemaJsonResult?.normalizedSchema && (
            <div className="space-y-2">
              <Label className="text-base font-semibold">
                {language === 'en' ? 'Normalized Parsed Schema' : 'Normalisiertes geparstes Schema'}
              </Label>
              <pre className="bg-muted p-4 rounded-lg text-sm overflow-auto max-h-80 font-mono">
                {JSON.stringify(schemaJsonResult.normalizedSchema, null, 2)}
              </pre>
            </div>
          )}
        </CardContent>
      </Card>

      {/* LLM Instructions */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <span>🤖</span>
            <span>{language === 'en' ? 'LLM Instructions' : 'LLM-Anweisungen'}</span>
          </CardTitle>
          <CardDescription>
            {language === 'en'
              ? 'Custom instructions for the AI agent that builds the frontend template'
              : 'Individuelle Anweisungen für den KI-Agenten, der das Frontend-Template erstellt'}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Textarea
            value={llmInstructions}
            onChange={(e) => setLlmInstructions(e.target.value)}
            placeholder={language === 'en'
              ? 'Describe how the frontend should render this page structure...'
              : 'Beschreibe, wie das Frontend diese Seitenstruktur rendern soll...'}
            rows={8}
            className="font-mono text-sm"
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <span>🧰</span>
            <span>{language === 'en' ? 'MCP Registry & Tool Exposure' : 'MCP-Registry & Tool-Freigabe'}</span>
          </CardTitle>
          <CardDescription>
            {language === 'en'
              ? 'Select the main MCP for this schema and toggle additional published public or closed MCP entries that should be available to agents via REST and MCP.'
              : 'Wähle das Haupt-MCP für dieses Schema und aktiviere zusätzliche veröffentlichte öffentliche oder geschlossene MCP-Einträge, die Agenten über REST und MCP zur Verfügung stehen sollen.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {!isEditing ? (
            <Alert>
              <Info className="h-4 w-4" />
              <AlertTitle>{language === 'en' ? 'Created after first save' : 'Wird nach dem ersten Speichern erstellt'}</AlertTitle>
              <AlertDescription>
                {language === 'en'
                  ? 'Saving a new schema automatically generates a draft main spec, which you can then replace or extend here.'
                  : 'Beim Speichern eines neuen Schemas wird automatisch ein Entwurfs-Haupt-MCP erzeugt, das du anschließend hier ersetzen oder erweitern kannst.'}
              </AlertDescription>
            </Alert>
          ) : isLoadingSpecs ? (
            <div className="flex items-center justify-center py-10">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          ) : (
            <>
              <div className="grid gap-4 md:grid-cols-[1.1fr_0.9fr]">
                <div className="space-y-2">
                  <Label className="text-base font-semibold">
                    {language === 'en' ? 'Main Spec' : 'Haupt-Spec'}
                  </Label>
                  <Select
                    value={selectedMainSpecId}
                    onValueChange={(value) => {
                      setSelectedMainSpecId(value);
                      setSelectedAdditionalSpecIds((current) => current.filter((id) => id !== value));
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue placeholder={language === 'en' ? 'Select the main MCP...' : 'Haupt-MCP auswählen...'} />
                    </SelectTrigger>
                    <SelectContent>
                      {availableSpecs.map((spec) => (
                        <SelectItem key={spec.id} value={spec.id}>
                          {spec.name} ({spec.slug})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="rounded-lg border bg-muted/20 p-4 space-y-2">
                  <p className="text-sm font-medium">
                    {language === 'en' ? 'Current discovery summary' : 'Aktuelle Discovery-Zusammenfassung'}
                  </p>
                  <p className="text-sm text-muted-foreground">
                    {schemaSpecBundle?.main_spec
                      ? `${schemaSpecBundle.main_spec.name} (${schemaSpecBundle.main_spec.slug})`
                      : (language === 'en' ? 'No main MCP attached yet.' : 'Noch kein Haupt-MCP angehängt.')}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {(schemaSpecBundle?.attached_specs ?? []).map((spec) => (
                      <Badge key={spec.id} variant={spec.is_main ? 'default' : 'outline'}>
                        {spec.name}
                      </Badge>
                    ))}
                  </div>
                </div>
              </div>

              <div className="space-y-3">
                <div className="flex items-center justify-between gap-3">
                  <Label className="text-base font-semibold">
                    {language === 'en' ? 'Additional MCP Entries' : 'Zusätzliche MCP-Einträge'}
                  </Label>
                  <div className="flex gap-2">
                    <Button type="button" variant="outline" size="sm" onClick={() => navigate('/mcp/new')}>
                      <FileJson className="h-4 w-4 mr-2" />
                      {language === 'en' ? 'New MCP' : 'Neues MCP'}
                    </Button>
                    <Button type="button" variant="outline" size="sm" onClick={() => navigate('/mcp')}>
                      <Eye className="h-4 w-4 mr-2" />
                      {language === 'en' ? 'Open MCP' : 'MCP öffnen'}
                    </Button>
                  </div>
                </div>

                <div className="grid gap-3 md:grid-cols-2">
                  {availableSpecs.filter((spec) => spec.id !== selectedMainSpecId).map((spec) => (
                    <label key={spec.id} className="flex items-start gap-3 rounded-lg border p-4 cursor-pointer bg-muted/10">
                      <Checkbox
                        checked={selectedAdditionalSpecIds.includes(spec.id)}
                        onCheckedChange={(checked) => toggleAdditionalSpec(spec.id, Boolean(checked))}
                      />
                      <div className="space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-medium text-sm">{spec.name}</span>
                          <Badge variant="outline">{spec.status}</Badge>
                          {spec.is_public && <Badge variant="secondary">Public</Badge>}
                        </div>
                        <p className="text-xs text-muted-foreground">{spec.slug}</p>
                        {spec.description && (
                          <p className="text-sm text-muted-foreground">{spec.description}</p>
                        )}
                      </div>
                    </label>
                  ))}
                </div>
              </div>

              <div className="flex items-center justify-end">
                <Button type="button" onClick={handleSaveSpecAssignments} disabled={isSavingSpecAssignments || !selectedMainSpecId}>
                  {isSavingSpecAssignments ? (
                    <>
                      <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                      {language === 'en' ? 'Saving Exposure...' : 'Freigabe wird gespeichert...'}
                    </>
                  ) : (
                    <>
                      <Save className="h-4 w-4 mr-2" />
                      {language === 'en' ? 'Save Tool Exposure' : 'Tool-Freigabe speichern'}
                    </>
                  )}
                </Button>
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {/* Preview */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span>👁️</span>
              <span>{language === 'en' ? 'Schema Preview' : 'Schema-Vorschau'}</span>
            </div>
            <Button variant="ghost" size="sm" onClick={() => setShowPreview(!showPreview)}>
              <Eye className="h-4 w-4 mr-2" />
              {showPreview
                ? (language === 'en' ? 'Hide' : 'Ausblenden')
                : (language === 'en' ? 'Show' : 'Anzeigen')}
            </Button>
          </CardTitle>
        </CardHeader>
        {showPreview && (
          <CardContent>
            <pre className="bg-muted p-4 rounded-lg text-sm overflow-auto max-h-96 font-mono">
              {JSON.stringify(generatedSchema, null, 2)}
            </pre>
          </CardContent>
        )}
      </Card>

      {/* Actions */}
      <div className="flex items-center justify-between">
        <div>
          {isEditing && existingSchema && existingSchema.registration_status === 'pending' && (
            <Button variant="outline" onClick={handleStartRegistration}>
              {language === 'en' ? 'Start Registration' : 'Registrierung starten'}
            </Button>
          )}
        </div>
        <div className="flex gap-2">
          <Button variant="outline" onClick={handleCreateTemplate} disabled={isSavingTemplate}>
            {isSavingTemplate ? (
              <>
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                {language === 'en' ? 'Creating Template...' : 'Vorlage wird erstellt...'}
              </>
            ) : (
              <>
                <FileJson className="h-4 w-4 mr-2" />
                {language === 'en' ? 'Save as Template' : 'Als Vorlage speichern'}
              </>
            )}
          </Button>
          <Button variant="outline" onClick={() => navigate('/pages')}>
            {language === 'en' ? 'Cancel' : 'Abbrechen'}
          </Button>
          <Button onClick={handleSave} disabled={isSaving} className="min-w-[150px]">
            {isSaving ? (
              <>
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                {language === 'en' ? 'Saving...' : 'Speichern...'}
              </>
            ) : (
              <>
                <Save className="h-4 w-4 mr-2" />
                {language === 'en' ? 'Save Schema' : 'Schema speichern'}
              </>
            )}
          </Button>
        </div>
      </div>

      <Dialog open={conversionOpen} onOpenChange={setConversionOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{language === 'en' ? 'Change schema purpose' : 'Schema-Zweck ändern'}</DialogTitle>
            <DialogDescription>
              {language === 'en'
                ? `This schema has ${existingSchema?.page_count ?? 0} pages. The reclassification changes how these pages are treated. The system only allows it when every page keeps a matching record (event or product).`
                : `Dieses Schema enthält ${existingSchema?.page_count ?? 0} Seiten. Die Umstellung ändert, wie diese Seiten behandelt werden. Das System erlaubt sie nur, wenn jede Seite einen passenden Datensatz behält (Veranstaltung oder Produkt).`}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label>{language === 'en' ? 'Current purpose' : 'Aktueller Zweck'}</Label>
              <p className="text-sm font-medium">{entityKindLabel(entityKind, language)}</p>
            </div>
            <div className="space-y-2">
              <Label>{language === 'en' ? 'New purpose' : 'Neuer Zweck'}</Label>
              <Select
                value={conversionKind === 'page' ? 'page' : 'catalogue'}
                onValueChange={(value) => setConversionKind(value === 'catalogue' ? 'event' : 'page')}
              >
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="page">{language === 'en' ? 'Page schema' : 'Seitenschema'}</SelectItem>
                  <SelectItem value="catalogue">{language === 'en' ? 'Catalogue schema (product + event pages)' : 'Katalogschema (Produkt- und Veranstaltungsseiten)'}</SelectItem>
                </SelectContent>
              </Select>
              {conversionKind !== 'page' && (
                <p className="text-xs text-muted-foreground">
                  {language === 'en' ? 'Every existing page must already be linked to an event or a product.' : 'Jede vorhandene Seite muss bereits mit einer Veranstaltung oder einem Produkt verknüpft sein.'}
                </p>
              )}
              {conversionKind === 'page' && (
                <p className="text-xs text-muted-foreground">
                  {language === 'en' ? 'Existing event and product links stay in place, but the pages are afterwards treated as ordinary pages.' : 'Bestehende Veranstaltungs- und Produktverknüpfungen bleiben bestehen, aber die Seiten werden danach als normale Seiten behandelt.'}
                </p>
              )}
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConversionOpen(false)}>{language === 'en' ? 'Cancel' : 'Abbrechen'}</Button>
            <Button disabled={isConverting || conversionKind === entityKind} onClick={() => void handleConvertEntityKind()}>
              {isConverting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {language === 'en' ? 'Confirm reclassification' : 'Umstellung bestätigen'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
};

export default SchemaEditor;
