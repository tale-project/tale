// @vitest-environment node

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { Sql } from 'postgres';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearOrgConfigCaches } from '../../lib/org-config.ts';

// The team sync has its own tests; here only what sign-in hands it counts.
vi.mock('./team-sync.ts', () => ({ syncTeamsFromGroupLinks: vi.fn() }));
import {
  createSsoUserSession,
  findOrCreateSsoUser,
  handleSsoLogin,
  shouldSyncMemberRole,
} from './service.ts';
import { syncTeamsFromGroupLinks } from './team-sync.ts';

/**
 * The SSO org-binding contract: an org's IdP may sign in users the org
 * ALREADY has (a member row) and may JIT-create users new to the deployment
 * — but an existing user with no membership in that org is refused, because
 * org admins self-serve their IdP config and a global email match would let
 * a hostile org's IdP mint sessions as any user on the deployment
 * (cross-org account takeover).
 */

interface Captured {
  text: string;
  values: unknown[];
}

function fakeSql(answer: (text: string) => object[] | undefined): {
  sql: Sql;
  queries: Captured[];
} {
  const queries: Captured[] = [];
  const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('$?').replace(/\s+/g, ' ').trim();
    queries.push({ text, values });
    return Promise.resolve(answer(text) ?? []);
  };
  const begin = async (cb: (tx: unknown) => Promise<unknown>) => cb(tag);
  return {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
    sql: Object.assign(tag, {
      begin,
      unsafe: (text: string) => text,
    }) as unknown as Sql,
    queries,
  };
}

const writes = (queries: Captured[]): Captured[] =>
  queries.filter(
    (q) =>
      q.text.startsWith('INSERT') ||
      q.text.startsWith('UPDATE') ||
      q.text.startsWith('DELETE'),
  );

const baseArgs = {
  name: 'Victim User',
  externalId: 'ext-1',
  providerId: 'entra-id',
  accessToken: 'token',
  role: 'member' as const,
};

let configRoot: string;
let savedConfigDir: string | undefined;

beforeEach(async () => {
  savedConfigDir = process.env.TALE_CONFIG_DIR;
  configRoot = await mkdtemp(path.join(tmpdir(), 'tale-sso-service-'));
  process.env.TALE_CONFIG_DIR = configRoot;
  clearOrgConfigCaches();
});

afterEach(async () => {
  if (savedConfigDir === undefined) delete process.env.TALE_CONFIG_DIR;
  else process.env.TALE_CONFIG_DIR = savedConfigDir;
  await rm(configRoot, { recursive: true, force: true });
  clearOrgConfigCaches();
});

/**
 * "Auto-assign roles from the IdP" must keep an EXISTING member's role in sync
 * on every login (a promotion/demotion in the IdP should propagate), not just at
 * first provision — but it must never demote the org owner.
 */
describe('shouldSyncMemberRole [SSO-R5]', () => {
  it('promotes an existing member when the mapped role differs', () => {
    expect(shouldSyncMemberRole(true, 'member', 'admin')).toBe(true);
  });

  it('demotes an existing member when the mapped role drops', () => {
    expect(shouldSyncMemberRole(true, 'admin', 'member')).toBe(true);
  });

  it('is a no-op when the role is unchanged', () => {
    expect(shouldSyncMemberRole(true, 'admin', 'admin')).toBe(false);
  });

  it('never touches the owner (would orphan the org)', () => {
    expect(shouldSyncMemberRole(true, 'owner', 'admin')).toBe(false);
  });

  it('never touches a disabled seat [SSO-R29]', () => {
    expect(shouldSyncMemberRole(true, 'disabled', 'admin')).toBe(false);
    expect(shouldSyncMemberRole(true, 'Disabled', 'member')).toBe(false);
  });

  it('does nothing when auto-assign is off', () => {
    expect(shouldSyncMemberRole(false, 'member', 'admin')).toBe(false);
    expect(shouldSyncMemberRole(undefined, 'member', 'admin')).toBe(false);
  });
});

