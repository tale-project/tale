/**
 * The PG side of the settlement: booking a spend stamps the op row and
 * increments the org usage ledger ONCE, one row per model the turn used,
 * under the run's billing subject — the person the starter names by bare id
 * and the agent's id (task runs), the person or the automation sentinel plus
 * the key (workflow ops); a replay finds the fact closed and books nothing;
 * a gateway turn is booked from the gateway's call log, once that names every
 * call; the reconcile sweep selects only ops whose settlement is still open
 * past the grace. The gateway client and the harness's records are replaced;
 * the SQL shapes are asserted on a scripted `sql`.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const gateway = vi.hoisted(() => ({
  gatewayRecordProvider: (_organizationId: string, record: string) => record,
  readGatewayCalls: vi.fn(),
  readVirtualKeySpend: vi.fn(),
  revokeVirtualKey: vi.fn(),
}));
const ledger = vi.hoisted(() => ({ incrementUsageLedger: vi.fn() }));
const records = vi.hoisted(() => ({ readHarnessRecords: vi.fn() }));
const store = vi.hoisted(() => ({ catalogPricingOf: vi.fn() }));

vi.mock('../../core/node_only/sandbox/llm_gateway_admin.ts', () => gateway);
vi.mock('../../core/node_only/sandbox/harness_records.ts', () => records);
vi.mock('../chat/store.ts', () => store);
vi.mock('../governance/service.ts', () => ledger);
vi.mock('../../jobs/enqueue.ts', () => ({ addJobInTx: vi.fn() }));

const {
  adjustSpendReading,
  reconcilePendingSessionOpKeys,
  reconcileSessionOpKey,
  recordTurnSpend,
  settleCostFreeTurn,
  settleSessionOpSpend,
  ZERO_READING_GRACE_MS,
} = await import('./spend-settlement.ts');

interface Statement {
  text: string;
  values: unknown[];
}

/** A scripted `postgres` stand-in with `begin` running the callback on the
 * same fake; answers are keyed by a substring of the statement. */
function fakeSql(answers: Array<{ match: string; rows: unknown[] }>) {
  const statements: Statement[] = [];
  const run = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    statements.push({ text, values });
    const hit = answers.find((answer) => text.includes(answer.match));
    return Promise.resolve(hit?.rows ?? []);
  };
  const sql = Object.assign(run, {
    begin: async (fn: (tx: unknown) => Promise<unknown>) => fn(sql),
    json: (value: unknown) => value,
  });
  return { sql: sql as never, statements };
}

/** A workflow session's owner: the automation run it executes. */
const WORKFLOW_SESSION = {
  match: 'FROM app.sandbox_sessions s',
  rows: [{ runId: 'run-1' }],
};

