// @vitest-environment node

/**
 * Team sync through the group links: what one sign-in changes, and the audit
 * row beside each change. Driven against a statement-answering `sql`
 * stand-in; `group-links.integration.ts` proves the same on real tables.
 */

import type { Sql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { createAuditLog, emitHintInTx, retargetPendingTaskReviewsForUser } =
  vi.hoisted(() => ({
    createAuditLog: vi.fn(),
    emitHintInTx: vi.fn(),
    retargetPendingTaskReviewsForUser: vi.fn(),
  }));
vi.mock('../audit_logs/service.ts', () => ({ createAuditLog }));
vi.mock('../../realtime/outbox.ts', () => ({ emitHintInTx }));
vi.mock('../tasks/reviews.ts', () => ({ retargetPendingTaskReviewsForUser }));
vi.mock('../teams/group-link-store.ts', () => ({
  lockTeam: vi.fn(),
  isScimManagedTeam: vi.fn(),
}));

import { isScimManagedTeam, lockTeam } from '../teams/group-link-store.ts';
import { syncTeamsFromGroupLinks } from './team-sync.ts';

interface Statement {
  text: string;
  values: unknown[];
}

interface World {
  teams?: string[];
  links?: { id: string; held: boolean; grantedMemberId: string | null }[];
  members?: string[];
  /** The row the insert returns; none when the person left the organization. */
  inserted?: string;
}

function worldSql(world: World): { sql: Sql; statements: Statement[] } {
  const statements: Statement[] = [];
  const answer = (text: string): unknown[] => {
    if (text.startsWith('SELECT DISTINCT l.team_id')) {
      return (world.teams ?? ['t-fin']).map((teamId) => ({ teamId }));
    }
    if (text.startsWith('SELECT l.id')) return world.links ?? [];
    if (text.startsWith('SELECT "id" FROM "teamMember"')) {
      return (world.members ?? []).map((id) => ({ id }));
    }
    if (text.startsWith('INSERT INTO "teamMember"')) {
      return world.inserted === undefined ? [] : [{ id: world.inserted }];
    }
    return [];
  };
  const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    statements.push({ text, values });
    return Promise.resolve(answer(text));
  };
  tag.begin = (fn: (tx: unknown) => Promise<unknown>) => fn(tag);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a template-tag stand-in for postgres.js
  return { sql: tag as unknown as Sql, statements };
}

const sync = (sql: Sql, groupIds: string[]) =>
  syncTeamsFromGroupLinks(sql, {
    organizationId: 'org-1',
    userId: 'mia',
    userEmail: 'mia@example.test',
    groupIds,
  });
const writes = (statements: Statement[]) =>
  statements
    .filter((s) => /^(INSERT|DELETE|UPDATE)/.test(s.text))
    .map((s) => s.text.split(' ').slice(0, 3).join(' '));
const audited = () => createAuditLog.mock.calls.map((call) => call[1]);
const NOTHING = { membershipsAdded: 0, membershipsRemoved: 0, errors: [] };

beforeEach(() => {
  vi.clearAllMocks();
  createAuditLog.mockReset();
  vi.mocked(lockTeam).mockResolvedValue({ name: 'Finance' });
  vi.mocked(isScimManagedTeam).mockResolvedValue(false);
});

