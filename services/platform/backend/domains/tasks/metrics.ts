import { taskAgentReviewReceiptSchema } from '@tale/shared/schemas/task-review';
import {
  dayStart,
  daysOf,
  previousRange,
  utcDay,
  type MetricsRange,
} from '@tale/ui/metrics/metrics-range';
import type { Sql } from 'postgres';

import type {
  OpenTasks,
  ProjectDay,
  ProjectFigures,
  ProjectMetrics,
} from '../../../lib/shared/project-metrics.ts';
import { readProjectUsage } from '../governance/usage-metrics.ts';
import {
  loadProjectOrThrow,
  type ProjectAuthContext,
} from '../projects/service.ts';
import { assertTaskReadable } from './service.ts';

/**
 * One project's delivery figures for the projects metrics page, re-derived AT
 * READ TIME from the project's rows, the way the chats and the runs read
 * theirs: no rollup table, no cron, so the figures move with the board. The
 * range and the days before it (the page's comparison) come from one read of
 * each source, folded into one row per UTC day.
 *
 * What each figure is, and where it comes from:
 * - created / completed / cancelled — the task's `created` and
 *   `status.changed` activity rows, on the day they happened.
 * - completed by agents — the completed task's assignee type.
 * - cycle time — completion minus the FIRST move into In progress (or the
 *   claim, when that came first). A task that reached Done without ever being
 *   in progress has none.
 * - open tasks at a day's end, overdue, stale — the task table replayed
 *   backwards through the status and archive changes since then, from its
 *   current state: exact for every day the scan covers, however long ago the
 *   range ended. Archive/restore rows are state toggles, so tied timestamps
 *   need no order; without a scanned transition, the task's archive timestamp
 *   remains the fallback.
 * - agent runs started / failed — `project_agent_runs` by start day.
 * - reviews passed — task reviews (`app.approvals`) that closed approved;
 *   changes requested — a person moving a task out of In review back to an
 *   open status, or an agent's typed requested-changes receipt. An ordinary
 *   agent status move withdraws a review and is not a verdict.
 * - questions — the ones agents asked people (`automation_human_asks`) on
 *   this project's runs, the source of the `agent_escalation` bell.
 * - capped — some source has more rows than one read holds; the newest were
 *   folded and the numbers are lower bounds.
 */

const PROJECT_METRICS_MAX_SCAN = 100_000;
const DAY_MS = 24 * 60 * 60 * 1000;

const OPEN_STATUSES = [
  'backlog',
  'todo',
  'in_progress',
  'in_review',
] as const satisfies readonly (keyof OpenTasks)[];

function isOpenStatus(
  value: string | null | undefined,
): value is keyof OpenTasks {
  return OPEN_STATUSES.some((status) => status === value);
}

/** A task as the fold reads it (every project task, newest first). */
export interface MetricsTaskRow {
  id: string;
  status: string;
  assigneeType: string | null;
  createdAt: number;
  claimedAt: number | null;
  dueDate: number | null;
  statusChangedAt: number | null;
  archivedAt: number | null;
}

/** A lifecycle or native review activity row in scan range. */
export interface MetricsActivityRow {
  taskId: string;
  action: string;
  fromValue: string | null;
  toValue: string | null;
  actorType: string;
  createdAt: number;
}

/** A project-agent run in scan range. */
export interface MetricsRunRow {
  status: string;
  startedAt: number;
}

export interface ProjectMetricsSources {
  tasks: MetricsTaskRow[];
  activity: MetricsActivityRow[];
  /** First move into In progress per task id — the cycle-time clock start. */
  firstInProgressAt: ReadonlyMap<string, number>;
  runs: MetricsRunRow[];
  /** When each task review closed approved. */
  reviewsPassedAt: number[];
  /** When each agent question to a person was raised. */
  questionsAt: number[];
  /** Some source overflowed its page: the figures are lower bounds. */
  capped: boolean;
}

function isAgentChangesRequested(row: MetricsActivityRow): boolean {
  if (
    row.action !== 'review.responded' ||
    row.actorType !== 'agent' ||
    row.toValue === null
  )
    return false;
  try {
    const value: unknown = JSON.parse(row.toValue);
    const receipt = taskAgentReviewReceiptSchema.safeParse(value);
    return (
      receipt.success &&
      receipt.data.taskId === row.taskId &&
      receipt.data.decision === 'request_changes' &&
      receipt.data.status === 'todo'
    );
  } catch {
    return false;
  }
}

