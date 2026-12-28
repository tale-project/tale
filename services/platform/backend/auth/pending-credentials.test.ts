// @vitest-environment node

import type { Sql, TransactionSql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { revokeBoundKeysInTx } from '../domains/api_keys/retire.ts';
import { createAuditLog } from '../domains/audit_logs/service.ts';
import {
  madeWithPendingPassword,
  revokePendingCredentialsInTx,
} from './pending-credentials.ts';

/**
 * What was made with a password an admin set: refused while that password is
 * pending, revoked with an audit row when it is replaced. A rotation deadline
 * touches nothing.
 */

vi.mock('../domains/api_keys/retire.ts', () => ({
  revokeBoundKeysInTx: vi.fn(),
}));
vi.mock('../domains/audit_logs/service.ts', () => ({
  createAuditLog: vi.fn(() => Promise.resolve()),
}));
vi.mock('../realtime/outbox.ts', () => ({
  emitHintInTx: vi.fn(() => Promise.resolve()),
}));

const SET_AT = 1_000_000;

function database(answers: [RegExp, unknown[]][]) {
  const statements: { text: string; values: unknown[] }[] = [];
  const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?').replaceAll(/\s+/g, ' ').trim();
    statements.push({ text, values });
    return Promise.resolve(answers.find(([of]) => of.test(text))?.[1] ?? []);
  };
  return { tag, statements };
}

function facts(forced: boolean, hasCredential = true): Sql {
  const { tag } = database([
    [
      /user_password_metadata/,
      [
        {
          hasCredential,
          passwordChangedAt: SET_AT,
          forceChangeOnNextLogin: forced,
        },
      ],
    ],
  ]);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SQL tag test double
  return tag as unknown as Sql;
}

beforeEach(() => {
  vi.mocked(createAuditLog).mockClear();
  vi.mocked(revokeBoundKeysInTx).mockReset().mockResolvedValue([]);
});

describe('whether a key was made with a pending admin-set password', () => {
  it.each([
    ['since the admin set it', SET_AT, true],
    ['before', SET_AT - 1, false],
    ['at a time nobody knows', null, true],
  ])('made %s [USER-R11]', async (_when, createdAt, refused) => {
    expect(
      await madeWithPendingPassword(facts(true), 'u-1', () =>
        Promise.resolve(createdAt),
      ),
    ).toBe(refused);
  });

  it('is no question when the person chose their password or has none', async () => {
    const createdAt = vi.fn(() => Promise.resolve(SET_AT + 1));
    expect(await madeWithPendingPassword(facts(false), 'u-1', createdAt)).toBe(
      false,
    );
    expect(
      await madeWithPendingPassword(facts(true, false), 'u-1', createdAt),
    ).toBe(false);
    expect(createdAt).not.toHaveBeenCalled();
  });
});

describe('revoking them when the password is replaced', () => {
  it('does nothing when no admin-set password is pending, a rotation included [USER-R12]', async () => {
    const { tag, statements } = database([]);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SQL tag test double
    await revokePendingCredentialsInTx(tag as unknown as TransactionSql, 'u-1');
    expect(statements).toHaveLength(1);
    expect(statements[0]?.text).toContain('force_change_on_next_login');
    expect(createAuditLog).not.toHaveBeenCalled();
  });

  it('revokes bound keys, own keys and app passwords made since, each audited [USER-R11]', async () => {
    const { tag, statements } = database([
      [/^SELECT password_changed_at/, [{ since: SET_AT }]],
      [
        /FROM app\.api_key_owners WHERE created_by/,
        [{ apiKeyId: 'bound-1', organizationId: 'org-1' }],
      ],
      [/^DELETE FROM "apikey"/, [{ id: 'own-1', name: 'laptop' }]],
      [
        /FROM "member"/,
        [{ organizationId: 'org-1' }, { organizationId: 'org-2' }],
      ],
      [
        /^UPDATE app\.webdav_app_passwords/,
        [
          {
            id: 'dav-1',
            organizationId: 'org-1',
            label: 'Mac',
            prefix: 'abcd',
          },
        ],
      ],
    ]);
    vi.mocked(revokeBoundKeysInTx).mockResolvedValue([
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the fields the audit row reads
      { apiKeyId: 'bound-1', name: 'team key', kind: 'team' } as never,
    ]);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SQL tag test double
    await revokePendingCredentialsInTx(tag as unknown as TransactionSql, 'u-1');

    const own = statements.find((s) =>
      s.text.startsWith('DELETE FROM "apikey"'),
    );
    expect(own?.values).toEqual(['u-1', new Date(SET_AT)]);
    expect(own?.text).toContain('k."createdAt" >= ?');
    const dav = statements.find((s) => s.text.startsWith('UPDATE app.webdav'));
    expect(dav?.values.slice(1)).toEqual(['u-1', SET_AT]);
    expect(
      vi
        .mocked(createAuditLog)
        .mock.calls.map(([, row]) => [
          row.action,
          row.organizationId,
          row.resourceId,
        ]),
    ).toEqual([
      ['api_key.revoked', 'org-1', 'bound-1'],
      ['api_key.revoked', 'org-1', 'own-1'],
      ['api_key.revoked', 'org-2', 'own-1'],
      ['webdav_app_password.revoked', 'org-1', 'dav-1'],
    ]);
  });
});