describe('findOrCreateSsoUser — org-binding contract', () => {
  it('refuses an existing user with no membership in the connection org, writing nothing [SSO-R1]', async () => {
    const { sql, queries } = fakeSql((text) => {
      if (text.startsWith('SELECT "id" FROM "user"')) {
        return [{ id: 'victim-user' }];
      }
      if (text.startsWith('SELECT "id", "role" FROM "member"')) return [];
      return [];
    });

    const result = await findOrCreateSsoUser(sql, {
      ...baseArgs,
      email: 'victim@example.com',
      organizationId: 'rogue-org',
    });

    expect(result).toEqual({
      userId: null,
      isNewUser: false,
      refusal: 'existing_user_not_in_org',
    });
    // No account link, no auto-join, nothing for the caller to mint from.
    expect(writes(queries)).toHaveLength(0);
  });

  it('signs in an existing member, attaching the provider account', async () => {
    const { sql, queries } = fakeSql((text) => {
      if (text.startsWith('SELECT "id" FROM "user"')) {
        return [{ id: 'member-user' }];
      }
      if (text.startsWith('SELECT "id", "role" FROM "member"')) {
        return [{ id: 'm1', role: 'member' }];
      }
      if (text.startsWith('SELECT "id", "accountId" FROM "account"')) return [];
      return [];
    });

    const result = await findOrCreateSsoUser(sql, {
      ...baseArgs,
      email: 'member@example.com',
      organizationId: 'their-org',
    });

    expect(result).toEqual({ userId: 'member-user', isNewUser: false });
    const written = writes(queries);
    expect(written).toHaveLength(1);
    expect(written[0]?.text).toContain('INSERT INTO "account"');
    // The membership was NOT (re)created — it already existed.
    expect(queries.some((q) => q.text.startsWith('INSERT INTO "member"'))).toBe(
      false,
    );
  });

  it('JIT-creates a user new to the deployment, bound to the connection org [SSO-R2]', async () => {
    const { sql, queries } = fakeSql((text) => {
      if (text.startsWith('SELECT "id" FROM "user"')) return [];
      if (text.startsWith('INSERT INTO "user"')) return [{ id: 'fresh-user' }];
      return [];
    });

    const result = await findOrCreateSsoUser(sql, {
      ...baseArgs,
      email: 'newhire@example.com',
      organizationId: 'their-org',
    });

    expect(result).toEqual({ userId: 'fresh-user', isNewUser: true });
    const memberInsert = queries.find((q) =>
      q.text.startsWith('INSERT INTO "member"'),
    );
    expect(memberInsert).toBeDefined();
    expect(memberInsert?.values).toContain('their-org');
    expect(memberInsert?.values).toContain('fresh-user');
  });
});

describe('trusted SSO email verification preserves immutable bindings', () => {
  const memberAnswer = (text: string): object[] => {
    if (text.startsWith('SELECT "id" FROM "user"')) return [{ id: 'staff' }];
    if (text.startsWith('SELECT "id", "role" FROM "member"'))
      return [{ id: 'seat', role: 'owner' }];
    if (text.startsWith('SELECT "id", "accountId" FROM "account"'))
      return [{ id: 'provider', accountId: 'ext-1' }];
    return [];
  };
  it('verifies the exact canonical email only after matching membership and subject', async () => {
    const { sql, queries } = fakeSql(memberAnswer);
    const result = await findOrCreateSsoUser(sql, {
      ...baseArgs,
      email: ' STAFF@Example.COM ',
      emailVerified: true,
      organizationId: 'org',
    });
    expect(result.userId).toBe('staff');
    const verification = writes(queries).find((q) =>
      q.text.startsWith('UPDATE "user"'),
    );
    expect(verification?.values).toContain('staff@example.com');
    expect(verification?.values).toContain('staff');
    expect(queries.some((q) => q.text.includes('FOR UPDATE'))).toBe(true);
    expect(
      writes(queries).some((q) => q.text.startsWith('UPDATE "member"')),
    ).toBe(false);
  });
  it.each([false, undefined])(
    'never promotes an unproven provider email (%s)',
    async (emailVerified) => {
      const { sql, queries } = fakeSql(memberAnswer);
      await findOrCreateSsoUser(sql, {
        ...baseArgs,
        email: 'staff@example.com',
        emailVerified,
        organizationId: 'org',
      });
      expect(
        writes(queries).some((q) => q.text.startsWith('UPDATE "user"')),
      ).toBe(false);
    },
  );
  it('refuses a different subject for an already linked account before any mutation [SSO-R4]', async () => {
    const { sql, queries } = fakeSql(memberAnswer);
    expect(
      await findOrCreateSsoUser(sql, {
        ...baseArgs,
        externalId: 'another-subject',
        email: 'staff@example.com',
        emailVerified: true,
        organizationId: 'org',
      }),
    ).toMatchObject({ userId: null, refusal: 'provider_identity_conflict' });
    expect(writes(queries)).toHaveLength(0);
  });
  it('refuses a previously bound subject renamed to another local email [SSO-R4]', async () => {
    const { sql, queries } = fakeSql((text) =>
      text.startsWith('SELECT "userId" FROM "account"')
        ? [{ userId: 'somebody-else' }]
        : memberAnswer(text),
    );
    expect(
      await findOrCreateSsoUser(sql, {
        ...baseArgs,
        email: 'staff@example.com',
        emailVerified: true,
        organizationId: 'org',
      }),
    ).toMatchObject({ userId: null, refusal: 'provider_identity_conflict' });
    expect(writes(queries)).toHaveLength(0);
  });
  it.each([true, false, undefined])(
    'new accounts retain only the provider-proven verification state (%s)',
    async (emailVerified) => {
      const { sql, queries } = fakeSql((text) =>
        text.startsWith('INSERT INTO "user"') ? [{ id: 'new-user' }] : [],
      );
      await findOrCreateSsoUser(sql, {
        ...baseArgs,
        email: 'new@example.com',
        emailVerified,
        organizationId: 'org',
      });
      expect(
        writes(queries).find((q) => q.text.startsWith('INSERT INTO "user"'))
          ?.values[2],
      ).toBe(emailVerified === true);
    },
  );
});