beforeEach(() => {
  vi.clearAllMocks();
  gateway.readGatewayCalls.mockResolvedValue({ status: 'unsupported' });
  records.readHarnessRecords.mockResolvedValue(null);
  store.catalogPricingOf.mockResolvedValue(undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('settleSessionOpSpend', () => {
  it('stamps the op and books the ledger under the task run’s starter and agent [SBX-R14]', async () => {
    const { sql, statements } = fakeSql([
      {
        match: 'UPDATE app.sandbox_session_ops SET spent_cents',
        rows: [
          {
            organizationId: 'org-1',
            kind: 'task-agent',
            modelRef: 'openai/openai/gpt-5',
          },
        ],
      },
      {
        match: 'FROM app.project_agent_runs r',
        rows: [{ startedBy: 'user-1', agentId: 'agent-alice' }],
      },
    ]);

    const outcome = await settleSessionOpSpend(sql, {
      sessionId: 'pa-alice',
      execId: 'exec-1',
      spentCents: 25,
      usage: { models: [{ inputTokens: 1_200, outputTokens: 300 }] },
    });

    expect(outcome).toBe('settled');
    const stamp = statements.find((s) =>
      s.text.includes('UPDATE app.sandbox_session_ops SET spent_cents'),
    );
    // The stamp is the idempotency gate.
    expect(stamp?.text).toContain('AND spend_settled_at_ms IS NULL');
    expect(ledger.incrementUsageLedger).toHaveBeenCalledTimes(1);
    expect(ledger.incrementUsageLedger.mock.calls[0]?.[1]).toMatchObject({
      organizationId: 'org-1',
      userId: 'user-1',
      agentSlug: 'agent-alice',
      costEstimateCents: 25,
      inputTokens: 1_200,
      outputTokens: 300,
      requestCount: 1,
      billing: 'metered',
      provider: 'openai',
      model: 'gpt-5',
    });
  });

  it('books one row per model, the request and the unnamed rest of the spend on the turn’s own', async () => {
    const endedAtMs = 1_700_000_000_000;
    const { sql } = fakeSql([
      {
        match: 'UPDATE app.sandbox_session_ops SET spent_cents',
        rows: [
          {
            organizationId: 'org-1',
            kind: 'task-agent',
            modelRef: 'openai/openai/gpt-5',
            endedAtMs,
          },
        ],
      },
      {
        match: 'FROM app.project_agent_runs r',
        rows: [{ startedBy: 'user-1', agentId: 'agent-alice' }],
      },
    ]);
    const calls = [{ inputTokens: 900, outputTokens: 90 }];

    await settleSessionOpSpend(sql, {
      sessionId: 'pa-alice',
      execId: 'exec-1',
      spentCents: 25,
      usage: {
        models: [
          {
            provider: 'openai',
            model: 'gpt-5-nano',
            inputTokens: 100,
            outputTokens: 10,
            costCents: 1,
          },
          {
            provider: 'zai',
            model: 'glm-5.3',
            inputTokens: 200,
            outputTokens: 20,
            costCents: 4,
          },
          {
            provider: 'openai',
            model: 'gpt-5',
            inputTokens: 900,
            outputTokens: 90,
            cachedInputTokens: 600,
            costCents: 19,
            calls,
          },
        ],
      },
    });

    const rows = ledger.incrementUsageLedger.mock.calls.map((call) => call[1]);
    expect(rows).toMatchObject([
      {
        provider: 'openai',
        model: 'gpt-5',
        inputTokens: 900,
        cachedInputTokens: 600,
        calls,
        // 25 less the 5 the other two cost: a cent no call accounts for
        // stays with the model the turn was started on.
        costEstimateCents: 20,
        requestCount: 1,
        // The day the turn ended, whenever it settles.
        timestamp: endedAtMs,
      },
      { model: 'glm-5.3', costEstimateCents: 4, requestCount: 0 },
      { model: 'gpt-5-nano', costEstimateCents: 1, requestCount: 0 },
    ]);
  });

  it('books an agent’s turn to the project its run is in [GOV-R14]', async () => {
    const { sql } = fakeSql([
      {
        match: 'UPDATE app.sandbox_session_ops SET spent_cents',
        rows: [
          {
            organizationId: 'org-1',
            kind: 'task-agent',
            modelRef: 'openai/openai/gpt-5',
          },
        ],
      },
      {
        match: 'FROM app.project_agent_runs r',
        rows: [
          {
            startedBy: 'trigger:schedule-1',
            agentId: 'agent-alice',
            projectId: 'project-1',
          },
        ],
      },
    ]);
    await settleSessionOpSpend(sql, {
      sessionId: 'pa-alice',
      execId: 'exec-2',
      spentCents: 25,
      usage: { models: [{ inputTokens: 1_200, outputTokens: 300 }] },
    });
    expect(ledger.incrementUsageLedger.mock.calls[0]?.[1]).toMatchObject({
      userId: '__automation__',
      projectIds: ['project-1'],
      costEstimateCents: 25,
    });
  });

  it('attributes a workflow op to the automation run that owns its session [SBX-R14]', async () => {
    const { sql } = fakeSql([
      WORKFLOW_SESSION,
      {
        match: 'UPDATE app.sandbox_session_ops SET spent_cents',
        rows: [
          {
            organizationId: 'org-1',
            kind: 'workflow-agent',
            modelRef: 'deepseek/org-1__deepseek__deepseek-v4/deepseek-v4',
          },
        ],
      },
      {
        match: 'FROM app.automation_runs ar WHERE',
        rows: [
          {
            startedBy: 'user:user-2',
            name: 'invoices/monthly',
            apiKeyId: null,
          },
        ],
      },
    ]);

    await settleSessionOpSpend(sql, {
      sessionId: 'wf-run-1',
      execId: 'exec-2',
      spentCents: 4.5,
    });

    // The door prefix never reaches the ledger — the person does.
    expect(ledger.incrementUsageLedger.mock.calls[0]?.[1]).toMatchObject({
      userId: 'user-2',
      agentSlug: 'invoices/monthly',
      costEstimateCents: 4.5,
      provider: 'deepseek',
      model: 'deepseek-v4',
    });
    expect(ledger.incrementUsageLedger.mock.calls[0]?.[1]).not.toHaveProperty(
      'apiKeyId',
    );
  });

  it('books a keyed start to the person and the key [SBX-R14]', async () => {
    const { sql } = fakeSql([
      WORKFLOW_SESSION,
      {
        match: 'UPDATE app.sandbox_session_ops SET spent_cents',
        rows: [
          { organizationId: 'org-1', kind: 'workflow-agent', modelRef: null },
        ],
      },
      {
        match: 'FROM app.automation_runs ar WHERE',
        rows: [
          {
            startedBy: 'api-key:user-3',
            name: 'invoices/monthly',
            apiKeyId: 'key-1',
          },
        ],
      },
    ]);

    await settleSessionOpSpend(sql, {
      sessionId: 'wf-run-2',
      execId: 'exec-3',
      spentCents: 2,
    });

    expect(ledger.incrementUsageLedger.mock.calls[0]?.[1]).toMatchObject({
      userId: 'user-3',
      apiKeyId: 'key-1',
      agentSlug: 'invoices/monthly',
      costEstimateCents: 2,
    });
  });

  it('books a trigger-started run under the automation sentinel [SBX-R14]', async () => {
    const { sql } = fakeSql([
      WORKFLOW_SESSION,
      {
        match: 'UPDATE app.sandbox_session_ops SET spent_cents',
        rows: [
          { organizationId: 'org-1', kind: 'workflow-agent', modelRef: null },
        ],
      },
      {
        match: 'FROM app.automation_runs ar WHERE',
        rows: [
          {
            startedBy: 'trigger:t-1',
            name: 'invoices/monthly',
            apiKeyId: null,
          },
        ],
      },
    ]);

    await settleSessionOpSpend(sql, {
      sessionId: 'wf-run-3',
      execId: 'exec-4',
      spentCents: 3,
    });

    expect(ledger.incrementUsageLedger.mock.calls[0]?.[1]).toMatchObject({
      userId: '__automation__',
      agentSlug: 'invoices/monthly',
      costEstimateCents: 3,
    });
  });

  it('books nothing twice: a replay finds the fact closed [SBX-R15]', async () => {
    const { sql } = fakeSql([
      // The guarded UPDATE matches no row; the existence probe finds the op.
      { match: 'SELECT id FROM app.sandbox_session_ops', rows: [{ id: 'op' }] },
    ]);

    const outcome = await settleSessionOpSpend(sql, {
      sessionId: 'pa-alice',
      execId: 'exec-1',
      spentCents: 25,
    });

    expect(outcome).toBe('already_settled');
    expect(ledger.incrementUsageLedger).not.toHaveBeenCalled();
  });

  it('closes the fact without a ledger row when the key was gone (no figure)', async () => {
    const { sql } = fakeSql([
      {
        match: 'UPDATE app.sandbox_session_ops SET spent_cents',
        rows: [{ organizationId: 'org-1', kind: 'task-agent', modelRef: null }],
      },
    ]);

    const outcome = await settleSessionOpSpend(sql, {
      sessionId: 'pa-alice',
      execId: 'exec-1',
      spentCents: null,
    });

    expect(outcome).toBe('settled');
    expect(ledger.incrementUsageLedger).not.toHaveBeenCalled();
  });
});

describe('reconcileSessionOpKey', () => {
  it('runs the settlement over the op’s open facts', async () => {
    gateway.readVirtualKeySpend.mockResolvedValue({ status: 'ok', cents: 12 });
    gateway.revokeVirtualKey.mockResolvedValue(undefined);
    const { sql, statements } = fakeSql([
      {
        match: 'SELECT org_id AS "organizationId", kind, minted_key_id',
        rows: [
          {
            organizationId: 'org-1',
            kind: 'task-agent',
            mintedKeyId: 'vk-1',
            finalizedAt: 1,
            spendSettledAt: null,
            keyRevokedAt: null,
          },
        ],
      },
      {
        match: 'UPDATE app.sandbox_session_ops SET spent_cents',
        rows: [{ organizationId: 'org-1', kind: 'task-agent', modelRef: null }],
      },
      {
        match: 'FROM app.project_agent_runs r',
        rows: [{ startedBy: 'user-1', agentName: 'Alice' }],
      },
    ]);

    const outcome = await reconcileSessionOpKey(sql, {
      organizationId: 'org-1',
      sessionId: 'pa-alice',
      execId: 'exec-1',
    });

    expect(outcome).toEqual({
      spendSettled: true,
      keyRevoked: true,
      spentCents: 12,
    });
    expect(gateway.revokeVirtualKey).toHaveBeenCalledWith('vk-1');
    // Both facts stamped: the token row and the op row.
    expect(
      statements.some((s) =>
        s.text.includes('UPDATE app.sandbox_session_tokens SET revoked_at_ms'),
      ),
    ).toBe(true);
    expect(
      statements.some((s) =>
        s.text.includes('UPDATE app.sandbox_session_ops SET key_revoked_at_ms'),
      ),
    ).toBe(true);
  });

  it('closes the facts of a keyless op without touching the gateway', async () => {
    const { sql, statements } = fakeSql([
      {
        match: 'SELECT org_id AS "organizationId", kind, minted_key_id',
        rows: [
          {
            organizationId: 'org-1',
            kind: 'task-agent',
            mintedKeyId: null,
            budgetCents: 500,
            finalizedAt: 1,
            spendSettledAt: null,
            keyRevokedAt: null,
          },
        ],
      },
    ]);

    const outcome = await reconcileSessionOpKey(sql, {
      organizationId: 'org-1',
      sessionId: 'pa-alice',
      execId: 'exec-1',
    });

    expect(outcome).toEqual({ spendSettled: true, keyRevoked: true });
    expect(gateway.readVirtualKeySpend).not.toHaveBeenCalled();
    expect(
      statements.some((s) =>
        s.text.includes(
          'UPDATE app.sandbox_session_ops SET spend_settled_at_ms',
        ),
      ),
    ).toBe(true);
    // A gateway start that died before its mint spent nothing.
    expect(ledger.incrementUsageLedger).not.toHaveBeenCalled();
  });

  it('books a subscription turn that ended without its release as one request at no cost [GOV-R16]', async () => {
    const { sql } = fakeSql([
      {
        match: 'SELECT org_id AS "organizationId", kind, minted_key_id',
        rows: [
          {
            organizationId: 'org-1',
            kind: 'task-agent',
            mintedKeyId: null,
            budgetCents: 0,
            finalizedAt: 1,
            spendSettledAt: null,
            keyRevokedAt: null,
          },
        ],
      },
      {
        match: 'UPDATE app.sandbox_session_ops SET spent_cents',
        rows: [
          {
            organizationId: 'org-1',
            kind: 'task-agent',
            modelRef: 'anthropic/claude-sonnet-4-5',
            inputTokens: null,
            outputTokens: null,
          },
        ],
      },
      {
        match: 'FROM app.project_agent_runs r',
        rows: [{ startedBy: 'user-1', agentId: 'agent-alice' }],
      },
    ]);

    await expect(
      reconcileSessionOpKey(sql, {
        organizationId: 'org-1',
        sessionId: 'pa-alice',
        execId: 'exec-1',
      }),
    ).resolves.toEqual({ spendSettled: true, keyRevoked: true });

    expect(ledger.incrementUsageLedger).toHaveBeenCalledWith(
      sql,
      expect.objectContaining({
        userId: 'user-1',
        agentSlug: 'agent-alice',
        costEstimateCents: 0,
        model: 'claude-sonnet-4-5',
        provider: 'anthropic',
      }),
    );
  });

  it('refuses an op that belongs to another organization', async () => {
    const { sql } = fakeSql([
      {
        match: 'SELECT org_id AS "organizationId", kind, minted_key_id',
        rows: [
          {
            organizationId: 'org-2',
            kind: 'task-agent',
            mintedKeyId: 'vk-1',
            finalizedAt: 1,
            spendSettledAt: null,
            keyRevokedAt: null,
          },
        ],
      },
    ]);

    await expect(
      reconcileSessionOpKey(sql, {
        organizationId: 'org-1',
        sessionId: 'pa-alice',
        execId: 'exec-1',
      }),
    ).resolves.toBeNull();
    expect(gateway.readVirtualKeySpend).not.toHaveBeenCalled();
  });
});

describe('reconcilePendingSessionOpKeys', () => {
  it('walks only finalized ops with an open settlement past the grace, oldest first', async () => {
    gateway.readVirtualKeySpend.mockResolvedValue({ status: 'unavailable' });
    const { sql, statements } = fakeSql([
      {
        match: 'WHERE ((finalized_at_ms IS NOT NULL AND finalized_at_ms <',
        rows: [
          { organizationId: 'org-1', sessionId: 'pa-alice', execId: 'exec-1' },
        ],
      },
      {
        match: 'SELECT org_id AS "organizationId", kind, minted_key_id',
        rows: [
          {
            organizationId: 'org-1',
            kind: 'task-agent',
            mintedKeyId: 'vk-1',
            finalizedAt: 1,
            spendSettledAt: null,
            keyRevokedAt: null,
          },
        ],
      },
    ]);

    const result = await reconcilePendingSessionOpKeys(sql, {
      batch: 25,
      now: 1_000_000,
    });

    expect(result).toEqual({ scanned: 1, settled: 0, pending: 1 });
    const select = statements.find((s) =>
      s.text.includes(
        'WHERE ((finalized_at_ms IS NOT NULL AND finalized_at_ms <',
      ),
    );
    expect(select?.text).toContain(
      '(spend_settled_at_ms IS NULL OR (minted_key_id IS NOT NULL AND key_revoked_at_ms IS NULL))',
    );
    // And a turn nobody finalized, once a teardown has read and deleted its
    // key: nothing more can be spent on it.
    expect(select?.text).toContain(
      'OR (key_revoked_at_ms < ? AND spent_cents IS NOT NULL)',
    );
    expect(select?.text).toContain('ORDER BY finalized_at_ms ASC');
    // The grace: now − 2 min.
    expect(select?.values).toContain(1_000_000 - 120_000);
    expect(select?.values).toContain(25);
    // An unavailable gateway deletes nothing.
    expect(gateway.revokeVirtualKey).not.toHaveBeenCalled();
  });
});

describe('adjustSpendReading — the op’s own facts beside the gateway’s figure', () => {
  const NONE = {
    settleAfterMs: null,
    floorCents: null,
    expectedCents: null,
    finalizedAtMs: null,
  };
  const NOW = 1_700_000_000_000;

  it('passes a reading through when the op carries no facts', () => {
    expect(adjustSpendReading({ status: 'ok', cents: 4 }, NONE, NOW)).toEqual({
      status: 'ok',
      cents: 4,
    });
    expect(adjustSpendReading({ status: 'gone' }, NONE, NOW)).toEqual({
      status: 'gone',
    });
  });

  it('reads nothing before a whole answer’s lifetime has passed', () => {
    expect(
      adjustSpendReading(
        { status: 'ok', cents: 0 },
        { ...NONE, settleAfterMs: NOW + 1 },
        NOW,
      ),
    ).toEqual({ status: 'unavailable' });
  });

  it('raises a reading to the floor a stream that ended early counted', () => {
    const facts = { ...NONE, floorCents: 7.5 };
    expect(adjustSpendReading({ status: 'ok', cents: 0 }, facts, NOW)).toEqual({
      status: 'ok',
      cents: 7.5,
    });
    expect(adjustSpendReading({ status: 'ok', cents: 9 }, facts, NOW)).toEqual({
      status: 'ok',
      cents: 9,
    });
  });

  it('takes a zero for "not booked yet" while a priced answer is inside the grace, then books the relay’s figure', () => {
    const facts = { ...NONE, expectedCents: 2, finalizedAtMs: NOW - 1_000 };
    expect(adjustSpendReading({ status: 'ok', cents: 0 }, facts, NOW)).toEqual({
      status: 'unavailable',
    });
    expect(
      adjustSpendReading(
        { status: 'ok', cents: 0 },
        facts,
        NOW + ZERO_READING_GRACE_MS,
      ),
    ).toEqual({ status: 'ok', cents: 2 });
    // A figure the gateway did book is the figure.
    expect(
      adjustSpendReading({ status: 'ok', cents: 1.5 }, facts, NOW),
    ).toEqual({ status: 'ok', cents: 1.5 });
  });

  it('books what the relay saw for a key the gateway lost', () => {
    expect(
      adjustSpendReading({ status: 'gone' }, { ...NONE, floorCents: 3 }, NOW),
    ).toEqual({ status: 'ok', cents: 3 });
  });
});

describe('reconcileSessionOpKey — a model-endpoint request', () => {
  it('leaves a whole answer’s key alone until its spend may be read', async () => {
    const { sql } = fakeSql([
      {
        match: 'FROM app.sandbox_session_ops WHERE session_id',
        rows: [
          {
            organizationId: 'org-1',
            kind: 'model-api',
            mintedKeyId: 'vk-1',
            spentCents: null,
            finalizedAt: Date.now(),
            spendSettledAt: null,
            keyRevokedAt: null,
            settleAfter: Date.now() + 60_000,
            floorCents: null,
            expectedCents: null,
          },
        ],
      },
    ]);
    await expect(
      reconcileSessionOpKey(sql, {
        organizationId: 'org-1',
        sessionId: 'model-api:key-1',
        execId: 'req-1',
      }),
    ).resolves.toEqual({ spendSettled: false, keyRevoked: false });
    expect(gateway.readVirtualKeySpend).not.toHaveBeenCalled();
    expect(gateway.revokeVirtualKey).not.toHaveBeenCalled();
  });

  it('books the token counts the op row carries when the caller has none', async () => {
    const { sql } = fakeSql([
      {
        match: 'UPDATE app.sandbox_session_ops SET spent_cents',
        rows: [
          {
            organizationId: 'org-1',
            kind: 'model-api',
            modelRef: 'deepseek/org-1__deepseek__x/x',
            inputTokens: 1_200,
            outputTokens: 80,
          },
        ],
      },
      {
        match: 'SELECT user_id AS "userId", agent_slug AS "agentSlug"',
        rows: [
          { userId: 'user-1', agentSlug: '__direct_api__', apiKeyId: 'key-1' },
        ],
      },
    ]);
    await settleSessionOpSpend(sql, {
      sessionId: 'model-api:key-1',
      execId: 'req-1',
      spentCents: 2,
    });
    expect(ledger.incrementUsageLedger).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        userId: 'user-1',
        apiKeyId: 'key-1',
        agentSlug: '__direct_api__',
        inputTokens: 1_200,
        outputTokens: 80,
        costEstimateCents: 2,
      }),
    );
  });
});

