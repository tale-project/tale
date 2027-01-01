import { TASK_PRIORITIES } from '@tale/shared/task-limits';
import { z } from 'zod';

export { TASK_PRIORITIES } from '@tale/shared/task-limits';

const id = z.string().trim().min(1).max(200);
const priority = z.enum(TASK_PRIORITIES).nullable();

/** The most blockers one request adds and removes, both lists together. */
export const TASK_BLOCKER_CHANGES_MAX = 20;

const blockerIds = z.array(id).max(TASK_BLOCKER_CHANGES_MAX);

/** A field-value comparison, not a timestamp: omitted fields stay untouched,
 * and null explicitly clears a value. Every touched field names what the
 * caller read so a concurrent triage decision is never silently replaced.
 * `blockedBy` names links to add or to take off rather than a value that
 * replaces another, so it needs no expectation: a link that is there
 * already, or is not, stays as it is. */
export const taskMetadataPatchSchema = z
  .object({
    taskId: id,
    priority: priority.optional(),
    agentId: id.nullable().optional(),
    blockedBy: z
      .object({ add: blockerIds.optional(), remove: blockerIds.optional() })
      .strict()
      .optional(),
    expected: z
      .object({
        priority: priority.optional(),
        assignee: z
          .object({ type: z.enum(['user', 'agent', 'app']), id })
          .strict()
          .nullable()
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const added = value.blockedBy?.add ?? [];
    const removed = value.blockedBy?.remove ?? [];
    const blockerChanges = added.length + removed.length;
    if (
      value.priority === undefined &&
      value.agentId === undefined &&
      blockerChanges === 0
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'Name priority, agentId or a task under blockedBy to change.',
      });
    }
    if (blockerChanges > TASK_BLOCKER_CHANGES_MAX) {
      ctx.addIssue({
        code: 'custom',
        path: ['blockedBy'],
        message: `Name at most ${TASK_BLOCKER_CHANGES_MAX} blockers in all.`,
      });
    }
    if (removed.some((taskId) => added.includes(taskId))) {
      ctx.addIssue({
        code: 'custom',
        path: ['blockedBy', 'remove'],
        message: 'A blocker is added or removed, never both.',
      });
    }
    if (
      (value.priority !== undefined) !==
      (value.expected?.priority !== undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['expected', 'priority'],
        message: 'Name the expected priority exactly when changing priority.',
      });
    }
    if (
      (value.agentId !== undefined) !==
      (value.expected?.assignee !== undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['expected', 'assignee'],
        message: 'Name the expected assignee exactly when changing agentId.',
      });
    }
  });
