// @vitest-environment node

import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { Sql, TransactionSql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Auth } from '../auth/auth.ts';
import { markKnowledgeDatabaseError } from '../db/unavailable.ts';
import { createAuditLog } from '../domains/audit_logs/service.ts';
import { runInRequestChannel } from '../lib/request-channel.ts';
import type { RestEnv } from './shared.ts';
import { createRestV1Routes } from './v1.ts';

/**
 * The /api/v1 door's rate-limit attribution. The regression under test: the
 * door keyed `rest:api` on the LEFTMOST `X-Forwarded-For` entry — the one
 * the caller writes — and charged it BEFORE authentication, so rotating the
 * header minted unlimited fresh buckets, pinning a victim's NAT IP starved
 * their traffic, and strangers drained budgets without a key. Now an
 * authenticated request charges the key holder (`user:<id>`), a failed key
 * charges the trusted-proxy-derived IP on its own lane, and a request with
 * no Bearer header charges nothing at all.
 */

vi.mock('../auth/auth.ts', () => ({
  API_KEY_RATE_LIMIT: { enabled: true, timeWindow: 60_000, maxRequests: 100 },
  loadTrustedProxies: () => Promise.resolve(['loopback', 'uniquelocal']),
}));

interface Charge {
  name: unknown;
  key: unknown;
}

/**
 * Tagged-template Sql double: answers the door's membership lookups, plays
 * the rate limiter's UPSERT/SELECT pair (a charge on an `exhausted` lane
 * UPSERTs nothing and reads back an empty bucket), and records every charge
 * and every statement.
 */
function fakeSql(
  exhausted: Set<string> = new Set(),
  world: {
    /** Organizations by slug (the `X-Organization-Slug` lookup). */
    organizations?: Record<string, { id: string; slug: string }>;
    /** The org ids user-1 is a member of. */
    memberOf?: Set<string>;
    /** An org whose membership is revoked right after its first member-row
     * lookup — the door's re-check then finds none (a concurrent removal). */
    revokeAfterFirstLookup?: string;
    /** Org ids whose organization row carries no slug. */
    slugless?: Set<string>;
    /** Fail every query whose text matches — a database outage. */
    outage?: RegExp;
    /** The binding of a key bound to one organization, by key id
     * (`app.api_key_owners`); a key without one is a person's own. */
    keyOwners?: Record<string, object>;
    /** Member roles by user id; anyone else a member is a `member`. */
    roles?: Record<string, string>;
    /** The people whose own keys organizations blocked, as
     * `<org id>|<user id>` (`app.api_key_holder_org_blocks`); a listed org's
     * slug is its id. */
    blocked?: Set<string>;
    /** The org ids where a person holds a live key-using grant, which lets a
     * plain member hold a key there (APIKEY-R14); every org unless given. */
    grantedIn?: Set<string>;
    /** Roles by org id, over the plain `member` of each. */
    seatRoles?: Record<string, string>;
    /** When an admin set the holder's still-pending password. */
    adminSetAt?: number;
    /** When the presented key was made. */
    keyCreatedAt?: Date;
  } = {},
): {
  sql: Sql;
  charges: Charge[];
  /** Every statement's text, in order, and the values it carried. */
  queries: { text: string; values: unknown[] }[];
} {
  const charges: Charge[] = [];
  const queries: { text: string; values: unknown[] }[] = [];
  const memberOf = new Set(world.memberOf ?? ['org-1']);
  const slugless = world.slugless ?? new Set<string>();
  const seatRole = (organizationId: string) =>
    world.seatRoles?.[organizationId] ?? 'member';
  const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
    // `sql(list)` builds a fragment; the fake hands the list back as is.
    if (!('raw' in strings)) return strings;
    const text = strings.join('$?').replace(/\s+/g, ' ').trim();
    queries.push({ text, values });
    if (world.outage?.test(text)) {
      return Promise.reject(new Error('connection refused'));
    }
    if (text.includes('app.user_password_metadata')) {
      return Promise.resolve([
        {
          hasCredential: true,
          passwordChangedAt: world.adminSetAt ?? null,
          forceChangeOnNextLogin: world.adminSetAt !== undefined,
        },
      ]);
    }
    if (text.startsWith('SELECT "createdAt" FROM "apikey"')) {
      return Promise.resolve(
        world.keyCreatedAt === undefined
          ? []
          : [{ createdAt: world.keyCreatedAt }],
      );
    }
    if (text.includes('INSERT INTO app.rate_limits')) {
      const [name, key] = values;
      charges.push({ name, key });
      return Promise.resolve(
        exhausted.has(`${String(name)}|${String(key)}`) ? [] : [{ value: '1' }],
      );
    }
    if (text.includes('FROM app.rate_limits')) {
      return Promise.resolve([{ value: '0', ts: String(Date.now()) }]);
    }
    if (text.includes('FROM app.api_key_owners WHERE api_key_id')) {
      const owner = world.keyOwners?.[String(values[0])];
      return Promise.resolve(owner === undefined ? [] : [owner]);
    }
    if (text.startsWith('SELECT 1 AS one FROM app.api_key_holder_org_blocks')) {
      const [organizationId, holder] = values;
      return Promise.resolve(
        world.blocked?.has(`${String(organizationId)}|${String(holder)}`)
          ? [{ one: 1 }]
          : [],
      );
    }
    if (text.startsWith('SELECT o."slug" FROM "organization" o')) {
      const [holder] = values;
      return Promise.resolve(
        [...(world.blocked ?? [])]
          .filter((block) => block.endsWith(`|${String(holder)}`))
          .map((block) => ({ slug: block.split('|')[0] })),
      );
    }
    if (text.includes('FROM app.competence_records')) {
      const asked = values[1];
      return Promise.resolve(
        (Array.isArray(asked) ? asked.map(String) : [])
          .filter((id) => world.grantedIn?.has(id) ?? true)
          .map((organizationId) => ({ organizationId })),
      );
    }
    if (text.includes('FROM "member" WHERE "userId"')) {
      return Promise.resolve(
        [...memberOf].map((organizationId) => ({
          organizationId,
          role: seatRole(organizationId),
        })),
      );
    }
    if (text.includes('FROM "member" m JOIN "organization" o')) {
      return Promise.resolve(
        [...memberOf].map((organizationId) => ({
          organizationId,
          role: seatRole(organizationId),
          name: `Org ${organizationId}`,
          slug: slugless.has(organizationId) ? null : organizationId,
        })),
      );
    }
    if (text.includes('FROM "organization" WHERE "id"')) {
      const [organizationId] = values;
      return Promise.resolve([
        {
          slug: slugless.has(String(organizationId)) ? null : 'acme',
          name: 'Acme',
        },
      ]);
    }
    if (text.includes('FROM "organization" WHERE "slug"')) {
      const [slug] = values;
      const org = world.organizations?.[String(slug)];
      return Promise.resolve(org === undefined ? [] : [org]);
    }
    if (text.includes('FROM "member" WHERE "organizationId"')) {
      const [organizationId, userId] = values;
      const isMember = memberOf.has(String(organizationId));
      if (world.revokeAfterFirstLookup === organizationId) {
        memberOf.delete(String(organizationId));
      }
      return Promise.resolve(
        isMember
          ? [
              {
                id: 'm-1',
                organizationId,
                userId: userId ?? 'user-1',
                role:
                  world.roles?.[String(userId)] ??
                  seatRole(String(organizationId)),
              },
            ]
          : [],
      );
    }
    if (text.startsWith('SELECT "email" FROM "user"')) {
      return Promise.resolve([{ email: `${String(values[0])}@example.com` }]);
    }
    // A team's or a project's key: its team or project still exists.
    if (
      text.startsWith('SELECT "id" FROM "team" WHERE "id"') ||
      text.startsWith('SELECT id FROM app.projects WHERE id')
    ) {
      return Promise.resolve([{ id: values[0] }]);
    }
    return Promise.resolve([]);
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
  return { sql: tag as unknown as Sql, charges, queries };
}

