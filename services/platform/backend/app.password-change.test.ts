// @vitest-environment node

import type { Sql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from './app.ts';
import type { Auth } from './auth/auth.ts';

/**
 * Every door that reads the session cookie, on the real app, refuses a
 * person who must change their password first (tale#5398). The screen used to
 * be the browser's alone: the same cookie worked everywhere else.
 */

const COOKIE = { cookie: 'tale.session=good' };
const handler = vi.fn(() => Promise.resolve(Response.json({ reached: true })));
const pendingPasswordChange = vi.fn();

function app() {
  const tag = (strings: TemplateStringsArray) => {
    const text = strings.join('?');
    if (text.includes('INSERT INTO app.rate_limits')) {
      return Promise.resolve([{ value: '1' }]);
    }
    if (text.includes('FROM app.rate_limits')) {
      return Promise.resolve([{ value: '0', ts: String(Date.now()) }]);
    }
    return Promise.resolve([]);
  };
  const sql = Object.assign(tag, {
    unsafe: (text: string) => text,
    begin: (first: unknown, second?: unknown) => {
      const run = typeof first === 'function' ? first : second;
      return typeof run === 'function' ? run(sql) : undefined;
    },
  });
  const auth = {
    api: {
      getSession: ({ headers }: { headers: Headers }) =>
        Promise.resolve(
          headers.get('cookie') === COOKIE.cookie
            ? {
                user: { id: 'user-1', email: 'u@example.com', name: 'U' },
                session: { id: 's-1', activeOrganizationId: 'org-1' },
              }
            : null,
        ),
    },
    options: { baseURL: 'http://localhost' },
    handler,
    resolveSessionAuthority: async (session: unknown) => session,
    pendingPasswordChange,
  };
  return createApp({
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
    sql: sql as unknown as Sql,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
    auth: auth as unknown as Auth,
  });
}

beforeEach(() => {
  handler.mockClear();
  pendingPasswordChange.mockReset().mockResolvedValue('admin_set');
});

describe('a session whose password change is pending', () => {
  it.each([
    ['GET', '/api/app/api-keys?orgId=org-1'],
    ['POST', '/api/app/webdav/app-passwords?orgId=org-1'],
    ['GET', '/api/app/organizations'],
    ['GET', '/events?orgId=org-1'],
    ['POST', '/api/auth/api-key/create'],
    ['POST', '/api/auth/change-password'],
    ['GET', '/api/auth/oauth2/authorize?client_id=x'],
    ['POST', '/api/auth/oauth2/consent'],
    ['GET', '/api/sse/auth?orgId=org-1'],
  ])('is refused at %s %s [USER-R10]', async (method, path) => {
    const res = await app().request(`http://localhost${path}`, {
      method,
      headers: COOKIE,
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      code: 'PASSWORD_CHANGE_REQUIRED',
      data: { reason: 'admin_set' },
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([
    ['GET', '/api/auth/get-session'],
    ['POST', '/api/auth/sign-out'],
    ['POST', '/api/auth/sign-in/email'],
    ['POST', '/api/auth/reset-password'],
  ])('still reaches %s %s [USER-R10]', async (method, path) => {
    const res = await app().request(`http://localhost${path}`, {
      method,
      headers: COOKIE,
    });
    expect(res.status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('still reads its own expiry status', async () => {
    const res = await app().request(
      'http://localhost/api/app/users/password-expiry',
      { headers: COOKIE },
    );
    expect(res.status).not.toBe(403);
  });

  it('fails instead of passing when the check cannot be made [USER-R10]', async () => {
    pendingPasswordChange.mockRejectedValue(new Error('connection refused'));
    const res = await app().request(
      'http://localhost/api/auth/api-key/create',
      { method: 'POST', headers: COOKIE },
    );
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(handler).not.toHaveBeenCalled();
  });
});

it('asks nothing of a request without a session', async () => {
  const res = await app().request('http://localhost/api/auth/api-key/create', {
    method: 'POST',
  });
  expect(res.status).toBe(200);
  expect(pendingPasswordChange).not.toHaveBeenCalled();
});
