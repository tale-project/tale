// @vitest-environment node

/**
 * The trigger's save and whose connection a member's name lends [AUTO-R81].
 * Editing a trigger's fixed input makes no new version, so the version's
 * author never answers for the member it names: the save does, once, inside
 * the bind's own transaction and before anything is written. The rule itself
 * (who may name whom) is `member-connection.ts`'s and tested there; this holds
 * that the save asks it with the right things, writes nothing when refused and
 * keeps who named the member on the row the run will ask.
 */

import type { Sql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./audit.ts', () => ({
  auditDefinitionWrite: vi.fn(async () => undefined),
}));
vi.mock('./member-connection.ts', () => ({
  triggerMemberRefusal: vi.fn(),
  triggerMemberNamer: vi.fn(),
}));

import { appOrigin } from '../../lib/write-origin.ts';
import {
  triggerMemberNamer,
  triggerMemberRefusal,
} from './member-connection.ts';
import { AutomationError, setTrigger } from './store.ts';

/** `sql` that stores nothing: the trigger being replaced is `existing`, and
 * every statement is kept to see whether the upsert was ever reached. */
function fakeBind(
  existing: {
    input: Record<string, unknown> | null;
    memberNamedBy?: string | null;
    memberNamedInput?: string | null;
  } | null,
) {
  const statements: string[] = [];
  const inserted: unknown[][] = [];
  const fn = (strings: TemplateStringsArray, ...values: unknown[]) => {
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
      inserted.push(values);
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
    /** The statements that read the row being replaced, as text. */
    reads: () => statements.filter((text) => text.includes('FOR UPDATE')),
    /** The statements that wrote the trigger, as text. */
    writes: () =>
      statements.filter((text) =>
        text.includes('INSERT INTO app.automation_triggers'),
      ),
    /** The values the upsert was given. */
    values: () => inserted.flat(),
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
  vi.mocked(triggerMemberNamer).mockReset();
  vi.mocked(triggerMemberNamer).mockResolvedValue({ by: null, input: null });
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

  it('codes the refusal under data.issues like every other rule of the trigger, so the app words it in the reader’s language [AUTO-R10] [AUTO-R81]', async () => {
    const sentence =
      "A person's own NAS connection is used only by automations that person, or an admin, has set up. Only that member, or an owner or admin, can change the fixed input of this trigger.";
    vi.mocked(triggerMemberRefusal).mockResolvedValue(sentence);
    await expect(
      bind(fakeBind(null).sql, { member: 'user_mia' }),
    ).rejects.toMatchObject({
      code: 'AUTOMATION_TRIGGER_INVALID',
      data: {
        issues: [
          {
            path: 'input.member',
            code: 'input.member_not_allowed',
            message: sentence,
          },
        ],
      },
    });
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

describe('the one who named the member stays on the trigger [AUTO-R81]', () => {
  it('asks who answers for the member with the writer, the row as it is, the input it vouched for and the new input [AUTO-R81]', async () => {
    const fake = fakeBind({
      input: { member: 'user_lena' },
      memberNamedBy: 'user_lena',
      memberNamedInput: 'digest-of-lenas-input',
    });
    await bind(fake.sql, { member: 'user_mia', baseFolder: '/Clients' });
    expect(triggerMemberNamer).toHaveBeenCalledTimes(1);
    expect(triggerMemberNamer).toHaveBeenCalledWith(expect.anything(), {
      organizationId: 'org_1',
      actor: 'user_noah',
      next: { member: 'user_mia', baseFolder: '/Clients' },
      previous: { member: 'user_lena' },
      recorded: { by: 'user_lena', input: 'digest-of-lenas-input' },
    });
  });

  it('reads the namer the row has, and what they vouched for, with the row it replaces [AUTO-R81]', async () => {
    const fake = fakeBind({ input: null });
    await bind(fake.sql, { member: 'user_mia' });
    expect(fake.reads().join(' ')).toContain('member_named_by');
    expect(fake.reads().join(' ')).toContain('member_named_input');
    // A row that has neither is read as nobody having vouched for anything.
    expect(triggerMemberNamer).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ recorded: { by: null, input: null } }),
    );
  });

  it('writes the naming it was told, namer and input together, on a first save and on a replace alike [AUTO-R81]', async () => {
    vi.mocked(triggerMemberNamer).mockResolvedValue({
      by: 'user_noah',
      input: 'digest-of-noahs-input',
    });
    const first = fakeBind(null);
    await bind(first.sql, { member: 'user_noah' });
    expect(first.writes().join(' ')).toContain('member_named_by');
    expect(first.writes().join(' ')).toContain(
      'member_named_by = EXCLUDED.member_named_by',
    );
    expect(first.writes().join(' ')).toContain(
      'member_named_input = EXCLUDED.member_named_input',
    );
    expect(first.values()).toContain('user_noah');
    expect(first.values()).toContain('digest-of-noahs-input');

    vi.mocked(triggerMemberNamer).mockResolvedValue({ by: null, input: null });
    const none = fakeBind({
      input: { member: 'user_mia' },
      memberNamedBy: 'user_lena',
      memberNamedInput: 'digest-of-lenas-input',
    });
    await bind(none.sql, undefined);
    expect(none.values()).toContain(null);
    expect(none.values()).not.toContain('digest-of-lenas-input');
  });

  it('asks nothing of the namer when the save is refused [AUTO-R81]', async () => {
    vi.mocked(triggerMemberRefusal).mockResolvedValue('Refused.');
    await expect(
      bind(fakeBind(null).sql, { member: 'user_mia' }),
    ).rejects.toBeInstanceOf(AutomationError);
    expect(triggerMemberNamer).not.toHaveBeenCalled();
  });
});