describe('reconcilePendingSessionOpKeys — deferred settlements', () => {
  it('skips an op whose spend may not be read yet', async () => {
    const { sql, statements } = fakeSql([]);
    await reconcilePendingSessionOpKeys(sql, { batch: 10, now: 5_000_000 });
    expect(statements[0]?.text).toContain(
      'AND (settle_after_ms IS NULL OR settle_after_ms <= ?)',
    );
    expect(statements[0]?.values).toContain(5_000_000);
  });
});

/** The op as `readOpenTurn` answers it: a gateway turn that ended long ago
 * unless a test says otherwise. */
function openTurn(overrides: Record<string, unknown> = {}) {
  return {
    match: 'minted_key_id AS "mintedKeyId", budget_cents::float8',
    rows: [
      {
        organizationId: 'org-1',
        kind: 'task-agent',
        mintedKeyId: 'vk-1',
        budgetCents: 500,
        spentCents: null,
        harness: 'claude-code',
        conversationId: 'conv-1',
        startedAtMs: Date.now() - 3_600_000,
        endedAtMs: Date.now() - 60_000,
        ...overrides,
      },
    ],
  };
}

const SETTLED = {
  match: 'spend_settled_at_ms = ? WHERE',
  rows: [
    {
      organizationId: 'org-1',
      kind: 'task-agent',
      modelRef:
        'anthropic/org-1__anthropic__claude-sonnet-5-5/claude-sonnet-5-5',
    },
  ],
};
const RUN = {
  match: 'FROM app.project_agent_runs r',
  rows: [{ startedBy: 'user-1', agentId: 'agent-alice' }],
};
const TURN = { sessionId: 'pa-alice', execId: 'exec-1' };
/** One call as the gateway logged it. */
const logged = (
  model: string,
  costCents: number,
  inputTokens = 1_000,
  outputTokens = 100,
) => ({ record: 'anthropic', model, costCents, inputTokens, outputTokens });
const booked = () =>
  ledger.incrementUsageLedger.mock.calls.map((call) => call[1]);

