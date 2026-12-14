import { Hono } from 'hono';
import { createSupabaseAdminClient, type Env } from '../lib/supabase';
import { getRegistrationConfig } from '../lib/systemConfig';
import {
  normalizeRegistrationInput,
  renderPlatformRegistrationConfirmationMail,
  validateRegistrationInput,
} from '../lib/registration';
import { checkRateLimit, getClientIp, REGISTER_RATE_LIMIT } from '../lib/rateLimit';

/**
 * Public, unauthenticated auth surfaces (Phase A of
 * specs/plans/tenant-roles-and-self-service-registration.md).
 *
 * Audit trail: every request through /api/* is recorded append-only by the
 * agentLogger middleware (action-logs pattern) — including body (with
 * secrets redacted) and response status — so registration attempts and
 * outcomes are auditable without a separate table.
 */
const auth = new Hono<{ Bindings: Env }>();

/**
 * GET /register-status — public flag probe for the SPA.
 *
 * Lets the login page show/hide the registration entry point and the
 * /register route decide between form and notice. Returns only the two
 * flags — no origin/link material.
 */
auth.get('/register-status', async (c) => {
  const config = await getRegistrationConfig(c.env);
  return c.json({
    enabled: config.enabled,
    requireEmailConfirmation: config.requireEmailConfirmation,
  });
});

/**
 * POST /register — public self-service account creation.
 *
 * Order of guards (plan §2.2):
 *   1. server-side flag check → 404 when off (K11: the SPA merely hides the
 *      entry point; the API is the gate and must not leak existence),
 *   2. per-IP rate limit,
 *   3. input validation (invitation-lifecycle rules, K12),
 *   4. duplicate-e-mail rejection (same semantics as the invite path),
 *   5. account creation (base `user` role, user_profile trigger bootstraps
 *      the personal default workspace, K13) + optional confirmation e-mail
 *      via the mail queue.
 */
auth.post('/register', async (c) => {
  // 1. Server-side flag gate — never trust the SPA.
  const config = await getRegistrationConfig(c.env);
  if (!config.enabled) {
    return c.json({ error: 'Not found' }, 404);
  }

  // 2. Per-IP rate limiting (abuse mitigation for unauthenticated signup).
  const ip = getClientIp((name) => c.req.header(name));
  const rate = checkRateLimit(`register:${ip}`, REGISTER_RATE_LIMIT);
  if (!rate.allowed) {
    return c.json(
      { error: 'Zu viele Registrierungsversuche. Bitte versuche es später erneut.' },
      429,
      { 'Retry-After': String(rate.retryAfterSeconds) },
    );
  }

  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body) {
    return c.json({ error: 'Ungültige Anfrage.' }, 400);
  }

  // 3. Input validation (same rules as the invitation lifecycle).
  const validationError = validateRegistrationInput(body);
  if (validationError) {
    return c.json({ error: validationError }, 400);
  }

  const input = normalizeRegistrationInput(body);
  const admin = await createSupabaseAdminClient(c.env);

  // 4. Duplicate e-mail rejection — same semantics as the invite accept path.
  const normalizedEmail = input.email;
  let emailExists = false;
  for (let page = 1; page <= 20; page += 1) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) {
      console.error('[register] auth user lookup failed:', error.message);
      return c.json({ error: 'Die Registrierung ist derzeit nicht verfügbar. Bitte versuche es später erneut.' }, 500);
    }
    const users = data.users ?? [];
    if (users.some((user) => (user.email ?? '').trim().toLowerCase() === normalizedEmail)) {
      emailExists = true;
      break;
    }
    if (users.length < 1000) break;
  }

  if (emailExists) {
    return c.json(
      { error: 'Für diese E-Mail-Adresse existiert bereits ein Konto. Bitte melde dich an.' },
      409,
    );
  }

  // 5. Account creation.
  const { data: createdUser, error: createError } = await admin.auth.admin.createUser({
    email: input.email,
    password: input.password,
    email_confirm: !config.requireEmailConfirmation,
    user_metadata: { username: input.username },
  });

  if (createError || !createdUser?.user?.id) {
    console.error('[register] auth user creation failed:', createError?.message);
    return c.json({ error: 'Das Konto konnte nicht erstellt werden. Bitte versuche es erneut.' }, 500);
  }

  const userId = createdUser.user.id;

  const rollback = async (): Promise<void> => {
    try {
      await admin.from('user_profile').delete().eq('user_id', userId);
    } catch { /* best effort */ }
    try {
      await admin.auth.admin.deleteUser(userId);
    } catch (error) {
      console.error('[register] rollback failed for user', userId, error);
    }
  };

  // Profile row — its insert trigger bootstraps the personal default
  // workspace (K13).
  const { error: profileError } = await admin
    .from('user_profile')
    .insert({ user_id: userId, 'Username': input.username });
  if (profileError) {
    console.error(`[register] user_profile insert failed for ${userId}: ${profileError.message}`);
    await rollback();
    return c.json({ error: 'Das Konto konnte nicht erstellt werden. Bitte versuche es erneut.' }, 500);
  }

  // Base application role (same as the invitation path).
  const { data: userRole } = await admin
    .from('roles')
    .select('id')
    .eq('name', 'user')
    .maybeSingle();
  if (userRole?.id) {
    const { error: roleError } = await admin
      .from('user_roles')
      .insert({ user_id: userId, role_id: userRole.id });
    if (roleError) {
      console.error(`[register] base role insert failed for ${userId}: ${roleError.message}`);
      await rollback();
      return c.json({ error: 'Das Konto konnte nicht erstellt werden. Bitte versuche es erneut.' }, 500);
    }
  }

  // Confirmation e-mail via the mail queue (event_type:
  // 'registration_confirmation'). generateLink returns the signup action
  // link without GoTrue sending its own mail.
  if (config.requireEmailConfirmation) {
    const { data: linkData, error: linkError } = await admin.auth.admin.generateLink({
      type: 'signup',
      email: input.email,
      password: input.password,
    });
    const actionLink = linkData?.properties?.action_link;
    if (linkError || !actionLink) {
      console.error(`[register] confirmation link generation failed for ${userId}: ${linkError?.message}`);
      await rollback();
      return c.json({ error: 'Die Bestätigungs-E-Mail konnte nicht vorbereitet werden. Bitte versuche es erneut.' }, 500);
    }

    // Mail content is super-admin customizable (Verwaltung → Konten →
    // Registrierung); unset values fall back to the built-in default.
    const mail = renderPlatformRegistrationConfirmationMail({
      confirmationUrl: actionLink,
      email: input.email,
      username: input.username,
      customSubject: config.confirmationSubject,
      customMessageHtml: config.confirmationMessageHtml,
    });

    const { error: queueError } = await admin.from('mail_delivery_jobs').insert({
      event_type: 'registration_confirmation',
      status: 'pending',
      recipient_email: input.email,
      subject: mail.subject,
      payload: {
        html: mail.html,
        text: mail.text,
        registration_confirmation_url: actionLink,
        user_id: userId,
      },
      queued_by: null,
    });
    if (queueError) {
      console.error(`[register] confirmation mail queueing failed for ${userId}: ${queueError.message}`);
      await rollback();
      return c.json({ error: 'Die Bestätigungs-E-Mail konnte nicht gesendet werden. Bitte versuche es erneut.' }, 500);
    }
  }

  console.log(`[register] self-service registration completed for user ${userId}`);
  return c.json(
    { success: true, requiresEmailConfirmation: config.requireEmailConfirmation },
    201,
  );
});
export default auth;
