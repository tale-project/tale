import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ActionCtx } from '../../lib/ctx';
import { signValue } from '../sign_cookie_value';
import type { SsoProviderAdapter } from '../types';
import { ssoCallbackHandler } from './callback_handler';
import type { FinishLogin } from './finish_login';
import {
  flowCookieName,
  hashFlowNonce,
  newFlowNonce,
  SSO_FLOW_MISMATCH_KEY,
} from './flow_cookie';

/** An IdP that answers the token exchange and userinfo without a network —
 * the provisioning-refusal case needs the callback to get PAST the adapter. */
const { fakeAdapter } = vi.hoisted(() => ({
  fakeAdapter: {
    providerId: 'fake-idp',
    displayName: 'Fake IdP',
    capabilities: { supportsPkce: false },
    buildAuthorizeUrl: vi.fn(),
    exchangeCodeForTokens: vi.fn(),
    getUserInfo: vi.fn(),
    getAppRoles: vi.fn(),
    getGroups: vi.fn(),
    getAllGroupIds: vi.fn(),
    validateConfig: vi.fn(),
  },
}));

vi.mock('../registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../registry')>();
  return {
    ...actual,
    getAdapter: (providerId: string): SsoProviderAdapter | null =>
      providerId === 'fake-idp'
        ? // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the vi.fn() members satisfy the adapter contract at runtime
          (fakeAdapter as unknown as SsoProviderAdapter)
        : actual.getAdapter(providerId),
  };
});

/**
 * Regressions for A2.1 error handling:
 *
 * 1. Behind the reverse proxy the request origin is the INTERNAL Convex
 *    address (e.g. http://127.0.0.1:3211) — a browser cannot reach it. Error
 *    redirects must target the public SITE_URL (or, once the signed state is
 *    parsed, the state's own origin), never the request origin.
 * 2. Token-exchange failures throw with Microsoft's response body in the
 *    message; the AADSTS code inside it must map to the same readable
 *    login-page error the authorize-stage `?error=` path gets, not collapse
 *    into the generic `sso.errors.serverError`.
 */

const INTERNAL_ORIGIN = 'http://127.0.0.1:3211';
const PUBLIC_ORIGIN = 'https://app.example.com';
const SECRET = 'test-secret';

async function signedState(payload: Record<string, unknown>): Promise<string> {
  const base64 = btoa(JSON.stringify(payload))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return signValue(base64, SECRET);
}

function callbackRequest(
  params: Record<string, string>,
  cookie?: string,
): Request {
  const url = new URL(`${INTERNAL_ORIGIN}/api/sso/callback`);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  return new Request(url.toString(), {
    headers: cookie === undefined ? {} : { cookie },
  });
}

/** A browser that started a flow: the cookie it holds and the hash the
 * authorize door put in the state. The cookie is named for the browser's
 * origin (SITE_URL), as the authorize door names it. */
async function boundFlow(
  browserOrigin = PUBLIC_ORIGIN,
): Promise<{ hash: string; cookie: string }> {
  const nonce = newFlowNonce();
  return {
    hash: await hashFlowNonce(nonce),
    cookie: `${flowCookieName(browserOrigin)}=${nonce}`,
  };
}

/** These cases refuse BEFORE a session is minted; reaching the
 *  finish-login step would itself be the bug. */
const neverFinishes: FinishLogin = () => {
  throw new Error('finishLogin must not be reached on a refusal path');
};

