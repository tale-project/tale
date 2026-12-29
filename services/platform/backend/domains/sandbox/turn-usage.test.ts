/**
 * What a managed turn used, from the best record there is of it: the
 * gateway's own log, the harness's records, or its word — less what the
 * conversation had used before.
 */

import type { Sql } from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { GatewayCall } from '../../core/node_only/sandbox/llm_gateway_admin.ts';

const store = vi.hoisted(() => ({ catalogPricingOf: vi.fn() }));
const records = vi.hoisted(() => ({ readHarnessRecords: vi.fn() }));
vi.mock('../chat/store.ts', () => store);
vi.mock('../../core/node_only/sandbox/harness_records.ts', () => records);

const {
  gatewayUsage,
  readEarlierTurns,
  readTurnRecords,
  streamUsage,
  unmeteredUsage,
} = await import('./turn-usage.ts');

beforeEach(() => {
  vi.clearAllMocks();
  store.catalogPricingOf.mockResolvedValue(undefined);
});

describe('streamUsage', () => {
  const none = { reports: [] };

  it('takes a harness at its word about its own turn', () => {
    expect(
      streamUsage(
        { usageTotals: { inputTokens: 900, outputTokens: 90 } },
        none,
      ),
    ).toEqual({ models: [{ inputTokens: 900, outputTokens: 90 }] });
  });

  it('takes the models apart where the harness does, and leaves its cost estimate out', () => {
    const models = [
      { model: 'gemini-3-pro', inputTokens: 800, outputTokens: 80 },
      { model: 'gemini-3-flash', inputTokens: 100, outputTokens: 10 },
    ];
    expect(
      streamUsage(
        {
          usageTotals: {
            inputTokens: 900,
            outputTokens: 90,
            costEstimateUsd: 1,
            models,
          },
        },
        none,
      ),
    ).toEqual({ models });
  });

  it('takes the earlier turns off a conversation’s running total', () => {
    // A resumed Codex thread: 1,110 of these 4,440 are this turn's.
    expect(
      streamUsage(
        {
          conversationUsage: [
            {
              inputTokens: 4_440,
              cachedInputTokens: 4_000,
              outputTokens: 40,
              reasoningTokens: 12,
            },
          ],
        },
        {
          reports: [
            {
              models: [
                {
                  provider: 'openai',
                  model: 'gpt-5.6-sol',
                  inputTokens: 3_330,
                  cachedInputTokens: 3_000,
                  outputTokens: 30,
                  reasoningTokens: 9,
                },
              ],
            },
          ],
        },
      ),
    ).toEqual({
      models: [
        {
          inputTokens: 1_110,
          cachedInputTokens: 1_000,
          outputTokens: 10,
          reasoningTokens: 3,
        },
      ],
    });
  });

  it('takes only the same model’s earlier use off a model’s total', () => {
    const report = streamUsage(
      {
        conversationUsage: [
          { model: 'sonnet', inputTokens: 1_000, outputTokens: 100 },
          { model: 'haiku', inputTokens: 500, outputTokens: 50 },
        ],
      },
      {
        reports: [
          {
            models: [{ model: 'sonnet', inputTokens: 400, outputTokens: 40 }],
          },
        ],
      },
    );
    expect(report?.models).toEqual([
      { model: 'sonnet', inputTokens: 600, outputTokens: 60 },
      { model: 'haiku', inputTokens: 500, outputTokens: 50 },
    ]);
  });

  it('believes the fuller of two accounts', () => {
    const conversationUsage = [
      { model: 'sonnet', inputTokens: 1_600, outputTokens: 160 },
    ];
    const usageTotals = { inputTokens: 880, outputTokens: 88 };
    // Claude Code: its own figures leave the subagents out.
    expect(streamUsage({ usageTotals, conversationUsage }, none)).toEqual({
      models: conversationUsage,
    });
    // A total that was started over says less than the turn used.
    expect(
      streamUsage(
        { usageTotals, conversationUsage },
        {
          reports: [{ models: [{ inputTokens: 1_500, outputTokens: 150 }] }],
        },
      ),
    ).toEqual({ models: [usageTotals] });
  });

  it('knows nothing where nothing was said', () => {
    expect(streamUsage({}, none)).toBeUndefined();
    expect(
      streamUsage({ usageTotals: { inputTokens: 0, outputTokens: 0 } }, none),
    ).toBeUndefined();
  });
});

