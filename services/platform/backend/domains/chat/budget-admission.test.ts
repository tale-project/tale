/**
 * The chat lane's budget admission: the sender is measured as they are now
 * (teams, role, the authenticating key) against the booked usage plus what
 * the turns in flight hold, and a reached cap refuses with
 * `BUDGET_EXCEEDED`, naming the cap and when its period resets. The gate's
 * own evaluation is covered in `governance/budget-gate.test.ts`, the holds
 * in `governance/budget-reservations.test.ts`.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  BudgetReservations,
  BudgetViolation,
} from '../governance/budget-gate.ts';

const HOLDS: BudgetReservations = {
  org: { costCents: 300, tokens: 5_000, requests: 2 },
  user: { costCents: 100, tokens: 2_000, requests: 1 },
  teams: {},
};

const gate = vi.hoisted(() => ({
  violation: null as BudgetViolation | null,
  subjects: [] as unknown[],
  options: [] as unknown[],
  order: [] as string[],
  /** Whether the organization's budget policy is on with a rule. */
  active: true,
}));

vi.mock('../governance/budget-gate.ts', () => ({
  budgetPolicyActive: vi.fn(async () => gate.active),
  loadBudgetSubject: vi.fn(
    async (
      _sql: unknown,
      args: { organizationId: string; userId: string; apiKeyId?: string },
    ) => {
      gate.order.push('subject');
      return { ...args, userTeamIds: ['team_1'], userRole: 'member' };
    },
  ),
  findBudgetViolation: vi.fn(
    async (_sql: unknown, subject: unknown, options: unknown) => {
      gate.order.push('measure');
      gate.subjects.push(subject);
      gate.options.push(options);
      return gate.violation;
    },
  ),
}));

vi.mock('../governance/budget-reservations.ts', () => ({
  lockBudgetAdmission: vi.fn(async () => {
    gate.order.push('lock');
  }),
  readInFlightReservations: vi.fn(async () => {
    gate.order.push('holds');
    return HOLDS;
  }),
}));

const {
  admitChatTurnSpend,
  assertChatTurnBudget,
  budgetRetryAfterSeconds,
  ChatBudgetExceededError,
} = await import('./budget-admission.ts');
const { lockBudgetAdmission, readInFlightReservations } =
  await import('../governance/budget-reservations.ts');

const sql = (() => Promise.resolve([])) as never;
const RESETS_AT = Date.UTC(2026, 8, 16);

beforeEach(() => {
  gate.violation = null;
  gate.subjects = [];
  gate.options = [];
  gate.order = [];
  gate.active = true;
  vi.mocked(lockBudgetAdmission).mockClear();
  vi.mocked(readInFlightReservations).mockClear();
});

