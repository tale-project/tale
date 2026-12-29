// @vitest-environment node

/**
 * The credit request's AUDIENCE: a member who hit a usage limit asks the
 * people who can raise it — each owner and admin gets one personal row
 * pointing at the budget rules — and nobody else. It used to write an
 * org-wide `system` notification every member's bell shows, announcing one
 * colleague's exhausted budget to the whole organization.
 */

import type { Context } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AuthEnv } from '../../auth/session.ts';

const { notifyUser, requireOrganizationMember, caller, session } = vi.hoisted(
  () => ({
    notifyUser: vi.fn(),
    requireOrganizationMember: vi.fn(),
    caller: {
      id: 'user-member',
      name: 'Sam Rivera',
      email: 'sam@example.test',
    },
    session: { trustedOrganizationId: null as string | null },
  }),
);

vi.mock('../collab/service.ts', () => ({ notifyUser }));

const { deleteOrganization } = vi.hoisted(() => ({
  deleteOrganization: vi.fn(),
}));
vi.mock('./service.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./service.ts')>()),
  deleteOrganization,
}));
vi.mock('@tale/shared/db/serializable', () => ({
  transactSerializable: (_sql: unknown, run: (tx: unknown) => unknown) =>
    run(TX),
}));

vi.mock('../../auth/membership.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../auth/membership.ts')>()),
  requireOrganizationMember,
}));

vi.mock('../../auth/session.ts', () => ({
  requireSession:
    () => async (c: Context<AuthEnv>, next: () => Promise<void>) => {
      c.set('sessionBundle', {
        user: { ...caller },
        session: { id: 'session-member-1', ...session },
      } as never);
      await next();
    },
}));

import { MembershipError } from '../../auth/membership.ts';
import {
  createOrganizationRoutes,
  USAGE_CREDITS_REQUESTED_NOTIFICATION_TYPE,
} from './routes.ts';

const ORG_ID = 'org-1';
const { TX } = vi.hoisted(() => ({ TX: { tx: true } }));

/** The recipient read answers `recipients`; `begin` runs its callback on a
 * marker transaction so the writes can be seen to share it. */
function database(recipients: string[]) {
  const queries: { text: string; values: unknown[] }[] = [];
  const sql = Object.assign(
    async (strings: TemplateStringsArray, ...values: unknown[]) => {
      queries.push({ text: strings.join('?'), values });
      return recipients.map((userId) => ({ userId }));
    },
    {
      begin: async (callback: (tx: unknown) => Promise<unknown>) =>
        callback(TX),
    },
  );
  return { sql: sql as never, queries };
}

async function requestCredits(sql: never): Promise<Response> {
  return await createOrganizationRoutes({
    sql,
    auth: {} as never,
  }).request(`/${ORG_ID}/request-credits`, { method: 'POST' });
}

beforeEach(() => {
  vi.clearAllMocks();
  requireOrganizationMember.mockResolvedValue({ role: 'member' });
  notifyUser.mockResolvedValue(undefined);
  caller.name = 'Sam Rivera';
  session.trustedOrganizationId = null;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

it('reports self-service creation on an unmanaged backend before dynamic organization matching [ORG-R1]', async () => {
  const { sql, queries } = database([]);
  const response = await createOrganizationRoutes({
    sql,
    auth: {} as never,
  }).request('/capabilities');
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ canCreate: true });
  expect(queries).toHaveLength(0);
  expect(requireOrganizationMember).not.toHaveBeenCalled();
});

describe('GET /capabilities with a creator list', () => {
  const capabilities = async (sql: never): Promise<Response> =>
    await createOrganizationRoutes({ sql, auth: {} as never }).request(
      '/capabilities',
    );

  it('answers true for a listed caller without asking the database [ORG-R2]', async () => {
    vi.stubEnv(
      'TALE_ORGANIZATION_CREATORS',
      'Ops@example.test, SAM@example.test',
    );
    const { sql, queries } = database(['org-1']);
    const response = await capabilities(sql);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ canCreate: true });
    expect(queries).toHaveLength(0);
  });

  it('answers false for an unlisted caller once the deployment holds an organization [ORG-R2] [ORG-R14]', async () => {
    vi.stubEnv('TALE_ORGANIZATION_CREATORS', 'ops@example.test');
    const { sql, queries } = database(['org-1']);
    const response = await capabilities(sql);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    // The whole body: the reason, and nothing about who is on the list.
    expect(await response.json()).toEqual({
      canCreate: false,
      reason: 'not_listed',
    });
    // The one question asked is whether an organization exists at all.
    expect(queries).toHaveLength(1);
    expect(queries[0]?.text).toContain('FROM "organization"');
  });

  it("lets an unlisted caller create the deployment's first organization [ORG-R3]", async () => {
    vi.stubEnv('TALE_ORGANIZATION_CREATORS', 'ops@example.test');
    const { sql } = database([]);
    expect(await (await capabilities(sql)).json()).toEqual({
      canCreate: true,
    });
  });

  it('a list that names nobody closes creation to everyone [ORG-R2] [ORG-R14]', async () => {
    vi.stubEnv('TALE_ORGANIZATION_CREATORS', '');
    const { sql } = database(['org-1']);
    expect(await (await capabilities(sql)).json()).toEqual({
      canCreate: false,
      reason: 'no_creators',
    });
  });

  it.each([
    ['without a creator list', undefined],
    ['with the caller on the list', 'sam@example.test'],
    ['with a list that names nobody', ''],
  ])(
    'answers a session bound to one organization with that reason %s [ORG-R13]',
    async (_case, list) => {
      vi.stubEnv('TALE_ORGANIZATION_CREATORS', list);
      session.trustedOrganizationId = ORG_ID;
      const { sql, queries } = database([ORG_ID]);
      const response = await capabilities(sql);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({
        canCreate: false,
        reason: 'session_bound',
      });
      expect(queries).toHaveLength(0);
    },
  );

  it('reads a malformed organization marker as bound, never as global [ORG-R13]', async () => {
    session.trustedOrganizationId = '';
    const { sql } = database([ORG_ID]);
    expect(await (await capabilities(sql)).json()).toEqual({
      canCreate: false,
      reason: 'session_bound',
    });
  });
});

