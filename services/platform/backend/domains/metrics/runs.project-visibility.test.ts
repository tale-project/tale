// @vitest-environment node

/**
 * The automation figures the MCP tool answers follow the run lists'
 * visibility rule (AUTO-R27): every part of the answer counts organization
 * runs and the runs of projects the caller can read. The database is a double
 * that applies the statement's project limit and groups what is left; the
 * PostgreSQL run of the same statement is in
 * `../automations/project-visibility.integration.ts`.
 */

import type { Sql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const PROJECT = 'p-team';
const DAY_MS = 86_400_000;

const reader = vi.hoisted(() => ({ role: 'member', projects: [] as string[] }));

vi.mock('../projects/service.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../projects/service.ts')>()),
  getProjectAuthContext: vi.fn(async () => ({
    organizationId: 'o1',
    userId: 'u1',
    role: reader.role,
    teamIds: [],
  })),
  listProjects: vi.fn(async () => reader.projects.map((id) => ({ id }))),
}));

import { dispatchPlatformTool } from '../mcp/platform-tools.ts';

interface Totals {
  total: number;
  success: number;
  failed: number;
  successRate: number;
  avgDurationSeconds: number;
}
interface Metrics {
  summary: Totals & { lastRun: number | null; capped: boolean };
  previousSummary: Totals;
  series: { dateKey: string; success: number; failed: number }[];
  topAutomations: (Totals & { name: string })[];
}

interface Run {
  name: string;
  projectId: string | null;
  status: string;
  startedAt: number;
  durationMs: number;
}

let runs: Run[] = [];

/** Answers the runs statement: the runs its project limit lets through (all of
 * them without one), one row per run in each of its two groupings. */
const sql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
  if (!strings.join('?').includes('FROM app.automation_runs')) return [];
  const limit = strings.findIndex((part) =>
    /project_id IS NULL\s+OR r\.project_id = ANY\($/.test(part),
  );
  const allowed = limit === -1 ? null : (values[limit] as string[] | null);
  const start = values[0] as number;
  return runs
    .filter(
      (run) =>
        allowed === null ||
        run.projectId === null ||
        allowed.includes(run.projectId),
    )
    .flatMap((run) => {
      const row = {
        current: run.startedAt >= start,
        status: run.status,
        runs: 1,
        ended: 1,
        durationMs: run.durationMs,
        lastAt: run.startedAt,
      };
      return [
        {
          ...row,
          section: 'day',
          day: Math.floor(run.startedAt / DAY_MS),
          name: null,
        },
        { ...row, section: 'automation', day: null, name: run.name },
      ];
    });
}) as unknown as Sql;

const read = async () =>
  (await dispatchPlatformTool(
    sql,
    {
      organizationId: 'o1',
      orgSlug: 'acme',
      userId: 'u1',
      role: reader.role,
      credential: { kind: 'api-key', apiKeyId: 'k1' },
    },
    'get_automation_metrics',
    { periodDays: 7 },
  )) as Metrics;

const run = (
  name: string,
  projectId: string | null,
  status: string,
  daysAgo: number,
  durationMs: number,
): Run => ({
  name,
  projectId,
  status,
  startedAt: Date.now() - daysAgo * DAY_MS,
  durationMs,
});

beforeEach(() => {
  reader.role = 'member';
  reader.projects = [];
  runs = [
    run('ops/org', null, 'success', 2, 1_000),
    run('ops/team', PROJECT, 'failed', 1, 9_000),
    // The days before.
    run('ops/org', null, 'success', 9, 1_000),
    run('ops/team', PROJECT, 'failed', 8, 9_000),
  ];
});

const inSeries = (metrics: Metrics) =>
  metrics.series.reduce(
    (sum, day) => ({
      success: sum.success + day.success,
      failed: sum.failed + day.failed,
    }),
    { success: 0, failed: 0 },
  );

describe('automation figures follow the visibility rule [AUTO-R27]', () => {
  it('count organization runs alone for a member outside the project', async () => {
    const metrics = await read();
    const organizationOnly = {
      total: 1,
      success: 1,
      failed: 0,
      successRate: 100,
      avgDurationSeconds: 1,
    };
    expect(metrics.summary).toMatchObject({
      ...organizationOnly,
      lastRun: runs[0]?.startedAt,
      capped: false,
    });
    expect(metrics.previousSummary).toMatchObject(organizationOnly);
    expect(inSeries(metrics)).toEqual({ success: 1, failed: 0 });
    expect(metrics.topAutomations).toMatchObject([
      { name: 'ops/org', ...organizationOnly },
    ]);
    expect(JSON.stringify(metrics)).not.toContain('ops/team');
  });

  it.each([
    ['a member inside the project', 'member', [PROJECT]],
    ['an admin', 'admin', []],
    ['an owner', 'owner', []],
  ])('count every run for %s', async (_who, role, projects) => {
    reader.role = role;
    reader.projects = projects;
    const metrics = await read();
    const both = {
      total: 2,
      success: 1,
      failed: 1,
      successRate: 50,
      avgDurationSeconds: 5,
    };
    expect(metrics.summary).toMatchObject({
      ...both,
      lastRun: runs[1]?.startedAt,
    });
    expect(metrics.previousSummary).toMatchObject(both);
    expect(inSeries(metrics)).toEqual({ success: 1, failed: 1 });
    expect(metrics.topAutomations.map((row) => row.name)).toEqual([
      'ops/org',
      'ops/team',
    ]);
  });
});
