// @vitest-environment node
/**
 * `GET /projects/:projectId` and `GET /report`: the two reads of the metrics
 * that take the process a while, and what stops one person from asking for
 * them over and over.
 */

import type { Context } from 'hono';
import type { Sql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { OrgEnv } from '../../auth/org.ts';
import { RateLimitExceededError } from '../../lib/rate-limit.ts';
import { createMetricsRoutes } from './routes.ts';

const { caller, reads, userLimit } = vi.hoisted(() => ({
  caller: { role: 'member' },
  reads: { project: vi.fn(), report: vi.fn() },
  userLimit: vi.fn(),
}));
vi.mock('../tasks/metrics.ts', () => ({
  getProjectTaskMetrics: reads.project,
}));
vi.mock('./report/index.ts', () => ({ sendMetricsReport: reads.report }));
vi.mock('../projects/service.ts', async (original) => ({
  ...(await original<typeof import('../projects/service.ts')>()),
  getProjectAuthContext: vi.fn(async () => ({ organizationId: 'org-a' })),
}));
vi.mock('../../lib/rate-limit.ts', async (original) => ({
  ...(await original<typeof import('../../lib/rate-limit.ts')>()),
  checkUserRateLimit: userLimit,
}));
vi.mock('../../auth/session.ts', () => ({
  requireSession:
    () => async (c: Context<OrgEnv>, next: () => Promise<void>) => {
      c.set('sessionBundle', { user: { id: 'mia' } } as never);
      await next();
    },
}));
vi.mock('../../auth/org.ts', async (original) => ({
  ...(await original<typeof import('../../auth/org.ts')>()),
  requireOrgMember:
    () => async (c: Context<OrgEnv>, next: () => Promise<void>) => {
      c.set('orgId', 'org-a');
      c.set('orgMember', { role: caller.role } as never);
      await next();
    },
}));

const get = (path: string) =>
  createMetricsRoutes({
    // The routes themselves ask the database nothing.
    sql: vi.fn() as unknown as Sql,
    auth: {} as never,
  }).request(path);

beforeEach(() => {
  caller.role = 'member';
  userLimit.mockReset().mockResolvedValue(undefined);
  reads.project.mockReset().mockResolvedValue({ series: [] });
  reads.report.mockReset().mockResolvedValue(new Response('%PDF'));
});

describe('the metrics that take a while', () => {
  it('answers a member the figures of one project, counted against their own limit [MET-R4]', async () => {
    const response = await get('/projects/p-1?from=2026-12-01&to=2026-12-07');
    expect(response.status).toBe(200);
    expect(userLimit).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      'metrics:project',
      'mia',
    );
    // A question that makes no sense costs nothing.
    expect((await get('/projects/p-1?from=yesterday')).status).toBe(400);
    expect(userLimit).toHaveBeenCalledOnce();
  });

  it.each([
    ['/projects/p-1', 'member', reads.project],
    ['/report', 'admin', reads.report],
  ])(
    'reads nothing of %s for somebody who asked too often',
    async (path, role, read) => {
      caller.role = role;
      userLimit.mockRejectedValue(
        new RateLimitExceededError('Rate limit exceeded.', 4_000),
      );
      const limited = await get(path);
      expect(limited.status).toBe(429);
      expect(limited.headers.get('retry-after')).toBe('4');
      expect(read).not.toHaveBeenCalled();
    },
  );

  it('lets no fault of the limit itself pass for a refusal', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    userLimit.mockRejectedValue(new Error('the database is away'));
    expect((await get('/projects/p-1')).status).toBe(500);
    expect(reads.project).not.toHaveBeenCalled();
  });
});