describe('POST /:id/request-credits [ORG-R10]', () => {
  it('writes one personal row per owner and admin, none org-wide', async () => {
    const { sql, queries } = database(['user-owner', 'user-admin']);

    const response = await requestCredits(sql);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    // The audience read asks for owners and admins other than the caller.
    expect(queries).toHaveLength(1);
    expect(queries[0]?.text).toContain(`"role" IN ('owner', 'admin')`);
    expect(queries[0]?.values).toEqual([ORG_ID, caller.id]);
    expect(notifyUser).toHaveBeenCalledTimes(2);
    for (const [index, recipient] of ['user-owner', 'user-admin'].entries()) {
      expect(notifyUser).toHaveBeenNthCalledWith(index + 1, TX, {
        userId: recipient,
        organizationId: ORG_ID,
        type: USAGE_CREDITS_REQUESTED_NOTIFICATION_TYPE,
        titleKey: 'usageCreditsRequested',
        bodyKey: 'usageCreditsRequestedBody',
        params: { name: 'Sam Rivera', budgets: true },
        resourceType: 'member',
        resourceId: caller.id,
        actorType: 'user',
        actorId: caller.id,
      });
    }
  });

  it('does not claim it asked when nobody else can grant credits', async () => {
    const { sql } = database([]);

    const response = await requestCredits(sql);

    expect(await response.json()).toEqual({ ok: false });
    expect(notifyUser).not.toHaveBeenCalled();
  });

  it('refuses a caller outside the organization before reading anyone', async () => {
    requireOrganizationMember.mockRejectedValue(
      new MembershipError('not a member', 'ORG_FORBIDDEN'),
    );
    const { sql, queries } = database(['user-owner']);

    const response = await requestCredits(sql);

    expect(response.status).toBe(403);
    expect(queries).toEqual([]);
    expect(notifyUser).not.toHaveBeenCalled();
  });
});

// E-22: the ONE deletion door hands the typed organization name to the
// service, which is where the proof is judged; a body without one is
// judged (and refused) the same way.
describe('POST /:id/delete', () => {
  const remove = async (body: unknown): Promise<Response> =>
    await createOrganizationRoutes({
      sql: database([]).sql,
      auth: {} as never,
    }).request(`/${ORG_ID}/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('hands the typed name to the service inside the transaction', async () => {
    deleteOrganization.mockResolvedValue({ orgSlug: 'acme' });
    const response = await remove({ confirmName: 'Acme' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ orgSlug: 'acme' });
    expect(deleteOrganization).toHaveBeenCalledWith(
      TX,
      { userId: caller.id, email: caller.email },
      ORG_ID,
      'Acme',
    );
  });

  it('maps the database legacy-hold race to a conflict without leaking SQL details [ORG-R12]', async () => {
    deleteOrganization.mockRejectedValue(
      Object.assign(new Error('private SQL detail'), { code: 'P7502' }),
    );
    const response = await remove({ confirmName: 'Acme' });
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body).toMatchObject({ error: 'ORG_LEGACY_AUTOMATION_HELD' });
    expect(JSON.stringify(body)).not.toContain('private SQL detail');
  });

  it('answers the mismatch code the service raises, and sends an absent name as empty [ORG-R5]', async () => {
    const { OrganizationError } = await import('./service.ts');
    deleteOrganization.mockRejectedValue(
      new OrganizationError(
        'ORG_CONFIRM_NAME_MISMATCH',
        'Confirmation does not match the organization name',
        400,
      ),
    );
    const response = await remove({});
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: 'ORG_CONFIRM_NAME_MISMATCH',
    });
    expect(deleteOrganization).toHaveBeenCalledWith(
      TX,
      expect.anything(),
      ORG_ID,
      '',
    );
  });
});
