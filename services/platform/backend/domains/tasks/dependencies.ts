import type { Sql, TransactionSql } from 'postgres';

/** The open predecessors that hold task work, in stable order. The caller
 * has already scoped the target task to its organization and project. */
export async function openTaskBlockerIds(
  tx: TransactionSql,
  taskId: string,
): Promise<string[]> {
  const rows = await tx<{ id: string }[]>`
    SELECT t.id FROM app.task_dependencies d
    JOIN app.tasks t ON t.id = d.blocker_task_id
    WHERE d.blocked_task_id = ${taskId}
      AND t.status NOT IN ('done', 'cancelled')
    ORDER BY t.id
  `;
  return rows.map((row) => row.id);
}

/**
 * How many unfinished tasks hold each task of a page (`task_find`), by the
 * rule dispatch and every automated start hold a task by: a blocker that is
 * neither done nor cancelled, an archived one included. One read answers the
 * whole page; a task nothing holds is not in the answer.
 */
export async function countOpenTaskBlockers(
  sql: Sql,
  organizationId: string,
  taskIds: readonly string[],
): Promise<Map<string, number>> {
  if (taskIds.length === 0) return new Map();
  const rows = await sql<{ taskId: string; open: number }[]>`
    SELECT t.id AS "taskId", count(*)::int AS open
    FROM app.tasks t
    JOIN app.task_dependencies d ON d.blocked_task_id = t.id
    JOIN app.tasks b ON b.id = d.blocker_task_id
      AND b.org_id = t.org_id AND b.project_id = t.project_id
    WHERE t.org_id = ${organizationId} AND t.id = ANY(${[...taskIds]})
      AND b.status NOT IN ('done', 'cancelled')
    GROUP BY t.id
  `;
  return new Map(rows.map((row) => [row.taskId, row.open]));
}

/** How many tasks one read lists at either end of a task's links; past the cap
 * it says the list was cut (`blockedByTruncated`, `blocksTruncated`). */
const TASK_LINKS_LISTED_MAX = 25;

/** A task at the other end of a link, as an agent reads it. */
export interface AgentLinkedTask {
  taskId: string;
  number?: number;
  title: string;
  status: string;
  /** Only on a blocker somebody archived before it was finished. */
  archived?: true;
}

interface LinkedTaskRow {
  taskId: string;
  number: number | null;
  title: string;
  status: string;
  archived: boolean;
}

/** One row past the cap says the list was cut: a cut list must never read as
 * the whole of it. */
function linkedTasks(rows: readonly LinkedTaskRow[]): {
  tasks: AgentLinkedTask[];
  truncated: boolean;
} {
  return {
    tasks: rows
      .slice(0, TASK_LINKS_LISTED_MAX)
      .map((row) =>
        Object.assign(
          { taskId: row.taskId },
          row.number !== null ? { number: row.number } : {},
          { title: row.title, status: row.status },
          row.archived ? { archived: true as const } : {},
        ),
      ),
    truncated: rows.length > TASK_LINKS_LISTED_MAX,
  };
}

/** The task whose links are read, scoped by its own row. */
interface LinkedTaskScope {
  id: string;
  organizationId: string;
  projectId: string;
}

/**
 * The tasks one task waits for, as `task_get` and the answer of
 * `task_update_metadata` name them. An archived blocker is left out once it
 * is done or cancelled; an unfinished one still holds the task — nothing
 * starts it until somebody takes the link off — so it is listed, marked.
 *
 * A link never crosses projects (the writers refuse it); both reads hold to
 * that rather than trust it, so no other project's title reaches the agent.
 */
export async function readAgentTaskBlockers(
  sql: Sql | TransactionSql,
  task: LinkedTaskScope,
): Promise<{ blockedBy: AgentLinkedTask[]; blockedByTruncated?: true }> {
  const { tasks, truncated } = linkedTasks(
    await sql<LinkedTaskRow[]>`
      SELECT b.id AS "taskId", b.number, b.title, b.status,
             b.archived_at_ms IS NOT NULL AS archived
      FROM app.task_dependencies dep
      JOIN app.tasks b ON b.id = dep.blocker_task_id
      WHERE dep.blocked_task_id = ${task.id}
        AND b.org_id = ${task.organizationId}
        AND b.project_id = ${task.projectId}
        AND (b.archived_at_ms IS NULL OR b.status NOT IN ('done', 'cancelled'))
      ORDER BY b.created_at_ms, b.id
      LIMIT ${TASK_LINKS_LISTED_MAX + 1}
    `,
  );
  return {
    blockedBy: tasks,
    ...(truncated ? { blockedByTruncated: true as const } : {}),
  };
}

/**
 * The unfinished tasks that wait for one task, as `task_get` names them.
 * Cancelling a task frees them exactly as finishing it does, so whoever is
 * about to cancel it has to see them first.
 */
export async function readAgentTaskBlocks(
  sql: Sql | TransactionSql,
  task: LinkedTaskScope,
): Promise<{ blocks: AgentLinkedTask[]; blocksTruncated?: true }> {
  const { tasks, truncated } = linkedTasks(
    await sql<LinkedTaskRow[]>`
      SELECT w.id AS "taskId", w.number, w.title, w.status, false AS archived
      FROM app.task_dependencies dep
      JOIN app.tasks w ON w.id = dep.blocked_task_id
      WHERE dep.blocker_task_id = ${task.id}
        AND w.org_id = ${task.organizationId}
        AND w.project_id = ${task.projectId}
        AND w.archived_at_ms IS NULL
        AND w.status NOT IN ('done', 'cancelled')
      ORDER BY w.created_at_ms, w.id
      LIMIT ${TASK_LINKS_LISTED_MAX + 1}
    `,
  );
  return {
    blocks: tasks,
    ...(truncated ? { blocksTruncated: true as const } : {}),
  };
}

/** Every task that waits for `taskId`, directly or through others, and
 * `taskId` itself: a link that made one of them its blocker would close a
 * circle no task in it could ever leave. One read of the project's links. */
export async function tasksWaitingFor(
  tx: TransactionSql,
  projectId: string,
  taskId: string,
): Promise<Set<string>> {
  const rows = await tx<{ blockerTaskId: string; blockedTaskId: string }[]>`
    SELECT blocker_task_id AS "blockerTaskId", blocked_task_id AS "blockedTaskId"
    FROM app.task_dependencies WHERE project_id = ${projectId}
  `;
  const blocks = new Map<string, string[]>();
  for (const row of rows) {
    const list = blocks.get(row.blockerTaskId) ?? [];
    list.push(row.blockedTaskId);
    blocks.set(row.blockerTaskId, list);
  }
  const waiting = new Set([taskId]);
  // A set visits what is added to it while it is walked.
  for (const id of waiting) {
    for (const next of blocks.get(id) ?? []) waiting.add(next);
  }
  return waiting;
}
