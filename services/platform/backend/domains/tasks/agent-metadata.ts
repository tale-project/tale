import type { TransactionSql } from 'postgres';

import { taskMetadataPatchSchema } from '../../core/tasks/metadata.ts';
import { loadProjectOrThrow } from '../projects/service.ts';
import { readAgentTaskBlockers, tasksWaitingFor } from './dependencies.ts';
import { authorityReaches } from './dispatch-reach.ts';
import { TaskError } from './errors.ts';
import { getPendingReviewForTask } from './reviews.ts';
import { lockTaskRunStart } from './run-start.ts';
import {
  agentAssignTaskToAgentTrusted,
  agentUpdateTaskBlockersTrusted,
  agentUpdateTaskPriorityTrusted,
  assigneeChanges,
  assertAssigneeValid,
  assertTaskCreatable,
  assertTaskNotArchived,
  loadTaskOrThrow,
  type TaskRow,
} from './service.ts';

function assertTarget(
  task: TaskRow,
  authority: { projectId: string; reachedProjectIds?: readonly string[] },
): void {
  if (!authorityReaches(authority, task.projectId)) {
    throw new TaskError('TASK_NOT_FOUND', 'Task not found', 404);
  }
  assertTaskNotArchived(task);
}

/** The columns in which a task's owner and its blockers are still open to an
 * agent: past them it awaits a decision, or has one. */
const isOpenWork = (task: TaskRow): boolean =>
  ['backlog', 'todo', 'in_progress'].includes(task.status);

/**
 * The links a request changes, each judged before anything is written, by the
 * rules of the board's own **Blocked by** (`addTaskDependency`): a link that
 * is there already, or is not, is no change and is never refused; a new one
 * stays within the task's project, closes no circle and waits for no
 * archived task. A blocker that is not in the task's project is refused in
 * one way whether it is another project's, another organization's or nobody's,
 * so a run learns nothing of what it does not reach. Each refusal says what
 * the agent can do and where in its own list the first refused task stands;
 * the id rides in `data`, never in the sentence.
 */
async function judgeBlockerChange(
  tx: TransactionSql,
  task: TaskRow,
  asked: { add?: readonly string[]; remove?: readonly string[] },
): Promise<{ add: string[]; remove: string[] }> {
  const named = [...(asked.add ?? []), ...(asked.remove ?? [])];
  if (named.length === 0) return { add: [], remove: [] };
  const links = await tx<{ blockerTaskId: string }[]>`
    SELECT blocker_task_id AS "blockerTaskId" FROM app.task_dependencies
    WHERE blocked_task_id = ${task.id} AND blocker_task_id = ANY(${named})
  `;
  const linked = new Set(links.map((row) => row.blockerTaskId));
  const add = [...new Set(asked.add)].filter((id) => !linked.has(id));
  const remove = [...linked].filter((id) => asked.remove?.includes(id));
  if (add.length === 0 && remove.length === 0) return { add, remove };
  if (!isOpenWork(task)) {
    throw new TaskError(
      'TASK_METADATA_BLOCKERS_PROTECTED',
      `Only a task in backlog, todo or in_progress waits for others, and this one is ${task.status}. Leave its blockers as they are, or move it back first`,
      409,
    );
  }
  if (add.length === 0) return { add, remove };
  if (add.includes(task.id)) {
    throw new TaskError(
      'TASK_DEPENDENCY_SELF',
      'A task cannot wait for itself: leave its own id out of blockedBy.add',
    );
  }
  const candidates = await tx<
    { id: string; archived: boolean; reviewContext: boolean }[]
  >`
    SELECT id, archived_at_ms IS NOT NULL AS archived,
           review_context AS "reviewContext"
    FROM app.tasks
    WHERE org_id = ${task.organizationId} AND project_id = ${task.projectId}
      AND id = ANY(${[task.id, ...add]})
  `;
  const byId = new Map(candidates.map((row) => [row.id, row]));
  const firstOf = (refused: (id: string) => boolean) => {
    const taskId = add.find(refused);
    return taskId === undefined
      ? null
      : { taskId, position: (asked.add ?? []).indexOf(taskId) };
  };
  const foreign = firstOf((id) => !byId.has(id));
  if (foreign !== null) {
    const { taskId, position } = foreign;
    throw new TaskError(
      'TASK_DEPENDENCY_PROJECT_MISMATCH',
      `A link stays within one project, and the task at blockedBy.add[${position}] is not in this task's. If this task waits for work on another board, write a comment on it that names the other task; otherwise take the taskId from task_find`,
      400,
      { taskId },
    );
  }
  const archived = firstOf((id) => byId.get(id)?.archived === true);
  if (archived !== null) {
    const { taskId, position } = archived;
    throw new TaskError(
      'TASK_ARCHIVED',
      `The task at blockedBy.add[${position}] is archived: nobody finishes it, so it would hold this task for good. Link the open task this one waits for, or ask a person to restore that one`,
      400,
      { taskId },
    );
  }
  const reviewContext = candidates.find((row) => row.reviewContext);
  if (reviewContext !== undefined) {
    throw new TaskError(
      'TASK_DEPENDENCY_REVIEW_CONTEXT',
      'A managed review context neither waits for other tasks nor holds them: leave it without links',
      400,
      { taskId: reviewContext.id },
    );
  }
  const waiting = await tasksWaitingFor(tx, task.projectId, task.id);
  const circular = firstOf((id) => waiting.has(id));
  if (circular !== null) {
    const { taskId, position } = circular;
    throw new TaskError(
      'TASK_DEPENDENCY_CYCLE',
      `The task at blockedBy.add[${position}] waits for this task itself, directly or through others, so neither could ever start. Read both with task_get and keep the link that is right`,
      400,
      { taskId },
    );
  }
  return { add, remove };
}

