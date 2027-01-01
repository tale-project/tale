import {
  daysOf,
  previousRange,
  type MetricsRange,
} from '@tale/ui/metrics/metrics-range';
import type { Sql } from 'postgres';

import { AUTOMATION_SUBJECT_ID } from '../../../lib/shared/constants/usage.ts';
import {
  AGENT_RUN_FACETS,
  AUTOMATION_RUN_FACETS,
  narrowsBeyond,
  pickFacets,
} from '../../../lib/shared/metrics-filter.ts';
import type {
  AgentRow,
  AgentRunFigures,
  AgentRunMetrics,
  AgentRuntimeRow,
  AutomationRow,
  AutomationRunFigures,
  AutomationRunMetrics,
  RunFigures,
  RunMetrics,
  RunPoint,
} from '../../../lib/shared/run-metrics.ts';
import {
  SANDBOX_AGENT_OP_KINDS,
  WORKFLOW_AGENT_OP_KIND,
} from '../../core/sandbox/session_constants.ts';
import {
  classifyOutcome,
  NO_OUTCOME_RESULT_STATUSES,
} from '../sandbox/external-turn-outcome.ts';
import {
  agentNames,
  DAY_MS,
  dayOfEpoch,
  facetValues,
  peopleOf,
  scanWindow,
  type MetricsQuery,
} from './scope.ts';

function noRuns(): RunFigures {
  return { runs: 0, succeeded: 0, failed: 0, timedOut: 0, cancelled: 0 };
}

function pointsOf(range: MetricsRange): Map<string, RunPoint> {
  return new Map(daysOf(range).map((day) => [day, { day, ...noRuns() }]));
}

/** The most runs first, then by name: the order never moves between reads. */
function ranked<Row extends RunFigures>(
  rows: Iterable<Row>,
  nameOf: (row: Row) => string,
): Row[] {
  return [...rows].toSorted(
    (a, b) => b.runs - a.runs || nameOf(a).localeCompare(nameOf(b)),
  );
}

/** The runs page's read: the project agents' and automations' agent turns, and
 * the automations' runs. Of the whole organization, so every door to it admits
 * owners and admins only (MET-R4). */
export async function readRunMetrics(
  sql: Sql,
  organizationId: string,
  { range, filter = {} }: MetricsQuery,
): Promise<RunMetrics> {
  const people = await peopleOf(sql, organizationId, filter);
  const [agents, automations] = await Promise.all([
    readAgentRuns(sql, organizationId, { range, filter }, people),
    narrowsBeyond(pickFacets(filter, AGENT_RUN_FACETS), AUTOMATION_RUN_FACETS)
      ? null
      : readAutomationRuns(
          sql,
          organizationId,
          { range, filter, readableProjects: 'all' },
          people,
        ),
  ]);
  return { range, previousRange: previousRange(range), agents, automations };
}

type AgentSection = 'day' | 'runtime' | 'agent';

/**
 * Every agent turn that ended, by how it ended: the ones of the range and of
 * the days before it. A turn is named by the runtime its op records — the
 * session's `agent_kind` is a stamp from its creation, which a standing
 * session keeps while its agent changes runtimes, so it only stands in for
 * the ops of releases that recorded none. A session id may have had several
 * incarnations: the newest of this organization speaks. A start that failed
 * before there was a session still counts; one parked on a question or
 * waiting for sandbox room is no turn yet.
 */
