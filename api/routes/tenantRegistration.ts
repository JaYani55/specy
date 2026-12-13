/**
 * Tenant registration links (Phase B of
 * specs/plans/tenant-roles-and-self-service-registration.md).
 *
 * Route surface:
 *   - Link management (tenant admin): create/list/revoke under
 *     /api/tenants/:tenantId/registration-links — the organization-panel UI
 *     lives in the plugin repo (D18 split).
 *   - Public: GET /api/tenant-registration/lookup (token-hash based display
 *     data) and POST /api/tenant-registration/accept with BOTH personas:
 *       * Persona 1 — existing authenticated user (session bearer); the
 *         already-member path is idempotent (no use consumed),
 *       * Persona 2 — new account (no bearer; pre-confirmed user),
 *     plus the headless S2S acceptance (decision D20): a tenant-pinned PAT
 *     (`pinned_tenant_id` = the link's tenant, `allowed_aud` ⊇
 *     `specy-customer-app`) acts as tenant-scoped machine authority for this
 *     link only — it never lends its linked account's authority to the
 *     registrant; the new user gets their own minted session.
 *
 * Hardening (K12): 32-byte `trl_` token, SHA-256-only storage, raw shown once,
 * expiry + max-use semantics, atomic consumption RPC
 * (`consume_tenant_registration_link`) as the over-acceptance guard.
 * Acceptance follows the K13 bootstrap: base `user` role + user_profile
 * (trigger bootstraps the personal default workspace), then the membership
 * insert (insert-only: suspended/removed rows are rejected, never revived)
 * and the active-tenant pointer (via switch_active_tenant).
 *
 * Kill-switch (D14): `core.tenant_registration.enabled` (default on) — 404
 * platform-wide when disabled; the tenant-admin link act is the per-tenant
 * activation.
 */
import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Env } from '../lib/supabase';
import { createSupabaseAdminClient, createSupabaseClient } from '../lib/supabase';
import { requireAuthSession, requireTenantRole, verifyAuthSession } from '../lib/auth';
import { hashApiToken, isApiToken } from '../lib/apiTokenCrypto';
import { mintSupabaseSession } from '../lib/apiTokens';
import { checkRateLimit, getClientIp, REGISTER_RATE_LIMIT } from '../lib/rateLimit';
import { CORE_NAMESPACE, getConfigValue, getPublicUrlConfig, getTenantRegistrationEnabled } from '../lib/systemConfig';
import { normalizeRegistrationConfig } from '../lib/registration';
import {
  classifyLinkState,
  generateRegistrationToken,
  hashRegistrationToken,
  hasRegistrationToken,
  isRegistrationToken,
  remainingUses,
  validateLinkCreateInput,
  validateNewAccountAcceptInput,
} from '../lib/tenantRegistration';

const tenantRegistration = new Hono<{ Bindings: Env }>();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const LINK_METADATA_COLUMNS =
  'id, tenant_id, sub_tenant_id, label, status, tenant_roles, max_registrations, registration_count, expires_at, created_by, created_at, updated_at';

const CUSTOMER_APP_AUDIENCE = 'specy-customer-app';

interface LinkRow {
  id: string;
  tenant_id: string;
  created_by: string | null;
  sub_tenant_id: string | null;
  label: string;
  status: string;
  tenant_roles: string[];
  max_registrations: number | null;
  registration_count: number;
  expires_at: string | null;
}

async function resolveOrigin(env: Env, requestUrl: URL): Promise<string> {
  const [overrideRaw, publicUrlConfig] = await Promise.all([
    getConfigValue(env, CORE_NAMESPACE, 'registration.origin_override'),
    getPublicUrlConfig(env, requestUrl.origin),
  ]);
  const config = normalizeRegistrationConfig({ originOverride: overrideRaw });
  return (config.originOverride || publicUrlConfig.publicUrl || requestUrl.origin).replace(/\/+$/, '');
}

async function rateLimited(
  c: { req: { header(name: string): string | undefined } },
  bucket: string,
): Promise<Response | null> {
  const ip = getClientIp((name) => c.req.header(name));
  const rate = checkRateLimit(`${bucket}:${ip}`, REGISTER_RATE_LIMIT);
  if (rate.allowed) return null;
  return new Response(
    JSON.stringify({ error: 'Zu viele Versuche. Bitte versuche es später erneut.' }),
    { status: 429, headers: { 'content-type': 'application/json', 'Retry-After': String(rate.retryAfterSeconds) } },
  );
}

