import { AwsClient } from 'aws4fetch';
import { Hono, type Context } from 'hono';
import { runFormFileNotificationHooks, runFormFileUploadHooks, type FormFileNotificationLink } from '../lib/formFileUploadHooks';
import { buildMediaMountUrl, ensureSupabaseStorageBucket, resolveAllMediaSourceMounts, resolvePrimaryMediaConfig } from '../lib/mediaStorage';
import { buildS3SecretName, getManagedSecretValue } from '../lib/managedSecrets';
import { verifyAuthSession, type VerifiedAuthSession } from '../lib/auth';
import { createSupabaseAdminClient, createSupabaseClient, type Env } from '../lib/supabase';
import { enforcePublishTokenGate } from '../lib/publishTokenGate';
import { hasUsableSubject, hasUsableTemplate, renderTemplateMessage, renderTemplateSubject, type TemplateTokenValue } from '../lib/formMessageTemplate';

const forms = new Hono<{ Bindings: Env }>();

type FormFieldType = 'text' | 'textarea' | 'help-text' | 'image' | 'email' | 'number' | 'file-upload' | 'checkbox' | 'single-select' | 'multi-select' | 'select' | 'radio' | 'date' | 'consent-poll' | 'consent-vote';

export interface FormUploadedFileValue {
  name: string;
  path: string;
  url: string;
  download_url?: string;
  bucket: string;
  content_type: string | null;
  size: number | null;
}

export interface FormFieldDefinition {
  order?: number;
  name: string;
  type: FormFieldType;
  label: string;
  description?: string;
  placeholder?: string;
  meta_description?: string;
  required?: boolean;
  content?: string;
  src?: string;
  alt?: string;
  caption?: string;
  width?: number;
  height?: number;
  options?: string[];
  allow_custom?: boolean;
  upload_provider?: string;
  upload_mount?: string;
  upload_bucket?: string;
  upload_folder?: string;
  reply_to?: boolean;
  /** Locked registration system block (e-mail/username/password) — immutability enforced by the DB schema guard. */
  system?: boolean;
}

export interface FormRow {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  schema: Record<string, unknown>;
  llm_instructions: string | null;
  status: 'published' | 'archived';
  share_enabled: boolean;
  share_slug: string | null;
  requires_auth: boolean;
  api_enabled: boolean;
  api_token_required?: boolean | null;
  allow_anonymous?: boolean;
  type?: 'form' | 'poll' | 'registration';
  voting_mode?: 'live' | 'deadline';
  deadline_at?: string | null;
  reminder_interval?: string | null;
  notification_settings?: Record<string, unknown> | null;
  tenant_id?: string | null;
  owner_user_id?: string | null;
}

interface FormWithTenantRow extends FormRow {
  tenants?: {
    name: string;
    slug?: string;
    organization_slug?: string | null;
  } | null;
}

const normalizeTenantNameSegment = (value: string): string => value
  .toLowerCase()
  .trim()
  .replace(/ä/g, 'ae')
  .replace(/ö/g, 'oe')
  .replace(/ü/g, 'ue')
  .replace(/ß/g, 'ss')
  .replace(/[^a-z0-9\s-]/g, '')
  .replace(/\s+/g, '-')
  .replace(/-+/g, '-')
  .replace(/^-|-$/g, '');

interface NotificationRecipient {
  email: string;
  label: string;
  kind: 'owner' | 'staff';
  staffId?: string;
  userId?: string;
}

interface MailDeliveryJobRow {
  id: string;
}

export type FormAnswerValue = string | number | boolean | string[] | FormUploadedFileValue | Record<string, unknown> | null;

const VALID_FIELD_TYPES = new Set<FormFieldType>([
  'text',
  'textarea',
  'help-text',
  'image',
  'email',
  'number',
  'file-upload',
  'checkbox',
  'single-select',
  'multi-select',
  'select',
  'radio',
  'date',
  'consent-poll',
  'consent-vote',
]);

const DISPLAY_ONLY_FIELD_TYPES = new Set<FormFieldType>(['help-text', 'image']);

/** Field types that carry an `options` list and can therefore allow a custom ("Other") answer. */
const OPTION_FIELD_TYPES = new Set<FormFieldType>(['select', 'radio', 'single-select', 'multi-select']);

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const parseBearerToken = (value: string | undefined): string | undefined => {
  if (!value) return undefined;
  const match = value.match(/^Bearer\s+(.+)$/i);
  return match?.[1];
};

const isPlainObject = (value: unknown): value is Record<string, unknown> => (
  typeof value === 'object' && value !== null && !Array.isArray(value)
);

const isValidEmail = (value: string): boolean => EMAIL_PATTERN.test(value);

const escapeHtml = (value: string): string => value
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;')
  .replaceAll("'", '&#39;');

export const isUploadedFileValue = (value: unknown): value is FormUploadedFileValue => (
  isPlainObject(value)
  && typeof value.name === 'string'
  && typeof value.path === 'string'
  && typeof value.url === 'string'
  && (value.download_url === undefined || typeof value.download_url === 'string')
  && typeof value.bucket === 'string'
  && (value.content_type === null || typeof value.content_type === 'string')
  && (value.size === null || typeof value.size === 'number')
);

const formatAnswerValue = (value: string | number | boolean | string[] | FormUploadedFileValue | unknown | null): string => {
  if (Array.isArray(value)) return value.length > 0 ? value.join(', ') : '-';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (isPlainObject(value) && 'position' in value) {
    const pos = String(value.position || 'Unknown');
    return value.reason ? `${pos} (${value.reason})` : pos;
  }
  if (isUploadedFileValue(value)) {
    const preferredUrl = value.download_url || value.url;
    return preferredUrl ? `${value.name} (${preferredUrl})` : value.name;
  }
  if (value === null || value === '') return '-';
  return String(value);
};

const buildAnswerSummaryText = (
  fields: FormFieldDefinition[],
  answers: Record<string, FormAnswerValue>,
): string => fields
  .map((field) => `${field.label}: ${formatAnswerValue(answers[field.name] ?? null)}`)
  .join('\n');

const buildAnswerSummaryHtml = (
  fields: FormFieldDefinition[],
  answers: Record<string, FormAnswerValue>,
): string => fields
  .map((field) => `<tr><td style="padding:8px 12px;border:1px solid #d9d9d9;font-weight:600;vertical-align:top;">${escapeHtml(field.label)}</td><td style="padding:8px 12px;border:1px solid #d9d9d9;">${escapeHtml(formatAnswerValue(answers[field.name] ?? null))}</td></tr>`)
  .join('');

const buildFileLinksBlock = (fileLinks: FormFileNotificationLink[]): { html: string; text: string } => {
  if (fileLinks.length === 0) return { html: '', text: '' };
  const text = ['', 'PluraDash downloads:', ...fileLinks.map((link) => `- ${link.fieldLabel}: ${link.fileName} (${link.url})`)].join('\n');
  const html = [
    '<div style="margin:16px 0;">',
    '<p style="font-weight:600;margin:0 0 8px 0;">PluraDash downloads</p>',
    '<ul style="margin:0;padding-left:20px;">',
    ...fileLinks.map((link) => `<li><a href="${escapeHtml(link.url)}" target="_blank" rel="noreferrer">${escapeHtml(link.fieldLabel)}: ${escapeHtml(link.fileName)}</a></li>`),
    '</ul>',
    '</div>',
  ].join('');
  return { html, text };
};

const buildMetadataBlock = (input: {
  answerId: string;
  formSlug: string;
  submittedVia: 'share' | 'api' | 'page' | 'registration';
  sourceSlug: string | null;
}): { html: string; text: string } => {
  const sourceLine = input.sourceSlug ? `Quelle: ${input.sourceSlug}` : 'Quelle: -';
  const htmlSource = input.sourceSlug ? escapeHtml(input.sourceSlug) : '-';
  const html = [
    '<span style="display:block;margin:24px 0 0 0;padding-top:12px;border-top:1px solid #e5e7eb;">',
    '<span style="display:block;font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:0.05em;color:#9ca3af;margin:0 0 6px 0;">Metadaten</span>',
    '<table style="border-collapse:collapse;font-size:11px;color:#9ca3af;">',
    `<tr><td style="padding:2px 12px 2px 0;">Antwort-ID</td><td style="padding:2px 0;">${escapeHtml(input.answerId)}</td></tr>`,
    `<tr><td style="padding:2px 12px 2px 0;">Formular-Slug</td><td style="padding:2px 0;">${escapeHtml(input.formSlug)}</td></tr>`,
    `<tr><td style="padding:2px 12px 2px 0;">Eingangskanal</td><td style="padding:2px 0;">${escapeHtml(input.submittedVia)}</td></tr>`,
    `<tr><td style="padding:2px 12px 2px 0;">Quelle</td><td style="padding:2px 0;">${htmlSource}</td></tr>`,
    '</table>',
    '</span>',
  ].join('');
  const text = [
    'Metadaten:',
    `Antwort-ID: ${input.answerId}`,
    `Formular-Slug: ${input.formSlug}`,
    `Eingangskanal: ${input.submittedVia}`,
    sourceLine,
  ].join('\n');
  return { html, text };
};

const buildNotificationContent = (input: {
  form: FormRow;
  fields: FormFieldDefinition[];
  answers: Record<string, FormAnswerValue>;
  fileLinks: FormFileNotificationLink[];
  answerId: string;
  submittedVia: 'share' | 'api' | 'page' | 'registration';
  sourceSlug: string | null;
  recipientLabel: string;
}): { subject: string; text: string; html: string } => {
  const answerSummaryText = buildAnswerSummaryText(input.fields, input.answers);
  const answerSummaryHtml = buildAnswerSummaryHtml(input.fields, input.answers);
  const fileLinksBlock = buildFileLinksBlock(input.fileLinks);
  const fileLinksText = fileLinksBlock.text ? ['', fileLinksBlock.text] : [];
  const metadataBlock = buildMetadataBlock({
    answerId: input.answerId,
    formSlug: input.form.slug,
    submittedVia: input.submittedVia,
    sourceSlug: input.sourceSlug,
  });
  const subject = `Neue Formularantwort: ${input.form.name}`;
  const text = [
    `Hallo ${input.recipientLabel},`,
    '',
    `fuer das Formular "${input.form.name}" wurde eine neue Antwort gespeichert.`,
    '',
    'Antworten:',
    answerSummaryText,
    ...fileLinksText,
    '',
    metadataBlock.text,
  ].join('\n');
  const html = [
    '<div style="font-family:Arial,sans-serif;line-height:1.5;color:#1f2937;">',
    `<p>Hallo ${escapeHtml(input.recipientLabel)},</p>`,
    `<p>fuer das Formular <strong>${escapeHtml(input.form.name)}</strong> wurde eine neue Antwort gespeichert.</p>`,
    '<table style="border-collapse:collapse;margin:16px 0;width:100%;max-width:720px;">',
    '<thead><tr><th colspan="2" style="text-align:left;padding:8px 12px;border:1px solid #d9d9d9;background:#f3f4f6;">Antworten</th></tr></thead>',
    `<tbody>${answerSummaryHtml}</tbody>`,
    '</table>',
    fileLinksBlock.html,
    metadataBlock.html,
    '</div>',
  ].join('');

  return { subject, text, html };
};

