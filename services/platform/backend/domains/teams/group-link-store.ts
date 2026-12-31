import type { TransactionSql } from 'postgres';

import { createAuditLog } from '../audit_logs/service.ts';
import type { TeamAuditActor } from './audit.ts';

/**
 * What the doors outside the SSO settings owe the group links
 * (`app.sso_group_team_links` and its grants, migration 0251): a team that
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
 * Lock a team's row before its links or what they grant change; `null` when
 * the organization has no such team. In a READ COMMITTED transaction each
 * statement after the lock sees what the previous holder committed.
 */
export async function lockTeam(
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

/** Whether SCIM manages the team's member list, which no link may change. */
export async function isScimManagedTeam(
  tx: TransactionSql,
  organizationId: string,
  teamId: string,
): Promise<boolean> {
  const rows = await tx<{ managed: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM app.sso_provisioning_links
      WHERE org_id = ${organizationId} AND internal_id = ${teamId}
        AND resource_type = 'Group'
    ) AS managed
  `;
  return rows[0]?.managed ?? false;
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