async function jsonError(message: string, status: number): Promise<Response> {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

// ── Link management (tenant admin) ───────────────────────────────────────────

// POST /api/tenants/:tenantId/registration-links — generate (raw shown once).
tenantRegistration.post('/tenants/:tenantId/registration-links', async (c) => {
  const tenantId = c.req.param('tenantId');
  if (!UUID_RE.test(tenantId)) return c.json({ error: 'Invalid workspace id.' }, 400);

  const auth = await requireTenantRole(c, tenantId, []);
  if (auth instanceof Response) return auth;

  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body) return c.json({ error: 'Ungültige Anfrage.' }, 400);

  const input = validateLinkCreateInput(body);
  if ('error' in input) return c.json({ error: input.error }, 400);
  const { label, subTenantId, tenantRoles, maxRegistrations, expiresAt } = input.value;

  const client = await createSupabaseClient(c.env, auth.token);

  // Fixed mode: the sub-tenant must exist in this workspace and be active.
  if (subTenantId) {
    const { data: subTenant } = await client
      .from('sub_tenants')
      .select('id, status')
      .eq('id', subTenantId)
      .eq('tenant_id', tenantId)
      .maybeSingle();
    if (!subTenant) return c.json({ error: 'Sub-Arbeitsbereich nicht gefunden.' }, 404);
    if (subTenant.status !== 'active') {
      return c.json({ error: 'Der Sub-Arbeitsbereich ist archiviert und kann nicht verknüpft werden.' }, 400);
    }
  }

  // Role validation is enforced by the DB trigger as well; a pre-check gives a
  // clean 400 with the offending names instead of a 500 from the trigger.
  if (tenantRoles.length) {
    const { data: definitions } = await client
      .from('tenant_role_definitions')
      .select('name')
      .eq('tenant_id', tenantId);
    const known = new Set((definitions ?? []).map((d) => d.name.toLowerCase()));
    const unknown = tenantRoles.filter((role) => !known.has(role.toLowerCase()));
    if (unknown.length) {
      return c.json({ error: `Unbekannte Rolle(n): ${unknown.join(', ')}. Definiere sie zuerst.` }, 400);
    }
  }

  const generated = generateRegistrationToken();
  const tokenHash = await hashRegistrationToken(generated.raw);

  const admin = await createSupabaseAdminClient(c.env);
  const { data, error } = await admin
    .from('tenant_registration_links')
    .insert({
      tenant_id: tenantId,
      sub_tenant_id: subTenantId,
      label,
      token_hash: tokenHash,
      // Chunk 1.6 (D30): the raw token is persisted (service-key-only column)
      // so the organization panel can display/copy the link anytime, not only
      // once at creation. The hash remains the validation path.
      token_raw: generated.raw,
      tenant_roles: tenantRoles,
      max_registrations: maxRegistrations,
      expires_at: expiresAt,
      created_by: auth.userId,
    })
    .select(LINK_METADATA_COLUMNS)
    .single();
  if (error || !data) {
    const conflict = (error as { code?: string } | null)?.code === '23505';
    return c.json(
      { error: conflict ? 'Ein Link mit diesem Bezeichner existiert bereits.' : 'Der Link konnte nicht erstellt werden.' },
      conflict ? 409 : 500,
    );
  }

  const origin = await resolveOrigin(c.env, new URL(c.req.url));
  return c.json(
    {
      link: data,
      // Raw token — shown exactly once (K12).
      token: generated.raw,
      registration_url: `${origin}/register/${generated.raw}`,
    },
    201,
  );
});