const resolveOwnerRecipient = async (
  admin: Awaited<ReturnType<typeof createSupabaseAdminClient>>,
  form: FormRow,
): Promise<NotificationRecipient | null> => {
  if (!form.owner_user_id) return null;

  const [{ data: ownerUser, error: ownerUserError }, { data: ownerProfile, error: ownerProfileError }] = await Promise.all([
    admin.auth.admin.getUserById(form.owner_user_id),
    admin
      .from('user_profile')
      .select('Username')
      .eq('user_id', form.owner_user_id)
      .maybeSingle(),
  ]);

  if (ownerUserError) throw new Error(ownerUserError.message);
  if (ownerProfileError) throw new Error(ownerProfileError.message);

  const email = ownerUser.user?.email?.trim() ?? '';
  if (!isValidEmail(email)) return null;

  return {
    email,
    label: typeof ownerProfile?.Username === 'string' && ownerProfile.Username.trim() ? ownerProfile.Username.trim() : 'Form owner',
    kind: 'owner',
    userId: form.owner_user_id,
  };
};

const resolveStaffRecipients = async (
  admin: Awaited<ReturnType<typeof createSupabaseAdminClient>>,
  formId: string,
): Promise<NotificationRecipient[]> => {
  const { data: recipientRows, error: recipientError } = await admin
    .from('form_notification_recipients')
    .select('staff_id')
    .eq('form_id', formId);

  if (recipientError) throw new Error(recipientError.message);

  const staffIds = [...new Set((recipientRows ?? []).map((row) => row.staff_id as string).filter(Boolean))];
  if (staffIds.length === 0) return [];

  const { data: staffRows, error: staffError } = await admin
    .from('staff')
    .select('id, display_name, email')
    .in('id', staffIds);

  if (staffError) throw new Error(staffError.message);

  return (staffRows ?? [])
    .map((row) => {
      const email = typeof row.email === 'string' ? row.email.trim() : '';
      if (!isValidEmail(email)) return null;
      return {
        email,
        label: typeof row.display_name === 'string' && row.display_name.trim() ? row.display_name.trim() : 'Staff',
        kind: 'staff' as const,
        staffId: row.id as string,
      } as NotificationRecipient;
    })
    .filter((recipient): recipient is NotificationRecipient => recipient !== null);
};

const resolveNotificationReplyTo = (
  fields: FormFieldDefinition[],
  answers: Record<string, FormAnswerValue>,
): string | null => {
  const replyToField = fields.find((field) => field.type === 'email' && field.reply_to === true);
  if (!replyToField) return null;

  const value = answers[replyToField.name];
  const email = typeof value === 'string' ? value.trim() : '';
  return isValidEmail(email) ? email : null;
};

interface FormNotificationSettingsRow {
  notify_owner?: boolean | null;
  notify_staff?: boolean | null;
  send_confirmation_to_submitter?: boolean | null;
  custom_from_name?: string | null;
  notification_message_html?: string | null;
  confirmation_message_html?: string | null;
}

const resolveSenderOverridePayload = (settings: FormNotificationSettingsRow | null): { from_name?: string } => {
  const fromName = typeof settings?.custom_from_name === 'string' ? settings.custom_from_name.trim() : '';
  return fromName ? { from_name: fromName } : {};
};

export const resolveFormDisplayName = async (
  admin: Awaited<ReturnType<typeof createSupabaseAdminClient>>,
  form: FormRow,
): Promise<string> => {
  if (form.tenant_id) {
    // NOTE: previously the PluraDash organization name was preferred here via a
    // direct pluradash-schema query — removed (core must not reference plugin
    // schemas, AGENTS.md §4). Display names fall back to the tenant name; a
    // plugin wanting to rename tenants must do so via a documented hook target.
    const { data: tenant, error: tenantError } = await admin
      .from('tenants')
      .select('name')
      .eq('id', form.tenant_id)
      .maybeSingle();

    if (!tenantError && typeof tenant?.name === 'string' && tenant.name.trim()) {
      return tenant.name.trim();
    }
  }

  return form.name;
};

export const buildTemplateTokens = (input: {
  form: FormRow;
  fields: FormFieldDefinition[];
  answers: Record<string, FormAnswerValue>;
  fileLinks: FormFileNotificationLink[];
  answerId: string;
  submittedVia: 'share' | 'api' | 'page' | 'registration';
  sourceSlug: string | null;
  recipientName: string;
  workspaceName?: string;
}): Record<string, TemplateTokenValue> => {
  const answerFields = input.fields.filter((field) => !DISPLAY_ONLY_FIELD_TYPES.has(field.type));
  const fileLinksBlock = buildFileLinksBlock(input.fileLinks);
  const metadata = buildMetadataBlock({
    answerId: input.answerId,
    formSlug: input.form.slug,
    submittedVia: input.submittedVia,
    sourceSlug: input.sourceSlug,
  });

  const tokens: Record<string, TemplateTokenValue> = {
    submissions: {
      html: [
        '<table style="border-collapse:collapse;margin:16px 0;width:100%;max-width:720px;">',
        '<thead><tr><th colspan="2" style="text-align:left;padding:8px 12px;border:1px solid #d9d9d9;background:#f3f4f6;">Antworten</th></tr></thead>',
        `<tbody>${buildAnswerSummaryHtml(answerFields, input.answers)}</tbody>`,
        '</table>',
        fileLinksBlock.html,
      ].join(''),
      text: ['Antworten:', buildAnswerSummaryText(answerFields, input.answers), fileLinksBlock.text].filter(Boolean).join('\n'),
    },
    metadata,
    form_name: { html: escapeHtml(input.form.name), text: input.form.name },
    workspace_name: { html: escapeHtml(input.workspaceName ?? input.form.name), text: input.workspaceName ?? input.form.name },
    recipient_name: { html: escapeHtml(input.recipientName), text: input.recipientName },
    answer_id: { html: escapeHtml(input.answerId), text: input.answerId },
    submitted_via: { html: escapeHtml(input.submittedVia), text: input.submittedVia },
    source_slug: { html: escapeHtml(input.sourceSlug ?? '-'), text: input.sourceSlug ?? '-' },
  };

  for (const field of answerFields) {
    const value = formatAnswerValue(input.answers[field.name] ?? null);
    tokens[`field:${field.name}`] = { html: escapeHtml(value), text: value };
  }

  return tokens;
};

const buildConfirmationContent = (input: {
  form: FormRow;
  tenantName: string;
  fields: FormFieldDefinition[];
  answers: Record<string, FormAnswerValue>;
  answerId: string;
  submittedVia: 'share' | 'api' | 'page' | 'registration';
  sourceSlug: string | null;
}): { subject: string; text: string; html: string } => {
  const answerFields = input.fields.filter((field) => !DISPLAY_ONLY_FIELD_TYPES.has(field.type));
  const answerSummaryText = buildAnswerSummaryText(answerFields, input.answers);
  const answerSummaryHtml = buildAnswerSummaryHtml(answerFields, input.answers);
  const metadataBlock = buildMetadataBlock({
    answerId: input.answerId,
    formSlug: input.form.slug,
    submittedVia: input.submittedVia,
    sourceSlug: input.sourceSlug,
  });
  const subject = `Ihre Anfrage an ${input.tenantName}`;
  const text = [
    'Hallo,',
    '',
    'hier ist eine Zusammenfassung Ihrer Nachricht.',
    '',
    'Antworten:',
    answerSummaryText,
    '',
    metadataBlock.text,
  ].join('\n');
  const html = [
    '<div style="font-family:Arial,sans-serif;line-height:1.5;color:#1f2937;">',
    '<p>Hallo,</p>',
    '<p>hier ist eine Zusammenfassung Ihrer Nachricht.</p>',
    '<table style="border-collapse:collapse;margin:16px 0;width:100%;max-width:720px;">',
    '<thead><tr><th colspan="2" style="text-align:left;padding:8px 12px;border:1px solid #d9d9d9;background:#f3f4f6;">Ihre Antworten</th></tr></thead>',
    `<tbody>${answerSummaryHtml}</tbody>`,
    '</table>',
    metadataBlock.html,
    '</div>',
  ].join('');

  return { subject, text, html };
};

const enqueueFormConfirmationCopy = async (input: {
  env: Env;
  requestUrl: string;
  form: FormRow;
  fields: FormFieldDefinition[];
  answers: Record<string, FormAnswerValue>;
  answerId: string;
  submittedBy: string | null;
  submittedVia: 'share' | 'api' | 'page' | 'registration';
  sourceSlug: string | null;
  submitterEmail: string;
  senderOverride: { from_name?: string };
  customMessageHtml: string | null;
  customSubject: string | null;
}): Promise<void> => {
  const admin = await createSupabaseAdminClient(input.env);
  const displayName = await resolveFormDisplayName(admin, input.form);

  // The submitter copy is replying to the form owner, NOT to the submitter —
  // so it must not fall back to the global system reply-to address.
  const ownerRecipient = await resolveOwnerRecipient(admin, input.form);

  const templateTokens = buildTemplateTokens({
    form: input.form,
    fields: input.fields,
    answers: input.answers,
    fileLinks: [],
    answerId: input.answerId,
    submittedVia: input.submittedVia,
    sourceSlug: input.sourceSlug,
    recipientName: '',
    workspaceName: displayName,
  });

  const content = input.customMessageHtml
    ? {
      subject: `Ihre Anfrage an ${displayName}`,
      ...renderTemplateMessage(input.customMessageHtml, templateTokens),
    }
    : buildConfirmationContent({
      form: input.form,
      tenantName: displayName,
      fields: input.fields,
      answers: input.answers,
      answerId: input.answerId,
      submittedVia: input.submittedVia,
      sourceSlug: input.sourceSlug,
    });
  const subject = input.customSubject ? renderTemplateSubject(input.customSubject, templateTokens) : content.subject;

  const { data: job, error: jobError } = await admin
    .from('mail_delivery_jobs')
    .insert({
      event_type: 'form_answer_confirmation',
      status: 'pending',
      form_id: input.form.id,
      answer_id: input.answerId,
      recipient_email: input.submitterEmail,
      subject,
      payload: {
        html: content.html,
        text: content.text,
        ...(ownerRecipient ? { reply_to: ownerRecipient.email } : {}),
        ...input.senderOverride,
        formName: input.form.name,
        formSlug: input.form.slug,
        answerId: input.answerId,
        submittedVia: input.submittedVia,
        sourceSlug: input.sourceSlug,
        recipientKind: 'submitter',
        recipientLabel: 'Form submitter',
      },
      queued_by: input.submittedBy,
    })
    .select('id')
    .single();

  if (jobError) throw new Error(jobError.message);
  if (!job) return;

  const { error: eventsError } = await admin
    .from('mail_delivery_events')
    .insert({
      job_id: (job as MailDeliveryJobRow).id,
      event_type: 'queued',
      message: 'Queued form answer confirmation copy for delivery.',
      metadata: {
        formId: input.form.id,
        answerId: input.answerId,
      },
    });

  if (eventsError) throw new Error(eventsError.message);

  const result = await admin.functions.invoke('send_email', {
    body: { mode: 'deliver-job', jobId: (job as MailDeliveryJobRow).id },
  });

  if (result.error) {
    console.error(`Failed to invoke send_email for confirmation job ${(job as MailDeliveryJobRow).id}: ${result.error.message}`);
  }
};

