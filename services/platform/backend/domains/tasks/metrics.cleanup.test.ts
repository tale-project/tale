import type { Sql } from 'postgres';
import { describe, expect, it, vi } from 'vitest';

import { checkProjectTaskMetrics } from './metrics.integration.ts';
import { getProjectTaskMetrics } from './metrics.ts';

vi.mock('@tale/shared/db/serializable', () => ({
  transactSerializable: async (sql: Sql, run: (tx: Sql) => Promise<unknown>) =>
    run(sql),
}));
vi.mock('./service.ts', () => ({
  archiveTask: async () => {},
  createTask: async () => 'terminal-task',
  restoreTask: async () => {},
}));
vi.mock('./metrics.ts', () => ({ getProjectTaskMetrics: vi.fn() }));

const NOTHING = {
  requests: 0,
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  tokens: 0,
  costCents: 0,
  listCostCents: 0,
};
const NO_WORK = {
  created: 0,
  completed: 0,
  completedByAgents: 0,
  cancelled: 0,
  cycleMs: 0,
  cycleCount: 0,
  agentRuns: 0,
  agentRunsFailed: 0,
  reviewsPassed: 0,
  changesRequested: 0,
  questions: 0,
};
const TODAY = { from: '2026-12-30', to: '2026-12-30' };
const NO_METRICS = {
  range: TODAY,
  previousRange: TODAY,
  project: { id: 'project', name: 'Project' },
  summary: NO_WORK,
  previous: NO_WORK,
  series: [],
  usage: { current: NOTHING, previous: NOTHING, series: [] },
  capped: false,
};

describe('project metrics fixture cleanup', () => {
  it.each(['return', 'throw', 'archive throw'] as const)(
    'deletes all created fixture projects when metrics %s',
    async (outcome) => {
      const projects = new Set<string>();
      const insertedProjects: string[] = [];
      const auditMutations: string[] = [];
      const tag = async (
        strings: TemplateStringsArray,
        ...values: unknown[]
      ) => {
        const query = strings.join('?');
        if (query.includes('app.audit_logs')) {
          auditMutations.push(query);
        }
        if (query.includes('INSERT INTO app.projects')) {
          const projectId = String(values[0]);
          projects.add(projectId);
          insertedProjects.push(projectId);
        }
        if (query.includes('DELETE FROM app.projects')) {
          projects.delete(String(values[0]));
        }
        if (query.includes('INSERT INTO app.automation_runs')) {
          return [{ id: 'automation-run' }];
        }
        if (query.includes('completed_at_ms::float8')) {
          return [{ completedAt: 1 }, { completedAt: 1 }];
        }
        return [];
      };
      const sql = Object.assign(tag, {
        begin: async (run: (tx: typeof tag) => Promise<unknown>) => run(tag),
        json: (value: unknown) => value,
        unsafe: (text: string) => text,
      });
      vi.mocked(getProjectTaskMetrics).mockReset();
      if (outcome !== 'return') {
        vi.mocked(getProjectTaskMetrics).mockRejectedValue(
          new Error('metrics read failed'),
        );
      } else {
        vi.mocked(getProjectTaskMetrics).mockResolvedValue(NO_METRICS);
      }
      if (outcome === 'archive throw') {
        // The reads before the archive's own project: the first one, and one
        // for each project of the list it is compared with.
        for (let read = 0; read < 3; read += 1) {
          vi.mocked(getProjectTaskMetrics).mockResolvedValueOnce(NO_METRICS);
        }
      }
      const run = checkProjectTaskMetrics(
        sql as unknown as Sql,
        { orgId: 'org', userId: 'user' },
        vi.fn(),
      );
      if (outcome !== 'return') {
        await expect(run).rejects.toThrow('metrics read failed');
      } else {
        await run;
      }
      const expectedProjects = outcome === 'throw' ? 2 : 3;
      expect(insertedProjects).toHaveLength(expectedProjects);
      expect(new Set(insertedProjects).size).toBe(expectedProjects);
      expect(projects.size).toBe(0);
      expect(auditMutations).toEqual([]);
    },
  );
});