describe('recordTurnSpend — a turn on a gateway key', () => {
  it('books what the gateway logged, call by call, subagents on other models included [GOV-R27]', async () => {
    gateway.readGatewayCalls.mockResolvedValue({
      status: 'ok',
      calls: [
        logged('claude-sonnet-5-5', 3, 2_000),
        logged('claude-haiku-5-5', 0.5),
        logged('claude-sonnet-5-5', 6.5, 4_000),
      ],
    });
    const { sql } = fakeSql([openTurn(), SETTLED, RUN]);

    await expect(
      recordTurnSpend(sql, { ...TURN, spentCents: 10 }),
    ).resolves.toBe('booked');

    expect(gateway.readGatewayCalls).toHaveBeenCalledWith('vk-1');
    expect(booked()).toMatchObject([
      {
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        inputTokens: 6_000,
        outputTokens: 200,
        calls: [{ inputTokens: 2_000 }, { inputTokens: 4_000 }],
        costEstimateCents: 9.5,
        requestCount: 1,
      },
      {
        model: 'claude-haiku-5-5',
        inputTokens: 1_000,
        costEstimateCents: 0.5,
        requestCount: 0,
      },
    ]);
  });

  it('keeps the figure and waits while the log may still lack a call', async () => {
    gateway.readGatewayCalls.mockResolvedValue({ status: 'ok', calls: [] });
    const { sql, statements } = fakeSql([
      openTurn({ endedAtMs: Date.now() - 500 }),
    ]);

    await expect(
      recordTurnSpend(sql, { ...TURN, spentCents: 10 }),
    ).resolves.toBe('pending');

    expect(ledger.incrementUsageLedger).not.toHaveBeenCalled();
    const kept = statements.find((s) =>
      s.text.startsWith('UPDATE app.sandbox_session_ops SET spent_cents = ?'),
    );
    expect(kept?.values).toContain(10);
    // The hold becomes what the turn spent; nobody else settles it before
    // the log had its time.
    expect(kept?.text).toContain('settle_after_ms = CASE');
    expect(kept?.text).toContain('AND spend_settled_at_ms IS NULL');
  });

  it('waits for a log that does not add up to the figure, then books the calls it has under it', async () => {
    gateway.readGatewayCalls.mockResolvedValue({
      status: 'ok',
      calls: [logged('claude-sonnet-5-5', 6)],
    });
    const early = fakeSql([openTurn(), SETTLED, RUN]);
    await expect(
      recordTurnSpend(early.sql, { ...TURN, spentCents: 10 }),
    ).resolves.toBe('pending');

    const late = fakeSql([
      openTurn({ endedAtMs: Date.now() - 11 * 60_000 }),
      SETTLED,
      RUN,
    ]);
    await expect(
      recordTurnSpend(late.sql, { ...TURN, spentCents: 10 }),
    ).resolves.toBe('booked');
    expect(booked()).toMatchObject([
      { inputTokens: 1_000, costEstimateCents: 10 },
    ]);
  });

  it('prices a prompt the gateway has no long-prompt price for', async () => {
    gateway.readGatewayCalls.mockResolvedValue({
      status: 'ok',
      calls: [
        logged('claude-sonnet-5-5', 30, 100_000, 0),
        logged('claude-sonnet-5-5', 90, 300_000, 0),
      ],
    });
    store.catalogPricingOf.mockResolvedValue({
      inputCentsPerMillion: 300,
      outputCentsPerMillion: 1_500,
      tiers: [
        {
          abovePromptTokens: 200_000,
          inputCentsPerMillion: 600,
          outputCentsPerMillion: 2_250,
        },
      ],
    });
    const { sql } = fakeSql([openTurn(), SETTLED, RUN]);
    await recordTurnSpend(sql, { ...TURN, spentCents: 120 });
    // 100,000 at 300¢/M, 300,000 at 600¢/M: the gateway said 90 for it.
    expect(booked()[0]).toMatchObject({ costEstimateCents: 30 + 180 });
  });

  it('books by the log alone when the key was gone before its spend was read', async () => {
    gateway.readGatewayCalls.mockResolvedValue({
      status: 'ok',
      calls: [logged('claude-sonnet-5-5', 6), logged('claude-sonnet-5-5', 1)],
    });
    const { sql } = fakeSql([openTurn(), SETTLED, RUN]);
    await expect(
      recordTurnSpend(sql, { ...TURN, spentCents: null }),
    ).resolves.toBe('booked');
    expect(booked()).toMatchObject([
      { inputTokens: 2_000, costEstimateCents: 7 },
    ]);
  });

  it('takes the figure an earlier attempt kept once the key is deleted', async () => {
    const { sql } = fakeSql([openTurn({ spentCents: 10 }), SETTLED, RUN]);
    await recordTurnSpend(sql, { ...TURN, spentCents: null });
    expect(booked()).toMatchObject([{ costEstimateCents: 10 }]);
  });

  it('books the harness’s own account under the figure where the gateway keeps no log', async () => {
    const { sql } = fakeSql([
      openTurn({ endedAtMs: Date.now() }),
      SETTLED,
      RUN,
    ]);
    await expect(
      recordTurnSpend(sql, {
        ...TURN,
        spentCents: 10,
        streamed: { usageTotals: { inputTokens: 700, outputTokens: 70 } },
      }),
    ).resolves.toBe('booked');
    expect(booked()).toMatchObject([
      {
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        inputTokens: 700,
        outputTokens: 70,
        costEstimateCents: 10,
      },
    ]);
  });

  it('gives an unreadable log its time, then books the harness’s own account', async () => {
    gateway.readGatewayCalls.mockRejectedValue(new Error('gateway down'));
    const streamed = { usageTotals: { inputTokens: 700, outputTokens: 70 } };
    await expect(
      recordTurnSpend(fakeSql([openTurn(), SETTLED, RUN]).sql, {
        ...TURN,
        spentCents: 10,
        streamed,
      }),
    ).resolves.toBe('pending');
    await expect(
      recordTurnSpend(
        fakeSql([
          openTurn({ endedAtMs: Date.now() - 11 * 60_000 }),
          SETTLED,
          RUN,
        ]).sql,
        { ...TURN, spentCents: 10, streamed },
      ),
    ).resolves.toBe('booked');
    expect(booked()).toMatchObject([{ inputTokens: 700 }]);
  });

  describe('that made no call, because the vendor refused it', () => {
    // Claude Code closes such a turn with the total of its conversation.
    const streamed = {
      usageTotals: { inputTokens: 0, outputTokens: 0 },
      conversationUsage: [
        {
          model: 'openrouter/anthropic/claude-sonnet-5-5',
          inputTokens: 900_000,
          outputTokens: 9_000,
        },
      ],
    };
    const before = (turn: object) => ({
      match: 'AS "followed"',
      rows: [
        {
          known: true,
          followed: true,
          metered: true,
          settled: true,
          cursor: null,
          report: null,
          startedAtMs: Date.now() - 7_200_000,
          ...turn,
        },
      ],
    });
    const nothingSpent = { ...TURN, spentCents: 0, streamed };

    it.each([
      [
        'booked from the gateway’s log',
        {
          report: {
            models: [
              {
                provider: 'anthropic',
                model: 'claude-sonnet-5.5',
                inputTokens: 900_000,
                outputTokens: 9_000,
              },
            ],
          },
        },
      ],
      ['run by the release before', { followed: false }],
    ])(
      'books nothing, though its harness closed with the total of the turns before, %s [GOV-R27]',
      async (_how, turn) => {
        gateway.readGatewayCalls.mockResolvedValue({ status: 'ok', calls: [] });
        const { sql, statements } = fakeSql([
          before(turn),
          openTurn(),
          SETTLED,
          RUN,
        ]);

        await expect(recordTurnSpend(sql, nothingSpent)).resolves.toBe(
          'booked',
        );

        expect(booked()).toMatchObject([
          { inputTokens: 0, outputTokens: 0, costEstimateCents: 0 },
        ]);
        // Written down as an answer: the next turn has nothing to take off.
        const stamp = statements.find((s) =>
          s.text.includes('spend_settled_at_ms = ?'),
        );
        expect(stamp?.values).toContain('{"models":[]}');
      },
    );

    it('nor where the gateway keeps no log', async () => {
      const { sql } = fakeSql([
        before({ followed: false }),
        openTurn(),
        SETTLED,
        RUN,
      ]);
      await recordTurnSpend(sql, nothingSpent);
      expect(booked()).toMatchObject([{ inputTokens: 0, outputTokens: 0 }]);
    });
  });

  it('waits for the log of a model that costs nothing, then believes it', async () => {
    gateway.readGatewayCalls.mockResolvedValue({ status: 'ok', calls: [] });
    // What the harness said when the turn ended, kept on the op row.
    const said = {
      spentCents: 0,
      usageReport: { models: [{ inputTokens: 700, outputTokens: 70 }] },
    };
    await expect(
      recordTurnSpend(fakeSql([openTurn(said), SETTLED, RUN]).sql, {
        ...TURN,
        spentCents: null,
      }),
    ).resolves.toBe('pending');
    expect(ledger.incrementUsageLedger).not.toHaveBeenCalled();

    const late = openTurn({ ...said, endedAtMs: Date.now() - 11 * 60_000 });
    await expect(
      recordTurnSpend(fakeSql([late, SETTLED, RUN]).sql, {
        ...TURN,
        spentCents: null,
      }),
    ).resolves.toBe('booked');
    expect(booked()).toMatchObject([{ inputTokens: 0, outputTokens: 0 }]);
  });

  it('books the harness’s account where the gateway lost its log with the key', async () => {
    gateway.readGatewayCalls.mockResolvedValue({ status: 'ok', calls: [] });
    const { sql } = fakeSql([openTurn(), SETTLED, RUN]);
    await expect(
      recordTurnSpend(sql, {
        ...TURN,
        spentCents: null,
        streamed: { usageTotals: { inputTokens: 700, outputTokens: 70 } },
      }),
    ).resolves.toBe('booked');
    expect(booked()).toMatchObject([{ inputTokens: 700, outputTokens: 70 }]);
  });

  it('asks for no log of a model-endpoint request, and does nothing for a booked op', async () => {
    const request = fakeSql([
      openTurn({ kind: 'model-api', budgetCents: 3 }),
      SETTLED,
      { match: 'SELECT user_id AS "userId"', rows: [{ userId: 'user-1' }] },
    ]);
    await expect(
      recordTurnSpend(request.sql, { ...TURN, spentCents: 2 }),
    ).resolves.toBe('booked');
    expect(gateway.readGatewayCalls).not.toHaveBeenCalled();

    const settled = fakeSql([]);
    await expect(
      recordTurnSpend(settled.sql, { ...TURN, spentCents: 2 }),
    ).resolves.toBe('booked');
    expect(settled.statements).toHaveLength(1);
  });
});