export const enqueueFormAnswerNotifications = async (input: {
  env: Env;
  requestUrl: string;
  form: FormRow;
  fields: FormFieldDefinition[];
  answers: Record<string, FormAnswerValue>;
  answerId: string;
  submittedBy: string | null;
  submittedVia: 'share' | 'api' | 'page' | 'registration';
  sourceSlug: string | null;
}): Promise<void> => {
  const admin = await createSupabaseAdminClient(input.env);
  const { data: settings, error: settingsError } = await admin
    .from('form_notification_settings')
    .select('notify_owner, notify_staff, send_confirmation_to_submitter, custom_from_name, notification_message_html, confirmation_message_html, notification_subject, confirmation_subject')
    .eq('form_id', input.form.id)
    .maybeSingle();

  if (settingsError) throw new Error(settingsError.message);

  const senderOverride = resolveSenderOverridePayload(settings);
  const notificationReplyTo = resolveNotificationReplyTo(input.fields, input.answers);

  if (settings?.send_confirmation_to_submitter) {
    if (!notificationReplyTo) {
      console.warn(`Confirmation copy for form ${input.form.id} requested but no valid submitter address found in the reply-to field.`);
    } else {
      await enqueueFormConfirmationCopy({
        env: input.env,
        requestUrl: input.requestUrl,
        form: input.form,
        fields: input.fields,
        answers: input.answers,
        answerId: input.answerId,
        submittedBy: input.submittedBy,
        submittedVia: input.submittedVia,
        sourceSlug: input.sourceSlug,
        submitterEmail: notificationReplyTo,
        senderOverride,
        customMessageHtml: hasUsableTemplate(settings.confirmation_message_html) ? (settings.confirmation_message_html as string) : null,
        customSubject: hasUsableSubject(settings.confirmation_subject) ? (settings.confirmation_subject as string) : null,
      });
    }
  }

  if (!settings?.notify_owner && !settings?.notify_staff) return;

  const recipientMap = new Map<string, NotificationRecipient>();

  if (settings.notify_owner) {
    const ownerRecipient = await resolveOwnerRecipient(admin, input.form);
    if (ownerRecipient) recipientMap.set(ownerRecipient.email.toLowerCase(), ownerRecipient);
  }

  if (settings.notify_staff) {
    const staffRecipients = await resolveStaffRecipients(admin, input.form.id);
    for (const recipient of staffRecipients) {
      recipientMap.set(recipient.email.toLowerCase(), recipient);
    }
  }

  const recipients = [...recipientMap.values()];
  if (recipients.length === 0) return;

  const notificationTemplateHtml = hasUsableTemplate(settings.notification_message_html)
    ? (settings.notification_message_html as string)
    : null;
  const customNotificationSubject = hasUsableSubject(settings.notification_subject)
    ? (settings.notification_subject as string)
    : null;

  const workspaceName = await resolveFormDisplayName(admin, input.form);

  const notificationContext = await runFormFileNotificationHooks({
    requestUrl: input.requestUrl,
    form: input.form,
    answerId: input.answerId,
    answers: input.answers,
    fields: input.fields,
    fileLinks: [],
  });

  const jobsToInsert = recipients.map((recipient) => {
    const templateTokens = buildTemplateTokens({
      form: input.form,
      fields: input.fields,
      answers: input.answers,
      fileLinks: notificationContext.fileLinks,
      answerId: input.answerId,
      submittedVia: input.submittedVia,
      sourceSlug: input.sourceSlug,
      recipientName: recipient.label,
      workspaceName,
    });
    const content = notificationTemplateHtml
      ? {
        subject: `Neue Formularantwort: ${input.form.name}`,
        ...renderTemplateMessage(notificationTemplateHtml, templateTokens),
      }
      : buildNotificationContent({
        form: input.form,
        fields: input.fields,
        answers: input.answers,
        fileLinks: notificationContext.fileLinks,
        answerId: input.answerId,
        submittedVia: input.submittedVia,
        sourceSlug: input.sourceSlug,
        recipientLabel: recipient.label,
      });
    const subject = customNotificationSubject
      ? renderTemplateSubject(customNotificationSubject, templateTokens)
      : content.subject;

    return {
      event_type: 'form_answer_notification',
      status: 'pending',
      form_id: input.form.id,
      answer_id: input.answerId,
      recipient_email: recipient.email,
      subject,
      payload: {
        html: content.html,
        text: content.text,
        ...(notificationReplyTo ? { reply_to: notificationReplyTo } : {}),
        ...senderOverride,
        formName: input.form.name,
        formSlug: input.form.slug,
        answerId: input.answerId,
        submittedVia: input.submittedVia,
        sourceSlug: input.sourceSlug,
        recipientKind: recipient.kind,
        recipientLabel: recipient.label,
        recipientStaffId: recipient.staffId ?? null,
        recipientUserId: recipient.userId ?? null,
      },
      queued_by: input.submittedBy,
    };
  });

  const { data: jobs, error: jobsError } = await admin
    .from('mail_delivery_jobs')
    .insert(jobsToInsert)
    .select('id');

  if (jobsError) throw new Error(jobsError.message);
  if (!jobs || jobs.length === 0) return;

  const { error: eventsError } = await admin
    .from('mail_delivery_events')
    .insert((jobs as MailDeliveryJobRow[]).map((job) => ({
      job_id: job.id,
      event_type: 'queued',
      message: 'Queued form answer notification for delivery.',
      metadata: {
        formId: input.form.id,
        answerId: input.answerId,
      },
    })));

  if (eventsError) throw new Error(eventsError.message);

  await Promise.allSettled((jobs as MailDeliveryJobRow[]).map(async (job) => {
    const result = await admin.functions.invoke('send_email', {
      body: { mode: 'deliver-job', jobId: job.id },
    });

    if (result.error) {
      console.error(`Failed to invoke send_email for job ${job.id}: ${result.error.message}`);
    }
  }));
};

export const normalizeSchema = (rawSchema: Record<string, unknown>): { fields: FormFieldDefinition[]; errors: string[] } => {
  const fields: FormFieldDefinition[] = [];
  const errors: string[] = [];

  for (const [name, value] of Object.entries(rawSchema)) {
    if (!isPlainObject(value)) {
      errors.push(`${name} must be an object.`);
      continue;
    }

    const type = value.type;
    const label = value.label;

    if (typeof type !== 'string' || !VALID_FIELD_TYPES.has(type as FormFieldType)) {
      errors.push(`${name}.type is invalid.`);
      continue;
    }

    if (typeof label !== 'string' || !label.trim()) {
      errors.push(`${name}.label is required.`);
      continue;
    }

    const field: FormFieldDefinition = {
      name,
      type: type as FormFieldType,
      label,
      description: typeof value.description === 'string' ? value.description : undefined,
      placeholder: typeof value.placeholder === 'string' ? value.placeholder : undefined,
      meta_description: typeof value.meta_description === 'string' ? value.meta_description : undefined,
      required: typeof value.required === 'boolean' ? value.required : false,
      content: typeof value.content === 'string' ? value.content : undefined,
      src: typeof value.src === 'string' ? value.src : undefined,
      alt: typeof value.alt === 'string' ? value.alt : undefined,
      caption: typeof value.caption === 'string' ? value.caption : undefined,
      width: typeof value.width === 'number' && Number.isFinite(value.width) ? value.width : undefined,
      height: typeof value.height === 'number' && Number.isFinite(value.height) ? value.height : undefined,
      options: Array.isArray(value.options) ? value.options.filter((entry): entry is string => typeof entry === 'string') : undefined,
      allow_custom: OPTION_FIELD_TYPES.has(type as FormFieldType) && value.allow_custom === true ? true : undefined,
      upload_provider: typeof value.upload_provider === 'string' ? value.upload_provider : undefined,
      upload_mount: typeof value.upload_mount === 'string' ? value.upload_mount : undefined,
      upload_bucket: typeof value.upload_bucket === 'string' ? value.upload_bucket : undefined,
      upload_folder: typeof value.upload_folder === 'string' ? value.upload_folder : undefined,
      reply_to: (type as FormFieldType) === 'email' && value.reply_to === true ? true : undefined,
      system: value.system === true ? true : undefined,
    };

    if (DISPLAY_ONLY_FIELD_TYPES.has(field.type)) {
      field.required = false;
    }

    if (value.order !== undefined && typeof value.order === 'number' && Number.isFinite(value.order)) {
      field.order = Math.max(0, Math.trunc(value.order));
    }

    if (OPTION_FIELD_TYPES.has(field.type) && (!field.options || field.options.length === 0)) {
      errors.push(`${name}.options is required.`);
      continue;
    }

    if (field.type === 'file-upload' && !field.upload_folder) {
      field.upload_folder = 'forms/{form_slug}/{field_name}/{submission_id}';
    }

    fields.push(field);
  }

  const sortedFields = [...fields]
    .map((field, index) => ({ field, index }))
    .sort((left, right) => {
      const leftOrder = left.field.order;
      const rightOrder = right.field.order;
      const leftHasOrder = typeof leftOrder === 'number';
      const rightHasOrder = typeof rightOrder === 'number';

      if (leftHasOrder && rightHasOrder && leftOrder !== rightOrder) {
        return (leftOrder as number) - (rightOrder as number);
      }

      if (leftHasOrder && !rightHasOrder) {
        return -1;
      }

      if (!leftHasOrder && rightHasOrder) {
        return 1;
      }

      return left.index - right.index;
    })
    .map((entry) => entry.field);

  return { fields: sortedFields, errors };
};

