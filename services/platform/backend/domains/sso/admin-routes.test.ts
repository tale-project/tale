// @vitest-environment node

import type { Context, Next } from 'hono';
import type { Sql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Auth } from '../../auth/auth.ts';
import { createSsoAdminRoutes } from './admin-routes.ts';
import * as admin from './admin.ts';
import * as config from './config.ts';
import * as groupLinks from './group-links.ts';

/**
 * Who may use the SSO settings surface. The session and org middlewares are
 * stubbed to a caller whose role each test picks (or to nobody signed in),
 * and the settings and discovery services are mocked, so this exercises the
 * routes' own gates alone.
 */

const caller = vi.hoisted(() => ({ signedIn: true, role: 'admin' }));

vi.mock('../../auth/session.ts', () => ({
  requireSession: () => async (c: Context, next: Next) => {
    if (!caller.signedIn) return c.json({ error: 'UNAUTHENTICATED' }, 401);
    c.set('sessionBundle', {
      user: { id: 'user-1', email: 'mia@door.test', name: 'Mia' },
      session: { id: 'sess-1' },
    });
    return next();
  },
}));

vi.mock('../../auth/org.ts', () => ({
  requireOrgMember: () => async (c: Context, next: Next) => {
    c.set('orgId', 'org-1');
    c.set('orgMember', {
      id: 'member-1',
      organizationId: 'org-1',
      userId: 'user-1',
      role: caller.role,
    });
    return next();
  },
}));

vi.mock('./admin.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./admin.ts')>();
  return {
    ...actual,
    getSsoConnectionView: vi.fn(),
    upsertOidcConnection: vi.fn(),
    upsertSamlConnection: vi.fn(),
    setSsoProvisioning: vi.fn(),
    setSsoEnabled: vi.fn(),
    removeSsoConnection: vi.fn(),
    revealSsoClientId: vi.fn(),
    testSsoConnection: vi.fn(),
    parseSsoIdpMetadata: vi.fn(),
  };
});

vi.mock('./config.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./config.ts')>();
  return {
    ...actual,
    getSsoDiscoveryStatus: vi.fn(),
    listSelectableSsoConnections: vi.fn(),
  };
});

vi.mock('./group-links.ts', () => ({
  listGroupLinks: vi.fn(),
  createGroupLink: vi.fn(),
  deleteGroupLink: vi.fn(),
}));

const view = { protocol: 'oidc', enabled: true, displayName: 'Contoso' };

/** The roles that may not read `orgSettings`, and the two that may. */
const REFUSED = ['member', 'editor', 'developer', 'disabled'];
const ALLOWED = ['admin', 'owner'];

/** Every route behind the write gate, and every service behind them all. */
const WRITES = [
  ['PUT', '/config/oidc'],
  ['PUT', '/config/saml'],
  ['PUT', '/config/provisioning'],
  ['POST', '/config/enabled'],
  ['DELETE', '/config'],
  ['GET', '/config/client-id'],
  ['POST', '/config/test'],
  ['POST', '/config/parse-idp-metadata'],
  ['POST', '/group-links'],
  ['DELETE', '/group-links/link-1'],
];
const SERVICES = [
  admin.getSsoConnectionView,
  admin.upsertOidcConnection,
  admin.upsertSamlConnection,
  admin.setSsoProvisioning,
  admin.setSsoEnabled,
  admin.removeSsoConnection,
  admin.revealSsoClientId,
  admin.testSsoConnection,
  admin.parseSsoIdpMetadata,
  groupLinks.listGroupLinks,
  groupLinks.createGroupLink,
  groupLinks.deleteGroupLink,
];

function app() {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double: the stubbed middlewares and mocked services touch neither
  const sql = (() => Promise.resolve([])) as unknown as Sql;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
  const auth = {} as unknown as Auth;
  return createSsoAdminRoutes({ sql, auth });
}

async function request(path: string, method = 'GET'): Promise<Response> {
  return await app().request(`http://backend-api:3005${path}?orgId=org-1`, {
    method,
    ...(method === 'PUT' || method === 'POST'
      ? { headers: { 'content-type': 'application/json' }, body: '{}' }
      : {}),
  });
}

beforeEach(() => {
  caller.signedIn = true;
  caller.role = 'admin';
  for (const service of SERVICES) vi.mocked(service).mockReset();
  vi.mocked(admin.getSsoConnectionView).mockResolvedValue(view);
  vi.mocked(config.getSsoDiscoveryStatus)
    .mockReset()
    .mockResolvedValue({ enabled: false });
  vi.mocked(config.listSelectableSsoConnections)
    .mockReset()
    .mockResolvedValue([]);
});

