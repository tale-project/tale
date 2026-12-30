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
  const none = { booked: [] };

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
          booked: [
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
        booked: [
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

  it('knows a model by the name the gateway’s log gave it [GOV-R27]', () => {
    // As a real turn of Claude Code on OpenRouter closed, and as the gateway
    // had logged it: the next turn, which the vendor refused, repeats it.
    const conversationUsage = [
      {
        model: 'openrouter/anthropic/claude-haiku-4.5',
        inputTokens: 66_200,
        outputTokens: 483,
      },
    ];
    const booked = [
      {
        models: [
          {
            provider: 'openrouter',
            model: 'anthropic/claude-haiku-4.5',
            inputTokens: 66_200,
            outputTokens: 483,
          },
        ],
      },
    ];
    const usageTotals = { inputTokens: 0, outputTokens: 0 };
    expect(
      streamUsage({ usageTotals, conversationUsage }, { booked }),
    ).toBeUndefined();
  });

  it('leaves the total alone where a turn before cannot say what it booked [GOV-R27]', () => {
    const conversationUsage = [
      { model: 'sonnet', inputTokens: 9_000, outputTokens: 900 },
    ];
    const usageTotals = { inputTokens: 880, outputTokens: 88 };
    expect(streamUsage({ conversationUsage }, {})).toBeUndefined();
    expect(streamUsage({ usageTotals, conversationUsage }, {})).toEqual({
      models: [usageTotals],
    });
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
          booked: [{ models: [{ inputTokens: 1_500, outputTokens: 150 }] }],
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
  const none = { booked: [] };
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

  it('goes by the stream where no records could be read', () => {
    const streamed = { conversationUsage: counted(9_990, 90).models };
    expect(unmeteredUsage(undefined, streamed, none)).toEqual(
      counted(9_990, 90),
    );
  });

  it('believes records that show no call, whatever total the turn closed with [GOV-R27]', () => {
    const nothing = { models: [] };
    const streamed = {
      usageTotals: { inputTokens: 0, outputTokens: 0 },
      conversationUsage: counted(9_990, 90).models,
    };
    expect(unmeteredUsage(nothing, streamed, none)).toEqual(nothing);
    expect(unmeteredUsage(nothing, streamed, {})).toEqual(nothing);
  });
});

describe('readEarlierTurns', () => {
  const TURN = {
    sessionId: 'pa-alice',
    execId: 'exec-3',
    conversationId: 'conv-1',
    startedAtMs: 3_000,
  };
  const used = (inputTokens: number) => ({
    models: [{ inputTokens, outputTokens: 1 }],
  });
  /** A subscription turn this release booked from its harness's records. */
  const earlier = (startedAtMs: number, overrides = {}) => ({
    known: true,
    followed: true,
    metered: false,
    settled: true,
    cursor: `read-${startedAtMs}`,
    report: used(startedAtMs),
    startedAtMs,
    ...overrides,
  });
  const read = (...rows: unknown[]) =>
    readEarlierTurns(vi.fn(async () => rows) as unknown as Sql, TURN);

  it('goes on from the last read of the conversation, less what each turn booked', async () => {
    await expect(read(earlier(2_000), earlier(1_000))).resolves.toEqual({
      cursor: 'read-2000',
      sinceMs: 3_000,
      booked: [used(2_000), used(1_000)],
    });
  });

  it.each([
    ['the gateway’s log', { metered: true }],
    [
      'the gateway’s log, once that names its calls',
      { metered: true, settled: false, report: null },
    ],
    ['its stream, because a read had failed', {}],
    ['the release before, or nobody', { followed: false, report: null }],
  ])(
    'never reads a turn again that was counted from %s [GOV-R27]',
    async (_source, counted) => {
      const turn = earlier(2_000, { cursor: null, ...counted });
      await expect(read(turn, earlier(1_000))).resolves.toMatchObject({
        sinceMs: 3_000,
      });
      await expect(read(turn, earlier(1_000))).resolves.not.toHaveProperty(
        'cursor',
      );
    },
  );

  it('counts a turn with this one that nobody could count', async () => {
    const uncounted = { cursor: null, report: null };
    await expect(
      read(earlier(2_000, uncounted), earlier(1_000)),
    ).resolves.toEqual({
      cursor: 'read-1000',
      sinceMs: 2_000,
      booked: [used(1_000)],
    });
    // It was the first: all of the conversation is still to be counted.
    await expect(read(earlier(2_000, uncounted))).resolves.toEqual({
      booked: [],
    });
  });

  it('sees that a later turn has counted this one’s calls with its own', async () => {
    const before = earlier(1_000);
    await expect(read(earlier(4_000), before)).resolves.toEqual({
      taken: true,
      cursor: 'read-1000',
      sinceMs: 3_000,
      // What a later turn booked is nothing to take off here.
      booked: [used(1_000)],
    });
    // One that is still running has counted nothing.
    await expect(
      read(
        earlier(4_000, { settled: false, cursor: null, report: null }),
        before,
      ),
    ).resolves.not.toHaveProperty('taken');
  });

  it.each([
    [
      'ran before this release',
      { followed: false, cursor: null, report: null },
    ],
    ['names no conversation', { known: false, followed: false, cursor: null }],
    ['is still to be booked', { settled: false, cursor: null, report: null }],
  ])('cannot say what a turn booked that %s', async (_why, turn) => {
    await expect(
      read(earlier(2_000, turn), earlier(1_000)),
    ).resolves.not.toHaveProperty('booked');
  });

  it('knows a new conversation, and asks nothing for a turn that never became one', async () => {
    await expect(read()).resolves.toEqual({ booked: [] });
    const query = vi.fn(async () => []);
    await expect(
      readEarlierTurns(query as unknown as Sql, {
        ...TURN,
        conversationId: null,
      }),
    ).resolves.toEqual({});
    expect(query).not.toHaveBeenCalled();
  });
});

describe('readTurnRecords', () => {
  const TURN = {
    sessionId: 'pa-alice',
    harness: 'claude-code',
    conversationId: 'conv-1',
  };

  it('reads a conversation from its start, or from where its last turn was counted', async () => {
    records.readHarnessRecords.mockResolvedValue({ models: [], cursor: 'c' });
    const fromOf = () => records.readHarnessRecords.mock.lastCall?.[0].from;

    await readTurnRecords(TURN, {}, {});
    expect(fromOf()).toEqual({});

    const sinceMs = Date.now() - 60_000;
    await readTurnRecords(TURN, { cursor: 'x', sinceMs }, {});
    expect(fromOf().cursor).toBe('x');
    expect(fromOf().startedAgoMs).toBeGreaterThanOrEqual(60_000);
    expect(fromOf().startedAgoMs).toBeLessThan(70_000);

    // Older than this turn, and counted by somebody else.
    await readTurnRecords(TURN, { sinceMs }, {});
    expect(fromOf()).toEqual({ startedAgoMs: expect.any(Number) });
  });

  it('hands on the total the turn’s last result gave', async () => {
    records.readHarnessRecords.mockResolvedValue(null);
    const conversationUsage = [{ inputTokens: 10, outputTokens: 1 }];
    await expect(
      readTurnRecords(TURN, {}, { conversationUsage }),
    ).resolves.toBeNull();
    expect(records.readHarnessRecords.mock.lastCall?.[0].from).toEqual({
      latestTotal: conversationUsage,
    });
  });

  it('reads nothing for a turn without a harness or a conversation', async () => {
    await expect(
      readTurnRecords({ ...TURN, harness: null }, {}, {}),
    ).resolves.toBeNull();
    await expect(
      readTurnRecords({ ...TURN, conversationId: null }, {}, {}),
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