export const validateAnswers = (
  fields: FormFieldDefinition[],
  answers: unknown,
): { errors: string[]; normalizedAnswers: Record<string, FormAnswerValue> } => {
  const errors: string[] = [];
  const normalizedAnswers: Record<string, FormAnswerValue> = {};

  if (!isPlainObject(answers)) {
    return { errors: ['answers must be an object.'], normalizedAnswers };
  }

  const fieldMap = new Map(fields.map((field) => [field.name, field]));

  for (const key of Object.keys(answers)) {
    const field = fieldMap.get(key);
    if (!field) {
      errors.push(`Unexpected field: ${key}.`);
      continue;
    }

    if (DISPLAY_ONLY_FIELD_TYPES.has(field.type)) {
      errors.push(`${key} is a display-only field and cannot be submitted.`);
    }
  }

  for (const field of fields) {
    if (DISPLAY_ONLY_FIELD_TYPES.has(field.type)) {
      continue;
    }

    const value = answers[field.name];
    const isEmptyString = typeof value === 'string' && value.trim() === '';
    const isMissing = value === undefined || value === null || isEmptyString;

    if (field.required && isMissing && field.type !== 'checkbox' && field.type !== 'multi-select') {
      errors.push(`${field.name} is required.`);
      continue;
    }

    if (value === undefined || value === null || isEmptyString || (field.type === 'multi-select' && Array.isArray(value) && value.length === 0)) {
      if (field.type === 'checkbox') {
        normalizedAnswers[field.name] = false;
      } else if (field.type === 'multi-select') {
        normalizedAnswers[field.name] = [];
      } else {
        normalizedAnswers[field.name] = null;
      }
      continue;
    }

    switch (field.type) {
      case 'text':
      case 'textarea':
      case 'date':
        if (typeof value !== 'string') {
          errors.push(`${field.name} must be a string.`);
        } else {
          normalizedAnswers[field.name] = value;
        }
        break;
      case 'email':
        if (typeof value !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
          errors.push(`${field.name} must be a valid email address.`);
        } else {
          normalizedAnswers[field.name] = value;
        }
        break;
      case 'number': {
        const numericValue = typeof value === 'number' ? value : Number(value);
        if (!Number.isFinite(numericValue)) {
          errors.push(`${field.name} must be a number.`);
        } else {
          normalizedAnswers[field.name] = numericValue;
        }
        break;
      }
      case 'file-upload':
        if (!isUploadedFileValue(value)) {
          errors.push(`${field.name} must be an uploaded file object.`);
        } else {
          normalizedAnswers[field.name] = value;
        }
        break;
      case 'checkbox':
        if (typeof value !== 'boolean') {
          errors.push(`${field.name} must be true or false.`);
        } else {
          normalizedAnswers[field.name] = value;
        }
        break;
      case 'select':
      case 'single-select':
      case 'radio':
        if (typeof value !== 'string') {
          errors.push(`${field.name} must be a string.`);
        } else if (!field.allow_custom && !field.options?.includes(value)) {
          errors.push(`${field.name} must be one of: ${field.options?.join(', ')}.`);
        } else {
          normalizedAnswers[field.name] = value;
        }
        break;
      case 'multi-select':
        if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
          errors.push(`${field.name} must be an array of strings.`);
        } else if (!field.allow_custom && value.some((entry) => !field.options?.includes(entry))) {
          errors.push(`${field.name} contains values outside the allowed options.`);
        } else {
          normalizedAnswers[field.name] = value;
        }
        break;
      case 'consent-poll':
      case 'consent-vote':
        if (!isPlainObject(value) || typeof (value as Record<string, unknown>).position !== 'string') {
          errors.push(`${field.name} must be an object with a position string.`);
        } else {
          normalizedAnswers[field.name] = value as Record<string, unknown>;
        }
        break;
      default:
        errors.push(`${field.name} has unsupported field type.`);
    }
  }

  return { errors, normalizedAnswers };
};

const sanitizeUploadPathSegment = (value: string, fallback: string): string => {
  const normalized = value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');

  return normalized || fallback;
};

const resolveUploadFolder = (field: FormFieldDefinition, form: FormRow, submissionId: string): string => {
  const template = field.upload_folder?.trim() || 'forms/{form_slug}/{field_name}/{submission_id}';
  return template
    .replaceAll('{form_slug}', sanitizeUploadPathSegment(form.slug, 'form'))
    .replaceAll('{field_name}', sanitizeUploadPathSegment(field.name, 'field'))
    .replaceAll('{submission_id}', sanitizeUploadPathSegment(submissionId, 'submission'))
    .split('/')
    .map((segment) => sanitizeUploadPathSegment(segment, 'segment'))
    .filter(Boolean)
    .join('/');
};

const resolveFormStorageOwnerUserId = async (
  admin: Awaited<ReturnType<typeof createSupabaseAdminClient>>,
  form: FormRow,
): Promise<string | null> => {
  if (form.owner_user_id) {
    return form.owner_user_id;
  }

  if (!form.tenant_id) {
    return null;
  }

  const { data, error } = await admin
    .from('tenants')
    .select('default_for_user_id, created_by')
    .eq('id', form.tenant_id)
    .maybeSingle();

  if (error) {
    throw new Error(error.message);
  }

  return (typeof data?.default_for_user_id === 'string' && data.default_for_user_id)
    || (typeof data?.created_by === 'string' && data.created_by)
    || null;
};

const registerFormUploadInTenantArchive = async (input: {
  env: Env;
  form: FormRow;
  mountId: string;
  folderPath: string;
  objectKey: string;
  filename: string;
  contentType: string | null;
  sizeBytes: number;
}): Promise<void> => {
  if (!input.form.tenant_id) {
    return;
  }

  const admin = await createSupabaseAdminClient(input.env);
  const ownerUserId = await resolveFormStorageOwnerUserId(admin, input.form);
  if (!ownerUserId) {
    return;
  }

  const { error } = await admin
    .from('tenant_storage_objects')
    .insert({
      tenant_id: input.form.tenant_id,
      user_id: ownerUserId,
      scope: 'files',
      source_mount_id: input.mountId,
      folder_path: input.folderPath,
      object_key: input.objectKey,
      filename: input.filename,
      content_type: input.contentType,
      size_bytes: input.sizeBytes,
      created_by: ownerUserId,
    });

  if (error) {
    throw new Error(error.message);
  }
};

const uploadFormFile = async (input: {
  env: Env;
  requestUrl: string;
  form: FormRow;
  field: FormFieldDefinition;
  file: File;
  submissionId: string;
}): Promise<FormUploadedFileValue> => {
  if (input.field.upload_provider) {
    const hookResult = await runFormFileUploadHooks({
      env: input.env,
      requestUrl: input.requestUrl,
      form: input.form,
      field: input.field,
      file: input.file,
      submissionId: input.submissionId,
      handled: false,
      fileValue: null,
      error: null,
    });

    if (hookResult.handled && hookResult.fileValue) {
      return hookResult.fileValue;
    }

    if (hookResult.handled && hookResult.error) {
      throw new Error(hookResult.error);
    }

    throw new Error(`Upload provider ${input.field.upload_provider} is not available.`);
  }

  const availableMounts = await resolveAllMediaSourceMounts(input.env, input.requestUrl);
  const defaultMount = availableMounts.find((mount) => mount.isDefault) ?? await resolvePrimaryMediaConfig(input.env, input.requestUrl);
  const selectedMountId = input.field.upload_mount?.trim();
  const legacyBucketOverride = input.field.upload_bucket?.trim();

  const storageConfig = selectedMountId
    ? availableMounts.find((mount) => mount.id === selectedMountId) ?? null
    : defaultMount;

  if (!storageConfig) {
    throw new Error(`Configured upload mount ${selectedMountId} is not available.`);
  }

  if (!storageConfig.configured || storageConfig.provider === 'unconfigured') {
    throw new Error('Storage is not configured for form uploads.');
  }

  const selectedBucket = storageConfig.provider === 'supabase'
    ? legacyBucketOverride || storageConfig.bucket
    : storageConfig.bucket;

  if (!selectedBucket) {
    throw new Error('Storage is not configured for form uploads.');
  }

  if ((storageConfig.provider === 'r2' || storageConfig.provider === 's3') && legacyBucketOverride && legacyBucketOverride !== storageConfig.bucket) {
    throw new Error(`${storageConfig.provider.toUpperCase()} form uploads must use the configured bucket ${storageConfig.bucket}.`);
  }

  const folder = resolveUploadFolder(input.field, input.form, input.submissionId);
  const safeName = input.file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
  const key = `${folder}/${Date.now()}-${safeName}`;

  if (storageConfig.provider === 's3') {
    if (!storageConfig.endpoint || !storageConfig.accessKeyId) {
      throw new Error('S3 form uploads require an endpoint and access key ID on the default mount.');
    }

    const secretAccessKey = await getManagedSecretValue(input.env, buildS3SecretName(storageConfig.id));
    if (!secretAccessKey) {
      throw new Error(`S3 form uploads require a stored secret access key for mount ${storageConfig.id}.`);
    }

    const client = new AwsClient({
      accessKeyId: storageConfig.accessKeyId,
      secretAccessKey,
      region: storageConfig.region || 'us-east-1',
      service: 's3',
    });
    const endpoint = storageConfig.endpoint.replace(/\/+$/, '');
    const url = `${endpoint}/${storageConfig.bucket}/${key}`;
    const buf = await input.file.arrayBuffer();
    const response = await client.fetch(url, {
      method: 'PUT',
      body: buf,
      headers: { 'Content-Type': input.file.type || 'application/octet-stream' },
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`S3 upload failed (${response.status}): ${detail}`);
    }

    return {
      name: input.file.name,
      path: key,
      url: buildMediaMountUrl(storageConfig, input.requestUrl, key),
      bucket: selectedBucket,
      content_type: input.file.type || null,
      size: Number.isFinite(input.file.size) ? input.file.size : null,
    };
  }

  if (storageConfig.provider === 'r2') {
    const buf = await input.file.arrayBuffer();
    await input.env.MEDIA_BUCKET!.put(key, buf, { httpMetadata: { contentType: input.file.type || 'application/octet-stream' } });

    try {
      await registerFormUploadInTenantArchive({
        env: input.env,
        form: input.form,
        mountId: storageConfig.id,
        folderPath: folder,
        objectKey: key,
        filename: input.file.name,
        contentType: input.file.type || null,
        sizeBytes: buf.byteLength,
      });
    } catch (error) {
      await input.env.MEDIA_BUCKET!.delete(key);
      throw error;
    }

    return {
      name: input.file.name,
      path: key,
      url: buildMediaMountUrl(storageConfig, input.requestUrl, key),
      bucket: selectedBucket,
      content_type: input.file.type || null,
      size: Number.isFinite(input.file.size) ? input.file.size : null,
    };
  }

  await ensureSupabaseStorageBucket(input.env, selectedBucket);
  const admin = await createSupabaseAdminClient(input.env);
  const buf = await input.file.arrayBuffer();
  const { error } = await admin.storage
    .from(selectedBucket)
    .upload(key, buf, { contentType: input.file.type || 'application/octet-stream', upsert: true });

  if (error) {
    throw new Error(error.message);
  }

  const { data } = admin.storage.from(selectedBucket).getPublicUrl(key);
  return {
    name: input.file.name,
    path: key,
    url: data.publicUrl,
    bucket: selectedBucket,
    content_type: input.file.type || null,
    size: Number.isFinite(input.file.size) ? input.file.size : null,
  };
};