const GOOD_KEY = 'tale_good';

/** getSession double: `GOOD_KEY` is user-1; anything else is no session;
 * `throws` makes the lookup fail the way Better Auth reports it. */
function fakeAuth(throws?: unknown): {
  auth: Auth;
  getSession: ReturnType<typeof vi.fn>;
} {
  const getSession = vi.fn(({ headers }: { headers: Headers }) => {
    if (throws !== undefined) return Promise.reject(throws);
    return Promise.resolve(
      headers.get('x-api-key') === GOOD_KEY
        ? {
            user: { id: 'user-1', email: 'user@example.com' },
            // The api-key plugin names the key row as the session id.
            session: { id: 'key-1' },
          }
        : null,
    );
  });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
  return { auth: { api: { getSession } } as unknown as Auth, getSession };
}

function door(sql: Sql, auth: Auth) {
  const app = createRestV1Routes({ sql, auth });
  app.get('/probe', (c) =>
    c.json({
      userId: c.get('userId'),
      clientIp: c.get('clientIp'),
      apiKeyId: c.get('apiKeyId'),
    }),
  );
  return app;
}

function bearer(key: string, extra: Record<string, string> = {}) {
  return { headers: { authorization: `Bearer ${key}`, ...extra } };
}

/**
 * RFC 9110: the authentication scheme is case-insensitive (§11.1), and a
 * 401 carries a `WWW-Authenticate` challenge (§11.6.1). The door matched
 * `Bearer ` byte for byte — the same key answered 200 as `Bearer` and 401 as
 * `bearer` — and none of its 401s named the scheme it expected.
 */
describe('/api/v1 door — HTTP authentication conformance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(['bearer', 'BEARER', 'Bearer'])(
    'accepts the scheme spelled %s',
    async (scheme) => {
      const { sql } = fakeSql();
      const { auth } = fakeAuth();
      const res = await door(sql, auth).request('http://localhost/probe', {
        headers: { authorization: `${scheme} ${GOOD_KEY}` },
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ userId: 'user-1' });
    },
  );

  it('challenges a request without credentials with the bare Bearer scheme', async () => {
    const { sql } = fakeSql();
    const { auth } = fakeAuth();
    const missing = await door(sql, auth).request('http://localhost/probe');
    expect(missing.status).toBe(401);
    expect(missing.headers.get('www-authenticate')).toBe('Bearer');
    const empty = await door(sql, auth).request('http://localhost/probe', {
      headers: { authorization: 'Bearer   ' },
    });
    expect(empty.status).toBe(401);
    expect(empty.headers.get('www-authenticate')).toBe('Bearer');
  });

  it('names the refused token on a key that failed to authenticate', async () => {
    const { sql } = fakeSql();
    const { auth } = fakeAuth();
    const res = await door(sql, auth).request(
      'http://localhost/probe',
      bearer('tale_bogus'),
    );
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe(
      'Bearer error="invalid_token"',
    );
  });

  it('stashes the verified key’s row id for /me — the plugin’s session id — and never a plaintext', async () => {
    const { sql } = fakeSql();
    const { auth } = fakeAuth();
    const res = await door(sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ apiKeyId: 'key-1' });
    expect(JSON.stringify(body)).not.toContain(GOOD_KEY);
  });
});

describe('/api/v1 door — rate-limit attribution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('charges nothing for a request without a Bearer header', async () => {
    const { sql, charges } = fakeSql();
    const { auth, getSession } = fakeAuth();
    const res = await door(sql, auth).request('http://localhost/probe', {
      headers: { 'x-forwarded-for': '203.0.113.9' },
    });
    expect(res.status).toBe(401);
    expect(charges).toEqual([]);
    expect(getSession).not.toHaveBeenCalled();
  });

  it('charges a failed key to the trusted-proxy client IP, never the leftmost XFF entry', async () => {
    const { sql, charges } = fakeSql();
    const { auth, getSession } = fakeAuth();
    const res = await door(sql, auth).request(
      'http://localhost/probe',
      bearer('tale_bogus', { 'x-forwarded-for': 'evil.spoof, 203.0.113.9' }),
    );
    expect(res.status).toBe(401);
    expect(getSession).toHaveBeenCalledTimes(1);
    expect(charges).toEqual([
      { name: 'rest:auth-fail-ip', key: 'ip:203.0.113.9' },
    ]);
  });

  it('keys every attempt the same however the caller rotates the leftmost entry', async () => {
    const { sql, charges } = fakeSql();
    const { auth } = fakeAuth();
    const app = door(sql, auth);
    for (const spoof of ['1.1.1.1', '2.2.2.2', '3.3.3.3']) {
      await app.request(
        'http://localhost/probe',
        bearer('tale_bogus', { 'x-forwarded-for': `${spoof}, 203.0.113.9` }),
      );
    }
    expect(charges.map((charge) => charge.key)).toEqual([
      'ip:203.0.113.9',
      'ip:203.0.113.9',
      'ip:203.0.113.9',
    ]);
  });

  it('lets an untrusted TCP peer override any forwarded header', async () => {
    const { sql, charges } = fakeSql();
    const { auth } = fakeAuth();
    const res = await door(sql, auth).request(
      'http://localhost/probe',
      bearer('tale_bogus', { 'x-forwarded-for': 'evil.spoof, 203.0.113.9' }),
      { incoming: { socket: { remoteAddress: '198.51.100.77' } } },
    );
    expect(res.status).toBe(401);
    expect(charges).toEqual([
      { name: 'rest:auth-fail-ip', key: 'ip:198.51.100.77' },
    ]);
  });

  it('answers 429 with Retry-After once a source has burned its failure budget', async () => {
    const { sql, charges } = fakeSql(
      new Set(['rest:auth-fail-ip|ip:203.0.113.9']),
    );
    const { auth } = fakeAuth();
    const res = await door(sql, auth).request(
      'http://localhost/probe',
      bearer('tale_bogus', { 'x-forwarded-for': '203.0.113.9' }),
    );
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(
      charges.some((charge) => String(charge.key).startsWith('user:')),
    ).toBe(false);
  });

  it('charges an authenticated request to the key holder, not to any IP', async () => {
    const { sql, charges } = fakeSql();
    const { auth } = fakeAuth();
    const res = await door(sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY, { 'x-forwarded-for': 'evil.spoof, 203.0.113.9' }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      userId: 'user-1',
      apiKeyId: 'key-1',
      clientIp: '203.0.113.9',
    });
    expect(charges).toEqual([{ name: 'rest:api', key: 'user:user-1' }]);
  });

  it('keeps a key holder within budget even from a source that burned its failure lane', async () => {
    const { sql, charges } = fakeSql(
      new Set(['rest:auth-fail-ip|ip:203.0.113.9']),
    );
    const { auth } = fakeAuth();
    const res = await door(sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY, { 'x-forwarded-for': '203.0.113.9' }),
    );
    expect(res.status).toBe(200);
    expect(charges).toEqual([{ name: 'rest:api', key: 'user:user-1' }]);
  });

  it('answers 429 when the key holder is over the rest:api budget', async () => {
    const { sql } = fakeSql(new Set(['rest:api|user:user-1']));
    const { auth } = fakeAuth();
    const res = await door(sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY),
    );
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
  });

  it("surfaces Better Auth's own per-key window as 429, not as an invalid key", async () => {
    const { sql, charges } = fakeSql();
    const { auth } = fakeAuth({
      status: 'TOO_MANY_REQUESTS',
      statusCode: 429,
      message: 'RATE_LIMITED',
    });
    const res = await door(sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY),
    );
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('60');
    expect(charges).toEqual([]);
  });

  it('reads any other lookup failure as an invalid key and charges the source', async () => {
    const { sql, charges } = fakeSql();
    const { auth } = fakeAuth(new Error('FORBIDDEN'));
    const res = await door(sql, auth).request(
      'http://localhost/probe',
      bearer('tale_expired', { 'x-real-ip': '198.51.100.7' }),
    );
    expect(res.status).toBe(401);
    expect(charges).toEqual([
      { name: 'rest:auth-fail-ip', key: 'ip:198.51.100.7' },
    ]);
  });
});

