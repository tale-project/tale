// @vitest-environment node

/**
 * Group links: an admin links a group of the identity provider, by its stable
 * ID, to a team that exists. These pin the refusals, what deleting a link
 * takes and leaves, and the audit rows; `group-links.integration.ts` runs the
 * same statements on a real database.
 */

import type { Sql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TEAM_HINT_ENTITY } from '../../../lib/shared/hint-entities.ts';

const { createAuditLog, emitHintInTx, retargetPendingTaskReviewsForUser } =
  vi.hoisted(() => ({
    createAuditLog: vi.fn(),
    emitHintInTx: vi.fn(),
    retargetPendingTaskReviewsForUser: vi.fn(),
  }));
vi.mock('../audit_logs/service.ts', () => ({ createAuditLog }));
vi.mock('../../realtime/outbox.ts', () => ({ emitHintInTx }));
vi.mock('../tasks/reviews.ts', () => ({ retargetPendingTaskReviewsForUser }));

import {
  createGroupLink,
  deleteGroupLink,
  listGroupLinks,
} from './group-links.ts';

interface Statement {
  text: string;
  values: unknown[];
}

const LOCK = 'SELECT "name" FROM "team"';
const SCIM = 'SELECT EXISTS ( SELECT 1 FROM app.sso_provisioning_links';
const INSERT = 'INSERT INTO app.sso_group_team_links';
const FIND = 'SELECT id, group_id AS "groupId", team_id AS "teamId" FROM';
const REVOKE = 'DELETE FROM "teamMember"';
const DELETE_LINK = 'DELETE FROM app.sso_group_team_links';

/** Answers each statement by the start of its text; anything else is empty. */
function fakeSql(answers: Record<string, unknown[]>): {
  sql: Sql;
  statements: Statement[];
} {
  const statements: Statement[] = [];
  const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    statements.push({ text, values });
    const head = Object.keys(answers).find((start) => text.startsWith(start));
    return Promise.resolve(head === undefined ? [] : answers[head]);
  };
  tag.begin = (fn: (tx: unknown) => Promise<unknown>) => fn(tag);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a template-tag stand-in for postgres.js
  return { sql: tag as unknown as Sql, statements };
}

const writes = (statements: Statement[]) =>
  statements.filter((s) => /^(INSERT|UPDATE|DELETE)/.test(s.text));
const at = (statements: Statement[], start: string) =>
  statements.findIndex((s) => s.text.startsWith(start));

const actor = { userId: 'u-ada', email: 'ada@example.test', role: 'admin' };
const input = { groupId: ' 7F3c-Object-ID ', teamId: 't-fin' };
const link = { id: 'l-1', groupId: 'g-fin', teamId: 't-fin' };

beforeEach(() => {
  vi.clearAllMocks();
});

describe('createGroupLink [SSO-R25]', () => {
  it('links the group by its ID exactly as sent, under the team’s lock, and audits it', async () => {
    const { sql, statements } = fakeSql({
      [LOCK]: [{ name: 'Finance' }],
      [SCIM]: [{ managed: false }],
      [INSERT]: [{ id: 'l-new' }],
    });

    const created = await createGroupLink(sql, 'org-1', actor, input);

    expect(created).toEqual({
      id: expect.any(String),
      groupId: ' 7F3c-Object-ID ',
      teamId: 't-fin',
      teamName: 'Finance',
      grantedMembers: 0,
      createdAt: expect.any(Number),
    });
    expect(statements[0]?.text).toContain('FOR UPDATE');
    expect(statements[0]?.values).toEqual(['t-fin', 'org-1']);
    expect(statements[at(statements, INSERT)]?.values).toEqual([
      created.id,
      'org-1',
      ' 7F3c-Object-ID ',
      't-fin',
      'u-ada',
      created.createdAt,
    ]);
    // A new link waits for the next sign-in: it moves nobody.
    expect(writes(statements)).toHaveLength(1);
    expect(createAuditLog).toHaveBeenCalledExactlyOnceWith(
      sql,
      expect.objectContaining({
        organizationId: 'org-1',
        actorId: 'u-ada',
        actorType: 'user',
        action: 'sso_group_linked',
        category: 'security',
        resourceType: 'sso',
        resourceName: 'Finance',
        metadata: {
          linkId: created.id,
          groupId: ' 7F3c-Object-ID ',
          teamId: 't-fin',
        },
      }),
    );
  });

  it.each([
    ['a team this organization does not have', {}, 'team_not_found', 404],
    [
      'a team SCIM manages',
      { [LOCK]: [{ name: 'Finance' }], [SCIM]: [{ managed: true }] },
      'team_scim_managed',
      409,
    ],
  ])('refuses %s and writes nothing', async (_what, answers, code, status) => {
    const { sql, statements } = fakeSql(answers);

    await expect(
      createGroupLink(sql, 'org-1', actor, input),
    ).rejects.toMatchObject({ code: `sso_group_link_${code}`, status });

    expect(writes(statements)).toEqual([]);
    expect(createAuditLog).not.toHaveBeenCalled();
  });

  it('refuses the same group and team twice, without an audit row', async () => {
    const { sql } = fakeSql({
      [LOCK]: [{ name: 'Finance' }],
      [SCIM]: [{ managed: false }],
      [INSERT]: [],
    });

    await expect(
      createGroupLink(sql, 'org-1', actor, input),
    ).rejects.toMatchObject({ code: 'sso_group_link_exists', status: 409 });

    expect(createAuditLog).not.toHaveBeenCalled();
  });
});

