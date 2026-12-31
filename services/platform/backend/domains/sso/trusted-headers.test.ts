// @vitest-environment node

import type { Sql } from 'postgres';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildSessionCookie } from '../../core/enterprise_sso/login/finish_login.ts';
import { signCookieValue } from '../../core/enterprise_sso/sign_cookie_value.ts';
import { parseTeamsHeader } from '../../core/trusted_headers_auth/authenticate_handler.ts';
import { readGovernancePolicyForOrg } from '../../lib/org-config.ts';
import { checkIpRateLimit } from '../../lib/rate-limit.ts';
import { resolveTrustedHeaderKey } from '../trusted_headers/service.ts';
import { anchorTwoFactorGraceOnSignIn } from '../two_factor/service.ts';
import { syncTeamsFromGroupLinks } from './team-sync.ts';
import {
  createTrustedHeadersRoutes,
  framingHeaders,
  presentedTrustedHeaderKey,
  trustedHeadersAuthenticate,
  TrustedHeadersRefusedError,
} from './trusted-headers.ts';

/**
 * The organization-mode door: the presented key decides the organization
 * (and whether anything happens at all), the identity headers decide the
 * person, the ceiling decides the role, and the org-binding contract
 * decides who may be signed in — an existing member yes, a user new to the
 * deployment yes (created inside this organization), a stranger never.
 */

vi.mock('../trusted_headers/service.ts', () => ({
  resolveTrustedHeaderKey: vi.fn(),
  touchTrustedHeaderKeyLastUsed: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../lib/rate-limit.ts', () => {
  class RateLimitExceededError extends Error {
    readonly retryAfter: number;

    constructor(message: string, retryAfter: number) {
      super(message);
      this.name = 'RateLimitExceededError';
      this.retryAfter = retryAfter;
    }
  }
  return {
    checkIpRateLimit: vi.fn().mockResolvedValue(undefined),
    RateLimitExceededError,
  };
});

vi.mock('../two_factor/service.ts', () => ({
  anchorTwoFactorGraceOnSignIn: vi
    .fn()
    .mockResolvedValue({ decision: 'allowed' }),
}));

vi.mock('../../lib/org-config.ts', () => ({
  readGovernancePolicyForOrg: vi.fn().mockResolvedValue(null),
}));

vi.mock('./team-sync.ts', () => ({
  syncTeamsFromGroupLinks: vi.fn().mockResolvedValue({ errors: [] }),
}));

interface Captured {
  text: string;
  values: unknown[];
}

/** What `createAuditLog` needs back from an empty chain — the door audits
 * every sign-in and every JIT join. */
function auditChainAnswers(text: string): object[] | undefined {
  if (text.startsWith('SELECT last_hash AS "lastHash"')) {
    return [{ lastHash: '', lastTs: 0 }];
  }
  if (text.startsWith('INSERT INTO app.audit_logs')) return [{ id: 'audit-1' }];
  return undefined;
}

/** Tagged-template Sql double: answers by SQL-text pattern, records calls. */
function fakeSql(script: { match: RegExp; rows: object[] }[]): {
  sql: Sql;
  queries: Captured[];
} {
  const queries: Captured[] = [];
  const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('$?').replace(/\s+/g, ' ').trim();
    queries.push({ text, values });
    const chain = auditChainAnswers(text);
    if (chain !== undefined) return Promise.resolve(chain);
    const hit = script.find((entry) => entry.match.test(text));
    return Promise.resolve(hit?.rows ?? []);
  };
  const begin = async (cb: (tx: unknown) => Promise<unknown>) => cb(tag);
  return {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
    sql: Object.assign(tag, {
      begin,
      json: (value: unknown) => value,
    }) as unknown as Sql,
    queries,
  };
}

const writes = (queries: Captured[]): Captured[] =>
  queries.filter(
    (q) =>
      (q.text.startsWith('INSERT') ||
        q.text.startsWith('UPDATE') ||
        q.text.startsWith('DELETE')) &&
      !q.text.startsWith('INSERT INTO app.audit_logs'),
  );

