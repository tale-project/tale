// @vitest-environment node

import type { Sql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { emitHintInTx } from '../../realtime/outbox.ts';
import { createAuditLog } from '../audit_logs/service.ts';
import { notifyUser } from '../collab/service.ts';
import {
  isApiKeyHolderBlockedInOrg,
  listBlockingOrgSlugs,
} from './block-check.ts';
import { listMemberPersonalApiKeys, setApiKeyHolderBlock } from './blocks.ts';
import type { ApiKeyActor } from './service.ts';

/**
 * An organization's blocks on its members' own API keys (APIKEY-R11): who
 * may block or free a member, that a block covers every key they make for
 * themselves in its organization only, who may lift it, the audit row and
 * the holder's notice of each change, and the list an Owner or Admin reads.
 * Driven against a scripted database that keeps both block tables, so a
 * block, its repeat and its lift are read back as they stand.
 */

vi.mock('../audit_logs/service.ts', () => ({
  createAuditLog: vi.fn(() => Promise.resolve('audit-1')),
}));
vi.mock('../collab/service.ts', () => ({
  notifyUser: vi.fn(() => Promise.resolve()),
}));
vi.mock('../../realtime/outbox.ts', () => ({
  emitHintInTx: vi.fn(() => Promise.resolve()),
}));

const ORG = 'org-1';
const OTHER_ORG = 'org-2';
const SLUGS: Record<string, string> = { [ORG]: 'acme', [OTHER_ORG]: 'beta' };

interface Statement {
  text: string;
  values: unknown[];
}

interface Key {
  name: string | null;
  start: string | null;
  suffix: string | null;
  /** Whose key it is. */
  holder: string;
  /** A key bound to an organization (`app.api_key_owners`). */
  bound?: boolean;
  /** `false` once the key was turned off; absent while it is on. */
  enabled?: boolean;
  /** When the key stops working; absent when it never does. */
  expiresAt?: Date;
}

interface Block {
  by: string;
  /** The role it was placed with; null when the audit log told none. */
  role: string | null;
  at: number;
}

interface World {
  /** Member roles in ORG, by user id. */
  members?: Record<string, string>;
  keys?: Record<string, Key>;
  /** The holders' blocks, keyed `<org id>|<user id>`. */
  blocks?: Map<string, Block>;
  /** Rows of the per-key table before it, keyed `<org id>|<user id>`. */
  legacy?: Map<string, Omit<Block, 'role'>>;
  users?: Record<string, string>;
}

const CREATED = new Date('2026-10-01T09:00:00.000Z');
const LAST_USED = new Date('2026-10-30T17:45:00.000Z');

function fakeSql(state: World = {}): {
  sql: Sql;
  statements: Statement[];
  blocks: Map<string, Block>;
  legacy: Map<string, Omit<Block, 'role'>>;
} {
  const statements: Statement[] = [];
  const blocks = state.blocks ?? new Map<string, Block>();
  const legacy = state.legacy ?? new Map<string, Omit<Block, 'role'>>();
  const keys = state.keys ?? {};
  const at = (organizationId: unknown, holder: unknown) =>
    `${String(organizationId)}|${String(holder)}`;
  const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    statements.push({ text, values });
    if (text.includes('FROM "member"')) {
      const [organizationId, userId] = values;
      const role =
        organizationId === ORG ? state.members?.[String(userId)] : undefined;
      return Promise.resolve(
        role === undefined
          ? []
          : [{ id: `m-${String(userId)}`, organizationId, userId, role }],
      );
    }
    if (text.includes('k."referenceId" AS "holderUserId"')) {
      const id = String(values[0]);
      const key = keys[id];
      return Promise.resolve(
        key === undefined || key.bound === true
          ? []
          : [{ holderUserId: key.holder }],
      );
    }
    if (text.includes('b.blocked_at_ms AS "blockedAtMs"')) {
      const id = at(values[0], values[1]);
      const old = legacy.get(id);
      const block =
        blocks.get(id) ??
        (old === undefined ? undefined : { ...old, role: null });
      return Promise.resolve(
        block === undefined
          ? []
          : [
              {
                blockedBy: block.by,
                blockedByRole: block.role,
                // postgres.js reads a bigint as a string.
                blockedAtMs: String(block.at),
                blockedByName: state.users?.[block.by] ?? null,
              },
            ],
      );
    }
    if (text.startsWith('SELECT k."id", k."name"')) {
      const [holder] = values;
      // The query's own filters, as Postgres applies them: a key turned off
      // or expired is left out only when the query asks for that.
      const onlyLive =
        text.includes('k."enabled" IS NOT FALSE') &&
        text.includes('k."expiresAt" > now()');
      return Promise.resolve(
        Object.entries(keys)
          .filter(([, key]) => key.holder === holder && key.bound !== true)
          .filter(
            ([, key]) =>
              !onlyLive ||
              (key.enabled !== false &&
                (key.expiresAt === undefined ||
                  key.expiresAt.getTime() > Date.now())),
          )
          .map(([id, key]) => {
            const row: Record<string, unknown> = {
              id,
              name: key.name,
              start: key.start,
              prefix: null,
              suffix: key.suffix,
              enabled: key.enabled ?? true,
              expiresAt: key.expiresAt ?? null,
              createdAt: CREATED,
            };
            // Only what the query selects comes back.
            if (text.includes('k."lastRequest"')) row.lastRequest = LAST_USED;
            return row;
          }),
      );
    }
    if (text.startsWith('INSERT INTO app.api_key_holder_org_blocks')) {
      const [organizationId, holder, by, role, placedAt] = values;
      blocks.set(at(organizationId, holder), {
        by: String(by),
        role: String(role),
        at: Number(placedAt),
      });
      return Promise.resolve([]);
    }
    if (text.startsWith('DELETE FROM app.api_key_holder_org_blocks')) {
      blocks.delete(at(values[0], values[1]));
      return Promise.resolve([]);
    }
    if (text.startsWith('DELETE FROM app.api_key_org_blocks')) {
      legacy.delete(at(values[0], values[1]));
      return Promise.resolve([]);
    }
    if (text.startsWith('SELECT 1 AS one FROM app.api_key_holder_org_blocks')) {
      const id = at(values[0], values[1]);
      return Promise.resolve(
        blocks.has(id) || legacy.has(id) ? [{ one: 1 }] : [],
      );
    }
    if (text.startsWith('SELECT o."slug" FROM "organization" o')) {
      const [holder] = values;
      return Promise.resolve(
        [...blocks.keys(), ...legacy.keys()]
          .filter((id) => id.endsWith(`|${String(holder)}`))
          .map((id) => ({ slug: SLUGS[id.split('|')[0] ?? ''] ?? null })),
      );
    }
    return Promise.resolve([]);
  };
  const sql = Object.assign(tag, {
    begin: (_options: string, callback: (tx: unknown) => Promise<unknown>) =>
      callback(tag),
  });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a template-tag stand-in for postgres.js
  return { sql: sql as unknown as Sql, statements, blocks, legacy };
}

