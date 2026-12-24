import type { Sql } from 'postgres';

import { defineAbilityFor } from '../../../lib/permissions/ability.ts';
import { findOrganizationMember } from '../../auth/membership.ts';
import { SyncConfigError } from '../onedrive/service.ts';
import {
  assertWritable,
  getProjectAuthContext,
  loadProjectOrThrow,
  ProjectError,
  type ProjectRow,
} from '../projects/service.ts';

/**
 * Who may sync a server folder into a PROJECT: a member whose role writes to
 * the knowledge base (the file source's own gate, WDSRC-R18) and who can
 * change the project, in this organization. One question with two askers: the
 * door that registers a project's sync asks it once, and the engine asks it
 * again at every run of that sync (ODRIVE-R20), because the sync and the
 * member's saved connection outlive a seat, a role and a team.
 *
 * Throws the refusal as a door words it (`RBAC_FORBIDDEN` for a seat that is
 * gone or a role that cannot add files; the project's own `PROJECT_NOT_FOUND`,
 * `PROJECT_FORBIDDEN` and `RBAC_FORBIDDEN`), and answers the project it
 * judged, so a caller that must also know it is not archived does not read it
 * a second time.
 */
export async function assertMemberMaySyncProject(
  sql: Sql,
  args: { organizationId: string; userId: string; projectId: string },
): Promise<ProjectRow> {
  const member = await findOrganizationMember(
    sql,
    args.organizationId,
    args.userId,
  );
  if (
    member === null ||
    defineAbilityFor(member.role).cannot('write', 'knowledgeWrite')
  ) {
    throw new SyncConfigError(
      'RBAC_FORBIDDEN',
      'Your role cannot perform this action in this organization.',
      403,
    );
  }
  const auth = await getProjectAuthContext(sql, {
    organizationId: args.organizationId,
    userId: args.userId,
    role: member.role,
  });
  const project = await loadProjectOrThrow(sql, args.projectId);
  assertWritable(project, auth);
  return project;
}

/** What a run says when its member has no seat in the organization any more. */
export const SYNC_MEMBER_GONE =
  'The member whose connection this project’s sync runs under is no longer an active member of this organization, so the sync does not run. Nothing was removed. It goes on by itself if they are a member again. Otherwise an admin deletes the project with “Also delete attached files and project-shared chats” ticked, which also deletes the files people added by hand, so anything to keep must move out first (left unticked, its files move to the library, where every member can read them), and then names another member in the automation that made this project, which makes it again with that member’s connection.';

/** What a run says when the member's role no longer adds files. */
export const SYNC_MEMBER_ROLE =
  'The role of the member whose connection this project’s sync runs under no longer adds files to the knowledge base, so the sync does not run. Nothing was removed. It goes on by itself once their role allows it again.';

/** What a run says when the member can no longer change the project. */
export const SYNC_MEMBER_PROJECT =
  'The member whose connection this project’s sync runs under can no longer change this project, because they are out of its teams or the project is no longer theirs to open, so the sync does not run. Nothing was removed. It goes on by itself once they may again.';

/** What a run that is going says when its project was deleted meanwhile:
 * deleting a project removes its sync with it, so no run starts for one, but
 * the run that was going asks at its heartbeat and stops there, instead of
 * reading the NAS for hours and failing every file. */
export const SYNC_PROJECT_GONE =
  'The project this sync fills was deleted, so the sync does not run. Nothing was removed.';

/**
 * The sentence a run of a project's sync fails with when its member may no
 * longer sync into the project, or `null` when they may. It reads the same
 * rule as the door ({@link assertMemberMaySyncProject}), and only a refusal
 * of that rule, or a project that no longer exists, is a sentence: a fault
 * stays a fault.
 */
export async function projectSyncOwnerRefusal(
  sql: Sql,
  args: { organizationId: string; userId: string; projectId: string },
): Promise<string | null> {
  try {
    await assertMemberMaySyncProject(sql, args);
    return null;
  } catch (error) {
    if (error instanceof SyncConfigError) {
      // A seat that is gone or disabled is a member who left; a role that
      // cannot add files is a member whose role changed.
      const member = await findOrganizationMember(
        sql,
        args.organizationId,
        args.userId,
      );
      return member === null || member.role === 'disabled'
        ? SYNC_MEMBER_GONE
        : SYNC_MEMBER_ROLE;
    }
    if (
      error instanceof ProjectError &&
      (error.code === 'PROJECT_FORBIDDEN' || error.code === 'RBAC_FORBIDDEN')
    ) {
      return SYNC_MEMBER_PROJECT;
    }
    if (error instanceof ProjectError && error.code === 'PROJECT_NOT_FOUND') {
      return SYNC_PROJECT_GONE;
    }
    throw error;
  }
}
