import { randomUUID } from 'node:crypto';

import type { Sql, TransactionSql } from 'postgres';

import { TEAM_HINT_ENTITY } from '../../../lib/shared/hint-entities.ts';
import { emitHintInTx } from '../../realtime/outbox.ts';
import { retargetPendingTaskReviewsForUser } from '../tasks/reviews.ts';
import { auditTeamMemberRemoved, type TeamAuditActor } from '../teams/audit.ts';
import {
  auditGroupLink,
  type GroupLinkRef,
} from '../teams/group-link-store.ts';
import { SsoAdminError, type SsoActor } from './admin.ts';

/**
 * Group links: an admin links one group of the identity provider, by its
 * stable ID, to a team that exists. This is their storage and their admin
 * door; no sign-in reads them yet (#5711).
 *
 * Every change to a team's links first locks the team's row, in a READ
 * COMMITTED transaction: each statement after the lock sees what the previous
 * holder committed. Two links that grant one membership and are deleted at
 * once are therefore judged one after the other, and the second ends it; a
 * link cannot be added to a team that SCIM takes over or that is deleted
 * meanwhile.
 */

export interface GroupLink {
  id: string;
  groupId: string;
  teamId: string;
  teamName: string;
  /** The memberships this link grants now, alone or with another link. */
  grantedMembers: number;
  createdAt: number;
}

function teamActor(actor: SsoActor): TeamAuditActor {
  return {
    id: actor.userId,
    ...(actor.email !== undefined ? { email: actor.email } : {}),
    ...(actor.role !== undefined ? { role: actor.role } : {}),
    type: 'user',
  };
}

async function lockTeam(
  tx: TransactionSql,
  organizationId: string,
  teamId: string,
): Promise<{ name: string } | null> {
  const rows = await tx<{ name: string }[]>`
    SELECT "name" FROM "team"
    WHERE "id" = ${teamId} AND "organizationId" = ${organizationId}
    FOR UPDATE
  `;
  return rows[0] ?? null;
}

export async function listGroupLinks(
  sql: Sql,
  organizationId: string,
): Promise<GroupLink[]> {
  const rows = await sql<(Omit<GroupLink, 'createdAt'> & { at: string })[]>`
    SELECT l.id, l.group_id AS "groupId", l.team_id AS "teamId",
           t."name" AS "teamName",
           (SELECT count(*) FROM app.sso_group_team_link_grants g
            JOIN "teamMember" tm ON tm."id" = g.team_member_id
            WHERE g.link_id = l.id)::int AS "grantedMembers",
           l.created_at_ms::text AS at
    FROM app.sso_group_team_links l
    JOIN "team" t
      ON t."id" = l.team_id AND t."organizationId" = l.org_id
    WHERE l.org_id = ${organizationId}
    ORDER BY t."name", l.group_id, l.id
  `;
  return rows.map((row) => ({
    id: row.id,
    groupId: row.groupId,
    teamId: row.teamId,
    teamName: row.teamName,
    grantedMembers: row.grantedMembers,
    createdAt: Number(row.at),
  }));
}

