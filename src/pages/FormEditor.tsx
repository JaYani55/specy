import { useEffect, useMemo, useRef, useState } from 'react';
import { KNOWLEDGE_BASE_AFTER_CREATE_HOOK } from '@/lib/coreHookTargets';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { AlertCircle, ArrowLeft, Bell, CheckCircle2, ClipboardList, Copy, Check, Loader2, Save, Users, Wand2, Clock, BarChart4, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { FormSchemaBuilder } from '@/components/forms/FormSchemaBuilder';
import { AdminCard, AdminPageLayout } from '@/components/admin/ui';
import WhoCanViewPanel from '@/components/visibility/WhoCanViewPanel';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { useTheme } from '@/contexts/ThemeContext';
import { useActiveWorkspace } from '@/contexts/ActiveWorkspaceContext';
import { useAuth } from '@/contexts/AuthContext';
import EntityActionsRow from '@/components/entity-actions/EntityActionsRow';
import { NotificationMessageEditor } from '@/components/forms/NotificationMessageEditor';
import { createForm, getForm, getFormNotificationStaffOptions, updateForm } from '@/services/formService';
import { getTenantOptions, pickInitialTenantId, type TenantOption } from '@/services/tenantService';
import { type FormFieldDefinition, type FormNotificationStaffOption, type FormRecord } from '@/types/forms';
import { formFieldsToSchema, formatFormSchema, parseFormSchema, generateFormSlug } from '@/utils/forms';
import { API_URL } from '@/lib/apiUrl';
import { normalizeTenantNameSegment } from '@/services/tenantService';
import { DEFAULT_CONFIRMATION_SUBJECT, DEFAULT_CONFIRMATION_TEMPLATE_HTML, DEFAULT_NOTIFICATION_SUBJECT, DEFAULT_NOTIFICATION_TEMPLATE_HTML, DEFAULT_REGISTRATION_CONFIRMATION_SUBJECT, DEFAULT_REGISTRATION_CONFIRMATION_TEMPLATE_HTML, REGISTRATION_TOKENS } from '@/utils/formNotificationTemplates';

const DEFAULT_SCHEMA = {
  first_name: {
    type: 'text',
    label: 'First name',
    placeholder: 'Ada',
    required: true,
  },
  email: {
    type: 'email',
    label: 'Email',
    placeholder: 'ada@example.com',
    required: true,
    meta_description: 'Primary contact address for follow-up.',
  },
  message: {
    type: 'textarea',
    label: 'Message',
    placeholder: 'How can we help?',
    required: true,
  },
  topics: {
    type: 'multi-select',
    label: 'Topics',
    required: false,
    options: ['Sales', 'Support', 'Partnership'],
  },
};

const createEditorFieldId = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `form-field-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
};

const withEditorIds = (fields: FormFieldDefinition[]): FormFieldDefinition[] => (
  fields.map((field) => ({
    ...field,
    editorId: field.editorId || createEditorFieldId(),
  }))
);

const FormEditor = () => {
  const { formId } = useParams<{ formId: string }>();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { language } = useTheme();
  const { user } = useAuth();
  const { activeTenantId } = useActiveWorkspace();
  const [isLoading, setIsLoading] = useState<boolean>(Boolean(formId));
  const [isSaving, setIsSaving] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [type, setType] = useState<FormRecord['type']>(searchParams.get('type') === 'poll' ? 'poll' : 'form');
  const [schemaText, setSchemaText] = useState(JSON.stringify(DEFAULT_SCHEMA, null, 2));
  const [llmInstructions, setLlmInstructions] = useState('');
  const [status, setStatus] = useState<FormRecord['status']>('published');
  const [shareEnabled, setShareEnabled] = useState(searchParams.get('type') === 'poll');
  const [shareSlug, setShareSlug] = useState('');
  const [requiresAuth, setRequiresAuth] = useState(false);
  const [apiEnabled, setApiEnabled] = useState(true);
  const [apiTokenRequired, setApiTokenRequired] = useState(false);
  const [formSlug, setFormSlug] = useState('');
  const [endpointCopied, setEndpointCopied] = useState(false);
  const [allowAnonymous, setAllowAnonymous] = useState(false);
  const [votingMode, setVotingMode] = useState<FormRecord['voting_mode']>('live');
  const [deadlineAt, setDeadlineAt] = useState<string>('');
  const [reminderInterval, setReminderInterval] = useState<string | null>(null);
  const [tenantId, setTenantId] = useState('');
  const [tenantOptions, setTenantOptions] = useState<TenantOption[]>([]);
  const [tenantOptionsLoading, setTenantOptionsLoading] = useState(false);
  const [notifyOwner, setNotifyOwner] = useState(false);
  const [notifyStaff, setNotifyStaff] = useState(false);
  const [deleteAnswerAfterEmail, setDeleteAnswerAfterEmail] = useState(false);
  const [sendConfirmation, setSendConfirmation] = useState(false);
  const [overrideSender, setOverrideSender] = useState(false);
  const [customFromName, setCustomFromName] = useState('');
  const [notificationMessageHtml, setNotificationMessageHtml] = useState<string | null>(null);
  const [confirmationMessageHtml, setConfirmationMessageHtml] = useState<string | null>(null);
  const [notificationSubject, setNotificationSubject] = useState<string | null>(null);
  const [confirmationSubject, setConfirmationSubject] = useState<string | null>(null);
  const [messageEditorTarget, setMessageEditorTarget] = useState<'notification' | 'confirmation' | null>(null);
  const [staffRecipientIds, setStaffRecipientIds] = useState<string[]>([]);
  const [staffOptions, setStaffOptions] = useState<FormNotificationStaffOption[]>([]);
  const [staffSearch, setStaffSearch] = useState('');
  const [staffOptionsLoading, setStaffOptionsLoading] = useState(false);
  const [builderFields, setBuilderFields] = useState<FormFieldDefinition[]>(withEditorIds(parseFormSchema(JSON.stringify(DEFAULT_SCHEMA)).fields));
  const schemaSyncSourceRef = useRef<'builder' | 'json' | 'load'>('load');

  const ensureParticipantNameField = (fields: FormFieldDefinition[], isPoll: boolean) => {
    const hasNameField = fields.some(f => f.name === 'participant_name');
    if (isPoll && !hasNameField) {
      const nameField: FormFieldDefinition = {
        editorId: createEditorFieldId(),
        name: 'participant_name',
        type: 'text',
        label: language === 'en' ? 'Participant Name' : 'Name des Teilnehmer',
        placeholder: language === 'en' ? 'e.g. Max Mustermann' : 'z.B. Max Mustermann',
        required: true,
        order: -1, // Put at top
      };
      return [nameField, ...fields];
    }
    return fields;
  };

  const activeTenantSegment = normalizeTenantNameSegment(
    tenantOptions.find((option) => option.id === tenantId)?.tenant_name ?? '',
  );
  const answerEndpointUrl = `${API_URL}/api/forms/${activeTenantSegment}/${formSlug || generateFormSlug(name) || 'formular-slug'}/answers`;

  const copyAnswerEndpoint = async () => {
    try {
      await navigator.clipboard.writeText(answerEndpointUrl);
      setEndpointCopied(true);
      setTimeout(() => setEndpointCopied(false), 2000);
      toast.success(language === 'en' ? 'Endpoint URL copied' : 'Endpunkt-URL kopiert');
    } catch {
      toast.error(language === 'en' ? 'Could not copy URL' : 'URL konnte nicht kopiert werden');
    }
  };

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
    const loadStaffOptions = async () => {
      try {
        setStaffOptionsLoading(true);
        const options = await getFormNotificationStaffOptions();
        setStaffOptions(options);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : 'Failed to load staff recipients.');
      } finally {
        setStaffOptionsLoading(false);
      }
    };

    void loadStaffOptions();
  }, []);

  useEffect(() => {
    if (!formId) {
      setIsLoading(false);
      return;
    }

    const loadForm = async () => {
      try {
        const form = await getForm(formId);
        const formattedSchema = formatFormSchema(form.schema);
        setName(form.name);
        setDescription(form.description ?? '');
        setType(form.type || 'form');
        schemaSyncSourceRef.current = 'load';
        setSchemaText(formattedSchema);
        setBuilderFields(withEditorIds(parseFormSchema(formattedSchema).fields));
        setLlmInstructions(form.llm_instructions ?? '');
        setStatus(form.status);
        setShareEnabled(form.share_enabled);
        setShareSlug(form.share_slug ?? '');
        setFormSlug(form.slug ?? '');
        setRequiresAuth(form.requires_auth);
        setApiEnabled(form.api_enabled);
        setApiTokenRequired(Boolean((form as { api_token_required?: boolean | null }).api_token_required));
        setAllowAnonymous(form.allow_anonymous);
        setVotingMode(form.voting_mode || 'live');
        setDeadlineAt(form.deadline_at ? form.deadline_at.substring(0, 16) : '');
        setReminderInterval(form.reminder_interval);
        setTenantId(form.tenant_id ?? '');
        setNotifyOwner(Boolean(form.notification_settings?.notify_owner));
        setNotifyStaff(Boolean(form.notification_settings?.notify_staff));
        setDeleteAnswerAfterEmail(Boolean(form.notification_settings?.delete_answer_after_email));
        setSendConfirmation(Boolean(form.notification_settings?.send_confirmation_to_submitter));
        setOverrideSender(Boolean(form.notification_settings?.custom_from_name));
        setCustomFromName(form.notification_settings?.custom_from_name ?? '');
        setNotificationMessageHtml(form.notification_settings?.notification_message_html ?? null);
        setConfirmationMessageHtml(form.notification_settings?.confirmation_message_html ?? null);
        setNotificationSubject(form.notification_settings?.notification_subject ?? null);
        setConfirmationSubject(form.notification_settings?.confirmation_subject ?? null);
        setStaffRecipientIds(form.notification_settings?.recipients.map((recipient) => recipient.staff_id) ?? []);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : 'Failed to load form.');
        navigate('/forms', { replace: true });
      } finally {
        setIsLoading(false);
      }
    };

    void loadForm();
  }, [formId, navigate]);

  const parsedSchema = useMemo(() => parseFormSchema(schemaText), [schemaText]);

  const replyToEmailField = builderFields.find((field) => field.type === 'email' && field.reply_to);

  const handleReplyToSubmitterChange = (checked: boolean) => {
    if (!checked) {
      if (!replyToEmailField) return;
      handleBuilderChange(builderFields.map((field) => (field.reply_to ? { ...field, reply_to: false } : field)));
      return;
    }
    const emailFieldIndex = builderFields.findIndex((field) => field.type === 'email');
    if (emailFieldIndex === -1) {
      toast.error(language === 'en' ? 'Add an e-mail block to the form first.' : 'Füge zuerst einen E-Mail-Block zum Formular hinzu.');
      return;
    }
    handleBuilderChange(builderFields.map((field, index) => {
      if (field.type !== 'email') return field;
      return index === emailFieldIndex ? { ...field, reply_to: true } : { ...field, reply_to: false };
    }));
  };

  useEffect(() => {
    if (schemaSyncSourceRef.current !== 'json' && schemaSyncSourceRef.current !== 'load') {
      return;
    }

    if (parsedSchema.valid) {
      setBuilderFields(withEditorIds(parsedSchema.fields));
    }
  }, [parsedSchema.valid, parsedSchema.fields]);

  const handleBuilderChange = (fields: FormFieldDefinition[]) => {
    schemaSyncSourceRef.current = 'builder';
    setBuilderFields(fields);
    setSchemaText(formatFormSchema(formFieldsToSchema(fields)));
  };

  const handleSchemaTextChange = (value: string) => {
    schemaSyncSourceRef.current = 'json';
    setSchemaText(value);
  };

  const handleSave = async () => {
    if (!name.trim()) {
      toast.error(language === 'en' ? 'Name is required.' : 'Name ist erforderlich.');
      return;
    }

    if (!parsedSchema.valid || !parsedSchema.normalizedSchema) {
      toast.error(language === 'en' ? 'Fix the schema errors first.' : 'Bitte zuerst die Schema-Fehler beheben.');
      return;
    }

    // The registration confirmation mail is sent unconditionally (no
    // reply-to submitter address exists on a registration form — the system
    // blocks are locked), so this validation is a standard-form concern only.
    if (type !== 'registration' && sendConfirmation && !replyToEmailField) {
      toast.error(
        language === 'en'
          ? 'Add an e-mail block marked as the sender address first.'
          : 'Füge zuerst einen als Absenderadresse markierten E-Mail-Block hinzu.',
      );
      return;
    }

    if (overrideSender && !customFromName.trim()) {
      toast.error(language === 'en' ? 'The custom sender name is required.' : 'Der eigene Absendername ist erforderlich.');
      return;
    }

    if (tenantOptions.length > 0 && !tenantId) {
      toast.error(language === 'en' ? 'Select a workspace first.' : 'Bitte zuerst einen Workspace auswählen.');
      return;
    }

    try {
      setIsSaving(true);
      const payload = {
        name,
        description,
        type,
        schema: parsedSchema.normalizedSchema,
        llm_instructions: llmInstructions,
        status,
        share_enabled: shareEnabled,
        share_slug: shareEnabled ? shareSlug || name : null,
        requires_auth: requiresAuth,
        api_enabled: apiEnabled,
        api_token_required: apiTokenRequired,
        allow_anonymous: allowAnonymous,
        voting_mode: votingMode,
        deadline_at: deadlineAt ? new Date(deadlineAt).toISOString() : null,
        reminder_interval: reminderInterval,
        tenant_id: tenantId || null,
        notification_settings: {
          notify_owner: notifyOwner,
          notify_staff: notifyStaff,
          delete_answer_after_email: deleteAnswerAfterEmail,
          // The registration confirmation mail is a separate, always-sent
          // pipeline — the submission-copy flag never applies to it.
          send_confirmation_to_submitter: type === 'registration' ? false : sendConfirmation,
          custom_from_name: overrideSender ? customFromName : null,
          notification_message_html: notificationMessageHtml,
          confirmation_message_html: confirmationMessageHtml,
          notification_subject: notificationSubject,
          confirmation_subject: confirmationSubject,
          staff_recipient_ids: staffRecipientIds,
        },
      };

      const savedForm = formId
        ? await updateForm(formId, payload)
        : await createForm(payload);

      toast.success(language === 'en' ? 'Form saved.' : 'Formular gespeichert.');

      // Trigger afterCreate hook for KB auto sync
      if (!formId && savedForm.id) {
        try {
          const { getPluginHooks } = await import('@/plugins/loader');
          const hooks = getPluginHooks(KNOWLEDGE_BASE_AFTER_CREATE_HOOK, user?.roles || []);
          const context = {
            entityType: 'form',
            entityId: savedForm.id,
            tenantId: tenantId || null,
          };
          for (const hook of hooks) {
            try {
              await hook.handler(context);
            } catch (hErr) {
              console.error('Error running afterCreate hook:', hErr);
            }
          }
        } catch (hookErr) {
          console.error('Failed to run afterCreate hooks:', hookErr);
        }
      }

      navigate(`/forms/${savedForm.id}`, { replace: true });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to save form.');
    } finally {
      setIsSaving(false);
    }
  };

  if (isLoading) {
    return (
      <AdminPageLayout title={language === 'en' ? 'Forms' : 'Formulare'} icon={ClipboardList}>
        <AdminCard className="flex min-h-[280px] items-center justify-center">
          <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
        </AdminCard>
      </AdminPageLayout>
    );
  }

  const filteredStaffOptions = staffOptions.filter((option) => {
    const query = staffSearch.trim().toLowerCase();
    if (!query) return true;
    return option.display_name.toLowerCase().includes(query) || (option.email ?? '').toLowerCase().includes(query);
  });

  const toggleStaffRecipient = (staffId: string, checked: boolean) => {
    setStaffRecipientIds((current) => (
      checked ? [...new Set([...current, staffId])] : current.filter((value) => value !== staffId)
    ));
  };

  return (
    <AdminPageLayout
      title={formId ? (language === 'en' ? 'Edit Form' : 'Formular bearbeiten') : (language === 'en' ? 'New Form' : 'Neues Formular')}
      description={language === 'en'
        ? 'Define the form JSON schema, share settings, and agent instructions.'
        : 'Definiere das JSON-Schema des Formulars, die Share-Einstellungen und die Agent-Anweisungen.'}
      icon={ClipboardList}
      actions={(
        <div className="flex items-center gap-2">
          <Button asChild variant="outline">
            <Link to="/forms">
              <ArrowLeft className="mr-2 h-4 w-4" />
              {language === 'en' ? 'Back' : 'Zurück'}
            </Link>
          </Button>
          <Button onClick={() => void handleSave()} disabled={isSaving}>
            {isSaving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />}
            {language === 'en' ? 'Save form' : 'Formular speichern'}
          </Button>
        </div>
      )}
    >
      <div className="space-y-4">
        <WhoCanViewPanel
          entityType="form"
          entityId={formId && formId !== 'new' ? formId : null}
          entityName={name}
        />
      </div>
      <div className="grid gap-6 xl:grid-cols-[1.2fr_0.8fr]">
        <AdminCard title={language === 'en' ? 'Definition' : 'Definition'} icon={ClipboardList} iconColor="from-emerald-500 to-teal-600">
          <div className="space-y-6">
            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="form-name">{language === 'en' ? 'Name' : 'Name'}</Label>
                <Input id="form-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="Lead Capture" />
              </div>
              <div className="grid gap-4 grid-cols-2">
                <div className="space-y-2">
                  <Label>{language === 'en' ? 'Type' : 'Typ'}</Label>
                  {type === 'registration' ? (
                    <Input readOnly disabled value={language === 'en' ? 'Registration form' : 'Registrierungsformular'} />
                  ) : (
                  <Select value={type} onValueChange={(value) => {
                    const newType = value as FormRecord['type'];
                    setType(newType);
                    if (newType === 'poll') {
                      setShareEnabled(true);
                    }
                  }}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="form">
                        <div className="flex items-center gap-2">
                          <ClipboardList className="h-3.5 w-3.5" />
                          {language === 'en' ? 'Standard Form' : 'Standard-Formular'}
                        </div>
                      </SelectItem>
                      <SelectItem value="poll">
                        <div className="flex items-center gap-2">
                          <BarChart4 className="h-3.5 w-3.5" />
                          {language === 'en' ? 'Poll / Vote' : 'Abstimmung / Poll'}
                        </div>
                      </SelectItem>
                    </SelectContent>
                  </Select>
                  )}
                </div>
                <div className="space-y-2">
                  <Label>{language === 'en' ? 'Status' : 'Status'}</Label>
                  <Select value={status} onValueChange={(value) => setStatus(value as FormRecord['status'])}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="published">Published</SelectItem>
                      <SelectItem value="archived">Archived</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor="form-description">{language === 'en' ? 'Description' : 'Beschreibung'}</Label>
              <Textarea id="form-description" value={description} onChange={(event) => setDescription(event.target.value)} rows={3} />
            </div>

            {type === 'poll' && (
              <div className="rounded-2xl border bg-gradient-to-br from-blue-50 via-white to-cyan-50 p-5 dark:from-slate-950 dark:via-slate-900 dark:to-slate-900">
                <div className="mb-4 flex items-start gap-3">
                  <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-gradient-to-br from-blue-500 to-cyan-600 text-white shadow-sm">
                    <Users className="h-5 w-5" />
                  </div>
                  <div>
                    <h3 className="text-lg font-semibold">
                      {language === 'en' ? 'Participant Configuration' : 'Teilnehmer-Konfiguration'}
                    </h3>
                    <p className="text-sm text-muted-foreground">
                      {language === 'en'
                        ? 'Define how names are collected. Turning on anonymous mode makes the name field optional.'
                        : 'Definiere, wie Namen erfasst werden. Der anonyme Modus macht das Namensfeld optional.'}
                    </p>
                  </div>
                </div>

                <div className="grid gap-4 md:grid-cols-2">
                  <div className="space-y-4 rounded-xl border bg-background/80 p-4">
                    <div className="flex items-center justify-between">
                      <div>
                        <Label>{language === 'en' ? 'Anonymous Mode' : 'Anonymer Modus'}</Label>
                        <p className="text-xs text-muted-foreground">
                          {language === 'en' ? 'Participants remain anonymous.' : 'Teilnehmer bleiben anonym.'}
                        </p>
                      </div>
                      <Switch 
                        checked={allowAnonymous} 
                        onCheckedChange={(checked) => {
                          setAllowAnonymous(checked);
                          // Sync with participant_name field in schema if it exists
                          const updatedFields = builderFields.map(f => 
                            f.name === 'participant_name' ? { ...f, required: !checked } : f
                          );
                          handleBuilderChange(updatedFields);
                        }} 
                      />
                    </div>
                  </div>

                  <div className="flex items-center justify-center rounded-xl border border-dashed p-4">
                    <Button 
                      variant="outline" 
                      size="sm"
                      onClick={() => {
                        handleBuilderChange(ensureParticipantNameField(builderFields, true));
                        toast.success(language === 'en' ? 'Name field added to schema.' : 'Namensfeld zum Schema hinzugefügt.');
                      }}
                      disabled={builderFields.some(f => f.name === 'participant_name')}
                    >
                      <Plus className="mr-2 h-4 w-4" />
                      {language === 'en' ? 'Add Standard Name Field' : 'Standard Namensfeld hinzufügen'}
                    </Button>
                  </div>
              {formId && (
                <EntityActionsRow
                  entityType="form"
                  entityId={formId}
                  tenantId={tenantId}
                />
              )}
                </div>
              </div>
            )}

            <div className="space-y-2">
              <Label>{language === 'en' ? 'Workspace' : 'Workspace'}</Label>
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
                  ? 'This controls which tenant can manage the form, notifications, and embedded page connections.'
                  : 'Dies steuert, welcher Tenant das Formular, Benachrichtigungen und eingebettete Seitenverknüpfungen verwalten kann.'}
              </p>
            </div>

            {type !== 'registration' && (
            <div className="grid gap-4 md:grid-cols-2">
              <div className="rounded-lg border p-4 space-y-3">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <Label>{language === 'en' ? 'Share page' : 'Share-Seite'}</Label>
                    <p className="text-xs text-muted-foreground">
                      {language === 'en' ? 'Expose this form at a public or authenticated ServiceCMS URL.' : 'Stelle dieses Formular unter einer öffentlichen oder authentifizierten ServiceCMS-URL bereit.'}
                    </p>
                  </div>
                  <Switch checked={shareEnabled} onCheckedChange={setShareEnabled} />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="share-slug">{language === 'en' ? 'Share slug' : 'Share-Slug'}</Label>
                  <Input id="share-slug" value={shareSlug} onChange={(event) => setShareSlug(event.target.value)} disabled={!shareEnabled} placeholder="contact-form" />
                </div>
              </div>

              <div className="rounded-lg border p-4 space-y-3">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <Label>{language === 'en' ? 'Agent API' : 'Agent-API'}</Label>
                    <p className="text-xs text-muted-foreground">
                      {language === 'en' ? 'Allow GET/POST form access through the worker API.' : 'Erlaube GET/POST-Zugriff auf das Formular über die Worker-API.'}
                    </p>
                  </div>
                  <Switch checked={apiEnabled} onCheckedChange={setApiEnabled} />
                </div>

                <div className="flex items-center justify-between gap-3 rounded-md bg-muted/40 p-3">
                  <div>
                    <Label>{language === 'en' ? 'Authentication required' : 'Authentifizierung erforderlich'}</Label>
                    <p className="text-xs text-muted-foreground">
                      {language === 'en' ? 'One setting applies to both share page and REST submissions.' : 'Eine Einstellung gilt sowohl für die Share-Seite als auch für REST-Submits.'}
                    </p>
                  </div>
                  <Switch checked={requiresAuth} onCheckedChange={setRequiresAuth} />
                </div>

                <div className="flex items-center justify-between gap-3 rounded-md bg-muted/40 p-3">
                  <div>
                    <Label>{language === 'en' ? 'Publish token required' : 'Publish-Token erforderlich'}</Label>
                    <p className="text-xs text-muted-foreground">
                      {language === 'en'
                        ? 'Public reads require a publish token from the API administration.'
                        : 'Öffentliche Abrufe erfordern ein Publish-Token aus der API-Verwaltung.'}
                    </p>
                  </div>
                  <Switch checked={apiTokenRequired} onCheckedChange={setApiTokenRequired} />
                </div>

                {apiEnabled && (
                  <div className="space-y-2 rounded-md bg-muted/40 p-3">
                    <div>
                      <Label>{language === 'en' ? 'API answer endpoint' : 'API-Antwort-Endpunkt'}</Label>
                      <p className="text-xs text-muted-foreground">
                        {language === 'en'
                          ? 'Send answers via POST with { "answers": { … } } to connect any frontend.'
                          : 'Antworten per POST mit { "answers": { … } } senden, um ein beliebiges Frontend anzubinden.'}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <Input
                        readOnly
                        value={answerEndpointUrl}
                        className="font-mono text-xs"
                        onFocus={(event) => event.currentTarget.select()}
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="icon"
                        onClick={() => void copyAnswerEndpoint()}
                        aria-label={language === 'en' ? 'Copy endpoint URL' : 'Endpunkt-URL kopieren'}
                      >
                        {endpointCopied ? <Check className="h-4 w-4 text-emerald-600" /> : <Copy className="h-4 w-4" />}
                      </Button>
                    </div>
                    {!formId && (
                      <p className="text-xs text-muted-foreground">
                        {language === 'en'
                          ? 'The slug is finalized when the form is saved.'
                          : 'Der Slug wird beim Speichern des Formulars final festgelegt.'}
                      </p>
                    )}
                    {requiresAuth && (
                      <p className="text-xs text-muted-foreground">
                        {language === 'en'
                          ? 'Requires an Authorization: Bearer token because authentication is enabled.'
                          : 'Erfordert einen Authorization-Bearer-Token, da Authentifizierung aktiviert ist.'}
                      </p>
                    )}
                  </div>
                )}
              </div>
            </div>
            )}

            <div className="rounded-2xl border bg-gradient-to-br from-amber-50 via-white to-orange-50 p-5 dark:from-slate-950 dark:via-slate-900 dark:to-slate-900">
              <div className="mb-4 flex items-start gap-3">
                <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-gradient-to-br from-amber-500 to-orange-600 text-white shadow-sm">
                  <Bell className="h-5 w-5" />
                </div>
                <div>
                  <h3 className="text-lg font-semibold">
                    {type === 'registration'
                      ? (language === 'en' ? 'Registration mails' : 'Registrierungs-Mails')
                      : (language === 'en' ? 'Submission notifications' : 'Benachrichtigungen bei Einreichungen')}
                  </h3>
                  <p className="text-sm text-muted-foreground">
                    {type === 'registration'
                      ? (language === 'en'
                        ? 'The confirmation mail to the registered person is sent on every acceptance. Optionally, owner and staff are notified as well.'
                        : 'Die Bestätigungsmail an die registrierte Person wird bei jeder Annahme versendet. Optional werden zusätzlich Besitzer und Mitarbeiter benachrichtigt.')
                      : (language === 'en'
                        ? 'Choose who receives e-mail alerts when this form is submitted.'
                        : 'Lege fest, wer bei einer Einreichung dieses Formulars per E-Mail informiert wird.')}
                  </p>
                </div>
              </div>

              <div className="grid gap-4 lg:grid-cols-[0.92fr_1.08fr]">
                <div className="space-y-3 rounded-xl border bg-background/80 p-4">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <Label>{language === 'en' ? 'Notify form owner' : 'Formularbesitzer benachrichtigen'}</Label>
                      <p className="text-xs text-muted-foreground">
                        {language === 'en'
                          ? 'Sends the alert to the owner account of this form.'
                          : 'Sendet die Benachrichtigung an das Besitzerkonto dieses Formulars.'}
                      </p>
                    </div>
                    <Switch checked={notifyOwner} onCheckedChange={setNotifyOwner} />
                  </div>

                  <div className="flex items-center justify-between gap-3 rounded-lg bg-muted/40 p-3">
                    <div>
                      <Label>{language === 'en' ? 'Notify staff recipients' : 'Mitarbeiter benachrichtigen'}</Label>
                      <p className="text-xs text-muted-foreground">
                        {language === 'en'
                          ? 'Use the recipient list to notify specific staff records.'
                          : 'Verwende die Empfängerliste, um bestimmte Mitarbeiter-Einträge zu benachrichtigen.'}
                      </p>
                    </div>
                    <Switch checked={notifyStaff} onCheckedChange={setNotifyStaff} />
                  </div>

                  {type !== 'registration' && (
                  <>
                  <div className="flex items-center justify-between gap-3 rounded-lg bg-muted/40 p-3">
                    <div>
                      <Label>{language === 'en' ? 'Delete answer after e-mail delivery' : 'Antwort nach E-Mail-Versand löschen'}</Label>
                      <p className="text-xs text-muted-foreground">
                        {language === 'en'
                          ? 'Removes the saved answer after all notification e-mails for that submission were sent successfully.'
                          : 'Entfernt die gespeicherte Antwort, nachdem alle Benachrichtigungs-E-Mails dieser Einreichung erfolgreich versendet wurden.'}
                      </p>
                    </div>
                    <Switch checked={deleteAnswerAfterEmail} onCheckedChange={setDeleteAnswerAfterEmail} />
                  </div>

                  <div className="flex items-center justify-between gap-3 rounded-lg bg-muted/40 p-3">
                    <div>
                      <Label htmlFor="reply-to-submitter">{language === 'en' ? 'Reply to the form submitter' : 'Antworten an den Absender des Formulares'}</Label>
                      <p className="text-xs text-muted-foreground">
                        {replyToEmailField
                          ? (language === 'en'
                            ? `Sets the reply-to of notification e-mails to the address submitted in the "${replyToEmailField.label}" block, overriding the standard reply-to e-mail.`
                            : `Setzt das Reply-To der Benachrichtigungs-E-Mails auf die im Block "${replyToEmailField.label}" angegebene Adresse und überschreibt die Standard Reply-To E-Mail.`)
                          : (language === 'en'
                            ? 'Marks an e-mail block as the sender address. Add an e-mail block and enable "Direct e-mail replies to this address" there.'
                            : 'Markiert einen E-Mail-Block als Absenderadresse. Aktiviere dafür im E-Mail-Block "E-Mail-Antworten an diese Adresse richten".')}
                      </p>
                    </div>
                    <Switch id="reply-to-submitter" checked={Boolean(replyToEmailField)} onCheckedChange={handleReplyToSubmitterChange} />
                  </div>
                  </>
                  )}

                  <div className="flex items-center justify-between gap-3 rounded-lg bg-muted/40 p-3">
                    <div className="min-w-0">
                      <Label>{language === 'en' ? 'Notification message' : 'Benachrichtigungstext'}</Label>
                      <p className="text-xs text-muted-foreground">
                        {notificationMessageHtml || notificationSubject
                          ? (language === 'en' ? 'Custom subject or message active for the owner/staff notification.' : 'Eigener Betreff oder Text für die Benachrichtigung an Besitzer/Mitarbeiter aktiv.')
                          : (language === 'en' ? 'The standard notification message is used.' : 'Es wird der Standard-Benachrichtigungstext verwendet.')}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {(notificationMessageHtml || notificationSubject) && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setNotificationMessageHtml(null);
                            setNotificationSubject(null);
                          }}
                          title={language === 'en' ? 'Reset to the standard subject and message' : 'Auf Standard-Betreff und -text zurücksetzen'}
                        >
                          {language === 'en' ? 'Reset' : 'Zurücksetzen'}
                        </Button>
                      )}
                      <Button type="button" variant="outline" size="sm" onClick={() => setMessageEditorTarget('notification')}>
                        {language === 'en' ? 'Edit' : 'Anpassen'}
                      </Button>
                    </div>
                  </div>

                  {type === 'registration' ? (
                    <div className="flex items-center justify-between gap-3 rounded-lg bg-muted/40 p-3">
                      <div className="min-w-0">
                        <Label>{language === 'en' ? 'Confirmation mail' : 'Bestätigungsmail'}</Label>
                        <p className="text-xs text-muted-foreground">
                          {confirmationMessageHtml || confirmationSubject
                            ? (language === 'en' ? 'Custom subject or message active for the registration confirmation mail.' : 'Eigener Betreff oder Text für die Registrierungs-Bestätigungsmail aktiv.')
                            : (language === 'en' ? 'The standard welcome mail with the login link is used.' : 'Es wird die Standard-Begrüßungsmail mit dem Anmeldelink verwendet.')}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        {(confirmationMessageHtml || confirmationSubject) && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => {
                              setConfirmationMessageHtml(null);
                              setConfirmationSubject(null);
                            }}
                            title={language === 'en' ? 'Reset to the standard subject and message' : 'Auf Standard-Betreff und -text zurücksetzen'}
                          >
                            {language === 'en' ? 'Reset' : 'Zurücksetzen'}
                          </Button>
                        )}
                        <Button type="button" variant="outline" size="sm" onClick={() => setMessageEditorTarget('confirmation')}>
                          {language === 'en' ? 'Edit' : 'Anpassen'}
                        </Button>
                      </div>
                    </div>
                  ) : (
                  <>
                  <div className="flex items-center justify-between gap-3 rounded-lg bg-muted/40 p-3">
                    <div>
                      <Label htmlFor="send-confirmation-copy">{language === 'en' ? 'Send confirmation copy to the form submitter' : 'Bestätigungskopie an den Absender des Formulares senden'}</Label>
                      <p className="text-xs text-muted-foreground">
                        {replyToEmailField
                          ? (language === 'en'
                            ? `Sends a summary of the submission as a confirmation copy to the address in the "${replyToEmailField.label}" block.`
                            : `Sendet eine Zusammenfassung der Einreichung als Bestätigungskopie an die Adresse im Block "${replyToEmailField.label}".`)
                          : (language === 'en'
                            ? 'Requires an e-mail block marked as the sender address. Add an e-mail block and enable "Direct e-mail replies to this address" there.'
                            : 'Benötigt einen als Absenderadresse markierten E-Mail-Block. Aktiviere dafür im E-Mail-Block "E-Mail-Antworten an diese Adresse richten".')}
                      </p>
                    </div>
                    <Switch id="send-confirmation-copy" checked={sendConfirmation} onCheckedChange={setSendConfirmation} />
                  </div>

                  <div className={`flex items-center justify-between gap-3 rounded-lg bg-muted/40 p-3 ${sendConfirmation ? '' : 'opacity-60'}`}>
                    <div className="min-w-0">
                      <Label>{language === 'en' ? 'Confirmation message' : 'Bestätigungstext'}</Label>
                      <p className="text-xs text-muted-foreground">
                        {confirmationMessageHtml || confirmationSubject
                          ? (language === 'en' ? 'Custom subject or message active for the confirmation copy to the submitter.' : 'Eigener Betreff oder Text für die Bestätigungskopie an den Absender aktiv.')
                          : (language === 'en' ? 'The standard confirmation message is used.' : 'Es wird der Standard-Bestätigungstext verwendet.')}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {(confirmationMessageHtml || confirmationSubject) && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setConfirmationMessageHtml(null);
                            setConfirmationSubject(null);
                          }}
                          title={language === 'en' ? 'Reset to the standard subject and message' : 'Auf Standard-Betreff und -text zurücksetzen'}
                        >
                          {language === 'en' ? 'Reset' : 'Zurücksetzen'}
                        </Button>
                      )}
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={!sendConfirmation}
                        onClick={() => setMessageEditorTarget('confirmation')}
                      >
                        {language === 'en' ? 'Edit' : 'Anpassen'}
                      </Button>
                    </div>
                  </div>
                  </>
                  )}

                  <div className="flex items-center justify-between gap-3 rounded-lg bg-muted/40 p-3">
                    <div>
                      <Label htmlFor="override-sender">{language === 'en' ? 'Override sender name' : 'Absender überschreiben'}</Label>
                      <p className="text-xs text-muted-foreground">
                        {type === 'registration'
                          ? (language === 'en'
                            ? 'Replaces the standard sender name of the registration confirmation mail. The sender e-mail always stays the standard configured under Administration → Connections.'
                            : 'Ersetzt den Standard-Absendernamen der Registrierungs-Bestätigungsmail. Die Absender-E-Mail bleibt immer der unter Verwaltung → Verbindungen konfigurierte Standard.')
                          : (language === 'en'
                            ? 'Replaces the standard sender name of notification e-mails for this form. The sender e-mail always stays the standard configured under Administration → Connections.'
                            : 'Ersetzt den Standard-Absendernamen der Benachrichtigungs-E-Mails dieses Formulares. Die Absender-E-Mail bleibt immer der unter Verwaltung → Verbindungen konfigurierte Standard.')}
                      </p>
                    </div>
                    <Switch id="override-sender" checked={overrideSender} onCheckedChange={setOverrideSender} />
                  </div>

                  {overrideSender && (
                    <div className="grid gap-3 rounded-lg border bg-background/60 p-3">
                      <div className="space-y-1.5">
                        <Label htmlFor="custom-from-name">{language === 'en' ? 'Sender name' : 'Absendername'}</Label>
                        <Input
                          id="custom-from-name"
                          value={customFromName}
                          onChange={(event) => setCustomFromName(event.target.value)}
                          placeholder={language === 'en' ? 'e.g. Acme Support' : 'z.B. Acme Support'}
                        />
                      </div>
                    </div>
                  )}

                  <div className="flex flex-wrap gap-2">
                    {notifyOwner && <Badge>{language === 'en' ? 'Owner enabled' : 'Besitzer aktiv'}</Badge>}
                    {notifyStaff && <Badge variant="secondary">{staffRecipientIds.length} {language === 'en' ? 'staff selected' : 'Mitarbeiter ausgewählt'}</Badge>}
                    {deleteAnswerAfterEmail && (
                      <Badge variant="outline">{language === 'en' ? 'Auto-delete answers' : 'Antworten automatisch löschen'}</Badge>
                    )}
                    {replyToEmailField && (
                      <Badge variant="secondary">{language === 'en' ? `Reply-To: ${replyToEmailField.name}` : `Reply-To: ${replyToEmailField.name}`}</Badge>
                    )}
                    {type !== 'registration' && sendConfirmation && (
                      <Badge variant="secondary">{language === 'en' ? 'Confirmation copy enabled' : 'Bestätigungskopie aktiv'}</Badge>
                    )}
                    {type === 'registration' && (confirmationMessageHtml || confirmationSubject) && (
                      <Badge variant="secondary">{language === 'en' ? 'Custom confirmation mail' : 'Eigene Bestätigungsmail'}</Badge>
                    )}
                    {overrideSender && customFromName.trim() && (
                      <Badge variant="outline">
                        {language === 'en' ? 'Sender name:' : 'Absendername:'}
                        {' '}
                        {customFromName.trim()}
                      </Badge>
                    )}
                    {!notifyOwner && !notifyStaff && type !== 'registration' && (
                      <Badge variant="outline">{language === 'en' ? 'No e-mail notifications' : 'Keine E-Mail-Benachrichtigungen'}</Badge>
                    )}
                  </div>
                </div>

                <div className="space-y-3 rounded-xl border bg-background/80 p-4">
                  <div className="flex items-center gap-2">
                    <Users className="h-4 w-4 text-muted-foreground" />
                    <Label htmlFor="staff-recipient-search">{language === 'en' ? 'Staff recipients' : 'Mitarbeiter-Empfänger'}</Label>
                  </div>

                  <Input
                    id="staff-recipient-search"
                    value={staffSearch}
                    onChange={(event) => setStaffSearch(event.target.value)}
                    placeholder={language === 'en' ? 'Search by name or e-mail' : 'Nach Name oder E-Mail suchen'}
                    disabled={staffOptionsLoading}
                  />

                  <div className="max-h-72 space-y-2 overflow-y-auto rounded-xl border bg-muted/20 p-2">
                    {staffOptionsLoading && (
                      <div className="flex items-center gap-2 px-2 py-3 text-sm text-muted-foreground">
                        <Loader2 className="h-4 w-4 animate-spin" />
                        {language === 'en' ? 'Loading staff...' : 'Lade Mitarbeiter...'}
                      </div>
                    )}

                    {!staffOptionsLoading && filteredStaffOptions.length === 0 && (
                      <p className="px-2 py-3 text-sm text-muted-foreground">
                        {language === 'en' ? 'No matching staff found.' : 'Keine passenden Mitarbeiter gefunden.'}
                      </p>
                    )}

                    {!staffOptionsLoading && filteredStaffOptions.map((option) => {
                      const checked = staffRecipientIds.includes(option.id);
                      return (
                        <label
                          key={option.id}
                          className={`flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition-colors ${checked ? 'border-amber-300 bg-amber-50/80 dark:border-amber-800 dark:bg-amber-950/30' : 'bg-background hover:bg-muted/50'} ${!notifyStaff ? 'opacity-60' : ''}`}
                        >
                          <Checkbox
                            checked={checked}
                            onCheckedChange={(value) => toggleStaffRecipient(option.id, Boolean(value))}
                            disabled={!notifyStaff}
                            className="mt-0.5"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-medium">{option.display_name}</span>
                              {option.email && <Badge variant="outline">{option.email}</Badge>}
                            </div>
                            <p className="mt-1 text-xs text-muted-foreground">
                              {option.account_user_id
                                ? (language === 'en' ? 'Linked to a user account.' : 'Mit einem Benutzerkonto verknüpft.')
                                : (language === 'en' ? 'Standalone staff record.' : 'Eigenständiger Mitarbeiter-Eintrag.')}
                            </p>
                          </div>
                        </label>
                      );
                    })}
                  </div>
                </div>
              </div>
            </div>

            {type === 'poll' && (
              <div className="rounded-2xl border bg-gradient-to-br from-blue-50 via-white to-cyan-50 p-5 dark:from-slate-950 dark:via-slate-900 dark:to-slate-900">
                <div className="mb-4 flex items-start gap-3">
                  <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-gradient-to-br from-blue-500 to-cyan-600 text-white shadow-sm">
                    <Clock className="h-5 w-5" />
                  </div>
                  <div>
                    <h3 className="text-lg font-semibold">
                      {language === 'en' ? 'Poll settings' : 'Abstimmungs-Einstellungen'}
                    </h3>
                    <p className="text-sm text-muted-foreground">
                      {language === 'en'
                        ? 'Configure logic for deadlines, voting modes and automated reminders.'
                        : 'Konfiguriere Deadlines, Abstimmungs-Modi und automatisierte Erinnerungen.'}
                    </p>
                  </div>
                </div>

                <div className="grid gap-4 md:grid-cols-2">
                  <div className="space-y-3 rounded-xl border bg-background/80 p-4">
                    <Label>{language === 'en' ? 'Voting Mode' : 'Abstimmungs-Modus'}</Label>
                    <Select value={votingMode} onValueChange={(v) => setVotingMode(v as 'live' | 'deadline')}>
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="live">
                          <div className="flex flex-col text-left">
                            <span className="font-medium">{language === 'en' ? 'Live Results' : 'Ergebnisse sofort sichtbar'}</span>
                            <span className="text-xs text-muted-foreground">{language === 'en' ? 'Participants see results after voting.' : 'Teilnehmer sehen Ergebnisse sofort nach Abgabe.'}</span>
                          </div>
                        </SelectItem>
                        <SelectItem value="deadline">
                          <div className="flex flex-col text-left">
                            <span className="font-medium">{language === 'en' ? 'Hidden until Deadline' : 'Sichtbar nach Frist'}</span>
                            <span className="text-xs text-muted-foreground">{language === 'en' ? 'Results only published after the deadline ends.' : 'Ergebnisse werden erst nach Ablauf der Frist veröffentlicht.'}</span>
                          </div>
                        </SelectItem>
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="space-y-3 rounded-xl border bg-background/80 p-4">
                    <Label>{language === 'en' ? 'Deadline' : 'Frist / Deadline'}</Label>
                    <Input 
                      type="datetime-local" 
                      value={deadlineAt} 
                      onChange={(e) => setDeadlineAt(e.target.value)} 
                    />
                    <p className="text-[10px] text-muted-foreground">
                      {language === 'en' ? 'Optional. If set, no votes will be accepted after this date.' : 'Optional. Wenn gesetzt, werden nach diesem Datum keine Stimmen mehr angenommen.'}
                    </p>
                  </div>

                  <div className="md:col-span-2 space-y-3 rounded-xl border bg-background/80 p-4">
                    <div className="flex items-center justify-between">
                      <div>
                        <Label>{language === 'en' ? 'E-Mail Reminders' : 'E-Mail Erinnerungen'}</Label>
                        <p className="text-xs text-muted-foreground">
                          {language === 'en' ? 'Send automated reminders to staff who haven\'t voted yet.' : 'Sende automatische Erinnerungen an Mitarbeiter, die noch nicht abgestimmt haben.'}
                        </p>
                      </div>
                      <Select 
                        value={reminderInterval || 'off'} 
                        onValueChange={(v) => setReminderInterval(v === 'off' ? null : v)}
                      >
                        <SelectTrigger className="w-[180px]">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="off">{language === 'en' ? 'No reminders' : 'Keine Erinnerungen'}</SelectItem>
                          <SelectItem value="24h">{language === 'en' ? 'Every 24 hours' : 'Alle 24 Stunden'}</SelectItem>
                          <SelectItem value="48h">{language === 'en' ? 'Every 48 hours' : 'Alle 48 Stunden'}</SelectItem>
                          <SelectItem value="72h">{language === 'en' ? 'Every 72 hours' : 'Alle 3 Tage'}</SelectItem>
                          <SelectItem value="7d">{language === 'en' ? 'Weekly' : 'Wöchentlich'}</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    {reminderInterval && !notifyStaff && (
                      <div className="flex items-center gap-2 text-xs text-amber-600 font-medium bg-amber-50 p-2 rounded border border-amber-200">
                        <AlertCircle className="h-3 w-3" />
                        {language === 'en' ? 'Reminders require "Notify staff recipients" or "Notify form owner" to be enabled.' : 'Erinnerungen benötigen aktivierte "Mitarbeiter benachrichtigen" oder "Formularbesitzer benachrichtigen" Einstellungen.'}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

            <div className="space-y-2">
              <Label htmlFor="llm-instructions">LLM Instructions</Label>
              <Textarea
                id="llm-instructions"
                value={llmInstructions}
                onChange={(event) => setLlmInstructions(event.target.value)}
                rows={5}
                placeholder="Explain how agents should fill or validate this form."
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="schema-json">{language === 'en' ? 'Schema JSON' : 'Schema-JSON'}</Label>
              <div className="rounded-2xl border bg-gradient-to-br from-white to-muted/20 p-5 dark:from-slate-950 dark:to-slate-900">
                <div className="mb-4 flex items-center gap-3">
                  <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-emerald-600 text-white shadow-sm">
                    <Wand2 className="h-5 w-5" />
                  </div>
                  <div>
                    <h3 className="text-lg font-semibold">
                      {language === 'en' ? 'Form Builder' : 'Form Builder'}
                    </h3>
                    <p className="text-sm text-muted-foreground">
                      {language === 'en'
                        ? 'Add field blocks above and keep the generated JSON schema below in sync.'
                        : 'Füge oben Feld-Blöcke hinzu und halte das generierte JSON-Schema unten synchron.'}
                    </p>
                  </div>
                </div>
                <FormSchemaBuilder
                  fields={builderFields}
                  language={language}
                  tenantId={tenantId || null}
                  formType={type}
                  onChange={handleBuilderChange}
                />
              </div>

              <Textarea
                id="schema-json"
                value={schemaText}
                onChange={(event) => handleSchemaTextChange(event.target.value)}
                rows={22}
                className="font-mono text-xs"
              />
            </div>
          </div>
        </AdminCard>

        <div className="space-y-6">
          <AdminCard title={language === 'en' ? 'Validation' : 'Validierung'} icon={parsedSchema.valid ? CheckCircle2 : AlertCircle} iconColor={parsedSchema.valid ? 'from-emerald-500 to-teal-600' : 'from-amber-500 to-red-600'}>
            <div className="space-y-4">
              <div className="flex flex-wrap gap-2">
                <Badge variant={parsedSchema.valid ? 'default' : 'destructive'}>
                  {parsedSchema.valid ? (language === 'en' ? 'Schema valid' : 'Schema gültig') : (language === 'en' ? 'Schema invalid' : 'Schema ungültig')}
                </Badge>
                <Badge variant="outline">{parsedSchema.fields.length} fields</Badge>
              </div>

              {parsedSchema.errors.length > 0 && (
                <Alert variant="destructive">
                  <AlertCircle className="h-4 w-4" />
                  <AlertTitle>{language === 'en' ? 'Errors' : 'Fehler'}</AlertTitle>
                  <AlertDescription>
                    <ul className="list-disc pl-4 space-y-1">
                      {parsedSchema.errors.map((error) => <li key={error}>{error}</li>)}
                    </ul>
                  </AlertDescription>
                </Alert>
              )}

              {parsedSchema.warnings.length > 0 && (
                <Alert>
                  <AlertCircle className="h-4 w-4" />
                  <AlertTitle>{language === 'en' ? 'Warnings' : 'Hinweise'}</AlertTitle>
                  <AlertDescription>
                    <ul className="list-disc pl-4 space-y-1">
                      {parsedSchema.warnings.map((warning) => <li key={warning}>{warning}</li>)}
                    </ul>
                  </AlertDescription>
                </Alert>
              )}
            </div>
          </AdminCard>

          <AdminCard title={language === 'en' ? 'Fields Preview' : 'Feldvorschau'} icon={ClipboardList} iconColor="from-slate-700 to-slate-900">
            <div className="space-y-3">
              {parsedSchema.fields.map((field) => (
                <div key={field.name} className="rounded-lg border bg-muted/20 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <p className="font-medium">{field.label}</p>
                      <p className="text-xs text-muted-foreground">{field.name}</p>
                    </div>
                    <div className="flex gap-2">
                      <Badge variant="outline">{field.type}</Badge>
                      {field.required && <Badge>{language === 'en' ? 'Required' : 'Pflichtfeld'}</Badge>}
                    </div>
                  </div>
                  {field.description && (
                    <p className="mt-2 text-sm text-muted-foreground">{field.description}</p>
                  )}
                  {field.options && field.options.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      {field.options.map((option) => <Badge key={option} variant="secondary">{option}</Badge>)}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </AdminCard>
        </div>
      </div>

      <NotificationMessageEditor
        open={messageEditorTarget !== null}
        onOpenChange={(next) => {
          if (!next) setMessageEditorTarget(null);
        }}
        title={messageEditorTarget === 'confirmation'
          ? (type === 'registration'
            ? (language === 'en' ? 'Edit confirmation mail' : 'Bestätigungsmail anpassen')
            : (language === 'en' ? 'Edit confirmation message' : 'Bestätigungstext anpassen'))
          : (language === 'en' ? 'Edit notification message' : 'Benachrichtigungstext anpassen')}
        description={messageEditorTarget === 'confirmation'
          ? (type === 'registration'
            ? (language === 'en' ? 'Compose the confirmation mail that is sent to the registered person after the acceptance was completed. Use blocks for dynamic content such as individual form fields.' : 'Gestalte die Bestätigungsmail, die nach abgeschlossener Annahme an die registrierte Person versendet wird. Nutze Blöcke für dynamische Inhalte wie einzelne Formularfelder.')
            : (language === 'en' ? 'Compose the confirmation copy that is sent to the form submitter. Use blocks for dynamic content such as the answer table or individual fields.' : 'Gestalte die Bestätigungskopie, die an den Absender des Formulares gesendet wird. Nutze Blöcke für dynamische Inhalte wie die Antworttabelle oder einzelne Formularfelder.'))
          : (language === 'en' ? 'Compose the notification e-mail for owner and staff recipients. Use blocks for dynamic content such as the answer table or individual fields.' : 'Gestalte die Benachrichtigungs-E-Mail für Besitzer und Mitarbeiter-Empfänger. Nutze Blöcke für dynamische Inhalte wie die Antworttabelle oder einzelne Formularfelder.')}
        initialHtml={messageEditorTarget === 'confirmation'
          ? (confirmationMessageHtml ?? (type === 'registration' ? DEFAULT_REGISTRATION_CONFIRMATION_TEMPLATE_HTML : DEFAULT_CONFIRMATION_TEMPLATE_HTML))
          : (notificationMessageHtml ?? DEFAULT_NOTIFICATION_TEMPLATE_HTML)}
        defaultHtml={messageEditorTarget === 'confirmation'
          ? (type === 'registration' ? DEFAULT_REGISTRATION_CONFIRMATION_TEMPLATE_HTML : DEFAULT_CONFIRMATION_TEMPLATE_HTML)
          : DEFAULT_NOTIFICATION_TEMPLATE_HTML}
        initialSubject={messageEditorTarget === 'confirmation'
          ? (confirmationSubject ?? (type === 'registration' ? DEFAULT_REGISTRATION_CONFIRMATION_SUBJECT : DEFAULT_CONFIRMATION_SUBJECT))
          : (notificationSubject ?? DEFAULT_NOTIFICATION_SUBJECT)}
        defaultSubject={messageEditorTarget === 'confirmation'
          ? (type === 'registration' ? DEFAULT_REGISTRATION_CONFIRMATION_SUBJECT : DEFAULT_CONFIRMATION_SUBJECT)
          : DEFAULT_NOTIFICATION_SUBJECT}
        additionalTokens={type === 'registration' ? REGISTRATION_TOKENS : undefined}
        fields={builderFields}
        onSave={({ html, subject }) => {
          if (messageEditorTarget === 'confirmation') {
            setConfirmationMessageHtml(html);
            setConfirmationSubject(subject);
          } else {
            setNotificationMessageHtml(html);
            setNotificationSubject(subject);
          }
        }}
      />
    </AdminPageLayout>
  );
};

export default FormEditor;