describe('assertChatTurnBudget', () => {
  it('reads nothing of the sender while no budget policy is on — no cap can bind them', async () => {
    gate.active = false;
    await expect(
      assertChatTurnBudget(sql, {
        organizationId: 'org_1',
        userId: 'user_1',
        threadId: 'thread_1',
      }),
    ).resolves.toBeUndefined();
    expect(gate.order).toEqual([]);
    expect(readInFlightReservations).not.toHaveBeenCalled();
  });

  it('admits a turn no reached cap binds, measuring the member as they are now', async () => {
    await expect(
      assertChatTurnBudget(sql, { organizationId: 'org_1', userId: 'user_1' }),
    ).resolves.toBeUndefined();
    expect(gate.subjects).toEqual([
      {
        organizationId: 'org_1',
        userId: 'user_1',
        userTeamIds: ['team_1'],
        userRole: 'member',
      },
    ]);
  });

  it('counts what the turns in flight hold on top of the booked usage', async () => {
    await assertChatTurnBudget(sql, {
      organizationId: 'org_1',
      userId: 'user_1',
    });
    expect(gate.options).toEqual([
      expect.objectContaining({ reservations: HOLDS }),
    ]);
    // The early answer takes no lock — only the open's admission does.
    expect(lockBudgetAdmission).not.toHaveBeenCalled();
  });

  it('measures a keyed turn against the key that authenticated it', async () => {
    await assertChatTurnBudget(sql, {
      organizationId: 'org_1',
      userId: 'user_1',
      apiKeyId: 'key_1',
    });
    expect(gate.subjects).toEqual([
      expect.objectContaining({ userId: 'user_1', apiKeyId: 'key_1' }),
    ]);
  });

  it('measures a turn in a project’s thread against the project’s caps too [GOV-R14]', async () => {
    const statements: { text: string; values: unknown[] }[] = [];
    const threadSql = ((
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) => {
      statements.push({ text: strings.join('?'), values });
      return Promise.resolve(
        values.includes('thread_in_project')
          ? [{ projectId: 'project_1' }]
          : [],
      );
    }) as never;
    await assertChatTurnBudget(threadSql, {
      organizationId: 'org_1',
      userId: 'user_1',
      threadId: 'thread_in_project',
    });
    await assertChatTurnBudget(threadSql, {
      organizationId: 'org_1',
      userId: 'user_1',
      threadId: 'thread_alone',
    });
    expect(gate.subjects).toEqual([
      expect.objectContaining({ userId: 'user_1', projectIds: ['project_1'] }),
      expect.not.objectContaining({ projectIds: expect.anything() }),
    ]);
    // The thread is read within the sender's organization.
    expect(statements[0]?.text).toContain('FROM app.thread_metadata');
    expect(statements[0]?.values).toEqual(['thread_in_project', 'org_1']);
  });

  it.each([{ projectIds: ['original-project'] }, { projectIds: [] }])(
    'measures the captured projects without following a moved thread: $projectIds [GOV-R14]',
    async ({ projectIds }) => {
      const threadSql = vi
        .fn()
        .mockResolvedValue([{ projectId: 'moved-project' }]);
      await assertChatTurnBudget(threadSql as never, {
        organizationId: 'org_1',
        userId: 'user_1',
        threadId: 'moved-thread',
        projectIds,
      });
      expect(gate.subjects).toEqual([expect.objectContaining({ projectIds })]);
      expect(threadSql).not.toHaveBeenCalled();
    },
  );

  it('refuses a reached cap with BUDGET_EXCEEDED, naming the cap and its reset [CHAT-R6]', async () => {
    gate.violation = {
      scope: 'team',
      teamId: 'team_1',
      code: 'COST_LIMIT',
      period: 'daily',
      used: 500,
      limit: 500,
      reason: 'Cost limit reached for this daily period ($5.00 / $5.00)',
      resetsAt: RESETS_AT,
    };
    const refusal = await assertChatTurnBudget(sql, {
      organizationId: 'org_1',
      userId: 'user_1',
    }).catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(ChatBudgetExceededError);
    expect(
      (refusal as InstanceType<typeof ChatBudgetExceededError>).data,
    ).toEqual({
      code: 'BUDGET_EXCEEDED',
      message:
        "Usage limit reached. Your team's daily cost limit is used up until 2026-09-16T00:00:00.000Z.",
      scope: 'team',
      teamId: 'team_1',
      limitCode: 'COST_LIMIT',
      period: 'daily',
      used: 500,
      limit: 500,
      resetsAt: RESETS_AT,
    });
  });

  it('names the bucket that is spent in the sentence', async () => {
    const sentences: string[] = [];
    for (const scope of ['user', 'org', 'apiKey', 'project'] as const) {
      gate.violation = {
        scope,
        code: 'REQUEST_LIMIT',
        period: 'monthly',
        used: 10,
        limit: 10,
        reason: 'Request limit reached',
        resetsAt: RESETS_AT,
      };
      const refusal = await assertChatTurnBudget(sql, {
        organizationId: 'org_1',
        userId: 'user_1',
      }).catch((error: unknown) => error);
      sentences.push(
        (refusal as InstanceType<typeof ChatBudgetExceededError>).data.message,
      );
    }
    expect(sentences).toEqual([
      'Usage limit reached. Your monthly request limit is used up until 2026-09-16T00:00:00.000Z.',
      "Usage limit reached. The organization's monthly request limit is used up until 2026-09-16T00:00:00.000Z.",
      "Usage limit reached. This API key's monthly request limit is used up until 2026-09-16T00:00:00.000Z.",
      "Usage limit reached. This project's monthly request limit is used up until 2026-09-16T00:00:00.000Z.",
    ]);
  });
});