describe('ssoCallbackHandler — error redirects land on the public origin', () => {
  beforeEach(() => {
    process.env.BETTER_AUTH_SECRET = SECRET;
    process.env.SITE_URL = PUBLIC_ORIGIN;
    delete process.env.BASE_PATH;
  });

  afterEach(() => {
    delete process.env.BETTER_AUTH_SECRET;
    delete process.env.SITE_URL;
    vi.clearAllMocks();
  });

  it('redirects a pre-state failure to SITE_URL, not the internal request origin', async () => {
    const ctx = {
      runQuery: vi.fn(),
      runAction: vi.fn(),
    } as unknown as ActionCtx;

    const res = await ssoCallbackHandler(ctx, callbackRequest({}), {
      finishLogin: neverFinishes,
    });

    expect(res.status).toBe(302);
    const target = new URL(res.headers.get('Location') as string);
    expect(target.origin).toBe(PUBLIC_ORIGIN);
    expect(target.pathname).toBe('/log-in');
  });

  it('maps an AADSTS code thrown from the token exchange to its readable error', async () => {
    const flow = await boundFlow();
    const state = await signedState({
      redirectUri: `${PUBLIC_ORIGIN}/http_api/api/sso/callback`,
      timestamp: Date.now(),
      organizationId: 'org1',
      flow: flow.hash,
    });
    // Reject the first ctx call inside the try with the shape the Entra
    // adapter throws for a bad client secret (entra_id/adapter.ts).
    const ctx = {
      runQuery: vi
        .fn()
        .mockRejectedValue(
          new Error(
            'Token exchange failed: {"error":"invalid_client","error_description":"AADSTS7000215: Invalid client secret provided."}',
          ),
        ),
      runAction: vi.fn(),
    } as unknown as ActionCtx;

    const res = await ssoCallbackHandler(
      ctx,
      callbackRequest({ code: 'code', state }, flow.cookie),
      { finishLogin: neverFinishes },
    );

    expect(res.status).toBe(302);
    const target = new URL(res.headers.get('Location') as string);
    expect(target.origin).toBe(PUBLIC_ORIGIN);
    expect(target.searchParams.get('error')).toBe(
      'sso.errors.invalidClientSecret',
    );
    expect(target.searchParams.get('error_code')).toBe('AADSTS7000215');
    expect(target.searchParams.get('recovery')).toBe(
      'sso.errors.recovery.contactAdmin',
    );
  });

  it('keeps the generic error for a throw without an AADSTS code', async () => {
    const flow = await boundFlow();
    const state = await signedState({
      redirectUri: `${PUBLIC_ORIGIN}/http_api/api/sso/callback`,
      timestamp: Date.now(),
      organizationId: 'org1',
      flow: flow.hash,
    });
    const ctx = {
      runQuery: vi.fn().mockRejectedValue(new Error('boom')),
      runAction: vi.fn(),
    } as unknown as ActionCtx;

    const res = await ssoCallbackHandler(
      ctx,
      callbackRequest({ code: 'code', state }, flow.cookie),
      { finishLogin: neverFinishes },
    );

    expect(res.status).toBe(302);
    const target = new URL(res.headers.get('Location') as string);
    expect(target.origin).toBe(PUBLIC_ORIGIN);
    expect(target.searchParams.get('error')).toBe('sso.errors.serverError');
  });

  it("adopts the state's own origin when it is the request's (dev, no SITE_URL match)", async () => {
    process.env.SITE_URL = 'https://other.example.com';
    const flow = await boundFlow('https://other.example.com');
    const state = await signedState({
      // The request arrives on 127.0.0.1; the login page spelled it localhost.
      redirectUri: 'http://localhost:3211/api/sso/callback',
      timestamp: Date.now(),
      organizationId: 'org1',
      flow: flow.hash,
    });
    // resolveSignInConfig returns null → "SSO configuration not found".
    const ctx = {
      runQuery: vi.fn().mockResolvedValue(null),
      runAction: vi.fn(),
    } as unknown as ActionCtx;

    const res = await ssoCallbackHandler(
      ctx,
      callbackRequest({ code: 'code', state }, flow.cookie),
      { finishLogin: neverFinishes },
    );

    expect(res.status).toBe(302);
    const target = new URL(res.headers.get('Location') as string);
    expect(target.origin).toBe('http://localhost:3211');
    expect(target.searchParams.get('error')).toBe(
      'SSO configuration not found',
    );
  });

  it('redirects a mapped IdP `?error=` callback to the public origin', async () => {
    const state = await signedState({
      redirectUri: `${PUBLIC_ORIGIN}/http_api/api/sso/callback`,
      timestamp: Date.now(),
      organizationId: 'org1',
    });
    const ctx = {
      runQuery: vi.fn(),
      runAction: vi.fn(),
    } as unknown as ActionCtx;

    const res = await ssoCallbackHandler(
      ctx,
      callbackRequest({
        error: 'access_denied',
        error_description:
          'AADSTS50105: Your administrator has configured the application to block users.',
        state,
      }),
      { finishLogin: neverFinishes },
    );

    expect(res.status).toBe(302);
    const target = new URL(res.headers.get('Location') as string);
    expect(target.origin).toBe(PUBLIC_ORIGIN);
    expect(target.searchParams.get('error')).toBe('sso.errors.userNotAssigned');
  });
});