/**
 * Org resolution answers the DOMAIN's status. The regression under test: the
 * door wrapped `resolveUserOrganization` in a catch-all that flattened every
 * failure to a 400 with the raw message — a foreign slug (403), an unknown
 * one (404), and a database outage alike, the last with the driver's text on
 * the wire and never reaching error reporting.
 */
describe('/api/v1 door — organization resolution statuses', () => {
  it('answers 403 ORG_FORBIDDEN for a slug the key holder is no member of', async () => {
    const { sql } = fakeSql(new Set(), {
      organizations: { other: { id: 'org-2', slug: 'other' } },
    });
    const { auth } = fakeAuth();
    const res = await door(sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY, { 'x-organization-slug': 'other' }),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'ORG_FORBIDDEN' });
  });

  it('folds the slug header to lowercase — slugs are stored lowercase, so `ACME` names acme', async () => {
    const { sql } = fakeSql(new Set(), {
      organizations: { acme: { id: 'org-1', slug: 'acme' } },
    });
    const { auth } = fakeAuth();
    const res = await door(sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY, { 'x-organization-slug': ' ACME ' }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ userId: 'user-1' });
  });

  it('answers 404 ORG_SLUG_INVALID for an unknown slug', async () => {
    const { sql } = fakeSql();
    const { auth } = fakeAuth();
    const res = await door(sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY, { 'x-organization-slug': 'nowhere' }),
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'ORG_SLUG_INVALID' });
  });

  it('keeps 400 ORG_SLUG_REQUIRED for a multi-org key that names no org on a write', async () => {
    const { sql } = fakeSql(new Set(), {
      memberOf: new Set(['org-1', 'org-2']),
    });
    const { auth } = fakeAuth();
    const app = door(sql, auth);
    app.post('/probe', (c) => c.json({ ok: true }));
    const res = await app.request('http://localhost/probe', {
      method: 'POST',
      ...bearer(GOOD_KEY),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'ORG_SLUG_REQUIRED' });
  });

  it('names the slugs a multi-org key may send in the 400 that asks for one', async () => {
    // `GET /api/v1/me` sits behind the same rule, so without this the
    // refusal was circular: it asked for a slug no call could discover.
    const { sql } = fakeSql(new Set(), {
      memberOf: new Set(['org-1', 'org-2']),
    });
    const { auth } = fakeAuth();
    const res = await door(sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error:
        'Send X-Organization-Slug: the key holder belongs to 2 organizations (org-1, org-2)',
      code: 'ORG_SLUG_REQUIRED',
      data: {
        organizations: [
          { slug: 'org-1', name: 'Org org-1' },
          { slug: 'org-2', name: 'Org org-2' },
        ],
      },
    });
  });

  it('refuses a multi-org key that names no org on a read too — never the dashboard’s last-active org', async () => {
    // A plain GET used to follow the key holder's last-active pointer, so
    // the organization a machine read from depended on what a person had
    // last opened in a browser.
    const { sql } = fakeSql(new Set(), {
      memberOf: new Set(['org-1', 'org-2']),
    });
    const { auth } = fakeAuth();
    const res = await door(sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'ORG_SLUG_REQUIRED' });
  });

  it('lets a database outage during resolution reach the error handler, not a 400', async () => {
    const { sql } = fakeSql(new Set(), {
      outage: /FROM "member" WHERE "userId"/,
    });
    const { auth } = fakeAuth();
    const app = door(sql, auth);
    app.onError((error, c) => c.text(`handled: ${error.message}`, 500));
    const res = await app.request('http://localhost/probe', bearer(GOOD_KEY));
    expect(res.status).toBe(500);
    expect(await res.text()).toBe('handled: connection refused');
  });

  it('answers 404 ORG_SLUG_INVALID for a header that cannot be a slug, without looking it up and without echoing it whole', async () => {
    const { sql, queries } = fakeSql();
    const { auth } = fakeAuth();
    const monster = `Not A Slug ${'x'.repeat(500)}`;
    const res = await door(sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY, { 'x-organization-slug': monster }),
    );
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string; code: string };
    expect(body.code).toBe('ORG_SLUG_INVALID');
    expect(body.error.length).toBeLessThan(120);
    // The unbounded value never reaches the database — only the caller's
    // own memberships are read, to list them.
    expect(
      queries.some(
        ({ text, values }) =>
          text.includes('FROM "organization" WHERE "slug"') ||
          values.some((value) =>
            String(value).toLowerCase().includes('not a slug'),
          ),
      ),
    ).toBe(false);
  });

  it('echoes a non-ASCII slug as the UTF-8 the caller sent, not byte by byte (2026-09-19, K1-6)', async () => {
    const { sql } = fakeSql();
    const { auth } = fakeAuth();
    // `tälé` as the byte string a header value arrives as: one code unit
    // per UTF-8 byte — which the message used to quote as `tã¤lã©`.
    const res = await door(sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY, { 'x-organization-slug': 't\u00c3\u00a4l\u00c3\u00a9' }),
    );
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string; code: string };
    expect(body.code).toBe('ORG_SLUG_INVALID');
    expect(body.error).toBe('Organization not found: tälé');
  });
});

/**
 * Every refusal of the organization a key names hands back the slugs the
 * key holder may send, under `data.organizations` — the regression under
 * test: only the 400 for a missing header carried them, so a key holder in
 * several organizations who mistyped a slug (404) or named a foreign one
 * (403) was told what was wrong but not what to send, and `GET /api/v1/me`
 * sits behind the same header.
 */
