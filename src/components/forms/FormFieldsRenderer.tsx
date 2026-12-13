import { Loader2, Paperclip, Upload, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { MarkdownContent } from '@/components/forms/MarkdownContent';
import { useResolvedMediaUrl } from '@/utils/mediaUrl';
import type { FormAnswerValue, FormFieldDefinition, FormUploadedFileValue } from '@/types/forms';
import { isDisplayOnlyFormFieldType } from '@/utils/forms';

/**
 * Shared per-field rendering for public form faces (share page, registration
 * page). One implementation of every input type — the pages own the answer
 * state and pass change handlers, so behavior stays byte-identical between
 * both surfaces (plan: specs/plans/registration-forms-and-confirmation-mails.md,
 * Phase D).
 */

const FormShareImageField = ({ field, language }: { field: FormFieldDefinition; language: string }) => {
  const resolvedImageUrl = useResolvedMediaUrl(field.src);

  return (
    <div className="overflow-hidden rounded-xl border bg-muted/20">
      {field.src ? (
        <img
          src={resolvedImageUrl || field.src}
          alt={field.alt || field.label || 'Form image'}
          title={field.alt || undefined}
          className="h-auto w-full max-h-96 object-cover"
        />
      ) : (
        <div className="flex min-h-40 items-center justify-center text-sm text-muted-foreground">
          {language === 'en' ? 'No image selected yet.' : 'Noch kein Bild ausgewählt.'}
        </div>
      )}
      {field.caption && (
        <div className="border-t px-4 py-3 text-sm text-muted-foreground">
          {field.caption}
        </div>
      )}
    </div>
  );
};

export interface FormFieldsRendererProps {
  fields: FormFieldDefinition[];
  answers: Record<string, FormAnswerValue>;
  onAnswerChange: (name: string, value: FormAnswerValue) => void;
  /** Tracks whether the user explicitly picked the "Other..." entry of an option field. */
  customToggles: Record<string, boolean>;
  onCustomToggleChange: (name: string, value: boolean) => void;
  uploadingFields: Record<string, boolean>;
  onFileSelect: (fieldName: string, file: File | null) => void;
  disabled?: boolean;
  language: string;
}

export const FormFieldsRenderer = ({
  fields,
  answers,
  onAnswerChange,
  customToggles,
  onCustomToggleChange,
  uploadingFields,
  onFileSelect,
  disabled = false,
  language,
}: FormFieldsRendererProps) => (
  <>
    {fields.map((field) => (
      <div key={field.name} className="space-y-2">
        {!isDisplayOnlyFormFieldType(field.type) && (
          <Label htmlFor={field.name}>{field.label}{field.required ? ' *' : ''}</Label>
        )}
        {field.description && !isDisplayOnlyFormFieldType(field.type) && <p className="text-sm text-muted-foreground">{field.description}</p>}

        {field.type === 'help-text' && (
          <div className="rounded-xl border bg-muted/20 p-4">
            <div className="mb-2 text-sm font-semibold">{field.label}</div>
            {field.content ? (
              <MarkdownContent content={field.content} />
            ) : (
              <p className="text-sm text-muted-foreground">
                {language === 'en' ? 'No help text provided yet.' : 'Noch kein Hilfetext vorhanden.'}
              </p>
            )}
          </div>
        )}

        {field.type === 'image' && (
          <FormShareImageField field={field} language={language} />
        )}

        {field.type === 'consent-poll' && (
          <div className="space-y-4 rounded-xl border p-4 shadow-sm">
            {field.content && (
              <div className="prose prose-sm dark:prose-invert max-w-none rounded-lg bg-muted/30 p-4">
                <MarkdownContent content={field.content} />
              </div>
            )}

            <div className="space-y-3">
              <Label className="text-base font-semibold">
                {language === 'en' ? 'Your Sentiment' : 'Dein Stimmungsbild'}
              </Label>
              <RadioGroup
                value={(answers[field.name] as { position?: string })?.position || ''}
                onValueChange={(val) => onAnswerChange(field.name, {
                  ...((answers[field.name] as unknown as Record<string, unknown>) || {}),
                  position: val,
                })}
                className="grid grid-cols-2 gap-4 md:grid-cols-4"
              >
                {[
                  { id: 'positive', label: language === 'en' ? 'Positive' : 'Positiv', color: 'text-green-600' },
                  { id: 'neutral', label: language === 'en' ? 'Neutral/Wait' : 'Neutral/Warten', color: 'text-yellow-600' },
                  { id: 'critical', label: language === 'en' ? 'Critical' : 'Kritisch', color: 'text-orange-600' },
                  { id: 'veto', label: language === 'en' ? 'Veto' : 'Veto', color: 'text-red-500 font-black' }
                ].map((pos) => (
                  <div key={pos.id} className="relative">
                    <RadioGroupItem
                      value={pos.id}
                      id={`${field.name}-${pos.id}`}
                      className="peer sr-only"
                    />
                    <Label
                      htmlFor={`${field.name}-${pos.id}`}
                      className={`flex flex-col items-center justify-between rounded-md border-2 border-muted bg-popover p-4 hover:bg-accent hover:text-accent-foreground peer-data-[state=checked]:border-primary [&:has([data-state=checked])]:border-primary cursor-pointer`}
                    >
                      <span className={`text-sm font-bold ${pos.color}`}>{pos.label}</span>
                    </Label>
                  </div>
                ))}
              </RadioGroup>
            </div>

            {((answers[field.name] as { position?: string })?.position === 'veto') && (
              <div className="space-y-2 animate-in fade-in slide-in-from-top-2">
                <Label htmlFor={`${field.name}-reason`} className="text-destructive font-medium">
                  {language === 'en' ? 'Reason (Required for Veto)' : 'Begründung (Erforderlich bei Veto)'}
                </Label>
                <Textarea
                  id={`${field.name}-reason`}
                  placeholder={language === 'en' ? 'Please explain your veto...' : 'Bitte erkläre dein Veto...'}
                  value={(answers[field.name] as { reason?: string })?.reason || ''}
                  onChange={(e) => onAnswerChange(field.name, {
                    ...((answers[field.name] as unknown as Record<string, unknown>) || {}),
                    reason: e.target.value,
                  })}
                />
              </div>
            )}
          </div>
        )}

        {field.type === 'consent-vote' && (
          <div className="space-y-4 rounded-xl border p-4 shadow-sm">
            {field.content && (
              <div className="prose prose-sm dark:prose-invert max-w-none rounded-lg bg-muted/30 p-4">
                <MarkdownContent content={field.content} />
              </div>
            )}

            <div className="space-y-3">
              <Label className="text-base font-semibold">
                {language === 'en' ? 'Your Position' : 'Deine Position'}
              </Label>
              <RadioGroup
                value={(answers[field.name] as { position?: string })?.position || ''}
                onValueChange={(val) => onAnswerChange(field.name, {
                  ...((answers[field.name] as unknown as Record<string, unknown>) || {}),
                  position: val,
                })}
                className="grid grid-cols-2 gap-4 md:grid-cols-4"
              >
                {[
                  { id: 'agree', label: language === 'en' ? 'Agree' : 'Zustimmen', color: 'text-green-600' },
                  { id: 'abstain', label: language === 'en' ? 'Abstain' : 'Enthalten', color: 'text-yellow-600' },
                  { id: 'disagree', label: language === 'en' ? 'Disagree' : 'Ablehnen', color: 'text-orange-600' },
                  { id: 'block', label: language === 'en' ? 'Block' : 'Blockieren', color: 'text-red-600' }
                ].map((pos) => (
                  <div key={pos.id} className="relative">
                    <RadioGroupItem
                      value={pos.id}
                      id={`${field.name}-${pos.id}`}
                      className="peer sr-only"
                    />
                    <Label
                      htmlFor={`${field.name}-${pos.id}`}
                      className={`flex flex-col items-center justify-between rounded-md border-2 border-muted bg-popover p-4 hover:bg-accent hover:text-accent-foreground peer-data-[state=checked]:border-primary [&:has([data-state=checked])]:border-primary cursor-pointer`}
                    >
                      <span className={`text-sm font-bold ${pos.color}`}>{pos.label}</span>
                    </Label>
                  </div>
                ))}
              </RadioGroup>
            </div>

            {((answers[field.name] as { position?: string })?.position === 'disagree' || (answers[field.name] as { position?: string })?.position === 'block') && (
              <div className="space-y-2 animate-in fade-in slide-in-from-top-2">
                <Label htmlFor={`${field.name}-reason`} className="text-destructive font-medium">
                  {language === 'en' ? 'Reason (Required for Disagree/Block)' : 'Begründung (Erforderlich bei Ablehnung/Blockade)'}
                </Label>
                <Textarea
                  id={`${field.name}-reason`}
                  placeholder={language === 'en' ? 'Please explain your concerns...' : 'Bitte erkläre deine Bedenken...'}
                  value={(answers[field.name] as { reason?: string })?.reason || ''}
                  onChange={(e) => onAnswerChange(field.name, {
                    ...((answers[field.name] as unknown as Record<string, unknown>) || {}),
                    reason: e.target.value,
                  })}
                />
              </div>
            )}
          </div>
        )}

        {(field.type === 'text' || field.type === 'email' || field.type === 'date' || field.type === 'number') && (
          <Input
            id={field.name}
            type={field.type === 'number' ? 'number' : field.type}
            value={String(answers[field.name] ?? '')}
            placeholder={field.placeholder}
            disabled={disabled}
            onChange={(event) => onAnswerChange(field.name, event.target.value)}
          />
        )}

        {field.type === 'textarea' && (
          <Textarea
            id={field.name}
            value={String(answers[field.name] ?? '')}
            placeholder={field.placeholder}
            rows={5}
            disabled={disabled}
            onChange={(event) => onAnswerChange(field.name, event.target.value)}
          />
        )}

        {field.type === 'file-upload' && (
          <div className="space-y-3 rounded-md border p-4">
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Paperclip className="h-4 w-4" />
              <span>{language === 'en' ? 'Upload one file for this field.' : 'Eine Datei für dieses Feld hochladen.'}</span>
            </div>
            <Input
              id={field.name}
              type="file"
              onChange={(event) => {
                const selectedFile = event.target.files?.[0] ?? null;
                onFileSelect(field.name, selectedFile);
                event.target.value = '';
              }}
              disabled={uploadingFields[field.name] === true || disabled}
            />
            {uploadingFields[field.name] && (
              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>{language === 'en' ? 'Uploading…' : 'Lade hoch…'}</span>
              </div>
            )}
            {typeof answers[field.name] === 'object' && answers[field.name] !== null && 'path' in (answers[field.name] as FormUploadedFileValue) && (
              <div className="flex items-center justify-between gap-3 rounded-md bg-muted/30 px-3 py-2 text-sm">
                <div className="min-w-0">
                  <p className="truncate font-medium">{(answers[field.name] as FormUploadedFileValue).name}</p>
                  <a
                    href={(answers[field.name] as FormUploadedFileValue).download_url || (answers[field.name] as FormUploadedFileValue).url}
                    target="_blank"
                    rel="noreferrer"
                    className="text-xs text-primary underline-offset-2 hover:underline"
                  >
                    {(language === 'en' ? 'Open uploaded file' : 'Hochgeladene Datei öffnen')}
                  </a>
                </div>
                <div className="flex items-center gap-2">
                  <Button type="button" variant="outline" size="sm" asChild>
                    <a href={(answers[field.name] as FormUploadedFileValue).download_url || (answers[field.name] as FormUploadedFileValue).url} target="_blank" rel="noreferrer">
                      <Upload className="mr-2 h-3.5 w-3.5" />
                      {language === 'en' ? 'Open' : 'Öffnen'}
                    </a>
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => onAnswerChange(field.name, null)}
                  >
                    <X className="h-4 w-4" />
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}

        {field.type === 'checkbox' && (
          <div className="flex items-center gap-3 rounded-md border p-3">
            <Checkbox
              id={field.name}
              checked={answers[field.name] === true}
              onCheckedChange={(checked) => onAnswerChange(field.name, checked === true)}
            />
            <Label htmlFor={field.name} className="mb-0">{field.placeholder || field.label}</Label>
          </div>
        )}

        {(field.type === 'select' || field.type === 'radio' || field.type === 'single-select') && field.options && (
          <div className="space-y-3">
            <Select
              value={field.options.includes(String(answers[field.name] ?? '')) ? String(answers[field.name] ?? '') : (answers[field.name] ? '__other__' : '')}
              onValueChange={(value) => {
                onCustomToggleChange(field.name, value === '__other__');
                onAnswerChange(field.name, value === '__other__' ? '' : value);
              }}
            >
              <SelectTrigger>
                <SelectValue placeholder={field.placeholder || field.label} />
              </SelectTrigger>
              <SelectContent>
                {field.options.map((option) => (
                  <SelectItem key={option} value={option}>{option}</SelectItem>
                ))}
                {field.allow_custom && (
                  <SelectItem value="__other__">{language === 'en' ? 'Other...' : 'Sonstiges...'}</SelectItem>
                )}
              </SelectContent>
            </Select>
            {field.allow_custom && (customToggles[field.name] === true || (typeof answers[field.name] === 'string' && answers[field.name] !== '' && !field.options.includes(String(answers[field.name])))) && (
              <Input
                placeholder={language === 'en' ? 'Please specify...' : 'Bitte angeben...'}
                value={String(answers[field.name] ?? '')}
                onChange={(e) => onAnswerChange(field.name, e.target.value)}
                className="animate-in fade-in slide-in-from-top-1"
              />
            )}
          </div>
        )}

        {field.type === 'multi-select' && field.options && (
          <div className="space-y-3 rounded-md border p-3">
            {field.options.map((option) => {
              const currentValues = Array.isArray(answers[field.name]) ? answers[field.name] as string[] : [];
              const checked = currentValues.includes(option);
              return (
                <div key={option} className="flex items-center gap-3">
                  <Checkbox
                    id={`${field.name}-${option}`}
                    checked={checked}
                    onCheckedChange={(nextChecked) => {
                      const updatedValues = nextChecked === true
                        ? Array.from(new Set([...currentValues, option]))
                        : currentValues.filter((entry) => entry !== option);
                      onAnswerChange(field.name, updatedValues);
                    }}
                  />
                  <Label htmlFor={`${field.name}-${option}`} className="mb-0 cursor-pointer">{option}</Label>
                </div>
              );
            })}
            {field.allow_custom && (() => {
              const hasCustomValue = Array.isArray(answers[field.name])
                && (answers[field.name] as string[]).some(v => !field.options?.includes(v));
              const otherActive = customToggles[field.name] === true || hasCustomValue;
              return (
                <div className="space-y-3 pt-2 border-t mt-2">
                  <div className="flex items-center gap-3">
                    <Checkbox
                      id={`${field.name}-other-toggle`}
                      checked={otherActive}
                      onCheckedChange={(checked) => {
                        onCustomToggleChange(field.name, checked === true);
                        if (checked !== true) {
                          // Unchecking removes any value that isn't in options
                          const currentValues = Array.isArray(answers[field.name]) ? answers[field.name] as string[] : [];
                          onAnswerChange(field.name, currentValues.filter(v => field.options?.includes(v)));
                        }
                      }}
                    />
                    <Label htmlFor={`${field.name}-other-toggle`} className="mb-0 cursor-pointer">
                      {language === 'en' ? 'Other...' : 'Sonstiges...'}
                    </Label>
                  </div>
                  {otherActive && (
                    <Input
                      placeholder={language === 'en' ? 'Please specify...' : 'Bitte angeben...'}
                      value={(answers[field.name] as string[] || []).find(v => !field.options?.includes(v)) || ''}
                      onChange={(e) => {
                        const currentValues = Array.isArray(answers[field.name]) ? answers[field.name] as string[] : [];
                        const baseValues = currentValues.filter(v => field.options?.includes(v));
                        if (e.target.value.trim()) {
                          onAnswerChange(field.name, [...baseValues, e.target.value]);
                        } else {
                          onAnswerChange(field.name, baseValues);
                        }
                      }}
                      className="animate-in fade-in slide-in-from-top-1"
                    />
                  )}
                </div>
              );
            })()}
          </div>
        )}
      </div>
    ))}
  </>
);

export default FormFieldsRenderer;