describe('syncTeamsFromGroupLinks', () => {
  it('adds the person to a linked team and records the grant and the audit row [SSO-R6] [SSO-R9]', async () => {
    const { sql, statements } = worldSql({
      links: [
        { id: 'l-1', held: true, grantedMemberId: null },
        { id: 'l-2', held: false, grantedMemberId: null },
      ],
      inserted: 'tm-1',
    });

    expect(await sync(sql, ['g-fin'])).toEqual({
      ...NOTHING,
      membershipsAdded: 1,
    });

    expect(writes(statements)).toEqual([
      'INSERT INTO "teamMember"',
      'INSERT INTO app.sso_group_team_link_grants',
    ]);
    const grant = statements.find((s) =>
      s.text.startsWith('INSERT INTO app.sso_group_team_link_grants'),
    );
    expect(grant?.values).toContainEqual(['l-1']);
    expect(grant?.values).toContain('tm-1');
    expect(audited()).toEqual([
      expect.objectContaining({
        organizationId: 'org-1',
        actorId: 'sso',
        actorType: 'system',
        action: 'team.member_added',
        resourceId: 't-fin',
        resourceName: 'Finance',
        metadata: {
          userId: 'mia',
          teamMemberId: 'tm-1',
          targetEmail: 'mia@example.test',
          door: 'sso',
          linkIds: ['l-1'],
        },
      }),
    ]);
    expect(emitHintInTx).toHaveBeenCalledTimes(1);
  });

  it('never writes a team, nor looks one up by name [SSO-R6]', async () => {
    const { sql, statements } = worldSql({ teams: [] });

    expect(await sync(sql, ['Finance'])).toEqual(NOTHING);

    expect(statements).toHaveLength(1);
    expect(statements[0]?.text).not.toContain('"team"');
    expect(audited()).toEqual([]);
  });

  it('removes a membership once no linked group grants it [SSO-R7] [SSO-R9]', async () => {
    const { sql, statements } = worldSql({
      links: [{ id: 'l-1', held: false, grantedMemberId: 'tm-1' }],
      members: ['tm-1'],
    });

    expect(await sync(sql, [])).toEqual({ ...NOTHING, membershipsRemoved: 1 });

    expect(writes(statements)).toEqual([
      'DELETE FROM app.sso_group_team_link_grants',
      'DELETE FROM "teamMember"',
    ]);
    expect(retargetPendingTaskReviewsForUser).toHaveBeenCalledWith(sql, {
      organizationId: 'org-1',
      userId: 'mia',
      cause: 'team_removed',
    });
    expect(audited()).toEqual([
      expect.objectContaining({
        actorId: 'sso',
        action: 'team.member_removed',
        metadata: expect.objectContaining({
          teamMemberId: 'tm-1',
          linkIds: ['l-1'],
        }),
      }),
    ]);
  });

  it('keeps a membership another held group still grants [SSO-R7]', async () => {
    const { sql, statements } = worldSql({
      links: [
        { id: 'l-1', held: false, grantedMemberId: 'tm-1' },
        { id: 'l-2', held: true, grantedMemberId: null },
      ],
      members: ['tm-1'],
    });

    expect(await sync(sql, ['g-2'])).toEqual(NOTHING);

    // The grant moves to the link that still holds; the membership stays.
    expect(writes(statements)).toEqual([
      'DELETE FROM app.sso_group_team_link_grants',
      'INSERT INTO app.sso_group_team_link_grants',
    ]);
    expect(audited()).toEqual([]);
  });

  it('takes over no membership a link did not grant [SSO-R7]', async () => {
    const { sql, statements } = worldSql({
      links: [{ id: 'l-1', held: true, grantedMemberId: null }],
      members: ['tm-admin'],
    });

    expect(await sync(sql, ['g-fin'])).toEqual(NOTHING);
    expect(writes(statements)).toEqual([]);
  });

  it('keeps the row an admin added after the granted one was gone [SSO-R7]', async () => {
    const { sql, statements } = worldSql({
      links: [{ id: 'l-1', held: false, grantedMemberId: 'tm-gone' }],
      members: ['tm-admin'],
    });

    expect(await sync(sql, [])).toEqual(NOTHING);
    expect(writes(statements)).toEqual([
      'DELETE FROM app.sso_group_team_link_grants',
    ]);
    expect(audited()).toEqual([]);
  });

  it('adds nobody who is no longer in the organization', async () => {
    const { sql, statements } = worldSql({
      links: [{ id: 'l-1', held: true, grantedMemberId: null }],
    });

    expect(await sync(sql, ['g-fin'])).toEqual(NOTHING);
    expect(writes(statements)).toEqual(['INSERT INTO "teamMember"']);
    expect(audited()).toEqual([]);
  });

  it.each([
    ['is gone', () => vi.mocked(lockTeam).mockResolvedValue(null)],
    [
      'is managed by SCIM',
      () => vi.mocked(isScimManagedTeam).mockResolvedValue(true),
    ],
  ])('changes nothing in a team that %s', async (_, arrange) => {
    arrange();
    const { sql, statements } = worldSql({
      links: [{ id: 'l-1', held: true, grantedMemberId: null }],
      inserted: 'tm-1',
    });

    expect(await sync(sql, ['g-fin'])).toEqual(NOTHING);
    expect(writes(statements)).toEqual([]);
  });

  it('reports a team that failed and still syncs the next one', async () => {
    createAuditLog.mockRejectedValueOnce(new Error('chain locked'));
    const { sql } = worldSql({
      teams: ['t-a', 't-b'],
      links: [{ id: 'l-1', held: true, grantedMemberId: null }],
      inserted: 'tm-1',
    });

    expect(await sync(sql, ['g-fin'])).toEqual({
      membershipsAdded: 1,
      membershipsRemoved: 0,
      errors: ['Failed to sync team t-a: chain locked'],
    });
  });
});