describe('listGroupLinks [SSO-R25]', () => {
  it('lists this organization’s links with a numeric creation time', async () => {
    const { sql, statements } = fakeSql({
      'SELECT l.id': [
        {
          ...link,
          teamName: 'Finance',
          grantedMembers: 2,
          at: '1700000000000',
        },
      ],
    });

    expect(await listGroupLinks(sql, 'org-1')).toEqual([
      {
        ...link,
        teamName: 'Finance',
        grantedMembers: 2,
        createdAt: 1_700_000_000_000,
      },
    ]);
    expect(statements[0]?.text).toContain('WHERE l.org_id = ?');
    expect(statements[0]?.values).toEqual(['org-1']);
  });
});

describe('deleteGroupLink [SSO-R26]', () => {
  it('ends the memberships the link alone granted, with an audit row each', async () => {
    const { sql, statements } = fakeSql({
      [FIND]: [link],
      [LOCK]: [{ name: 'Finance' }],
      [REVOKE]: [
        { id: 'tm-1', userId: 'u-1', email: 'mia@example.test' },
        { id: 'tm-2', userId: 'u-2', email: null },
      ],
      [DELETE_LINK]: [{ id: 'l-1' }],
    });

    expect(await deleteGroupLink(sql, 'org-1', actor, 'l-1')).toEqual({
      membershipsRemoved: 2,
    });

    // The memberships are judged under the team's lock, while the grants
    // that name them are still there.
    const order = [FIND, LOCK, REVOKE, DELETE_LINK].map((s) =>
      at(statements, s),
    );
    expect(order).toEqual([0, 1, 2, 3]);
    const revoke = statements[2];
    // Only rows a grant of this link names, and none another link grants.
    expect(revoke?.text).toContain('tm."id" = g.team_member_id');
    expect(revoke?.text).toContain('AND NOT EXISTS');
    expect(revoke?.text).toContain('other.link_id <> g.link_id');
    expect(revoke?.values).toEqual(['l-1', 'org-1', 't-fin']);

    expect(createAuditLog.mock.calls.map((call) => call[1])).toEqual([
      expect.objectContaining({
        action: 'sso_group_unlinked',
        metadata: {
          linkId: 'l-1',
          groupId: 'g-fin',
          teamId: 't-fin',
          membershipsRemoved: 2,
        },
      }),
      expect.objectContaining({
        action: 'team.member_removed',
        actorId: 'u-ada',
        resourceId: 't-fin',
        metadata: expect.objectContaining({
          userId: 'u-1',
          teamMemberId: 'tm-1',
          targetEmail: 'mia@example.test',
          door: 'sso_group_link',
          linkId: 'l-1',
        }),
      }),
      expect.objectContaining({
        action: 'team.member_removed',
        metadata: expect.objectContaining({ userId: 'u-2' }),
      }),
    ]);
    // Reviews that waited on them go on if the team was their only access.
    expect(
      retargetPendingTaskReviewsForUser.mock.calls.map((call) => call[1]),
    ).toEqual(
      ['u-1', 'u-2'].map((userId) => ({
        organizationId: 'org-1',
        userId,
        cause: 'team_removed',
      })),
    );
    expect(emitHintInTx).toHaveBeenCalledExactlyOnceWith(sql, {
      orgId: 'org-1',
      entity: TEAM_HINT_ENTITY,
      entityId: 't-fin',
    });
  });

  it('audits a link that granted nobody and leaves the team alone', async () => {
    const { sql } = fakeSql({
      [FIND]: [link],
      [LOCK]: [{ name: 'Finance' }],
      [DELETE_LINK]: [{ id: 'l-1' }],
    });

    expect(await deleteGroupLink(sql, 'org-1', actor, 'l-1')).toEqual({
      membershipsRemoved: 0,
    });

    expect(createAuditLog).toHaveBeenCalledOnce();
    expect(emitHintInTx).not.toHaveBeenCalled();
  });

  it('answers a link of another organization as not found', async () => {
    const { sql, statements } = fakeSql({});

    await expect(
      deleteGroupLink(sql, 'org-2', actor, 'l-1'),
    ).rejects.toMatchObject({ code: 'sso_group_link_not_found', status: 404 });

    expect(statements[0]?.values).toEqual(['l-1', 'org-2']);
    expect(writes(statements)).toEqual([]);
  });

  it('answers not found when another admin deleted the link meanwhile', async () => {
    const { sql } = fakeSql({ [FIND]: [link], [LOCK]: [{ name: 'Finance' }] });

    await expect(
      deleteGroupLink(sql, 'org-1', actor, 'l-1'),
    ).rejects.toMatchObject({ code: 'sso_group_link_not_found' });

    expect(createAuditLog).not.toHaveBeenCalled();
  });
});
