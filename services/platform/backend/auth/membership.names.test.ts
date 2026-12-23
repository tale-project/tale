import type { Sql } from 'postgres';
import { describe, expect, it } from 'vitest';

import { memberDisplayNames } from './membership.ts';

interface UserRow {
  id: string;
  name: string | null;
  email: string;
}

/** A `postgres` stand-in over the user table joined to the member table of one
 * organization: it answers the users asked for who are members of it, and
 * records what it was asked. */
function directory(members: Record<string, UserRow[]>) {
  const queries: { text: string; values: unknown[] }[] = [];
  const sql = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    queries.push({ text: strings.join('?'), values });
    const [organizationId, ids] = values as [string, string[]];
    return Promise.resolve(
      (members[organizationId] ?? []).filter((user) => ids.includes(user.id)),
    );
  }) as unknown as Sql;
  return { sql, queries };
}

const ADA: UserRow = { id: 'user_ada', name: 'Ada Lovelace', email: 'a@x.dev' };
const NOAH: UserRow = { id: 'user_noah', name: null, email: 'noah@x.dev' };
const BLANK: UserRow = { id: 'user_blank', name: '  ', email: 'blank@x.dev' };

describe('memberDisplayNames', () => {
  it('names the members of one organization by their name, and by their email when they have none', async () => {
    const { sql } = directory({ org_1: [ADA, NOAH, BLANK] });

    const names = await memberDisplayNames(sql, 'org_1', [
      'user_ada',
      'user_noah',
      'user_blank',
    ]);

    expect(Object.fromEntries(names)).toEqual({
      user_ada: 'Ada Lovelace',
      user_noah: 'noah@x.dev',
      user_blank: 'blank@x.dev',
    });
  });

  it('knows nobody who is not a member of that organization, so a name never crosses one', async () => {
    const { sql, queries } = directory({ org_1: [ADA], org_2: [NOAH] });

    const names = await memberDisplayNames(sql, 'org_1', [
      'user_ada',
      'user_noah',
    ]);

    expect([...names.keys()]).toEqual(['user_ada']);
    expect(queries[0]?.text).toContain('JOIN "member"');
    expect(queries[0]?.values[0]).toBe('org_1');
  });

  it('asks once for each user, and not at all for none', async () => {
    const { sql, queries } = directory({ org_1: [ADA] });

    await memberDisplayNames(sql, 'org_1', ['user_ada', 'user_ada']);
    expect(queries).toHaveLength(1);
    expect(queries[0]?.values[1]).toEqual(['user_ada']);

    expect((await memberDisplayNames(sql, 'org_1', [])).size).toBe(0);
    expect(queries).toHaveLength(1);
  });
});
