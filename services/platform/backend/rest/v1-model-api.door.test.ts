// @vitest-environment node

/**
 * The REST door in front of the model endpoints, wired as the app wires it:
 * the key holder's Bearer key (a revoked or expired key is no key), the
 * organization header a multi-organization key must send, a person's own
 * key the organization blocked or does not admit, and the refused `x-api-key` — each answered
 * in the wire's own error shape, so an OpenAI or Anthropic SDK reads the
 * refusal where it looks for one.
 */

import { Hono } from 'hono';
import type { Sql } from 'postgres';
import { describe, expect, it, vi } from 'vitest';

import type { Auth } from '../auth/auth.ts';
import {
  modelApiKeyHeaderHint,
  modelApiWireErrors,
} from '../domains/model_api/wire-errors.ts';
import { apiKeyHeaderGuard, restDoorHeaders } from '../lib/http-hygiene.ts';
import { mountRestV1Routes } from './v1.ts';

vi.mock('../auth/auth.ts', () => ({
  API_KEY_RATE_LIMIT: { enabled: false, timeWindow: 60_000, maxRequests: 100 },
  loadTrustedProxies: () => Promise.resolve(['loopback', 'uniquelocal']),
}));

const GOOD_KEY = 'tale_good';
const MULTI_ORG_KEY = 'tale_multi';
/** The own key of user-4, whom org-1 blocked (APIKEY-R11). */
const BLOCKED_KEY = 'tale_blocked';
/** user-3's own key: a plain member of org-1 with no grant (APIKEY-R14). */
const UNADMITTED_KEY = 'tale_unadmitted';

/** Membership answers for the door: user-1 is in org-1; user-2 in two;
 * user-3 is a plain member of org-1; user-4 is blocked there. */
function fakeSql(): Sql {
  const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
    // `sql(list)` builds a fragment; the fake hands the list back as is.
    if (!('raw' in strings)) return strings;
    const text = strings.join('$?').replace(/\s+/g, ' ').trim();
    if (text.includes('app.user_password_metadata')) {
      return Promise.resolve([
        {
          hasCredential: true,
          passwordChangedAt: null,
          forceChangeOnNextLogin: false,
        },
      ]);
    }
    if (text.includes('INSERT INTO app.rate_limits')) {
      return Promise.resolve([{ value: '1' }]);
    }
    if (text.includes('FROM app.rate_limits')) {
      return Promise.resolve([{ value: '0', ts: String(Date.now()) }]);
    }
    if (text.startsWith('SELECT 1 AS one FROM app.api_key_holder_org_blocks')) {
      const [organizationId, holder] = values;
      return Promise.resolve(
        organizationId === 'org-1' && holder === 'user-4' ? [{ one: 1 }] : [],
      );
    }
    if (text.startsWith('SELECT o."slug" FROM "organization" o')) {
      return Promise.resolve(values[0] === 'user-4' ? [{ slug: 'org-1' }] : []);
    }
    const user = values.find(
      (value) => value === 'user-1' || value === 'user-2',
    );
    const orgs = user === 'user-2' ? ['org-1', 'org-2'] : ['org-1'];
    const role = values.includes('user-3') ? 'member' : 'developer';
    if (text.includes('FROM "member" m JOIN "organization" o')) {
      return Promise.resolve(
        orgs.map((organizationId) => ({
          organizationId,
          role,
          name: organizationId,
          slug: organizationId,
        })),
      );
    }
    if (text.includes('FROM "organization" WHERE "id"')) {
      return Promise.resolve([{ slug: 'org-1' }]);
    }
    if (text.includes('FROM "member" WHERE "organizationId"')) {
      return Promise.resolve([
        {
          id: 'm-1',
          organizationId: 'org-1',
          userId: 'user-1',
          role,
        },
      ]);
    }
    if (text.includes('FROM "member" WHERE "userId"')) {
      return Promise.resolve(
        orgs.map((organizationId) => ({ organizationId, role })),
      );
    }
    return Promise.resolve([]);
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
  return tag as unknown as Sql;
}

/** A revoked or expired key verifies as no session. */
function fakeAuth(): Auth {
  const getSession = vi.fn(({ headers }: { headers: Headers }) => {
    const key = headers.get('x-api-key');
    if (key === GOOD_KEY) {
      return Promise.resolve({
        user: { id: 'user-1', email: 'dev@example.com' },
        session: { id: 'key-1' },
      });
    }
    if (key === MULTI_ORG_KEY) {
      return Promise.resolve({
        user: { id: 'user-2', email: 'multi@example.com' },
        session: { id: 'key-2' },
      });
    }
    if (key === BLOCKED_KEY) {
      return Promise.resolve({
        user: { id: 'user-4', email: 'blocked@example.com' },
        session: { id: 'key-4' },
      });
    }
    if (key === UNADMITTED_KEY) {
      return Promise.resolve({
        user: { id: 'user-3', email: 'member@example.com' },
        session: { id: 'key-3' },
      });
    }
    return Promise.resolve(null);
  });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
  return { api: { getSession } } as unknown as Auth;
}

