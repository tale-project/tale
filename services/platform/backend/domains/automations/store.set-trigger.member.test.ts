// @vitest-environment node

/**
 * The trigger's save and whose connection a member's name lends [AUTO-R81].
 * Editing a trigger's fixed input makes no new version, so the version's
 * author never answers for the member it names: the save does, once, inside
 * the bind's own transaction and before anything is written. The rule itself
 * (who may name whom) is `member-connection.ts`'s and tested there; this holds
 * that the save asks it with the right things and writes nothing when refused.
 */

import type { Sql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./audit.ts', () => ({
  auditDefinitionWrite: vi.fn(async () => undefined),
}));
vi.mock('./member-connection.ts', () => ({
  triggerMemberRefusal: vi.fn(),
}));

import { appOrigin } from '../../lib/write-origin.ts';
import { triggerMemberRefusal } from './member-connection.ts';
import { AutomationError, setTrigger } from './store.ts';

/** `sql` that stores nothing: the trigger being replaced is `existing`, and
 * every statement is kept to see whether the upsert was ever reached. */
function fakeBind(existing: { input: Record<string, unknown> | null } | null) {
  const statements: string[] = [];
  const fn = (strings: TemplateStringsArray) => {
    const text = strings.join('?');
    if (text.trim() === '' || text.trim() === 'FOR KEY SHARE') {
      return { fragment: text };
    }
    statements.push(text);
    if (text.includes('FOR UPDATE')) {
      return Promise.resolve(
        existing === null
          ? []
          : [
              {
                id: 'trg_1',
                kind: 'schedule',
                tokenHash: null,
                cron: '0 * * * *',
                timezone: 'UTC',
                scheduleRule: null,
                enabled: true,
                nextDueAt: null,
                ...existing,
              },
            ],
      );
    }
    if (text.includes('INSERT INTO app.automation_triggers')) {
      return Promise.resolve([{ tokenHash: null }]);
    }
    return Promise.resolve([]);
  };
  fn.begin = (callback: (tx: unknown) => Promise<unknown>): Promise<unknown> =>
    callback(fn);
  fn.json = (value: unknown): unknown => value;
  return {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stub of the tagged template the store calls
    sql: fn as unknown as Sql,
    wrote: () =>
      statements.some((text) =>
        text.includes('INSERT INTO app.automation_triggers'),
      ),
  };
}

const bind = (
  sql: Sql,
  input: Record<string, string> | undefined,
  actor = 'user_noah',
) =>
  setTrigger(sql, {
    organizationId: 'org_1',
    name: 'clients-from-the-nas',
    trigger: {
      kind: 'schedule',
      cron: '0 * * * *',
      timezone: 'UTC',
      ...(input === undefined ? {} : { input }),
    },
    origin: appOrigin(actor),
  });

beforeEach(() => {
  vi.mocked(triggerMemberRefusal).mockReset();
  vi.mocked(triggerMemberRefusal).mockResolvedValue(null);
});

describe('a trigger save that names a member [AUTO-R81]', () => {
  it('asks who may name them with the writer, the new input and the one it replaces [AUTO-R81]', async () => {
    const fake = fakeBind({ input: { member: 'user_lena' } });
    await bind(fake.sql, { member: 'user_mia', baseFolder: '/Clients' });
    expect(triggerMemberRefusal).toHaveBeenCalledTimes(1);
    expect(triggerMemberRefusal).toHaveBeenCalledWith(expect.anything(), {
      organizationId: 'org_1',
      name: 'clients-from-the-nas',
      actor: 'user_noah',
      next: { member: 'user_mia', baseFolder: '/Clients' },
      previous: { member: 'user_lena' },
    });
  });

  it('asks with no previous input for a trigger that was never saved [AUTO-R81]', async () => {
    await bind(fakeBind(null).sql, { member: 'user_mia' });
    expect(triggerMemberRefusal).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ previous: null }),
    );
  });

  it('refuses in the rule’s sentence as an invalid trigger, and writes nothing [AUTO-R81]', async () => {
    vi.mocked(triggerMemberRefusal).mockResolvedValue(
      "A person's own NAS connection is used only by automations that person, or an admin, has set up.",
    );
    const fake = fakeBind(null);
    const refused = bind(fake.sql, { member: 'user_mia' });
    await expect(refused).rejects.toBeInstanceOf(AutomationError);
    await expect(refused).rejects.toMatchObject({
      code: 'AUTOMATION_TRIGGER_INVALID',
      status: 400,
      message: expect.stringContaining('only by automations that person'),
    });
    expect(fake.wrote()).toBe(false);
  });

  it('saves when the rule allows it [AUTO-R81]', async () => {
    const fake = fakeBind(null);
    await bind(fake.sql, { member: 'user_noah' });
    expect(fake.wrote()).toBe(true);
  });

  it('asks the rule of a save with no fixed input too, which it lets through unasked [AUTO-R81]', async () => {
    const fake = fakeBind(null);
    await bind(fake.sql, undefined);
    expect(triggerMemberRefusal).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ next: null }),
    );
    expect(fake.wrote()).toBe(true);
  });
});
