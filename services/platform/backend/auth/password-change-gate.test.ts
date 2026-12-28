// @vitest-environment node

import type { Sql } from 'postgres';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getStrictestPasswordPolicyForUser } from '../lib/governance-policies.ts';
import {
  appEndpointOpenWhilePending,
  authEndpointOpenWhilePending,
  passwordChangeRequiredResponse,
  pendingPasswordChange,
} from './password-change-gate.ts';
import {
  authRequestCache,
  type AuthRequestCache,
  type PasswordFacts,
} from './request-cache.ts';

/**
 * The server's side of the "Password change required" screen: the verdict,
 * where it may come from, and what stays open meanwhile.
 */

vi.mock('../lib/governance-policies.ts', () => ({
  getStrictestPasswordPolicyForUser: vi.fn(),
}));
vi.mock('./request-cache.ts', () => ({ authRequestCache: vi.fn(() => null) }));

const DAY_MS = 24 * 60 * 60 * 1000;
const CLEAR: PasswordFacts = {
  hasCredential: true,
  passwordChangedAt: Date.now(),
  forceChangeOnNextLogin: false,
};
const ADMIN_SET: PasswordFacts = { ...CLEAR, forceChangeOnNextLogin: true };

function database(facts: PasswordFacts | Error) {
  const reads = { facts: 0 };
  const tag = (strings: TemplateStringsArray) => {
    if (strings.join('?').includes('app.user_password_metadata')) {
      reads.facts += 1;
      return facts instanceof Error
        ? Promise.reject(facts)
        : Promise.resolve([facts]);
    }
    return Promise.resolve([
      { id: 'm-1', organizationId: 'org-1', userId: 'u-1', role: 'member' },
    ]);
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SQL tag test double
  return { sql: tag as unknown as Sql, reads };
}

/** A cache that answers these facts from memory. */
function remembering(facts: PasswordFacts) {
  const cache: Pick<AuthRequestCache, 'passwordFacts' | 'memberships'> = {
    passwordFacts: () => Promise.resolve(facts),
    memberships: (_userId, read) => read(),
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the two reads the check makes
  vi.mocked(authRequestCache).mockReturnValue(cache as AuthRequestCache);
}

function rotation(rotationDays: number, effectiveAt: number | null = null) {
  vi.mocked(getStrictestPasswordPolicyForUser).mockResolvedValue({
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the one rule the verdict reads
    policy: { rotationDays } as never,
    effectiveAt,
  });
}

beforeEach(() => {
  vi.mocked(authRequestCache).mockReturnValue(null);
  rotation(0);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('whether a password change is pending', () => {
  it('is for a password an admin set', async () => {
    const { sql } = database(ADMIN_SET);
    expect(await pendingPasswordChange(sql, 'u-1')).toBe('admin_set');
  });

  it('is not for a password the person chose, without a rotation policy', async () => {
    const { sql } = database(CLEAR);
    expect(await pendingPasswordChange(sql, 'u-1')).toBeNull();
  });

  it('is not for a person without a password', async () => {
    const { sql } = database({ ...ADMIN_SET, hasCredential: false });
    expect(await pendingPasswordChange(sql, 'u-1')).toBeNull();
  });

  it('starts the moment the rotation period runs out, on facts read before it', async () => {
    vi.useFakeTimers();
    const start = new Date('2026-12-01T00:00:00Z').getTime();
    vi.setSystemTime(start);
    rotation(30);
    const facts = { ...CLEAR, passwordChangedAt: start };
    remembering(facts);
    const { sql } = database(facts);
    vi.setSystemTime(start + 30 * DAY_MS - 1);
    expect(await pendingPasswordChange(sql, 'u-1')).toBeNull();
    vi.setSystemTime(start + 30 * DAY_MS);
    expect(await pendingPasswordChange(sql, 'u-1')).toBe('rotation');
  });

  it('answers a clear password from memory without reading the database', async () => {
    remembering(CLEAR);
    const { sql, reads } = database(ADMIN_SET);
    expect(await pendingPasswordChange(sql, 'u-1')).toBeNull();
    expect(reads.facts).toBe(0);
  });

  it('refuses only on what the database says now: a change just made counts at once', async () => {
    remembering(ADMIN_SET);
    const { sql, reads } = database(CLEAR);
    expect(await pendingPasswordChange(sql, 'u-1')).toBeNull();
    expect(reads.facts).toBe(1);
  });

  it('fails the request, never passes it, when the read fails', async () => {
    const { sql } = database(new Error('connection refused'));
    await expect(pendingPasswordChange(sql, 'u-1')).rejects.toThrow(
      'connection refused',
    );
  });
});

describe('what stays open while it is pending', () => {
  it.each([
    ['GET', '/api/app/users/password-expiry'],
    ['HEAD', '/api/app/users/password-expiry'],
    ['GET', '/api/app/users/me/password-policy'],
    ['POST', '/api/app/users/update-password'],
    ['GET', '/api/app/users/me'],
  ])('%s %s', (method, path) => {
    expect(appEndpointOpenWhilePending(method, path)).toBe(true);
  });

  it.each([
    ['GET', '/api/app/api-keys'],
    ['POST', '/api/app/users/me'],
    ['GET', '/api/app/users/update-password'],
    ['GET', '/api/app/users/me/'],
    ['GET', '/events'],
    ['GET', '/api/app/added-tomorrow'],
  ])('not %s %s', (method, path) => {
    expect(appEndpointOpenWhilePending(method, path)).toBe(false);
  });

  it.each([
    '/get-session',
    '/sign-out',
    '/sign-in/email',
    '/two-factor/verify-totp',
    '/passkey/verify-authentication',
    '/request-password-reset',
    '/reset-password',
    '/reset-password/some-token',
    '/callback/google',
  ])('/api/auth%s', (path) => {
    expect(authEndpointOpenWhilePending(`/api/auth${path}`)).toBe(true);
  });

  it.each([
    '/api/auth/api-key/create',
    '/api/auth/change-password',
    '/api/auth/oauth2/authorize',
    '/api/auth/oauth2/consent',
    '/api/auth/two-factor/disable',
    '/api/auth/passkey/generate-register-options',
    '/api/auth/organization/list',
    '/api/auth',
    '/api/authx/get-session',
  ])('not %s', (path) => {
    expect(authEndpointOpenWhilePending(path)).toBe(false);
  });
});

it('says why, uncached and per cookie', async () => {
  const response = passwordChangeRequiredResponse('rotation');
  expect(response.status).toBe(403);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('vary')).toBe('Cookie');
  expect(await response.json()).toEqual({
    error: 'PASSWORD_CHANGE_REQUIRED',
    code: 'PASSWORD_CHANGE_REQUIRED',
    message: 'Your password must be changed before you can continue',
    data: { reason: 'rotation' },
  });
});
