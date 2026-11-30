// pi-jsonl family tests. Parser expectations derive from the captured
// fixtures/pi/shell-turn.yml stream (two agent cycles: a tool call, then
// the closing text); the synthetic cases pin the auto-retry hold semantics
// the family documents. Exec construction is covered by the golden fixtures
// + interpreter tests, not here.

import { describe, expect, it } from 'vitest';

import { collectEvents, readFixture } from '../test-helpers';
import { createParser } from './pi-jsonl';

const SESSION = '0197f3c5-3f22-77e7-886f-2760868904b9';
const MODEL = 'openrouter/anthropic/claude-sonnet-4.6';

/** One NDJSON stream from event objects. */
function ndjson(lines: Array<Record<string, unknown>>): string {
  return `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`;
}

describe('pi-jsonl parser', () => {
  it('normalizes the shell-turn stream (per-cycle usage, summed totals)', () => {
    const events = collectEvents(
      createParser('pi'),
      readFixture('pi', 'shell-turn'),
    );
    expect(events).toEqual([
      { type: 'turn-started', harness: 'pi', sessionId: SESSION },
      // Cycle 1 ends in a toolUse stop: its assistant message_end carries
      // the cycle usage.
      { type: 'usage', inputTokens: 22, outputTokens: 9, model: MODEL },
      {
        type: 'tool-use',
        toolUseId: 'call_mock_1',
        toolName: 'bash',
        input: { command: 'echo hello' },
      },
      {
        type: 'tool-result',
        toolUseId: 'call_mock_1',
        isError: false,
        output: { content: [{ type: 'text', text: 'hello\n' }] },
      },
      { type: 'text-delta', text: 'Mock turn complete: ' },
      { type: 'text-delta', text: '2 + 2 = 4.' },
      { type: 'usage', inputTokens: 35, outputTokens: 13, model: MODEL },
      // agent_end on a clean cycle is terminal; totals sum BOTH cycles.
      {
        type: 'turn-ended',
        status: 'completed',
        sessionId: SESSION,
        finalText: 'Mock turn complete: 2 + 2 = 4.',
        usageTotals: { inputTokens: 57, outputTokens: 22 },
      },
    ]);
  });

  it('parses the shell-turn identically when fed in 7-byte chunks', () => {
    const text = readFixture('pi', 'shell-turn');
    expect(collectEvents(createParser('pi'), text, 7)).toEqual(
      collectEvents(createParser('pi'), text),
    );
  });

  it('holds an errored agent_end and finalizes it only at stream end', () => {
    const parser = createParser('pi');
    const mid = parser.feed(
      ndjson([
        { type: 'session', version: 3, id: 'pi-err' },
        {
          type: 'message_end',
          message: {
            role: 'assistant',
            content: [],
            stopReason: 'error',
            errorMessage: 'gateway dead',
            usage: { input: 0, output: 0 },
          },
        },
        { type: 'agent_end', messages: [] },
      ]),
    );
    // Nothing terminal yet — a retry cycle may still follow.
    expect(mid).toEqual([
      { type: 'turn-started', harness: 'pi', sessionId: 'pi-err' },
    ]);
    expect(parser.end()).toEqual([
      { type: 'error', message: 'gateway dead' },
      {
        type: 'turn-ended',
        status: 'error',
        sessionId: 'pi-err',
        isError: true,
      },
    ]);
  });

  it('completes normally when an auto-retry cycle succeeds', () => {
    const events = collectEvents(
      createParser('pi'),
      ndjson([
        { type: 'session', version: 3, id: 'pi-retry' },
        {
          type: 'message_end',
          message: {
            role: 'assistant',
            content: [],
            stopReason: 'error',
            errorMessage: 'first try failed',
            usage: { input: 0, output: 0 },
          },
        },
        { type: 'agent_end', messages: [] },
        { type: 'auto_retry_start', attempt: 1, maxAttempts: 3 },
        {
          type: 'message_end',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'done after retry' }],
            stopReason: 'stop',
            usage: { input: 12, output: 4 },
          },
        },
        { type: 'agent_end', messages: [] },
        { type: 'auto_retry_end', success: true, attempt: 1 },
      ]),
    );
    expect(events).toEqual([
      { type: 'turn-started', harness: 'pi', sessionId: 'pi-retry' },
      { type: 'usage', inputTokens: 12, outputTokens: 4 },
      {
        type: 'turn-ended',
        status: 'completed',
        sessionId: 'pi-retry',
        finalText: 'done after retry',
        usageTotals: { inputTokens: 12, outputTokens: 4 },
      },
    ]);
  });

  it("books every message's cache reads and writes in the turn's input", () => {
    // pi-ai's `input` is only the uncached remainder of each call.
    const events = collectEvents(
      createParser('pi'),
      ndjson([
        { type: 'session', version: 3, id: 'pi-cache' },
        {
          type: 'message_end',
          message: {
            role: 'assistant',
            content: [],
            stopReason: 'toolUse',
            usage: { input: 30, output: 5, cacheRead: 0, cacheWrite: 900 },
          },
        },
        {
          type: 'message_end',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'done' }],
            stopReason: 'stop',
            usage: { input: 40, output: 7, cacheRead: 900, cacheWrite: 60 },
          },
        },
        { type: 'agent_end', messages: [] },
      ]),
    );
    expect(events.at(-1)).toMatchObject({
      type: 'turn-ended',
      status: 'completed',
      usageTotals: { inputTokens: 30 + 900 + 40 + 900 + 60, outputTokens: 12 },
    });
  });

  it('finalizes as an error when the retry loop reports failure', () => {
    const events = collectEvents(
      createParser('pi'),
      ndjson([
        { type: 'session', version: 3, id: 'pi-dead' },
        {
          type: 'message_end',
          message: {
            role: 'assistant',
            content: [],
            stopReason: 'error',
            errorMessage: 'first failure',
            usage: { input: 0, output: 0 },
          },
        },
        { type: 'agent_end', messages: [] },
        { type: 'auto_retry_start', attempt: 1, maxAttempts: 2 },
        { type: 'auto_retry_end', success: false, finalError: 'still dead' },
      ]),
    );
    expect(events).toEqual([
      { type: 'turn-started', harness: 'pi', sessionId: 'pi-dead' },
      { type: 'error', message: 'still dead' },
      {
        type: 'turn-ended',
        status: 'error',
        sessionId: 'pi-dead',
        isError: true,
      },
    ]);
  });

  it('maps an aborted stop reason to the cancelled status', () => {
    const parser = createParser('pi');
    parser.feed(
      ndjson([
        { type: 'session', version: 3, id: 'pi-stop' },
        {
          type: 'message_end',
          message: {
            role: 'assistant',
            content: [],
            stopReason: 'aborted',
            usage: { input: 0, output: 0 },
          },
        },
        { type: 'agent_end', messages: [] },
      ]),
    );
    expect(parser.end()).toEqual([
      {
        type: 'turn-ended',
        status: 'cancelled',
        sessionId: 'pi-stop',
        isError: true,
      },
    ]);
  });

  it.each(['toolUse', 'stop', 'length'])(
    'does not invent a successful turn at EOF after a %s message',
    (stopReason) => {
      const parser = createParser('pi');
      const events = parser.feed(
        ndjson([
          { type: 'session', version: 3, id: 'pi-interrupted' },
          {
            type: 'message_end',
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: 'I will check this now.' }],
              stopReason,
              usage: { input: 12, output: 4 },
            },
          },
          ...(stopReason === 'toolUse'
            ? [
                {
                  type: 'tool_execution_start',
                  toolCallId: 'call-interrupted',
                  toolName: 'bash',
                  args: { command: 'sleep 60' },
                },
              ]
            : []),
        ]),
      );
      if (stopReason === 'toolUse') {
        expect(events).toContainEqual({
          type: 'tool-use',
          toolUseId: 'call-interrupted',
          toolName: 'bash',
          input: { command: 'sleep 60' },
        });
      }
      // A process may die after a model message but before its tools or the
      // agent loop finish. Only agent_end confirms successful completion;
      // leaving no result lets the shared host classify the exit as a crash.
      expect(parser.end()).toEqual([]);
      expect(events.some((event) => event.type === 'turn-ended')).toBe(false);
    },
  );

  /** A model call Pi gave up on: pi-ai renders the SDK's refusal as
   * `<status>: <body>` when the body is not in the message, else the
   * message itself (`503 No available accounts`). */
  const failedCall = (errorMessage: string) => ({
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [],
      stopReason: 'error',
      errorMessage,
      usage: { input: 0, output: 0 },
    },
  });

  it.each([
    ['503 No available accounts', 503],
    ['503: {"message":"No available accounts"}', 503],
    ['529 {"type":"error","error":{"type":"overloaded_error"}}', 529],
  ] as const)(
    'types a terminal %j as a model at capacity [TASK-R40]',
    (errorMessage, status) => {
      const events = collectEvents(
        createParser('pi'),
        ndjson([
          { type: 'session', version: 3, id: 'pi-held' },
          failedCall(errorMessage),
          { type: 'agent_end', messages: [] },
        ]),
      );
      expect(events).toEqual([
        { type: 'turn-started', harness: 'pi', sessionId: 'pi-held' },
        { type: 'error', message: errorMessage },
        {
          type: 'turn-ended',
          status: 'error',
          sessionId: 'pi-held',
          isError: true,
          apiErrorStatus: status,
          providerErrorKind: 'model_capacity',
        },
      ]);
    },
  );

  it('types a 503 its own retries gave up on as a model at capacity [TASK-R40]', () => {
    const events = collectEvents(
      createParser('pi'),
      ndjson([
        { type: 'session', version: 3, id: 'pi-retried' },
        failedCall('503 No available accounts'),
        { type: 'agent_end', messages: [] },
        { type: 'auto_retry_start', attempt: 1, maxAttempts: 3 },
        failedCall('503 No available accounts'),
        { type: 'agent_end', messages: [] },
        {
          type: 'auto_retry_end',
          success: false,
          attempt: 3,
          finalError: '503 No available accounts',
        },
      ]),
    );
    expect(events.at(-1)).toEqual({
      type: 'turn-ended',
      status: 'error',
      sessionId: 'pi-retried',
      isError: true,
      apiErrorStatus: 503,
      providerErrorKind: 'model_capacity',
    });
  });

  it('types a 429 as a model at capacity only once its own retries gave up [TASK-R40]', () => {
    // Pi retries a rate limit itself; a 429 it does not retry is a quota or
    // billing refusal (pi-ai's non-retryable limits), which waiting on the
    // model would not end.
    const retried = collectEvents(
      createParser('pi'),
      ndjson([
        { type: 'session', version: 3, id: 'pi-429' },
        failedCall('429 Too Many Requests'),
        { type: 'agent_end', messages: [] },
        { type: 'auto_retry_start', attempt: 1, maxAttempts: 3 },
        failedCall('429 Too Many Requests'),
        { type: 'agent_end', messages: [] },
        {
          type: 'auto_retry_end',
          success: false,
          attempt: 3,
          finalError: '429 Too Many Requests',
        },
      ]),
    );
    expect(retried.at(-1)).toMatchObject({
      apiErrorStatus: 429,
      providerErrorKind: 'model_capacity',
    });

    const quota = collectEvents(
      createParser('pi'),
      ndjson([
        { type: 'session', version: 3, id: 'pi-quota' },
        failedCall('429 You exceeded your current quota: insufficient_quota'),
        { type: 'agent_end', messages: [] },
      ]),
    );
    expect(quota.at(-1)).toEqual({
      type: 'turn-ended',
      status: 'error',
      sessionId: 'pi-quota',
      isError: true,
      apiErrorStatus: 429,
    });
  });

  it('never types a quota 429 that followed a retried 503 as a model at capacity [TASK-R40]', () => {
    // Pi ends the retry cycle without success on any error it stops at: a
    // quota refusal after a retried 503 is still the account's limit.
    const events = collectEvents(
      createParser('pi'),
      ndjson([
        { type: 'session', version: 3, id: 'pi-503-then-quota' },
        failedCall('503 No available accounts'),
        { type: 'agent_end', messages: [] },
        { type: 'auto_retry_start', attempt: 1, maxAttempts: 3 },
        failedCall('429 You exceeded your current quota: insufficient_quota'),
        { type: 'agent_end', messages: [] },
        {
          type: 'auto_retry_end',
          success: false,
          attempt: 1,
          finalError: '429 You exceeded your current quota: insufficient_quota',
        },
      ]),
    );
    expect(events.at(-1)).toEqual({
      type: 'turn-ended',
      status: 'error',
      sessionId: 'pi-503-then-quota',
      isError: true,
      apiErrorStatus: 429,
    });
  });

  it.each([
    '500 Internal server error',
    '502: {"message":"Bad Gateway"}',
    'gateway dead',
    'Provider finish_reason: network_error',
  ])(
    'calls no model at capacity for another refusal [TASK-R40]: %j',
    (errorMessage) => {
      const events = collectEvents(
        createParser('pi'),
        ndjson([
          { type: 'session', version: 3, id: 'pi-other' },
          failedCall(errorMessage),
          { type: 'agent_end', messages: [] },
        ]),
      );
      const ended = events.at(-1);
      expect(ended).toMatchObject({ type: 'turn-ended', status: 'error' });
      expect(ended).not.toHaveProperty('providerErrorKind');
    },
  );

  it('keeps an exhausted retry across a checkpoint', () => {
    const parser = createParser('pi');
    parser.feed(
      ndjson([
        { type: 'session', version: 3, id: 'pi-cp' },
        failedCall('429 Too Many Requests'),
        { type: 'agent_end', messages: [] },
        { type: 'auto_retry_start', attempt: 1, maxAttempts: 3 },
        failedCall('429 Too Many Requests'),
      ]),
    );
    const restored = createParser('pi');
    restored.restore(parser.snapshot());
    const events = [
      ...restored.feed(
        ndjson([
          { type: 'agent_end', messages: [] },
          { type: 'auto_retry_end', success: false, attempt: 3 },
        ]),
      ),
      ...restored.end(),
    ];
    expect(events.at(-1)).toMatchObject({
      apiErrorStatus: 429,
      providerErrorKind: 'model_capacity',
    });
  });

  it('restores a checkpoint an earlier image wrote', () => {
    const parser = createParser('pi');
    // The fields before retries were tracked: the restore reads them alone.
    parser.restore({
      lines: '',
      started: true,
      sessionId: 'pi-old',
      resultEmitted: false,
      lastText: '',
      lastStopReason: 'error',
      lastError: '503 No available accounts',
      totalInput: 0,
      totalOutput: 0,
    });
    expect(parser.end().at(-1)).toMatchObject({
      apiErrorStatus: 503,
      providerErrorKind: 'model_capacity',
    });
  });

  it('surfaces wrapper failures as an errored turn', () => {
    const events = collectEvents(
      createParser('pi'),
      ndjson([{ type: 'wrapper_error', message: 'staging failed' }]),
    );
    expect(events).toEqual([
      { type: 'turn-started', harness: 'pi' },
      {
        type: 'error',
        message: 'staging failed',
        raw: { type: 'wrapper_error', message: 'staging failed' },
      },
      { type: 'turn-ended', status: 'error', isError: true },
    ]);
  });

  it('consumes lifecycle noise silently and passes unknown events as raw', () => {
    const unknown = { type: 'novel_pi_event', w: 5 };
    const events = collectEvents(
      createParser('pi'),
      ndjson([
        { type: 'session', version: 3, id: 'pi-noise' },
        { type: 'agent_start' },
        { type: 'turn_start' },
        { type: 'message_start', message: { role: 'assistant' } },
        { type: 'tool_execution_update', toolCallId: 'c1' },
        unknown,
      ]),
    );
    expect(events).toEqual([
      { type: 'turn-started', harness: 'pi', sessionId: 'pi-noise' },
      { type: 'raw', harness: 'pi', payload: unknown },
    ]);
  });
});