export const handleFormUploadRequest = async (input: {
  env: Env;
  requestUrl: string;
  form: FormRow | null;
  mode: 'share' | 'api' | 'registration';
  token?: string;
  formData: FormData;
}): Promise<Response> => {
  const form = input.form;
  if (!form) return new Response(JSON.stringify({ error: 'Form not found.' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
  if (input.mode === 'share' && !form.share_enabled) return new Response(JSON.stringify({ error: 'Share link is disabled for this form.' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
  if (input.mode === 'api' && !form.api_enabled) return new Response(JSON.stringify({ error: 'API access is disabled for this form.' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
  // 'registration' mode: the caller already validated the registration token —
  // the token is the authority, and persona 2 has no session yet (so the
  // requires_auth gate must not apply).
  if (input.mode !== 'registration' && form.requires_auth && !input.token) return new Response(JSON.stringify({ error: 'Authentication required.' }), { status: 401, headers: { 'Content-Type': 'application/json' } });

  const { fields, errors } = normalizeSchema(form.schema || {});
  if (errors.length > 0) return new Response(JSON.stringify({ error: 'Stored form schema is invalid.', details: errors }), { status: 500, headers: { 'Content-Type': 'application/json' } });

  const file = input.formData.get('file');
  const fieldName = input.formData.get('field_name');
  const submissionId = input.formData.get('submission_id');

  if (!(file instanceof File)) return new Response(JSON.stringify({ error: 'No file provided.' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
  if (typeof fieldName !== 'string' || !fieldName.trim()) return new Response(JSON.stringify({ error: 'field_name is required.' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
  if (typeof submissionId !== 'string' || !submissionId.trim()) return new Response(JSON.stringify({ error: 'submission_id is required.' }), { status: 400, headers: { 'Content-Type': 'application/json' } });

  const field = fields.find((entry) => entry.name === fieldName);
  if (!field) return new Response(JSON.stringify({ error: `Unknown field: ${fieldName}.` }), { status: 400, headers: { 'Content-Type': 'application/json' } });
  if (field.type !== 'file-upload') return new Response(JSON.stringify({ error: `${fieldName} is not a file-upload field.` }), { status: 400, headers: { 'Content-Type': 'application/json' } });

  try {
    const uploaded = await uploadFormFile({
      env: input.env,
      requestUrl: input.requestUrl,
      form,
      field,
      file,
      submissionId,
    });
    return new Response(JSON.stringify({ file: uploaded }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to upload file.';
    return new Response(JSON.stringify({ error: message }), { status: 500, headers: { 'Content-Type': 'application/json' } });
  }
};

const getFormByIdentifier = async (
  supabase: Awaited<ReturnType<typeof createSupabaseClient>>,
  identifier: string,
): Promise<FormRow | null> => {
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(identifier);
  const query = supabase.from('forms').select('*');

  const result = isUuid
    ? await query.eq('id', identifier).maybeSingle()
    : await query.eq('slug', identifier).maybeSingle();

  if (result.error) throw result.error;
  return (result.data as FormRow | null) ?? null;
};

/**
 * Metadata retrieval for Edge injection (no auth check, public fields only)
 */
export async function formsWithMeta(env: Env, tenantName: string, shareSlug: string) {
  const admin = await createSupabaseAdminClient(env);
  const form = await getFormByShareSlug(env, tenantName, shareSlug);
  if (!form) return null;

  let image: string | undefined;
  try {
    const { fields } = normalizeSchema(form.schema || {});
    // Extract first image field src
    const imageField = fields.find(f => f.type === 'image' && f.src);
    if (imageField) {
      image = imageField.src;
    }
  } catch (e) {
    console.warn('Failed to extract image for metadata mapping:', e);
  }

  return {
    name: form.name,
    description: form.description,
    image
  };
}

const getFormByShareSlug = async (
  env: Env,
  tenantNameSegment: string,
  shareSlug: string,
): Promise<FormRow | null> => {
  // Use admin client for the lookup to ensure we find forms that require auth (to correctly return 401 later)
  // and to bypass RLS on tenant joins for reliable matching.
  const admin = await createSupabaseAdminClient(env);
  const { data, error } = await admin
    .from('forms')
    .select('*, tenants (name, slug, organization_slug)')
    .eq('share_slug', shareSlug)
    .eq('share_enabled', true)
    .neq('status', 'archived')
    .limit(20);

  if (error) throw error;
  const forms = (data as FormWithTenantRow[] | null) ?? [];
  const requestedTenantSegment = normalizeTenantNameSegment(tenantNameSegment);

  for (const form of forms) {
    if (formMatchesTenantSegment(form, requestedTenantSegment)) return form;
  }

  return null;
};

/**
 * True when the form's workspace (tenant) matches the requested URL segment —
 * by tenant name, tenant slug, or organization slug (all normalized the same
 * way tenant name segments are built).
 */
const formMatchesTenantSegment = (form: FormWithTenantRow, requestedTenantSegment: string): boolean => {
  if (!form.tenant_id) return false;

  const resolvedTenantName = form.tenants?.name;
  const resolvedTenantSlug = form.tenants?.slug;
  const resolvedOrganizationSlug = form.tenants?.organization_slug;

  return [resolvedTenantName, resolvedTenantSlug, resolvedOrganizationSlug]
    .filter((v): v is string => Boolean(v))
    .some((v) => normalizeTenantNameSegment(v) === requestedTenantSegment);
};

/**
 * Tenant-scoped resolution for the agent/REST API: matches the form slug AND
 * validates that the workspace segment in the URL belongs to the form. Unlike
 * the share resolver this does not require share_enabled — API access is
 * governed by the route-level api_enabled/requires_auth checks.
 */
const getApiFormByTenantAndSlug = async (
  env: Env,
  tenantNameSegment: string,
  slug: string,
): Promise<FormRow | null> => {
  const admin = await createSupabaseAdminClient(env);
  const { data, error } = await admin
    .from('forms')
    .select('*, tenants (name, slug, organization_slug)')
    .eq('slug', slug)
    .neq('status', 'archived')
    .limit(20);

  if (error) throw error;
  const forms = (data as FormWithTenantRow[] | null) ?? [];
  const requestedTenantSegment = normalizeTenantNameSegment(tenantNameSegment);

  for (const form of forms) {
    if (formMatchesTenantSegment(form, requestedTenantSegment)) return form;
  }

  return null;
};

const serializeForm = (form: FormRow, fields: FormFieldDefinition[]) => ({
  form: {
    id: form.id,
    name: form.name,
    slug: form.slug,
    description: form.description,
    status: form.status,
    share_enabled: form.share_enabled,
    share_slug: form.share_slug,
    requires_auth: form.requires_auth,
    api_enabled: form.api_enabled,
    allow_anonymous: Boolean(form.allow_anonymous),
  },
  fields,
  llm_instructions: form.llm_instructions,
});

/**
 * Shared bearer-protected answer retrieval. Rows are read through the
 * caller's own Supabase session, so the existing forms_answers RLS policy
 * (user_select_forms_answers: user/staff/admin/super-admin) governs access
 * exactly like the dashboard. IP/user-agent are never exposed via the API.
 *
 * The caller must have resolved the Bearer value through verifyAuthSession
 * beforehand (PAT exchange — specs/auth/api-tokens.md §4); the raw `spc_…`
 * value must never reach PostgREST.
 */
const retrieveFormAnswers = async (
  c: Context<{ Bindings: Env }>,
  form: FormRow,
  auth: VerifiedAuthSession | null,
): Promise<Response> => {
  if (!auth) {
    return c.json({ error: 'Bearer authentication required.' }, 401);
  }

  const hasContentRole = auth.roles.some((role) => role === 'user' || role === 'staff' || role === 'admin' || role === 'super-admin');
  if (!hasContentRole) {
    return c.json({ error: 'Insufficient permissions.' }, 403);
  }

  const limit = Math.min(Math.max(parseInt(c.req.query('limit') || '100', 10) || 100, 1), 500);
  const offset = Math.max(parseInt(c.req.query('offset') || '0', 10) || 0, 0);
  const ascending = c.req.query('order') === 'asc';

  const supabase = await createSupabaseClient(c.env, auth.token);

  // Single round-trip: rows + exact total. (A separate `head: true` count
  // request turned out fragile here — HEAD responses carry no body, so any
  // failure surfaces as an unparseable, message-less error.)
  const { data, error, count } = await supabase
    .from('forms_answers')
    .select('id, form_id, submitted_by, submitter_name, answers, source_slug, submitted_via, created_at', { count: 'exact' })
    .eq('form_id', form.id)
    .order('created_at', { ascending })
    .range(offset, offset + limit - 1);

  if (error) {
    console.error('[forms] answer load failed:', JSON.stringify(error));
    return c.json({ error: 'Failed to load answers.', detail: JSON.stringify(error) }, 500);
  }

  return c.json({
    form: {
      id: form.id,
      name: form.name,
      slug: form.slug,
      requires_auth: form.requires_auth,
      api_enabled: form.api_enabled,
      share_enabled: form.share_enabled,
    },
    answers: data ?? [],
    pagination: {
      offset,
      limit,
      total: count ?? 0,
    },
  });
};

forms.get('/', async (c) => {
  const token = parseBearerToken(c.req.header('Authorization'));
  // Resolve a PAT up front — the raw `spc_…` value must never reach PostgREST
  // (specs/auth/api-tokens.md §4 pitfall).
  const auth = token ? await verifyAuthSession(c.env, token) : null;
  if (token && !auth) return c.json({ error: 'Invalid or expired session.' }, 401);
  const supabase = await createSupabaseClient(c.env, auth?.token);
  const { data, error } = await supabase
    .from('forms')
    .select('id, name, slug, description, status, share_enabled, share_slug, requires_auth, api_enabled')
    .eq('status', 'published')
    .order('name', { ascending: true });

  if (error) return c.json({ error: 'Failed to load forms.' }, 500);
  return c.json({ forms: data ?? [] });
});

forms.get('/share/:tenantName/:shareSlug', async (c) => {
  const token = parseBearerToken(c.req.header('Authorization'));

  const form = await getFormByShareSlug(c.env, c.req.param('tenantName'), c.req.param('shareSlug'));
  if (!form) return c.json({ error: 'Form not found.' }, 404);
  if (!form.share_enabled) return c.json({ error: 'Share link is disabled for this form.' }, 403);
  if (form.requires_auth && !token) return c.json({ error: 'Authentication required.' }, 401);
  // Opt-in publish-token gate (read-only; submissions are never gated).
  if (form.tenant_id) {
    const gate = await enforcePublishTokenGate(c.env, c.req.header('Authorization'), {
      tenantId: form.tenant_id,
      surface: 'forms',
      resourceId: form.id,
      apiTokenRequired: form.api_token_required,
    });
    if (!gate.ok) return c.json({ error: gate.error }, gate.status);
  }

  const { fields, errors } = normalizeSchema(form.schema || {});
  if (errors.length > 0) return c.json({ error: 'Stored form schema is invalid.', details: errors }, 500);

  return c.json(serializeForm(form, fields));
});

forms.get('/s/:tenantName/:shareSlug', async (c) => {
  const token = parseBearerToken(c.req.header('Authorization'));

  const form = await getFormByShareSlug(c.env, c.req.param('tenantName'), c.req.param('shareSlug'));
  if (!form) return c.json({ error: 'Form not found.' }, 404);
  if (!form.share_enabled) return c.json({ error: 'Share link is disabled for this form.' }, 403);
  if (form.requires_auth && !token) return c.json({ error: 'Authentication required.' }, 401);
  // Opt-in publish-token gate (read-only).
  if (form.tenant_id) {
    const gate = await enforcePublishTokenGate(c.env, c.req.header('Authorization'), {
      tenantId: form.tenant_id,
      surface: 'forms',
      resourceId: form.id,
      apiTokenRequired: form.api_token_required,
    });
    if (!gate.ok) return c.json({ error: gate.error }, gate.status);
  }

  const { fields, errors } = normalizeSchema(form.schema || {});
  if (errors.length > 0) return c.json({ error: 'Stored form schema is invalid.', details: errors }, 500);

  return c.json(serializeForm(form, fields));
});

forms.get('/share/:tenantName/:shareSlug/results', async (c) => {
  const token = parseBearerToken(c.req.header('Authorization'));
  const auth = token ? await verifyAuthSession(c.env, token) : null;
  if (token && !auth) return c.json({ error: 'Invalid or expired session.' }, 401);
  const supabase = await createSupabaseClient(c.env, auth?.token);

  const form = await getFormByShareSlug(c.env, c.req.param('tenantName'), c.req.param('shareSlug'));
  if (!form) return c.json({ error: 'Form not found.' }, 404);
  if (!form.share_enabled) return c.json({ error: 'Results view is disabled for this form.' }, 403);
  if (form.type !== 'poll') return c.json({ error: 'Only polls have a results view.' }, 400);

  // Opt-in publish-token gate (read-only).
  if (form.tenant_id) {
    const gate = await enforcePublishTokenGate(c.env, c.req.header('Authorization'), {
      tenantId: form.tenant_id,
      surface: 'forms',
      resourceId: form.id,
      apiTokenRequired: form.api_token_required,
    });
    if (!gate.ok) return c.json({ error: gate.error }, gate.status);
  }

  // Check if results are viewable
  const isExpired = form.deadline_at && new Date(form.deadline_at) < new Date();
  const canViewResults = form.voting_mode === 'live' || isExpired;

  if (!canViewResults) {
    return c.json({ 
      error: 'Results are not available yet.', 
      is_locked: true,
      deadline_at: form.deadline_at 
    }, 403);
  }

  // Fetch answers
  const { data: answers, error: answersError } = await supabase
    .from('forms_answers')
    .select('answers, submitter_name, created_at')
    .eq('form_id', form.id);

  if (answersError) return c.json({ error: 'Failed to load results.' }, 500);

  return c.json({
    form: {
      id: form.id,
      name: form.name,
      schema: form.schema,
      voting_mode: form.voting_mode,
      deadline_at: form.deadline_at,
    },
    total_responses: answers?.length || 0,
    responses: answers || [],
  });
});

forms.get('/s/:tenantName/:shareSlug/results', async (c) => {
  const token = parseBearerToken(c.req.header('Authorization'));
  const auth = token ? await verifyAuthSession(c.env, token) : null;
  if (token && !auth) return c.json({ error: 'Invalid or expired session.' }, 401);
  const supabase = await createSupabaseClient(c.env, auth?.token);

  const form = await getFormByShareSlug(c.env, c.req.param('tenantName'), c.req.param('shareSlug'));
  if (!form) return c.json({ error: 'Form not found.' }, 404);
  if (!form.share_enabled) return c.json({ error: 'Results view is disabled for this form.' }, 403);
  if (form.type !== 'poll') return c.json({ error: 'Only polls have a results view.' }, 400);

  // Opt-in publish-token gate (read-only).
  if (form.tenant_id) {
    const gate = await enforcePublishTokenGate(c.env, c.req.header('Authorization'), {
      tenantId: form.tenant_id,
      surface: 'forms',
      resourceId: form.id,
      apiTokenRequired: form.api_token_required,
    });
    if (!gate.ok) return c.json({ error: gate.error }, gate.status);
  }

  // Check if results are viewable
  const isExpired = form.deadline_at && new Date(form.deadline_at) < new Date();
  const canViewResults = form.voting_mode === 'live' || isExpired;

  if (!canViewResults) {
    return c.json({ 
      error: 'Results are not available yet.', 
      is_locked: true,
      deadline_at: form.deadline_at 
    }, 403);
  }

  // Fetch answers
  const { data: answers, error: answersError } = await supabase
    .from('forms_answers')
    .select('answers, submitter_name, created_at')
    .eq('form_id', form.id);

  if (answersError) return c.json({ error: 'Failed to load results.' }, 500);

  return c.json({
    form: {
      id: form.id,
      name: form.name,
      schema: form.schema,
      voting_mode: form.voting_mode,
      deadline_at: form.deadline_at,
    },
    total_responses: answers?.length || 0,
    responses: answers || [],
  });
});

forms.post('/share/:tenantName/:shareSlug/upload', async (c) => {
  const token = parseBearerToken(c.req.header('Authorization'));
  const form = await getFormByShareSlug(c.env, c.req.param('tenantName'), c.req.param('shareSlug'));
  const formData = await c.req.formData().catch(() => null);

  if (!formData) return c.json({ error: 'Invalid multipart body.' }, 400);

  const response = await handleFormUploadRequest({
    env: c.env,
    requestUrl: c.req.url,
    form,
    mode: 'share',
    token,
    formData,
  });

  return response;
});

forms.post('/s/:tenantName/:shareSlug/upload', async (c) => {
  const token = parseBearerToken(c.req.header('Authorization'));
  const form = await getFormByShareSlug(c.env, c.req.param('tenantName'), c.req.param('shareSlug'));
  const formData = await c.req.formData().catch(() => null);

  if (!formData) return c.json({ error: 'Invalid multipart body.' }, 400);

  const response = await handleFormUploadRequest({
    env: c.env,
    requestUrl: c.req.url,
    form,
    mode: 'share',
    token,
    formData,
  });

  return response;
});

// GET /api/forms/share/:tenantName/:shareSlug/answers — bearer-protected answer retrieval
forms.get('/share/:tenantName/:shareSlug/answers', async (c) => {
  const token = parseBearerToken(c.req.header('Authorization'));
  const auth = token ? await verifyAuthSession(c.env, token) : null;
  if (token && !auth) return c.json({ error: 'Invalid or expired session.' }, 401);
  const form = await getFormByShareSlug(c.env, c.req.param('tenantName'), c.req.param('shareSlug'));

  if (!form) return c.json({ error: 'Form not found.' }, 404);
  if (!form.share_enabled) return c.json({ error: 'Share link is disabled for this form.' }, 403);

  return retrieveFormAnswers(c, form, auth);
});

forms.get('/s/:tenantName/:shareSlug/answers', async (c) => {
  const token = parseBearerToken(c.req.header('Authorization'));
  const auth = token ? await verifyAuthSession(c.env, token) : null;
  if (token && !auth) return c.json({ error: 'Invalid or expired session.' }, 401);
  const form = await getFormByShareSlug(c.env, c.req.param('tenantName'), c.req.param('shareSlug'));

  if (!form) return c.json({ error: 'Form not found.' }, 404);
  if (!form.share_enabled) return c.json({ error: 'Share link is disabled for this form.' }, 403);

  return retrieveFormAnswers(c, form, auth);
});

forms.post('/share/:tenantName/:shareSlug/answers', async (c) => {
  const token = parseBearerToken(c.req.header('Authorization'));
  const auth = token ? await verifyAuthSession(c.env, token) : null;
  if (token && !auth) return c.json({ error: 'Invalid or expired session.' }, 401);
  const form = await getFormByShareSlug(c.env, c.req.param('tenantName'), c.req.param('shareSlug'));

  if (!form) return c.json({ error: 'Form not found.' }, 404);
  if (!form.share_enabled) return c.json({ error: 'Share link is disabled for this form.' }, 403);
  if (form.requires_auth && !auth) return c.json({ error: 'Authentication required.' }, 401);

  return submitFormAnswers(c, { form, auth, submittedVia: 'share', defaultSourceSlug: form.share_slug });
});

forms.post('/s/:tenantName/:shareSlug/answers', async (c) => {
  const token = parseBearerToken(c.req.header('Authorization'));
  const auth = token ? await verifyAuthSession(c.env, token) : null;
  if (token && !auth) return c.json({ error: 'Invalid or expired session.' }, 401);
  const form = await getFormByShareSlug(c.env, c.req.param('tenantName'), c.req.param('shareSlug'));

  if (!form) return c.json({ error: 'Form not found.' }, 404);
  if (!form.share_enabled) return c.json({ error: 'Share link is disabled for this form.' }, 403);
  if (form.requires_auth && !auth) return c.json({ error: 'Authentication required.' }, 401);

  return submitFormAnswers(c, { form, auth, submittedVia: 'share', defaultSourceSlug: form.share_slug });
});

interface AnswerSubmissionOptions {
  form: FormRow;
  /** Pre-verified session (Bearer value already resolved through verifyAuthSession — PATs exchanged). */
  auth: VerifiedAuthSession | null;
  submittedVia: 'api' | 'share';
  defaultSourceSlug: string | null;
}

/**
 * Shared answer submission pipeline for all REST variants (identifier, share
 * and tenant-scoped routes): schema validation, poll-deadline enforcement,
 * answer validation, insert and notification enqueueing.
 */
const submitFormAnswers = async (
  c: Context<{ Bindings: Env }>,
  options: AnswerSubmissionOptions,
): Promise<Response> => {
  const { form, auth, submittedVia: defaultSubmittedVia, defaultSourceSlug } = options;
  // The caller resolves the Bearer value (PAT exchange) — the raw `spc_…`
  // value must never reach PostgREST (specs/auth/api-tokens.md §4 pitfall).
  const supabase = await createSupabaseClient(c.env, auth?.token);

  const { fields, errors: schemaErrors } = normalizeSchema(form.schema || {});
  if (schemaErrors.length > 0) return c.json({ error: 'Stored form schema is invalid.', details: schemaErrors }, 500);

  // Poll deadline applies to every submission channel — a closed poll must not
  // accept answers through the agent/REST API either.
  if (form.type === 'poll' && form.deadline_at) {
    const deadline = new Date(form.deadline_at);
    if (deadline < new Date()) {
      return c.json({ error: 'This poll has closed.' }, 403);
    }
  }

  const body = await c.req.json().catch(() => null);
  if (!body || !isPlainObject(body)) return c.json({ error: 'Invalid JSON body.' }, 400);

  const { errors, normalizedAnswers } = validateAnswers(fields, body.answers);
  if (errors.length > 0) return c.json({ error: 'Validation failed.', details: errors }, 400);

  let submittedBy: string | null = null;
  if (auth) {
    submittedBy = auth.userId;
  }

  const sourceSlug = typeof body.source_slug === 'string' ? body.source_slug : defaultSourceSlug;
  // Page-embedded submissions may declare themselves via the body; API is the default for the identifier route.
  const submittedVia: 'api' | 'share' | 'page' =
    defaultSubmittedVia === 'api' && body.submitted_via === 'page' ? 'page' : defaultSubmittedVia;
  let submitterName = typeof body.submitter_name === 'string' ? body.submitter_name : null;

  // Fallback to participant_name from JSON if provided at that level
  if (!submitterName && normalizedAnswers.participant_name) {
    submitterName = String(normalizedAnswers.participant_name);
  }

  const answerId = crypto.randomUUID();
  const { error } = await supabase
    .from('forms_answers')
    .insert({
      id: answerId,
      form_id: form.id,
      submitted_by: submittedBy,
      submitter_name: submitterName,
      answers: normalizedAnswers,
      source_slug: sourceSlug,
      submitted_via: submittedVia,
      ip_address: c.req.header('cf-connecting-ip') ?? null,
      user_agent: c.req.header('user-agent') ?? null,
    })
    ;

  if (error) return c.json({ error: 'Failed to save answers.', detail: error.message }, 500);

  try {
    await enqueueFormAnswerNotifications({
      env: c.env,
      requestUrl: c.req.url,
      form,
      fields,
      answers: normalizedAnswers,
      answerId,
      submittedBy,
      submittedVia,
      sourceSlug,
    });
  } catch (notificationError) {
    console.error(`Failed to queue form answer notifications for ${answerId}:`, notificationError);
  }

  return c.json({ success: true, answer_id: answerId });
};

// GET /api/forms/:identifier/answers — bearer-protected answer retrieval (id or slug).
// Registered BEFORE the 2-segment '/:tenantName/:formSlug' route so Hono does
// not swallow '/x/answers' as a tenant/slug pair.
forms.get('/:identifier/answers', async (c) => {
  const token = parseBearerToken(c.req.header('Authorization'));
  if (!token) return c.json({ error: 'Bearer authentication required.' }, 401);

  // Exchange a PAT up front (specs/auth/api-tokens.md §4 pitfall): the form
  // lookup below must run with the exchanged session JWT, never the raw
  // `spc_…` bearer value (PostgREST: "Expected 3 parts in JWT; got 1").
  const auth = await verifyAuthSession(c.env, token);
  if (!auth) return c.json({ error: 'Invalid or expired session.' }, 401);

  const supabase = await createSupabaseClient(c.env, auth.token);

  const form = await getFormByIdentifier(supabase, c.req.param('identifier'));
  if (!form) return c.json({ error: 'Form not found.' }, 404);
  if (!form.api_enabled) return c.json({ error: 'API access is disabled for this form.' }, 403);

  return retrieveFormAnswers(c, form, auth);
});

// GET /api/forms/:tenantName/:formSlug/answers — bearer-protected answer retrieval (API variant)
forms.get('/:tenantName/:formSlug/answers', async (c) => {
  const token = parseBearerToken(c.req.header('Authorization'));
  // Resolve PATs up front so the session (roles, exchanged JWT) is available
  // for the RLS-scoped answer read below.
  const auth = token ? await verifyAuthSession(c.env, token) : null;
  if (token && !auth) return c.json({ error: 'Invalid or expired session.' }, 401);

  // Workspace-scoped resolution: the tenant segment must belong to the form.
  const form = await getApiFormByTenantAndSlug(c.env, c.req.param('tenantName'), c.req.param('formSlug'));
  if (!form) return c.json({ error: 'Form not found.' }, 404);
  if (!form.api_enabled) return c.json({ error: 'API access is disabled for this form.' }, 403);

  return retrieveFormAnswers(c, form, auth);
});

forms.get('/:tenantName/:formSlug', async (c) => {
  const token = parseBearerToken(c.req.header('Authorization'));
  const auth = token ? await verifyAuthSession(c.env, token) : null;
  if (token && !auth) return c.json({ error: 'Invalid or expired session.' }, 401);

  // Workspace-scoped resolution: the tenant segment must belong to the form.
  const form = await getApiFormByTenantAndSlug(c.env, c.req.param('tenantName'), c.req.param('formSlug'));
  if (!form) return c.json({ error: 'Form not found.' }, 404);
  if (!form.api_enabled) return c.json({ error: 'API access is disabled for this form.' }, 403);
  if (form.requires_auth && !auth) return c.json({ error: 'Authentication required.' }, 401);

  const { fields, errors } = normalizeSchema(form.schema || {});
  if (errors.length > 0) return c.json({ error: 'Stored form schema is invalid.', details: errors }, 500);

  return c.json(serializeForm(form, fields));
});

forms.post('/:tenantName/:formSlug/upload', async (c) => {
  const token = parseBearerToken(c.req.header('Authorization'));
  const form = await getApiFormByTenantAndSlug(c.env, c.req.param('tenantName'), c.req.param('formSlug'));
  const formData = await c.req.formData().catch(() => null);

  if (!formData) return c.json({ error: 'Invalid multipart body.' }, 400);

  const response = await handleFormUploadRequest({
    env: c.env,
    requestUrl: c.req.url,
    form,
    mode: 'api',
    token,
    formData,
  });

  return response;
});

forms.post('/:tenantName/:formSlug/answers', async (c) => {
  const token = parseBearerToken(c.req.header('Authorization'));
  const auth = token ? await verifyAuthSession(c.env, token) : null;
  if (token && !auth) return c.json({ error: 'Invalid or expired session.' }, 401);

  // Workspace-scoped resolution: the tenant segment must belong to the form.
  const form = await getApiFormByTenantAndSlug(c.env, c.req.param('tenantName'), c.req.param('formSlug'));
  if (!form) return c.json({ error: 'Form not found.' }, 404);
  if (!form.api_enabled) return c.json({ error: 'API access is disabled for this form.' }, 403);
  if (form.requires_auth && !auth) return c.json({ error: 'Authentication required.' }, 401);

  return submitFormAnswers(c, { form, auth, submittedVia: 'api', defaultSourceSlug: form.slug });
});

forms.get('/:identifier', async (c) => {
  const token = parseBearerToken(c.req.header('Authorization'));
  // Exchange a PAT up front (specs/auth/api-tokens.md §4 pitfall) so the
  // form lookup runs with the session JWT, never the raw `spc_…` value.
  const auth = token ? await verifyAuthSession(c.env, token) : null;
  if (token && !auth) return c.json({ error: 'Invalid or expired session.' }, 401);

  const supabase = await createSupabaseClient(c.env, auth?.token);

  const form = await getFormByIdentifier(supabase, c.req.param('identifier'));
  if (!form) return c.json({ error: 'Form not found.' }, 404);
  if (!form.api_enabled) return c.json({ error: 'API access is disabled for this form.' }, 403);
  if (form.requires_auth && !auth) return c.json({ error: 'Authentication required.' }, 401);

  const { fields, errors } = normalizeSchema(form.schema || {});
  if (errors.length > 0) return c.json({ error: 'Stored form schema is invalid.', details: errors }, 500);

  return c.json(serializeForm(form, fields));
});

forms.post('/:identifier/upload', async (c) => {
  const token = parseBearerToken(c.req.header('Authorization'));
  const auth = token ? await verifyAuthSession(c.env, token) : null;
  if (token && !auth) return c.json({ error: 'Invalid or expired session.' }, 401);

  const supabase = await createSupabaseClient(c.env, auth?.token);
  const form = await getFormByIdentifier(supabase, c.req.param('identifier'));
  const formData = await c.req.formData().catch(() => null);

  if (!formData) return c.json({ error: 'Invalid multipart body.' }, 400);

  const response = await handleFormUploadRequest({
    env: c.env,
    requestUrl: c.req.url,
    form,
    mode: 'api',
    token: auth?.token,
    formData,
  });

  return response;
});

forms.post('/:identifier/answers', async (c) => {
  const token = parseBearerToken(c.req.header('Authorization'));
  const auth = token ? await verifyAuthSession(c.env, token) : null;
  if (token && !auth) return c.json({ error: 'Invalid or expired session.' }, 401);

  const supabase = await createSupabaseClient(c.env, auth?.token);
  const form = await getFormByIdentifier(supabase, c.req.param('identifier'));

  if (!form) return c.json({ error: 'Form not found.' }, 404);
  if (!form.api_enabled) return c.json({ error: 'API access is disabled for this form.' }, 403);
  if (form.requires_auth && !auth) return c.json({ error: 'Authentication required.' }, 401);

  return submitFormAnswers(c, { form, auth, submittedVia: 'api', defaultSourceSlug: form.slug });
});


/**
 * Parse interval strings like "24h", "1d", "48h" into milliseconds
 */
function parseReminderInterval(interval: string | null): number | null {
  if (!interval) return null;
  const match = interval.trim().toLowerCase().match(/^(\d+)\s*(h|d|m|w)$/);
  if (!match) return null;
  const val = parseInt(match[1], 10);
  const unit = match[2];
  if (unit === 'm') return val * 60000;
  if (unit === 'h') return val * 3600000;
  if (unit === 'd') return val * 86400000;
  if (unit === 'w') return val * 604800000;
  return null;
}

/**
 * Handle automated poll reminders (Scheduled Trigger)
 */
export async function handleFormReminders(env: Env) {
  const supabase = await createSupabaseAdminClient(env);
  console.log('Running poll reminder checks...');

  // 1. Find all active forms with poll deadlines and reminder intervals
  // Also include tenant info for URL generation
  const { data: polls, error: pollsError } = await supabase
    .from('forms')
    .select('*, tenants:tenant_id(slug, name)')
    .eq('status', 'published')
    .eq('type', 'poll')
    .not('reminder_interval', 'is', null)
    .gt('deadline_at', new Date().toISOString());

  if (pollsError || !polls) {
    if (pollsError) console.error('Failed to fetch polls for reminders:', pollsError);
    return;
  }

  for (const poll of (polls as FormWithTenantRow[])) {
    const intervalMs = parseReminderInterval(poll.reminder_interval || null);
    if (!intervalMs) continue;

    // Check if we already sent a reminder for this poll recently
    const { count, error: countError } = await supabase
      .from('mail_delivery_jobs')
      .select('id', { count: 'exact', head: true })
      .eq('form_id', poll.id)
      .eq('event_type', 'poll_reminder')
      .gt('created_at', new Date(Date.now() - intervalMs).toISOString());

    if (countError) {
      console.error(`Failed to check reminder history for poll ${poll.id}:`, countError);
      continue;
    }

    if (count !== null && count > 0) {
      console.log(`Reminder for poll ${poll.id} was already sent within ${poll.reminder_interval}. Skipping.`);
      continue;
    }

    // Find all CURRENT participants
    const { data: currentAnswers, error: answersError } = await supabase
      .from('forms_answers')
      .select('submitted_by, submitter_name')
      .eq('form_id', poll.id);

    if (answersError) {
      console.error(`Failed to fetch current answers for poll ${poll.id}:`, answersError);
      continue;
    }

    const votedUserIds = new Set((currentAnswers || [])
      .map((a) => a.submitted_by as string | null)
      .filter((id): id is string => Boolean(id)));
    
    const votedNames = new Set((currentAnswers || [])
      .map((a) => (a.submitter_name as string | null || '').toLowerCase().trim())
      .filter((name): name is string => Boolean(name)));

    // Fetch ALL active staff to check who's missing
    const { data: staffRecords, error: staffError } = await supabase
      .from('staff')
      .select('id, account_user_id, display_name, email')
      .eq('status', 'active');

    if (staffError || !staffRecords) {
      console.error(`Failed to fetch staff records for poll ${poll.id}:`, staffError);
      continue;
    }

    // Filter staff who haven't voted yet
    const pendingStaff = staffRecords.filter(s => {
      // Check by user ID first
      if (s.account_user_id && votedUserIds.has(s.account_user_id)) return false;
      
      // Fallback to name check
      const name = (s.display_name || '').toLowerCase().trim();
      if (votedNames.has(name)) return false;
      
      return Boolean(s.email);
    });

    if (pendingStaff.length === 0) {
      console.log(`All staff members already voted for poll ${poll.id}.`);
      continue;
    }

    const tenantSegment = poll.tenants?.slug || poll.tenants?.name || 'default';
    const appUrl = env.APP_URL || 'https://mentorbooking.de';
    const pollUrl = `${appUrl}/forms/share/${encodeURIComponent(tenantSegment)}/${encodeURIComponent(poll.share_slug || poll.slug)}`;

    const jobsToInsert = pendingStaff.map(member => ({
      event_type: 'poll_reminder',
      status: 'pending',
      form_id: poll.id,
      recipient_email: member.email,
      subject: `Erinnerung: Umfrage "${poll.name}"`,
      payload: {
        text: `Hallo ${member.display_name},\n\nhast du schon bei der Umfrage "${poll.name}" abgestimmt? Die Frist läuft am ${new Date(poll.deadline_at!).toLocaleString('de-DE')} ab.\n\nHier kannst du abstimmen: ${pollUrl}`,
        html: `<p>Hallo ${member.display_name},</p><p>hast du schon bei der Umfrage <strong>"${poll.name}"</strong> abgestimmt?</p><p>Die Frist läuft am ${new Date(poll.deadline_at!).toLocaleString('de-DE')} ab.</p><p><a href="${pollUrl}">Hier kannst du abstimmen</a></p>`,
        formName: poll.name,
        deadlineAt: poll.deadline_at,
        staffId: member.id
      }
    }));

    const { error: insertError } = await supabase.from('mail_delivery_jobs').insert(jobsToInsert);
    if (insertError) {
      console.error(`Failed to queue reminders for poll ${poll.id}:`, insertError);
    } else {
      console.log(`Queued ${jobsToInsert.length} reminders for poll ${poll.id}`);
    }
  }
}

// ── Registration forms ───────────────────────────────────────────────────────
//
// Every tenant registration link owns an auto-generated form of type
// 'registration' (plan: specs/plans/registration-forms-and-confirmation-mails.md).
// The locked system blocks (e-mail / username / password) are part of the
// schema but immutable (DB guard `guard_registration_form_schema_trigger`);
// admins customize only additional fields. Acceptance stores the submitted
// values as a `forms_answers` row and sends the mails defined on the form's
// notification settings — through the same template pipeline as every other
// form mail.

// Re-exported from the pure registration lib (single implementation; the
// forms module is the forms-domain surface).
export { buildRegistrationFormSchema, stripRegistrationSecretAnswers, REGISTRATION_FORM_SYSTEM_FIELD_NAMES } from '../lib/tenantRegistration';

/**
 * Display-safe field definitions for the public registration page: no upload
 * storage configuration, no reply-to flag, no internal flags — the lookup is
 * a public endpoint.
 */
export const sanitizeRegistrationFieldsForPublic = (
  fields: FormFieldDefinition[],
): Array<Record<string, unknown>> =>
  fields
    .filter((field) => !field.system && !DISPLAY_ONLY_FIELD_TYPES.has(field.type))
    .map((field) => ({
      name: field.name,
      type: field.type,
      label: field.label,
      ...(field.description ? { description: field.description } : {}),
      ...(field.placeholder ? { placeholder: field.placeholder } : {}),
      ...(field.required ? { required: true } : {}),
      ...(field.options?.length ? { options: field.options } : {}),
      ...(field.allow_custom ? { allow_custom: true } : {}),
    }));

/**
 * Default registration confirmation content (used when the form has no custom
 * confirmation message). Link accounts are pre-confirmed — the mail is a
 * welcome mail with the console login link, not an e-mail verification.
 */
const buildRegistrationConfirmationContent = (input: {
  workspaceName: string;
  username: string;
  loginUrl: string;
}): { subject: string; text: string; html: string } => {
  const subject = `Willkommen bei ${input.workspaceName}`;
  const text = [
    `Hallo ${input.username},`,
    '',
    `willkommen im Arbeitsbereich ${input.workspaceName}! Deine Registrierung ist abgeschlossen.`,
    '',
    `Zur Anmeldung: ${input.loginUrl}`,
  ].join('\n');
  const html = [
    '<div style="font-family:Arial,sans-serif;line-height:1.5;color:#1f2937;">',
    `<p>Hallo ${escapeHtml(input.username)},</p>`,
    `<p>willkommen im Arbeitsbereich <strong>${escapeHtml(input.workspaceName)}</strong>! Deine Registrierung ist abgeschlossen.</p>`,
    `<p><a href="${escapeHtml(input.loginUrl)}">Zur Anmeldung</a></p>`,
    '</div>',
  ].join('');
  return { subject, text, html };
};

export interface RegistrationFormMailInput {
  env: Env;
  requestUrl: string;
  form: FormRow;
  fields: FormFieldDefinition[];
  /** Validated answers (custom fields + username/e-mail context; password stripped). */
  answers: Record<string, FormAnswerValue>;
  answerId: string;
  submittedBy: string | null;
  registrantEmail: string;
  registrantUsername: string;
  loginUrl: string;
}

/**
 * Queues the mails for a completed registration-form acceptance:
 * the admin/staff notification (standard pipeline, off by default) and the
 * customizable confirmation mail to the registrant. Both are best-effort —
 * a mail failure must not fail the membership acceptance; errors are logged.
 */
export const enqueueRegistrationFormMails = async (input: RegistrationFormMailInput): Promise<void> => {
  const admin = await createSupabaseAdminClient(input.env);

  try {
    await enqueueFormAnswerNotifications({
      env: input.env,
      requestUrl: input.requestUrl,
      form: input.form,
      fields: input.fields,
      answers: input.answers,
      answerId: input.answerId,
      submittedBy: input.submittedBy,
      submittedVia: 'registration',
      sourceSlug: 'registration',
    });
  } catch (error) {
    console.error(`[registration-form] notification enqueueing failed for form ${input.form.id}:`, error instanceof Error ? error.message : error);
  }

  try {
    const { data: settings, error: settingsError } = await admin
      .from('form_notification_settings')
      .select('custom_from_name, confirmation_message_html, confirmation_subject')
      .eq('form_id', input.form.id)
      .maybeSingle();
    if (settingsError) throw new Error(settingsError.message);

    const displayName = await resolveFormDisplayName(admin, input.form);
    const templateTokens = buildTemplateTokens({
      form: input.form,
      fields: input.fields,
      answers: input.answers,
      fileLinks: [],
      answerId: input.answerId,
      submittedVia: 'registration',
      sourceSlug: 'registration',
      recipientName: input.registrantUsername,
      workspaceName: displayName,
    });
    // Registration-specific tokens (editor chips: $username / $email / $login_url).
    templateTokens.username = { html: escapeHtml(input.registrantUsername), text: input.registrantUsername };
    templateTokens.email = { html: escapeHtml(input.registrantEmail), text: input.registrantEmail };
    templateTokens.login_url = { html: escapeHtml(input.loginUrl), text: input.loginUrl };

    const customHtml = hasUsableTemplate(settings?.confirmation_message_html)
      ? (settings!.confirmation_message_html as string)
      : null;
    const customSubject = hasUsableSubject(settings?.confirmation_subject)
      ? (settings!.confirmation_subject as string)
      : null;
    const senderOverride = resolveSenderOverridePayload(settings ?? null);

    const defaultContent = buildRegistrationConfirmationContent({
      workspaceName: displayName,
      username: input.registrantUsername,
      loginUrl: input.loginUrl,
    });
    const content = customHtml
      ? { subject: defaultContent.subject, ...renderTemplateMessage(customHtml, templateTokens) }
      : defaultContent;
    const subject = customSubject ? renderTemplateSubject(customSubject, templateTokens) : content.subject;

    const { data: job, error: jobError } = await admin
      .from('mail_delivery_jobs')
      .insert({
        event_type: 'registration_form_confirmation',
        status: 'pending',
        form_id: input.form.id,
        answer_id: input.answerId,
        recipient_email: input.registrantEmail,
        subject,
        payload: {
          html: content.html,
          text: content.text,
          ...senderOverride,
          formName: input.form.name,
          formSlug: input.form.slug,
          answerId: input.answerId,
          submittedVia: 'registration',
          sourceSlug: 'registration',
          recipientKind: 'registrant',
          recipientLabel: input.registrantUsername,
        },
        queued_by: input.submittedBy,
      })
      .select('id')
      .single();
    if (jobError) throw new Error(jobError.message);
    if (!job) return;

    const { error: eventsError } = await admin
      .from('mail_delivery_events')
      .insert({
        job_id: (job as { id: string }).id,
        event_type: 'queued',
        message: 'Queued registration confirmation mail for delivery.',
        metadata: { formId: input.form.id, answerId: input.answerId },
      });
    if (eventsError) throw new Error(eventsError.message);

    const result = await admin.functions.invoke('send_email', {
      body: { mode: 'deliver-job', jobId: (job as { id: string }).id },
    });
    if (result.error) {
      console.error(`Failed to invoke send_email for registration confirmation job ${(job as { id: string }).id}:`, result.error.message);
    }
  } catch (error) {
    console.error(`[registration-form] confirmation enqueueing failed for form ${input.form.id}:`, error instanceof Error ? error.message : error);
  }
};

export default forms;