async function readAgentRuns(
  sql: Sql,
  organizationId: string,
  { range, filter }: Required<MetricsQuery>,
  people: string[] | null,
): Promise<AgentRunMetrics> {
  const { scanStart, start, end } = scanWindow(range);
  const projects = facetValues(filter, 'project');
  const runtimes = facetValues(filter, 'runtime');
  const providers = facetValues(filter, 'provider');
  const models = facetValues(filter, 'model');
  const agents = facetValues(filter, 'agent');
  const turns = sql`
    turn AS (
      SELECT o.started_at_ms >= ${start} AS "current",
             (o.started_at_ms / ${DAY_MS}::bigint)::int AS day,
             o.agent_result_status AS result, o.status,
             coalesce(o.harness, session.agent_kind) AS runtime,
             o.agent_slug AS agent,
             o.kind = ${WORKFLOW_AGENT_OP_KIND} AS automation,
             coalesce(o.continuation_count, 0) > 0 AS resumed,
             o.finished_at_ms - o.started_at_ms AS duration,
             o.started_at_ms AS at
      FROM app.sandbox_session_ops o
      LEFT JOIN LATERAL (
        SELECT agent_kind FROM app.sandbox_sessions
        WHERE org_id = o.org_id AND session_id = o.session_id
          AND o.harness IS NULL
        ORDER BY created_at_ms DESC, id DESC
        LIMIT 1
      ) session ON true
      WHERE o.org_id = ${organizationId}
        AND o.kind = ANY(${[...SANDBOX_AGENT_OP_KINDS]})
        AND o.finished_at_ms IS NOT NULL
        AND o.started_at_ms >= ${scanStart} AND o.started_at_ms < ${end}
        AND (o.agent_result_status IS NULL
          OR o.agent_result_status <> ALL(${[...NO_OUTCOME_RESULT_STATUSES]}))
        AND (${people}::text[] IS NULL OR o.user_id = ANY(${people}::text[]))
        AND (${projects}::text[] IS NULL
          OR o.project_ids && ${projects}::text[])
        AND (${agents}::text[] IS NULL OR o.agent_slug = ANY(${agents}::text[]))
        AND (${runtimes}::text[] IS NULL
          OR coalesce(o.harness, session.agent_kind) = ANY(${runtimes}::text[]))
        -- model_ref is <provider>/<gateway provider>/<model>, or without the
        -- middle one, as splitModelRef reads it.
        AND (${providers}::text[] IS NULL
          OR split_part(o.model_ref, '/', 1) = ANY(${providers}::text[]))
        AND (${models}::text[] IS NULL
          OR regexp_replace(o.model_ref, '^[^/]+/([^/]+/)?', '')
            = ANY(${models}::text[]))
    )
  `;
  const [counts, durations] = await Promise.all([
    sql<
      {
        section: AgentSection;
        current: boolean;
        day: number | null;
        runtime: string | null;
        agent: string | null;
        automation: boolean | null;
        result: string | null;
        status: string;
        runs: number;
        resumed: number;
        lastAt: number;
      }[]
    >`
      WITH ${turns}
      SELECT CASE WHEN GROUPING(day) = 0 THEN 'day'
                  WHEN GROUPING(runtime) = 0 THEN 'runtime'
                  ELSE 'agent' END AS section,
             "current", day, runtime, agent, automation, result, status,
             count(*)::int AS runs,
             count(*) FILTER (WHERE resumed)::int AS resumed,
             max(at)::float8 AS "lastAt"
      FROM turn
      GROUP BY GROUPING SETS (
        ("current", day, result, status),
        ("current", runtime, result, status),
        ("current", agent, automation, result, status))
    `,
    sql<
      {
        section: AgentSection;
        current: boolean;
        runtime: string | null;
        agent: string | null;
        automation: boolean | null;
        medianMs: number;
        p95Ms: number;
      }[]
    >`
      WITH ${turns}
      SELECT CASE WHEN GROUPING(runtime) = 0 THEN 'runtime'
                  WHEN GROUPING(agent) = 0 THEN 'agent'
                  ELSE 'day' END AS section,
             "current", runtime, agent, automation,
             percentile_disc(0.5) WITHIN GROUP (ORDER BY duration)::float8
               AS "medianMs",
             percentile_disc(0.95) WITHIN GROUP (ORDER BY duration)::float8
               AS "p95Ms"
      FROM turn
      GROUP BY GROUPING SETS (
        ("current"), ("current", runtime), ("current", agent, automation))
    `,
  ]);

  const none = (): AgentRunFigures => ({
    ...noRuns(),
    medianMs: null,
    p95Ms: null,
  });
  const summary = { ...none(), resumed: 0 };
  const previous = none();
  const days = pointsOf(range);
  const byRuntime = new Map<string | null, AgentRuntimeRow>();
  const byAgent = new Map<string, AgentRow>();
  const agentKey = (row: { agent: string | null; automation: unknown }) =>
    `${String(row.automation)}\n${row.agent ?? ''}`;

  for (const row of counts) {
    const outcome = classifyOutcome(row.result, row.status);
    if (outcome === 'parked') continue;
    const count = (to: RunFigures) => {
      to.runs += row.runs;
      if (outcome === 'completed') to.succeeded += row.runs;
      else if (outcome === 'timeout') to.timedOut += row.runs;
      else if (outcome === 'cancelled') to.cancelled += row.runs;
      else to.failed += row.runs;
    };
    if (row.section === 'day') {
      count(row.current ? summary : previous);
      if (!row.current) continue;
      summary.resumed += row.resumed;
      const point = days.get(dayOfEpoch(row.day ?? 0));
      if (point !== undefined) count(point);
    } else if (!row.current) {
      continue;
    } else if (row.section === 'runtime') {
      const line = byRuntime.get(row.runtime) ?? {
        runtime: row.runtime,
        ...none(),
      };
      count(line);
      byRuntime.set(row.runtime, line);
    } else {
      const line = byAgent.get(agentKey(row)) ?? {
        agent: row.agent,
        automation: row.automation === true,
        lastRunAt: 0,
        ...none(),
      };
      count(line);
      line.lastRunAt = Math.max(line.lastRunAt, row.lastAt);
      byAgent.set(agentKey(row), line);
    }
  }
  for (const { section, current, medianMs, p95Ms, ...row } of durations) {
    const line =
      section === 'day'
        ? current
          ? summary
          : previous
        : !current
          ? undefined
          : section === 'runtime'
            ? byRuntime.get(row.runtime)
            : byAgent.get(agentKey(row));
    if (line !== undefined) Object.assign(line, { medianMs, p95Ms });
  }

  const names = await agentNames(
    sql,
    organizationId,
    [...byAgent.values()].map((row) => (row.automation ? null : row.agent)),
  );
  for (const row of byAgent.values()) {
    const name = row.automation ? undefined : names.get(row.agent ?? '');
    if (name !== undefined) row.displayName = name;
  }
  return {
    summary,
    previous,
    series: [...days.values()],
    runtimes: ranked(byRuntime.values(), (row) => row.runtime ?? ''),
    agents: ranked(byAgent.values(), agentKey),
  };
}