const MEMBERS: Record<string, string> = {
  ada: 'admin',
  ines: 'admin',
  olav: 'owner',
  oona: 'owner',
  mia: 'member',
  dev: 'developer',
  gone: 'disabled',
};

const KEYS: Record<string, Key> = {
  'key-mia': {
    name: 'CI deploy',
    start: 'tale_ab',
    suffix: 'wxyz',
    holder: 'mia',
  },
  'key-mia-2': { name: null, start: 'tale_cd', suffix: null, holder: 'mia' },
  'key-olav': {
    name: 'Olav laptop',
    start: 'tale_ol',
    suffix: 'av12',
    holder: 'olav',
  },
  'key-ines': {
    name: 'Ines sync',
    start: 'tale_in',
    suffix: 'es34',
    holder: 'ines',
  },
  'key-oona': { name: 'Oona', start: 'tale_oo', suffix: null, holder: 'oona' },
  'key-ada': { name: 'Ada', start: 'tale_ad', suffix: null, holder: 'ada' },
  'key-gone': { name: 'Old', start: 'tale_go', suffix: null, holder: 'gone' },
  'key-bound': {
    name: 'Acme bot',
    start: 'tale_bo',
    suffix: null,
    holder: 'svc-1',
    bound: true,
  },
  'key-stranger': {
    name: 'Elsewhere',
    start: 'tale_st',
    suffix: null,
    holder: 'stranger',
  },
};

