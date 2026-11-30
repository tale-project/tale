import { z } from 'zod';

import {
  ISSUE_TRACKER_SYSTEMS,
  ISSUE_TRACKERS,
  type IssueTrackerSystem,
  type TaskExternalIssue,
} from './task-external-issue';

/**
 * Where a task came from, recorded once, when the task is created, and
 * never changed after: no door, tool or person rewrites it, so an agent
 * can weigh a task by who opened it upstream without trusting a label that
 * anyone with label rights could set or remove.
 *
 * Only Tale's own issue sync records one today, from what the tracker
 * answered when it created the task. A task with none was made in Tale (its
 * creator is its author) or before provenance was recorded, and is never
 * given one after: a reader weighs it as it weighs any untrusted task.
 */

/** A code host's standing of an issue's author on its repository, as
 * GitHub names it (`author_association`). */
export const TASK_AUTHOR_ASSOCIATIONS = [
  'OWNER',
  'MEMBER',
  'COLLABORATOR',
  'CONTRIBUTOR',
  'FIRST_TIME_CONTRIBUTOR',
  'FIRST_TIMER',
  'MANNEQUIN',
  'NONE',
] as const;

/** Who opened the issue on its tracker: the login, and their standing on
 * the repository when the tracker names one. */
export const taskAuthorSchema = z.strictObject({
  login: z.string().trim().min(1).max(200),
  association: z.enum(TASK_AUTHOR_ASSOCIATIONS).optional(),
});
export type TaskAuthor = z.infer<typeof taskAuthorSchema>;

/**
 * The repository the issue lives in, as the tracker answered it: its
 * stable id there, its `owner/name` when the task was made, and, for a
 * tracker with more than one instance (Forgejo), the instance's endpoint.
 * An author's standing holds on this repository only: anyone may own a
 * repository of their own, so a reader trusts a standing only for a
 * repository it knows (by `endpoint` and `repositoryId`), never by the
 * standing alone.
 */
export const taskProvenanceRepositorySchema = z.strictObject({
  endpoint: z
    .url({ protocol: /^https?$/ })
    .max(2000)
    .optional(),
  repositoryId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  fullName: z
    .string()
    .trim()
    .min(3)
    .max(200)
    .regex(/^[^/\s]+\/[^/\s]+$/),
});
export type TaskProvenanceRepository = z.infer<
  typeof taskProvenanceRepositorySchema
>;

export const taskProvenanceSchema = z
  .strictObject({
    /** The tracker the task's issue was read from. */
    system: z.enum(ISSUE_TRACKER_SYSTEMS),
    /** The repository the issue lives in, on a code host. */
    repository: taskProvenanceRepositorySchema.optional(),
    /** Who opened it there, when the tracker names a person: recorded only
     * with the repository their standing holds on. */
    author: taskAuthorSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.author !== undefined && value.repository === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['repository'],
        message: 'An author is recorded with the repository they opened it in.',
      });
    }
    if (value.repository !== undefined) {
      // A repository on a code host, named by its instance where the
      // tracker has more than one (`ISSUE_TRACKERS`).
      const tracker = ISSUE_TRACKERS[value.system];
      if (tracker.scope !== 'repositoryId') {
        ctx.addIssue({
          code: 'custom',
          path: ['repository'],
          message: 'This tracker has no repositories.',
        });
      } else if (
        tracker.perInstance !==
        (value.repository.endpoint !== undefined)
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['repository', 'endpoint'],
          message: tracker.perInstance
            ? 'A repository of this tracker names its instance.'
            : 'A repository of this tracker names no instance.',
        });
      }
    }
  });
export type TaskProvenance = z.infer<typeof taskProvenanceSchema>;

/** A stored provenance as readers take it: null for none, or for a value
 * this version cannot read (a newer image's), never a guess. */
export function readTaskProvenance(value: unknown): TaskProvenance | null {
  if (value === null || value === undefined) return null;
  const parsed = taskProvenanceSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * The provenance of a task made from a tracker's issue: the tracker, and
 * the repository and author the issue sync read with it. The repository
 * counts only when it is the one the issue's snapshot was read from (its
 * `repositoryId`), and the author only with it; what does not hold is left
 * out, never guessed, so the tracker alone is recorded.
 */
export function issueProvenance(args: {
  system: IssueTrackerSystem;
  issue: TaskExternalIssue;
  author?: TaskAuthor;
  repository?: TaskProvenanceRepository;
}): TaskProvenance {
  const repository =
    args.repository !== undefined &&
    args.repository.repositoryId === args.issue.repositoryId
      ? args.repository
      : undefined;
  const parsed = taskProvenanceSchema.safeParse({
    system: args.system,
    ...(repository !== undefined ? { repository } : {}),
    ...(repository !== undefined && args.author !== undefined
      ? { author: args.author }
      : {}),
  });
  return parsed.success ? parsed.data : { system: args.system };
}