// GET /api/tenants/:tenantId/registration-links — metadata + the full link
// URL (owner decision D30: links are public distribution artifacts and must
// be copyable anytime). The raw token lives in the service-key-only
// `token_raw` column (202612140003); visibility is still RLS-authoritative
// via the USER-client metadata read, the admin client only contributes the
// raw tokens for the visible rows. Legacy links (created before
// 202612140003) have no stored raw value — registration_url is null and the
// UI shows the creation-time-only hint.
tenantRegistration.get('/tenants/:tenantId/registration-links', async (c) => {
  const tenantId = c.req.param('tenantId');
  if (!UUID_RE.test(tenantId)) return c.json({ error: 'Invalid workspace id.' }, 400);

  const auth = await requireTenantRole(c, tenantId, []);
  if (auth instanceof Response) return auth;

  const client = await createSupabaseClient(c.env, auth.token);
  const { data, error } = await client
    .from('tenant_registration_links')
    .select(LINK_METADATA_COLUMNS)
    .eq('tenant_id', tenantId)
    .order('created_at', { ascending: false });
  if (error) return c.json({ error: 'Links konnten nicht geladen werden.' }, 500);

  const rows = (data ?? []) as unknown as (LinkRow & { id: string })[];

  // Raw tokens for the RLS-visible rows only (service-key column read).
  const rawByLinkId = new Map<string, string>();
  if (rows.length) {
    const admin = await createSupabaseAdminClient(c.env);
    const { data: rawRows, error: rawError } = await admin
      .from('tenant_registration_links')
      .select('id, token_raw')
      .in('id', rows.map((row) => row.id));
    if (rawError) return c.json({ error: 'Links konnten nicht geladen werden.' }, 500);
    for (const row of (rawRows ?? []) as unknown as { id: string; token_raw: string | null }[]) {
      if (row.token_raw) rawByLinkId.set(row.id, row.token_raw);
    }
  }

  const origin = await resolveOrigin(c.env, new URL(c.req.url));
  const now = Date.now();
  const links = rows.map((row) => {
    const state = classifyLinkState(row, now);
    const tokenRaw = rawByLinkId.get(row.id) ?? null;
    return {
      ...row,
      active: state.active,
      state_reason: state.reason,
      remaining_uses: remainingUses(row),
      registration_url: tokenRaw ? `${origin}/register/${tokenRaw}` : null,
    };
  });
  return c.json({ links, total: links.length });
});

// DELETE /api/registration-links/:id — revoke (effective immediately) by
// default; `?purge=true` hard-DELETES the link row instead (Chunk 1.6, owner
// decision: links must be deletable, not only revocable). Deletion is
// irreversible and kills an active link immediately; memberships created
// through the link are unaffected (they are independent rows). The audit
// trail (no FK) is preserved with an explicit 'delete' audit row.
tenantRegistration.delete('/registration-links/:id', async (c) => {
  const linkId = c.req.param('id');
  if (!UUID_RE.test(linkId)) return c.json({ error: 'Invalid link id.' }, 400);
  const purge = c.req.query('purge') === 'true';

  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;

  const client = await createSupabaseClient(c.env, auth.token);
  const { data: link } = await client
    .from('tenant_registration_links')
    .select('id, tenant_id, label')
    .eq('id', linkId)
    .maybeSingle();
  if (!link) return c.json({ error: 'Link nicht gefunden.' }, 404);

  const admin = await requireTenantRole(c, link.tenant_id, []);
  if (admin instanceof Response) return admin;

  if (purge) {
    const adminClient = await createSupabaseAdminClient(c.env);
    const { error } = await adminClient
      .from('tenant_registration_links')
      .delete()
      .eq('id', linkId);
    if (error) return c.json({ error: 'Der Link konnte nicht gelöscht werden.' }, 500);

    // Audit row for the irreversible deletion (best-effort).
    try {
      await adminClient.from('tenant_registration_links_audit').insert({
        link_id: linkId,
        action: 'delete',
        actor_user_id: auth.userId,
        details: { label: (link as { label?: string | null }).label ?? null, purged: true },
      });
    } catch {
      /* best-effort */
    }
    return c.json({ success: true, deleted: true });
  }

  const { error } = await client
    .from('tenant_registration_links')
    .update({ status: 'revoked' })
    .eq('id', linkId);
  if (error) return c.json({ error: 'Der Link konnte nicht widerrufen werden.' }, 500);

  return c.json({ success: true });
});

// ── Public: lookup ────────────────────────────────────────────────────────────