/** Existing member of org-1, no reusable session. */
function memberScript(): { match: RegExp; rows: object[] }[] {
  return [
    {
      match: /SELECT "id", "name" FROM "user"/,
      rows: [{ id: 'user-1', name: 'Proxy User' }],
    },
    {
      match: /SELECT "role" FROM "member"/,
      rows: [{ role: 'member' }],
    },
    { match: /SELECT .* FROM "session"/, rows: [] },
    { match: /INSERT INTO "session"/, rows: [] },
  ];
}

/** A user the deployment has never seen. */
function newUserScript(): { match: RegExp; rows: object[] }[] {
  return [
    { match: /SELECT "id", "name" FROM "user"/, rows: [] },
    { match: /INSERT INTO "user"/, rows: [{ id: 'user-new' }] },
    { match: /INSERT INTO "member"/, rows: [] },
    { match: /INSERT INTO "session"/, rows: [] },
  ];
}

/** An existing user with NO membership in org-1. */
function strangerScript(): { match: RegExp; rows: object[] }[] {
  return [
    {
      match: /SELECT "id", "name" FROM "user"/,
      rows: [{ id: 'user-elsewhere', name: 'Some One' }],
    },
    { match: /SELECT "role" FROM "member"/, rows: [] },
  ];
}

/** A member of org-1 whose seat is disabled, with a live session of theirs. */
function disabledSeatScript(): { match: RegExp; rows: object[] }[] {
  return [
    {
      match: /SELECT "id", "name" FROM "user"/,
      rows: [{ id: 'user-1', name: 'Name Before' }],
    },
    { match: /SELECT "role" FROM "member"/, rows: [{ role: 'disabled' }] },
    {
      match: /SELECT .* FROM "session"/,
      rows: [
        {
          id: 'sess-1',
          userId: 'user-1',
          token: 'tok-1',
          expiresAt: new Date(Date.now() + 60 * 60 * 1000),
          trustedOrganizationId: 'org-1',
        },
      ],
    },
  ];
}

const ENV_KEYS = [
  'BETTER_AUTH_SECRET',
  'SITE_URL',
  'TRUSTED_SECRET_HEADER',
] as const;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.BETTER_AUTH_SECRET = 'session-signing-secret';
  delete process.env.SITE_URL;
  delete process.env.TRUSTED_SECRET_HEADER;
  vi.mocked(resolveTrustedHeaderKey).mockReset().mockResolvedValue({
    keyId: 'key-1',
    organizationId: 'org-1',
    enabled: true,
    maxAssertedRole: 'admin',
  });
  vi.mocked(checkIpRateLimit).mockReset().mockResolvedValue(undefined);
  vi.mocked(syncTeamsFromGroupLinks).mockClear();
  vi.mocked(anchorTwoFactorGraceOnSignIn).mockClear();
  vi.mocked(readGovernancePolicyForOrg).mockReset().mockResolvedValue(null);
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const baseArgs = {
  organizationId: 'org-1',
  keyId: 'key-1',
  email: 'proxy.user@door.test',
  name: 'Proxy User',
  role: 'member' as const,
  teams: null,
};

describe('framingHeaders — what a door answer may be framed by', () => {
  it('denies every ancestor without origins, and names them with', () => {
    expect(framingHeaders([])).toEqual({
      'Content-Security-Policy': "frame-ancestors 'none'",
      'X-Frame-Options': 'DENY',
    });
    expect(framingHeaders(['https://app.example'])).toEqual({
      'Content-Security-Policy': "frame-ancestors 'self' https://app.example",
    });
  });
});

describe('presentedTrustedHeaderKey — where the key rides', () => {
  it('reads the key header, trimmed, and reads empty as absent', () => {
    expect(presentedTrustedHeaderKey(' thk_b ')).toBe('thk_b');
    expect(presentedTrustedHeaderKey('')).toBeUndefined();
    expect(presentedTrustedHeaderKey('   ')).toBeUndefined();
    expect(presentedTrustedHeaderKey(undefined)).toBeUndefined();
  });
});

