/** Real HTTP + Postgres proof; mounted by backend/integration-check.ts. */
import { randomUUID } from 'node:crypto';

import type { Sql } from 'postgres';
import { z } from 'zod';

import {
  type RecordCheck,
  signUpOrgOwner,
  signUpUser,
  withCleanup,
} from '../../integration-lane-helpers.ts';
import { patchGroup } from '../scim/service.ts';
import { syncTeamsFromGroupLinks } from './team-sync.ts';

const linkSchema = z.object({
  link: z.looseObject({ id: z.string(), groupId: z.string() }),
});
const listSchema = z.object({
  links: z.array(
    z.looseObject({
      id: z.string(),
      groupId: z.string(),
      teamName: z.string(),
      grantedMembers: z.number(),
    }),
  ),
});
const removedSchema = z.object({ membershipsRemoved: z.number() });
const refusalSchema = z.looseObject({ error: z.string() });

/** A team linked to `groupId`, for a sign-in lane to join. */
export async function plantLinkedTeam(
  sql: Sql,
  orgId: string,
  groupId: string,
  name: string,
): Promise<string> {
  const teamId = randomUUID();
  await sql`
    INSERT INTO "team" ("id", "name", "organizationId", "createdAt",
                        "updatedAt")
    VALUES (${teamId}, ${name}, ${orgId}, ${new Date()}, ${new Date()})
  `;
  await sql`
    INSERT INTO app.sso_group_team_links (
      id, org_id, group_id, team_id, created_by, created_at_ms
    ) VALUES (${randomUUID()}, ${orgId}, ${groupId}, ${teamId}, 'itest',
              ${Date.now()})
  `;
  return teamId;
}

/**
 * Group links (SSO-R25 to SSO-R27, migration 0246) through the settings door
 * on real tables: the refusals, what deleting a link takes and leaves, two
 * links of one membership deleted at once, and each door that ends a team or
 * a membership. It plants the grants these need, then runs the sync every
 * sign-in calls (SSO-R6, SSO-R7, SSO-R9). It runs in an organization of its
 * own and deletes its rows.
 */