/**
 * Every automation run that started in the range and in the days before it. A
 * test run is none (`mode`). A run that names no project counts in every
 * project its automation is bound to, as its spend does.
 *
 * `readableProjects` says whose figures these are: `all` for an owner or an
 * admin, else the projects the reader can read, and only the runs in one of
 * them or in no project count, in every figure (AUTO-R27).
 */
export async function readAutomationRuns(
  sql: Sql,
  organizationId: string,
  {
    range,
    filter = {},
    mode = 'live',
    readableProjects,
  }: MetricsQuery & {
    mode?: 'live' | 'mock';
    readableProjects: readonly string[] | 'all';
  },
  people: string[] | null = null,
): Promise<AutomationRunMetrics> {
  const { scanStart, start, end } = scanWindow(range);
  const projects = facetValues(filter, 'project');
  const names = facetValues(filter, 'agent');
  const readable = readableProjects === 'all' ? null : [...readableProjects];
  const rows = await sql<
    {
      section: 'day' | 'automation';
      current: boolean;
      day: number | null;
      name: string | null;
      status: string;
      runs: number;
      ended: number;
      durationMs: number;
      lastAt: number;
    }[]
  >`
    WITH run AS (
      SELECT r.started_at_ms >= ${start} AS "current",
             (r.started_at_ms / ${DAY_MS}::bigint)::int AS day,
             r.name, r.status, r.finished_at_ms - r.started_at_ms AS duration,
             r.started_at_ms AS at
      FROM app.automation_runs r
      WHERE r.org_id = ${organizationId} AND r.mode = ${mode}
        AND r.started_at_ms >= ${scanStart} AND r.started_at_ms < ${end}
        AND (${readable}::text[] IS NULL OR r.project_id IS NULL
          OR r.project_id = ANY(${readable}::text[]))
        AND (${names}::text[] IS NULL OR r.name = ANY(${names}::text[]))
        AND (${projects}::text[] IS NULL
          OR r.project_id = ANY(${projects}::text[])
          OR (r.project_id IS NULL AND EXISTS (
            SELECT 1 FROM app.automation_project_bindings b
            WHERE b.org_id = r.org_id AND b.automation_name = r.name
              AND b.project_id = ANY(${projects}::text[]))))
        AND (${people}::text[] IS NULL OR (
          CASE WHEN r.started_by LIKE 'trigger:%' THEN ${AUTOMATION_SUBJECT_ID}
            ELSE regexp_replace(r.started_by, '^(user|api-key):', '')
          END) = ANY(${people}::text[]))
    )
    SELECT CASE WHEN GROUPING(day) = 0 THEN 'day' ELSE 'automation' END
             AS section,
           "current", day, name, status, count(*)::int AS runs,
           count(*) FILTER (WHERE duration IS NOT NULL
             AND status IN ('success', 'failed', 'cancelled'))::int AS ended,
           coalesce(sum(duration) FILTER (
             WHERE status IN ('success', 'failed', 'cancelled')), 0)::float8
             AS "durationMs",
           max(at)::float8 AS "lastAt"
    FROM run
    GROUP BY GROUPING SETS (("current", day, status), ("current", name, status))
  `;

  /** Figures on their way: an average needs its sum until the end. */
  type Tally = AutomationRunFigures & { ended: number; durationMs: number };
  const none = (): Tally => ({
    ...noRuns(),
    running: 0,
    waiting: 0,
    queued: 0,
    averageMs: null,
    ended: 0,
    durationMs: 0,
  });
  const finish = ({ ended, durationMs, ...figures }: Tally) =>
    Object.assign(figures, {
      averageMs: ended === 0 ? null : durationMs / ended,
    });
  const summary = none();
  const previous = none();
  const days = pointsOf(range);
  const byName = new Map<string, Tally & { name: string; lastRunAt: number }>();

  for (const row of rows) {
    const count = (to: RunFigures) => {
      to.runs += row.runs;
      if (row.status === 'success') to.succeeded += row.runs;
      else if (row.status === 'failed') to.failed += row.runs;
      else if (row.status === 'cancelled') to.cancelled += row.runs;
    };
    const tally = (to: Tally) => {
      count(to);
      if (row.status === 'running') to.running += row.runs;
      else if (row.status === 'waiting') to.waiting += row.runs;
      else if (row.status === 'queued') to.queued += row.runs;
      to.ended += row.ended;
      to.durationMs += row.durationMs;
    };
    if (row.section === 'day') {
      tally(row.current ? summary : previous);
      const point = days.get(dayOfEpoch(row.day ?? 0));
      if (row.current && point !== undefined) count(point);
    } else if (row.current && row.name !== null) {
      const line = byName.get(row.name) ?? {
        name: row.name,
        lastRunAt: 0,
        ...none(),
      };
      tally(line);
      line.lastRunAt = Math.max(line.lastRunAt, row.lastAt);
      byName.set(row.name, line);
    }
  }
  return {
    summary: finish(summary),
    previous: finish(previous),
    series: [...days.values()],
    automations: ranked(
      [...byName.values()].map(({ name, lastRunAt, ...tally }): AutomationRow =>
        Object.assign({ name, lastRunAt }, finish(tally)),
      ),
      (row) => row.name,
    ),
  };
}