describe('ssoCallbackHandler — a refused provisioning is audited', () => {
  beforeEach(() => {
    process.env.BETTER_AUTH_SECRET = SECRET;
    process.env.SITE_URL = PUBLIC_ORIGIN;
    delete process.env.BASE_PATH;
    fakeAdapter.exchangeCodeForTokens.mockResolvedValue({
      accessToken: 'access-token',
    });
    fakeAdapter.getUserInfo.mockResolvedValue({
      externalId: 'ext-outsider',
      email: 'outsider@example.test',
      name: 'Outsider',
    });
  });

  afterEach(() => {
    delete process.env.BETTER_AUTH_SECRET;
    delete process.env.SITE_URL;
    vi.clearAllMocks();
  });

  /** ctx whose config resolves to the fake IdP and whose `handleSsoLogin`
   * answers `outcome`; `runMutation` is the audit sink under test. */
  function refusingCtx(outcome: unknown): {
    ctx: ActionCtx;
    runMutation: ReturnType<typeof vi.fn>;
  } {
    const runMutation = vi.fn().mockResolvedValue(undefined);
    const ctx = {
      runQuery: vi.fn().mockResolvedValue({
        organizationId: 'org1',
        providerId: 'fake-idp',
        issuer: 'https://idp.example.test',
        scopes: ['openid'],
        autoProvisionRole: false,
        roleMappingRules: [],
      }),
      runAction: vi
        .fn()
        // getConnectionSecrets, then handleSsoLogin.
        .mockResolvedValueOnce({ clientId: 'client', clientSecret: 'secret' })
        .mockResolvedValueOnce(outcome),
      runMutation,
    } as unknown as ActionCtx;
    return { ctx, runMutation };
  }

  it('writes the audit row for a refused login and bounces with its key', async () => {
    const flow = await boundFlow();
    const state = await signedState({
      redirectUri: `${PUBLIC_ORIGIN}/http_api/api/sso/callback`,
      timestamp: Date.now(),
      organizationId: 'org1',
      flow: flow.hash,
    });
    const { ctx, runMutation } = refusingCtx({
      success: false,
      error: 'sso.errors.notOrgMember',
    });

    const res = await ssoCallbackHandler(
      ctx,
      callbackRequest({ code: 'code', state }, flow.cookie),
      { finishLogin: neverFinishes },
    );

    expect(res.status).toBe(302);
    const target = new URL(res.headers.get('Location') as string);
    expect(target.pathname).toBe('/log-in');
    expect(target.searchParams.get('error')).toBe('sso.errors.notOrgMember');
    // The refusal happened with org and email already resolved — exactly
    // the row an operator investigating a locked-out user needs.
    expect(runMutation).toHaveBeenCalledTimes(1);
    expect(runMutation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        organizationId: 'org1',
        action: 'sso_login_failed',
        category: 'auth',
        status: 'failure',
        actorEmail: 'outsider@example.test',
        errorMessage: 'sso.errors.notOrgMember',
        metadata: expect.objectContaining({
          stage: 'callback',
          errorKey: 'sso.errors.notOrgMember',
          providerId: 'fake-idp',
        }),
      }),
    );
  });

  it('audits a success without a session token the same way', async () => {
    const flow = await boundFlow();
    const state = await signedState({
      redirectUri: `${PUBLIC_ORIGIN}/http_api/api/sso/callback`,
      timestamp: Date.now(),
      organizationId: 'org1',
      flow: flow.hash,
    });
    const { ctx, runMutation } = refusingCtx({ success: true });

    const res = await ssoCallbackHandler(
      ctx,
      callbackRequest({ code: 'code', state }, flow.cookie),
      { finishLogin: neverFinishes },
    );

    expect(res.status).toBe(302);
    expect(runMutation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'sso_login_failed',
        errorMessage: 'Failed to create session',
        actorEmail: 'outsider@example.test',
      }),
    );
  });
});

/**
 * The state's redirectUri is caller-chosen at /authorize time; its signature
 * proves we minted it, not that it points at us. Both places the callback
 * adopted that origin — the IdP `?error=` bounce and the success path — now
 * accept only SITE_URL or the request's own origin (sso-2).
 */