function noFigures(): ProjectFigures {
  return {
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
}

const FIGURES = [
  'created',
  'completed',
  'completedByAgents',
  'cancelled',
  'cycleMs',
  'cycleCount',
  'agentRuns',
  'agentRunsFailed',
  'reviewsPassed',
  'changesRequested',
  'questions',
] as const satisfies readonly (keyof ProjectFigures)[];

function sumOf(days: readonly ProjectFigures[]): ProjectFigures {
  const total = noFigures();
  for (const day of days) {
    for (const figure of FIGURES) total[figure] += day[figure];
  }
  return total;
}

/** The earliest move into In progress: the first status change there, or
 *  the claim when it came first. */
function cycleStartOf(
  task: MetricsTaskRow,
  firstInProgressAt: ReadonlyMap<string, number>,
): number | undefined {
  const moved = firstInProgressAt.get(task.id);
  const claimed = task.claimedAt ?? undefined;
  if (moved === undefined) return claimed;
  if (claimed === undefined) return moved;
  return Math.min(moved, claimed);
}

/**
 * The board as each day ended: open tasks by status, the overdue and the
 * stale ones among them. Every task is walked back from its current state
 * through its own status and archive changes, the newest first, and each
 * stretch between two of them is counted by the days it covers, not day by
 * day: a year of a large project is one pass over its tasks and changes.
 */
function countBoard(
  sources: ProjectMetricsSources,
  days: readonly ProjectDay[],
): void {
  const first = days[0];
  if (first === undefined) return;
  const start = dayStart(first.day);
  const count = days.length;
  /** The first day that ends after this moment; `count` for none here. */
  const dayOf = (at: number) =>
    Math.min(count, Math.max(0, Math.floor((at - start) / DAY_MS)));
  /** Per figure, how many tasks more or fewer count from a day on. */
  const steps = () => new Int32Array(count + 1);
  const open = {
    backlog: steps(),
    todo: steps(),
    in_progress: steps(),
    in_review: steps(),
  } satisfies Record<keyof OpenTasks, Int32Array>;
  const overdue = steps();
  const stale = steps();
  const cover = (figure: Int32Array, from: number, to: number) => {
    if (from >= to) return;
    figure[from] = (figure[from] ?? 0) + 1;
    figure[to] = (figure[to] ?? 0) - 1;
  };

  const changes = new Map<string, MetricsActivityRow[]>();
  for (const change of sources.activity
    .filter((row) =>
      ['status.changed', 'archived', 'restored'].includes(row.action),
    )
    .toSorted((a, b) => b.createdAt - a.createdAt)) {
    const own = changes.get(change.taskId);
    if (own === undefined) changes.set(change.taskId, [change]);
    else own.push(change);
  }

  for (const task of sources.tasks) {
    const own = changes.get(task.id) ?? [];
    const moves = own.filter((change) => change.action === 'status.changed');
    const born = dayOf(task.createdAt);
    const due = task.dueDate === null ? count : dayOf(task.dueDate);
    const archivedFrom =
      task.archivedAt === null ? count : dayOf(task.archivedAt);
    let status: string = task.status;
    let undone = 0;
    /** Unknown until an archive or a restore is undone: up to there, the
     * task's own stamp says since when it is archived. */
    let archived: boolean | undefined;
    let until = count;
    for (let i = 0; i <= own.length; i += 1) {
      // The change this stretch began with; none for the one before them all.
      const change = own[i];
      const since = change === undefined ? 0 : dayOf(change.createdAt);
      const from = Math.max(since, born);
      const to =
        archived === undefined
          ? Math.min(until, archivedFrom)
          : archived
            ? 0
            : until;
      if (isOpenStatus(status)) {
        cover(open[status], from, to);
        cover(overdue, Math.max(from, due), to);
        if (status === 'in_progress') {
          // No scanned change on the task: the row's own stamp is exact.
          // Every scanned change undone: the real last move predates the
          // scan, and the creation is a lower bound that answers "stale" the
          // same way.
          const lastMove =
            moves[undone]?.createdAt ??
            (moves.length === 0
              ? (task.statusChangedAt ?? task.createdAt)
              : task.createdAt);
          // A whole day without a move: from the second day's end on.
          const idle = Math.floor((lastMove - start) / DAY_MS) + 1;
          cover(stale, Math.max(from, idle), to);
        }
      }
      if (change === undefined) break;
      until = since;
      if (change.action === 'status.changed') {
        undone += 1;
        if (change.fromValue !== null) status = change.fromValue;
      } else {
        archived = !(archived ?? task.archivedAt !== null);
      }
    }
  }

  const running = { ...first.open, overdue: 0, stale: 0 };
  for (const [i, day] of days.entries()) {
    for (const status of OPEN_STATUSES) {
      running[status] += open[status][i] ?? 0;
      day.open[status] = running[status];
    }
    running.overdue += overdue[i] ?? 0;
    running.stale += stale[i] ?? 0;
    day.overdue = running.overdue;
    day.stale = running.stale;
  }
}

/**
 * Fold the loaded sources into the range's days and the days before it. Pure:
 * the range is an argument, so the fold is testable without a clock or a
 * database. Rows outside both (a source read up to now, for the replay) are
 * no figure of theirs.
 */
export function foldProjectTaskMetrics(
  sources: ProjectMetricsSources,
  range: MetricsRange,
): { series: ProjectDay[]; previous: ProjectFigures } {
  const days = new Map<string, ProjectDay>(
    daysOf(range).map((day) => [
      day,
      {
        day,
        ...noFigures(),
        open: { backlog: 0, todo: 0, in_progress: 0, in_review: 0 },
        overdue: 0,
        stale: 0,
      },
    ]),
  );
  const earlier = new Map<string, ProjectFigures>(
    daysOf(previousRange(range)).map((day) => [day, noFigures()]),
  );
  const figuresOn = (ts: number): ProjectFigures | undefined => {
    const day = utcDay(ts);
    return days.get(day) ?? earlier.get(day);
  };

  const tasks = new Map(sources.tasks.map((task) => [task.id, task]));

  // ---- lifecycle: created / completed / cancelled / sent back ------------
  for (const row of sources.activity) {
    const day = figuresOn(row.createdAt);
    if (day === undefined) continue;
    if (row.action === 'created') {
      day.created += 1;
      continue;
    }
    if (isAgentChangesRequested(row)) {
      day.changesRequested += 1;
      continue;
    }
    if (row.action !== 'status.changed') continue;
    if (row.toValue === 'done') {
      day.completed += 1;
      const task = tasks.get(row.taskId);
      if (task !== undefined) {
        if (task.assigneeType === 'agent') day.completedByAgents += 1;
        const cycleStart = cycleStartOf(task, sources.firstInProgressAt);
        if (cycleStart !== undefined && cycleStart <= row.createdAt) {
          day.cycleMs += row.createdAt - cycleStart;
          day.cycleCount += 1;
        }
      }
    } else if (row.toValue === 'cancelled') {
      day.cancelled += 1;
    }
    if (
      row.fromValue === 'in_review' &&
      row.actorType === 'user' &&
      isOpenStatus(row.toValue) &&
      row.toValue !== 'in_review'
    ) {
      day.changesRequested += 1;
    }
  }

  // ---- agent runs, reviews, questions: on the day they started -----------
  for (const run of sources.runs) {
    const day = figuresOn(run.startedAt);
    if (day === undefined) continue;
    day.agentRuns += 1;
    if (run.status === 'failed') day.agentRunsFailed += 1;
  }
  for (const at of sources.reviewsPassedAt) {
    const day = figuresOn(at);
    if (day !== undefined) day.reviewsPassed += 1;
  }
  for (const at of sources.questionsAt) {
    const day = figuresOn(at);
    if (day !== undefined) day.questions += 1;
  }

  countBoard(sources, [...days.values()]);
  return { series: [...days.values()], previous: sumOf([...earlier.values()]) };
}

async function loadProjectMetricsSources(
  sql: Sql,
  organizationId: string,
  projectId: string,
  range: MetricsRange,
): Promise<ProjectMetricsSources> {
  const scanStart = dayStart(previousRange(range).from);
  const scanEnd = dayStart(range.to) + DAY_MS;
  const pageSize = PROJECT_METRICS_MAX_SCAN + 1;
  let capped = false;
  const page = <T>(rows: T[]): T[] => {
    if (rows.length > PROJECT_METRICS_MAX_SCAN) capped = true;
    return rows.slice(0, PROJECT_METRICS_MAX_SCAN);
  };

  const [taskRows, activityRows, runRows, reviewRows, questionRows] =
    await Promise.all([
      sql<MetricsTaskRow[]>`
        SELECT id, status, assignee_type AS "assigneeType",
               created_at_ms::float8 AS "createdAt",
               claimed_at_ms::float8 AS "claimedAt",
               due_date_ms::float8 AS "dueDate",
               status_changed_at_ms::float8 AS "statusChangedAt",
               archived_at_ms::float8 AS "archivedAt"
        FROM app.tasks
        WHERE org_id = ${organizationId} AND project_id = ${projectId}
        ORDER BY created_at_ms DESC
        LIMIT ${pageSize}
      `,
      // Up to now, not to the range's end: the board as a past day ended is
      // today's board with every change since then undone.
      sql<MetricsActivityRow[]>`
        SELECT task_id AS "taskId", action, from_value AS "fromValue",
               to_value AS "toValue",
               actor_type AS "actorType", created_at_ms::float8 AS "createdAt"
        FROM app.task_activity
        WHERE org_id = ${organizationId} AND project_id = ${projectId}
          AND created_at_ms >= ${scanStart}
          AND action IN ('created', 'status.changed', 'review.responded', 'archived', 'restored')
        ORDER BY created_at_ms DESC
        LIMIT ${pageSize}
      `,
      sql<MetricsRunRow[]>`
        SELECT status, started_at_ms::float8 AS "startedAt"
        FROM app.project_agent_runs
        WHERE org_id = ${organizationId} AND project_id = ${projectId}
          AND started_at_ms >= ${scanStart} AND started_at_ms < ${scanEnd}
        ORDER BY started_at_ms DESC
        LIMIT ${pageSize}
      `,
      sql<{ at: number }[]>`
        SELECT a.reviewed_at_ms::float8 AS "at"
        FROM app.approvals a
        JOIN app.tasks t ON t.id = a.resource_id
        WHERE a.org_id = ${organizationId}
          AND a.resource_type = 'task_review' AND a.status = 'completed'
          AND t.project_id = ${projectId}
          AND a.reviewed_at_ms >= ${scanStart} AND a.reviewed_at_ms < ${scanEnd}
        ORDER BY a.reviewed_at_ms DESC
        LIMIT ${pageSize}
      `,
      sql<{ at: number }[]>`
        SELECT a.created_at_ms::float8 AS "at"
        FROM app.automation_human_asks a
        JOIN app.automation_runs r ON r.id = a.run_id
        LEFT JOIN app.tasks t ON t.id = a.task_id
        WHERE a.org_id = ${organizationId}
          AND a.created_at_ms >= ${scanStart} AND a.created_at_ms < ${scanEnd}
          AND (r.project_id = ${projectId} OR t.project_id = ${projectId})
        ORDER BY a.created_at_ms DESC
        LIMIT ${pageSize}
      `,
    ]);
  const activity = page(activityRows);
  const completedIds = [
    ...new Set(
      activity
        .filter(
          (row) => row.action === 'status.changed' && row.toValue === 'done',
        )
        .map((row) => row.taskId),
    ),
  ];
  const firstInProgressAt = new Map<string, number>();
  if (completedIds.length > 0) {
    const starts = await sql<{ taskId: string; at: number }[]>`
      SELECT task_id AS "taskId", min(created_at_ms)::float8 AS "at"
      FROM app.task_activity
      WHERE task_id = ANY(${completedIds})
        AND action = 'status.changed' AND to_value = 'in_progress'
      GROUP BY task_id
    `;
    for (const row of starts) firstInProgressAt.set(row.taskId, row.at);
  }
  return {
    tasks: page(taskRows),
    activity,
    firstInProgressAt,
    runs: page(runRows),
    reviewsPassedAt: page(reviewRows).map((row) => row.at),
    questionsAt: page(questionRows).map((row) => row.at),
    capped,
  };
}

/**
 * One project's metrics: the caller must be able to read the project's tasks
 * (`assertTaskReadable`), then the range folds from the live rows. Throws the
 * tasks/projects domain errors the route maps.
 */
export async function getProjectTaskMetrics(
  sql: Sql,
  auth: ProjectAuthContext,
  projectId: string,
  range: MetricsRange,
): Promise<ProjectMetrics> {
  const project = await loadProjectOrThrow(sql, projectId);
  assertTaskReadable(project, auth);
  const [sources, usage] = await Promise.all([
    loadProjectMetricsSources(sql, project.organizationId, projectId, range),
    readProjectUsage(sql, {
      organizationId: project.organizationId,
      projectId,
      range,
    }),
  ]);
  const { series, previous } = foldProjectTaskMetrics(sources, range);
  return {
    range,
    previousRange: previousRange(range),
    project: { id: project.id, name: project.name },
    summary: sumOf(series),
    previous,
    series,
    usage,
    capped: sources.capped,
  };
}
