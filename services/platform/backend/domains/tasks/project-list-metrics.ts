import {
  dayStart,
  daysOf,
  previousRange,
  utcDay,
  type MetricsRange,
} from '@tale/ui/metrics/metrics-range';
import type { Sql } from 'postgres';

import type {
  DeliveryFigures,
  ProjectListMetrics,
} from '../../../lib/shared/project-metrics.ts';
import { readProjectsUsage } from '../governance/usage-metrics.ts';
import { listProjects, type ProjectAuthContext } from '../projects/service.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

function noFigures(): DeliveryFigures {
  return {
    created: 0,
    completed: 0,
    completedByAgents: 0,
    cancelled: 0,
    cycleMs: 0,
    cycleCount: 0,
    agentRuns: 0,
    agentRunsFailed: 0,
  };
}

function add(to: DeliveryFigures, from: Partial<DeliveryFigures>): void {
  to.created += from.created ?? 0;
  to.completed += from.completed ?? 0;
  to.completedByAgents += from.completedByAgents ?? 0;
  to.cancelled += from.cancelled ?? 0;
  to.cycleMs += from.cycleMs ?? 0;
  to.cycleCount += from.cycleCount ?? 0;
  to.agentRuns += from.agentRuns ?? 0;
  to.agentRunsFailed += from.agentRunsFailed ?? 0;
}

/**
 * What every project the caller may read delivered in a range, side by side:
 * the same figures, by the same rules, as the page of one of them
 * (`metrics.ts`), added up in the database.
 */
export async function getProjectListMetrics(
  sql: Sql,
  auth: ProjectAuthContext,
  range: MetricsRange,
  only?: readonly string[],
): Promise<ProjectListMetrics> {
  const scanStart = dayStart(previousRange(range).from);
  const start = dayStart(range.from);
  const end = dayStart(range.to) + DAY_MS;
  const readable = await listProjects(sql, auth, {
    includeArchived: true,
    summary: true,
  });
  const projects =
    only === undefined
      ? readable
      : readable.filter((project) => only.includes(project.id));
  const ids = projects.map((project) => project.id);

  const [moves, runs, usage] = await Promise.all([
    sql<
      (Omit<DeliveryFigures, 'agentRuns' | 'agentRunsFailed'> & {
        projectId: string | null;
        current: boolean;
        day: number | null;
      })[]
    >`
      WITH moved AS (
        SELECT a.created_at_ms >= ${start} AS "current",
               (a.created_at_ms / ${DAY_MS}::bigint)::int AS day,
               a.project_id, a.task_id, a.action, a.created_at_ms AS at,
               -- A task filed as done was never finished here: it is a
               -- created one, on this list as on its project's page.
               CASE WHEN a.action = 'status.changed' THEN a.to_value END
                 AS to_value
        FROM app.task_activity a
        WHERE a.org_id = ${auth.organizationId}
          AND a.project_id = ANY(${ids}::text[])
          AND a.created_at_ms >= ${scanStart} AND a.created_at_ms < ${end}
          AND (a.action = 'created' OR (a.action = 'status.changed'
            AND a.to_value IN ('done', 'cancelled')))
      ), timed AS (
        SELECT moved.*, t.assignee_type,
               CASE WHEN moved.to_value = 'done'
                 THEN moved.at - least(t.claimed_at_ms, (
                   SELECT min(s.created_at_ms) FROM app.task_activity s
                   WHERE s.task_id = moved.task_id
                     AND s.action = 'status.changed'
                     AND s.to_value = 'in_progress'))
               END AS cycle
        FROM moved LEFT JOIN app.tasks t ON t.id = moved.task_id
      )
      SELECT project_id AS "projectId", "current", day,
             count(*) FILTER (WHERE action = 'created')::int AS created,
             count(*) FILTER (WHERE to_value = 'done')::int AS completed,
             count(*) FILTER (WHERE to_value = 'done'
               AND assignee_type = 'agent')::int AS "completedByAgents",
             count(*) FILTER (WHERE to_value = 'cancelled')::int AS cancelled,
             coalesce(sum(cycle) FILTER (WHERE cycle >= 0), 0)::float8
               AS "cycleMs",
             count(*) FILTER (WHERE cycle >= 0)::int AS "cycleCount"
      FROM timed
      GROUP BY GROUPING SETS (("current", project_id), ("current", day))
    `,
    sql<
      {
        projectId: string;
        current: boolean;
        agentRuns: number;
        agentRunsFailed: number;
      }[]
    >`
      SELECT project_id AS "projectId", started_at_ms >= ${start} AS "current",
             count(*)::int AS "agentRuns",
             count(*) FILTER (WHERE status = 'failed')::int AS "agentRunsFailed"
      FROM app.project_agent_runs
      WHERE org_id = ${auth.organizationId}
        AND project_id = ANY(${ids}::text[])
        AND started_at_ms >= ${scanStart} AND started_at_ms < ${end}
      GROUP BY 1, 2
    `,
    readProjectsUsage(sql, auth.organizationId, range),
  ]);

  const summary = noFigures();
  const previous = noFigures();
  const byProject = new Map(ids.map((id) => [id, noFigures()]));
  const days = new Map(
    daysOf(range).map((day) => [
      day,
      { day, created: 0, completed: 0, cancelled: 0 },
    ]),
  );
  const count = (
    projectId: string,
    current: boolean,
    figures: Partial<DeliveryFigures>,
  ) => {
    add(current ? summary : previous, figures);
    const row = byProject.get(projectId);
    if (current && row !== undefined) add(row, figures);
  };
  for (const { projectId, current, day, ...figures } of moves) {
    if (projectId !== null) {
      count(projectId, current, figures);
      continue;
    }
    const point = days.get(utcDay((day ?? 0) * DAY_MS));
    if (!current || point === undefined) continue;
    point.created += figures.created;
    point.completed += figures.completed;
    point.cancelled += figures.cancelled;
  }
  for (const { projectId, current, ...figures } of runs) {
    count(projectId, current, figures);
  }

  const unused = {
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
  return {
    range,
    previousRange: previousRange(range),
    summary,
    previous,
    series: [...days.values()],
    projects: projects
      .map((project) =>
        Object.assign(
          {
            projectId: project.id,
            name: project.name,
            archived: project.archivedAt !== null,
            usage: usage.get(project.id) ?? unused,
          },
          byProject.get(project.id) ?? noFigures(),
        ),
      )
      .filter(
        (row) =>
          !row.archived ||
          row.created + row.completed + row.cancelled + row.agentRuns > 0 ||
          row.usage.requests > 0,
      )
      .toSorted(
        (a, b) =>
          b.completed - a.completed ||
          b.usage.listCostCents - a.usage.listCostCents ||
          a.name.localeCompare(b.name),
      ),
  };
}
