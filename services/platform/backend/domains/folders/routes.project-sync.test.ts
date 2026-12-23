// @vitest-environment node

import type { Sql } from 'postgres';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Auth } from '../../auth/auth.ts';
import { ProjectError } from '../projects/service.ts';
import { createFolderRoutes } from './routes.ts';
import { getFolderView, getProjectSync } from './service.ts';

/**
 * The door that tells a project how its sync is doing. A project's synced
 * files have no folder of their own to carry it, so it is asked by project;
 * the answer is the project's own refusal for someone who cannot read it.
 */

vi.mock('../../auth/session.ts', () => ({
  requireSession:
    () =>
    async (
      c: { set: (key: string, value: unknown) => void },
      next: () => Promise<void>,
    ) => {
      c.set('sessionBundle', {
        user: { id: 'user-1', email: 'ada@example.com' },
      });
      await next();
    },
}));

vi.mock('../../auth/org.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../auth/org.ts')>()),
  requireOrgMember:
    () =>
    async (
      c: { set: (key: string, value: unknown) => void },
      next: () => Promise<void>,
    ) => {
      c.set('orgId', 'org-1');
      c.set('orgMember', { role: 'editor' });
      await next();
    },
}));

vi.mock('../projects/service.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../projects/service.ts')>()),
  getProjectAuthContext: vi.fn(async () => ({
    organizationId: 'org-1',
    userId: 'user-1',
    role: 'editor',
    teamIds: ['team-a'],
  })),
}));

vi.mock('./service.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./service.ts')>()),
  getProjectSync: vi.fn(async () => null),
  getFolderView: vi.fn(async () => null),
}));

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test doubles; auth and the store are mocked
const deps = { sql: {} as Sql, auth: {} as Auth };

const ask = (query: string): Promise<Response> =>
  Promise.resolve(createFolderRoutes(deps).request(`/project-sync${query}`));

const SYNC = {
  configId: 'cfg-1',
  provider: 'webdav_remote',
  status: 'failed',
  needsReauth: false,
  ownerUserId: 'user-1',
};

afterEach(() => {
  vi.clearAllMocks();
});

describe('asking how a project’s sync is doing', () => {
  it('answers the project’s sync, asked with the caller’s own rights [FOLDER-R11]', async () => {
    vi.mocked(getProjectSync).mockResolvedValueOnce(SYNC as never);

    const res = await ask('?projectId=proj-1');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sync: SYNC });
    expect(getProjectSync).toHaveBeenCalledWith(
      deps.sql,
      expect.objectContaining({
        organizationId: 'org-1',
        userId: 'user-1',
        teamIds: ['team-a'],
      }),
      'proj-1',
    );
    // It is its own door: the folder-by-id door is not asked.
    expect(getFolderView).not.toHaveBeenCalled();
  });

  it('answers null for a project with no sync that is syncing [FOLDER-R11]', async () => {
    const res = await ask('?projectId=proj-1');

    expect(await res.json()).toEqual({ sync: null });
  });

  it('answers the project’s own refusal and nothing of the sync [FOLDER-R11]', async () => {
    vi.mocked(getProjectSync).mockRejectedValueOnce(
      new ProjectError('PROJECT_FORBIDDEN', 'No project access', 403),
    );

    const res = await ask('?projectId=proj-2');

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'PROJECT_FORBIDDEN' });
  });

  it('asks for the project it is about [FOLDER-R11]', async () => {
    for (const query of ['', '?projectId=']) {
      const res = await ask(query);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'PROJECT_ID_REQUIRED' });
    }
    expect(getProjectSync).not.toHaveBeenCalled();
  });
});