describe('ssoCallbackHandler — a foreign redirect_uri in the state never becomes a redirect target', () => {
  beforeEach(() => {
    process.env.BETTER_AUTH_SECRET = SECRET;
    process.env.SITE_URL = PUBLIC_ORIGIN;
    delete process.env.BASE_PATH;
  });

  afterEach(() => {
    delete process.env.BETTER_AUTH_SECRET;
    delete process.env.SITE_URL;
    vi.clearAllMocks();
  });

  it('bounces an IdP error to SITE_URL, not to the origin in the state', async () => {
    // Reachable with no IdP and no code: mint a state through /authorize
    // with redirect_uri=https://evil.example/x, then send the victim here.
    const state = await signedState({
      redirectUri: 'https://evil.example/x',
      timestamp: Date.now(),
      organizationId: 'org1',
    });
    const ctx = {
      runQuery: vi.fn(),
      runAction: vi.fn(),
    } as unknown as ActionCtx;

    const res = await ssoCallbackHandler(
      ctx,
      callbackRequest({ error: 'access_denied', state }),
      { finishLogin: neverFinishes },
    );

    expect(res.status).toBe(302);
    const target = new URL(res.headers.get('Location') as string);
    expect(target.origin).toBe(PUBLIC_ORIGIN);
    expect(target.pathname).toBe('/log-in');
    expect(target.searchParams.get('error')).toBe(
      'SSO login failed: access_denied',
    );
  });

  it('refuses a code exchange under a foreign redirect_uri before any lookup', async () => {
    const flow = await boundFlow();
    const state = await signedState({
      redirectUri: 'https://evil.example/x',
      timestamp: Date.now(),
      organizationId: 'org1',
      flow: flow.hash,
    });
    const runQuery = vi.fn();
    const ctx = { runQuery, runAction: vi.fn() } as unknown as ActionCtx;

    const res = await ssoCallbackHandler(
      ctx,
      callbackRequest({ code: 'code', state }, flow.cookie),
      { finishLogin: neverFinishes },
    );

    expect(res.status).toBe(302);
    const target = new URL(res.headers.get('Location') as string);
    expect(target.origin).toBe(PUBLIC_ORIGIN);
    expect(target.searchParams.get('error')).toBe('Invalid state parameter');
    expect(runQuery).not.toHaveBeenCalled();
  });
});

/**
 * A valid, unexpired state is exactly what a login-CSRF attacker holds for
 * their OWN flow; the completion must also arrive in the browser that
 * started it — the one holding the nonce the state's hash was minted from
 * (sso-3).
 */