export async function checkSsoGroupLinks(
  sql: Sql,
  base: string,
  record: RecordCheck,
): Promise<void> {
  const owner = await signUpOrgOwner(base, 'group-links');
  const { orgId } = owner;

  const send = (method: string, route: string, body?: unknown) =>
    fetch(`${base}/api/app${route}?orgId=${orgId}`, {
      method,
      headers: {
        'content-type': 'application/json',
        cookie: owner.cookie,
        origin: base,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  const mkTeam = async (name: string): Promise<string> => {
    const id = randomUUID();
    await sql`
      INSERT INTO "team" ("id", "name", "organizationId", "createdAt",
                          "updatedAt")
      VALUES (${id}, ${name}, ${orgId}, ${new Date()}, ${new Date()})
    `;
    return id;
  };
  const mkMember = async (label: string) => {
    const user = await signUpUser(base, `group-links-${label}`);
    const memberId = randomUUID();
    await sql`
      INSERT INTO "member" ("id", "userId", "organizationId", "role",
                            "createdAt")
      VALUES (${memberId}, ${user.userId}, ${orgId}, 'member', ${new Date()})
    `;
    return { userId: user.userId, memberId };
  };
  const join = async (teamId: string, userId: string): Promise<string> => {
    const id = randomUUID();
    await sql`
      INSERT INTO "teamMember" ("id", "teamId", "userId", "createdAt")
      VALUES (${id}, ${teamId}, ${userId}, ${new Date()})
    `;
    return id;
  };
  const mkLink = async (groupId: string, teamId: string): Promise<string> => {
    const res = await send('POST', '/sso/group-links', { groupId, teamId });
    return linkSchema.parse(await res.json()).link.id;
  };
  const grant = (linkId: string, userId: string, teamMemberId: string) => sql`
    INSERT INTO app.sso_group_team_link_grants (
      link_id, org_id, user_id, team_member_id, created_at_ms
    ) VALUES (${linkId}, ${orgId}, ${userId}, ${teamMemberId}, ${Date.now()})
  `;
  const refusal = async (res: Response): Promise<string> => {
    const body = refusalSchema.safeParse(await res.json().catch(() => null));
    return `${res.status}/${body.success ? body.data.error : '?'}`;
  };
  const removedBy = async (res: Response): Promise<number> => {
    const body = removedSchema.safeParse(await res.json().catch(() => null));
    return body.success ? body.data.membershipsRemoved : -1;
  };
  const membersOf = async (teamId: string): Promise<string[]> =>
    (
      await sql<{ userId: string }[]>`
        SELECT "userId" FROM "teamMember" WHERE "teamId" = ${teamId}
      `
    ).map((row) => row.userId);
  const left = async (teamId: string) => {
    const rows = await sql<{ links: number; grants: number }[]>`
      SELECT
        (SELECT count(*) FROM app.sso_group_team_links
         WHERE org_id = ${orgId} AND team_id = ${teamId})::int AS links,
        (SELECT count(*) FROM app.sso_group_team_link_grants g
         JOIN app.sso_group_team_links l ON l.id = g.link_id
         WHERE l.org_id = ${orgId} AND l.team_id = ${teamId})::int AS grants
    `;
    return `${rows[0]?.links ?? '?'}/${rows[0]?.grants ?? '?'}`;
  };

  await withCleanup(
    [
      [
        'deletes the group links of the lane',
        () => sql`DELETE FROM app.sso_group_team_links WHERE org_id = ${orgId}`,
      ],
      [
        'deletes the SCIM rows of the lane',
        () =>
          sql`DELETE FROM app.sso_provisioning_links WHERE org_id = ${orgId}`,
      ],
      [
        'deletes the team members of the lane',
        () => sql`
          DELETE FROM "teamMember" WHERE "teamId" IN (
            SELECT "id" FROM "team" WHERE "organizationId" = ${orgId}
          )`,
      ],
      [
        'deletes the teams of the lane',
        () => sql`DELETE FROM "team" WHERE "organizationId" = ${orgId}`,
      ],
    ],
    async () => {
      const finance = await mkTeam('Finance');
      const managed = await mkTeam('Managed');
      await sql`
        INSERT INTO app.sso_provisioning_links (
          org_id, resource_type, internal_id, created_at_ms, updated_at_ms
        ) VALUES (${orgId}, 'Group', ${managed}, ${Date.now()}, ${Date.now()})
      `;
      // The longest ID the door takes, in four-byte characters no
      // compression shortens much: the unique index has to hold it.
      const longId = Array.from({ length: 400 }, () =>
        String.fromCodePoint(0x20000 + Math.floor(Math.random() * 40_000)),
      ).join('');
      const first = await mkLink('g-fin', finance);
      const spaced = await mkLink(' g-fin', finance);
      const long = await send('POST', '/sso/group-links', {
        groupId: longId,
        teamId: finance,
      });
      const refusals = [
        await refusal(
          await send('POST', '/sso/group-links', {
            groupId: 'g-fin',
            teamId: finance,
          }),
        ),
        await refusal(
          await send('POST', '/sso/group-links', {
            groupId: 'g-fin',
            teamId: randomUUID(),
          }),
        ),
        await refusal(
          await send('POST', '/sso/group-links', {
            groupId: 'g-fin',
            teamId: managed,
          }),
        ),
        await refusal(await send('DELETE', `/sso/group-links/${randomUUID()}`)),
      ].join(' ');
      const listed = listSchema.parse(
        await (await send('GET', '/sso/group-links')).json(),
      );
      record(
        'sso group links: a group is linked by its exact ID, and each refusal has its own code',
        long.status === 201 &&
          refusals ===
            '409/sso_group_link_exists 404/sso_group_link_team_not_found 409/sso_group_link_team_scim_managed 404/sso_group_link_not_found' &&
          listed.links.length === 3 &&
          [first, spaced].every((id) =>
            listed.links.some((l) => l.id === id && l.teamName === 'Finance'),
          ),
        `long=${long.status} refusals=${refusals} listed=${listed.links.length}`,
      );

      // Alone: this link's. Shared: two links'. Given: an admin's. Again: an
      // admin removed and re-added the person, so the grant names a row that
      // is gone.
      const alone = await mkMember('alone');
      const shared = await mkMember('shared');
      const given = await mkMember('given');
      const again = await mkMember('again');
      await grant(first, alone.userId, await join(finance, alone.userId));
      const sharedRow = await join(finance, shared.userId);
      await grant(first, shared.userId, sharedRow);
      await grant(spaced, shared.userId, sharedRow);
      await join(finance, given.userId);
      await grant(first, again.userId, randomUUID());
      await join(finance, again.userId);
      const removed = await removedBy(
        await send('DELETE', `/sso/group-links/${first}`),
      );
      const stay = await membersOf(finance);
      const audits = await sql<{ action: string; count: number }[]>`
        SELECT action, count(*)::int AS count FROM app.audit_logs
        WHERE org_id = ${orgId}
          AND action IN ('sso_group_linked', 'sso_group_unlinked',
                         'team.member_removed')
        GROUP BY action ORDER BY action
      `;
      const trail = audits.map((a) => `${a.action}=${a.count}`).join(' ');
      record(
        'sso group links: deleting a link ends at once only the memberships it alone granted, audited',
        removed === 1 &&
          !stay.includes(alone.userId) &&
          [shared, given, again].every((m) => stay.includes(m.userId)) &&
          stay.length === 3 &&
          trail ===
            'sso_group_linked=3 sso_group_unlinked=1 team.member_removed=1',
        `removed=${removed} stay=${stay.length} audits=${trail}`,
      );

      const race = await mkTeam('Race');
      const [left1, right1] = [
        await mkLink('g-1', race),
        await mkLink('g-2', race),
      ];
      const raceRow = await join(race, shared.userId);
      await grant(left1, shared.userId, raceRow);
      await grant(right1, shared.userId, raceRow);
      const both = await Promise.all(
        [left1, right1].map(async (id) =>
          removedBy(await send('DELETE', `/sso/group-links/${id}`)),
        ),
      );
      const raceStay = await membersOf(race);
      record(
        'sso group links: two links of one membership deleted at once end it exactly once',
        both.toSorted((a, b) => a - b).join(',') === '0,1' &&
          raceStay.length === 0,
        `removed=${both.join(',')} stay=${raceStay.length}`,
      );

      // Each other door that ends a membership or a team.
      const doors = await mkTeam('Doors');
      const door = await mkLink('g-doors', doors);
      const byTeam = await mkMember('team-door');
      const byOrg = await mkMember('org-door');
      const teamRow = await join(doors, byTeam.userId);
      await grant(door, byTeam.userId, teamRow);
      await grant(door, byOrg.userId, await join(doors, byOrg.userId));
      await join(doors, given.userId);
      const start = await left(doors);
      const teamDoor = await send('DELETE', `/teams/members/by-id/${teamRow}`);
      const afterTeamDoor = await left(doors);
      const orgDoor = await send('DELETE', `/members/${byOrg.memberId}`);
      const afterOrgDoor = await left(doors);
      const teamDelete = await send('DELETE', `/teams/${doors}`);
      const afterDelete = await left(doors);
      record(
        'sso group links: removing a member ends their grants, and deleting the team ends its links',
        [start, afterTeamDoor, afterOrgDoor, afterDelete].join(' ') ===
          '1/2 1/1 1/0 0/0',
        `links/grants=${[start, afterTeamDoor, afterOrgDoor, afterDelete].join(' ')} doors=${teamDoor.status}/${orgDoor.status}/${teamDelete.status}`,
      );

      const taken = await mkTeam('Taken');
      const takenLink = await mkLink('g-taken', taken);
      await grant(takenLink, given.userId, await join(taken, given.userId));
      await patchGroup(sql, {
        organizationId: orgId,
        teamId: taken,
        externalId: 'ext-taken',
        memberOperations: [],
      });
      const afterTakeover = await left(taken);
      const kept = await membersOf(taken);
      const relink = await refusal(
        await send('POST', '/sso/group-links', {
          groupId: 'g-taken',
          teamId: taken,
        }),
      );
      record(
        'sso group links: a team SCIM takes over loses its links and keeps its members',
        afterTakeover === '0/0' &&
          kept.length === 1 &&
          relink === '409/sso_group_link_team_scim_managed',
        `links/grants=${afterTakeover} members=${kept.length} relink=${relink}`,
      );

      // The sync itself: two links of one team, then one, then none; the
      // membership an admin gave stays; two sign-ins at once join once.
      const synced = await mkTeam('Synced');
      await mkLink('g-a', synced);
      await mkLink('g-b', synced);
      const mia = await mkMember('mia');
      const sync = async (userId: string, groupIds: string[]) => {
        const r = await syncTeamsFromGroupLinks(sql, {
          organizationId: orgId,
          userId,
          groupIds,
        });
        return `${r.membershipsAdded}/${r.membershipsRemoved}/${r.errors.length}`;
      };
      const atOnce = await Promise.all([
        sync(mia.userId, ['g-a', 'g-b']),
        sync(mia.userId, ['g-a', 'g-b']),
      ]);
      const joined = `${(await membersOf(synced)).length}:${await left(synced)}`;
      const oneLeft = await sync(mia.userId, ['g-b', 'Synced']);
      const stillIn = `${(await membersOf(synced)).length}:${await left(synced)}`;
      await join(synced, given.userId);
      const adminHeld = await sync(given.userId, ['g-a']);
      const adminEnded = await sync(given.userId, []);
      const noneLeft = await sync(mia.userId, []);
      const remaining = await membersOf(synced);
      const syncAudits = await sql<{ action: string; count: number }[]>`
        SELECT action, count(*)::int AS count FROM app.audit_logs
        WHERE org_id = ${orgId} AND actor_id = 'sso'
          AND resource_id = ${synced}
        GROUP BY action ORDER BY action
      `;
      const syncTrail = syncAudits
        .map((a) => `${a.action}=${a.count}`)
        .join(' ');
      const outcome = [
        atOnce.toSorted().join('+'),
        joined,
        oneLeft,
        stillIn,
        adminHeld,
        adminEnded,
        noneLeft,
      ].join(' ');
      record(
        'sso group links: a sign-in joins by link, leaves when no linked group is held, and keeps what an admin gave',
        outcome === '0/0/0+1/0/0 1:2/2 0/0/0 1:2/1 0/0/0 0/0/0 0/1/0' &&
          remaining.length === 1 &&
          remaining[0] === given.userId &&
          syncTrail === 'team.member_added=1 team.member_removed=1',
        `outcome=${outcome} remaining=${remaining.length} audits=${syncTrail}`,
      );
    },
  );
}