describe('handleSsoLogin — refusal surfaces, session binds the org', () => {
  it('answers the actionable error key and mints NO session for a non-member [SSO-R1]', async () => {
    const { sql, queries } = fakeSql((text) => {
      if (text.startsWith('SELECT "slug" FROM "organization"')) {
        return [{ slug: 'rogue-org-a' }];
      }
      if (text.startsWith('SELECT "id" FROM "user"')) {
        return [{ id: 'victim-user' }];
      }
      if (text.startsWith('SELECT "id", "role" FROM "member"')) return [];
      return [];
    });

    const result = await handleSsoLogin(sql, {
      email: 'victim@example.com',
      name: 'Victim User',
      externalId: 'ext-1',
      providerId: 'entra-id',
      accessToken: 'token',
      organizationId: 'org-rogue-a',
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe('sso.errors.notOrgMember');
    expect(result.sessionToken).toBeUndefined();
    expect(
      queries.some((q) => q.text.startsWith('INSERT INTO "session"')),
    ).toBe(false);
  });

  it("mints the member's session with activeOrganizationId bound to the SSO org [SSO-R3]", async () => {
    const { sql, queries } = fakeSql((text) => {
      if (text.startsWith('SELECT "slug" FROM "organization"')) {
        return [{ slug: 'member-org-b' }];
      }
      if (text.startsWith('SELECT "id" FROM "user"')) {
        return [{ id: 'member-user' }];
      }
      if (text.startsWith('SELECT "id", "role" FROM "member"')) {
        return [{ id: 'm1', role: 'member' }];
      }
      return [];
    });

    const result = await handleSsoLogin(sql, {
      email: 'member@example.com',
      name: 'Member User',
      externalId: 'ext-2',
      providerId: 'entra-id',
      accessToken: 'token',
      organizationId: 'org-member-b',
    });

    expect(result.success).toBe(true);
    expect(result.sessionToken).toBeDefined();
    const sessionInsert = queries.find((q) =>
      q.text.startsWith('INSERT INTO "session"'),
    );
    expect(sessionInsert).toBeDefined();
    expect(sessionInsert?.text).toContain('"activeOrganizationId"');
    expect(sessionInsert?.values).toContain('org-member-b');
  });
});

describe('createSsoUserSession', () => {
  it('binds the session to the SSO org [SSO-R3]', async () => {
    const { sql, queries } = fakeSql(() => []);

    const { sessionToken } = await createSsoUserSession(sql, {
      userId: 'user-1',
      organizationId: 'org-1',
    });

    expect(sessionToken).not.toBe('');
    expect(queries[0]?.text).toContain('"activeOrganizationId"');
    expect(queries[0]?.text).toContain('"trustedOrganizationId"');
    expect(
      queries[0]?.values.filter((value) => value === 'org-1'),
    ).toHaveLength(2);
    expect(queries[0]?.text).not.toContain('"independentIdentityVerifiedAt"');
    expect(queries[0]?.values).toContain('org-1');
    expect(queries[0]?.values).toContain('user-1');
  });

  // The app leaves signing out to a proxy only for a session the proxy's
  // door marked as signed in by it (`lib/shared/proxied-session.ts`, #5259).
  // Bound to its organization like a proxy's, an SSO session names no role
  // and carries no mark, so its person gets Log out (#5137);
  // `session-authority.integration.ts` signs one out over HTTP.
  it('names no proxy role nor proxy sign-in, so its person can sign out of Tale [SSO-R21]', async () => {
    const { sql, queries } = fakeSql(() => []);

    await createSsoUserSession(sql, {
      userId: 'user-1',
      organizationId: 'org-1',
    });

    const insert = queries.find((q) =>
      q.text.startsWith('INSERT INTO "session"'),
    );
    expect(insert?.text).toContain('"trustedOrganizationId"');
    expect(insert?.text).not.toContain('"trustedRole"');
    expect(insert?.text).not.toContain('"signedInByProxy"');
  });
});

/**
 * Org 2FA enforcement on the SSO door: the password path anchors the grace
 * clock in the Better Auth after-hook, which never runs for a session
 * `handleSsoLogin` mints itself — so for SSO users under a policy with
 * exemptSsoUsers=false the anchor was never persisted and the deadline was
 * recomputed as `now + grace` on every read: grace rolled forever.
 */
describe('handleSsoLogin — org 2FA enforcement anchors on the SSO door [SSO-R10]', () => {
  async function writePolicy(slug: string, lines: string[]): Promise<void> {
    const dir = path.join(configRoot, slug, 'governance');
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, 'two-factor-policy.yml'),
      `${lines.join('\n')}\n`,
    );
  }

  const memberFake = (extra: (text: string) => object[] | undefined) =>
    fakeSql((text) => {
      if (text.startsWith('SELECT "slug" FROM "organization"')) {
        return [{ slug: 'grace-org' }];
      }
      if (text.startsWith('SELECT "id" FROM "user"')) {
        return [{ id: 'grace-user' }];
      }
      if (text.startsWith('SELECT "id", "role" FROM "member"')) {
        return [{ id: 'm1', role: 'member' }];
      }
      if (text.startsWith('SELECT "organizationId" FROM "member"')) {
        return [{ organizationId: 'org-grace' }];
      }
      if (text.startsWith('SELECT "twoFactorEnabled"')) {
        return [{ twoFactorEnabled: false }];
      }
      return extra(text);
    });

  const loginArgs = {
    email: 'grace@example.com',
    name: 'Grace User',
    externalId: 'ext-g',
    providerId: 'entra-id',
    accessToken: 'token',
    organizationId: 'org-grace',
  };

  it('anchors the grace clock once for a user under an enforced policy (the regression)', async () => {
    await writePolicy('grace-org', [
      'enforced: true',
      'gracePeriodDays: 7',
      'exemptSsoUsers: false',
    ]);
    const { sql, queries } = memberFake(() => []);
    const before = Date.now();

    const result = await handleSsoLogin(sql, loginArgs);

    expect(result.success).toBe(true);
    const anchorIndex = queries.findIndex((q) =>
      q.text.startsWith('INSERT INTO app.two_factor_grace'),
    );
    expect(anchorIndex).toBeGreaterThan(-1);
    const anchor = queries[anchorIndex];
    expect(anchor?.values[0]).toBe('grace-user');
    const graceUntil = anchor?.values[1];
    expect(typeof graceUntil).toBe('number');
    expect(graceUntil).toBeGreaterThan(before);
    expect(graceUntil).toBeLessThanOrEqual(
      Date.now() + 7 * 24 * 60 * 60 * 1000,
    );
    // Anchored BEFORE the session mint: a failing anchor leaves no orphan
    // session, and the session is still minted under 'grace'.
    const sessionIndex = queries.findIndex((q) =>
      q.text.startsWith('INSERT INTO "session"'),
    );
    expect(sessionIndex).toBeGreaterThan(anchorIndex);
  });

  it('never restarts a running clock — an existing anchor is left as is', async () => {
    await writePolicy('grace-org', [
      'enforced: true',
      'gracePeriodDays: 7',
      'exemptSsoUsers: false',
    ]);
    const { sql, queries } = memberFake((text) => {
      if (text.startsWith('SELECT grace_until_ms')) {
        return [{ graceUntil: Date.now() + 60_000 }];
      }
      return [];
    });

    const result = await handleSsoLogin(sql, loginArgs);

    expect(result.success).toBe(true);
    expect(
      queries.some((q) =>
        q.text.startsWith('INSERT INTO app.two_factor_grace'),
      ),
    ).toBe(false);
  });

  it('leaves an SSO-only user alone when the policy exempts them', async () => {
    await writePolicy('grace-org', [
      'enforced: true',
      'gracePeriodDays: 7',
      'exemptSsoUsers: true',
    ]);
    const { sql, queries } = memberFake((text) => {
      if (text.startsWith('SELECT "providerId" FROM "account"')) {
        return [{ providerId: 'entra-id' }];
      }
      return [];
    });

    const result = await handleSsoLogin(sql, loginArgs);

    expect(result.success).toBe(true);
    expect(
      queries.some((q) =>
        q.text.startsWith('INSERT INTO app.two_factor_grace'),
      ),
    ).toBe(false);
  });
});