describe('ssoCallbackHandler — the completion must come from the browser that started the flow', () => {
  beforeEach(() => {
    process.env.BETTER_AUTH_SECRET = SECRET;
    process.env.SITE_URL = PUBLIC_ORIGIN;
    delete process.env.BASE_PATH;
  });

  afterEach(() => {
    delete process.env.BETTER_AUTH_SECRET;
    delete process.env.SITE_URL;
    vi.clearAllMocks();
  });

  function auditingCtx(): {
    ctx: ActionCtx;
    runQuery: ReturnType<typeof vi.fn>;
    runMutation: ReturnType<typeof vi.fn>;
  } {
    const runQuery = vi.fn();
    const runMutation = vi.fn().mockResolvedValue(undefined);
    const ctx = {
      runQuery,
      runAction: vi.fn(),
      runMutation,
    } as unknown as ActionCtx;
    return { ctx, runQuery, runMutation };
  }

  it('refuses and audits a completion without the flow cookie', async () => {
    const flow = await boundFlow();
    const state = await signedState({
      redirectUri: `${PUBLIC_ORIGIN}/http_api/api/sso/callback`,
      timestamp: Date.now(),
      organizationId: 'org1',
      flow: flow.hash,
    });
    const { ctx, runQuery, runMutation } = auditingCtx();

    const res = await ssoCallbackHandler(
      ctx,
      callbackRequest({ code: 'code', state }),
      { finishLogin: neverFinishes },
    );

    expect(res.status).toBe(302);
    const target = new URL(res.headers.get('Location') as string);
    expect(target.pathname).toBe('/log-in');
    expect(target.searchParams.get('error')).toBe(SSO_FLOW_MISMATCH_KEY);
    // Refused before the connection was even resolved — no code exchange.
    expect(runQuery).not.toHaveBeenCalled();
    expect(runMutation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        organizationId: 'org1',
        action: 'sso_login_failed',
        metadata: expect.objectContaining({ errorKey: SSO_FLOW_MISMATCH_KEY }),
      }),
    );
    // Nothing to clear — the browser held no cookie.
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it("refuses a completion whose cookie is another browser's flow", async () => {
    const attacker = await boundFlow();
    const victim = await boundFlow();
    const state = await signedState({
      redirectUri: `${PUBLIC_ORIGIN}/http_api/api/sso/callback`,
      timestamp: Date.now(),
      organizationId: 'org1',
      flow: attacker.hash,
    });
    const { ctx, runQuery } = auditingCtx();

    const res = await ssoCallbackHandler(
      ctx,
      callbackRequest({ code: 'code', state }, victim.cookie),
      { finishLogin: neverFinishes },
    );

    const target = new URL(res.headers.get('Location') as string);
    expect(target.searchParams.get('error')).toBe(SSO_FLOW_MISMATCH_KEY);
    expect(runQuery).not.toHaveBeenCalled();
    // The victim's own cookie is spent either way.
    expect(res.headers.get('set-cookie')).toMatch(
      /^__Host-sso_flow=; Max-Age=0; Path=\/; HttpOnly; SameSite=None; Secure$/,
    );
  });

  it('refuses a state minted without a binding at all', async () => {
    const flow = await boundFlow();
    const state = await signedState({
      redirectUri: `${PUBLIC_ORIGIN}/http_api/api/sso/callback`,
      timestamp: Date.now(),
      organizationId: 'org1',
    });
    const { ctx, runQuery } = auditingCtx();

    const res = await ssoCallbackHandler(
      ctx,
      callbackRequest({ code: 'code', state }, flow.cookie),
      { finishLogin: neverFinishes },
    );

    const target = new URL(res.headers.get('Location') as string);
    expect(target.searchParams.get('error')).toBe(SSO_FLOW_MISMATCH_KEY);
    expect(runQuery).not.toHaveBeenCalled();
  });

  it('proceeds to the code exchange when the cookie hashes to the state, then spends the cookie', async () => {
    const flow = await boundFlow();
    const state = await signedState({
      redirectUri: `${PUBLIC_ORIGIN}/http_api/api/sso/callback`,
      timestamp: Date.now(),
      organizationId: 'org1',
      flow: flow.hash,
    });
    const { ctx, runQuery } = auditingCtx();
    runQuery.mockResolvedValue(null); // → "SSO configuration not found"

    const res = await ssoCallbackHandler(
      ctx,
      callbackRequest({ code: 'code', state }, flow.cookie),
      { finishLogin: neverFinishes },
    );

    expect(runQuery).toHaveBeenCalledWith(expect.anything(), {
      organizationId: 'org1',
    });
    const target = new URL(res.headers.get('Location') as string);
    expect(target.searchParams.get('error')).toBe(
      'SSO configuration not found',
    );
    expect(res.headers.get('set-cookie')).toContain(
      '__Host-sso_flow=; Max-Age=0',
    );
  });
});

/**
 * "App role" rules match the app role Value Entra puts in the ID token's
 * `roles` claim: the token set reaches the adapter's `getAppRoles`, its
 * answer reaches provisioning as `appRoles`, and for an adapter that carries
 * no userinfo payload the ID token's claims stand in as `rawClaims` for
 * "Claim" rules.
 */
