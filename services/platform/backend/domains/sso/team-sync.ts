import type { Sql } from 'postgres';

import { TEAM_HINT_ENTITY } from '../../../lib/shared/hint-entities.ts';
import { emitHintInTx } from '../../realtime/outbox.ts';
import { retargetPendingTaskReviewsForUser } from '../tasks/reviews.ts';
import {
  auditTeamMemberAdded,
  auditTeamMemberRemoved,
  SSO_SYNC_ACTOR,
} from '../teams/audit.ts';
import { isScimManagedTeam, lockTeam } from '../teams/group-link-store.ts';

/**
 * Team sync at sign-in, the same for every door (Entra ID, OIDC, OAuth2, SAML
 * and trusted headers): a person joins the teams linked to the groups they
 * hold, and leaves a team once no linked group grants it any more.
 *
 * Only the links an admin made decide (`group-links.ts`). No team is created,
 * deleted or matched by its name, and a group no link names is ignored. A
 * membership without a grant is not the sync's: an admin gave it, or the
 * name-based sync of earlier versions did. It is never removed or taken over.
 */

export interface TeamSyncResult {
  membershipsAdded: number;
  membershipsRemoved: number;
  errors: string[];
}

export interface TeamSyncArgs {
  organizationId: string;
  userId: string;
  userEmail?: string;
  /**
   * The IDs of every group the person holds, compared exactly. Empty means
   * they hold none, which ends what links granted. A door that could not
   * learn the groups must not call the sync at all.
   */
  groupIds: string[];
}

export async function syncTeamsFromGroupLinks(
  sql: Sql,
  args: TeamSyncArgs,
): Promise<TeamSyncResult> {
  const result: TeamSyncResult = {
    membershipsAdded: 0,
    membershipsRemoved: 0,
    errors: [],
  };
  // The teams a held group is linked to, and those a link granted before.
  const teams = await sql<{ teamId: string }[]>`
    SELECT DISTINCT l.team_id AS "teamId"
    FROM app.sso_group_team_links l
    LEFT JOIN app.sso_group_team_link_grants g
      ON g.link_id = l.id AND g.user_id = ${args.userId}
    WHERE l.org_id = ${args.organizationId}
      AND (l.group_id = ANY(${args.groupIds}::text[]) OR g.link_id IS NOT NULL)
    ORDER BY l.team_id
  `;
  // One team, one transaction: a team that fails is reported, and the others
  // still follow the person's groups.
  for (const { teamId } of teams) {
    try {
      const change = await syncTeam(sql, args, teamId);
      if (change === 'added') result.membershipsAdded += 1;
      if (change === 'removed') result.membershipsRemoved += 1;
    } catch (error) {
      result.errors.push(
        `Failed to sync team ${teamId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return result;
}

/** Settle one team under its row lock, the lock every link change takes. */
async function syncTeam(
  sql: Sql,
  args: TeamSyncArgs,
  teamId: string,
): Promise<'added' | 'removed' | 'unchanged'> {
  const { organizationId, userId } = args;
  return sql.begin(async (tx) => {
    const team = await lockTeam(tx, organizationId, teamId);
    if (team === null) return 'unchanged';
    if (await isScimManagedTeam(tx, organizationId, teamId)) return 'unchanged';

    const links = await tx<
      { id: string; held: boolean; grantedMemberId: string | null }[]
    >`
      SELECT l.id, l.group_id = ANY(${args.groupIds}::text[]) AS held,
             g.team_member_id AS "grantedMemberId"
      FROM app.sso_group_team_links l
      LEFT JOIN app.sso_group_team_link_grants g
        ON g.link_id = l.id AND g.user_id = ${userId}
      WHERE l.org_id = ${organizationId} AND l.team_id = ${teamId}
      ORDER BY l.id
    `;
    const held = links.filter((link) => link.held).map((link) => link.id);
    const ended = links
      .filter((link) => !link.held && link.grantedMemberId !== null)
      .map((link) => link.id);
    const members = await tx<{ id: string }[]>`
      SELECT "id" FROM "teamMember"
      WHERE "teamId" = ${teamId} AND "userId" = ${userId}
    `;
    // The row a link granted. A grant that names a row which is gone counts
    // for nothing: whoever added the person again owns the new row.
    const granted = members.find((member) =>
      links.some((link) => link.grantedMemberId === member.id),
    );

    if (ended.length > 0) {
      await tx`
        DELETE FROM app.sso_group_team_link_grants
        WHERE org_id = ${organizationId} AND user_id = ${userId}
          AND link_id = ANY(${ended}::text[])
      `;
    }

    const audit = {
      organizationId,
      actor: SSO_SYNC_ACTOR,
      teamId,
      teamName: team.name,
      userId,
      ...(args.userEmail !== undefined ? { targetEmail: args.userEmail } : {}),
    };
    const hint = () =>
      emitHintInTx(tx, {
        orgId: organizationId,
        entity: TEAM_HINT_ENTITY,
        entityId: teamId,
      });
    const recordGrants = (teamMemberId: string) => tx`
      INSERT INTO app.sso_group_team_link_grants (
        link_id, org_id, user_id, team_member_id, created_at_ms
      )
      SELECT link_id, ${organizationId}, ${userId}, ${teamMemberId},
             ${Date.now()}
      FROM unnest(${held}::text[]) AS link_id
      ON CONFLICT (link_id, user_id) DO UPDATE
        SET team_member_id = EXCLUDED.team_member_id,
            created_at_ms = EXCLUDED.created_at_ms
        WHERE app.sso_group_team_link_grants.team_member_id
              <> EXCLUDED.team_member_id
    `;

    if (held.length === 0) {
      if (granted === undefined) return 'unchanged';
      await tx`DELETE FROM "teamMember" WHERE "id" = ${granted.id}`;
      // The team may have been their only way to edit a project; the reviews
      // that wait on them go on if it was.
      await retargetPendingTaskReviewsForUser(tx, {
        organizationId,
        userId,
        cause: 'team_removed',
      });
      await auditTeamMemberRemoved(tx, {
        ...audit,
        teamMemberId: granted.id,
        metadata: { door: 'sso', linkIds: ended },
      });
      await hint();
      return 'removed';
    }

    if (granted !== undefined) {
      await recordGrants(granted.id);
      return 'unchanged';
    }
    if (members.length > 0) return 'unchanged';

    // Somebody may have removed the person from the organization since the
    // sign-in was accepted: a team never holds an outsider.
    const inserted = await tx<{ id: string }[]>`
      INSERT INTO "teamMember" ("id", "teamId", "userId", "createdAt")
      SELECT gen_random_uuid(), ${teamId}, m."userId", ${new Date()}
      FROM "member" m
      WHERE m."organizationId" = ${organizationId} AND m."userId" = ${userId}
      LIMIT 1
      RETURNING "id"
    `;
    const added = inserted[0];
    if (added === undefined) return 'unchanged';
    await recordGrants(added.id);
    await auditTeamMemberAdded(tx, {
      ...audit,
      teamMemberId: added.id,
      metadata: { door: 'sso', linkIds: held },
    });
    await hint();
    return 'added';
  });
}