describe('/api/v1 door — a slug refusal lists the slugs the key holder may send', () => {
  const both = {
    organizations: [
      { slug: 'org-1', name: 'Org org-1' },
      { slug: 'org-2', name: 'Org org-2' },
    ],
  };

  it('lists them in the 404 for a mistyped slug', async () => {
    const { sql } = fakeSql(new Set(), {
      memberOf: new Set(['org-1', 'org-2']),
    });
    const { auth } = fakeAuth();
    const res = await door(sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY, { 'x-organization-slug': 'org-l' }),
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: 'Organization not found: org-l',
      code: 'ORG_SLUG_INVALID',
      data: both,
    });
  });

  it('lists them in the 404 for a header that cannot be a slug', async () => {
    const { sql } = fakeSql(new Set(), {
      memberOf: new Set(['org-1', 'org-2']),
    });
    const { auth } = fakeAuth();
    const res = await door(sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY, { 'x-organization-slug': 'Org 1' }),
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: 'Organization not found: org 1',
      code: 'ORG_SLUG_INVALID',
      data: both,
    });
  });

  it('lists them in the 403 for an organization the key holder is no member of', async () => {
    const { sql } = fakeSql(new Set(), {
      organizations: { other: { id: 'org-3', slug: 'other' } },
      memberOf: new Set(['org-1', 'org-2']),
    });
    const { auth } = fakeAuth();
    const res = await door(sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY, { 'x-organization-slug': 'other' }),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: 'Not a member of organization other',
      code: 'ORG_FORBIDDEN',
      data: both,
    });
  });

  it('lists what is left in the 403 for a membership removed while the door resolved it', async () => {
    const { sql } = fakeSql(new Set(), {
      organizations: { acme: { id: 'org-1', slug: 'acme' } },
      memberOf: new Set(['org-1', 'org-2']),
      revokeAfterFirstLookup: 'org-1',
    });
    const { auth } = fakeAuth();
    const res = await door(sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY, { 'x-organization-slug': 'acme' }),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: 'Not a member of organization "acme".',
      code: 'ORG_FORBIDDEN',
      data: { organizations: [{ slug: 'org-2', name: 'Org org-2' }] },
    });
  });

  it('answers an empty list in the 403 for a key holder with no membership', async () => {
    const { sql } = fakeSql(new Set(), { memberOf: new Set() });
    const { auth } = fakeAuth();
    const res = await door(sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: 'User has no organization memberships',
      code: 'ORG_FORBIDDEN',
      data: { organizations: [] },
    });
  });

  it('offers no slugless organization in the 404 for a sole membership without a slug', async () => {
    // A single membership resolves without the header; the organization it
    // resolves to has no slug to route by, so it is not a choice either.
    const { sql } = fakeSql(new Set(), {
      memberOf: new Set(['org-1']),
      slugless: new Set(['org-1']),
    });
    const { auth } = fakeAuth();
    const res = await door(sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY),
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: 'Organization slug not found',
      code: 'ORG_SLUG_INVALID',
      data: { organizations: [] },
    });
  });
});

describe('/api/v1 door — a key made with a password an admin set', () => {
  const SET_AT = Date.parse('2026-12-01T00:00:00Z');

  it('is refused while that password is pending [USER-R11]', async () => {
    const { sql } = fakeSql(new Set(), {
      adminSetAt: SET_AT,
      keyCreatedAt: new Date(SET_AT + 1),
    });
    const res = await door(sql, fakeAuth().auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      code: 'PASSWORD_CHANGE_REQUIRED',
      data: { reason: 'admin_set' },
    });
  });

  it('leaves a key made before the admin set it working [USER-R11]', async () => {
    const { sql } = fakeSql(new Set(), {
      adminSetAt: SET_AT,
      keyCreatedAt: new Date(SET_AT - 1),
    });
    const res = await door(sql, fakeAuth().auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY),
    );
    expect(res.status).toBe(200);
  });
});

/**
 * APIKEY-R11: an Owner or Admin can block a member's own keys in their
 * organization. The door refuses every one of them there, and there only:
 * the same key still opens the holder's other organizations, and opens this
 * one again once the block is lifted.
 */
describe('/api/v1 door — the personal keys of someone an organization blocked', () => {
  const orgs = {
    'org-1': { id: 'org-1', slug: 'org-1' },
    'org-2': { id: 'org-2', slug: 'org-2' },
    'org-3': { id: 'org-3', slug: 'org-3' },
  };

  it('refuses it in the organization that blocked it, listing where it still works [APIKEY-R11]', async () => {
    const { sql } = fakeSql(new Set(), {
      organizations: orgs,
      memberOf: new Set(['org-1', 'org-2', 'org-3']),
      blocked: new Set(['org-1|user-1', 'org-3|user-1', 'org-2|user-9']),
    });
    const { auth } = fakeAuth();
    const res = await door(sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY, { 'x-organization-slug': 'org-1' }),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error:
        'Organization "org-1" has blocked this API key; it works only in the organizations listed.',
      code: 'API_KEY_BLOCKED',
      data: { organizations: [{ slug: 'org-2', name: 'Org org-2' }] },
    });
  });

  it('lists only where the key works in every other refusal, never the organization that blocked it [APIKEY-R11]', async () => {
    // The key holder belongs to org-1 and org-2; the key is blocked in org-1.
    // Each refusal below must offer org-2 alone: a client that picks org-1
    // from a list would land straight on API_KEY_BLOCKED.
    const { sql } = fakeSql(new Set(), {
      organizations: orgs,
      memberOf: new Set(['org-1', 'org-2']),
      blocked: new Set(['org-1|user-1']),
    });
    const { auth } = fakeAuth();
    const app = door(sql, auth);
    app.post('/probe', (c) => c.json({ ok: true }));
    const onlyOrg2 = [{ slug: 'org-2', name: 'Org org-2' }];

    const missing = await app.request('http://localhost/probe', {
      method: 'POST',
      ...bearer(GOOD_KEY),
    });
    expect(await missing.json()).toMatchObject({
      code: 'ORG_SLUG_REQUIRED',
      data: { organizations: onlyOrg2 },
    });

    const unknown = await app.request(
      'http://localhost/probe',
      bearer(GOOD_KEY, { 'x-organization-slug': 'no-such-org' }),
    );
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({
      code: 'ORG_SLUG_INVALID',
      data: { organizations: onlyOrg2 },
    });

    const malformed = await app.request(
      'http://localhost/probe',
      bearer(GOOD_KEY, { 'x-organization-slug': 'Not A Slug!' }),
    );
    expect(malformed.status).toBe(404);
    expect(await malformed.json()).toMatchObject({
      code: 'ORG_SLUG_INVALID',
      data: { organizations: onlyOrg2 },
    });

    const foreign = await app.request(
      'http://localhost/probe',
      bearer(GOOD_KEY, { 'x-organization-slug': 'org-3' }),
    );
    expect(foreign.status).toBe(403);
    expect(await foreign.json()).toMatchObject({
      code: 'ORG_FORBIDDEN',
      data: { organizations: onlyOrg2 },
    });
  });

  it('lets the same key into the holder’s other organization [APIKEY-R11]', async () => {
    const { sql } = fakeSql(new Set(), {
      organizations: orgs,
      memberOf: new Set(['org-1', 'org-2']),
      blocked: new Set(['org-1|user-1']),
    });
    const { auth } = fakeAuth();
    const res = await door(sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY, { 'x-organization-slug': 'org-2' }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      userId: 'user-1',
      apiKeyId: 'key-1',
    });
  });

  it('lets it in again once the block is lifted [APIKEY-R11]', async () => {
    const blocked = new Set(['org-1|user-1']);
    const { sql } = fakeSql(new Set(), {
      organizations: orgs,
      memberOf: new Set(['org-1', 'org-2']),
      blocked,
    });
    const { auth } = fakeAuth();
    const app = door(sql, auth);
    const call = () =>
      app.request(
        'http://localhost/probe',
        bearer(GOOD_KEY, { 'x-organization-slug': 'org-1' }),
      );
    expect((await call()).status).toBe(403);
    blocked.delete('org-1|user-1');
    expect((await call()).status).toBe(200);
  });

  it('refuses it without a slug in the one organization its holder belongs to, listing none [APIKEY-R11]', async () => {
    const { sql } = fakeSql(new Set(), {
      organizations: orgs,
      memberOf: new Set(['org-1']),
      blocked: new Set(['org-1|user-1']),
    });
    const { auth } = fakeAuth();
    const res = await door(sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      code: 'API_KEY_BLOCKED',
      data: { organizations: [] },
    });
  });

  it('refuses it on the MCP endpoint before the server reads the request [APIKEY-R11]', async () => {
    const { sql, queries } = fakeSql(new Set(), {
      organizations: orgs,
      memberOf: new Set(['org-1', 'org-2']),
      blocked: new Set(['org-1|user-1']),
    });
    const { auth } = fakeAuth();
    const res = await door(sql, auth).request('http://localhost/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${GOOD_KEY}`,
        'x-organization-slug': 'org-1',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      code: 'API_KEY_BLOCKED',
      data: { organizations: [{ slug: 'org-2', name: 'Org org-2' }] },
    });
    // The door's own reads, and nothing the endpoint would ask.
    expect(
      queries.every(
        ({ text }) =>
          text.includes('rate_limits') ||
          text.includes('api_key_owners') ||
          text.includes('user_password_metadata') ||
          text.includes('api_key_org_blocks') ||
          text.includes('competence_records') ||
          text.includes('"member"') ||
          text.includes('"organization"'),
      ),
    ).toBe(true);
  });

  it('tells a key whose holder is no member here of the membership, not of a block [APIKEY-R11]', async () => {
    const { sql } = fakeSql(new Set(), {
      organizations: orgs,
      memberOf: new Set(['org-2']),
      blocked: new Set(['org-1|user-1']),
    });
    const { auth } = fakeAuth();
    const res = await door(sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY, { 'x-organization-slug': 'org-1' }),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'ORG_FORBIDDEN' });
  });

  it('never asks about a block for a key bound to an organization, which is ended instead [APIKEY-R11]', async () => {
    const { sql, queries } = fakeSql(new Set(), {
      memberOf: new Set(['org-1']),
      keyOwners: {
        'key-1': {
          apiKeyId: 'key-1',
          organizationId: 'org-1',
          kind: 'organization',
          keyUserId: 'user-1',
          principalUserId: 'user-1',
          teamId: null,
          projectId: null,
          role: 'editor',
          name: 'Sync key',
          createdBy: 'admin-1',
          createdAt: '1',
          revokedAt: null,
          revokedBy: null,
        },
      },
      // A row naming it, as no route writes one, changes nothing.
      blocked: new Set(['org-1|user-1']),
    });
    const { auth } = fakeAuth();
    const res = await door(sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY),
    );
    expect(res.status).toBe(200);
    expect(
      queries.some(({ text }) => text.includes('api_key_org_blocks')),
    ).toBe(false);
  });
});

