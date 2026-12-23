// @vitest-environment node

import type { Sql } from 'postgres';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Auth } from '../../auth/auth.ts';
import { ProjectError } from '../projects/service.ts';
import { assertMayStopWebdavSync } from './project-sync.ts';
import { createWebdavSourceRoutes } from './routes.ts';
import { cancelSyncConfig } from './service.ts';

/**
 * The door that stops a sync, as far as a project's is concerned: it asks the
 * project's gate before it stops anything, and a refusal of that gate is the
 * door's answer, in the project's own words.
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

vi.mock('./project-sync.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./project-sync.ts')>()),
  assertMayStopWebdavSync: vi.fn(async () => undefined),
}));

vi.mock('./service.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./service.ts')>()),
  cancelSyncConfig: vi.fn(async () => undefined),
}));

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test doubles; auth and the store are mocked
const deps = { sql: {} as Sql, auth: {} as Auth };

const stop = (): Promise<Response> =>
  Promise.resolve(
    createWebdavSourceRoutes(deps).request('/sync-configs/cfg-1/cancel', {
      method: 'POST',
    }),
  );

afterEach(() => {
  vi.clearAllMocks();
});

describe('stopping a sync', () => {
  it('asks the project’s gate with the caller’s own rights, then stops it [WDSRC-R26]', async () => {
    const res = await stop();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(assertMayStopWebdavSync).toHaveBeenCalledWith(
      deps.sql,
      expect.objectContaining({
        organizationId: 'org-1',
        userId: 'user-1',
        teamIds: ['team-a'],
      }),
      'cfg-1',
    );
    expect(cancelSyncConfig).toHaveBeenCalledWith(deps.sql, 'org-1', 'cfg-1');
  });

  it.each([
    ['PROJECT_FORBIDDEN', 'No project access'],
    ['PROJECT_ARCHIVED', 'Project is archived'],
    ['RBAC_FORBIDDEN', 'Editor role required'],
  ])(
    'answers the project’s refusal %s and stops nothing [WDSRC-R26]',
    async (code, message) => {
      vi.mocked(assertMayStopWebdavSync).mockRejectedValueOnce(
        new ProjectError(code, message, 403),
      );

      const res = await stop();

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: code, message });
      expect(cancelSyncConfig).not.toHaveBeenCalled();
    },
  );
});