// GET /api/tenant-registration/lookup?token=… — safe display data (public).
tenantRegistration.get('/tenant-registration/lookup', async (c) => {
  const limited = await rateLimited(c, 'tenant-registration-lookup');
  if (limited) return limited;

  const token = c.req.query('token');
  if (!isRegistrationToken(token)) return c.json({ error: 'Ungültiger Registrierungs-Link.' }, 400);

  const tokenHash = await hashRegistrationToken(token as string);
  const admin = await createSupabaseAdminClient(c.env);
  const { data: link } = await admin
    .from('tenant_registration_links')
    .select('id, tenant_id, created_by, sub_tenant_id, label, status, tenant_roles, max_registrations, registration_count, expires_at')
    .eq('token_hash', tokenHash)
    .maybeSingle();
  if (!link) return c.json({ error: 'Registrierungs-Link nicht gefunden.' }, 404);

  const state = classifyLinkState(link as unknown as LinkRow);
  const { data: tenant } = await admin.from('tenants').select('name').eq('id', link.tenant_id).maybeSingle();

  // The inviter's username drives the invitation headline; the workspace name
  // is shown as the scope badge (see RegisterLink.tsx).
  let inviterUsername: string | null = null;
  if (link.created_by) {
    const { data: inviter } = await admin
      .from('user_profile')
      .select('Username')
      .eq('user_id', link.created_by)
      .maybeSingle();
    inviterUsername = inviter?.Username ?? null;
  }

  return c.json({
    organization_name: tenant?.name ?? null,
    inviter_username: inviterUsername,
    label: link.label,
    mode: link.sub_tenant_id ? 'fixed' : 'per_registration',
    tenant_roles: link.tenant_roles,
    expires_at: link.expires_at,
    remaining_uses: remainingUses(link),
    active: state.active,
    state_reason: state.reason,
  });
});

// ── Public: accept ────────────────────────────────────────────────────────────

/**
 * Shared acceptance steps (plan §3.3): link consumption → sub-tenant
 * resolution (D15) → membership insert (insert-only; suspended/removed rows
 * are rejected, never revived) → active-tenant pointer → audit.
 * The admin client is the documented exception of the invitation-accept path
 * (a brand-new member cannot pass membership RLS on their own).
 */
async function runAcceptanceSteps(deps: {
  admin: Awaited<ReturnType<typeof createSupabaseAdminClient>>;
  link: LinkRow;
  tokenHash: string;
  userId: string;
  username: string | null;
  persona: string;
}): Promise<{ subTenantId: string; tenantRoles: string[] } | Response> {
  const { admin, link, tokenHash, userId, username, persona } = deps;

  // 1. Atomic consumption (over-acceptance guard). A null row means the link
  //    was exhausted/revoked/expired in the race window.
  const { data: consumed, error: consumeError } = await admin
    .rpc('consume_tenant_registration_link', { p_token_hash: tokenHash })
    .maybeSingle();
  if (consumeError || !consumed) {
    return jsonError('Der Registrierungs-Link ist nicht mehr gültig.', 410);
  }

  // 2. Sub-tenant resolution (D15).
  let subTenantId: string;
  if (link.sub_tenant_id) {
    const { data: subTenant } = await admin
      .from('sub_tenants')
      .select('id, status')
      .eq('id', link.sub_tenant_id)
      .maybeSingle();
    if (!subTenant || subTenant.status !== 'active') {
      return jsonError('Der verknüpfte Sub-Arbeitsbereich ist nicht mehr verfügbar.', 410);
    }
    subTenantId = subTenant.id;
  } else {
    // Per-registration mode (Chunk 1.6, D23/D24): the shared provisioning RPC
    // applies the <Username>-<Arbeitsbereichsname> naming convention and the
    // user_bound binding (K20 — one implementation of sub-workspace
    // semantics). service_role-only RPC; this route runs server-side after
    // token validation. No actor: self-registration records the user.
    const { data: provisioned, error: provisionError } = await admin.rpc(
      'provision_user_bound_sub_tenant',
      {
        p_tenant_id: link.tenant_id,
        p_user_id: userId,
        p_username: username ?? null,
      },
    );
    if (provisionError || typeof provisioned !== 'string') {
      return jsonError('Der Sub-Arbeitsbereich konnte nicht erstellt werden.', 500);
    }
    subTenantId = provisioned;
  }

  // 3. Membership insert — insert-only semantics: an existing
  //    suspended/removed row is rejected, never silently revived. The
  //    tenant_roles validation trigger (202612080001) enforces definition
  //    existence at the DB layer.
  const { data: membership, error: membershipError } = await admin
    .from('tenant_users')
    .insert({
      tenant_id: link.tenant_id,
      user_id: userId,
      sub_tenant_id: subTenantId,
      tenant_roles: link.tenant_roles,
      is_tenant_admin: false,
      status: 'active',
    })
    .select('tenant_roles')
    .single();
  if (membershipError) {
    const conflict = (membershipError as { code?: string } | null)?.code === '23505';
    return jsonError(
      conflict
        ? 'Du bist bereits Mitglied dieses Arbeitsbereichs.'
        : 'Die Mitgliedschaft konnte nicht erstellt werden.',
      conflict ? 409 : 500,
    );
  }

  // 4. Active-tenant pointer (K13/P5) via the sanctioned definer RPC — first
  //    login lands in the joined workspace, not the bootstrapped personal one.
  await admin.rpc('switch_active_tenant', { p_tenant_id: link.tenant_id });

  // 5. Audit (best-effort — acceptance must not fail over the audit write).
  try {
    await admin.from('tenant_registration_links_audit').insert({
      link_id: link.id,
      action: 'accept',
      actor_user_id: userId,
      details: { persona, membership_user_id: userId, sub_tenant_id: subTenantId },
    });
  } catch {
    /* best-effort */
  }

  return { subTenantId, tenantRoles: (membership?.tenant_roles as string[]) ?? link.tenant_roles };
}

