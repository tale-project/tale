// @vitest-environment node

/**
 * The automation visibility rule on the app's reads by name (AUTO-R27). An
 * automation installed only in projects the member cannot read answers every
 * read exactly like a name nothing was ever saved under, so each case
 * compares the two answers instead of naming a status. The stored rows are
 * faked by name; the rule itself is the real one.
 */

import { Hono, type Context } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { OrgEnv } from '../../auth/org.ts';

const HIDDEN = 'p-hidden';
const SHARED = 'p-shared';

/** Where each saved automation is installed. */
const INSTALLED: Record<string, string[]> = {
  'ops/outside': [HIDDEN],
  'ops/inside': [SHARED],
  'ops/several': [HIDDEN, SHARED],
  'ops/nowhere': [],
};
const UNKNOWN = 'ops/unknown';
const DELETED = 'ops/deleted';

const member = vi.hoisted(() => ({ role: 'developer' }));

const store = vi.hoisted(() => ({
  automationTombstone: vi.fn(),
  bindingProjectIds: vi.fn(),
  deployedVersion: vi.fn(),
  listRuns: vi.fn(),
  listTriggers: vi.fn(),
  versionRow: vi.fn(),
}));
const versions = vi.hoisted(() => ({
  listVersionHistory: vi.fn(),
  readTestReport: vi.fn(),
}));
const deployments = vi.hoisted(() => ({ listDeploymentEvents: vi.fn() }));
const allowances = vi.hoisted(() => ({ readApprovalAllowanceRows: vi.fn() }));
const visibility = vi.hoisted(() => ({ readableProjectIds: vi.fn() }));

vi.mock('./store.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./store.ts')>()),
  ...store,
}));
vi.mock('./versions.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./versions.ts')>()),
  ...versions,
}));
vi.mock('./deployments.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./deployments.ts')>()),
  ...deployments,
}));
vi.mock('./approval-allowances.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./approval-allowances.ts')>()),
  ...allowances,
}));
vi.mock('./project-visibility.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./project-visibility.ts')>()),
  ...visibility,
}));
vi.mock('../projects/service.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../projects/service.ts')>()),
  getProjectAuthContext: vi.fn(async () => ({
    organizationId: 'o1',
    userId: 'u1',
    role: member.role,
    teamIds: [],
  })),
}));
vi.mock('../../auth/session.ts', () => ({
  requireSession:
    () => async (c: Context<OrgEnv>, next: () => Promise<void>) => {
      c.set('sessionBundle', {
        user: { id: 'u1', email: 'u@example.test' },
      } as never);
      await next();
    },
}));
vi.mock('../../auth/org.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../auth/org.ts')>()),
  requireOrgMember:
    () => async (c: Context<OrgEnv>, next: () => Promise<void>) => {
      c.set('orgId', 'o1');
      c.set('orgMember', { role: member.role } as never);
      await next();
    },
}));

import { createAutomationRoutes } from './routes.ts';

/** What a read of `name` answers, with the name itself taken out: a refusal
 * may repeat the name it was asked for. */
async function answer(name: string, suffix: string) {
  const app = new Hono();
  app.route(
    '/api/app/automations',
    createAutomationRoutes({ sql: {} as never, auth: {} as never }),
  );
  const response = await app.request(`/api/app/automations/${name}${suffix}`);
  return {
    status: response.status,
    body: (await response.text()).replaceAll(name, '<name>'),
  };
}

const saved = (name: string): boolean => Object.hasOwn(INSTALLED, name);

