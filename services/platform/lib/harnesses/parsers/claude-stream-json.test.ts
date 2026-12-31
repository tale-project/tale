// claude-stream-json family tests. Parser expectations are derived from the
// captured streams in fixtures/claude-code/ (issue-to-pr + subagent-turn use
// the Agent-SDK shapes; plan-mode-turn, empty-answer-turn, token-only-turn
// and thinking-only-turn are real pinned-CLI 2.1.173 captures); the
// stdin-dialect tests pin the steer payload builders the family also owns. Exec construction is covered by the golden fixtures +
// interpreter tests, not here.

import { describe, expect, it } from 'vitest';

import { collectEvents, readFixture } from '../test-helpers';
import { createParser } from './claude-stream-json';

describe('claude-stream-json parser', () => {
  const disabledSubscription =
    'Your organization has disabled Claude subscription access for Claude Code · Use an Anthropic API key instead, or ask your admin to enable access';

  it.each([
    [
      'the rate-limit event the CLI sends before it ends the turn',
      [
        {
          type: 'rate_limit_event',
          rate_limit_info: {
            status: 'allowed_warning',
            resetsAt: 1_900_000_000,
          },
        },
        {
          type: 'rate_limit_event',
          rate_limit_info: { status: 'rejected', resetsAt: 1_900_003_600 },
        },
        {
          type: 'result',
          subtype: 'success',
          is_error: true,
          api_error_status: 429,
          result: "You've hit your session limit · resets 3:45pm",
        },
      ],
      1_900_003_600_000,
    ],
    [
      'the documented result text alone',
      [
        {
          type: 'result',
          subtype: 'success',
          is_error: true,
          result: "You've hit your weekly limit · resets Mon 9:00am",
        },
      ],
      undefined,
    ],
    [
      "an older release's result with its reset",
      [
        {
          type: 'result',
          subtype: 'success',
          is_error: true,
          result: 'Claude AI usage limit reached|1900007200',
        },
      ],
      1_900_007_200_000,
    ],
  ])(
    'identifies the subscription usage limit from %s',
    (_what, lines, resetsAt) => {
      const events = collectEvents(
        createParser('claude-code'),
        lines.map((line) => JSON.stringify(line)).join('\n'),
      );
      const ended = events.find((event) => event.type === 'turn-ended');
      expect(ended).toMatchObject({
        type: 'turn-ended',
        isError: true,
        providerErrorKind: 'usage_limit',
      });
      expect(
        ended !== undefined && 'usageLimitResetsAtMs' in ended
          ? ended.usageLimitResetsAtMs
          : undefined,
      ).toBe(resetsAt);
    },
  );

  it('reads no usage limit from a quotation or a passing warning', () => {
    const events = collectEvents(
      createParser('claude-code'),
      [
        {
          type: 'rate_limit_event',
          rate_limit_info: { status: 'allowed_warning', resetsAt: 1 },
        },
        {
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: "The docs say: You've hit your session limit · resets 3pm",
        },
      ]
        .map((line) => JSON.stringify(line))
        .join('\n'),
    );
    const ended = events.find((event) => event.type === 'turn-ended');
    expect(ended).not.toHaveProperty('providerErrorKind');
  });

  it.each(['claude-code', 'claude-code-compact'] as const)(
    '%s identifies the terminal subscription-access refusal',
    (harness) => {
      const events = collectEvents(
        createParser(harness),
        [
          JSON.stringify({
            type: 'result',
            subtype: 'success',
            is_error: true,
            api_error_status: 403,
            result: disabledSubscription,
          }),
        ].join('\n'),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'turn-ended',
          isError: true,
          apiErrorStatus: 403,
          providerErrorKind: 'subscription_access_disabled',
        }),
      );
    },
  );

  it.each([
    { result: disabledSubscription, is_error: false, api_error_status: 403 },
    { result: disabledSubscription, is_error: true, api_error_status: 401 },
    { result: 'Forbidden', is_error: true, api_error_status: 403 },
    {
      result: `The provider said: ${disabledSubscription}`,
      is_error: true,
      api_error_status: 403,
    },
    { result: disabledSubscription, is_error: true, api_error_status: null },
  ])(
    'does not infer subscription access from other result envelopes: %j',
    (result) => {
      const events = collectEvents(
        createParser('claude-code'),
        JSON.stringify({
          type: 'result',
          subtype: 'success',
          ...result,
        }),
      );
      for (const event of events)
        expect(event).not.toHaveProperty('providerErrorKind');
    },
  );

  it('does not classify a Qwen terminal error as a Claude entitlement refusal', () => {
    const events = collectEvents(
      createParser('qwen-code'),
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: true,
        api_error_status: 403,
        result: disabledSubscription,
      }),
    );
    for (const event of events)
      expect(event).not.toHaveProperty('providerErrorKind');
  });

  /**
   * The result the pinned CLI (2.1.285) printed when a stand-in gateway
   * refused the turn with `status`: sub2api answers 503 "No available
   * accounts" when every account behind it is at its limit, Anthropic 529
   * "Overloaded".
   */
  const refusal = (status: number, words: string) => ({
    type: 'result',
    subtype: 'success',
    is_error: true,
    api_error_status: status,
    terminal_reason: 'api_error',
    result: `API Error: ${status} ${words}. This is a server-side issue, usually temporary — try again in a moment. If it persists, check your inference gateway (gateway.example.com).`,
  });

  it.each([
    ['claude-code', 503, 'No available accounts'],
    ['claude-code', 529, 'Overloaded'],
    ['claude-code-compact', 503, 'No available accounts'],
    ['claude-code-compact', 529, 'Overloaded'],
  ] as const)(
    '%s types the provider’s terminal %i as a model at capacity [TASK-R40]',
    (harness, status, words) => {
      const events = collectEvents(
        createParser(harness),
        JSON.stringify(refusal(status, words)),
      );
      expect(events).toEqual([
        {
          type: 'turn-ended',
          status: 'completed',
          finalText: refusal(status, words).result,
          isError: true,
          apiErrorStatus: status,
          providerErrorKind: 'model_capacity',
        },
      ]);
    },
  );

  it.each([
    // An account's own rate limit: the broker cools that account down.
    ['claude-code', refusal(429, 'Rate limited')],
    ['claude-code', refusal(500, 'Internal server error')],
    ['claude-code', refusal(502, 'Bad Gateway')],
    [
      'claude-code',
      { ...refusal(503, 'No available accounts'), is_error: false },
    ],
    ['claude-code', { ...refusal(529, 'Overloaded'), api_error_status: null }],
    // Qwen reports its provider errors in its own words (below).
    ['qwen-code', refusal(503, 'No available accounts')],
  ] as const)(
    '%s calls no model at capacity for another result envelope [TASK-R40]: %j',
    (harness, result) => {
      const events = collectEvents(
        createParser(harness),
        JSON.stringify(result),
      );
      for (const event of events)
        expect(event).not.toHaveProperty('providerErrorKind');
    },
  );

  /**
   * A retry the pinned CLI (2.1.285) printed when a stand-in gateway refused
   * the call with `status`: ten over about three minutes, waiting 0.5 s
   * doubling to about 40 s, before the result above ends the turn.
   */
  const retryLine = (status: unknown, delayMs: unknown) => ({
    type: 'system',
    subtype: 'api_retry',
    attempt: 1,
    max_retries: 10,
    retry_delay_ms: delayMs,
    error_status: status,
    error:
      status === 529
        ? 'overloaded'
        : status === 429
          ? 'rate_limit'
          : 'server_error',
    session_id: 'conv-refused',
  });

  it.each([
    ['claude-code', 503],
    ['claude-code', 529],
    ['claude-code-compact', 503],
    ['claude-code-compact', 529],
  ] as const)(
    '%s types a %i the CLI retries itself as the model still at capacity [TASK-R40]',
    (harness, status) => {
      const events = collectEvents(
        createParser(harness),
        JSON.stringify(retryLine(status, 566)),
      );
      expect(events).toEqual([
        {
          type: 'model-capacity-retry',
          apiErrorStatus: status,
          retryDelayMs: 566,
        },
      ]);
    },
  );

  it.each([undefined, null, -1, '566', 0])(
    'counts a retry wait it cannot read as none [TASK-R40]: %j',
    (delayMs) => {
      const events = collectEvents(
        createParser('claude-code'),
        JSON.stringify(retryLine(503, delayMs)),
      );
      expect(events).toEqual([
        { type: 'model-capacity-retry', apiErrorStatus: 503, retryDelayMs: 0 },
      ]);
    },
  );

  it.each([
    // An account's own rate limit, and other failures: no model at capacity.
    ['claude-code', retryLine(429, 566)],
    ['claude-code', retryLine(500, 566)],
    ['claude-code', retryLine(null, 566)],
    ['claude-code', retryLine('503', 566)],
    // Qwen reports its provider errors in its own words.
    ['qwen-code', retryLine(503, 566)],
  ] as const)(
    '%s passes any other retry through as raw [TASK-R40]: %j',
    (harness, line) => {
      expect(
        collectEvents(createParser(harness), JSON.stringify(line)),
      ).toEqual([{ type: 'raw', harness, payload: line }]);
    },
  );

  it('normalizes the issue-to-pr stream (usage deduped by message id)', () => {
    const events = collectEvents(
      createParser('claude-code'),
      readFixture('claude-code', 'issue-to-pr'),
    );
    expect(events).toEqual([
      {
        type: 'turn-started',
        harness: 'claude-code',
        sessionId: 'sess-abc',
        model: 'claude-sonnet-4-6',
      },
      { type: 'text-delta', text: 'Reading ' },
      { type: 'text-delta', text: 'the issue.' },
      { type: 'text', text: "I'll implement the fix." },
      {
        type: 'tool-use',
        toolUseId: 'tu_1',
        toolName: 'Bash',
        input: { command: 'git checkout -b fix/issue-1' },
      },
      {
        type: 'usage',
        model: 'claude-sonnet-4-6',
        inputTokens: 1200,
        outputTokens: 45,
        cacheReadTokens: 800,
        cacheWriteTokens: 0,
      },
      // Second assistant event repeats message id msg_1 — its usage is
      // deduped, only the tool_use block surfaces.
      {
        type: 'tool-use',
        toolUseId: 'tu_2',
        toolName: 'Read',
        input: { file_path: 'src/app.ts' },
      },
      {
        type: 'tool-result',
        toolUseId: 'tu_1',
        output: 'Switched to a new branch',
        isError: false,
      },
      {
        type: 'tool-use',
        toolUseId: 'tu_3',
        toolName: 'Bash',
        input: { command: 'gh pr create' },
      },
      {
        type: 'usage',
        model: 'claude-sonnet-4-6',
        inputTokens: 1500,
        outputTokens: 30,
        cacheReadTokens: 1200,
        cacheWriteTokens: 0,
      },
      {
        type: 'turn-ended',
        status: 'completed',
        sessionId: 'sess-abc',
        finalText: 'Opened PR https://github.com/org/repo/pull/7',
        durationMs: 42000,
        usageTotals: {
          inputTokens: 0,
          outputTokens: 0,
          costEstimateUsd: 0.0123,
        },
      },
    ]);
  });

  it('marks sub-agent events with the parent task tool_use id', () => {
    const events = collectEvents(
      createParser('claude-code'),
      readFixture('claude-code', 'subagent-turn'),
    );
    expect(events).toEqual([
      {
        type: 'turn-started',
        harness: 'claude-code',
        sessionId: 'sess-sub',
        model: 'claude-sonnet-4-6',
      },
      { type: 'text', text: "I'll launch a research sub-agent." },
      {
        type: 'tool-use',
        toolUseId: 'tu_task1',
        toolName: 'Task',
        input: {
          description: 'Research frameworks',
          prompt: 'Survey agent frameworks',
        },
      },
      {
        type: 'usage',
        model: 'claude-sonnet-4-6',
        inputTokens: 1000,
        outputTokens: 40,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      {
        type: 'text',
        text: 'Running 5 parallel searches now.',
        parentToolUseId: 'tu_task1',
      },
      {
        type: 'tool-use',
        toolUseId: 'tu_ws1',
        toolName: 'WebSearch',
        input: { query: 'agent frameworks 2026' },
        parentToolUseId: 'tu_task1',
      },
      {
        type: 'usage',
        model: 'claude-sonnet-4-6',
        inputTokens: 500,
        outputTokens: 20,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        parentToolUseId: 'tu_task1',
      },
      {
        type: 'tool-result',
        toolUseId: 'tu_ws1',
        output: 'Found: LangChain, CrewAI, AutoGen',
        isError: false,
        parentToolUseId: 'tu_task1',
      },
      {
        type: 'text',
        text: '## Frameworks Report\n\nLangChain leads adoption; CrewAI is fastest to prototype.',
        parentToolUseId: 'tu_task1',
      },
      {
        type: 'usage',
        model: 'claude-sonnet-4-6',
        inputTokens: 700,
        outputTokens: 120,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        parentToolUseId: 'tu_task1',
      },
      // The parent task settles as a MAIN-agent tool_result
      // (parent_tool_use_id null on the wire → no field).
      {
        type: 'tool-result',
        toolUseId: 'tu_task1',
        output:
          '## Frameworks Report\n\nLangChain leads adoption; CrewAI is fastest to prototype.',
        isError: false,
      },
      {
        type: 'text',
        text: "Done — the sub-agent's report is summarized above.",
      },
      {
        type: 'usage',
        model: 'claude-sonnet-4-6',
        inputTokens: 1800,
        outputTokens: 60,
        cacheReadTokens: 1000,
        cacheWriteTokens: 0,
      },
      {
        type: 'turn-ended',
        status: 'completed',
        sessionId: 'sess-sub',
        finalText: "Done — the sub-agent's report is summarized above.",
        durationMs: 30000,
        usageTotals: { inputTokens: 0, outputTokens: 0, costEstimateUsd: 0.02 },
      },
    ]);
  });

  it('normalizes the real plan-mode capture (top-level init model, denied ExitPlanMode)', () => {
    const events = collectEvents(
      createParser('claude-code'),
      readFixture('claude-code', 'plan-mode-turn'),
    );
    expect(events).toEqual([
      // The pinned CLI reports the model at the TOP level of init (no
      // `data` envelope) — it must still reach turn-started.
      {
        type: 'turn-started',
        harness: 'claude-code',
        sessionId: 'a452cac8-c9d7-43cd-867d-4fee432973a3',
        model: 'openrouter/anthropic/claude-haiku-4.5',
      },
      {
        type: 'tool-use',
        toolUseId: 'toolu_bdrk_01V5MDeaMj3L896kKRkWRetL',
        toolName: 'ExitPlanMode',
        input: {
          plan: expect.stringContaining('# Plan: Create hello.txt'),
          planFilePath:
            '/workspace/.home/.claude/plans/create-a-file-hello-txt-snazzy-gizmo.md',
        },
      },
      {
        type: 'usage',
        model: 'anthropic/claude-4.5-haiku-20251001',
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      // The plan-approval denial rides a tool_result with is_error true.
      {
        type: 'tool-result',
        toolUseId: 'toolu_bdrk_01V5MDeaMj3L896kKRkWRetL',
        output: 'Exit plan mode?',
        isError: true,
      },
      // The turn's own totals come from the result: the streamed assistant
      // event above carries only the call's opening stamp (0/0 here).
      {
        type: 'turn-ended',
        status: 'completed',
        sessionId: 'a452cac8-c9d7-43cd-867d-4fee432973a3',
        finalText: expect.stringContaining('Plan created.'),
        isError: false,
        durationMs: 14144,
        usageTotals: {
          inputTokens: 66200,
          outputTokens: 483,
          costEstimateUsd: 0.343075,
        },
        // `modelUsage`: the same call, under the id the CLI was started with.
        conversationUsage: [
          {
            model: 'openrouter/anthropic/claude-haiku-4.5',
            inputTokens: 66200,
            outputTokens: 483,
          },
        ],
      },
    ]);
  });

  it('normalizes a real empty answer: a clean end with nothing from the model', () => {
    const events = collectEvents(
      createParser('claude-code'),
      readFixture('claude-code', 'empty-answer-turn'),
    );
    expect(events).toEqual([
      {
        type: 'turn-started',
        harness: 'claude-code',
        sessionId: '1ada8c8a-113e-4b8b-b46c-b3a1c23c12c6',
        model: 'claude-sonnet-4-5',
      },
      {
        type: 'raw',
        harness: 'claude-code',
        payload: expect.objectContaining({ subtype: 'status' }),
      },
      // No text, no tool call, no usage event: the CLI wrote no assistant
      // message at all. An empty `result` sets no finalText.
      {
        type: 'turn-ended',
        status: 'completed',
        sessionId: '1ada8c8a-113e-4b8b-b46c-b3a1c23c12c6',
        isError: false,
        durationMs: 51,
        usageTotals: { inputTokens: 0, outputTokens: 0, costEstimateUsd: 0 },
      },
    ]);
  });

  it('counts the output tokens of an answer that shows nothing', () => {
    const events = collectEvents(
      createParser('claude-code'),
      readFixture('claude-code', 'token-only-turn'),
    );
    expect(events.at(-1)).toEqual({
      type: 'turn-ended',
      status: 'completed',
      sessionId: '30a5f2b2-9eb7-499d-8c79-f69732092059',
      isError: false,
      durationMs: 31,
      usageTotals: {
        inputTokens: 0,
        outputTokens: 1,
        costEstimateUsd: 0.000014999999999999999,
      },
      conversationUsage: [
        { model: 'claude-sonnet-4-5', inputTokens: 0, outputTokens: 1 },
      ],
    });
    expect(events.map((event) => event.type)).toEqual([
      'turn-started',
      'raw',
      'turn-ended',
    ]);
  });

  it('counts a reasoning-only answer from the result, not the streamed stamp', () => {
    const events = collectEvents(
      createParser('claude-code'),
      readFixture('claude-code', 'thinking-only-turn'),
    );
    expect(events).toEqual([
      {
        type: 'turn-started',
        harness: 'claude-code',
        sessionId: 'bfb0924a-8989-48f4-8ca9-8bab2d0290d9',
        model: 'claude-sonnet-4-5',
      },
      {
        type: 'raw',
        harness: 'claude-code',
        payload: expect.objectContaining({ subtype: 'status' }),
      },
      {
        type: 'raw',
        harness: 'claude-code',
        payload: expect.objectContaining({ subtype: 'thinking_tokens' }),
      },
      // The thinking block itself surfaces nothing; its message's usage is
      // the opening stamp, which says 0.
      {
        type: 'usage',
        model: 'claude-sonnet-4-5',
        inputTokens: 50,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      {
        type: 'turn-ended',
        status: 'completed',
        sessionId: 'bfb0924a-8989-48f4-8ca9-8bab2d0290d9',
        isError: false,
        durationMs: 53,
        usageTotals: {
          inputTokens: 50,
          outputTokens: 30,
          costEstimateUsd: 0.0006000000000000001,
        },
        conversationUsage: [
          { model: 'claude-sonnet-4-5', inputTokens: 50, outputTokens: 30 },
        ],
      },
    ]);
  });

  it.each([
    'issue-to-pr',
    'subagent-turn',
    'plan-mode-turn',
    'empty-answer-turn',
    'token-only-turn',
    'thinking-only-turn',
  ])('parses %s identically when fed in 7-byte chunks', (name) => {
    const text = readFixture('claude-code', name);
    expect(collectEvents(createParser('claude-code'), text, 7)).toEqual(
      collectEvents(createParser('claude-code'), text),
    );
  });

  it('classifies an API-errored result reported under subtype success', () => {
    // The CLI leaves subtype:'success' on a result that actually failed with
    // an API error — is_error + api_error_status carry the truth.
    const line = `${JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: true,
      api_error_status: 429,
      session_id: 'sess-err',
    })}\n`;
    expect(collectEvents(createParser('claude-code'), line)).toEqual([
      {
        type: 'turn-ended',
        status: 'completed',
        sessionId: 'sess-err',
        isError: true,
        apiErrorStatus: 429,
      },
    ]);
  });

  it('counts every input token of a claude-code turn once, with its cached and written shares', () => {
    // Anthropic's split: `input_tokens` is only the uncached remainder, so
    // cache reads and writes add up to the turn's input (a live Haiku turn
    // read 81 input tokens for 13 cents).
    const events = collectEvents(
      createParser('claude-code'),
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'Done.',
        usage: {
          input_tokens: 81,
          cache_read_input_tokens: 20_000,
          cache_creation_input_tokens: 90_000,
          cache_creation: { ephemeral_1h_input_tokens: 60_000 },
          output_tokens: 3_965,
          output_tokens_details: { thinking_tokens: 2_000 },
        },
      }),
    );
    expect(events.at(-1)).toMatchObject({
      type: 'turn-ended',
      usageTotals: {
        inputTokens: 110_081,
        cachedInputTokens: 20_000,
        cacheWriteInputTokens: 90_000,
        cacheWrite1hInputTokens: 60_000,
        outputTokens: 3_965,
        reasoningTokens: 2_000,
      },
    });
  });

  it('hands a qwen-code session’s running count on as the conversation’s, its cache reads a share of it', () => {
    const events = collectEvents(
      createParser('qwen-code'),
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'Done.',
        usage: {
          input_tokens: 86_141,
          cache_read_input_tokens: 40_000,
          output_tokens: 866,
        },
      }),
    );
    // A resumed session repeats what its earlier turns used, so the count
    // must never pass for the turn's own.
    expect(events.at(-1)).not.toHaveProperty('usageTotals');
    expect(events.at(-1)).toMatchObject({
      type: 'turn-ended',
      conversationUsage: [
        {
          inputTokens: 86_141,
          cachedInputTokens: 40_000,
          outputTokens: 866,
        },
      ],
    });
  });

  describe('a turn that ends in more than one result', () => {
    // A background agent that finishes after the first result starts the main
    // loop again: each result's `usage` counts its own calls alone.
    const result = (input: number, output: number, modelUsage: object) =>
      `${JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'Done.',
        usage: { input_tokens: input, output_tokens: output },
        modelUsage,
      })}\n`;
    const first = result(1_000, 100, {
      'claude-sonnet-5-5': { inputTokens: 1_000, outputTokens: 100 },
    });
    const second = result(1_500, 50, {
      'claude-sonnet-5-5': {
        inputTokens: 2_400,
        cacheReadInputTokens: 100,
        outputTokens: 150,
      },
      // The same model at the 1M window stands under a second name.
      'claude-sonnet-5-5[1m]': { inputTokens: 10, outputTokens: 1 },
      'claude-haiku-5-5': { inputTokens: 700, outputTokens: 70 },
      unused: { inputTokens: 0, outputTokens: 0 },
    });

    it('adds the results up, and reads the session’s models off the last', () => {
      const ends = collectEvents(
        createParser('claude-code'),
        first + second,
      ).filter((event) => event.type === 'turn-ended');
      expect(ends).toHaveLength(2);
      expect(ends[1]).toMatchObject({
        usageTotals: { inputTokens: 2_500, outputTokens: 150 },
        conversationUsage: [
          {
            model: 'claude-sonnet-5-5',
            inputTokens: 2_510,
            cachedInputTokens: 100,
            outputTokens: 151,
          },
          { model: 'claude-haiku-5-5', inputTokens: 700, outputTokens: 70 },
        ],
      });
    });

    it('keeps adding after a restore, and starts at nothing on a checkpoint that names no count', () => {
      const parser = createParser('claude-code');
      parser.feed(first);
      const state = parser.snapshot();

      const resumed = createParser('claude-code');
      resumed.restore(JSON.parse(JSON.stringify(state)));
      expect(resumed.feed(second).at(-1)).toMatchObject({
        usageTotals: { inputTokens: 2_500, outputTokens: 150 },
      });

      // Written by the release before this one, mid-turn.
      const { turn: _turn, ...older } = state;
      const upgraded = createParser('claude-code');
      upgraded.restore(older);
      expect(upgraded.feed(second).at(-1)).toMatchObject({
        usageTotals: { inputTokens: 1_500, outputTokens: 50 },
      });
    });
  });

  it('refuses the Qwen CLI authentication error reported as a successful zero-token reply', () => {
    // Pinned Qwen 0.23.3, real HTTP 401 against an isolated gateway:
    // the process exits 0 and both success flags are wrong.
    const text = readFixture('qwen-code', 'authentication-error-turn');
    const events = collectEvents(createParser('qwen-code'), text, 7);
    expect(events.at(-2)).toMatchObject({
      type: 'error',
      message: '401 Synthetic credential rejected',
    });
    expect(events.at(-1)).toMatchObject({
      type: 'turn-ended',
      status: 'error',
      isError: true,
      apiErrorStatus: 401,
    });
  });

  it.each(['claude-code', 'qwen-code'] as const)(
    'does not mistake a model-authored error quotation for a %s failure',
    (slug) => {
      const events = collectEvents(
        createParser(slug),
        JSON.stringify({
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: '[API Error: 401 Synthetic credential rejected]',
          usage: { input_tokens: 10, output_tokens: 9 },
        }),
      );
      expect(events.at(-1)).toMatchObject({
        type: 'turn-ended',
        status: 'completed',
        isError: false,
      });
    },
  );

  it('maps error_max_turns to the max-turns status', () => {
    const line = `${JSON.stringify({
      type: 'result',
      subtype: 'error_max_turns',
    })}\n`;
    expect(collectEvents(createParser('claude-code'), line)).toEqual([
      { type: 'turn-ended', status: 'max-turns' },
    ]);
  });

  it('balances the background-task ledger across all three system shapes', () => {
    const lines = [
      {
        type: 'system',
        subtype: 'task_started',
        task_id: 'bg1',
        description: 'dev server',
      },
      {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'bg1',
        status: 'completed',
      },
      // task_updated settles ONLY on a terminal patch status.
      {
        type: 'system',
        subtype: 'task_updated',
        task_id: 'bg2',
        patch: { status: 'running' },
      },
      {
        type: 'system',
        subtype: 'task_updated',
        task_id: 'bg2',
        patch: { status: 'killed' },
      },
    ]
      .map((l) => JSON.stringify(l))
      .join('\n');
    const events = collectEvents(createParser('claude-code'), `${lines}\n`);
    expect(events).toEqual([
      { type: 'task-started', taskId: 'bg1', description: 'dev server' },
      { type: 'task-settled', taskId: 'bg1', status: 'completed' },
      // The non-terminal patch surfaces as raw (observability), never as a
      // settle.
      {
        type: 'raw',
        harness: 'claude-code',
        payload: {
          type: 'system',
          subtype: 'task_updated',
          task_id: 'bg2',
          patch: { status: 'running' },
        },
      },
      { type: 'task-settled', taskId: 'bg2', status: 'killed' },
    ]);
  });

  it('surfaces a steer-hook injection and passes unknown events as raw', () => {
    const steer = {
      type: 'user',
      message: {
        content: [
          {
            type: 'text',
            text: 'Stop hook feedback:\n[TALE_STEER ids=m1,m2] The user sent…',
          },
        ],
      },
    };
    const unknown = { type: 'brand_new_event', payload: { x: 1 } };
    const apiRetry = { type: 'system', subtype: 'api_retry', attempt: 1 };
    const text = `${[steer, unknown, apiRetry]
      .map((l) => JSON.stringify(l))
      .join('\n')}\n`;
    expect(collectEvents(createParser('claude-code'), text)).toEqual([
      {
        type: 'steer-injected',
        messageIds: ['m1', 'm2'],
        text: 'Stop hook feedback:\n[TALE_STEER ids=m1,m2] The user sent…',
      },
      { type: 'raw', harness: 'claude-code', payload: unknown },
      { type: 'raw', harness: 'claude-code', payload: apiRetry },
    ]);
  });
});