/** The session shim rechecks the live issuer's project authority in this
 * transaction. Only priority, project-agent ownership and the links to the
 * tasks this one waits for enter this door; protected workflow/review fields
 * never become mutation arguments. Everything one request names is written
 * in the caller's transaction, or nothing is. */
export async function updateAgentTaskMetadata(
  tx: TransactionSql,
  args: {
    organizationId: string;
    /** The acting agent's own project. */
    projectId: string;
    /** The other boards its project's dispatch puts it to work on now. */
    reachedProjectIds?: readonly string[];
    actorId: string;
    patch: unknown;
  },
) {
  const parsed = taskMetadataPatchSchema.safeParse(args.patch);
  if (!parsed.success) {
    throw new TaskError(
      'TASK_METADATA_INVALID',
      'Name the task, each change, and the expected current value of a priority or agent; no other fields are accepted',
    );
  }
  const patch = parsed.data;
  const initial = await loadTaskOrThrow(tx, patch.taskId, args.organizationId);
  assertTarget(initial, args);
  const project = await loadProjectOrThrow(tx, initial.projectId);
  assertTaskCreatable(project, {
    organizationId: args.organizationId,
    userId: args.actorId,
    role: 'admin',
    teamIds: [],
  });
  // Authorize before any write, even the lock's no-field-change UPDATE.
  // Same contention point as both engines; no agent lock follows it. A
  // conflicting task change invalidates this SERIALIZABLE snapshot on retry.
  await lockTaskRunStart(tx, args.organizationId, patch.taskId);
  const task = await loadTaskOrThrow(tx, patch.taskId, args.organizationId);
  assertTarget(task, args);

  const expectedAssignee = patch.expected?.assignee;
  if (
    (patch.priority !== undefined &&
      patch.expected?.priority !== task.priority) ||
    (patch.agentId !== undefined &&
      (task.assigneeType !== (expectedAssignee?.type ?? null) ||
        task.assigneeId !== (expectedAssignee?.id ?? null)))
  ) {
    throw new TaskError(
      'TASK_METADATA_STALE',
      'Task metadata changed since it was read; read it again before deciding',
      409,
    );
  }
  const assignee =
    patch.agentId == null
      ? null
      : { assigneeType: 'agent' as const, assigneeId: patch.agentId };
  const ownershipChanged =
    patch.agentId !== undefined && assigneeChanges(task, assignee);
  const priorityChanged =
    patch.priority !== undefined && patch.priority !== task.priority;
  // A live run is no obstacle to a link: it only matters for the next start.
  const blockers = await judgeBlockerChange(tx, task, patch.blockedBy ?? {});
  await agentUpdateTaskBlockersTrusted(tx, {
    task,
    actorId: args.actorId,
    ...blockers,
  });
  if (ownershipChanged) {
    if (
      !isOpenWork(task) ||
      (await getPendingReviewForTask(tx, args.organizationId, task.id)) !== null
    ) {
      throw new TaskError(
        'TASK_METADATA_OWNER_PROTECTED',
        'The task is closed or awaiting review; preserve its current owner',
        409,
      );
    }
    await assertAssigneeValid(tx, {
      project,
      auth: { organizationId: args.organizationId, userId: args.actorId },
      assignee,
    });
    // The shared assignment writer refuses live agent AND automation runs,
    // including a target held by the same agent that issued this request.
    await agentAssignTaskToAgentTrusted(tx, {
      task,
      agentId: patch.agentId ?? null,
      actorId: args.actorId,
    });
  }
  if (priorityChanged && patch.priority !== undefined) {
    await agentUpdateTaskPriorityTrusted(tx, {
      organizationId: args.organizationId,
      actorId: args.actorId,
      taskId: task.id,
      priority: patch.priority,
    });
  }
  const stored = await loadTaskOrThrow(tx, task.id, args.organizationId);
  return {
    taskId: stored.id,
    priority: stored.priority,
    assigneeType: stored.assigneeType,
    assigneeId: stored.assigneeId,
    ...(await readAgentTaskBlockers(tx, stored)),
    changed:
      ownershipChanged ||
      priorityChanged ||
      blockers.add.length + blockers.remove.length > 0,
  };
}
