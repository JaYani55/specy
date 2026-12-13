import { useEffect, useState } from 'react';
import { ChevronDown, ChevronUp, Image as ImageIcon, Info, ListChecks, Lock, Paperclip, Plus, Rows3, SquareCheckBig, Trash2, X, Users } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { getMediaSources, type MediaSourceInfo } from '@/services/connectionsService';
import { resolveFormFileUploadBuilderContext, type FormFileUploadBuilderContext } from '@/services/formFileUploadHooks';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import type { FormFieldDefinition, FormFieldType } from '@/types/forms';
import { generateFormSlug } from '@/utils/forms';
import { isFieldPresetSelectable, isLockedRegistrationField, uniqueFormFieldName, type FormBuilderMode } from '@/utils/formFieldPresets';
import { ImageUploader } from '@/components/pagebuilder/ImageUploader';
import { MarkdownEditor } from '@/components/pagebuilder/MarkdownEditor';
import { useAuth } from '@/contexts/AuthContext';

const createEditorFieldId = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `form-field-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
};

interface FormSchemaBuilderProps {
  fields: FormFieldDefinition[];
  language: 'en' | 'de';
  tenantId?: string | null;
  /** 'form' | 'poll' — poll-only blocks (consent poll/vote, participant name) are selectable exclusively in polls. */
  formType?: FormBuilderMode;
  onChange: (fields: FormFieldDefinition[]) => void;
}

type BuilderPreset = {
  label: { en: string; de: string };
  description: { en: string; de: string };
  type: FormFieldType;
  icon: typeof Rows3;
  /** Poll-exclusive preset — hidden in the plain form builder. */
  pollOnly?: boolean;
  /** Label-level alias over `text` — not a distinct field type, excluded from the type dropdown. */
  participantName?: boolean;
  /** Extra defaults applied on top of createField when this preset is added. */
  build?: Partial<FormFieldDefinition>;
};

const BUILDER_PRESETS: BuilderPreset[] = [
  {
    label: { en: 'Short Text', de: 'Kurzer Text' },
    description: { en: 'One-line answer, name, company, title.', de: 'Einzeilige Antwort, Name, Firma, Titel.' },
    type: 'text',
    icon: Rows3,
  },
  {
    label: { en: 'Long Text', de: 'Langer Text' },
    description: { en: 'Paragraph answer or message.', de: 'Längere Antwort oder Nachricht.' },
    type: 'textarea',
    icon: Rows3,
  },
  {
    label: { en: 'Help Text', de: 'Hilfetext' },
    description: { en: 'Display-only markdown guidance for users.', de: 'Nicht ausfüllbare Markdown-Hilfe für Nutzer.' },
    type: 'help-text',
    icon: Info,
  },
  {
    label: { en: 'Email', de: 'E-Mail' },
    description: { en: 'Validated email input.', de: 'Validiertes E-Mail-Feld.' },
    type: 'email',
    icon: Rows3,
  },
  {
    label: { en: 'Number', de: 'Zahl' },
    description: { en: 'Numeric input.', de: 'Numerische Eingabe.' },
    type: 'number',
    icon: Rows3,
  },
  {
    label: { en: 'File Upload', de: 'Datei-Upload' },
    description: { en: 'Upload one file into object storage.', de: 'Eine Datei in den Objektspeicher hochladen.' },
    type: 'file-upload',
    icon: Paperclip,
  },
  {
    label: { en: 'Image', de: 'Bild' },
    description: { en: 'Display-only image selected from media.', de: 'Nicht ausfüllbares Bild aus der Medienauswahl.' },
    type: 'image',
    icon: ImageIcon,
  },
  {
    label: { en: 'Checkbox', de: 'Checkbox' },
    description: { en: 'Single true/false value.', de: 'Einzelner Ja/Nein-Wert.' },
    type: 'checkbox',
    icon: SquareCheckBig,
  },
  {
    label: { en: 'Single Select', de: 'Single-Select' },
    description: { en: 'Choose one option from a list.', de: 'Eine Option aus einer Liste wählen.' },
    type: 'single-select',
    icon: ListChecks,
  },
  {
    label: { en: 'Multi Select', de: 'Multi-Select' },
    description: { en: 'Choose multiple options.', de: 'Mehrere Optionen auswählen.' },
    type: 'multi-select',
    icon: ListChecks,
  },
  {
    label: { en: 'Consent Poll', de: 'Einwilligungs-Abstimmung' },
    description: { en: 'Standard 4-option sentiment poll.', de: 'Standard 4-Optionen Stimmungsbild.' },
    type: 'consent-poll',
    icon: ListChecks,
    pollOnly: true,
  },
  {
    label: { en: 'Consent Vote', de: 'Einwilligungs-Votum' },
    description: { en: 'Official 4-position consensus voting.', de: 'Offizielle 4-Positionen Konsens-Abstimmung.' },
    type: 'consent-vote',
    icon: SquareCheckBig,
    pollOnly: true,
  },
  {
    label: { en: 'Date', de: 'Datum' },
    description: { en: 'Date picker or ISO date input.', de: 'Datumsfeld oder ISO-Datum.' },
    type: 'date',
    icon: Rows3,
  },
  {
    label: { en: 'Participant Name', de: 'Teilnehmer-Name' },
    description: { en: 'Standard field for poll participant names.', de: 'Standardfeld für Namen von Umfrage-Teilnehmern.' },
    type: 'text',
    icon: Users,
    pollOnly: true,
    participantName: true,
    build: {
      name: 'participant_name',
      label: 'Participant Name',
      required: true,
      placeholder: 'e.g. Max Mustermann',
    },
  },
];

const typeLabels: Record<FormFieldType, string> = {
  text: 'Text',
  textarea: 'Textarea',
  'help-text': 'Help Text',
  image: 'Image',
  email: 'Email',
  number: 'Number',
  'file-upload': 'File Upload',
  checkbox: 'Checkbox',
  select: 'Select',
  radio: 'Radio',
  date: 'Date',
  'single-select': 'Single Select',
  'multi-select': 'Multi Select',
  'consent-poll': 'Consent Poll',
  'consent-vote': 'Consent Vote',
};

const DEFAULT_UPLOAD_MOUNT = '__default__';

const createField = (type: FormFieldType, index: number): FormFieldDefinition => {
  const baseName = `${type.replace(/-/g, '_')}_${index + 1}`;

  const baseField: FormFieldDefinition = {
    editorId: createEditorFieldId(),
    name: generateFormSlug(baseName).replace(/-/g, '_'),
    type,
    label: typeLabels[type],
    description: '',
    placeholder: '',
    meta_description: '',
    required: false,
    options: type === 'single-select' || type === 'multi-select' || type === 'select' || type === 'radio'
      ? ['Option 1', 'Option 2']
      : undefined,
    upload_provider: type === 'file-upload' ? undefined : undefined,
    upload_mount: type === 'file-upload' ? undefined : undefined,
    upload_bucket: type === 'file-upload' ? '' : undefined,
    upload_folder: type === 'file-upload' ? 'forms/{form_slug}/{field_name}/{submission_id}' : undefined,
  };

  if (type === 'help-text') {
    baseField.content = '## Hinweise\n\nFüge hier hilfreiche Informationen für Nutzer ein.';
  }

  if (type === 'image') {
    baseField.src = '';
    baseField.alt = '';
    baseField.caption = '';
  }

  return baseField;
};

const supportsOptions = (type: FormFieldType) => (
  type === 'single-select' || type === 'multi-select' || type === 'select' || type === 'radio'
);

const supportsUploadConfig = (type: FormFieldType) => type === 'file-upload';

const isDisplayOnlyFieldType = (type: FormFieldType) => type === 'help-text' || type === 'image';

interface OptionTagInputProps {
  options: string[];
  language: 'en' | 'de';
  onChange: (options: string[]) => void;
}

const OptionTagInput = ({ options, language, onChange }: OptionTagInputProps) => {
  const [draft, setDraft] = useState('');

  const addOption = () => {
    const normalized = draft.trim();
    if (!normalized) return;
    if (options.includes(normalized)) {
      setDraft('');
      return;
    }
    onChange([...options, normalized]);
    setDraft('');
  };

  const removeOption = (index: number) => {
    onChange(options.filter((_, currentIndex) => currentIndex !== index));
  };

  return (
    <div className="space-y-3 rounded-2xl border bg-muted/20 p-4">
      <div className="flex flex-wrap gap-2">
        {options.map((option, index) => (
          <Badge key={`${option}-${index}`} variant="secondary" className="flex items-center gap-1 rounded-full px-3 py-1 text-sm">
            <span>{option}</span>
            <button
              type="button"
              onClick={() => removeOption(index)}
              className="rounded-full p-0.5 text-muted-foreground transition hover:bg-background hover:text-foreground"
              aria-label={language === 'en' ? `Remove option ${option}` : `Option ${option} entfernen`}
            >
              <X className="h-3 w-3" />
            </button>
          </Badge>
        ))}

        {options.length === 0 ? (
          <div className="text-sm text-muted-foreground">
            {language === 'en' ? 'No options yet. Add the first tag below.' : 'Noch keine Optionen. Füge unten den ersten Tag hinzu.'}
          </div>
        ) : null}
      </div>

      <div className="flex flex-col gap-2 sm:flex-row">
        <Input
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ',') {
              event.preventDefault();
              addOption();
            }
          }}
          placeholder={language === 'en' ? 'Type an option and press Enter' : 'Option eingeben und Enter drücken'}
        />
        <Button type="button" variant="outline" onClick={addOption} className="shrink-0">
          <Plus className="mr-2 h-4 w-4" />
          {language === 'en' ? 'Add option' : 'Option hinzufügen'}
        </Button>
      </div>

      <p className="text-xs text-muted-foreground">
        {language === 'en'
          ? 'Press Enter or comma to create a new option tag.'
          : 'Drücke Enter oder Komma, um einen neuen Options-Tag anzulegen.'}
      </p>
    </div>
  );
};

export const FormSchemaBuilder = ({ fields, language, tenantId, formType = 'form', onChange }: FormSchemaBuilderProps) => {
  const { roles } = useAuth();
  const [mediaSources, setMediaSources] = useState<MediaSourceInfo[]>([]);
  const [uploadContext, setUploadContext] = useState<FormFileUploadBuilderContext | null>(null);

  // Preset cards: poll-only blocks are hidden in plain forms.
  const selectablePresets = BUILDER_PRESETS.filter((preset) => isFieldPresetSelectable(preset.type, formType));

  // Field-type dropdown: same filtering, but the "Participant Name" preset is
  // a label-level alias over `text` (not a distinct type) — it must not appear
  // as a second entry with value "text" alongside "Short Text".
  const typeDropdownPresets = selectablePresets.filter((preset) => !preset.participantName);

  const storageMountWarning = mediaSources.length === 0
    ? (language === 'en' ? 'No File Storage configured' : 'Kein Dateispeicher konfiguriert')
    : null;

  useEffect(() => {
    let active = true;

    void getMediaSources()
      .then((sources) => {
        if (!active) return;
        setMediaSources(sources.filter((source) => source.configured));
      })
      .catch(() => {
        if (!active) return;
        setMediaSources([]);
      });

    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;

    void resolveFormFileUploadBuilderContext({
      tenantId: tenantId ?? null,
      userRoles: roles,
      language,
    })
      .then((context) => {
        if (!active) return;
        setUploadContext(context);
      })
      .catch(() => {
        if (!active) return;
        setUploadContext({
          tenantId: tenantId ?? null,
          userRoles: roles,
          language,
          enabledPluginSlugs: [],
          available: false,
          providerLabel: null,
          warning: null,
          uploadProvider: null,
          uploadFolderTemplate: 'forms/{form_slug}/{field_name}/{submission_id}',
        });
      });

    return () => {
      active = false;
    };
  }, [language, roles, tenantId]);

  const updateField = (index: number, patch: Partial<FormFieldDefinition>) => {
    const next = [...fields];
    next[index] = { ...next[index], ...patch };

    if (isDisplayOnlyFieldType(next[index].type)) {
      next[index].required = false;
      next[index].placeholder = undefined;
      next[index].options = undefined;
      next[index].upload_mount = undefined;
      next[index].upload_bucket = undefined;
      next[index].upload_folder = undefined;
    }

    if (next[index].type !== 'help-text') {
      next[index].content = undefined;
    }

    if (next[index].type !== 'image') {
      next[index].src = undefined;
      next[index].alt = undefined;
      next[index].caption = undefined;
      next[index].width = undefined;
      next[index].height = undefined;
    }

    if (next[index].type !== 'email') {
      next[index].reply_to = undefined;
    }

    if (!supportsOptions(next[index].type)) {
      next[index].options = undefined;
      next[index].allow_custom = undefined;
    } else if (!next[index].options || next[index].options.length === 0) {
      next[index].options = ['Option 1', 'Option 2'];
    }

    if (!supportsUploadConfig(next[index].type)) {
      next[index].upload_provider = undefined;
      next[index].upload_mount = undefined;
      next[index].upload_bucket = undefined;
      next[index].upload_folder = undefined;
    } else {
      next[index].upload_provider = next[index].upload_provider || uploadContext?.uploadProvider || undefined;
      next[index].upload_mount = next[index].upload_mount || undefined;
      next[index].upload_bucket = next[index].upload_bucket || '';
      next[index].upload_folder = next[index].upload_folder || uploadContext?.uploadFolderTemplate || 'forms/{form_slug}/{field_name}/{submission_id}';
    }

    onChange(next);
  };

  const setReplyToField = (index: number, checked: boolean) => {
    const next = fields.map((field, currentIndex) => {
      if (currentIndex === index) return { ...field, reply_to: checked };
      if (checked && field.type === 'email' && field.reply_to) return { ...field, reply_to: false };
      return field;
    });
    onChange(next);
  };

  const moveField = (index: number, direction: -1 | 1) => {
    const targetIndex = index + direction;
    if (targetIndex < 0 || targetIndex >= fields.length) return;
    const next = [...fields];
    const [field] = next.splice(index, 1);
    next.splice(targetIndex, 0, field);
    onChange(next);
  };

  const removeField = (index: number) => {
    onChange(fields.filter((_, currentIndex) => currentIndex !== index));
  };

  const addField = (type: FormFieldType, preset?: BuilderPreset) => {
    const nextField = createField(type, fields.length);
    if (preset?.build) {
      Object.assign(nextField, preset.build);
    }

    // Keep schema keys unique — the index-based default name can collide with
    // existing fields after deletions or with fixed preset keys.
    nextField.name = uniqueFormFieldName(nextField.name, fields.map((field) => field.name));

    if (type === 'file-upload') {
      nextField.upload_provider = uploadContext?.uploadProvider || undefined;
      nextField.upload_folder = uploadContext?.uploadFolderTemplate || nextField.upload_folder;
    }
    onChange([...fields, nextField]);
  };

  return (
    <div className="space-y-6">
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
        {selectablePresets.map((preset) => (
          <button
            key={preset.label.en}
            type="button"
            onClick={() => addField(preset.type, preset)}
            className="rounded-2xl border bg-gradient-to-br from-white to-muted/30 p-4 text-left transition hover:border-primary/40 hover:shadow-md dark:from-slate-950 dark:to-slate-900"
          >
            <div className="mb-3 flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-600 text-white shadow-sm">
                <preset.icon className="h-5 w-5" />
              </div>
              <div>
                <p className="font-semibold">{preset.label[language]}</p>
                <p className="text-xs text-muted-foreground">{typeLabels[preset.type]}</p>
              </div>
            </div>
            <p className="text-sm text-muted-foreground">{preset.description[language]}</p>
          </button>
        ))}
      </div>

      <div className="space-y-4">
        {fields.map((field, index) => isLockedRegistrationField(field, formType) ? (
          <Card key={field.editorId || `form-field-${index}`} className="overflow-hidden border-dashed">
            <CardContent className="flex items-center justify-between gap-3 p-4">
              <div className="flex items-center gap-3">
                <Lock className="h-4 w-4 flex-shrink-0 text-muted-foreground" />
                <div>
                  <p className="font-medium">{field.label}</p>
                  <p className="text-xs text-muted-foreground">
                    {language === 'en'
                      ? 'Part of the registration itself — always required, cannot be changed.'
                      : 'Gehört zur Registrierung selbst — immer Pflichtfeld, nicht änderbar.'}
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <Badge variant="outline">{typeLabels[field.type]}</Badge>
                <Badge variant="outline">{field.name}</Badge>
                <Badge>{language === 'en' ? 'Required' : 'Pflichtfeld'}</Badge>
              </div>
            </CardContent>
          </Card>
        ) : (
          <Card key={field.editorId || `form-field-${index}`} className="overflow-hidden border-0 shadow-sm">
            <CardHeader className="bg-muted/30">
              <div className="flex items-start justify-between gap-3">
                <div className="space-y-1">
                  <CardTitle className="text-lg">{field.label || `${language === 'en' ? 'Field' : 'Feld'} ${index + 1}`}</CardTitle>
                  <div className="flex flex-wrap gap-2">
                    <Badge variant="outline">{typeLabels[field.type]}</Badge>
                    <Badge variant="outline">{field.name || 'unnamed_field'}</Badge>
                    {field.required && <Badge>{language === 'en' ? 'Required' : 'Pflichtfeld'}</Badge>}
                    {supportsOptions(field.type) && field.allow_custom && (
                      <Badge variant="secondary">{language === 'en' ? 'Custom answer allowed' : 'Eigene Antwort erlaubt'}</Badge>
                    )}
                    {field.type === 'email' && field.reply_to && (
                      <Badge variant="secondary">{language === 'en' ? 'Reply-To' : 'Reply-To'}</Badge>
                    )}
                    {isDisplayOnlyFieldType(field.type) && <Badge variant="secondary">{language === 'en' ? 'Display only' : 'Nur Anzeige'}</Badge>}
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <Button type="button" variant="outline" size="icon" onClick={() => moveField(index, -1)} disabled={index === 0}>
                    <ChevronUp className="h-4 w-4" />
                  </Button>
                  <Button type="button" variant="outline" size="icon" onClick={() => moveField(index, 1)} disabled={index === fields.length - 1}>
                    <ChevronDown className="h-4 w-4" />
                  </Button>
                  <Button type="button" variant="destructive" size="icon" onClick={() => removeField(index)}>
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
              </div>
            </CardHeader>
            <CardContent className="space-y-5 p-5">
              <div className="grid gap-4 md:grid-cols-2">
                <div className="space-y-2">
                  <Label>{language === 'en' ? 'Field Label' : 'Feldbezeichnung'}</Label>
                  <Input
                    value={field.label}
                    onChange={(event) => updateField(index, { label: event.target.value })}
                    placeholder={language === 'en' ? 'Customer Email' : 'Kunden-E-Mail'}
                  />
                </div>

                <div className="space-y-2">
                  <Label>{language === 'en' ? 'Field Type' : 'Feldtyp'}</Label>
                  <Select value={field.type} onValueChange={(value) => updateField(index, { type: value as FormFieldType })}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {typeDropdownPresets.map((preset) => (
                        <SelectItem key={preset.type} value={preset.type}>{preset.label[language]}</SelectItem>
                      ))}
                      {!typeDropdownPresets.some((preset) => preset.type === field.type) && (
                        <SelectItem key={field.type} value={field.type}>
                          {typeLabels[field.type] ?? field.type}
                        </SelectItem>
                      )}
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <div className="grid gap-4 md:grid-cols-2">
                <div className="space-y-2">
                  <Label>{language === 'en' ? 'Field Key' : 'Feldschlüssel'}</Label>
                  <Input
                    value={field.name}
                    onChange={(event) => updateField(index, { name: event.target.value })}
                    placeholder="customer_email"
                  />
                </div>

                {!isDisplayOnlyFieldType(field.type) ? (
                  <div className="space-y-2">
                    <Label>{language === 'en' ? 'Placeholder' : 'Platzhalter'}</Label>
                    <Input
                      value={field.placeholder || ''}
                      onChange={(event) => updateField(index, { placeholder: event.target.value })}
                      placeholder={language === 'en' ? 'e.g. john@example.com' : 'z.B. max@example.com'}
                    />
                  </div>
                ) : (
                  <div className="rounded-xl border bg-muted/20 p-4 text-sm text-muted-foreground">
                    {field.type === 'help-text'
                      ? (language === 'en' ? 'This block is rendered as markdown guidance for users.' : 'Dieser Block wird als Markdown-Hinweis für Nutzer gerendert.')
                      : (language === 'en' ? 'This block renders a media-selected image and does not collect input.' : 'Dieser Block rendert ein Medienbild und sammelt keine Eingaben.')}
                  </div>
                )}
              </div>

              <div className="space-y-2">
                <Label>{language === 'en' ? 'Description' : 'Beschreibung'}</Label>
                <Textarea
                  value={field.description || ''}
                  onChange={(event) => updateField(index, { description: event.target.value })}
                  rows={2}
                />
              </div>

              <div className="space-y-2">
                <Label>{language === 'en' ? 'Meta Description for Agents' : 'Meta-Beschreibung für Agenten'}</Label>
                <Textarea
                  value={field.meta_description || ''}
                  onChange={(event) => updateField(index, { meta_description: event.target.value })}
                  rows={3}
                />
              </div>

              {supportsOptions(field.type) && (
                <div className="space-y-3">
                  <Label>{language === 'en' ? 'Options' : 'Optionen'}</Label>
                  <OptionTagInput
                    options={field.options || []}
                    language={language}
                    onChange={(options) => updateField(index, { options })}
                  />
                  {supportsOptions(field.type) && (
                    <div className="flex items-center space-x-2 pt-1">
                      <Switch
                        id={`allow-custom-${field.editorId || index}`}
                        checked={field.allow_custom || false}
                        onCheckedChange={(checked) => updateField(index, { allow_custom: checked })}
                      />
                      <Label htmlFor={`allow-custom-${field.editorId || index}`} className="text-sm font-normal cursor-pointer">
                        {language === 'en' ? 'Allow custom answer ("Other")' : 'Eigene Antwort erlauben ("Sonstiges")'}
                      </Label>
                    </div>
                  )}
                </div>
              )}

              {field.type === 'email' && (
                <div className="flex items-center justify-between gap-3 rounded-lg border bg-muted/20 p-3">
                  <div>
                    <Label htmlFor={`email-reply-to-${field.editorId || index}`}>
                      {language === 'en' ? 'Direct e-mail replies to this address' : 'E-Mail-Antworten an diese Adresse richten'}
                    </Label>
                    <p className="text-xs text-muted-foreground">
                      {language === 'en'
                        ? 'Notification e-mails for this form use the address entered here as reply-to, overriding the standard reply-to e-mail.'
                        : 'Benachrichtigungs-E-Mails dieses Formulars verwenden die hier eingegebene Adresse als Reply-To und überschreiben die Standard Reply-To E-Mail.'}
                    </p>
                  </div>
                  <Switch
                    id={`email-reply-to-${field.editorId || index}`}
                    checked={field.reply_to || false}
                    onCheckedChange={(checked) => setReplyToField(index, checked)}
                  />
                </div>
              )}

              {field.type === 'help-text' && (
                <div className="space-y-2">
                  <Label>{language === 'en' ? 'Markdown Content' : 'Markdown-Inhalt'}</Label>
                  <MarkdownEditor
                    content={field.content || ''}
                    onChange={(content) => updateField(index, { content })}
                    placeholder={language === 'en'
                      ? 'Add guidance, examples, and formatting here...'
                      : 'Hier Hinweise, Beispiele und Formatierung hinzufügen...'}
                  />
                </div>
              )}

              {field.type === 'image' && (
                <div className="space-y-4">
                  <div className="space-y-2">
                    <Label>{language === 'en' ? 'Image' : 'Bild'}</Label>
                    <ImageUploader
                      value={field.src || ''}
                      onChange={(url) => updateField(index, { src: url })}
                      folder="product-images"
                    />
                  </div>

                  <div className="grid gap-4 md:grid-cols-2">
                    <div className="space-y-2">
                      <Label>{language === 'en' ? 'Alt Text' : 'Alt-Text'}</Label>
                      <Input
                        value={field.alt || ''}
                        onChange={(event) => updateField(index, { alt: event.target.value })}
                        placeholder={language === 'en' ? 'Accessible description' : 'Barrierefreie Beschreibung'}
                      />
                    </div>

                    <div className="space-y-2">
                      <Label>{language === 'en' ? 'Caption' : 'Bildunterschrift'}</Label>
                      <Input
                        value={field.caption || ''}
                        onChange={(event) => updateField(index, { caption: event.target.value })}
                        placeholder={language === 'en' ? 'Optional caption' : 'Optionale Bildunterschrift'}
                      />
                    </div>
                  </div>
                </div>
              )}

              {supportsUploadConfig(field.type) && (
                <div className="space-y-4">
                  {storageMountWarning || uploadContext?.warning ? (
                    <Alert variant={storageMountWarning ? 'destructive' : 'default'}>
                      <Info className="h-4 w-4" />
                      <AlertTitle>{language === 'en' ? 'File storage' : 'Dateispeicher'}</AlertTitle>
                      <AlertDescription>{storageMountWarning || uploadContext?.warning}</AlertDescription>
                    </Alert>
                  ) : null}

                  <div className="grid gap-4 md:grid-cols-2">
                    <div className="space-y-2">
                      <Label>{language === 'en' ? 'Upload Storage Mount' : 'Upload-Speicher-Mount'}</Label>
                      <Select
                        value={field.upload_mount || DEFAULT_UPLOAD_MOUNT}
                        onValueChange={(value) => updateField(index, {
                          upload_mount: value === DEFAULT_UPLOAD_MOUNT ? undefined : value,
                          upload_bucket: value === DEFAULT_UPLOAD_MOUNT ? field.upload_bucket || '' : '',
                        })}
                        disabled={Boolean(field.upload_provider)}
                      >
                        <SelectTrigger>
                          <SelectValue placeholder={language === 'en' ? 'Use default storage mount' : 'Standard-Speicher-Mount verwenden'} />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={DEFAULT_UPLOAD_MOUNT}>
                            {language === 'en' ? 'Default mount from Connections' : 'Standard-Mount aus Connections'}
                          </SelectItem>
                          {mediaSources.map((source) => (
                            <SelectItem key={source.id} value={source.id}>
                              {source.label}{source.isDefault ? ` (${language === 'en' ? 'Default' : 'Standard'})` : ''}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <p className="text-xs text-muted-foreground">
                        {field.upload_provider
                          ? (language === 'en'
                            ? `Managed by plugin provider: ${uploadContext?.providerLabel || field.upload_provider}`
                            : `Wird vom Plugin-Provider verwaltet: ${uploadContext?.providerLabel || field.upload_provider}`)
                          : (language === 'en'
                            ? 'Select a mounted drive or keep the default active storage mount from Connections.'
                            : 'Wähle ein gemountetes Laufwerk oder nutze den aktiven Standard-Mount aus Connections.')}
                      </p>
                      {field.upload_bucket && !field.upload_mount ? (
                        <p className="text-xs text-amber-600">
                          {language === 'en'
                            ? `Legacy bucket override is still saved: ${field.upload_bucket}`
                            : `Legacy-Bucket-Override ist noch gespeichert: ${field.upload_bucket}`}
                        </p>
                      ) : null}
                    </div>

                    <div className="space-y-2">
                      <Label>{language === 'en' ? 'Upload Folder Template' : 'Upload-Ordner-Template'}</Label>
                      <Input
                        value={field.upload_folder || ''}
                        onChange={(event) => updateField(index, { upload_folder: event.target.value })}
                        placeholder="forms/{form_slug}/{field_name}/{submission_id}"
                      />
                      <p className="text-xs text-muted-foreground">
                        {language === 'en' ? 'Supported tokens: {form_slug}, {field_name}, {submission_id}.' : 'Unterstützte Tokens: {form_slug}, {field_name}, {submission_id}.'}
                      </p>
                    </div>
                  </div>
                </div>
              )}

              <div className="flex items-center justify-between rounded-xl border bg-muted/20 px-4 py-3">
                <div>
                  <Label>{language === 'en' ? 'Required Field' : 'Pflichtfeld'}</Label>
                  <p className="text-xs text-muted-foreground">
                    {isDisplayOnlyFieldType(field.type)
                      ? (language === 'en' ? 'Display-only blocks never require submission.' : 'Nur-Anzeige-Blöcke benötigen keine Eingabe.')
                      : (language === 'en' ? 'Require a value before submission.' : 'Vor dem Absenden ist ein Wert erforderlich.')}
                  </p>
                </div>
                <Switch
                  checked={Boolean(field.required)}
                  onCheckedChange={(checked) => updateField(index, { required: checked })}
                  disabled={isDisplayOnlyFieldType(field.type)}
                />
              </div>
            </CardContent>
          </Card>
        ))}

        {fields.length === 0 && (
          <div className="rounded-2xl border border-dashed p-10 text-center text-muted-foreground">
            <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-muted">
              <Plus className="h-5 w-5" />
            </div>
            <p className="font-medium">{language === 'en' ? 'No fields yet' : 'Noch keine Felder'}</p>
            <p className="mt-1 text-sm">
              {language === 'en' ? 'Add the first block above to start building the form.' : 'Füge oben den ersten Block hinzu, um das Formular zu erstellen.'}
            </p>
          </div>
        )}
      </div>
    </div>
  );
};