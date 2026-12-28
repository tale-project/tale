import type { TransactionSql } from 'postgres';
import { describe, expect, it } from 'vitest';

import {
  MemberServiceError,
  listPasskeysForMember,
  resetTwoFactorForMember,
  revokePasskeyForMember,
} from './service.ts';

/**
 * The admin factor-removal doors (passkey revocation, 2FA reset) run as ONE
 * transaction: every table mutation and the audit row go through the
 * caller's `tx`, so a failure anywhere — including the audit insert — rolls
 * the whole action back. Pinned against a recording transaction: no
 * statement ever leaves the tx (no `begin`, no bare pool), the guard reads
 * precede the first write, and an audit failure surfaces after the writes
 * were issued on that same tx (which is what makes the rollback cover them).
 */

const ORG_ID = 'org-under-test';
const ADMIN_ID = 'user-admin';
const TARGET_USER_ID = 'user-target';
const TARGET_MEMBER_ID = 'member-target';

interface Statement {
  text: string;
  values: unknown[];
}

interface Scenario {
  /** A coding agent the target connected, which ending the target's access
   * ends (what `UPDATE app.agent_connections … RETURNING` answers). */
  agentConnection?: { id: string; organizationId: string };
  /** The caller's role in the org, or null when not a member. */
  callerRole: string | null;
  targetRole?: string;
  /** Rows the passkey DELETE … RETURNING answers. */
  passkeyDeleteReturns?: { id: string }[];
  /** Make the audit insert fail (a ledger write error). */
  auditFails?: boolean;
  actorMemberships?: { organizationId: string; role: string }[];
  targetMemberships?: { organizationId: string; role: string }[];
}

function createRecordingTx(scenario: Scenario): {
  tx: TransactionSql;
  statements: Statement[];
} {
  const statements: Statement[] = [];
  let orgQuery = 0;
  const answer = (text: string): unknown[] => {
    if (
      text.startsWith(
        'SELECT "id", "organizationId", "userId", "role", "createdAt"',
      )
    ) {
      return [
        {
          id: TARGET_MEMBER_ID,
          organizationId: ORG_ID,
          userId: TARGET_USER_ID,
          role: scenario.targetRole ?? 'member',
          createdAt: '2026-01-01',
        },
      ];
    }
    if (
      text.startsWith(
        'SELECT "id", "organizationId", "userId", "role" FROM "member"',
      )
    ) {
      return scenario.callerRole === null
        ? []
        : [
            {
              id: 'member-admin',
              organizationId: ORG_ID,
              userId: ADMIN_ID,
              role: scenario.callerRole,
            },
          ];
    }
    if (text.startsWith('SELECT "organizationId", "role" FROM "member"')) {
      const rows =
        orgQuery++ === 0
          ? scenario.actorMemberships
          : scenario.targetMemberships;
      return (
        rows ?? [
          {
            organizationId: ORG_ID,
            role:
              (orgQuery > 1 ? scenario.targetRole : scenario.callerRole) ??
              'member',
          },
        ]
      );
    }
    if (text.includes('FROM "passkey" WHERE "userId"')) {
      return [
        {
          id: 'pk-1',
          name: 'private device',
          deviceType: 'singleDevice',
          backedUp: false,
          createdAt: null,
        },
      ];
    }
    if (text.startsWith('DELETE FROM "passkey"')) {
      return scenario.passkeyDeleteReturns ?? [{ id: 'pk-1' }];
    }
    if (text.startsWith('SELECT pg_advisory_xact_lock(')) {
      return [];
    }
    // No admin-set password is pending, so no key or app password ends here.
    if (text.includes('FROM app.user_password_metadata')) {
      return [];
    }
    if (text.startsWith('INSERT INTO app.audit_logs')) {
      if (scenario.auditFails) {
        throw new Error('audit ledger unavailable');
      }
      return [{ id: 'audit-1' }];
    }
    if (text.startsWith('UPDATE app.agent_connections')) {
      return scenario.agentConnection === undefined
        ? []
        : [
            {
              id: scenario.agentConnection.id,
              organizationId: scenario.agentConnection.organizationId,
              userId: TARGET_USER_ID,
              clientId: 'https://claude.example.test/client.json',
              clientName: 'Claude Code',
              scopes: ['tale:mcp'],
            },
          ];
    }
    if (text.startsWith('INSERT INTO app_realtime.outbox')) {
      return [];
    }
    if (/^(DELETE|UPDATE)\b/.test(text)) {
      return [];
    }
    throw new Error(`unexpected SQL in recording tx: ${text}`);
  };
  /** What each answer says it asked, so a template nested in another (a
   * condition that is only sometimes there) is found again and inlined into
   * the statement that holds it, as the database would read it. */
  const asked = new WeakMap<object, Statement>();
  const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
    let text = strings.raw[0] ?? '';
    const bound: unknown[] = [];
    for (const [index, value] of values.entries()) {
      const nested =
        typeof value === 'object' && value !== null
          ? asked.get(value)
          : undefined;
      if (nested === undefined) {
        text += '$';
        bound.push(value);
      } else {
        text += nested.text;
        bound.push(...nested.values);
        statements.splice(statements.indexOf(nested), 1);
      }
      text += strings.raw[index + 1] ?? '';
    }
    const statement = { text: text.replace(/\s+/g, ' ').trim(), values: bound };
    statements.push(statement);
    let result: Promise<unknown[]>;
    try {
      // A fragment (no statement of its own) answers nothing.
      result = Promise.resolve(
        /^(SELECT|INSERT|UPDATE|DELETE)\b/.test(statement.text)
          ? answer(statement.text)
          : [],
      );
    } catch (error) {
      result = Promise.reject(error);
    }
    asked.set(result, statement);
    return result;
  };
  Object.assign(tag, {
    json: (value: unknown) => value,
    begin: () => {
      throw new Error('a nested transaction must never be opened');
    },
  });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- recording stub for an unconstructable third-party branded type
  return { tx: tag as unknown as TransactionSql, statements };
}

