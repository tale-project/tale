// @vitest-environment node

import type { Sql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Auth } from '../../auth/auth.ts';

/**
 * The cloud-import sign-in reads the session itself, outside
 * `requireSession`, so it asks whether a password change is pending on both
 * of its legs (USER-R10).
 */

const { consume } = vi.hoisted(() => ({ consume: vi.fn() }));
vi.mock('./service.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./service.ts')>()),
  consumePendingCloudAuthorization: consume,
}));

const { createCloudImportOauthRoutes } = await import('./routes.ts');

const pendingPasswordChange = vi.fn();
const statements: string[] = [];

function routes() {
  const sql = (strings: TemplateStringsArray) => {
    statements.push(strings.join('?'));
    return Promise.resolve([]);
  };
  const auth = {
    api: {
      getSession: async () => ({
        user: { id: 'user-1', email: 'u@example.com' },
        session: { id: 's-1' },
      }),
    },
    resolveSessionAuthority: async (session: unknown) => session,
    pendingPasswordChange,
  };
  return createCloudImportOauthRoutes({
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
    sql: sql as unknown as Sql,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
    auth: auth as unknown as Auth,
  });
}

beforeEach(() => {
  statements.length = 0;
  vi.stubEnv('SITE_URL', 'https://tale.example.com');
  pendingPasswordChange.mockReset().mockResolvedValue('rotation');
  consume.mockReset().mockResolvedValue({
    ok: true,
    organizationId: 'org-1',
    userId: 'user-1',
    provider: 'onedrive',
    codeVerifier: 'v',
    redirectUri: 'https://tale.example.com/api/cloud-import/oauth2/callback',
  });
});

describe('cloud-import sign-in while a password change is pending', () => {
  it.each([
    '/start?provider=onedrive&organizationId=org-1',
    '/callback?state=abc&code=def',
  ])('is refused at %s [USER-R10]', async (path) => {
    const res = await routes().request(`https://tale.example.com${path}`);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      code: 'PASSWORD_CHANGE_REQUIRED',
      data: { reason: 'rotation' },
    });
    expect(pendingPasswordChange).toHaveBeenCalledWith('user-1');
    expect(statements).toEqual([]);
  });
});
