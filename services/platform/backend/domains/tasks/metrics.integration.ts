import { randomUUID } from 'node:crypto';

import { transactSerializable } from '@tale/shared/db/serializable';
import {
  addDays,
  utcDay,
  type MetricsRange,
} from '@tale/ui/metrics/metrics-range';
import type { Sql } from 'postgres';

import type { ProjectDay } from '../../../lib/shared/project-metrics.ts';
/** Real Postgres proof of the project metrics fold's SQL: every source row
 * the page's figures come from, joined and bucketed the way the fold says —
 * and that the list of the projects counts the same work the same way. */
import { markAutomationWriterInTx } from '../automations/writer-protocol.ts';
import { getProjectTaskMetrics } from './metrics.ts';
import { getProjectListMetrics } from './project-list-metrics.ts';
import { archiveTask, createTask, restoreTask } from './service.ts';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** The last seven UTC days, today included. */
function lastWeek(now: number): MetricsRange {
  const today = utcDay(now);
  return { from: addDays(today, -6), to: today };
}

export async function checkProjectTaskMetrics(
  sql: Sql,
  ctx: { orgId: string; userId: string },
  record: (name: string, ok: boolean, detail: string) => void,
): Promise<void> {
  const { orgId, userId } = ctx;
  const projectId = randomUUID();
  const terminalProjectId = randomUUID();
  const agentId = randomUUID();
  const agentTaskId = randomUUID();
  const humanTaskId = randomUUID();
  const oldTaskId = randomUUID();
  const automation = `itest-metrics-${randomUUID()}`;
  const now = Date.now();

  await sql`
    INSERT INTO app.projects (id, org_id, name, created_by, created_at_ms, updated_at_ms)
    VALUES (${projectId}, ${orgId}, 'Metrics proof', ${userId}, ${now}, ${now})
  `;
  await sql`
    INSERT INTO app.projects (id, org_id, name, created_by, created_at_ms, updated_at_ms)
    VALUES (${terminalProjectId}, ${orgId}, 'Terminal creation proof', ${userId}, ${now}, ${now})
  `;
  await sql`
    INSERT INTO app.project_agents (id, org_id, project_id, name, harness, model,
      created_by, created_at_ms, updated_at_ms)
    VALUES (${agentId}, ${orgId}, ${projectId}, 'Metrics agent', 'claude-code',
      'itest-model', ${userId}, ${now}, ${now})
  `;
  const terminalTaskIds = await transactSerializable(sql, async (tx) => {
    const doneId = await createTask(
      tx,
      {
        organizationId: orgId,
        userId,
        role: 'owner',
        teamIds: [],
      },
      {
        projectId: terminalProjectId,
        title: 'Created done',
        status: 'done',
      },
    );
    const cancelledId = await createTask(
      tx,
      {
        organizationId: orgId,
        userId,
        role: 'owner',
        teamIds: [],
      },
      {
        projectId: terminalProjectId,
        title: 'Created cancelled',
        status: 'cancelled',
      },
    );
    return { cancelledId, doneId };
  });
  const terminalStamps = await sql<
    { id: string; completedAt: number | null }[]
  >`
    SELECT id, completed_at_ms::float8 AS "completedAt"
    FROM app.tasks
    WHERE id = ${terminalTaskIds.doneId} OR id = ${terminalTaskIds.cancelledId}
  `;
  record(
    'task creation: Done and Cancelled receive completion timestamps',
    terminalStamps.length === 2 &&
      terminalStamps.every(
        (task) => typeof task.completedAt === 'number' && task.completedAt > 0,
      ),
    JSON.stringify(terminalStamps),
  );
  // An agent task filed three days ago: started two days ago, sent back
  // once yesterday, approved an hour ago.
  const agentCreated = now - 3 * DAY;
  const agentStarted = now - 2 * DAY;
  const agentDone = now - HOUR;
  // A human task in progress since five days ago, overdue since four.
  const humanCreated = now - 5 * DAY;
  // A task done long before the scan range: never counted.
  const oldCreated = now - 20 * DAY;
  const tasks = [
    {
      id: agentTaskId,
      status: 'done',
      assigneeType: 'agent',
      assigneeId: agentId,
      createdAt: agentCreated,
      statusChangedAt: agentDone,
      completedAt: agentDone,
      dueDate: null,
    },
    {
      id: humanTaskId,
      status: 'in_progress',
      assigneeType: 'user',
      assigneeId: userId,
      createdAt: humanCreated,
      statusChangedAt: humanCreated,
      completedAt: null,
      dueDate: now - 4 * DAY,
    },
    {
      id: oldTaskId,
      status: 'done',
      assigneeType: 'user',
      assigneeId: userId,
      createdAt: oldCreated,
      statusChangedAt: oldCreated + HOUR,
      completedAt: oldCreated + HOUR,
      dueDate: null,
    },
  ];
  for (const task of tasks) {
    await sql`
      INSERT INTO app.tasks (id, org_id, project_id, title, status, assignee_type,
        assignee_id, rank, status_changed_at_ms, completed_at_ms, due_date_ms,
        created_by, created_by_type, created_at_ms, updated_at_ms)
      VALUES (${task.id}, ${orgId}, ${projectId}, 'Metrics task', ${task.status},
        ${task.assigneeType}, ${task.assigneeId}, 'a0', ${task.statusChangedAt},
        ${task.completedAt}, ${task.dueDate}, ${userId}, 'user',
        ${task.createdAt}, ${task.createdAt})
    `;
  }
  const activity: Array<{
    taskId: string;
    actorType: 'user' | 'agent';
    action: string;
    from: string | null;
    to: string | null;
    at: number;
  }> = [
    {
      taskId: agentTaskId,
      actorType: 'user',
      action: 'created',
      from: null,
      to: 'todo',
      at: agentCreated,
    },
    {
      taskId: agentTaskId,
      actorType: 'user',
      action: 'status.changed',
      from: 'todo',
      to: 'in_progress',
      at: agentStarted,
    },
    {
      taskId: agentTaskId,
      actorType: 'agent',
      action: 'status.changed',
      from: 'in_progress',
      to: 'in_review',
      at: agentStarted + HOUR,
    },
    {
      taskId: agentTaskId,
      actorType: 'user',
      action: 'status.changed',
      from: 'in_review',
      to: 'in_progress',
      at: now - DAY,
    },
    {
      taskId: agentTaskId,
      actorType: 'agent',
      action: 'status.changed',
      from: 'in_progress',
      to: 'in_review',
      at: now - DAY + HOUR,
    },
    {
      taskId: agentTaskId,
      actorType: 'user',
      action: 'status.changed',
      from: 'in_review',
      to: 'done',
      at: agentDone,
    },
    {
      taskId: humanTaskId,
      actorType: 'user',
      action: 'created',
      from: null,
      to: 'in_progress',
      at: humanCreated,
    },
    {
      taskId: oldTaskId,
      actorType: 'user',
      action: 'created',
      from: null,
      to: 'todo',
      at: oldCreated,
    },
    {
      taskId: oldTaskId,
      actorType: 'user',
      action: 'status.changed',
      from: 'todo',
      to: 'done',
      at: oldCreated + HOUR,
    },
  ];
  for (const row of activity) {
    await sql`
      INSERT INTO app.task_activity (org_id, task_id, project_id, actor_type,
        actor_id, action, from_value, to_value, created_at_ms)
      VALUES (${orgId}, ${row.taskId}, ${projectId}, ${row.actorType},
        ${row.actorType === 'user' ? userId : agentId}, ${row.action},
        ${row.from}, ${row.to}, ${row.at})
    `;
  }
  // Two agent runs on the agent task: one settled, one failed.
  const runs = [
    { status: 'settled', startedAt: agentStarted },
    { status: 'failed', startedAt: now - DAY },
  ];
  const sessionId = `itest-metrics-session-${randomUUID()}`;
  for (const run of runs) {
    const execId = randomUUID();
    await sql`
      INSERT INTO app.project_agent_runs (org_id, project_id, task_id, agent_id,
        exec_id, session_id, status, harness, model, started_by, started_at_ms,
        deadline_at_ms, settled_at_ms, updated_at_ms)
      VALUES (${orgId}, ${projectId}, ${agentTaskId}, ${agentId}, ${execId},
        ${sessionId}, ${run.status}, 'claude-code', 'itest-model',
        ${`user:${userId}`}, ${run.startedAt}, ${run.startedAt + HOUR},
        ${run.startedAt + HOUR / 2}, ${run.startedAt + HOUR / 2})
    `;
  }
  // The approve that moved the agent task to Done.
  await sql`
    INSERT INTO app.approvals (org_id, resource_type, resource_id, status,
      approved_by, reviewed_at_ms, metadata, created_at_ms)
    VALUES (${orgId}, 'task_review', ${agentTaskId}, 'completed', ${userId},
      ${agentDone}, ${sql.json({ taskId: agentTaskId, projectId })},
      ${now - DAY + HOUR})
  `;
  // A question an automation run on this project asked a person yesterday.
  await sql`
    INSERT INTO app.automations (org_id, name, version, document, created_by, created_at_ms)
    VALUES (${orgId}, ${automation}, 1, ${sql.json({ steps: [] })}, ${userId}, ${now})
  `;
  const runRows = await sql.begin(async (fixtureTx) => {
    await markAutomationWriterInTx(fixtureTx);
    return fixtureTx<{ id: string }[]>`
    INSERT INTO app.automation_runs (org_id, name, version, project_id, status,
      mode, started_by, started_at_ms, finished_at_ms)
    VALUES (${orgId}, ${automation}, 1, ${projectId}, 'success', 'live',
      ${`user:${userId}`}, ${now - DAY}, ${now - DAY + HOUR})
    RETURNING id
  `;
  });
  const automationRunId = runRows[0]?.id ?? '';
  await sql`
    INSERT INTO app.automation_human_asks (org_id, run_id, node_id, session_id,
      exec_id, question, status, expires_at_ms, task_id, created_at_ms)
    VALUES (${orgId}, ${automationRunId}, 'ask', ${sessionId}, ${randomUUID()},
      'Which one?', 'answered', ${now + DAY}, ${agentTaskId}, ${now - DAY})
  `;

  try {
    const auth = { organizationId: orgId, userId, role: 'owner', teamIds: [] };
    const range = lastWeek(now);
    const metrics = await getProjectTaskMetrics(sql, auth, projectId, range);
    const { summary, series, previous } = metrics;
    const today = series.at(-1);
    const want = {
      created: 2,
      completed: 1,
      completedByAgents: 1,
      cancelled: 0,
      cycleMs: agentDone - agentStarted,
      cycleCount: 1,
      agentRuns: 2,
      agentRunsFailed: 1,
      reviewsPassed: 1,
      changesRequested: 1,
      questions: 1,
    };
    record(
      'project task metrics fold over live rows',
      series.length === 7 &&
        JSON.stringify(summary) === JSON.stringify(want) &&
        JSON.stringify(today?.open) ===
          JSON.stringify({
            backlog: 0,
            todo: 0,
            in_progress: 1,
            in_review: 0,
          }) &&
        today?.overdue === 1 &&
        today.stale === 1 &&
        Object.values(previous).every((figure) => figure === 0) &&
        !metrics.capped,
      `days=${series.length} (want 7), summary=${JSON.stringify(summary)} (want ${JSON.stringify(want)}), today=${JSON.stringify(today)}, previous=${JSON.stringify(previous)} (want zeros)`,
    );
    // The list of the projects is added up in the database, one project's
    // page in the fold: both have to say the same of the same days — of the
    // project whose tasks were filed as done and as cancelled as well.
    const list = await getProjectListMetrics(sql, auth, range);
    for (const id of [projectId, terminalProjectId]) {
      const own = await getProjectTaskMetrics(sql, auth, id, range);
      const row = list.projects.find((entry) => entry.projectId === id);
      const figures = [
        'created',
        'completed',
        'completedByAgents',
        'cancelled',
        'cycleMs',
        'cycleCount',
        'agentRuns',
        'agentRunsFailed',
      ] as const;
      record(
        `a project's row in the list counts what its own page counts (${id === projectId ? 'worked on' : 'filed as done'})`,
        row !== undefined &&
          figures.every((figure) => row[figure] === own.summary[figure]) &&
          (id === projectId ||
            (own.summary.created === 2 &&
              own.summary.completed === 0 &&
              own.summary.cancelled === 0)),
        `list=${JSON.stringify(row)} page=${JSON.stringify(own.summary)}`,
      );
    }
    const narrowed = await getProjectListMetrics(sql, auth, range, [projectId]);
    record(
      'the list narrowed to one project adds that one up alone',
      narrowed.projects.length === 1 &&
        narrowed.summary.created === want.created &&
        narrowed.summary.completed === want.completed &&
        narrowed.series.reduce((sum, day) => sum + day.created, 0) ===
          want.created,
      JSON.stringify(narrowed.summary),
    );
  } finally {
    await sql`DELETE FROM app.automation_human_asks WHERE org_id = ${orgId} AND run_id = ${automationRunId}`;
    await sql.begin(async (fixtureTx) => {
      await markAutomationWriterInTx(fixtureTx);
      return fixtureTx`DELETE FROM app.automation_runs WHERE id = ${automationRunId}`;
    });
    await sql`DELETE FROM app.automations WHERE org_id = ${orgId} AND name = ${automation}`;
    await sql`DELETE FROM app.approvals WHERE org_id = ${orgId} AND resource_id = ${agentTaskId}`;
    await sql`DELETE FROM app.project_agent_runs WHERE project_id = ${projectId}`;
    await sql`DELETE FROM app.projects WHERE id = ${projectId}`;
    await sql`DELETE FROM app.projects WHERE id = ${terminalProjectId}`;
  }
  await checkProjectTaskArchiveHistory(sql, ctx, record);
}