describe('ssoCallbackHandler — app roles and claims come from the ID token', () => {
  const ID_TOKEN_CLAIMS = {
    sub: 'ext-1',
    name: 'Admin One',
    roles: ['Administrator'],
  };
  const GROUP_RULE = [
    { source: 'group', matchBy: 'id', pattern: 'id-ops', targetRole: 'admin' },
  ];
  const segment = (value: unknown): string =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  const ID_TOKEN = `${segment({ alg: 'RS256' })}.${segment(ID_TOKEN_CLAIMS)}.sig`;

  beforeEach(() => {
    process.env.BETTER_AUTH_SECRET = SECRET;
    process.env.SITE_URL = PUBLIC_ORIGIN;
    delete process.env.BASE_PATH;
    fakeAdapter.exchangeCodeForTokens.mockResolvedValue({
      accessToken: 'access-token',
      idToken: ID_TOKEN,
    });
    fakeAdapter.getUserInfo.mockResolvedValue({
      externalId: 'ext-1',
      email: 'admin@example.test',
      name: 'Admin One',
    });
    fakeAdapter.getAppRoles.mockResolvedValue(['Administrator']);
  });

  afterEach(() => {
    delete process.env.BETTER_AUTH_SECRET;
    delete process.env.SITE_URL;
    vi.clearAllMocks();
  });

  /** A connection whose role rules need app roles; `handleSsoLogin` refuses
   * so the test stays off the session mint — the arguments under test were
   * handed over before the refusal. */
  function provisioningCtx(extra: Record<string, unknown> = {}): {
    ctx: ActionCtx;
    runAction: ReturnType<typeof vi.fn>;
  } {
    const runAction = vi
      .fn()
      .mockResolvedValueOnce({ clientId: 'client', clientSecret: 'secret' })
      .mockResolvedValueOnce({ success: false, error: 'refused' });
    const ctx = {
      runQuery: vi.fn().mockResolvedValue({
        organizationId: 'org1',
        providerId: 'fake-idp',
        issuer: 'https://idp.example.test',
        scopes: ['openid'],
        autoProvisionRole: true,
        roleMappingRules: [
          { source: 'appRole', pattern: 'Administrator', targetRole: 'admin' },
        ],
        ...extra,
      }),
      runAction,
      runMutation: vi.fn().mockResolvedValue(undefined),
    } as unknown as ActionCtx;
    return { ctx, runAction };
  }

  async function completeLogin(ctx: ActionCtx): Promise<void> {
    const flow = await boundFlow();
    const state = await signedState({
      redirectUri: `${PUBLIC_ORIGIN}/http_api/api/sso/callback`,
      timestamp: Date.now(),
      organizationId: 'org1',
      flow: flow.hash,
    });
    await ssoCallbackHandler(
      ctx,
      callbackRequest({ code: 'code', state }, flow.cookie),
      { finishLogin: neverFinishes },
    );
  }

  it('hands the token set to getAppRoles, and its roles plus the token claims to provisioning', async () => {
    const { ctx, runAction } = provisioningCtx();

    await completeLogin(ctx);

    expect(fakeAdapter.getAppRoles).toHaveBeenCalledWith(
      expect.objectContaining({ clientId: 'client' }),
      expect.objectContaining({
        accessToken: 'access-token',
        idToken: ID_TOKEN,
      }),
    );
    expect(runAction).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      expect.objectContaining({
        email: 'admin@example.test',
        appRoles: ['Administrator'],
        rawClaims: ID_TOKEN_CLAIMS,
      }),
    );
  });

  it('keeps the rawClaims an adapter resolved itself over the token claims', async () => {
    fakeAdapter.getUserInfo.mockResolvedValue({
      externalId: 'ext-1',
      email: 'admin@example.test',
      name: 'Admin One',
      rawClaims: { realm_access: { roles: ['platform-admin'] } },
    });
    const { ctx, runAction } = provisioningCtx();

    await completeLogin(ctx);

    expect(runAction).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      expect.objectContaining({
        rawClaims: { realm_access: { roles: ['platform-admin'] } },
      }),
    );
  });

  it("hands the connection's trustEmail to the adapter and the verified address to provisioning", async () => {
    fakeAdapter.getUserInfo.mockResolvedValue({
      externalId: 'ext-1',
      email: 'admin@example.test',
      emailVerified: true,
      name: 'Admin One',
    });
    const { ctx, runAction } = provisioningCtx({
      claimMappings: { email: 'upn' },
      trustEmail: true,
    });

    await completeLogin(ctx);

    expect(fakeAdapter.getUserInfo).toHaveBeenCalledWith(
      expect.objectContaining({
        claimMappings: { email: 'upn' },
        trustEmail: true,
      }),
      'access-token',
    );
    expect(runAction).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      expect.objectContaining({ emailVerified: true }),
    );
  });

  it('hands provisioning the ID of every fetched group beside its name [SSO-R24]', async () => {
    fakeAdapter.getGroups.mockResolvedValue([
      { id: 'id-ops', name: 'Ops' },
      { id: 'id-unnamed' },
    ]);
    const { ctx, runAction } = provisioningCtx({
      roleMappingRules: [
        {
          source: 'group',
          matchBy: 'id',
          pattern: 'id-ops',
          targetRole: 'admin',
        },
      ],
    });

    await completeLogin(ctx);

    expect(runAction).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      expect.objectContaining({
        groups: ['Ops'],
        groupIds: ['id-ops', 'id-unnamed'],
      }),
    );
  });

  it('takes the groups claim value as the group ID [SSO-R24]', async () => {
    fakeAdapter.getUserInfo.mockResolvedValue({
      externalId: 'ext-1',
      email: 'admin@example.test',
      name: 'Admin One',
      groups: ['/ops'],
    });
    const { ctx, runAction } = provisioningCtx();

    await completeLogin(ctx);

    expect(fakeAdapter.getGroups).not.toHaveBeenCalled();
    expect(runAction).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      expect.objectContaining({ groups: ['/ops'], groupIds: ['/ops'] }),
    );
  });

  it('hands over no group IDs when the group fetch fails', async () => {
    fakeAdapter.getGroups.mockRejectedValue(new Error('Graph API error: 403'));
    const { ctx, runAction } = provisioningCtx({
      roleMappingRules: GROUP_RULE,
    });

    await completeLogin(ctx);

    expect(runAction.mock.calls[1]?.[1]).toMatchObject({
      groups: undefined,
      groupIds: undefined,
    });
  });

  it('gives team sync the nested groups and role rules the direct ones [SSO-R6]', async () => {
    fakeAdapter.getGroups.mockResolvedValue([{ id: 'id-ops', name: 'Ops' }]);
    fakeAdapter.getAllGroupIds.mockResolvedValue(['id-ops', 'id-parent']);
    const { ctx, runAction } = provisioningCtx({
      hasGroupLinks: true,
      roleMappingRules: GROUP_RULE,
    });

    await completeLogin(ctx);

    expect(runAction.mock.calls[1]?.[1]).toMatchObject({
      groupIds: ['id-ops'],
      teamGroupIds: ['id-ops', 'id-parent'],
    });
  });

  it('asks for no groups when no link and no group rule needs them', async () => {
    const { ctx, runAction } = provisioningCtx({ hasGroupLinks: false });

    await completeLogin(ctx);

    expect(fakeAdapter.getGroups).not.toHaveBeenCalled();
    expect(fakeAdapter.getAllGroupIds).not.toHaveBeenCalled();
    expect(runAction.mock.calls[1]?.[1]).toMatchObject({
      teamGroupIds: undefined,
    });
  });

  it('leaves the groups of team sync unknown when their lookup fails [SSO-R8]', async () => {
    fakeAdapter.getAllGroupIds.mockRejectedValue(new Error('Graph 403'));
    const { ctx, runAction } = provisioningCtx({ hasGroupLinks: true });

    await completeLogin(ctx);

    expect(runAction).toHaveBeenCalledTimes(2);
    expect(runAction.mock.calls[1]?.[1]).toMatchObject({
      teamGroupIds: undefined,
    });
  });

  it.each([
    ['no groups claim value', {}, []],
    [
      'a list the provider left out as too long',
      { _claim_names: { groups: 'src1' } },
      undefined,
    ],
  ])('tells none from unknown: %s [SSO-R8]', async (_, rawClaims, ids) => {
    fakeAdapter.getUserInfo.mockResolvedValue({
      externalId: 'ext-1',
      email: 'admin@example.test',
      name: 'Admin One',
      groups: [],
      rawClaims,
    });
    const { ctx, runAction } = provisioningCtx({ hasGroupLinks: true });

    await completeLogin(ctx);

    expect(runAction.mock.calls[1]?.[1]).toMatchObject({ teamGroupIds: ids });
  });

  it('sees in the ID token that the list was left out [SSO-R8]', async () => {
    fakeAdapter.exchangeCodeForTokens.mockResolvedValue({
      accessToken: 'access-token',
      idToken: `${segment({ alg: 'RS256' })}.${segment({ sub: 'ext-1', hasgroups: true })}.sig`,
    });
    fakeAdapter.getUserInfo.mockResolvedValue({
      externalId: 'ext-1',
      email: 'admin@example.test',
      name: 'Admin One',
      groups: [],
      rawClaims: { sub: 'ext-1' },
    });
    const { ctx, runAction } = provisioningCtx({ hasGroupLinks: true });

    await completeLogin(ctx);

    expect(runAction.mock.calls[1]?.[1]).toMatchObject({
      teamGroupIds: undefined,
    });
  });
});