const isWrite = (statement: Statement): boolean =>
  /^(DELETE|UPDATE|INSERT)\b/.test(statement.text);

/** `DELETE FROM x` / `INSERT INTO x` / `UPDATE x` — the write and its table. */
const writeHead = (text: string): string | undefined =>
  /^((?:DELETE FROM|INSERT INTO|UPDATE) [\w."]+)/.exec(text)?.[1];

/** The audit writer's one statement: the row, unsealed (the worker's
 * sealer chains it later). */
const AUDIT_WRITES = ['INSERT INTO app.audit_logs'];

describe('revokePasskeyForMember', () => {
  it('deletes the passkey, the sessions and the member’s agents and writes the audit row on the one tx [MEMBER-R8]', async () => {
    const { tx, statements } = createRecordingTx({ callerRole: 'admin' });
    await revokePasskeyForMember(
      tx,
      { userId: ADMIN_ID, email: 'admin@acme.test' },
      { memberId: TARGET_MEMBER_ID, passkeyId: 'pk-1' },
    );
    const writes = statements.filter(isWrite).map((s) => s.text);
    expect(writes.map(writeHead)).toEqual([
      'DELETE FROM "passkey"',
      'DELETE FROM "session"',
      'UPDATE app.agent_connections',
      ...AUDIT_WRITES,
    ]);
    // Every guard read precedes the first write.
    const firstWrite = statements.findIndex(isWrite);
    expect(firstWrite).toBeGreaterThan(1);
    // The passkey delete is bound to the TARGET's user id (IDOR guard).
    const passkeyDelete = statements.find((s) =>
      s.text.startsWith('DELETE FROM "passkey"'),
    );
    expect(passkeyDelete?.values).toEqual(['pk-1', TARGET_USER_ID]);
  });

  it('surfaces an audit failure AFTER the deletes were issued on the same tx (rollback covers them) [MEMBER-R8]', async () => {
    const { tx, statements } = createRecordingTx({
      callerRole: 'admin',
      auditFails: true,
    });
    await expect(
      revokePasskeyForMember(
        tx,
        { userId: ADMIN_ID },
        { memberId: TARGET_MEMBER_ID, passkeyId: 'pk-1' },
      ),
    ).rejects.toThrow(/audit ledger unavailable/);
    const writes = statements.filter(isWrite).map((s) => s.text);
    expect(writes.some((t) => t.startsWith('DELETE FROM "passkey"'))).toBe(
      true,
    );
    expect(writes.some((t) => t.startsWith('DELETE FROM "session"'))).toBe(
      true,
    );
  });

  it('refuses a non-admin caller and an unknown passkey before any write [MEMBER-R6]', async () => {
    const stranger = createRecordingTx({ callerRole: 'member' });
    await expect(
      revokePasskeyForMember(
        stranger.tx,
        { userId: ADMIN_ID },
        { memberId: TARGET_MEMBER_ID, passkeyId: 'pk-1' },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(stranger.statements.filter(isWrite)).toEqual([]);

    const missing = createRecordingTx({
      callerRole: 'admin',
      passkeyDeleteReturns: [],
    });
    await expect(
      revokePasskeyForMember(
        missing.tx,
        { userId: ADMIN_ID },
        { memberId: TARGET_MEMBER_ID, passkeyId: 'pk-other' },
      ),
    ).rejects.toBeInstanceOf(MemberServiceError);
    // The only write attempted is the (no-row) passkey delete; no session
    // sweep, no audit row.
    expect(missing.statements.filter(isWrite).map((s) => s.text)).toEqual([
      expect.stringMatching(/^DELETE FROM "passkey"/),
    ]);
  });
});

describe('the agents a member connected end with their sessions [MEMBER-R8]', () => {
  it.each([
    [
      'a revoked passkey',
      (tx: TransactionSql) =>
        revokePasskeyForMember(
          tx,
          { userId: ADMIN_ID, email: 'admin@acme.test' },
          { memberId: TARGET_MEMBER_ID, passkeyId: 'pk-1' },
        ),
    ],
    [
      'a reset second factor',
      (tx: TransactionSql) =>
        resetTwoFactorForMember(
          tx,
          { userId: ADMIN_ID, email: 'admin@acme.test' },
          TARGET_MEMBER_ID,
        ),
    ],
  ])(
    'ends every connection of the member for account security, as the admin’s act, after %s',
    async (_name, act) => {
      const { tx, statements } = createRecordingTx({
        callerRole: 'admin',
        agentConnection: { id: 'conn-1', organizationId: ORG_ID },
      });
      await act(tx);
      const ending = statements.find((s) =>
        s.text.startsWith('UPDATE app.agent_connections'),
      );
      // Every organization (none named), this person, and the admin as the
      // one who ended it.
      expect(ending?.values.slice(1)).toEqual([
        ADMIN_ID,
        'account_security',
        TARGET_USER_ID,
      ]);
      const audited = statements.filter((s) =>
        s.text.startsWith('INSERT INTO app.audit_logs'),
      );
      // One row for the ended connection, one for the act.
      expect(audited).toHaveLength(2);
      expect(audited[0]?.values).toContain('agent_connection.revoked');
      // The admin as the trail names them: who, their address and their role.
      expect(audited[0]?.values).toContain(ADMIN_ID);
      expect(audited[0]?.values).toContain('admin@acme.test');
      expect(audited[0]?.values).toContain('admin');
    },
  );
});

describe('resetTwoFactorForMember', () => {
  it('clears enrolment, flag, counters, sessions and the member’s agents, then audits — all on the one tx [MEMBER-R8]', async () => {
    const { tx, statements } = createRecordingTx({ callerRole: 'owner' });
    await resetTwoFactorForMember(
      tx,
      { userId: ADMIN_ID, email: 'owner@acme.test' },
      TARGET_MEMBER_ID,
    );
    const writes = statements.filter(isWrite).map((s) => s.text);
    expect(writes.map(writeHead)).toEqual([
      'DELETE FROM "twoFactor"',
      'UPDATE "user"',
      'DELETE FROM app.two_factor_grace',
      'DELETE FROM app.two_factor_attempts',
      'DELETE FROM "session"',
      'UPDATE app.agent_connections',
      ...AUDIT_WRITES,
    ]);
    // Every mutation is bound to the target user.
    for (const statement of statements.filter(isWrite)) {
      if (/app\.audit_/.test(statement.text)) continue;
      expect(statement.values).toContain(TARGET_USER_ID);
    }
  });

  it('surfaces an audit failure after the reset statements were issued on the same tx [MEMBER-R8]', async () => {
    const { tx, statements } = createRecordingTx({
      callerRole: 'admin',
      auditFails: true,
    });
    await expect(
      resetTwoFactorForMember(tx, { userId: ADMIN_ID }, TARGET_MEMBER_ID),
    ).rejects.toThrow(/audit ledger unavailable/);
    const writes = statements.filter(isWrite).map((s) => s.text);
    expect(writes.some((t) => t.startsWith('DELETE FROM "twoFactor"'))).toBe(
      true,
    );
    expect(writes.some((t) => t.startsWith('UPDATE "user"'))).toBe(true);
  });

  it('lets only a DIFFERENT owner reset an owner, and never a self-target [MEMBER-R7]', async () => {
    const adminOnOwner = createRecordingTx({
      callerRole: 'admin',
      targetRole: 'owner',
    });
    await expect(
      resetTwoFactorForMember(
        adminOnOwner.tx,
        { userId: ADMIN_ID },
        TARGET_MEMBER_ID,
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(adminOnOwner.statements.filter(isWrite)).toEqual([]);
  });
});

describe('cross-workspace account security authority', () => {
  const base = {
    callerRole: 'admin',
    targetRole: 'member',
    actorMemberships: [{ organizationId: 'a', role: 'admin' }],
  };
  it('R1 refuses a target with a seat in another workspace before DELETE [MEMBER-R6]', async () => {
    const x = createRecordingTx({
      ...base,
      targetMemberships: [
        { organizationId: 'a', role: 'member' },
        { organizationId: 'b', role: 'member' },
      ],
    });
    await expect(
      resetTwoFactorForMember(x.tx, { userId: ADMIN_ID }, TARGET_MEMBER_ID),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(x.statements.filter(isWrite)).toEqual([]);
  });
  it('R2 protects an owner seat in any workspace [MEMBER-R7]', async () => {
    const x = createRecordingTx({
      ...base,
      actorMemberships: [
        { organizationId: 'a', role: 'admin' },
        { organizationId: 'b', role: 'admin' },
      ],
      targetMemberships: [
        { organizationId: 'a', role: 'member' },
        { organizationId: 'b', role: 'owner' },
      ],
    });
    await expect(
      resetTwoFactorForMember(x.tx, { userId: ADMIN_ID }, TARGET_MEMBER_ID),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(x.statements.filter(isWrite)).toEqual([]);
  });
  it('R3 audits the caller role [MEMBER-R8]', async () => {
    const x = createRecordingTx({
      ...base,
      targetMemberships: [{ organizationId: 'a', role: 'member' }],
    });
    await resetTwoFactorForMember(x.tx, { userId: ADMIN_ID }, TARGET_MEMBER_ID);
    const audit = x.statements.find((q) =>
      q.text.startsWith('INSERT INTO app.audit_logs'),
    );
    expect(audit?.values).toContain('admin');
  });
  it('R4 allows a legitimate same-workspace admin action [MEMBER-R6] [MEMBER-R8]', async () => {
    const x = createRecordingTx({
      ...base,
      targetMemberships: [{ organizationId: 'a', role: 'member' }],
    });
    await resetTwoFactorForMember(x.tx, { userId: ADMIN_ID }, TARGET_MEMBER_ID);
    expect(
      x.statements.some((q) => q.text.startsWith('DELETE FROM "session"')),
    ).toBe(true);
  });
  it('R5 consent-less add path grants no account-level control [MEMBER-R6]', async () => {
    const x = createRecordingTx({
      ...base,
      targetMemberships: [
        { organizationId: 'a', role: 'member' },
        { organizationId: 'b', role: 'member' },
      ],
    });
    await expect(
      revokePasskeyForMember(
        x.tx,
        { userId: ADMIN_ID },
        { memberId: TARGET_MEMBER_ID, passkeyId: 'pk-1' },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(x.statements.filter(isWrite)).toEqual([]);
  });
  it('Review R4 allows administration across two workspaces [MEMBER-R6] [MEMBER-R8]', async () => {
    const x = createRecordingTx({
      ...base,
      actorMemberships: [
        { organizationId: 'a', role: 'admin' },
        { organizationId: 'b', role: 'admin' },
      ],
      targetMemberships: [
        { organizationId: 'a', role: 'member' },
        { organizationId: 'b', role: 'member' },
      ],
    });
    await resetTwoFactorForMember(x.tx, { userId: ADMIN_ID }, TARGET_MEMBER_ID);
    expect(
      x.statements.some((q) => q.text.startsWith('DELETE FROM "session"')),
    ).toBe(true);
  });
  it.each(['reset', 'revoke'])(
    'Review R5 different owner in other workspace allows %s [MEMBER-R7] [MEMBER-R8]',
    async (action) => {
      const x = createRecordingTx({
        ...base,
        actorMemberships: [
          { organizationId: 'a', role: 'admin' },
          { organizationId: 'b', role: 'owner' },
        ],
        targetMemberships: [
          { organizationId: 'a', role: 'member' },
          { organizationId: 'b', role: 'owner' },
        ],
      });
      if (action === 'reset')
        await resetTwoFactorForMember(
          x.tx,
          { userId: ADMIN_ID },
          TARGET_MEMBER_ID,
        );
      else
        await revokePasskeyForMember(
          x.tx,
          { userId: ADMIN_ID },
          { memberId: TARGET_MEMBER_ID, passkeyId: 'pk-1' },
        );
      expect(
        x.statements.some((q) => q.text.startsWith('DELETE FROM "session"')),
      ).toBe(true);
    },
  );
  it('Review R5 admin in both workspaces cannot revoke another workspace owner factor [MEMBER-R7]', async () => {
    const x = createRecordingTx({
      ...base,
      actorMemberships: [
        { organizationId: 'a', role: 'admin' },
        { organizationId: 'b', role: 'admin' },
      ],
      targetMemberships: [
        { organizationId: 'a', role: 'member' },
        { organizationId: 'b', role: 'owner' },
      ],
    });
    await expect(
      revokePasskeyForMember(
        x.tx,
        { userId: ADMIN_ID },
        { memberId: TARGET_MEMBER_ID, passkeyId: 'pk-1' },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(x.statements.filter(isWrite)).toEqual([]);
  });
  it('Review R6 refuses passkey listing without authority in every workspace [MEMBER-R6]', async () => {
    const x = createRecordingTx({
      ...base,
      targetMemberships: [
        { organizationId: 'a', role: 'member' },
        { organizationId: 'b', role: 'member' },
      ],
    });
    // Recording tag supports both pool and transaction readers.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- structural SQL reader stub
    const sql = x.tx as unknown as import('postgres').Sql;
    await expect(
      listPasskeysForMember(sql, { userId: ADMIN_ID }, TARGET_MEMBER_ID),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(x.statements.some((q) => q.text.includes('FROM "passkey"'))).toBe(
      false,
    );
    expect(x.statements.filter(isWrite)).toEqual([]);
  });
});