beforeEach(() => {
  vi.clearAllMocks();
  member.role = 'developer';
  visibility.readableProjectIds.mockImplementation(async () =>
    member.role === 'admin' || member.role === 'owner'
      ? [HIDDEN, SHARED]
      : [SHARED],
  );
  store.bindingProjectIds.mockImplementation(
    async (_sql: unknown, _org: string, name: string) => INSTALLED[name] ?? [],
  );
  store.versionRow.mockImplementation(
    async (_sql: unknown, _org: string, name: string, version?: number) =>
      saved(name) && (version ?? 1) === 1
        ? {
            name,
            version: 1,
            document: { name, nodes: [], secret: 'stored' },
            message: null,
            testsPassed: null,
            presentation: null,
            settings: null,
            taskContract: null,
            createdBy: 'user:u2',
            createdAt: 1,
          }
        : null,
  );
  store.deployedVersion.mockResolvedValue(undefined);
  store.automationTombstone.mockImplementation(
    async (_sql: unknown, _org: string, name: string) =>
      name === DELETED ? { deletedAt: 5, deletedBy: 'user:u2' } : null,
  );
  store.listRuns.mockResolvedValue([]);
  store.listTriggers.mockImplementation(
    async (_sql: unknown, _org: string, name: string) =>
      saved(name) ? [{ kind: 'schedule', input: { secret: 'stored' } }] : [],
  );
  versions.listVersionHistory.mockImplementation(
    async (_sql: unknown, _org: string, name: string) => ({
      versions: saved(name)
        ? [{ version: 1, message: 'stored', createdBy: 'user:u2' }]
        : [],
      nextBefore: null,
      latestVersion: saved(name) ? 1 : null,
      deployedVersion: null,
    }),
  );
  versions.readTestReport.mockImplementation(
    async (_sql: unknown, _org: string, name: string, version: number) =>
      saved(name) && version === 1 ? { testsPassed: true } : undefined,
  );
  deployments.listDeploymentEvents.mockImplementation(
    async (_sql: unknown, _org: string, name: string) => ({
      live: null,
      events: saved(name)
        ? [{ id: 'e1', version: 1, kind: 'deploy', actor: 'user:u2', at: 1 }]
        : [],
      nextBefore: null,
    }),
  );
  allowances.readApprovalAllowanceRows.mockImplementation(
    async (_sql: unknown, args: { automation: string }) =>
      saved(args.automation) ? [{ type: 'stored.write' }] : [],
  );
});

const READS = [
  ['the automation', ''],
  ['one version of it', '?version=1'],
  ['its versions', '/versions'],
  ['a page of its versions', '/versions?limit=1'],
  ['its deployments', '/deployments'],
  ['its trigger', '/triggers'],
  ['a test report', '/test-report?version=1'],
  ['its approval allowances', '/approval-allowances'],
] as const;

describe('app reads by name follow the automation visibility rule [AUTO-R27]', () => {
  it.each(READS)(
    'answers %s like an unknown name to a member outside its projects',
    async (_what, suffix) => {
      expect(await answer('ops/outside', suffix)).toEqual(
        await answer(UNKNOWN, suffix),
      );
    },
  );

  it.each(READS)(
    'answers %s to whoever can read one of its projects',
    async (_what, suffix) => {
      const unknown = await answer(UNKNOWN, suffix);
      for (const name of ['ops/inside', 'ops/several']) {
        const read = await answer(name, suffix);
        expect(read.status).toBe(200);
        expect(read).not.toEqual(unknown);
      }
    },
  );

  it.each(READS)(
    'answers %s to every member when it is installed nowhere',
    async (_what, suffix) => {
      const read = await answer('ops/nowhere', suffix);
      expect(read.status).toBe(200);
      expect(read).not.toEqual(await answer(UNKNOWN, suffix));
    },
  );

  it.each(READS)('still answers %s to an admin', async (_what, suffix) => {
    member.role = 'admin';
    expect((await answer('ops/outside', suffix)).status).toBe(200);
    expect(await answer('ops/outside', suffix)).not.toEqual(
      await answer(UNKNOWN, suffix),
    );
  });

  it('answers a missing version of a hidden automation like an unknown name', async () => {
    for (const suffix of ['?version=9', '/test-report?version=9']) {
      expect(await answer('ops/outside', suffix)).toEqual(
        await answer(UNKNOWN, suffix),
      );
    }
    // Who may see it still learns which version is the latest.
    expect((await answer('ops/inside', '?version=9')).body).toContain(
      'AUTOMATION_VERSION_UNKNOWN',
    );
  });

  it('says an automation was deleted only to who can read a run it left', async () => {
    expect(await answer(DELETED, '')).toEqual(await answer(UNKNOWN, ''));
    expect(store.listRuns).toHaveBeenCalledWith(
      expect.anything(),
      'o1',
      expect.objectContaining({ name: DELETED, visibleProjectIds: [SHARED] }),
    );

    store.listRuns.mockResolvedValue([{ id: 'r1' }]);
    const told = await answer(DELETED, '');
    expect(told.status).toBe(404);
    expect(told.body).toContain('AUTOMATION_DELETED');
  });

  it('says an automation was deleted to an admin, with or without runs', async () => {
    member.role = 'admin';
    expect((await answer(DELETED, '')).body).toContain('AUTOMATION_DELETED');
  });
});
