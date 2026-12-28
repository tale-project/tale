import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Auth } from '../../auth/auth.ts';
import type { SessionBundle } from '../../auth/session.ts';

const { completeOauth2, connectorWriteAccess, startOauth2 } = vi.hoisted(
  () => ({
    completeOauth2: vi.fn(),
    connectorWriteAccess: vi.fn(),
    startOauth2: vi.fn(),
  }),
);
vi.mock('./oauth.ts', () => ({
  completeOauth2,
  connectorWriteAccess,
  startOauth2,
}));

import { renderConnectorErrorPage } from '../../core/http_connectors/error_page.ts';
import { createConnectorOauthRoutes } from './oauth-routes.ts';

function app(
  session: SessionBundle | null,
  pending: 'admin_set' | 'rotation' | null = null,
) {
  return createConnectorOauthRoutes({
    sql: {} as never,
    auth: {
      api: { getSession: async () => session },
      resolveSessionAuthority: async () => session,
      pendingPasswordChange: async () => pending,
    } as unknown as Auth,
  });
}

const SIGNED_IN: SessionBundle = {
  user: { id: 'u1', email: 'u@example.test', name: 'User' },
  session: { id: 's1', activeOrganizationId: 'org-1' },
};

describe('OAuth error recovery', () => {
  beforeEach(() => {
    vi.stubEnv('SITE_URL', 'https://tale.example');
    vi.stubEnv('ADDITIONAL_SITE_URLS', 'https://other.example');
    vi.stubEnv('BASE_PATH', '/tale');
    completeOauth2.mockResolvedValue({ kind: 'error', error: 'invalid_state' });
  });
  afterEach(() => vi.unstubAllEnvs());

  it('offers a fixed dashboard link without reflecting untrusted callback values', async () => {
    const response = await app(null).request(
      '/callback?state=unknown&error=%3Cscript%3E&organizationId=attacker',
    );
    const html = await response.text();
    expect(response.status).toBe(400);
    expect(html).toContain('href="/tale/dashboard"');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('attacker');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('content-security-policy')).toContain(
      "default-src 'none'",
    );
  });

  it('uses the signed-in session organization and a configured origin for expired state', async () => {
    const response = await app(SIGNED_IN).request(
      'https://other.example/callback?state=expired&organizationId=attacker',
      {
        headers: { host: 'other.example', 'x-forwarded-proto': 'https' },
      },
    );
    expect(await response.text()).toContain(
      'href="https://other.example/tale/dashboard/org-1/settings/connectors"',
    );
  });
});

describe('a person who must change their password first', () => {
  it('is refused at the callback before the state is consumed', async () => {
    completeOauth2.mockClear();
    const response = await app(SIGNED_IN, 'rotation').request(
      '/callback?state=s&code=c',
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      code: 'PASSWORD_CHANGE_REQUIRED',
      data: { reason: 'rotation' },
    });
    expect(completeOauth2).not.toHaveBeenCalled();
  });
});