type PreconfirmedAccountResult =
  | { userId: string }
  | { error: string; status: number }
  | { exists: true; message: string };

async function createPreconfirmedAccount(
  admin: Awaited<ReturnType<typeof createSupabaseAdminClient>>,
  input: { email: string; username: string; password: string },
): Promise<PreconfirmedAccountResult> {
  // Duplicate-e-mail rejection with the structured account_exists semantics
  // (machine-readable so an external app can switch to persona 1).
  let emailExists = false;
  for (let page = 1; page <= 20; page += 1) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) {
      console.error('[tenant-registration] auth user lookup failed:', error.message);
      return { error: 'Die Registrierung ist derzeit nicht verfügbar. Bitte versuche es später erneut.', status: 500 };
    }
    if ((data.users ?? []).some((user) => (user.email ?? '').trim().toLowerCase() === input.email)) {
      emailExists = true;
      break;
    }
    if ((data.users ?? []).length < 1000) break;
  }
  if (emailExists) {
    return { exists: true, message: 'Für diese E-Mail-Adresse existiert bereits ein Konto. Bitte melde dich an.' };
  }

  // Tenant-link acceptance creates PRE-CONFIRMED users — independent of the
  // Phase A confirmation toggle (plan §3.3: the tenant-admin activation of the
  // link is the trust anchor; a pending confirmation would break the S2S
  // minted session).
  const { data: createdUser, error: createError } = await admin.auth.admin.createUser({
    email: input.email,
    password: input.password,
    email_confirm: true,
    user_metadata: { username: input.username },
  });
  if (createError || !createdUser?.user?.id) {
    console.error('[tenant-registration] auth user creation failed:', createError?.message);
    return { error: 'Das Konto konnte nicht erstellt werden. Bitte versuche es erneut.', status: 500 };
  }

  const userId = createdUser.user.id;
  const rollback = async (): Promise<void> => {
    try {
      await admin.from('user_profile').delete().eq('user_id', userId);
    } catch { /* best effort */ }
    try {
      await admin.auth.admin.deleteUser(userId);
    } catch (error) {
      console.error('[tenant-registration] rollback failed for user', userId, error);
    }
  };

  const { error: profileError } = await admin
    .from('user_profile')
    .insert({ user_id: userId, 'Username': input.username });
  if (profileError) {
    console.error(`[tenant-registration] user_profile insert failed for ${userId}: ${profileError.message}`);
    await rollback();
    return { error: 'Das Konto konnte nicht erstellt werden. Bitte versuche es erneut.', status: 500 };
  }

  // Base platform role (K13) — required for the console login gate.
  const { data: userRole } = await admin.from('roles').select('id').eq('name', 'user').maybeSingle();
  if (userRole?.id) {
    const { error: roleError } = await admin.from('user_roles').insert({ user_id: userId, role_id: userRole.id });
    if (roleError) {
      console.error(`[tenant-registration] base role insert failed for ${userId}: ${roleError.message}`);
      await rollback();
      return { error: 'Das Konto konnte nicht erstellt werden. Bitte versuche es erneut.', status: 500 };
    }
  }

  return { userId };
}

