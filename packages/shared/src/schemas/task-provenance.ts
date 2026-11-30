import { z } from 'zod';

import { ISSUE_TRACKER_SYSTEMS } from './task-external-issue';

/**
 * Where a task came from, recorded once, when the task is created, and
 * never changed after: no door, tool or person rewrites it, so an agent
 * can weigh a task by who opened it upstream without trusting a label that
 * anyone with label rights could set or remove.
 *
 * Only Tale's own issue sync records one today, from what the tracker
 * answered when it created the task. A task with none was made in Tale (its
 * creator is its author) or before provenance was recorded.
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

export const taskProvenanceSchema = z.strictObject({
  /** The tracker the task's issue was read from. */
  system: z.enum(ISSUE_TRACKER_SYSTEMS),
  /** Who opened it there, when the tracker names a person. */
  author: taskAuthorSchema.optional(),
});
export type TaskProvenance = z.infer<typeof taskProvenanceSchema>;

/** A stored provenance as readers take it: null for none, or for a value
 * this version cannot read (a newer image's), never a guess. */
export function readTaskProvenance(value: unknown): TaskProvenance | null {
  if (value === null || value === undefined) return null;
  const parsed = taskProvenanceSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
