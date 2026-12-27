// @vitest-environment node

import type { Sql } from 'postgres';
import { describe, expect, it } from 'vitest';

import {
  API_KEY_CAPABILITIES,
  mayCreateApiKeys,
  mayHoldApiKeyIn,
  organizationsAdmittingApiKeys,
} from './api-key-create-gate.ts';

/**
 * Who may hold a personal API key in one organization: an owner, admin or
 * developer there, or a member holding a live grant there of a competence
 * that is used with a key, while their seat is not disabled. Who may create
 * one: a person who may hold one in any of their organizations.
 */

interface Seat {
  organizationId: string;
  role: string;
}

/** Answers the seat read with `seats` and the grant read with a grant in
 * every organization asked about when `grant`, or in those it lists,
 * recording each query's text and bindings. */
function database(seats: Seat[], grant: boolean | string[]) {
  const queries: { text: string; values: unknown[] }[] = [];
  const sql = ((first: unknown, ...values: unknown[]) => {
    // `sql(list)` builds a fragment; the fake hands the list back as is.
    if (!Array.isArray(first) || !('raw' in first)) return first;
    const text = (first as unknown as TemplateStringsArray)
      .join('?')
      .replaceAll(/\s+/g, ' ')
      .trim();
    queries.push({ text, values });
    if (text.includes('FROM "member"')) return Promise.resolve(seats);
    const asked = (values[1] as string[]).filter((id) =>
      typeof grant === 'boolean' ? grant : grant.includes(id),
    );
    return Promise.resolve(asked.map((organizationId) => ({ organizationId })));
  }) as unknown as Sql;
  return { sql, queries };
}

const NOW = 1_800_000_000_000;

describe('mayCreateApiKeys', () => {
  it.each(['owner', 'admin', 'developer', 'Developer'])(
    'lets a %s create one without reading grants',
    async (role) => {
      const { sql, queries } = database(
        [{ organizationId: 'o1', role }],
        false,
      );
      expect(await mayCreateApiKeys(sql, 'u1', NOW)).toBe(true);
      expect(queries).toHaveLength(1);
    },
  );

  it('lets the developer of another organization create one', async () => {
    // A key is the person's: one organization that admits it is enough to
    // make it, and it works only where one does (APIKEY-R14).
    const { sql } = database(
      [
        { organizationId: 'o1', role: 'member' },
        { organizationId: 'o2', role: 'developer' },
      ],
      false,
    );
    expect(await mayCreateApiKeys(sql, 'u1', NOW)).toBe(true);
  });

  it('lets a member holding a key-using grant create one', async () => {
    const { sql, queries } = database(
      [{ organizationId: 'o1', role: 'member' }],
      true,
    );
    expect(await mayCreateApiKeys(sql, 'u1', NOW)).toBe(true);
    const grantRead = queries[1];
    expect(grantRead?.text).toContain('FROM app.competence_records');
    expect(grantRead?.text).toContain('revoked_at_ms IS NULL');
    expect(grantRead?.text).toContain(
      '(expires_at_ms IS NULL OR expires_at_ms > ?)',
    );
    expect(grantRead?.values).toEqual([
      'u1',
      ['o1'],
      [...API_KEY_CAPABILITIES],
      NOW,
    ]);
  });

  it.each(['member', 'editor'])(
    'refuses a %s without such a grant',
    async (role) => {
      const { sql } = database([{ organizationId: 'o1', role }], false);
      expect(await mayCreateApiKeys(sql, 'u1', NOW)).toBe(false);
    },
  );

  it('counts no grant held in an organization whose seat is disabled', async () => {
    const { sql, queries } = database(
      [
        { organizationId: 'o1', role: 'disabled' },
        { organizationId: 'o2', role: 'member' },
      ],
      true,
    );
    await mayCreateApiKeys(sql, 'u1', NOW);
    expect(queries[1]?.values[1]).toEqual(['o2']);
  });

  it('refuses a caller whose every seat is disabled, without reading grants', async () => {
    const { sql, queries } = database(
      [{ organizationId: 'o1', role: 'disabled' }],
      true,
    );
    expect(await mayCreateApiKeys(sql, 'u1', NOW)).toBe(false);
    expect(queries).toHaveLength(1);
  });

  it('names every competence that is used with a key, and no other', () => {
    expect([...API_KEY_CAPABILITIES].sort()).toEqual([
      'tale:models.api',
      'tale:notifications.export',
      'tale:rest.act-as',
    ]);
  });
});

/**
 * The right to hold a personal API key, judged for one organization alone:
 * the REST door asks it on every call [APIKEY-R14], and connecting a coding
 * agent takes the same [AGCONN-R7].
 */
describe('mayHoldApiKeyIn [APIKEY-R14] [AGCONN-R7]', () => {
  const ask = (role: string, grant: boolean, organizationId = 'org-1') => {
    const { sql, queries } = database([], grant);
    return mayHoldApiKeyIn(
      sql,
      { organizationId, userId: 'u1', role },
      NOW,
    ).then((allowed) => ({ allowed, queries }));
  };

  it.each(['owner', 'admin', 'developer', 'Developer'])(
    'admits a %s without reading grants',
    async (role) => {
      const { allowed, queries } = await ask(role, false);
      expect(allowed).toBe(true);
      expect(queries).toEqual([]);
    },
  );

  it('admits a member holding a live key-using grant in this organization, and reads only this organization’s grants', async () => {
    const { allowed, queries } = await ask('member', true, 'org-7');
    expect(allowed).toBe(true);
    expect(queries[0]?.text).toContain('FROM app.competence_records');
    expect(queries[0]?.text).toContain('org_id IN ?');
    expect(queries[0]?.text).toContain('revoked_at_ms IS NULL');
    expect(queries[0]?.values).toEqual([
      'u1',
      ['org-7'],
      [...API_KEY_CAPABILITIES],
      NOW,
    ]);
  });

  it.each(['member', 'editor'])(
    'refuses a %s without such a grant',
    async (role) => {
      expect((await ask(role, false)).allowed).toBe(false);
    },
  );

  it('refuses a disabled seat, whatever it was granted, without reading grants', async () => {
    const { allowed, queries } = await ask('disabled', true);
    expect(allowed).toBe(false);
    expect(queries).toEqual([]);
  });
});

describe('organizationsAdmittingApiKeys [APIKEY-R14]', () => {
  it('judges each seat by its own role and grant, reading the grants once', async () => {
    const seats = [
      { organizationId: 'admin-of', role: 'admin' },
      { organizationId: 'granted-in', role: 'member' },
      { organizationId: 'ungranted-in', role: 'member' },
      { organizationId: 'disabled-in', role: 'disabled' },
    ];
    const { sql, queries } = database(seats, ['granted-in', 'disabled-in']);
    const admitted = await organizationsAdmittingApiKeys(sql, 'u1', seats, NOW);
    expect([...admitted].sort()).toEqual(['admin-of', 'granted-in']);
    expect(queries).toHaveLength(1);
    expect(queries[0]?.values[1]).toEqual(['granted-in', 'ungranted-in']);
  });
});