describe('unmeteredUsage', () => {
  const none = { reports: [] };
  const counted = (inputTokens: number, outputTokens: number) => ({
    models: [{ model: 'gemini-2.5-pro', inputTokens, outputTokens }],
  });

  it('counts a stopped turn by the harness’s records, though it said nothing', () => {
    expect(unmeteredUsage(counted(1_110, 10), {}, none)).toEqual(
      counted(1_110, 10),
    );
  });

  it('takes the records over a closing report that leaves subagents out', () => {
    expect(
      unmeteredUsage(
        counted(3_330, 30),
        { usageTotals: { inputTokens: 1_110, outputTokens: 10 } },
        none,
      ),
    ).toEqual(counted(3_330, 30));
  });

  it('takes a closing report over records that miss a call of the harness’s own', () => {
    const usageTotals = {
      inputTokens: 3_330,
      outputTokens: 30,
      models: counted(3_330, 30).models,
    };
    expect(unmeteredUsage(counted(1_110, 10), { usageTotals }, none)).toEqual(
      counted(3_330, 30),
    );
  });

  it('never holds a conversation’s running total against the turn’s records', () => {
    // The total has the turns before in it, and nobody booked them.
    expect(
      unmeteredUsage(
        counted(1_110, 10),
        { conversationUsage: counted(9_990, 90).models },
        none,
      ),
    ).toEqual(counted(1_110, 10));
  });

  it('goes by the stream where there are no records, or empty ones', () => {
    const streamed = { conversationUsage: counted(9_990, 90).models };
    for (const silent of [undefined, { models: [] }]) {
      expect(unmeteredUsage(silent, streamed, none)).toEqual(
        counted(9_990, 90),
      );
    }
  });
});

describe('readEarlierTurns', () => {
  const TURN = {
    sessionId: 'pa-alice',
    execId: 'exec-3',
    conversationId: 'conv-1',
    startedAtMs: 3_000,
  };
  const answering = (rows: unknown[]) => {
    const query = vi.fn(async () => rows);
    return { sql: query as unknown as Sql, query };
  };

  it('continues from the latest read of the conversation and what each turn booked', async () => {
    const report = { models: [{ inputTokens: 5, outputTokens: 1 }] };
    const { sql } = answering([
      { known: true, cursor: null, report },
      { known: true, cursor: 'second', report: null },
      { known: true, cursor: 'first', report },
    ]);
    await expect(readEarlierTurns(sql, TURN)).resolves.toEqual({
      resumed: true,
      cursor: 'second',
      reports: [report, report],
    });
  });

  it('counts a turn whose conversation nobody recorded as one that may have been in it, and nothing it booked', async () => {
    const { sql } = answering([
      {
        known: false,
        cursor: 'elsewhere',
        report: { models: [{ inputTokens: 5, outputTokens: 1 }] },
      },
    ]);
    await expect(readEarlierTurns(sql, TURN)).resolves.toEqual({
      resumed: true,
      cursor: null,
      reports: [],
    });
  });

  it('asks nothing for a turn that never became a conversation', async () => {
    const { sql, query } = answering([]);
    await expect(
      readEarlierTurns(sql, { ...TURN, conversationId: null }),
    ).resolves.toEqual({ resumed: false, cursor: null, reports: [] });
    expect(query).not.toHaveBeenCalled();
  });
});