describe('trustedHeadersAuthenticate — the org-binding contract', () => {
  it('signs an existing member into the key’s organization and stamps role + organization on the session [SSO-R12]', async () => {
    const { sql, queries } = fakeSql(memberScript());

    const result = await trustedHeadersAuthenticate(sql, baseArgs);

    expect(result).toMatchObject({
      userId: 'user-1',
      organizationId: 'org-1',
      isNewUser: false,
      role: 'member',
    });
    const membership = queries.find((q) =>
      q.text.startsWith('SELECT "role" FROM "member"'),
    );
    expect(membership?.values).toEqual(['user-1', 'org-1']);
    const insert = queries.find((q) =>
      q.text.startsWith('INSERT INTO "session"'),
    );
    expect(insert?.text).toContain('"trustedOrganizationId"');
    expect(insert?.text).toContain('"activeOrganizationId"');
    // The proxy signed this session in, so the app leaves signing out to
    // it; the role alone is the session's ceiling (#5259).
    expect(insert?.text).toContain('"trustedRole", "signedInByProxy"');
    expect(insert?.text).toContain('$?, true, $?, $?');
    expect(insert?.values).toEqual(
      expect.arrayContaining([
        result.sessionToken,
        'user-1',
        'member',
        'org-1',
      ]),
    );
    expect(queries.some((q) => q.text.startsWith('INSERT INTO "user"'))).toBe(
      false,
    );
    // Same role asserted as the seat holds: nothing to move.
    expect(queries.some((q) => q.text.startsWith('UPDATE "member"'))).toBe(
      false,
    );
  });

  it('moves an existing seat to the asserted role and writes the member audit [SSO-R13]', async () => {
    const { sql, queries } = fakeSql(memberScript());

    const result = await trustedHeadersAuthenticate(sql, {
      ...baseArgs,
      role: 'admin',
    });

    expect(result.role).toBe('admin');
    const moved = queries.find((q) => q.text.startsWith('UPDATE "member"'));
    expect(moved?.text).toContain('SET "role" = $?');
    expect(moved?.values).toEqual(['admin', 'user-1', 'org-1']);
    const audit = queries.find(
      (q) =>
        q.text.startsWith('INSERT INTO app.audit_logs') &&
        q.values.includes('update_member_role'),
    );
    expect(audit).toBeDefined();
    // The session carries the same role the seat now holds.
    const session = queries.find((q) =>
      q.text.startsWith('INSERT INTO "session"'),
    );
    expect(session?.values).toEqual(expect.arrayContaining(['admin', 'org-1']));
  });

  it('never moves the owner seat, whatever the proxy asserts [SSO-R13]', async () => {
    const script = memberScript();
    const seat = script.find((entry) =>
      entry.match.test('SELECT "role" FROM "member"'),
    );
    if (seat !== undefined) seat.rows = [{ role: 'owner' }];
    const { sql, queries } = fakeSql(script);

    const result = await trustedHeadersAuthenticate(sql, {
      ...baseArgs,
      role: 'admin',
    });

    expect(result.role).toBe('admin');
    expect(queries.some((q) => q.text.startsWith('UPDATE "member"'))).toBe(
      false,
    );
  });

  it('creates a user new to the deployment INSIDE the organization, with the clamped role [SSO-R12]', async () => {
    const { sql, queries } = fakeSql(newUserScript());

    const result = await trustedHeadersAuthenticate(sql, {
      ...baseArgs,
      role: 'developer',
    });

    expect(result.isNewUser).toBe(true);
    expect(result.userId).toBe('user-new');
    const user = queries.find((q) => q.text.startsWith('INSERT INTO "user"'));
    expect(user?.values).toEqual(
      expect.arrayContaining(['proxy.user@door.test', 'Proxy User']),
    );
    const member = queries.find((q) =>
      q.text.startsWith('INSERT INTO "member"'),
    );
    expect(member?.values).toEqual(
      expect.arrayContaining(['org-1', 'user-new', 'developer']),
    );
    // The door never founds an organization of its own any more.
    expect(
      queries.some((q) => q.text.includes('INSERT INTO "organization"')),
    ).toBe(false);
    const audits = queries
      .filter((q) => q.text.startsWith('INSERT INTO app.audit_logs'))
      .flatMap((q) => q.values);
    expect(audits).toContain('joined_organization');
    expect(audits).toContain('trusted_headers_sign_in');
  });

  it('refuses an existing user who is not a member of the organization, before any write [SSO-R12]', async () => {
    const { sql, queries } = fakeSql(strangerScript());

    await expect(
      trustedHeadersAuthenticate(sql, baseArgs),
    ).rejects.toBeInstanceOf(TrustedHeadersRefusedError);
    expect(writes(queries)).toHaveLength(0);
    expect(
      queries.some((q) => q.text.startsWith('INSERT INTO app.audit_logs')),
    ).toBe(false);
    expect(syncTeamsFromGroupLinks).not.toHaveBeenCalled();
  });

  it.each([undefined, 'tok-1'])(
    'refuses a disabled seat before any write, whatever the proxy asserts (session cookie: %s) [SSO-R29]',
    async (existingSessionToken) => {
      const { sql, queries } = fakeSql(disabledSeatScript());

      await expect(
        trustedHeadersAuthenticate(sql, {
          ...baseArgs,
          role: 'admin',
          teams: [{ id: 't-fin', name: 'Finance' }],
          ...(existingSessionToken !== undefined
            ? { existingSessionToken }
            : {}),
        }),
      ).rejects.toMatchObject({
        name: 'TrustedHeadersRefusedError',
        reason: 'seat_disabled',
      });
      expect(writes(queries)).toEqual([]);
      expect(anchorTwoFactorGraceOnSignIn).not.toHaveBeenCalled();
      expect(syncTeamsFromGroupLinks).not.toHaveBeenCalled();
    },
  );

  it('reads the seat under a row lock, after the person’s [SSO-R29]', async () => {
    const { sql, queries } = fakeSql(memberScript());

    await trustedHeadersAuthenticate(sql, baseArgs);

    const locks = queries
      .filter((q) => q.text.endsWith('FOR UPDATE'))
      .map((q) => /FROM "(\w+)"/.exec(q.text)?.[1]);
    expect(locks).toEqual(['user', 'member']);
  });

  it('syncs by the asserted team ids after the transaction, and leaves teams alone without a header [SSO-R6]', async () => {
    const { sql } = fakeSql(memberScript());

    await trustedHeadersAuthenticate(sql, {
      ...baseArgs,
      teams: [
        { id: 't-fin', name: 'Finance' },
        { id: 't-ops', name: 'Operations' },
      ],
    });
    expect(syncTeamsFromGroupLinks).toHaveBeenCalledWith(sql, {
      userId: 'user-1',
      // The person on the `team.member_*` audit rows the sync writes.
      userEmail: 'proxy.user@door.test',
      organizationId: 'org-1',
      groupIds: ['t-fin', 't-ops'],
    });

    vi.mocked(syncTeamsFromGroupLinks).mockClear();
    await trustedHeadersAuthenticate(fakeSql(memberScript()).sql, baseArgs);
    expect(syncTeamsFromGroupLinks).not.toHaveBeenCalled();
  });

  it('refreshes a live session already scoped to this organization', async () => {
    const future = new Date(Date.now() + 60 * 60 * 1000);
    const { sql, queries } = fakeSql([
      ...memberScript().filter((entry) => !/session/.test(entry.match.source)),
      {
        match:
          /SELECT "id", "userId", "token", "expiresAt", "trustedOrganizationId" FROM "session"/,
        rows: [
          {
            id: 'sess-1',
            userId: 'user-1',
            token: 'tok-1',
            expiresAt: future,
            trustedOrganizationId: 'org-1',
          },
        ],
      },
    ]);

    const result = await trustedHeadersAuthenticate(sql, {
      ...baseArgs,
      role: 'admin',
      existingSessionToken: 'tok-1',
    });

    expect(result.sessionToken).toBe('tok-1');
    const update = queries.find((q) => q.text.startsWith('UPDATE "session"'));
    expect(update?.text).toContain('"trustedOrganizationId" = $?');
    expect(update?.text).toContain('"signedInByProxy" = true');
    expect(update?.values).toEqual(
      expect.arrayContaining(['admin', 'org-1', 'sess-1']),
    );
    expect(
      queries.some((q) => q.text.startsWith('INSERT INTO "session"')),
    ).toBe(false);
  });

  it.each([null, 'org-other'])(
    'preserves an existing global/foreign session %s and mints a separate realm cookie',
    async (trustedOrganizationId) => {
      const { sql, queries } = fakeSql([
        ...memberScript().filter(
          (entry) => !/session/.test(entry.match.source),
        ),
        {
          match: /SELECT .* FROM "session"/,
          rows: [
            {
              id: 'old-session',
              userId: 'user-1',
              token: 'old-token',
              expiresAt: new Date(Date.now() + 60_000),
              trustedOrganizationId,
            },
          ],
        },
      ]);
      const result = await trustedHeadersAuthenticate(sql, {
        ...baseArgs,
        existingSessionToken: 'old-token',
      });
      expect(result.sessionToken).not.toBe('old-token');
      expect(
        queries.some((query) => query.text.startsWith('INSERT INTO "session"')),
      ).toBe(true);
      expect(
        queries.some(
          (query) =>
            query.text.startsWith('UPDATE "session"') ||
            query.text.startsWith('DELETE FROM "session"'),
        ),
      ).toBe(false);
    },
  );

  it("kills another user's session on an account switch and mints afresh", async () => {
    const future = new Date(Date.now() + 60 * 60 * 1000);
    const { sql, queries } = fakeSql([
      ...memberScript().filter((entry) => !/session/.test(entry.match.source)),
      {
        match:
          /SELECT "id", "userId", "token", "expiresAt", "trustedOrganizationId" FROM "session"/,
        rows: [
          {
            id: 'sess-other',
            userId: 'user-other',
            token: 'tok-other',
            expiresAt: future,
          },
        ],
      },
    ]);

    const result = await trustedHeadersAuthenticate(sql, {
      ...baseArgs,
      existingSessionToken: 'tok-other',
    });

    expect(result.sessionToken).not.toBe('tok-other');
    expect(
      queries.find((q) => q.text.startsWith('DELETE FROM "session"'))?.values,
    ).toEqual(['sess-other']);
    expect(
      queries.some((q) => q.text.startsWith('INSERT INTO "session"')),
    ).toBe(true);
  });
});

