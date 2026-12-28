import type { TransactionSql } from 'postgres';

import { createAuditLog } from '../audit_logs/service.ts';
import type { TeamAuditActor } from './audit.ts';

/**
 * What the doors outside the SSO settings owe the group links
 * (`app.sso_group_team_links` and its grants, migration 0246): a team that
 * goes takes its links along, and a membership that goes takes its grants.
 * Apart from `group-links.ts`, so the teams and SCIM services can call it
 * without importing the SSO settings, which import them.
 */

export interface GroupLinkRef {
  id: string;
  groupId: string;
  teamId: string;
}

/**
 * Delete every link of one team, its grants with them (`ON DELETE CASCADE`).
 * No membership is touched: the caller deletes the team, or hands its member
 * list to SCIM. The caller holds the team's row lock or has deleted the row,
 * so no link can be added meanwhile.
 */
export async function deleteTeamGroupLinks(
  tx: TransactionSql,
  organizationId: string,
  teamId: string,
): Promise<GroupLinkRef[]> {
  return tx<GroupLinkRef[]>`
    DELETE FROM app.sso_group_team_links
    WHERE org_id = ${organizationId} AND team_id = ${teamId}
    RETURNING id, group_id AS "groupId", team_id AS "teamId"
  `;
}

/** Forget what links granted of one membership that was just deleted. */
export async function deleteMembershipGrants(
  tx: TransactionSql,
  organizationId: string,
  teamMemberId: string,
): Promise<void> {
  await tx`
    DELETE FROM app.sso_group_team_link_grants
    WHERE org_id = ${organizationId} AND team_member_id = ${teamMemberId}
  `;
}

/** The audit row of a link made or ended, in the transaction that did it. */
export function auditGroupLink(
  tx: TransactionSql,
  args: {
    organizationId: string;
    actor: TeamAuditActor;
    action: 'sso_group_linked' | 'sso_group_unlinked';
    link: GroupLinkRef;
    teamName: string;
    metadata?: Record<string, unknown>;
  },
): Promise<string> {
  const { actor, link } = args;
  return createAuditLog(tx, {
    organizationId: args.organizationId,
    actorId: actor.id,
    ...(actor.email !== undefined ? { actorEmail: actor.email } : {}),
    ...(actor.role !== undefined ? { actorRole: actor.role } : {}),
    actorType: actor.type,
    action: args.action,
    category: 'security',
    resourceType: 'sso',
    resourceId: args.organizationId,
    resourceName: args.teamName,
    metadata: {
      linkId: link.id,
      groupId: link.groupId,
      teamId: link.teamId,
      ...args.metadata,
    },
    status: 'success',
  });
}