describe('readTurnRecords', () => {
  const TURN = {
    sessionId: 'pa-alice',
    harness: 'claude-code',
    conversationId: 'conv-1',
    startedAtMs: Date.now() - 60_000,
  };
  const fresh = { resumed: false, cursor: null, reports: [] };

  it('reads a conversation from its start, from the last cursor, or from the turn’s own start', async () => {
    records.readHarnessRecords.mockResolvedValue({ models: [], cursor: 'c' });
    const fromOf = () => records.readHarnessRecords.mock.lastCall?.[0].from;

    await readTurnRecords(TURN, fresh, {});
    expect(fromOf()).toEqual({});

    await readTurnRecords(TURN, { ...fresh, resumed: true, cursor: 'x' }, {});
    expect(fromOf()).toEqual({ cursor: 'x' });

    // Older than this turn, and never read before.
    await readTurnRecords(TURN, { ...fresh, resumed: true }, {});
    expect(fromOf().startedAgoMs).toBeGreaterThanOrEqual(60_000);
    expect(fromOf().startedAgoMs).toBeLessThan(70_000);
  });

  it('hands on the total the turn’s last result gave', async () => {
    records.readHarnessRecords.mockResolvedValue(null);
    const conversationUsage = [{ inputTokens: 10, outputTokens: 1 }];
    await expect(
      readTurnRecords(TURN, fresh, { conversationUsage }),
    ).resolves.toBeNull();
    expect(records.readHarnessRecords.mock.lastCall?.[0].from).toEqual({
      latestTotal: conversationUsage,
    });
  });

  it('reads nothing for a turn without a harness or a conversation', async () => {
    await expect(
      readTurnRecords({ ...TURN, harness: null }, fresh, {}),
    ).resolves.toBeNull();
    await expect(
      readTurnRecords({ ...TURN, conversationId: null }, fresh, {}),
    ).resolves.toBeNull();
    expect(records.readHarnessRecords).not.toHaveBeenCalled();
  });
});

describe('gatewayUsage', () => {
  const call = (
    record: string,
    model: string,
    inputTokens: number,
    costCents: number,
  ): GatewayCall => ({
    record,
    model,
    inputTokens,
    outputTokens: 10,
    costCents,
  });
  const sql = {} as Sql;

  it('adds the calls up per provider and model, each kept for its own price', async () => {
    const report = await gatewayUsage(sql, 'org_1', [
      call('org_1__my-gw__vendor/model-1', 'vendor/model-1', 100, 1),
      call('openai', 'gpt-5.6-sol', 300, 3),
      call('org_1__my-gw__vendor/model-1', 'vendor/model-1', 200, 2),
    ]);
    expect(report.models).toEqual([
      {
        provider: 'my-gw',
        // A model id with a slash of its own stays whole.
        model: 'vendor/model-1',
        inputTokens: 300,
        outputTokens: 20,
        costCents: 3,
        calls: [
          { inputTokens: 100, outputTokens: 10 },
          { inputTokens: 200, outputTokens: 10 },
        ],
      },
      {
        provider: 'openai',
        model: 'gpt-5.6-sol',
        inputTokens: 300,
        outputTokens: 10,
        costCents: 3,
        calls: [{ inputTokens: 300, outputTokens: 10 }],
      },
    ]);
  });

  it('keeps what OpenRouter charged, whatever a catalog says of the length', async () => {
    await gatewayUsage(sql, 'org_1', [
      call('openrouter', 'anthropic/claude-sonnet-5.5', 900_000, 1),
    ]);
    expect(store.catalogPricingOf).not.toHaveBeenCalled();
  });

  it('never lowers what the gateway charged for a long prompt', async () => {
    store.catalogPricingOf.mockResolvedValue({
      inputCentsPerMillion: 100,
      outputCentsPerMillion: 0,
      tiers: [
        {
          abovePromptTokens: 128_000,
          inputCentsPerMillion: 200,
          outputCentsPerMillion: 0,
        },
      ],
    });
    const report = await gatewayUsage(sql, 'org_1', [
      // At the threshold the base price holds; one token above it, the tier's.
      call('zai', 'glm-5.3', 128_000, 12.8),
      call('zai', 'glm-5.3', 128_001, 12.8001),
      // The gateway knew better.
      call('zai', 'glm-5.3', 200_000, 45),
    ]);
    expect(report.models[0]?.costCents).toBeCloseTo(12.8 + 25.6002 + 45, 6);
  });
});