describe('GET /api/trusted-headers/authenticate — the hand-off door', () => {
  const origin = 'http://backend-api:3005';

  function makeApp(script: { match: RegExp; rows: object[] }[]) {
    const { sql, queries } = fakeSql(script);
    return { app: createTrustedHeadersRoutes({ sql }), queries };
  }

  async function request(
    app: ReturnType<typeof createTrustedHeadersRoutes>,
    headers: Record<string, string>,
  ): Promise<Response> {
    return app.request(`${origin}/authenticate`, { headers });
  }

  const identity = {
    'Remote-Email': 'proxy.user@door.test',
    'Remote-Name': 'Proxy User',
    'Remote-Role': 'member',
  };
  const withKey = { ...identity, 'Remote-Internal-Secret': 'thk_live' };

  it('mints nothing when no key is presented, and never asks the database [SSO-R11]', async () => {
    const { app, queries } = makeApp(memberScript());

    const res = await request(app, identity);

    expect(res.status).toBe(401);
    expect(await res.text()).toContain('Missing trusted-header key');
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(resolveTrustedHeaderKey).not.toHaveBeenCalled();
    expect(queries).toHaveLength(0);
  });

  it('charges an unknown key to the source IP and answers 401 [SSO-R11]', async () => {
    vi.mocked(resolveTrustedHeaderKey).mockResolvedValue(null);
    const { app, queries } = makeApp(memberScript());

    const res = await request(app, {
      ...withKey,
      'x-forwarded-for': '203.0.113.9, 10.0.0.1',
    });

    expect(res.status).toBe(401);
    expect(await res.text()).toContain('Invalid or revoked trusted-header key');
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(checkIpRateLimit).toHaveBeenCalledWith(
      expect.anything(),
      'trusted-headers:auth-fail-ip',
      '203.0.113.9',
    );
    expect(queries).toHaveLength(0);
  });

  it('answers 429 once the source IP is over its failure budget [SSO-R11]', async () => {
    vi.mocked(resolveTrustedHeaderKey).mockResolvedValue(null);
    const { RateLimitExceededError } = await import('../../lib/rate-limit.ts');
    vi.mocked(checkIpRateLimit).mockRejectedValue(
      new RateLimitExceededError('over', 30_000),
    );
    const { app } = makeApp(memberScript());

    const res = await request(app, withKey);

    expect(res.status).toBe(429);
    expect(await res.text()).toContain('Too many failed attempts');
  });

  it('refuses a live key of a paused organization [SSO-R11]', async () => {
    vi.mocked(resolveTrustedHeaderKey).mockResolvedValue({
      keyId: 'key-1',
      organizationId: 'org-1',
      enabled: false,
      maxAssertedRole: 'admin',
    });
    const { app, queries } = makeApp(memberScript());

    const res = await request(app, withKey);

    expect(res.status).toBe(403);
    expect(await res.text()).toContain('disabled for this organization');
    expect(queries).toHaveLength(0);
  });

  it('refuses a key without an email header [SSO-R11]', async () => {
    const { app, queries } = makeApp(memberScript());

    const res = await request(app, { 'Remote-Internal-Secret': 'thk_live' });

    expect(res.status).toBe(400);
    expect(await res.text()).toContain('Missing required header: Remote-Email');
    expect(queries).toHaveLength(0);
  });

  it('ignores an Authorization bearer — the key has one slot, and the REST API key is not it [SSO-R11]', async () => {
    const { app, queries } = makeApp(memberScript());

    const res = await request(app, {
      ...identity,
      authorization: 'Bearer thk_live',
    });

    expect(res.status).toBe(401);
    expect(await res.text()).toContain('Missing trusted-header key');
    expect(resolveTrustedHeaderKey).not.toHaveBeenCalled();
    expect(queries).toHaveLength(0);
  });

  it('sets the session cookie for an existing member and reads the key from the key header', async () => {
    const { app } = makeApp(memberScript());

    const res = await request(app, withKey);

    expect(res.status).toBe(302);
    expect(res.headers.get('set-cookie')).toContain(
      'better-auth.session_token=',
    );
    // A success is a redirect, never a page of its own.
    expect(res.headers.get('location')).toBe('/dashboard');
    expect(await res.text()).toBe('');
    expect(resolveTrustedHeaderKey).toHaveBeenCalledWith(
      expect.anything(),
      'thk_live',
    );
  });

  it('accepts the key in the configurable key header too', async () => {
    process.env.TRUSTED_SECRET_HEADER = 'X-App-Key';
    const { app } = makeApp(memberScript());

    const res = await request(app, { ...identity, 'X-App-Key': 'thk_live' });

    expect(res.status).toBe(302);
    expect(resolveTrustedHeaderKey).toHaveBeenCalledWith(
      expect.anything(),
      'thk_live',
    );
  });

  it("clamps the asserted role to the organization's ceiling [SSO-R13]", async () => {
    vi.mocked(resolveTrustedHeaderKey).mockResolvedValue({
      keyId: 'key-1',
      organizationId: 'org-1',
      enabled: true,
      maxAssertedRole: 'editor',
    });
    const { app, queries } = makeApp(memberScript());

    const res = await request(app, { ...withKey, 'Remote-Role': 'admin' });

    expect(res.status).toBe(302);
    const insert = queries.find((q) =>
      q.text.startsWith('INSERT INTO "session"'),
    );
    expect(insert?.values).toContain('editor');
    expect(insert?.values).not.toContain('admin');
  });

  it('answers 403 for a stranger, with no session and no write [SSO-R12]', async () => {
    const { app, queries } = makeApp(strangerScript());

    const res = await request(app, withKey);

    expect(res.status).toBe(403);
    expect(await res.text()).toContain('not a member of the organization');
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(writes(queries)).toHaveLength(0);
  });

  it('answers 403 for a disabled seat and names who can restore it, with or without a session cookie [SSO-R29]', async () => {
    const setCookie = await buildSessionCookie(
      'tok-1',
      origin,
      'session-signing-secret',
    );
    const cookie = setCookie.split(';')[0] ?? '';

    for (const headers of [withKey, { ...withKey, cookie }]) {
      const { app, queries } = makeApp(disabledSeatScript());
      const res = await request(app, headers);

      expect(res.status).toBe(403);
      const body = await res.text();
      expect(body).toContain('access to this organization is switched off');
      expect(body).toContain('administrator');
      expect(res.headers.get('set-cookie')).toBeNull();
      expect(writes(queries)).toEqual([]);
    }
  });

  it("names the disabled seat on the app's sign-in page [SSO-R29]", async () => {
    const { app } = makeApp(disabledSeatScript());

    const res = await app.request(`${origin}/authenticate?via=app`, {
      headers: withKey,
    });

    expect(res.status).toBe(302);
    const location = new URL(res.headers.get('location') ?? '', origin);
    expect(location.pathname).toBe('/log-in');
    expect(location.searchParams.get('error')).toBe(
      'login.proxyHandoff.errors.seatDisabled',
    );
    expect(location.searchParams.get('error_code')).toBe(
      'trusted_headers.seat_disabled',
    );
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it("looks the cookie's session up by its bare token, not the signed cookie value", async () => {
    const future = new Date(Date.now() + 60 * 60 * 1000);
    const { app, queries } = makeApp([
      ...memberScript().filter((entry) => !/session/.test(entry.match.source)),
      {
        match:
          /SELECT "id", "userId", "token", "expiresAt", "trustedOrganizationId" FROM "session"/,
        rows: [
          {
            id: 'sess-1',
            userId: 'user-1',
            token: 'tok-1',
            expiresAt: future,
            trustedOrganizationId: 'org-1',
          },
        ],
      },
    ]);
    const setCookie = await buildSessionCookie(
      'tok-1',
      origin,
      'session-signing-secret',
    );
    const cookie = setCookie.split(';')[0] ?? '';

    const res = await request(app, { ...withKey, cookie });

    expect(res.status).toBe(302);
    const lookup = queries.find((q) =>
      q.text.startsWith(
        'SELECT "id", "userId", "token", "expiresAt", "trustedOrganizationId" FROM "session"',
      ),
    );
    expect(lookup?.values).toEqual(['tok-1']);
    expect(
      queries.some((q) => q.text.startsWith('INSERT INTO "session"')),
    ).toBe(false);
  });

  it('treats a cookie that fails verification as no cookie at all', async () => {
    const { app, queries } = makeApp(memberScript());
    const forged = `better-auth.session_token=${await signCookieValue('tok-1', 'another-secret')}`;

    const res = await request(app, { ...withKey, cookie: forged });

    expect(res.status).toBe(302);
    expect(
      queries.some((q) =>
        q.text.startsWith(
          'SELECT "id", "userId", "token", "expiresAt", "trustedOrganizationId" FROM "session"',
        ),
      ),
    ).toBe(false);
    expect(
      queries.some((q) => q.text.startsWith('INSERT INTO "session"')),
    ).toBe(true);
  });

  it('refuses every frame ancestor unless the organization embeds [SSO-R15]', async () => {
    const { app } = makeApp(memberScript());

    const noKey = await request(app, identity);
    expect(noKey.headers.get('content-security-policy')).toBe(
      "frame-ancestors 'none'",
    );
    expect(noKey.headers.get('x-frame-options')).toBe('DENY');

    const signedIn = await request(app, withKey);
    expect(signedIn.status).toBe(302);
    expect(signedIn.headers.get('content-security-policy')).toBe(
      "frame-ancestors 'none'",
    );
    expect(signedIn.headers.get('x-frame-options')).toBe('DENY');
    expect(readGovernancePolicyForOrg).toHaveBeenCalledWith(
      expect.anything(),
      'org-1',
      'embedding',
    );
  });

  it("admits the organization's embedding origins on its answers, refusals included [SSO-R15]", async () => {
    vi.mocked(readGovernancePolicyForOrg).mockResolvedValue({
      enabled: true,
      frameAncestors: ['https://portal.example', 'https://app.example'],
    });
    const { app } = makeApp(memberScript());

    const signedIn = await request(app, withKey);
    expect(signedIn.status).toBe(302);
    expect(signedIn.headers.get('content-security-policy')).toBe(
      "frame-ancestors 'self' https://app.example https://portal.example",
    );
    expect(signedIn.headers.get('x-frame-options')).toBeNull();

    const stranger = await request(makeApp(strangerScript()).app, withKey);
    expect(stranger.status).toBe(403);
    expect(stranger.headers.get('content-security-policy')).toBe(
      "frame-ancestors 'self' https://app.example https://portal.example",
    );
    expect(stranger.headers.get('x-frame-options')).toBeNull();
  });

  it('keeps a disabled embedding policy and an unknown key on DENY [SSO-R15]', async () => {
    vi.mocked(readGovernancePolicyForOrg).mockResolvedValue({
      enabled: false,
      frameAncestors: ['https://portal.example'],
    });
    const { app } = makeApp(memberScript());
    const signedIn = await request(app, withKey);
    expect(signedIn.headers.get('x-frame-options')).toBe('DENY');

    vi.mocked(resolveTrustedHeaderKey).mockResolvedValue(null);
    const unknown = await request(makeApp(memberScript()).app, withKey);
    expect(unknown.status).toBe(401);
    expect(unknown.headers.get('x-frame-options')).toBe('DENY');
    expect(readGovernancePolicyForOrg).toHaveBeenCalledTimes(1);
  });

  it("sends a refusal back to the app's sign-in page when the app sent the browser here", async () => {
    vi.mocked(resolveTrustedHeaderKey).mockResolvedValue(null);
    const { app } = makeApp(memberScript());

    const res = await app.request(`${origin}/authenticate?via=app`, {
      headers: withKey,
    });

    expect(res.status).toBe(302);
    const location = res.headers.get('location') ?? '';
    expect(location.startsWith('/log-in?')).toBe(true);
    const params = new URLSearchParams(location.slice('/log-in?'.length));
    expect(params.get('error')).toBe('login.proxyHandoff.errors.unknownKey');
    expect(params.get('error_code')).toBe('trusted_headers.unknown_key');
    expect(params.get('recovery')).toBe('login.proxyHandoff.recovery');
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it('answers a proxy-routed refusal as a page with its status — a redirect would only come back', async () => {
    vi.mocked(resolveTrustedHeaderKey).mockResolvedValue(null);
    const { app } = makeApp(memberScript());

    const res = await request(app, withKey);

    expect(res.status).toBe(401);
    expect(res.headers.get('content-type')).toContain('text/html');
    const body = await res.text();
    expect(body).toContain('Sign-in could not be completed');
    expect(body).toContain('href="/log-in"');
  });

  it('answers a server configuration error without the signing secret', async () => {
    delete process.env.BETTER_AUTH_SECRET;
    const { app, queries } = makeApp(memberScript());

    const res = await request(app, withKey);

    expect(res.status).toBe(500);
    expect(await res.text()).toContain('Server configuration error');
    expect(writes(queries)).toHaveLength(0);
  });
});

describe('parseTeamsHeader — the shapes a proxy sends teams in', () => {
  it('reads a plain group list — the form most authenticating proxies emit', () => {
    expect(parseTeamsHeader('teamA,teamB')).toEqual([
      { id: 'teamA', name: 'teamA' },
      { id: 'teamB', name: 'teamB' },
    ]);
  });

  it('reads id:name entries, and a mix of both shapes', () => {
    expect(parseTeamsHeader('t-fin:Finance, Operations ,t-x: Legal ')).toEqual([
      { id: 't-fin', name: 'Finance' },
      { id: 'Operations', name: 'Operations' },
      { id: 't-x', name: 'Legal' },
    ]);
  });

  it('drops blanks and half-empty pairs, and reads nothing usable as absent', () => {
    expect(parseTeamsHeader(' , :Name, id: ,')).toBeNull();
    expect(parseTeamsHeader('   ')).toBeNull();
  });
});