describe('the consent intent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('SITE_URL', 'https://tale.example');
    vi.stubEnv('BASE_PATH', '');
    connectorWriteAccess.mockResolvedValue('allowed');
    startOauth2.mockResolvedValue({
      kind: 'redirect',
      url: 'https://vendor.example/authorize?state=s',
    });
  });
  afterEach(() => vi.unstubAllEnvs());

  it('refuses a foreign realm before its existing connector/member lookup', async () => {
    const response = await app({
      ...SIGNED_IN,
      session: { ...SIGNED_IN.session, trustedOrganizationId: 'org-other' },
    }).request('/start?connector=gmail&organizationId=org-1');
    expect(response.status).toBe(403);
    expect(connectorWriteAccess).not.toHaveBeenCalled();
    expect(startOauth2).not.toHaveBeenCalled();
  });

  it('starts an Add when no credential is named', async () => {
    const response = await app(SIGNED_IN).request(
      '/start?connector=gmail&organizationId=org-1',
    );
    expect(response.status).toBe(302);
    expect(startOauth2).toHaveBeenCalledWith(expect.anything(), {
      connectorSlug: 'gmail',
      organizationId: 'org-1',
      userId: 'u1',
      publicOrigin: expect.anything(),
    });
  });

  it('starts a Reconnect of exactly the credential the link names', async () => {
    await app(SIGNED_IN).request(
      '/start?connector=gmail&organizationId=org-1&credentialId=cred-sales',
    );
    expect(startOauth2).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ reconnectCredentialId: 'cred-sales' }),
    );
  });

  it.each([
    ['an empty credential id', ''],
    ['an absurdly long credential id', 'x'.repeat(129)],
  ])(
    'refuses %s instead of reading it as an Add',
    async (_what, credentialId) => {
      const response = await app(SIGNED_IN).request(
        `/start?connector=gmail&organizationId=org-1&credentialId=${credentialId}`,
      );
      expect(response.status).toBe(404);
      expect(await response.text()).toContain(
        'This credential cannot be reconnected',
      );
      expect(startOauth2).not.toHaveBeenCalled();
    },
  );

  it('starts an Add with the settings its link carries [CCRED-R12]', async () => {
    const config = encodeURIComponent(
      JSON.stringify({ mailbox: 'promotion@example.com' }),
    );
    const response = await app(SIGNED_IN).request(
      `/start?connector=outlook&organizationId=org-1&config=${config}`,
    );
    expect(response.status).toBe(302);
    expect(startOauth2).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        connectorSlug: 'outlook',
        config: { mailbox: 'promotion@example.com' },
      }),
    );
  });

  it.each([
    ['not JSON', 'mailbox=promotion@example.com'],
    ['not an object', JSON.stringify(['promotion@example.com'])],
    ['a nested value', JSON.stringify({ mailbox: { address: 'x' } })],
  ])(
    'refuses an Add whose settings are %s instead of starting it without them',
    async (_what, raw) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const response = await app(SIGNED_IN).request(
        `/start?connector=outlook&organizationId=org-1&config=${encodeURIComponent(raw)}`,
        { headers: { 'accept-language': 'de' } },
      );
      expect(response.status).toBe(400);
      expect(await response.text()).toContain(
        'Diese Einstellungen passen nicht zu dieser Verbindung',
      );
      expect(startOauth2).not.toHaveBeenCalled();
      warn.mockRestore();
    },
  );

  describe('a start opened from another site [CONN-R32]', () => {
    const config = encodeURIComponent(
      JSON.stringify({ mailbox: 'hr@example.com' }),
    );

    it('is refused with the fixed page, and nothing is minted', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const response = await app(SIGNED_IN).request(
        `/start?connector=outlook&organizationId=org-1&config=${config}`,
        {
          headers: {
            'sec-fetch-site': 'cross-site',
            'accept-language': 'de',
          },
        },
      );
      expect(response.status).toBe(403);
      expect(response.headers.get('location')).toBeNull();
      const html = await response.text();
      expect(html).toContain('<h1>Starte diese Verbindung in Tale</h1>');
      expect(html).toContain(
        'href="https://tale.example/dashboard/org-1/settings/connectors"',
      );
      // The pending authorization is minted by startOauth2 alone.
      expect(startOauth2).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('opened from another site'),
      );
      warn.mockRestore();
    });

    it('refuses a Reconnect link from another site too', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const response = await app(SIGNED_IN).request(
        '/start?connector=gmail&organizationId=org-1&credentialId=cred-sales',
        { headers: { 'sec-fetch-site': 'cross-site' } },
      );
      expect(response.status).toBe(403);
      expect(startOauth2).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it.each([
      ['a navigation from Tale itself', 'same-origin'],
      ['a navigation from a sibling domain', 'same-site'],
      ['a typed or bookmarked address', 'none'],
      ['a browser that sends no fetch metadata', undefined],
    ])('still starts %s', async (_what, site) => {
      const response = await app(SIGNED_IN).request(
        `/start?connector=outlook&organizationId=org-1&config=${config}`,
        site === undefined ? {} : { headers: { 'sec-fetch-site': site } },
      );
      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe(
        'https://vendor.example/authorize?state=s',
      );
      expect(startOauth2).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ config: { mailbox: 'hr@example.com' } }),
      );
    });

    it('never guards the callback, which the vendor sends the browser back to', async () => {
      completeOauth2.mockResolvedValue({
        kind: 'connected',
        settingsUrl: 'https://tale.example/dashboard/org-1/settings/connectors',
        connectorSlug: 'outlook',
      });
      const response = await app(SIGNED_IN).request(
        '/callback?state=s&code=c',
        { headers: { 'sec-fetch-site': 'cross-site' } },
      );
      expect(response.status).toBe(302);
      expect(completeOauth2).toHaveBeenCalled();
    });
  });

  it('answers a Reconnect the service refused with the fixed page, before the vendor', async () => {
    startOauth2.mockResolvedValue({
      kind: 'error',
      error: 'credential_missing',
    });
    const response = await app(SIGNED_IN).request(
      '/start?connector=gmail&organizationId=org-1&credentialId=cred-foreign',
    );
    expect(response.status).toBe(404);
    expect(response.headers.get('location')).toBeNull();
    expect(await response.text()).toContain(
      'href="https://tale.example/dashboard/org-1/settings/connectors"',
    );
  });

  it('keeps the membership and role gate in front of the intent [CONN-R9]', async () => {
    connectorWriteAccess.mockResolvedValue('role_forbidden');
    const denied = await app(SIGNED_IN).request(
      '/start?connector=gmail&organizationId=org-1&credentialId=cred-sales',
    );
    connectorWriteAccess.mockResolvedValue('not_member');
    const foreign = await app(SIGNED_IN).request(
      '/start?connector=gmail&organizationId=org-2&credentialId=cred-sales',
    );
    expect([denied.status, foreign.status]).toEqual([403, 403]);
    expect(await foreign.text()).toBe(
      'You do not have access to this organization.',
    );
    expect(startOauth2).not.toHaveBeenCalled();
  });

  it('never lets the callback request name the credential it writes [CONN-R9]', async () => {
    completeOauth2.mockResolvedValue({
      kind: 'connected',
      settingsUrl: 'https://tale.example/dashboard/org-1/settings/connectors',
      connectorSlug: 'gmail',
    });
    const response = await app(SIGNED_IN).request(
      '/callback?state=s&code=c&credentialId=cred-other&organizationId=org-2',
    );
    expect(response.status).toBe(302);
    expect(completeOauth2).toHaveBeenCalledWith(expect.anything(), {
      state: 's',
      code: 'c',
      requesterOrganizationId: null,
      vendorError: null,
      requesterUserId: 'u1',
    });
  });

  it.each([
    ['credential_missing', 404, 'This credential cannot be reconnected'],
    ['account_mismatch', 409, 'That is a different workspace'],
    ['forbidden', 403, 'You can no longer connect connectors here'],
  ] as const)(
    'renders the %s refusal as a fixed page',
    async (error, status, title) => {
      completeOauth2.mockResolvedValue({ kind: 'error', error });
      const response = await app(SIGNED_IN).request('/callback?state=s&code=c');
      expect(response.status).toBe(status);
      const html = await response.text();
      expect(html).toContain(`<h1>${title}</h1>`);
      expect(html).toContain('nothing was saved');
    },
  );
});