describe("the connection's settings are the owner's and admins' alone [SSO-R22]", () => {
  it.each(REFUSED)(
    'GET /config as %s is refused as a write is, and the view is never read',
    async (role) => {
      caller.role = role;

      const res = await request('/config');

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({
        error: 'Only admins can view the SSO settings',
      });
      expect(admin.getSsoConnectionView).not.toHaveBeenCalled();
    },
  );

  it.each(ALLOWED)('GET /config as %s answers the view', async (role) => {
    caller.role = role;

    const res = await request('/config');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(view);
    expect(admin.getSsoConnectionView).toHaveBeenCalledWith(
      expect.anything(),
      'org-1',
    );
  });

  it.each(WRITES)(
    '%s %s refuses every role that may not read the settings',
    async (method, path) => {
      for (const role of REFUSED) {
        caller.role = role;

        const res = await request(path, method);

        expect(res.status, role).toBe(403);
        expect(await res.json(), role).toEqual({
          error: 'Only admins can configure SSO',
        });
      }
      for (const service of SERVICES) expect(service).not.toHaveBeenCalled();
    },
  );
});

describe('group links [SSO-R22]', () => {
  const link = {
    id: 'link-1',
    groupId: 'g-1',
    teamId: 't-1',
    teamName: 'Finance',
    grantedMembers: 0,
    createdAt: 1,
  };
  const actor = { userId: 'user-1', email: 'mia@door.test', role: 'admin' };
  const post = (body: unknown) =>
    app().request('http://backend-api:3005/group-links?orgId=org-1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('GET /group-links refuses every role that may not read the settings', async () => {
    for (const role of REFUSED) {
      caller.role = role;
      expect((await request('/group-links')).status, role).toBe(403);
    }
    expect(groupLinks.listGroupLinks).not.toHaveBeenCalled();
  });

  it.each(ALLOWED)('GET /group-links as %s lists them', async (role) => {
    caller.role = role;
    vi.mocked(groupLinks.listGroupLinks).mockResolvedValue([link]);

    const res = await request('/group-links');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ links: [link] });
    expect(groupLinks.listGroupLinks).toHaveBeenCalledWith(
      expect.anything(),
      'org-1',
    );
  });

  it('POST /group-links makes the link with the ID untouched', async () => {
    vi.mocked(groupLinks.createGroupLink).mockResolvedValue(link);

    const res = await post({ groupId: ' g-1 ', teamId: 't-1' });

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ link });
    expect(groupLinks.createGroupLink).toHaveBeenCalledWith(
      expect.anything(),
      'org-1',
      expect.objectContaining(actor),
      { groupId: ' g-1 ', teamId: 't-1' },
    );
  });

  it.each([
    ['no team', { groupId: 'g-1' }],
    ['a blank group ID', { groupId: '  ', teamId: 't-1' }],
    ['an over-long group ID', { groupId: 'g'.repeat(801), teamId: 't-1' }],
  ])('POST /group-links refuses %s with 400', async (_what, body) => {
    expect((await post(body)).status).toBe(400);
    expect(groupLinks.createGroupLink).not.toHaveBeenCalled();
  });

  it('POST /group-links answers a refusal with its code and status', async () => {
    vi.mocked(groupLinks.createGroupLink).mockRejectedValue(
      new admin.SsoAdminError('sso_group_link_exists', 'Already linked', 409),
    );

    const res = await post({ groupId: 'g-1', teamId: 't-1' });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'sso_group_link_exists',
      message: 'Already linked',
    });
  });

  it('DELETE /group-links/:linkId deletes the one named, and says when there is none', async () => {
    vi.mocked(groupLinks.deleteGroupLink)
      .mockResolvedValueOnce({ membershipsRemoved: 2 })
      .mockRejectedValueOnce(
        new admin.SsoAdminError('sso_group_link_not_found', 'None', 404),
      );

    const res = await request('/group-links/link-1', 'DELETE');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ membershipsRemoved: 2 });
    expect(groupLinks.deleteGroupLink).toHaveBeenCalledWith(
      expect.anything(),
      'org-1',
      expect.objectContaining(actor),
      'link-1',
    );
    expect((await request('/group-links/link-1', 'DELETE')).status).toBe(404);
  });
});

describe('the sign-in page still discovers connections with nobody signed in [SSO-R22]', () => {
  it.each([
    ['/discovery/configured', { enabled: false }],
    ['/discovery/selectable', { connections: [] }],
    ['/discovery/trusted-headers', { handoff: false }],
  ])('GET %s answers', async (path, body) => {
    caller.signedIn = false;

    const res = await app().request(`http://backend-api:3005${path}`);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(body);
  });

  it('while the settings ask for a session first', async () => {
    caller.signedIn = false;

    const res = await request('/config');

    expect(res.status).toBe(401);
    expect(admin.getSsoConnectionView).not.toHaveBeenCalled();
  });
});