describe('handleSsoLogin — a group role rule reads the group ID [SSO-R24]', () => {
  const OPS_ID = '11111111-2222-4333-8444-555555555555';

  async function mappedRoleWrites(groupIds: string[]): Promise<Captured[]> {
    const dir = path.join(configRoot, 'acme', 'governance', 'sso');
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, 'connection.yml'),
      JSON.stringify({
        enabled: true,
        protocol: 'oidc',
        displayName: 'Acme',
        oidc: {
          providerId: 'entra-id',
          issuer: 'https://login.microsoftonline.com/tenant/v2.0',
          scopes: ['openid'],
        },
        provisioning: {
          autoProvisionRole: true,
          defaultRole: 'member',
          roleMappingRules: [
            {
              source: 'group',
              pattern: OPS_ID,
              targetRole: 'admin',
              matchBy: 'id',
            },
          ],
        },
      }),
    );
    await writeFile(
      path.join(dir, 'connection.secrets.json'),
      JSON.stringify({ clientId: 'client-1', clientSecret: 'secret' }),
    );
    const { sql, queries } = fakeSql((text) => {
      if (text.startsWith('SELECT "slug" FROM "organization"')) {
        return [{ slug: 'acme' }];
      }
      if (text.startsWith('SELECT "id" FROM "user"')) return [{ id: 'mia' }];
      if (text.startsWith('SELECT "id", "role" FROM "member"')) {
        return [{ id: 'm1', role: 'member' }];
      }
      return [];
    });
    const result = await handleSsoLogin(sql, {
      email: 'mia@example.com',
      name: 'Mia',
      externalId: 'ext-mia',
      providerId: 'entra-id',
      accessToken: 'token',
      organizationId: 'org-1',
      groups: ['Ops'],
      groupIds,
    });
    expect(result.success).toBe(true);
    return queries.filter((q) => q.text.startsWith('UPDATE "member"'));
  }

  it('gives the role to a member of the group with that ID', async () => {
    const updates = await mappedRoleWrites([OPS_ID]);
    expect(updates).toHaveLength(1);
    expect(updates[0]?.values).toContain('admin');
  });

  it('gives nothing for another group of the same name', async () => {
    expect(
      await mappedRoleWrites(['99999999-2222-4333-8444-555555555555']),
    ).toEqual([]);
  });
});