const actor = (userId: string): ApiKeyActor => ({
  userId,
  email: `${userId}@example.test`,
  name: userId.charAt(0).toUpperCase() + userId.slice(1),
  role: MEMBERS[userId] ?? 'member',
});

function world(blocks?: Map<string, Block>): World {
  return {
    members: MEMBERS,
    keys: KEYS,
    users: { ada: 'Ada', olav: 'Olav', oona: 'Oona' },
    ...(blocks !== undefined ? { blocks } : {}),
  };
}

const audited = () => vi.mocked(createAuditLog).mock.calls.map((c) => c[1]);
const writes = (statements: Statement[]) =>
  statements.filter((s) =>
    /^(INSERT INTO|DELETE FROM) app\.api_key_(holder_)?org_blocks/.test(s.text),
  );

/** Block a member here, or lift their block, as `userId`. */
const setBlock = (
  sql: Sql,
  userId: string,
  memberUserId: string,
  blocked: boolean,
) =>
  setApiKeyHolderBlock(
    { sql },
    {
      organizationId: ORG,
      actor: actor(userId),
      target: { memberUserId },
      blocked,
    },
  );
const placed = (by: string, role: string | null, at = 1): Block => ({
  by,
  role,
  at,
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe('setApiKeyHolderBlock — blocking a member’s own keys here', () => {
  it('blocks the member in this organization only: one audit row, a hint, and the holder is told [APIKEY-R11]', async () => {
    const { sql, blocks } = fakeSql(world());

    await expect(setBlock(sql, 'ada', 'mia', true)).resolves.toEqual({
      changed: true,
    });

    expect(blocks.get(`${ORG}|mia`)).toMatchObject({
      by: 'ada',
      role: 'admin',
    });
    await expect(isApiKeyHolderBlockedInOrg(sql, ORG, 'mia')).resolves.toBe(
      true,
    );
    // The holder's other organization still lets their keys in.
    await expect(
      isApiKeyHolderBlockedInOrg(sql, OTHER_ORG, 'mia'),
    ).resolves.toBe(false);
    await expect(listBlockingOrgSlugs(sql, 'mia')).resolves.toEqual(
      new Set(['acme']),
    );

    expect(audited()).toEqual([
      expect.objectContaining({
        organizationId: ORG,
        actorId: 'ada',
        actorRole: 'admin',
        actorType: 'user',
        action: 'api_key.blocked',
        category: 'security',
        resourceType: 'user',
        resourceId: 'mia',
        newState: {
          holderUserId: 'mia',
          blocked: true,
          blockedBy: 'ada',
          blockedByRole: 'admin',
        },
        status: 'success',
      }),
    ]);
    expect(audited()[0]).not.toHaveProperty('previousState');
    expect(emitHintInTx).toHaveBeenCalledWith(expect.anything(), {
      orgId: ORG,
      entity: 'api_key',
      entityId: 'mia',
    });
    expect(notifyUser).toHaveBeenCalledTimes(1);
    expect(notifyUser).toHaveBeenCalledWith(
      sql,
      expect.objectContaining({
        organizationId: ORG,
        userId: 'mia',
        type: 'api_key_blocked',
        titleKey: 'apiKeyBlockedForYou',
        bodyKey: 'apiKeyBlockedForYouBody',
        params: { name: 'Ada', apiKeys: true },
        resourceType: 'user',
        resourceId: 'mia',
        actorId: 'ada',
      }),
    );
  });

  it('covers a key the member makes after the block [APIKEY-R11]', async () => {
    const keys = { ...KEYS };
    const { sql } = fakeSql({ ...world(), keys });
    await setBlock(sql, 'ada', 'mia', true);
    keys['key-mia-new'] = {
      name: 'Made afterwards',
      start: 'tale_nw',
      suffix: null,
      holder: 'mia',
    };

    const listed = await listMemberPersonalApiKeys(sql, {
      organizationId: ORG,
      actor: actor('ada'),
      memberUserId: 'mia',
    });
    const later = listed.keys.find((key) => key.id === 'key-mia-new');
    expect(later?.blocked).toMatchObject({ by: { userId: 'ada' } });
  });

  it('acts on the holder when the deprecated route names one of their keys [APIKEY-R11]', async () => {
    const { sql, blocks } = fakeSql(world());
    const byKey = (keyId: string, blocked: boolean) =>
      setApiKeyHolderBlock(
        { sql },
        {
          organizationId: ORG,
          actor: actor('ada'),
          target: { keyId },
          blocked,
        },
      );
    await expect(byKey('key-mia', true)).resolves.toEqual({ changed: true });
    expect([...blocks.keys()]).toEqual([`${ORG}|mia`]);
    // Another key of the same person: they are blocked already.
    await expect(byKey('key-mia-2', true)).resolves.toEqual({ changed: false });
    await expect(byKey('key-mia-2', false)).resolves.toEqual({ changed: true });
    expect(blocks.size).toBe(0);
  });

  it.each([
    ['an Owner', 'olav', 'an Admin', 'ines'],
    ['an Owner', 'olav', 'another Owner', 'oona'],
    ['an Owner', 'olav', 'a disabled member', 'gone'],
    ['an Admin', 'ada', 'another Admin', 'ines'],
  ])(
    '%s (%s) may block %s [APIKEY-R11]',
    async (_who, userId, _whom, holder) => {
      const { sql, blocks } = fakeSql(world());
      await expect(setBlock(sql, userId, holder, true)).resolves.toEqual({
        changed: true,
      });
      expect(blocks.has(`${ORG}|${holder}`)).toBe(true);
    },
  );

  it.each([
    ['an Admin on an Owner', 'ada', 'olav'],
    ['an Admin on themselves', 'ada', 'ada'],
    ['an Owner on themselves', 'olav', 'olav'],
  ])(
    'refuses %s, to block and to lift, and writes nothing [APIKEY-R11]',
    async (_what, userId, holder) => {
      const { sql, statements } = fakeSql(
        world(new Map([[`${ORG}|${holder}`, placed('oona', 'owner')]])),
      );
      for (const blocked of [true, false]) {
        await expect(
          setBlock(sql, userId, holder, blocked),
        ).rejects.toMatchObject({
          code: 'API_KEY_BLOCK_FORBIDDEN',
          status: 403,
        });
      }
      expect(writes(statements)).toEqual([]);
      expect(createAuditLog).not.toHaveBeenCalled();
      expect(notifyUser).not.toHaveBeenCalled();
    },
  );

  it.each(['mia', 'dev', 'gone'])(
    'refuses %s, who is no Owner or Admin, before reading the key [APIKEY-R11]',
    async (userId) => {
      const { sql, statements } = fakeSql(world());
      for (const target of [{ keyId: 'key-ines' }, { memberUserId: 'ines' }]) {
        await expect(
          setApiKeyHolderBlock(
            { sql },
            {
              organizationId: ORG,
              actor: actor(userId),
              target,
              blocked: true,
            },
          ),
        ).rejects.toMatchObject({
          code: 'API_KEY_BLOCK_FORBIDDEN',
          status: 403,
        });
      }
      expect(statements).toEqual([]);
      expect(createAuditLog).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['a key bound to an organization', { keyId: 'key-bound' }, 'KEY'],
    ['the key of no member here', { keyId: 'key-stranger' }, 'KEY'],
    ['a key that does not exist', { keyId: 'key-none' }, 'KEY'],
    ['someone who is no member here', { memberUserId: 'stranger' }, 'MEMBER'],
  ])('answers %s as not found [APIKEY-R11]', async (_what, target, what) => {
    const { sql, statements } = fakeSql(world());
    await expect(
      setApiKeyHolderBlock(
        { sql },
        { organizationId: ORG, actor: actor('olav'), target, blocked: true },
      ),
    ).rejects.toMatchObject({
      code: what === 'KEY' ? 'API_KEY_NOT_FOUND' : 'API_KEY_MEMBER_NOT_FOUND',
      status: 404,
    });
    expect(writes(statements)).toEqual([]);
    expect(createAuditLog).not.toHaveBeenCalled();
  });

  it('reads no key with a binding as a member’s personal key [APIKEY-R11]', async () => {
    const { sql, statements } = fakeSql(world());
    await setApiKeyHolderBlock(
      { sql },
      {
        organizationId: ORG,
        actor: actor('ada'),
        target: { keyId: 'key-mia' },
        blocked: true,
      },
    );
    await listMemberPersonalApiKeys(sql, {
      organizationId: ORG,
      actor: actor('ada'),
      memberUserId: 'mia',
    });
    const keyReads = statements.filter((s) =>
      s.text.includes('FROM "apikey" k'),
    );
    expect(keyReads).toHaveLength(2);
    for (const read of keyReads) {
      expect(read.text).toContain(
        'LEFT JOIN app.api_key_owners o ON o.api_key_id = k."id"',
      );
      expect(read.text).toContain('AND o.api_key_id IS NULL');
    }
  });

  it('lifts a block: one audit row, a hint, and the holder is told their keys work here again [APIKEY-R11]', async () => {
    const { sql, blocks } = fakeSql(
      world(new Map([[`${ORG}|mia`, placed('ines', 'admin')]])),
    );
    await expect(setBlock(sql, 'ada', 'mia', false)).resolves.toEqual({
      changed: true,
    });

    expect(blocks.size).toBe(0);
    await expect(isApiKeyHolderBlockedInOrg(sql, ORG, 'mia')).resolves.toBe(
      false,
    );
    expect(audited()).toEqual([
      expect.objectContaining({
        actorId: 'ada',
        action: 'api_key.unblocked',
        category: 'security',
        resourceType: 'user',
        resourceId: 'mia',
        previousState: {
          holderUserId: 'mia',
          blocked: true,
          blockedBy: 'ines',
          blockedByRole: 'admin',
        },
      }),
    ]);
    expect(emitHintInTx).toHaveBeenCalledTimes(1);
    expect(notifyUser).toHaveBeenCalledWith(
      sql,
      expect.objectContaining({
        userId: 'mia',
        type: 'api_key_unblocked',
        titleKey: 'apiKeyUnblockedForYou',
        bodyKey: 'apiKeyUnblockedForYouBody',
        params: { name: 'Ada', apiKeys: true },
      }),
    );
  });

  it.each([
    ['an Owner placed', 'owner'],
    ['whose placer’s role is unknown', null],
  ])(
    'holds a block %s against an Admin, and an Owner lifts it [APIKEY-R11]',
    async (_what, role) => {
      const { sql, blocks, statements } = fakeSql(
        world(new Map([[`${ORG}|mia`, placed('olav', role)]])),
      );
      await expect(setBlock(sql, 'ada', 'mia', false)).rejects.toMatchObject({
        code: 'API_KEY_BLOCK_FORBIDDEN',
        status: 403,
      });
      // Nor does blocking again hand the block to the Admin.
      await expect(setBlock(sql, 'ada', 'mia', true)).resolves.toEqual({
        changed: false,
      });
      expect(writes(statements)).toEqual([]);
      expect(createAuditLog).not.toHaveBeenCalled();

      await expect(setBlock(sql, 'oona', 'mia', false)).resolves.toEqual({
        changed: true,
      });
      expect(blocks.size).toBe(0);
    },
  );

  it('lets an Owner take over an Admin’s block: audited with the earlier placer, the holder not told twice [APIKEY-R11]', async () => {
    const { sql, blocks } = fakeSql(world());
    await setBlock(sql, 'ada', 'mia', true);
    await expect(setBlock(sql, 'olav', 'mia', true)).resolves.toEqual({
      changed: true,
    });

    expect(blocks.get(`${ORG}|mia`)).toMatchObject({
      by: 'olav',
      role: 'owner',
    });
    expect(audited()[1]).toMatchObject({
      action: 'api_key.blocked',
      previousState: { blockedBy: 'ada', blockedByRole: 'admin' },
      newState: { blockedBy: 'olav', blockedByRole: 'owner' },
    });
    expect(notifyUser).toHaveBeenCalledTimes(1);
    await expect(setBlock(sql, 'ada', 'mia', false)).rejects.toMatchObject({
      code: 'API_KEY_BLOCK_FORBIDDEN',
    });
  });

  it('honours a row a previous image wrote per key, as an Owner’s, and lifts it from both tables [APIKEY-R11]', async () => {
    const { sql, blocks, legacy } = fakeSql({
      ...world(new Map([[`${ORG}|mia`, placed('olav', 'owner')]])),
      legacy: new Map([
        [`${ORG}|mia`, { by: 'ada', at: 1 }],
        [`${ORG}|dev`, { by: 'ada', at: 1 }],
      ]),
    });
    await expect(isApiKeyHolderBlockedInOrg(sql, ORG, 'dev')).resolves.toBe(
      true,
    );
    await expect(listBlockingOrgSlugs(sql, 'dev')).resolves.toEqual(
      new Set(['acme']),
    );
    await expect(setBlock(sql, 'ada', 'dev', false)).rejects.toMatchObject({
      code: 'API_KEY_BLOCK_FORBIDDEN',
    });
    for (const holder of ['dev', 'mia']) {
      await expect(setBlock(sql, 'olav', holder, false)).resolves.toEqual({
        changed: true,
      });
      await expect(isApiKeyHolderBlockedInOrg(sql, ORG, holder)).resolves.toBe(
        false,
      );
    }
    expect(blocks.size + legacy.size).toBe(0);
  });

  it('changes and writes nothing on a repeated block or lift [APIKEY-R11]', async () => {
    const { sql } = fakeSql(world());
    const set = (blocked: boolean) => setBlock(sql, 'ada', 'mia', blocked);

    await expect(set(true)).resolves.toEqual({ changed: true });
    await expect(set(true)).resolves.toEqual({ changed: false });
    await expect(set(false)).resolves.toEqual({ changed: true });
    await expect(set(false)).resolves.toEqual({ changed: false });

    expect(audited().map((row) => row.action)).toEqual([
      'api_key.blocked',
      'api_key.unblocked',
    ]);
    expect(emitHintInTx).toHaveBeenCalledTimes(2);
    expect(notifyUser).toHaveBeenCalledTimes(2);
  });

  it('keeps the block when the holder’s notice cannot be written, and logs it [APIKEY-R11]', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(notifyUser).mockRejectedValueOnce(new Error('bell down'));
    const { sql, blocks } = fakeSql(world());

    await expect(setBlock(sql, 'ada', 'mia', true)).resolves.toEqual({
      changed: true,
    });
    expect(blocks.has(`${ORG}|mia`)).toBe(true);
    expect(errors).toHaveBeenCalledWith(
      '[api-keys] failed to notify the holder of a block change',
      'bell down',
    );
    errors.mockRestore();
  });
});

describe('listMemberPersonalApiKeys — a member’s own keys, as this organization sees them', () => {
  it('lists the keys and this organization’s block on the member, for an Admin who may block them [APIKEY-R11]', async () => {
    const { sql } = fakeSql(
      world(
        new Map([
          [`${ORG}|mia`, placed('ada', 'admin', 1_790_000_000)],
          // Blocked elsewhere: here their keys work.
          [`${OTHER_ORG}|dev`, placed('olav', 'owner')],
        ]),
      ),
    );
    const block = {
      at: 1_790_000_000,
      by: { userId: 'ada', name: 'Ada', role: 'admin' },
    };

    await expect(
      listMemberPersonalApiKeys(sql, {
        organizationId: ORG,
        actor: actor('ada'),
        memberUserId: 'mia',
      }),
    ).resolves.toEqual({
      keys: [
        {
          id: 'key-mia',
          name: 'CI deploy',
          start: 'tale_ab',
          prefix: null,
          suffix: 'wxyz',
          enabled: true,
          expiresAt: null,
          createdAt: CREATED.getTime(),
          blocked: block,
        },
        expect.objectContaining({ id: 'key-mia-2', blocked: block }),
      ],
      blocked: block,
      canBlock: true,
      canLift: true,
    });
    await expect(
      listMemberPersonalApiKeys(sql, {
        organizationId: ORG,
        actor: actor('ada'),
        memberUserId: 'dev',
      }),
    ).resolves.toEqual({
      keys: [],
      blocked: null,
      canBlock: true,
      canLift: false,
    });
  });

  it.each([
    ['an Admin', 'ada', false],
    ['an Owner', 'oona', true],
  ])(
    'tells %s whether they may lift an Owner’s block [APIKEY-R11]',
    async (_who, viewer, canLift) => {
      const { sql } = fakeSql(
        world(new Map([[`${ORG}|mia`, placed('olav', 'owner')]])),
      );
      await expect(
        listMemberPersonalApiKeys(sql, {
          organizationId: ORG,
          actor: actor(viewer),
          memberUserId: 'mia',
        }),
      ).resolves.toMatchObject({
        blocked: { by: { userId: 'olav', role: 'owner' } },
        canBlock: true,
        canLift,
      });
    },
  );

  it('leaves out a key turned off or expired, which works nowhere [APIKEY-R11]', async () => {
    const { sql } = fakeSql({
      ...world(),
      keys: {
        ...KEYS,
        'key-mia-off': {
          name: 'Turned off',
          start: 'tale_cd',
          suffix: 'off1',
          holder: 'mia',
          enabled: false,
        },
        'key-mia-old': {
          name: 'Expired',
          start: 'tale_ef',
          suffix: 'old1',
          holder: 'mia',
          expiresAt: new Date('2026-01-01T00:00:00.000Z'),
        },
        'key-mia-later': {
          name: 'Expires later',
          start: 'tale_gh',
          suffix: 'new1',
          holder: 'mia',
          expiresAt: new Date('2099-01-01T00:00:00.000Z'),
        },
      },
    });

    const listed = await listMemberPersonalApiKeys(sql, {
      organizationId: ORG,
      actor: actor('ada'),
      memberUserId: 'mia',
    });
    expect(listed.keys.map((key) => key.id)).toEqual([
      'key-mia',
      'key-mia-2',
      'key-mia-later',
    ]);
  });

  it('sends no last use: the key’s last use is global and would tell of the holder’s other organizations [APIKEY-R11]', async () => {
    const { sql, statements } = fakeSql(world());

    const listed = await listMemberPersonalApiKeys(sql, {
      organizationId: ORG,
      actor: actor('ada'),
      memberUserId: 'mia',
    });
    expect(listed.keys).not.toHaveLength(0);
    for (const key of listed.keys) {
      expect(key).not.toHaveProperty('lastRequest');
    }
    expect(statements.some((s) => s.text.includes('lastRequest'))).toBe(false);
  });

  it.each([
    ['an Owner’s keys, to an Admin', 'ada', 'olav'],
    ['an Admin’s own keys', 'ada', 'ada'],
  ])(
    'shows %s, but offers no block [APIKEY-R11]',
    async (_what, viewer, holder) => {
      const { sql } = fakeSql(world());
      const listed = await listMemberPersonalApiKeys(sql, {
        organizationId: ORG,
        actor: actor(viewer),
        memberUserId: holder,
      });
      expect(listed.keys.map((key) => key.id)).toEqual([`key-${holder}`]);
      expect(listed.canBlock).toBe(false);
    },
  );

  it('lets an Owner block an Admin’s keys [APIKEY-R11]', async () => {
    const { sql } = fakeSql(world());
    await expect(
      listMemberPersonalApiKeys(sql, {
        organizationId: ORG,
        actor: actor('olav'),
        memberUserId: 'ines',
      }),
    ).resolves.toMatchObject({ canBlock: true });
  });

  it('refuses a Member, and answers a non-member as not found [APIKEY-R11]', async () => {
    const { sql } = fakeSql(world());
    await expect(
      listMemberPersonalApiKeys(sql, {
        organizationId: ORG,
        actor: actor('mia'),
        memberUserId: 'ines',
      }),
    ).rejects.toMatchObject({ code: 'API_KEY_BLOCK_FORBIDDEN', status: 403 });
    await expect(
      listMemberPersonalApiKeys(sql, {
        organizationId: ORG,
        actor: actor('ada'),
        memberUserId: 'stranger',
      }),
    ).rejects.toMatchObject({ code: 'API_KEY_MEMBER_NOT_FOUND', status: 404 });
  });
});