describe('settleCostFreeTurn', () => {
  const SUBSCRIPTION = { mintedKeyId: null, budgetCents: 0 };
  const settledRow = {
    ...SETTLED,
    rows: SETTLED.rows.map((row) =>
      Object.assign({}, row, { subscription: true }),
    ),
  };

  it('books what the harness’s own records show, over what its stream said [GOV-R16]', async () => {
    records.readHarnessRecords.mockResolvedValue({
      models: [
        {
          model: 'claude-sonnet-5-5',
          inputTokens: 9_000,
          outputTokens: 900,
          cachedInputTokens: 8_000,
        },
        { model: 'claude-haiku-5-5', inputTokens: 500, outputTokens: 50 },
      ],
      cursor: 'read-to-here',
    });
    const { sql, statements } = fakeSql([
      openTurn(SUBSCRIPTION),
      settledRow,
      RUN,
    ]);

    await settleCostFreeTurn(sql, {
      ...TURN,
      streamed: { usageTotals: { inputTokens: 4_000, outputTokens: 400 } },
    });

    expect(records.readHarnessRecords).toHaveBeenCalledWith({
      sessionId: 'pa-alice',
      harness: 'claude-code',
      conversationId: 'conv-1',
      from: {},
    });
    expect(booked()).toMatchObject([
      {
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        inputTokens: 9_000,
        cachedInputTokens: 8_000,
        costEstimateCents: 0,
        requestCount: 1,
        billing: 'subscription',
      },
      {
        provider: 'anthropic',
        model: 'claude-haiku-5-5',
        inputTokens: 500,
        costEstimateCents: 0,
        requestCount: 0,
      },
    ]);
    // The next turn of the conversation reads on from there.
    const stamp = statements.find((s) =>
      s.text.includes('spend_settled_at_ms = ?'),
    );
    expect(stamp?.values).toEqual(
      expect.arrayContaining(['conv-1', 'read-to-here']),
    );
  });

  it('counts a turn that was cut short from the conversation the op row names [GOV-R27]', async () => {
    records.readHarnessRecords.mockResolvedValue({
      models: [{ inputTokens: 100, outputTokens: 10 }],
      cursor: 'c',
    });
    const { sql } = fakeSql([openTurn(SUBSCRIPTION), settledRow, RUN]);
    // A cancel, a watchdog's failure: nobody has the stream's last word.
    await settleCostFreeTurn(sql, TURN);
    expect(booked()).toMatchObject([{ inputTokens: 100, outputTokens: 10 }]);
  });

  it('books a request alone for a turn whose records show no call, whatever total it closed with [GOV-R27]', async () => {
    records.readHarnessRecords.mockResolvedValue({ models: [], cursor: 'c' });
    const { sql } = fakeSql([openTurn(SUBSCRIPTION), settledRow, RUN]);
    await settleCostFreeTurn(sql, {
      ...TURN,
      streamed: {
        usageTotals: { inputTokens: 0, outputTokens: 0 },
        conversationUsage: [
          { model: 'claude-sonnet-5-5', inputTokens: 9_000, outputTokens: 900 },
        ],
      },
    });
    expect(booked()).toMatchObject([
      { inputTokens: 0, outputTokens: 0, requestCount: 1 },
    ]);
  });

  it('books a request alone for a turn whose calls a later one has counted [GOV-R27]', async () => {
    // Its host died; the watchdog books it when the next turn is long over.
    const later = {
      match: 'AS "followed"',
      rows: [
        {
          known: true,
          followed: true,
          metered: false,
          settled: true,
          cursor: 'read-past-it',
          report: { models: [{ inputTokens: 5_000, outputTokens: 500 }] },
          startedAtMs: Date.now(),
        },
      ],
    };
    const { sql } = fakeSql([later, openTurn(SUBSCRIPTION), settledRow, RUN]);
    await settleCostFreeTurn(sql, {
      ...TURN,
      streamed: { usageTotals: { inputTokens: 1_200, outputTokens: 300 } },
    });
    expect(records.readHarnessRecords).not.toHaveBeenCalled();
    expect(booked()).toMatchObject([
      { inputTokens: 0, outputTokens: 0, requestCount: 1 },
    ]);
  });

  it('books what the stream said where the harness keeps no records', async () => {
    const { sql } = fakeSql([openTurn(SUBSCRIPTION), settledRow, RUN]);
    await settleCostFreeTurn(sql, {
      ...TURN,
      streamed: { usageTotals: { inputTokens: 1_200, outputTokens: 300 } },
    });
    expect(booked()).toMatchObject([
      { inputTokens: 1_200, outputTokens: 300, billing: 'subscription' },
    ]);
  });

  it.each([
    [
      'a gateway turn, which books what its key spent',
      [openTurn({ budgetCents: 500, mintedKeyId: 'vk-1' })],
    ],
    ['a turn already booked', []],
    [
      'an op that reserved nothing',
      [openTurn({ budgetCents: null, mintedKeyId: null })],
    ],
    [
      'an automation’s llm call on a model that costs nothing',
      [openTurn({ kind: 'automation-llm', budgetCents: 0, mintedKeyId: null })],
    ],
  ])('books nothing for %s', async (_label, answers) => {
    const { sql, statements } = fakeSql(answers);

    await settleCostFreeTurn(sql, TURN);

    expect(statements).toHaveLength(1);
    expect(ledger.incrementUsageLedger).not.toHaveBeenCalled();
  });
});