describe('handleSsoLogin — a disabled seat stays disabled [SSO-R29]', () => {
  async function writeConnection(autoProvisionRole: boolean): Promise<void> {
    const dir = path.join(configRoot, 'acme', 'governance', 'sso');
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, 'connection.yml'),
      JSON.stringify({
        enabled: true,
        protocol: 'oidc',
        displayName: 'Acme',
        oidc: {
          providerId: 'entra-id',
          issuer: 'https://login.microsoftonline.com/tenant/v2.0',
          scopes: ['openid'],
        },
        provisioning: {
          autoProvisionRole,
          defaultRole: 'editor',
          roleMappingRules: [],
        },
      }),
    );
    await writeFile(
      path.join(dir, 'connection.secrets.json'),
      JSON.stringify({ clientId: 'client-1', clientSecret: 'secret' }),
    );
  }

  /** Zoe, linked to the provider already, with the seat the test gives her. */
  const zoe = (role: string) =>
    fakeSql((text) => {
      if (text.startsWith('SELECT "slug" FROM "organization"')) {
        return [{ slug: 'acme' }];
      }
      if (text.startsWith('SELECT "id" FROM "user"')) return [{ id: 'zoe' }];
      if (text.startsWith('SELECT "id", "role" FROM "member"')) {
        return [{ id: 'm-zoe', role }];
      }
      if (text.startsWith('SELECT "id", "accountId" FROM "account"')) {
        return [{ id: 'acc-zoe', accountId: 'ext-zoe' }];
      }
      return [];
    });

  const signIn = (sql: Sql) =>
    handleSsoLogin(sql, {
      email: 'zoe@example.com',
      emailVerified: true,
      name: 'Zoe',
      externalId: 'ext-zoe',
      providerId: 'entra-id',
      accessToken: 'token',
      organizationId: 'org-1',
      teamGroupIds: ['g-1'],
    });

  beforeEach(() => {
    vi.mocked(syncTeamsFromGroupLinks).mockReset().mockResolvedValue({
      membershipsAdded: 0,
      membershipsRemoved: 0,
      errors: [],
    });
  });

  it.each([true, false])(
    'refuses the sign-in before any write (automatic role assignment: %s)',
    async (autoProvisionRole) => {
      await writeConnection(autoProvisionRole);
      const { sql, queries } = zoe('disabled');

      expect(await signIn(sql)).toEqual({
        success: false,
        error: 'sso.errors.seatDisabled',
      });
      // No role, account link, verification, two-factor clock or session.
      expect(writes(queries)).toEqual([]);
      expect(syncTeamsFromGroupLinks).not.toHaveBeenCalled();
    },
  );

  it('reads the seat under a row lock, after the person’s', async () => {
    await writeConnection(true);
    const { sql, queries } = zoe('member');
    await signIn(sql);

    const locks = queries
      .filter((q) => q.text.endsWith('FOR UPDATE'))
      .map((q) => /FROM "(\w+)"/.exec(q.text)?.[1]);
    expect(locks).toEqual(['user', 'member']);
  });

  it.each(['member', 'editor', 'admin'])(
    'signs the person in again once their seat is restored to %s',
    async (role) => {
      await writeConnection(true);
      const { sql, queries } = zoe(role);

      expect((await signIn(sql)).success).toBe(true);
      expect(
        queries.some((q) => q.text.startsWith('INSERT INTO "session"')),
      ).toBe(true);
    },
  );
});

