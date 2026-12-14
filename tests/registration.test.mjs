/**
 * registration.test.mjs — unit tests for the platform self-service
 * registration (Phase A of specs/plans/tenant-roles-and-self-service-registration.md).
 *
 * Covers the pure logic in api/lib/registration.ts (validation rules
 * mirroring the hardened invitation lifecycle, config normalization,
 * origin resolution) and api/lib/rateLimit.ts (per-IP fixed-window limiter).
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { readFile } from 'node:fs/promises';

import {
  USERNAME_MIN_LENGTH,
  USERNAME_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  validateRegistrationInput,
  normalizeRegistrationInput,
  normalizeRegistrationConfig,
  resolveRegistrationOrigin,
  buildRegistrationLink,
  validateRegistrationOriginOverride,
  DEFAULT_PLATFORM_REGISTRATION_SUBJECT,
  buildDefaultPlatformRegistrationMailContent,
  renderPlatformRegistrationConfirmationMail,
} from '../api/lib/registration.ts';

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

import {
  checkRateLimit,
  resetRateLimits,
  getClientIp,
} from '../api/lib/rateLimit.ts';

describe('registration input validation', () => {
  it('accepts a valid payload', () => {
    assert.equal(
      validateRegistrationInput({ email: 'user@example.com', username: 'jan', password: 'longenough1' }),
      null,
    );
  });

  it('rejects invalid e-mail addresses', () => {
    assert.match(
      validateRegistrationInput({ email: 'not-an-email', username: 'jan', password: 'longenough1' }),
      /E-Mail/,
    );
    assert.match(
      validateRegistrationInput({ email: '', username: 'jan', password: 'longenough1' }),
      /E-Mail/,
    );
    assert.match(
      validateRegistrationInput({ email: undefined, username: 'jan', password: 'longenough1' }),
      /E-Mail/,
    );
  });

  it('enforces the invitation username rules (3–40 chars)', () => {
    assert.equal(USERNAME_MIN_LENGTH, 3);
    assert.equal(USERNAME_MAX_LENGTH, 40);

    assert.match(
      validateRegistrationInput({ email: 'a@b.co', username: 'ab', password: 'longenough1' }),
      /Benutzername/,
    );
    assert.match(
      validateRegistrationInput({ email: 'a@b.co', username: '', password: 'longenough1' }),
      /Benutzername/,
    );
    assert.match(
      validateRegistrationInput({ email: 'a@b.co', username: 'x'.repeat(41), password: 'longenough1' }),
      /Benutzername/,
    );
    assert.equal(
      validateRegistrationInput({ email: 'a@b.co', username: 'x'.repeat(40), password: 'longenough1' }),
      null,
    );
  });

  it('enforces the invitation password rule (≥ 8 chars)', () => {
    assert.equal(PASSWORD_MIN_LENGTH, 8);
    assert.match(
      validateRegistrationInput({ email: 'a@b.co', username: 'jan', password: '1234567' }),
      /Passwort/,
    );
    assert.equal(
      validateRegistrationInput({ email: 'a@b.co', username: 'jan', password: '12345678' }),
      null,
    );
    assert.match(
      validateRegistrationInput({ email: 'a@b.co', username: 'jan', password: undefined }),
      /Passwort/,
    );
  });

  it('normalizes the payload (trim + lowercase e-mail)', () => {
    assert.deepEqual(
      normalizeRegistrationInput({ email: '  User@Example.COM ', username: ' jan ', password: 'pw' }),
      { email: 'user@example.com', username: 'jan', password: 'pw' },
    );
  });
});

describe('registration config normalization', () => {
  it('defaults to off with confirmation required, no override, no mail customization', () => {
    assert.deepEqual(normalizeRegistrationConfig({}), {
      enabled: false,
      requireEmailConfirmation: true,
      originOverride: '',
      confirmationSubject: '',
      confirmationMessageHtml: '',
    });
  });

  it('parses explicit flag values', () => {
    assert.equal(normalizeRegistrationConfig({ enabled: 'true' }).enabled, true);
    assert.equal(normalizeRegistrationConfig({ enabled: 'false' }).enabled, false);
    assert.equal(normalizeRegistrationConfig({ enabled: 'yes' }).enabled, false);
    assert.equal(
      normalizeRegistrationConfig({ requireEmailConfirmation: 'false' }).requireEmailConfirmation,
      false,
    );
    assert.equal(
      normalizeRegistrationConfig({ requireEmailConfirmation: 'true' }).requireEmailConfirmation,
      true,
    );
    assert.equal(
      normalizeRegistrationConfig({ requireEmailConfirmation: '' }).requireEmailConfirmation,
      true,
    );
  });

  it('strips trailing slashes from the origin override', () => {
    assert.equal(
      normalizeRegistrationConfig({ originOverride: 'https://cms.example.com/' }).originOverride,
      'https://cms.example.com',
    );
  });
});

describe('registration link origin resolution', () => {
  it('prefers the origin override', () => {
    assert.equal(
      resolveRegistrationOrigin({ originOverride: 'https://override.example.com' }, 'https://configured.example.com', 'https://request.example.com'),
      'https://override.example.com',
    );
  });

  it('falls back to the configured Worker URL', () => {
    assert.equal(
      resolveRegistrationOrigin({ originOverride: '' }, 'https://configured.example.com', 'https://request.example.com'),
      'https://configured.example.com',
    );
  });

  it('falls back to the request URL origin last (never client headers)', () => {
    assert.equal(
      resolveRegistrationOrigin({ originOverride: '' }, '', 'https://request.example.com'),
      'https://request.example.com',
    );
  });

  it('strips trailing slashes and appends /register', () => {
    assert.equal(buildRegistrationLink('https://cms.example.com/'), 'https://cms.example.com/register');
    assert.equal(buildRegistrationLink('https://cms.example.com'), 'https://cms.example.com/register');
  });
});

describe('registration origin override validation', () => {
  it('accepts empty (reset) and absolute HTTPS URLs', () => {
    assert.equal(validateRegistrationOriginOverride(''), null);
    assert.equal(validateRegistrationOriginOverride('https://cms.example.com'), null);
    assert.equal(validateRegistrationOriginOverride('https://cms.example.com/'), null);
  });

  it('rejects non-HTTPS or malformed origins', () => {
    assert.match(validateRegistrationOriginOverride('http://cms.example.com'), /HTTPS/);
    assert.match(validateRegistrationOriginOverride('not a url'), /HTTPS/);
  });
});

describe('per-IP rate limiter', () => {
  beforeEach(() => resetRateLimits());

  it('allows up to the limit and then blocks within the window', () => {
    const options = { limit: 3, windowMs: 60_000 };
    const start = 1_000_000;

    assert.equal(checkRateLimit('ip', options, start).allowed, true);
    assert.equal(checkRateLimit('ip', options, start + 1).allowed, true);
    assert.equal(checkRateLimit('ip', options, start + 2).allowed, true);

    const blocked = checkRateLimit('ip', options, start + 3);
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.retryAfterSeconds >= 1 && blocked.retryAfterSeconds <= 60);
  });

  it('resets after the window elapses', () => {
    const options = { limit: 1, windowMs: 10_000 };
    const start = 2_000_000;

    assert.equal(checkRateLimit('ip', options, start).allowed, true);
    assert.equal(checkRateLimit('ip', options, start + 5_000).allowed, false);
    assert.equal(checkRateLimit('ip', options, start + 10_001).allowed, true);
  });

  it('keys buckets independently per key', () => {
    const options = { limit: 1, windowMs: 60_000 };
    assert.equal(checkRateLimit('a', options, 0).allowed, true);
    assert.equal(checkRateLimit('b', options, 0).allowed, true);
    assert.equal(checkRateLimit('a', options, 1).allowed, false);
  });

  it('reports retry-after as the remaining window time', () => {
    const options = { limit: 1, windowMs: 30_000 };
    checkRateLimit('ip', options, 100_000);
    const blocked = checkRateLimit('ip', options, 105_000);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.retryAfterSeconds, 25);
  });
});

describe('platform registration confirmation mail', () => {
  const ACTION_LINK = 'https://cms.example.com/auth/v1/verify?token=abc';

  it('built-in default keeps the previously hardcoded wording (byte-stable fallback)', () => {
    const content = buildDefaultPlatformRegistrationMailContent(ACTION_LINK);
    assert.equal(content.subject, 'Bestätige deine E-Mail-Adresse');
    assert.equal(DEFAULT_PLATFORM_REGISTRATION_SUBJECT, content.subject);
    assert.match(content.html, /Willkommen bei ServiceCMS!/);
    assert.match(content.html, /href="https:\/\/cms\.example\.com\/auth\/v1\/verify\?token=abc"/);
    assert.match(content.text, /Bitte bestätige deine E-Mail-Adresse/);
  });

  it('custom template renders $confirmation_url / $username / $email; unknown tokens render as "-"', () => {
    const rendered = renderPlatformRegistrationConfirmationMail({
      confirmationUrl: ACTION_LINK,
      email: 'ada@example.com',
      username: 'ada',
      customSubject: 'Bestätige deine Registrierung, $username',
      customMessageHtml: [
        '<p>Hallo <span data-token="username">$username</span>!</p>',
        '<p><span data-token="confirmation_url">$confirmation_url</span></p>',
        '<p>Deine Adresse: <span data-token="email">$email</span>, Unbekanntes: <span data-token="nope">$nope</span></p>',
      ].join(''),
    });
    assert.equal(rendered.subject, 'Bestätige deine Registrierung, ada');
    assert.match(rendered.html, /Hallo ada!/);
    assert.match(rendered.html, /ada@example\.com/);
    assert.match(rendered.html, /https:\/\/cms\.example\.com/);
    assert.match(rendered.html, /Unbekanntes: -/);
    assert.match(rendered.text, /https:\/\/cms\.example\.com/);
  });

  it('token values are HTML-escaped in the custom template path', () => {
    const rendered = renderPlatformRegistrationConfirmationMail({
      confirmationUrl: 'https://cms.example.com/verify?a=1&b=2',
      email: 'x@example.com',
      username: '<b>&amp;</b>',
      customMessageHtml: '<p><span data-token="username">$username</span></p>',
    });
    assert.match(rendered.html, /&lt;b&gt;&amp;amp;&lt;\/b&gt;/);
    assert.doesNotMatch(rendered.html, /<b>/);
  });

  it('empty or blank customization falls back to the built-in default per field', () => {
    const rendered = renderPlatformRegistrationConfirmationMail({
      confirmationUrl: ACTION_LINK,
      email: 'a@b.de',
      username: 'x',
      customSubject: '   ',
      customMessageHtml: '',
    });
    assert.equal(rendered.subject, DEFAULT_PLATFORM_REGISTRATION_SUBJECT);
    assert.match(rendered.html, /Willkommen bei ServiceCMS!/);
  });

  it('config normalization keeps the custom mail fields and defaults to unset', () => {
    assert.deepEqual(
      normalizeRegistrationConfig({}),
      {
        enabled: false,
        requireEmailConfirmation: true,
        originOverride: '',
        confirmationSubject: '',
        confirmationMessageHtml: '',
      },
    );
    const normalized = normalizeRegistrationConfig({
      confirmationSubject: '  Willkommen!  ',
      confirmationMessageHtml: '<p>Hallo <span data-token="username">$username</span></p>',
    });
    assert.equal(normalized.confirmationSubject, 'Willkommen!');
    assert.match(normalized.confirmationMessageHtml, /data-token="username"/);
  });

  it('the register route renders the queued mail via the shared helper (CI-28 superseded)', async () => {
    const route = await read('api/routes/auth.ts');
    assert.match(route, /renderPlatformRegistrationConfirmationMail\(/);
    assert.match(route, /customSubject: config\.confirmationSubject/);
    assert.match(route, /customMessageHtml: config\.confirmationMessageHtml/);
    // The hardcoded copy moved to api/lib/registration.ts.
    assert.doesNotMatch(route, /Willkommen bei ServiceCMS!/);
    assert.match(route, /event_type: 'registration_confirmation'/);
  });

  it('the super-admin config route round-trips the customization fields', async () => {
    const route = await read('api/routes/config.ts');
    assert.match(route, /confirmationSubject: body\.confirmationSubject === null/);
    assert.match(route, /confirmationMessageHtml: body\.confirmationMessageHtml === null/);

    const lib = await read('api/lib/systemConfig.ts');
    assert.match(lib, /'registration\.confirmation_subject'/);
    assert.match(lib, /'registration\.confirmation_message_html'/);
  });
});

describe('client IP resolution', () => {
  it('prefers CF-Connecting-IP', () => {
    assert.equal(
      getClientIp((name) => (name === 'cf-connecting-ip' ? '198.51.100.7' : undefined)),
      '198.51.100.7',
    );
  });

  it('falls back to the first x-forwarded-for entry', () => {
    assert.equal(
      getClientIp((name) => (name === 'x-forwarded-for' ? '203.0.113.1, 10.0.0.1' : undefined)),
      '203.0.113.1',
    );
  });

  it('uses a shared bucket when no IP headers exist', () => {
    assert.equal(getClientIp(() => undefined), 'unknown');
  });
});