async function checkProjectTaskArchiveHistory(
  sql: Sql,
  ctx: { orgId: string; userId: string },
  record: (name: string, ok: boolean, detail: string) => void,
): Promise<void> {
  const { orgId, userId } = ctx;
  const projectId = randomUUID();
  const taskId = randomUUID();
  const now = Date.now();
  const todayStart = Math.floor(now / DAY) * DAY;
  const createdAt = todayStart - 4 * DAY + HOUR;
  const archivedAt = todayStart - 3 * DAY + HOUR;
  const auth = { organizationId: orgId, userId, role: 'owner', teamIds: [] };
  await sql`
    INSERT INTO app.projects (id, org_id, name, open_task_count, created_by,
      created_at_ms, updated_at_ms)
    VALUES (${projectId}, ${orgId}, 'Archive history proof', 1, ${userId},
      ${createdAt}, ${createdAt})
  `;
  try {
    await sql`
      INSERT INTO app.tasks (id, org_id, project_id, title, status, rank,
        created_by, created_by_type, created_at_ms, updated_at_ms)
      VALUES (${taskId}, ${orgId}, ${projectId}, 'Archive history task',
        'todo', 'a0', ${userId}, 'user', ${createdAt}, ${createdAt})
    `;
    await sql`
      INSERT INTO app.task_activity (org_id, task_id, project_id, actor_type,
        actor_id, action, created_at_ms)
      VALUES (${orgId}, ${taskId}, ${projectId}, 'user', ${userId}, 'created', ${createdAt})
    `;
    await sql.begin((tx) => archiveTask(tx, auth, taskId));
    await sql`UPDATE app.tasks SET archived_at_ms = ${archivedAt} WHERE id = ${taskId}`;
    await sql`
      UPDATE app.task_activity SET created_at_ms = ${archivedAt}
      WHERE task_id = ${taskId} AND action = 'archived'
    `;
    const read = () =>
      getProjectTaskMetrics(sql, auth, projectId, lastWeek(now));
    const counts = (days: ProjectDay[]) => days.map((day) => day.open.todo);
    const before = await read();
    await sql.begin((tx) => restoreTask(tx, auth, taskId));
    const restored = await read();
    const expectedBefore = [0, 0, 1, 0, 0, 0, 0];
    const expectedRestored = [0, 0, 1, 0, 0, 0, 1];
    record(
      'project task restore preserves historical archive interval',
      JSON.stringify(counts(before.series)) ===
        JSON.stringify(expectedBefore) &&
        JSON.stringify(counts(restored.series)) ===
          JSON.stringify(expectedRestored),
      `before=${JSON.stringify(counts(before.series))}, restored=${JSON.stringify(counts(restored.series))} (want ${JSON.stringify(expectedBefore)} / ${JSON.stringify(expectedRestored)})`,
    );
    await sql.begin((tx) => archiveTask(tx, auth, taskId));
    const rearchived = await read();
    record(
      'project task archive today changes only today after restore',
      JSON.stringify(counts(rearchived.series)) ===
        JSON.stringify(expectedBefore),
      `rearchived=${JSON.stringify(counts(rearchived.series))} (want ${JSON.stringify(expectedBefore)})`,
    );
    await sql`
      INSERT INTO app.task_activity (org_id, task_id, project_id, actor_type,
        actor_id, action, created_at_ms)
      SELECT ${orgId}, ${taskId}, ${projectId}, 'user', ${userId},
        CASE WHEN sequence % 2 = 0 THEN 'archived' ELSE 'restored' END,
        ${archivedAt}::bigint + sequence
      FROM generate_series(1, 100002) AS sequence
    `;
    const capped = await read();
    record(
      'project task archive event history overflow is explicitly capped',
      capped.capped && !before.capped,
      `capped=${String(capped.capped)} (want true), before=${String(before.capped)} (want false)`,
    );
  } finally {
    await sql`DELETE FROM app.projects WHERE id = ${projectId}`;
  }
}