describe('handleSsoLogin — team sync through the group links [SSO-R6]', () => {
  const memberSql = () =>
    fakeSql((text) => {
      if (text.startsWith('SELECT "id" FROM "user"')) return [{ id: 'mia' }];
      if (text.startsWith('SELECT "id", "role" FROM "member"')) {
        return [{ id: 'm1', role: 'member' }];
      }
      return [];
    }).sql;
  const login = (sql: Sql, teamGroupIds?: string[]) =>
    handleSsoLogin(sql, {
      email: 'mia@example.com',
      name: 'Mia',
      externalId: 'ext-mia',
      providerId: 'entra-id',
      accessToken: 'token',
      organizationId: 'org-1',
      groups: ['Ops'],
      groupIds: ['g-direct'],
      ...(teamGroupIds !== undefined ? { teamGroupIds } : {}),
    });

  beforeEach(() => {
    vi.mocked(syncTeamsFromGroupLinks).mockReset().mockResolvedValue({
      membershipsAdded: 0,
      membershipsRemoved: 0,
      errors: [],
    });
  });

  it('hands every held group ID to the sync, and an empty list too', async () => {
    const sql = memberSql();
    for (const groupIds of [['g-direct', 'g-nested'], []]) {
      expect((await login(sql, groupIds)).success).toBe(true);
      expect(syncTeamsFromGroupLinks).toHaveBeenLastCalledWith(sql, {
        organizationId: 'org-1',
        userId: 'mia',
        userEmail: 'mia@example.com',
        groupIds,
      });
    }
  });

  it('leaves the teams alone when the groups are unknown [SSO-R8]', async () => {
    expect((await login(memberSql())).success).toBe(true);
    expect(syncTeamsFromGroupLinks).not.toHaveBeenCalled();
  });

  it('signs the person in even when the sync fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(syncTeamsFromGroupLinks).mockRejectedValue(new Error('down'));
    expect((await login(memberSql(), ['g-1'])).success).toBe(true);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});