describe('localized consent intent errors', () => {
  afterEach(() => vi.unstubAllEnvs());
  it.each([
    ['credential_missing', 'en', 'This credential cannot be reconnected', 404],
    [
      'credential_missing',
      'de',
      'Diese Zugangsdaten können nicht neu verbunden werden',
      404,
    ],
    [
      'credential_missing',
      'fr',
      'Ces identifiants ne peuvent pas être reconnectés',
      404,
    ],
    ['account_mismatch', 'en', 'That is a different workspace', 409],
    ['account_mismatch', 'de', 'Das ist ein anderer Workspace', 409],
    ['account_mismatch', 'fr', 'Il s’agit d’un autre espace de travail', 409],
    ['forbidden', 'en', 'You can no longer connect connectors here', 403],
    ['forbidden', 'de', 'Du kannst hier keine Connectors mehr verbinden', 403],
    ['forbidden', 'fr', 'Tu ne peux plus connecter de connecteurs ici', 403],
    ['cross_site_start', 'en', 'Start this connection in Tale', 403],
    ['cross_site_start', 'de', 'Starte diese Verbindung in Tale', 403],
    ['cross_site_start', 'fr', 'Lance cette connexion depuis Tale', 403],
  ] as const)('renders %s in %s', async (kind, locale, title, status) => {
    const response = renderConnectorErrorPage(
      kind,
      '/dashboard/org-1/settings/connectors',
      locale,
    );
    const html = await response.text();
    expect(response.status).toBe(status);
    expect(html).toContain(`<html lang="${locale}">`);
    expect(html).toContain(`<h1>${title}</h1>`);
    expect(html).toContain(
      {
        en: 'Back to connector settings',
        de: 'Zurück zu den Connector-Einstellungen',
        fr: 'Retour aux paramètres des connecteurs',
      }[locale],
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('content-security-policy')).toContain(
      "default-src 'none'",
    );
  });
  it.each([
    ['de-CH,de;q=0.9,en;q=0.8', 'de'],
    ['fr;q=0.2,de;q=0.8', 'de'],
    ['ja-JP,de-DE;q=0.8,en;q=0.7', 'de'],
    ['FR-fr,en;q=0.5', 'fr'],
    ['ja-JP,es;q=0.5', 'en'],
    ['', 'en'],
  ])('resolves header %s to %s', async (header, locale) => {
    const response = renderConnectorErrorPage('forbidden', null, header);
    expect(await response.text()).toContain(`<html lang="${locale}">`);
  });
  it('escapes the back link and does not reflect a language header', async () => {
    const response = renderConnectorErrorPage(
      'account_mismatch',
      '/settings?x="<script>&',
      'de,<script>alert(1)</script>',
    );
    const html = await response.text();
    expect(html).toContain('<html lang="de">');
    expect(html).toContain('href="/settings?x=&quot;&lt;script&gt;&amp;"');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('alert(1)');
  });
  it('keeps existing errors on their existing English path', async () => {
    const html = await renderConnectorErrorPage(
      'invalid_state',
      '/settings',
      'de',
    ).text();
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('This connection link has expired');
    expect(html).toContain('Back to connector settings');
  });
  it('passes the request language through start and callback refusals', async () => {
    vi.stubEnv('SITE_URL', 'https://tale.example');
    connectorWriteAccess.mockResolvedValue('allowed');
    completeOauth2.mockResolvedValue({ kind: 'error', error: 'forbidden' });
    const start = await app(SIGNED_IN).request(
      '/start?connector=gmail&organizationId=org-1&credentialId=',
      { headers: { 'accept-language': 'fr-FR' } },
    );
    const callback = await app(SIGNED_IN).request('/callback?state=s&code=c', {
      headers: { 'accept-language': 'de-CH' },
    });
    expect(await start.text()).toContain('<html lang="fr">');
    expect(await callback.text()).toContain('<html lang="de">');
  });
});