/** The app's own wiring of the door (app.ts). */
function app() {
  const root = new Hono();
  root.use('/api/v1/*', restDoorHeaders());
  root.use('/api/v1/openai/*', modelApiWireErrors());
  root.use('/api/v1/anthropic/*', modelApiWireErrors());
  root.use(
    apiKeyHeaderGuard(['x-api-key'], { hintFor: modelApiKeyHeaderHint }),
  );
  mountRestV1Routes(root, { sql: fakeSql(), auth: fakeAuth() });
  return root;
}

describe('the REST door in front of the model endpoints', () => {
  it('refuses a missing key in the OpenAI shape, with the Bearer challenge', async () => {
    const res = await app().request('http://localhost/api/v1/openai/models');
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer');
    expect(res.headers.get('x-tale-api-version')).not.toBeNull();
    expect(await res.json()).toEqual({
      error: {
        message: 'Missing or invalid Authorization header',
        type: 'authentication_error',
        param: null,
        code: 'UNAUTHORIZED',
      },
    });
  });

  it('refuses a revoked or expired key in the Anthropic shape', async () => {
    const res = await app().request(
      'http://localhost/api/v1/anthropic/v1/messages',
      {
        method: 'POST',
        headers: { authorization: 'Bearer tale_revoked' },
        body: '{}',
      },
    );
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe(
      'Bearer error="invalid_token"',
    );
    expect(await res.json()).toEqual({
      type: 'error',
      error: {
        type: 'authentication_error',
        message: 'Invalid API key',
        code: 'UNAUTHORIZED',
      },
    });
  });

  it('asks a multi-organization key for its organization, in the wire’s shape', async () => {
    const res = await app().request(
      'http://localhost/api/v1/openai/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${MULTI_ORG_KEY}` },
        body: '{}',
      },
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: { type: 'invalid_request_error', code: 'ORG_SLUG_REQUIRED' },
    });
  });

  it('refuses a person’s own key the organization blocked, in either wire’s shape [APIKEY-R11]', async () => {
    const openai = await app().request(
      'http://localhost/api/v1/openai/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${BLOCKED_KEY}` },
        body: '{}',
      },
    );
    expect(openai.status).toBe(403);
    expect(await openai.json()).toEqual({
      error: {
        message:
          'Organization "org-1" has blocked this API key; it works only in the organizations listed.',
        type: 'permission_error',
        param: null,
        code: 'API_KEY_BLOCKED',
      },
    });

    const anthropic = await app().request(
      'http://localhost/api/v1/anthropic/v1/messages',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${BLOCKED_KEY}` },
        body: '{}',
      },
    );
    expect(anthropic.status).toBe(403);
    expect(await anthropic.json()).toMatchObject({
      type: 'error',
      error: { type: 'permission_error', code: 'API_KEY_BLOCKED' },
    });

    // The key of someone no block names passes the door: what it gets is
    // the model route's own answer.
    const models = await app().request(
      'http://localhost/api/v1/openai/models',
      { headers: { authorization: `Bearer ${GOOD_KEY}` } },
    );
    expect(models.status).not.toBe(401);
    const passed = (await models.json()) as { error?: { code?: string } };
    expect(passed.error?.code).not.toBe('API_KEY_BLOCKED');
  });

  it('refuses a person’s own key where they may hold none, in either wire’s shape [APIKEY-R14]', async () => {
    const call = (path: string) =>
      app().request(`http://localhost/api/v1/${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${UNADMITTED_KEY}` },
        body: '{}',
      });
    const openai = await call('openai/chat/completions');
    expect(openai.status).toBe(403);
    expect(await openai.json()).toEqual({
      error: {
        message: expect.stringContaining(
          'Organization "org-1" does not admit this API key',
        ) as string,
        type: 'permission_error',
        param: null,
        code: 'API_KEY_NOT_ADMITTED',
      },
    });
    const anthropic = await call('anthropic/v1/messages');
    expect(anthropic.status).toBe(403);
    expect(await anthropic.json()).toMatchObject({
      type: 'error',
      error: { type: 'permission_error', code: 'API_KEY_NOT_ADMITTED' },
    });
  });

  it('refuses x-api-key on the Anthropic endpoint, naming the auth token to use', async () => {
    const res = await app().request(
      'http://localhost/api/v1/anthropic/v1/messages',
      {
        method: 'POST',
        headers: { 'x-api-key': GOOD_KEY },
        body: '{}',
      },
    );
    expect(res.status).toBe(401);
    const body = (await res.json()) as {
      error: { message: string; code: string };
    };
    expect(body.error.code).toBe('UNAUTHORIZED');
    expect(body.error.message).toContain('ANTHROPIC_AUTH_TOKEN');
  });

  it('answers a path the wire does not serve in its shape', async () => {
    const res = await app().request(
      'http://localhost/api/v1/anthropic/v1/messages/count_tokens',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${GOOD_KEY}` },
        body: '{}',
      },
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      type: 'error',
      error: {
        type: 'not_found_error',
        message: 'Not found',
        code: 'NOT_FOUND',
      },
    });
  });
});