/**
 * APIKEY-R14: a person's own key works in an organization only while its
 * holder may hold a key there: an Owner, Admin or Developer role there, or a
 * live key-using grant there. The regression under test: an Admin of one
 * organization used their key in another where they are a plain member no
 * Admin granted anything.
 */
describe('/api/v1 door — a personal key where its holder may not hold one', () => {
  const orgs = {
    'org-1': { id: 'org-1', slug: 'org-1' },
    'org-2': { id: 'org-2', slug: 'org-2' },
    'org-3': { id: 'org-3', slug: 'org-3' },
  };
  /** An Admin of org-1 and an ungranted member of org-2. */
  const adminInOne = {
    organizations: orgs,
    memberOf: new Set(['org-1', 'org-2']),
    seatRoles: { 'org-1': 'admin' },
    grantedIn: new Set<string>(),
  };
  const onlyOrg1 = [{ slug: 'org-1', name: 'Org org-1' }];
  const probe = (sql: Sql, slug?: string) =>
    door(sql, fakeAuth().auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY, slug ? { 'x-organization-slug': slug } : {}),
    );

  it('refuses an Admin of one organization in another where they are an ungranted member, listing where the key works [APIKEY-R14]', async () => {
    const { sql } = fakeSql(new Set(), adminInOne);
    const res = await probe(sql, 'org-2');
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error:
        'Organization "org-2" does not admit this API key: there, its holder needs the Owner, Admin or Developer role, or a competence an Admin grants for one: Call models over the API, Export notifications, or Act for another member. The key works only in the organizations listed.',
      code: 'API_KEY_NOT_ADMITTED',
      data: { organizations: onlyOrg1 },
    });
    expect((await probe(sql, 'org-1')).status).toBe(200);
  });

  it.each(['owner', 'admin', 'developer'])(
    'lets the key of a %s there in [APIKEY-R14]',
    async (role) => {
      const { sql } = fakeSql(new Set(), {
        ...adminInOne,
        seatRoles: { 'org-2': role },
      });
      expect((await probe(sql, 'org-2')).status).toBe(200);
    },
  );

  it('follows a grant from the next call: given it lets the key in, revoked it stops it [APIKEY-R14]', async () => {
    const grantedIn = new Set<string>();
    const { sql } = fakeSql(new Set(), { ...adminInOne, grantedIn });
    expect((await probe(sql, 'org-2')).status).toBe(403);
    grantedIn.add('org-2');
    expect((await probe(sql, 'org-2')).status).toBe(200);
    grantedIn.delete('org-2');
    expect((await probe(sql, 'org-2')).status).toBe(403);
  });

  it('refuses it without a slug in the one organization its holder belongs to, listing none [APIKEY-R14]', async () => {
    const { sql } = fakeSql(new Set(), {
      memberOf: new Set(['org-1']),
      grantedIn: new Set(),
    });
    const res = await probe(sql);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      code: 'API_KEY_NOT_ADMITTED',
      data: { organizations: [] },
    });
  });

  it('lists only where the key works in every other refusal [APIKEY-R14]', async () => {
    const { sql } = fakeSql(new Set(), adminInOne);
    for (const [slug, code] of [
      [undefined, 'ORG_SLUG_REQUIRED'],
      ['no-such-org', 'ORG_SLUG_INVALID'],
      ['Not A Slug!', 'ORG_SLUG_INVALID'],
      ['org-3', 'ORG_FORBIDDEN'],
    ] as const) {
      const res = await probe(sql, slug);
      expect(await res.json()).toMatchObject({
        code,
        data: { organizations: onlyOrg1 },
      });
    }
  });

  it('says so when a multi-organization key works in none of them [APIKEY-R14]', async () => {
    const { sql } = fakeSql(new Set(), { ...adminInOne, seatRoles: {} });
    const res = await probe(sql);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error:
        'Send X-Organization-Slug: the key holder belongs to 2 organizations, and this key works in none of them',
      code: 'ORG_SLUG_REQUIRED',
      data: { organizations: [] },
    });
  });

  it('answers the block first for a key that is both blocked and not admitted [APIKEY-R14]', async () => {
    const { sql } = fakeSql(new Set(), {
      ...adminInOne,
      blocked: new Set(['org-2|user-1']),
    });
    const res = await probe(sql, 'org-2');
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      code: 'API_KEY_BLOCKED',
      data: { organizations: onlyOrg1 },
    });
  });

  it('refuses it on the MCP endpoint too [APIKEY-R14]', async () => {
    const { sql } = fakeSql(new Set(), adminInOne);
    const res = await door(sql, fakeAuth().auth).request(
      'http://localhost/mcp',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${GOOD_KEY}`,
          'x-organization-slug': 'org-2',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      },
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      code: 'API_KEY_NOT_ADMITTED',
      data: { organizations: onlyOrg1 },
    });
  });
});

/**
 * Every non-2xx on this door is the documented flat JSON envelope — the
 * 500 an escaped error answers included. The app-level handler's text/plain
 * `Internal Server Error` broke every client that read the body as JSON,
 * and carried no handle the caller could quote back.
 */
describe('/api/v1 door — escaped errors and response hygiene', () => {
  it('answers a thrown error as a JSON 500 carrying the request id', async () => {
    const { sql } = fakeSql();
    const { auth } = fakeAuth();
    const app = door(sql, auth);
    app.use(async (c, next) => {
      c.set('requestId', 'req-123');
      await next();
    });
    app.get('/boom', () => {
      throw new Error('driver exploded');
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await app.request('http://localhost/boom', bearer(GOOD_KEY));
      expect(res.status).toBe(500);
      expect(res.headers.get('content-type')).toContain('application/json');
      expect(await res.json()).toEqual({
        error: 'Internal Server Error',
        code: 'INTERNAL_ERROR',
        requestId: 'req-123',
      });
      expect(errors).toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  it('answers a caller that hung up mid-body with an unread 499, unreported', async () => {
    // Node's own abort of a body read, with the signal the adapter aborts
    // as the socket closes; a closed tab mid-upload used to be a reported
    // 500.
    const { sql } = fakeSql();
    const { auth } = fakeAuth();
    const app = door(sql, auth);
    app.post('/upload', () => {
      throw Object.assign(new Error('aborted'), { code: 'ECONNRESET' });
    });
    const gone = new AbortController();
    gone.abort('Error: aborted');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    try {
      const res = await app.request(
        new Request('http://localhost/upload', {
          method: 'POST',
          ...bearer(GOOD_KEY),
          signal: gone.signal,
        }),
      );
      expect(res.status).toBe(499);
      expect(await res.text()).toBe('');
      expect(errors).not.toHaveBeenCalled();
      expect(debug).toHaveBeenCalledWith(
        '[backend] client closed the request — 499 for POST /upload',
      );
    } finally {
      errors.mockRestore();
      debug.mockRestore();
    }
  });

  it('still reports the same error while the caller is there — an outbound read cut short', async () => {
    const { sql } = fakeSql();
    const { auth } = fakeAuth();
    const app = door(sql, auth);
    app.get('/download', () => {
      throw Object.assign(new Error('aborted'), { code: 'ECONNRESET' });
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await app.request(
        'http://localhost/download',
        bearer(GOOD_KEY),
      );
      expect(res.status).toBe(500);
      expect(await res.json()).toMatchObject({ code: 'INTERNAL_ERROR' });
      expect(errors).toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  it('turns a thrown HTTPException into the envelope with its own status', async () => {
    const { sql } = fakeSql();
    const { auth } = fakeAuth();
    const app = door(sql, auth);
    app.get('/huge', () => {
      throw new HTTPException(413, { message: 'Payload Too Large' });
    });
    const res = await app.request('http://localhost/huge', bearer(GOOD_KEY));
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      error: 'Payload Too Large',
      code: 'BODY_TOO_LARGE',
    });
  });

  it('marks every response uncacheable unless the route chose a directive', async () => {
    const { sql } = fakeSql();
    const { auth } = fakeAuth();
    const app = door(sql, auth);
    app.get('/blob', (c) =>
      c.body('bytes', 200, { 'cache-control': 'private, no-store' }),
    );
    const probe = await app.request('http://localhost/probe', bearer(GOOD_KEY));
    expect(probe.headers.get('cache-control')).toBe('no-store');
    const refused = await app.request('http://localhost/probe');
    expect(refused.status).toBe(401);
    expect(refused.headers.get('cache-control')).toBe('no-store');
    const blob = await app.request('http://localhost/blob', bearer(GOOD_KEY));
    expect(blob.headers.get('cache-control')).toBe('private, no-store');
  });
});

/**
 * A database restart is neither a bad key nor a defect. The door answers the
 * retryable 503 `DATABASE_UNAVAILABLE` with `Retry-After`, unreported, where
 * a key lookup the database could not serve read as an invalid key (401 —
 * "stop using this key") and an escaped outage as a reported 500. A knowledge
 * database's outage answers its own `KNOWLEDGE_DATABASE_UNAVAILABLE`.
 */
describe('/api/v1 door — an unavailable database', () => {
  it('answers a key lookup the database could not serve with a 503, not a 401', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { sql, charges } = fakeSql();
    // Better Auth's pool is node-postgres: a refused socket, nothing more.
    const refused = Object.assign(
      new Error('connect ECONNREFUSED 10.0.0.5:5432'),
      { code: 'ECONNREFUSED' },
    );
    const { auth } = fakeAuth(refused);
    try {
      const res = await door(sql, auth).request(
        'http://localhost/probe',
        bearer(GOOD_KEY),
      );
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('5');
      expect(await res.json()).toMatchObject({ code: 'DATABASE_UNAVAILABLE' });
      // Nobody's source address is charged a failed authentication.
      expect(charges).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it('answers an escaped outage with an unreported 503 that carries the request id', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { sql } = fakeSql();
    const { auth } = fakeAuth();
    const app = door(sql, auth);
    app.use(async (c, next) => {
      c.set('requestId', 'req-503');
      await next();
    });
    app.get('/restart', () => {
      throw Object.assign(
        new Error('terminating connection due to administrator command'),
        { code: '57P01' },
      );
    });
    try {
      const res = await app.request(
        'http://localhost/restart',
        bearer(GOOD_KEY),
      );
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('5');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.json()).toEqual({
        error:
          'The platform’s database is not answering right now — it may be restarting; retry with backoff',
        code: 'DATABASE_UNAVAILABLE',
        requestId: 'req-503',
      });
      // `reportRequestError` logs every report it makes; none was made.
      expect(errors).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        '[backend] database unavailable — 503 for GET /restart: 57P01 terminating connection due to administrator command',
      );
    } finally {
      warn.mockRestore();
      errors.mockRestore();
    }
  });

  it('answers a knowledge database’s outage with its own code, and its refused password with a reported 500', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { sql } = fakeSql();
    const { auth } = fakeAuth();
    const app = door(sql, auth);
    app.use(async (c, next) => {
      c.set('requestId', 'req-kdb');
      await next();
    });
    // What an organization's own knowledge pool rejects a query with.
    app.post('/own-database', () => {
      const refused = Object.assign(
        new Error('connect ECONNREFUSED 10.0.0.9:5432'),
        { code: 'ECONNREFUSED' },
      );
      markKnowledgeDatabaseError(refused, 'organization');
      throw refused;
    });
    app.post('/own-database/password', () => {
      const rejected = Object.assign(
        new Error('password authentication failed for user "tale"'),
        { code: '28P01' },
      );
      markKnowledgeDatabaseError(rejected, 'organization');
      throw rejected;
    });
    try {
      const res = await app.request('http://localhost/own-database', {
        method: 'POST',
        ...bearer(GOOD_KEY),
      });
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('5');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.json()).toEqual({
        error:
          'The knowledge database is not answering right now; retry with backoff',
        code: 'KNOWLEDGE_DATABASE_UNAVAILABLE',
        requestId: 'req-kdb',
      });
      expect(errors).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        '[backend] knowledge database unavailable (organization) — 503 for POST /own-database: connect ECONNREFUSED 10.0.0.9:5432',
      );

      // Waiting fixes no password: the operator must act on a report.
      const password = await app.request(
        'http://localhost/own-database/password',
        { method: 'POST', ...bearer(GOOD_KEY) },
      );
      expect(password.status).toBe(500);
      expect(await password.json()).toEqual({
        error: 'Internal Server Error',
        code: 'INTERNAL_ERROR',
        requestId: 'req-kdb',
      });
      expect(errors).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      errors.mockRestore();
    }
  });
});

/**
 * A write that kept losing to concurrent writers is not a defect of the
 * request: eight reruns of its serializable transaction ran out. The door
 * answers a retryable 503 in its flat envelope, with the generic code a
 * client falls back to the status for, where it was a 500.
 */
describe('/api/v1 door — a write that lost to concurrent writers', () => {
  it('answers a retryable 503 with the request id, and logs one line, not a stack', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { sql } = fakeSql();
    const { auth } = fakeAuth();
    const app = door(sql, auth);
    app.use(async (c, next) => {
      c.set('requestId', 'req-conflict');
      await next();
    });
    app.post('/tasks', () => {
      throw Object.assign(new Error('could not serialize access'), {
        code: '40001',
      });
    });
    try {
      const res = await app.request('http://localhost/tasks', {
        method: 'POST',
        ...bearer(GOOD_KEY),
      });

      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('1');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.json()).toEqual({
        error:
          'Other changes were being written at the same moment and this one could not be applied; retry',
        code: 'HTTP_ERROR',
        requestId: 'req-conflict',
      });
      expect(errors).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(
          '[backend] write conflict — 503 for POST /tasks',
        ),
      );
    } finally {
      warn.mockRestore();
      errors.mockRestore();
    }
  });
});

/** F-B-32: exercise the verified door AND the persisted-row writer, not a
 * mock of either attribution boundary. The transaction only stands in for
 * the chain head and captures the INSERT values. */
describe('/api/v1 door — key-made audit rows [AUDIT-R7]', () => {
  function auditTransaction() {
    const inserts: unknown[][] = [];
    const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join('?').replace(/\s+/g, ' ').trim();
      if (text.includes('FOR UPDATE')) {
        return Promise.resolve([{ lastHash: '', lastTs: 0 }]);
      }
      if (text.includes('INSERT INTO app.audit_logs')) {
        inserts.push(values);
        return Promise.resolve([{ id: 'audit-1' }]);
      }
      return Promise.resolve([]);
    };
    tag.json = (value: unknown) => value;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- recording transaction double
    return { tx: tag as unknown as TransactionSql, inserts };
  }

  function auditDoor(sql: Sql, auth: Auth, tx: TransactionSql) {
    const app = createRestV1Routes({ sql, auth });
    app.post('/audit-probe', async (ctx) => {
      for (const status of ['success', 'failure', 'denied'] as const) {
        await createAuditLog(tx, {
          organizationId: ctx.get('organizationId'),
          actorId: ctx.get('userId'),
          actorEmail: ctx.get('userEmail'),
          actorRole: ctx.get('role'),
          actorType: 'user',
          action: 'skill.updated',
          category: 'skill',
          resourceType: 'skill',
          resourceId: 'sample',
          status,
          metadata: { etag: 'tag-1', apiKeyId: 'spoof' },
        });
      }
      return ctx.json({ subject: ctx.get('userId'), role: ctx.get('role') });
    });
    return app;
  }

  it('records the admin maker and verified key, keeping the member as subject on every status', async () => {
    const { sql } = fakeSql(new Set(), {
      keyOwners: {
        'key-1': {
          apiKeyId: 'key-1',
          organizationId: 'org-1',
          kind: 'member',
          keyUserId: 'user-1',
          principalUserId: 'mia',
          teamId: null,
          projectId: null,
          role: null,
          name: 'Member key',
          createdBy: 'admin-1',
          createdAt: '1',
          revokedAt: null,
          revokedBy: null,
        },
      },
      roles: { 'admin-1': 'admin' },
    });
    const { auth } = fakeAuth();
    const { tx, inserts } = auditTransaction();
    const response = await runInRequestChannel(
      {
        via: 'mcp',
        tool: 'audit-probe',
        apiKeyId: 'key-1',
        requestId: 'req-channel',
      },
      async () =>
        auditDoor(sql, auth, tx).request('http://localhost/audit-probe', {
          method: 'POST',
          ...bearer(GOOD_KEY),
        }),
    );
    expect(response.status).toBe(200);
    // Audit attribution must never lend the admin's authority to the write.
    expect(await response.json()).toEqual({ subject: 'mia', role: 'member' });
    expect(inserts).toHaveLength(3);
    for (const values of inserts) {
      expect(values.slice(0, 6)).toEqual([
        'org-1',
        'admin-1',
        null,
        null,
        null,
        'api',
      ]);
      expect(values[22]).toEqual({
        via: 'mcp',
        tool: 'audit-probe',
        etag: 'tag-1',
        apiKeyId: 'key-1',
        keyAttribution: {
          makerUserId: 'admin-1',
          subjectUserId: 'mia',
          eventActorId: 'mia',
        },
      });
      expect(values).toContain('req-channel');
      expect(JSON.stringify(values)).not.toContain(GOOD_KEY);
    }
    expect(inserts.map((values) => values[20])).toEqual([
      'success',
      'failure',
      'denied',
    ]);
  });

  it('retains the actual key id for a member’s own key, whose maker is also its subject', async () => {
    const { sql } = fakeSql();
    const { auth } = fakeAuth();
    const { tx, inserts } = auditTransaction();
    const response = await auditDoor(sql, auth, tx).request(
      'http://localhost/audit-probe',
      { method: 'POST', ...bearer(GOOD_KEY) },
    );
    expect(response.status).toBe(200);
    expect(inserts[0]?.slice(0, 6)).toEqual([
      'org-1',
      'user-1',
      null,
      null,
      null,
      'api',
    ]);
    expect(inserts[0]?.[22]).toMatchObject({
      apiKeyId: 'key-1',
      keyAttribution: {
        makerUserId: 'user-1',
        subjectUserId: 'user-1',
      },
    });
  });

  it('keeps a non-key session write’s actor and metadata intact', async () => {
    const { tx, inserts } = auditTransaction();
    const app = new Hono();
    app.post('/session-write', async (ctx) => {
      await createAuditLog(tx, {
        organizationId: 'org-1',
        actorId: 'mia',
        actorEmail: 'mia@example.com',
        actorRole: 'member',
        actorType: 'user',
        action: 'skill.updated',
        category: 'skill',
        resourceType: 'skill',
        status: 'success',
        metadata: { via: 'app' },
      });
      return ctx.body(null, 204);
    });
    const response = await app.request('/session-write', { method: 'POST' });
    expect(response.status).toBe(204);
    expect(inserts[0]?.slice(0, 6)).toEqual([
      'org-1',
      'mia',
      'mia@example.com',
      null,
      'member',
      'user',
    ]);
    expect(inserts[0]?.[22]).toEqual({ via: 'app' });
  });
});

/**
 * A write takes no query parameters on this door — except on the model
 * endpoints, whose vendor SDKs add their own (`POST /v1/messages?beta=true`
 * from an Anthropic SDK): the door reads none there and relays none.
 */
describe('/api/v1 door — query parameters on writes', () => {
  function writeDoor(sql: Sql, auth: Auth) {
    const app = createRestV1Routes({ sql, auth });
    app.post('/anthropic/probe', (c) => c.json({ ok: true }));
    app.post('/openai/probe', (c) => c.json({ ok: true }));
    app.post('/probe', (c) => c.json({ ok: true }));
    return app;
  }

  it('refuses a query on an ordinary write', async () => {
    const { sql } = fakeSql();
    const { auth } = fakeAuth();
    const res = await writeDoor(sql, auth).request(
      'http://localhost/probe?beta=true',
      { method: 'POST', ...bearer(GOOD_KEY) },
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_QUERY' });
  });

  it.each(['/anthropic/probe?beta=true', '/openai/probe?api-version=1'])(
    'lets the vendor wire’s own query through on %s',
    async (path) => {
      const { sql } = fakeSql();
      const { auth } = fakeAuth();
      const res = await writeDoor(sql, auth).request(
        `http://localhost${path}`,
        {
          method: 'POST',
          ...bearer(GOOD_KEY),
        },
      );
      expect(res.status).toBe(200);
    },
  );
});