export async function createGroupLink(
  sql: Sql,
  organizationId: string,
  actor: SsoActor,
  input: { groupId: string; teamId: string },
): Promise<GroupLink> {
  return sql.begin(async (tx) => {
    const team = await lockTeam(tx, organizationId, input.teamId);
    if (team === null) {
      throw new SsoAdminError(
        'sso_group_link_team_not_found',
        'This organization has no such team',
        404,
      );
    }
    const scim = await tx<{ managed: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM app.sso_provisioning_links
        WHERE org_id = ${organizationId} AND internal_id = ${input.teamId}
          AND resource_type = 'Group'
      ) AS managed
    `;
    if (scim[0]?.managed) {
      throw new SsoAdminError(
        'sso_group_link_team_scim_managed',
        'SCIM manages the members of this team, so no group can be linked to it',
        409,
      );
    }
    const createdAt = Date.now();
    const link: GroupLinkRef = { id: randomUUID(), ...input };
    const inserted = await tx<{ id: string }[]>`
      INSERT INTO app.sso_group_team_links (
        id, org_id, group_id, team_id, created_by, created_at_ms
      ) VALUES (
        ${link.id}, ${organizationId}, ${link.groupId}, ${link.teamId},
        ${actor.userId}, ${createdAt}
      )
      ON CONFLICT (org_id, group_id, team_id) DO NOTHING
      RETURNING id
    `;
    if (inserted.length === 0) {
      throw new SsoAdminError(
        'sso_group_link_exists',
        'This group is already linked to this team',
        409,
      );
    }
    await auditGroupLink(tx, {
      organizationId,
      actor: teamActor(actor),
      action: 'sso_group_linked',
      link,
      teamName: team.name,
    });
    return { ...link, teamName: team.name, grantedMembers: 0, createdAt };
  });
}

/**
 * Delete a link and end, in the same transaction, the memberships it alone
 * granted. One that another link still grants stays, and so does one an admin
 * gave: no grant names it. The team may end up empty, as the group's people
 * were all it had.
 */
export async function deleteGroupLink(
  sql: Sql,
  organizationId: string,
  actor: SsoActor,
  linkId: string,
): Promise<{ membershipsRemoved: number }> {
  return sql.begin(async (tx) => {
    const notFound = () =>
      new SsoAdminError(
        'sso_group_link_not_found',
        'This organization has no such group link',
        404,
      );
    // A link never changes its team, so the row read before the lock names
    // the right one; whether the link still exists is asked again under it.
    const found = await tx<GroupLinkRef[]>`
      SELECT id, group_id AS "groupId", team_id AS "teamId"
      FROM app.sso_group_team_links
      WHERE id = ${linkId} AND org_id = ${organizationId}
    `;
    const link = found[0];
    if (link === undefined) throw notFound();
    const team = await lockTeam(tx, organizationId, link.teamId);

    const removed = await tx<
      { id: string; userId: string; email: string | null }[]
    >`
      DELETE FROM "teamMember" tm
      USING app.sso_group_team_link_grants g
      WHERE g.link_id = ${linkId} AND g.org_id = ${organizationId}
        AND tm."id" = g.team_member_id AND tm."teamId" = ${link.teamId}
        AND NOT EXISTS (
          SELECT 1 FROM app.sso_group_team_link_grants other
          WHERE other.team_member_id = g.team_member_id
            AND other.link_id <> g.link_id
        )
      RETURNING tm."id", tm."userId",
        (SELECT u."email" FROM "user" u WHERE u."id" = tm."userId") AS email
    `;
    const deleted = await tx<{ id: string }[]>`
      DELETE FROM app.sso_group_team_links
      WHERE id = ${linkId} AND org_id = ${organizationId}
      RETURNING id
    `;
    if (deleted.length === 0) throw notFound();

    const auditActor = teamActor(actor);
    const teamName = team?.name ?? '';
    await auditGroupLink(tx, {
      organizationId,
      actor: auditActor,
      action: 'sso_group_unlinked',
      link,
      teamName,
      metadata: { membershipsRemoved: removed.length },
    });
    for (const member of removed) {
      // The team may have been their only way to edit a project; the reviews
      // that wait on them go on if it was.
      await retargetPendingTaskReviewsForUser(tx, {
        organizationId,
        userId: member.userId,
        cause: 'team_removed',
      });
      await auditTeamMemberRemoved(tx, {
        organizationId,
        actor: auditActor,
        teamId: link.teamId,
        teamName,
        userId: member.userId,
        teamMemberId: member.id,
        ...(member.email !== null ? { targetEmail: member.email } : {}),
        metadata: { door: 'sso_group_link', linkId, groupId: link.groupId },
      });
    }
    if (removed.length > 0) {
      await emitHintInTx(tx, {
        orgId: organizationId,
        entity: TEAM_HINT_ENTITY,
        entityId: link.teamId,
      });
    }
    return { membershipsRemoved: removed.length };
  });
}