describe('direct LLM reconciliation', () => {
  function fixture(overrides: Record<string, unknown> = {}) {
    return fakeSql([
      {
        match: 'SELECT org_id AS "organizationId", kind, minted_key_id',
        rows: [
          {
            organizationId: 'org-1',
            kind: 'automation-llm',
            mintedKeyId: null,
            finalizedAt: null,
            spendSettledAt: null,
            keyRevokedAt: null,
            startedAtMs: 1,
            settleAfter: null,
            expectedCents: null,
            floorCents: null,
            budgetCents: 8,
            reservedTokens: 8000,
            ...overrides,
          },
        ],
      },
      { match: "status = 'failed'", rows: [{ id: 'op' }] },
      {
        match: 'UPDATE app.sandbox_session_ops SET spent_cents',
        rows: [
          {
            organizationId: 'org-1',
            kind: 'automation-llm',
            modelRef: 'first/first/vendor/model',
            inputTokens: 20,
            outputTokens: 4,
          },
        ],
      },
      {
        match: 'SELECT user_id AS "userId"',
        rows: [
          {
            userId: 'user-1',
            agentSlug: 'flow',
            apiKeyId: null,
            projectIds: ['a', 'b'],
          },
        ],
      },
      {
        match: 'SELECT project_ids AS "projectIds"',
        rows: [{ projectIds: ['a', 'b'] }],
      },
    ]);
  }
  const key = {
    organizationId: 'org-1',
    sessionId: 'direct',
    execId: 'attempt',
  };
  it('books known direct spend without a virtual key under its immutable project stamp', async () => {
    const { sql } = fixture({ expectedCents: 2, finalizedAt: 10 });
    await expect(reconcileSessionOpKey(sql, key)).resolves.toEqual({
      spendSettled: true,
      keyRevoked: true,
    });
    expect(ledger.incrementUsageLedger).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        costEstimateCents: 2,
        inputTokens: 20,
        outputTokens: 4,
        projectIds: ['a', 'b'],
        provider: 'first',
        model: 'vendor/model',
      }),
    );
    expect(gateway.readVirtualKeySpend).not.toHaveBeenCalled();
  });
  it('keeps an unknown direct call held until its bounded deadline', async () => {
    const { sql, statements } = fixture({ startedAtMs: Date.now() });
    await expect(reconcileSessionOpKey(sql, key)).resolves.toEqual({
      spendSettled: false,
      keyRevoked: true,
    });
    expect(statements).toHaveLength(1);
    expect(ledger.incrementUsageLedger).not.toHaveBeenCalled();
  });
  it('recovers a lost direct call at its reserved estimate, never the generic no-key zero', async () => {
    const { sql, statements } = fixture();
    await reconcileSessionOpKey(sql, key);
    expect(ledger.incrementUsageLedger).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        costEstimateCents: 8,
        inputTokens: 8000,
        outputTokens: 0,
        estimated: true,
      }),
    );
    expect(
      statements.some(
        ({ text }) =>
          text.includes('floor_cents = budget_cents') &&
          text.includes('expected_cents IS NULL'),
      ),
    ).toBe(true);
    expect(gateway.revokeVirtualKey).not.toHaveBeenCalled();
  });
  it('leaves an invalid estimate unsettled instead of freeing its hold', async () => {
    await expect(
      reconcileSessionOpKey(fixture({ budgetCents: null }).sql, key),
    ).rejects.toThrow('no valid settlement estimate');
    expect(ledger.incrementUsageLedger).not.toHaveBeenCalled();
  });
  it('does not book an already settled attempt twice', async () => {
    await reconcileSessionOpKey(fixture({ spendSettledAt: 10 }).sql, key);
    expect(ledger.incrementUsageLedger).not.toHaveBeenCalled();
  });
});

describe('managed op immutable billing projects', () => {
  it.each([{ projectIds: ['a', 'b'] }, { projectIds: [] }])(
    'books admitted $projectIds after live bindings change to A/C [GOV-R14]',
    async ({ projectIds }) => {
      const { sql } = fakeSql([
        {
          match: 'UPDATE app.sandbox_session_ops SET spent_cents',
          rows: [
            {
              organizationId: 'org-1',
              kind: 'workflow-agent',
              modelRef: 'p/p/m',
            },
          ],
        },
        WORKFLOW_SESSION,
        {
          match: 'FROM app.automation_runs ar',
          rows: [
            {
              startedBy: 'user:user-1',
              name: 'flow',
              apiKeyId: null,
              projectId: null,
              boundProjectIds: ['a', 'c'],
            },
          ],
        },
        { match: 'SELECT project_ids AS "projectIds"', rows: [{ projectIds }] },
      ]);
      await settleSessionOpSpend(sql, {
        sessionId: 'workflow',
        execId: 'op',
        spentCents: 3,
      });
      expect(ledger.incrementUsageLedger).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ projectIds }),
      );
    },
  );
});