/**
 * An arena fan-out is admitted as ONE unit: the door measures room for
 * both requests up front, and each column's open leaves its partner's hold
 * out of its own measure — otherwise the second open would lose to the
 * first over headroom the pair was already granted.
 */
describe('assertChatTurnBudget for a fan-out', () => {
  it('measures room for every request of the fan-out', async () => {
    await assertChatTurnBudget(sql, {
      organizationId: 'org_1',
      userId: 'user_1',
      prospectiveRequests: 2,
    });
    expect(gate.options).toEqual([
      expect.objectContaining({ prospectiveRequests: 2, reservations: HOLDS }),
    ]);
  });

  it('leaves the partner column’s hold out of the measure', async () => {
    await assertChatTurnBudget(sql, {
      organizationId: 'org_1',
      userId: 'user_1',
      exclude: { threadId: 'thread_b' },
    });
    expect(readInFlightReservations).toHaveBeenCalledWith(
      sql,
      expect.objectContaining({ userId: 'user_1' }),
      { threadId: 'thread_b' },
    );
  });

  it('excludes nothing by default', async () => {
    await assertChatTurnBudget(sql, {
      organizationId: 'org_1',
      userId: 'user_1',
    });
    expect(readInFlightReservations).toHaveBeenCalledWith(
      sql,
      expect.anything(),
      {},
    );
  });
});

describe('admitChatTurnSpend', () => {
  it('hands the partner exclusion through to the measure', async () => {
    await admitChatTurnSpend(
      sql,
      { organizationId: 'org_1', userId: 'user_1' },
      { threadId: 'thread_b' },
    );
    expect(gate.order).toEqual(['lock', 'subject', 'holds', 'measure']);
    expect(readInFlightReservations).toHaveBeenCalledWith(
      sql,
      expect.anything(),
      { threadId: 'thread_b' },
    );
  });

  it('takes the organization’s admission lock before it reads the holds', async () => {
    await admitChatTurnSpend(sql, {
      organizationId: 'org_1',
      userId: 'user_1',
      apiKeyId: 'key_1',
    });
    expect(lockBudgetAdmission).toHaveBeenCalledWith(sql, 'org_1');
    expect(gate.order).toEqual(['lock', 'subject', 'holds', 'measure']);
  });

  it('refuses with the cap, so the open rolls back', async () => {
    gate.violation = {
      scope: 'user',
      code: 'REQUEST_LIMIT',
      period: 'daily',
      used: 10,
      limit: 10,
      reason: 'Request limit reached',
      resetsAt: RESETS_AT,
    };
    await expect(
      admitChatTurnSpend(sql, { organizationId: 'org_1', userId: 'user_1' }),
    ).rejects.toBeInstanceOf(ChatBudgetExceededError);
  });
});

describe('budgetRetryAfterSeconds', () => {
  it('rounds the wait up to whole seconds, and never answers less than one', () => {
    expect(budgetRetryAfterSeconds(RESETS_AT, RESETS_AT - 90_500)).toBe(91);
    expect(budgetRetryAfterSeconds(RESETS_AT, RESETS_AT - 1)).toBe(1);
    expect(budgetRetryAfterSeconds(RESETS_AT, RESETS_AT + 5_000)).toBe(1);
  });
});