interface AcceptBody {
  token?: unknown;
  email?: unknown;
  username?: unknown;
  password?: unknown;
}

tenantRegistration.post('/tenant-registration/accept', async (c) => {
  const limited = await rateLimited(c, 'tenant-registration-accept');
  if (limited) return limited;

  // Kill-switch (D14) — 404 platform-wide when disabled.
  if (!(await getTenantRegistrationEnabled(c.env))) {
    return c.json({ error: 'Not found' }, 404);
  }

  const body = await c.req.json().catch(() => null) as AcceptBody | null;
  if (!body || !hasRegistrationToken(body)) {
    return c.json({ error: 'Ungültiger Registrierungs-Link.' }, 400);
  }

  const tokenHash = await hashRegistrationToken(body.token as string);
  const admin = await createSupabaseAdminClient(c.env);
  const { data: link } = await admin
    .from('tenant_registration_links')
    .select('id, tenant_id, sub_tenant_id, label, status, tenant_roles, max_registrations, registration_count, expires_at')
    .eq('token_hash', tokenHash)
    .maybeSingle();
  if (!link) return c.json({ error: 'Registrierungs-Link nicht gefunden.' }, 404);

  const linkRow = link as unknown as LinkRow;
  const state = classifyLinkState(linkRow);
  if (!state.active) {
    return c.json({ error: 'Der Registrierungs-Link ist nicht mehr gültig.' }, 410);
  }

  const authorization = c.req.header('Authorization');
  const bearer = authorization?.match(/^Bearer\s+(.+)$/i)?.[1] ?? null;
  const pat = bearer && isApiToken(bearer) ? bearer : null;

  if (pat) {
    // ── S2S acceptance (D20) ──────────────────────────────────────────────
    const inputError = validateNewAccountAcceptInput(body);
    if (inputError) return c.json({ error: inputError }, 400);

    const patHash = await hashApiToken(pat);
    const { data: tokenRow } = await admin
      .from('api_tokens')
      .select('id, revoked_at, expires_at, pinned_tenant_id, allowed_aud')
      .eq('token_hash', patHash)
      .maybeSingle();
    const row = tokenRow as { revoked_at: string | null; expires_at: string | null; pinned_tenant_id: string | null; allowed_aud: string[] | null } | null;
    if (!row || row.revoked_at || (row.expires_at && new Date(row.expires_at).getTime() <= Date.now())) {
      return c.json({ error: 'Ungültiger API-Token.' }, 401);
    }
    if (row.pinned_tenant_id !== linkRow.tenant_id) {
      return c.json({ error: 'Der API-Token ist nicht für diesen Arbeitsbereich freigeschaltet.' }, 403);
    }
    if (!row.allowed_aud?.includes(CUSTOMER_APP_AUDIENCE)) {
      return c.json({ error: 'Der API-Token fehlt die erforderliche Zielgruppe.' }, 403);
    }

    const email = (typeof body.email === 'string' ? body.email : '').trim().toLowerCase();
    const username = (typeof body.username === 'string' ? body.username : '').trim();
    const password = typeof body.password === 'string' ? body.password : '';

    const created = await createPreconfirmedAccount(admin, { email, username, password });
    if ('error' in created) return c.json({ error: created.error }, created.status as ContentfulStatusCode);
    if ('exists' in created) {
      return c.json({ error: created.message, code: 'account_exists' }, 409);
    }

    const steps = await runAcceptanceSteps({
      admin,
      link: linkRow,
      tokenHash,
      userId: created.userId,
      username,
      persona: 's2s_pat',
    });
    if (steps instanceof Response) {
      // Roll the account back — no half-registered identity without membership.
      try {
        await admin.from('user_profile').delete().eq('user_id', created.userId);
        await admin.auth.admin.deleteUser(created.userId);
      } catch (rollbackError) {
        console.error('[tenant-registration] S2S rollback failed:', rollbackError instanceof Error ? rollbackError.message : rollbackError);
      }
      return steps;
    }

    // Mint a real session for the NEW user (the proven PAT-exchange minting
    // path) — the PAT never lends its account's authority to the registrant.
    try {
      const session = await mintSupabaseSession(c.env, created.userId);
      return c.json(
        {
          access_token: session.accessToken,
          refresh_token: session.refreshToken ?? null,
          expires_at: new Date(session.expiresAt).toISOString(),
          user: { id: created.userId, email, username },
        },
        201,
      );
    } catch (error) {
      console.error('[tenant-registration] S2S session mint failed:', error instanceof Error ? error.message : error);
      return c.json({ success: true, session_minted: false, user: { id: created.userId, email, username } }, 201);
    }
  }

  if (bearer) {
    // ── Persona 1: existing authenticated user ────────────────────────────
    const auth = await verifyAuthSession(c.env, bearer);
    if (!auth) return c.json({ error: 'Ungültige oder abgelaufene Sitzung.' }, 401);

    const { data: profile } = await admin
      .from('user_profile')
      .select('Username')
      .eq('user_id', auth.userId!)
      .maybeSingle();

    // Idempotent already-member path: no consumption, no membership touch.
    const { data: existingMembership } = await admin
      .from('tenant_users')
      .select('id, tenant_id, sub_tenant_id, tenant_roles, status')
      .eq('tenant_id', linkRow.tenant_id)
      .eq('user_id', auth.userId!)
      .maybeSingle();

    if (existingMembership?.status === 'active') {
      await admin.rpc('switch_active_tenant', { p_tenant_id: linkRow.tenant_id });
      try {
        await admin.from('tenant_registration_links_audit').insert({
          link_id: linkRow.id,
          action: 'accept',
          actor_user_id: auth.userId,
          details: { persona: 'existing_user_idempotent', membership_user_id: auth.userId },
        });
      } catch { /* best-effort */ }
      return c.json({ success: true, idempotent: true, membership: existingMembership });
    }

    if (existingMembership) {
      return c.json({ error: 'Deine bisherige Mitgliedschaft wurde gesperrt. Bitte kontaktiere den Workspace-Administrator.' }, 403);
    }

    const steps = await runAcceptanceSteps({
      admin,
      link: linkRow,
      tokenHash,
      userId: auth.userId!,
      username: profile?.Username ?? null,
      persona: 'existing_user',
    });
    if (steps instanceof Response) return steps;

    return c.json(
      {
        success: true,
        idempotent: false,
        membership: {
          tenant_id: linkRow.tenant_id,
          sub_tenant_id: steps.subTenantId,
          tenant_roles: steps.tenantRoles,
          status: 'active',
        },
      },
      201,
    );
  }

  // ── Persona 2: new account (no bearer) ──────────────────────────────────
  const inputError = validateNewAccountAcceptInput(body);
  if (inputError) return c.json({ error: inputError }, 400);

  const email = (typeof body.email === 'string' ? body.email : '').trim().toLowerCase();
  const username = (typeof body.username === 'string' ? body.username : '').trim();
  const password = typeof body.password === 'string' ? body.password : '';

  const created = await createPreconfirmedAccount(admin, { email, username, password });
  if ('error' in created) return c.json({ error: created.error }, created.status as ContentfulStatusCode);
  if ('exists' in created) {
    return c.json({ error: created.message, code: 'account_exists' }, 409);
  }

  const steps = await runAcceptanceSteps({
    admin,
    link: linkRow,
    tokenHash,
    userId: created.userId,
    username,
    persona: 'new_account',
  });
  if (steps instanceof Response) {
    // Roll the account back — the acceptance must not leave a half-registered
    // identity without membership.
    try {
      await admin.from('user_profile').delete().eq('user_id', created.userId);
      await admin.auth.admin.deleteUser(created.userId);
    } catch (rollbackError) {
      console.error('[tenant-registration] rollback failed:', rollbackError instanceof Error ? rollbackError.message : rollbackError);
    }
    return steps;
  }

  return c.json({ success: true, user: { id: created.userId, email, username } }, 201);
});

export default tenantRegistration;