/**
 * A key an Owner or Admin bound to ONE organization — made for a member, or
 * a team's, a project's or the organization's own — works there alone,
 * with no `X-Organization-Slug` needed, and with the role its binding
 * gives it. A project's key reaches its own project and nothing else.
 */
describe('/api/v1 door — a key bound to one organization', () => {
  function binding(
    kind: 'member' | 'team' | 'project' | 'organization',
    extra: Record<string, unknown> = {},
  ) {
    return {
      apiKeyId: 'key-1',
      organizationId: 'org-1',
      kind,
      // The session the plugin verified is the key's own identity.
      keyUserId: 'user-1',
      principalUserId: kind === 'member' ? 'mia' : 'user-1',
      teamId: kind === 'team' ? 'team-1' : null,
      projectId: kind === 'project' ? 'project-1' : null,
      role: kind === 'member' ? null : 'editor',
      name: 'Sync key',
      createdBy: 'admin-1',
      createdAt: '1',
      revokedAt: null,
      revokedBy: null,
      ...extra,
    };
  }
  function boundDoor(sql: Sql, auth: Auth) {
    const app = createRestV1Routes({ sql, auth });
    const probe = (c: Context<RestEnv>) =>
      c.json({
        organizationId: c.get('organizationId'),
        orgSlug: c.get('orgSlug'),
        role: c.get('role'),
        userEmail: c.get('userEmail'),
        owner: c.get('apiKeyOwner')?.kind ?? null,
      });
    // Paths no route of the door serves, so the probe answers whatever the
    // door let through; which real routes a project's key reaches is
    // `api-key-scope.test.ts`'s matrix.
    app.get('/probe', probe);
    app.get('/projects/:projectId/probe', probe);
    return app;
  }

  it('works in its organization with no slug header, acting with the role it was made with [APIKEY-R5]', async () => {
    const { sql } = fakeSql(new Set(), {
      // Were the person's memberships read, two would ask for a slug.
      memberOf: new Set(['org-1', 'org-2']),
      keyOwners: { 'key-1': binding('organization') },
    });
    const { auth } = fakeAuth();
    const res = await boundDoor(sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      organizationId: 'org-1',
      orgSlug: 'acme',
      role: 'editor',
      // A key that is not a person has no address of its own.
      userEmail: '',
      owner: 'organization',
    });
  });

  it('refuses a slug header naming another organization, listing its own [APIKEY-R5]', async () => {
    const { sql } = fakeSql(new Set(), {
      memberOf: new Set(['org-1', 'org-2']),
      keyOwners: { 'key-1': binding('team') },
    });
    const { auth } = fakeAuth();
    const res = await boundDoor(sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY, { 'x-organization-slug': 'org-2' }),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: 'This key works only in organization "acme".',
      code: 'ORG_FORBIDDEN',
      data: { organizations: [{ slug: 'acme', name: 'Acme' }] },
    });
    // Its own slug, in any case, is accepted.
    const own = await boundDoor(sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY, { 'x-organization-slug': 'ACME' }),
    );
    expect(own.status).toBe(200);
  });

  it('acts as the member with their live role, and stops once they left [APIKEY-R2]', async () => {
    const { auth } = fakeAuth();
    const staying = fakeSql(new Set(), {
      keyOwners: { 'key-1': binding('member') },
      roles: { 'admin-1': 'admin' },
      // An Admin's making it is its admission: Mia needs no grant.
      grantedIn: new Set(),
    });
    const res = await boundDoor(staying.sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      role: 'member',
      // The member, not the identity the key authenticated as.
      userEmail: 'mia@example.com',
      owner: 'member',
    });

    const gone = fakeSql(new Set(), {
      memberOf: new Set(['org-2']),
      keyOwners: { 'key-1': binding('member') },
      roles: { 'admin-1': 'admin' },
    });
    const refused = await boundDoor(gone.sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY),
    );
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'ORG_FORBIDDEN' });
  });

  it('acts as the member who made the key for themselves, with no maker above them [APIKEY-R13]', async () => {
    const { auth } = fakeAuth();
    // Nobody in the organization outranks Mia: were a maker asked about,
    // she would be no Owner or Admin above herself.
    const own = fakeSql(new Set(), {
      keyOwners: { 'key-1': binding('member', { createdBy: 'mia' }) },
    });
    const res = await boundDoor(own.sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      organizationId: 'org-1',
      orgSlug: 'acme',
      role: 'member',
      userEmail: 'mia@example.com',
      owner: 'member',
    });

    // The right to hold a key is asked of her on every call (APIKEY-R14).
    const ungranted = fakeSql(new Set(), {
      keyOwners: { 'key-1': binding('member', { createdBy: 'mia' }) },
      grantedIn: new Set(),
    });
    const notAdmitted = await boundDoor(ungranted.sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY),
    );
    expect(notAdmitted.status).toBe(403);
    expect(await notAdmitted.json()).toMatchObject({
      code: 'API_KEY_NOT_ADMITTED',
      data: { organizations: [] },
    });

    const gone = fakeSql(new Set(), {
      memberOf: new Set(['org-2']),
      keyOwners: { 'key-1': binding('member', { createdBy: 'mia' }) },
    });
    const refused = await boundDoor(gone.sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY),
    );
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'ORG_FORBIDDEN' });
  });

  it('charges a key the member made for themselves to the member, and a key made for them to the key [APIKEY-R13]', async () => {
    const { auth } = fakeAuth();
    // Mia made it herself after a sign-in that covers one organization: it
    // shares her budget, so making more such keys buys no more requests.
    const own = fakeSql(new Set(), {
      keyOwners: { 'key-1': binding('member', { createdBy: 'mia' }) },
    });
    await boundDoor(own.sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY),
    );
    expect(own.charges).toEqual([{ name: 'rest:api', key: 'user:mia' }]);

    // An Admin made it for her: it has a budget of its own.
    const made = fakeSql(new Set(), {
      keyOwners: { 'key-1': binding('member') },
    });
    await boundDoor(made.sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY),
    );
    expect(made.charges).toEqual([{ name: 'rest:api', key: 'user:user-1' }]);
  });

  it('answers 401 for a binding that was revoked [APIKEY-R7]', async () => {
    const { sql } = fakeSql(new Set(), {
      keyOwners: { 'key-1': binding('team', { revokedAt: '5' }) },
    });
    const { auth } = fakeAuth();
    const res = await boundDoor(sql, auth).request(
      'http://localhost/probe',
      bearer(GOOD_KEY),
    );
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe(
      'Bearer error="invalid_token"',
    );
  });

  it('lets a project’s key reach its own project and nothing else [APIKEY-R6]', async () => {
    const { sql } = fakeSql(new Set(), {
      keyOwners: { 'key-1': binding('project') },
    });
    const { auth } = fakeAuth();
    const app = boundDoor(sql, auth);
    const get = (path: string) =>
      app.request(`http://localhost${path}`, bearer(GOOD_KEY));
    expect((await get('/projects/project-1/probe')).status).toBe(200);
    for (const path of ['/probe', '/projects/project-2/probe']) {
      const res = await get(path);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({
        error: 'This key belongs to one project and reaches only that project.',
        code: 'API_KEY_SCOPE_FORBIDDEN',
      });
    }
  });
});
