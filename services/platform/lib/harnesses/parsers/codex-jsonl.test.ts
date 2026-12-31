// codex-jsonl family tests. Parser expectations derive from the captured
// fixtures/codex/shell-turn.yml stream. Exec construction is covered by
// the golden fixtures + interpreter tests, not here.

import { describe, expect, it } from 'vitest';

import { collectEvents, readFixture } from '../test-helpers';
import { createParser, describeTurnFailure } from './codex-jsonl';

describe('codex-jsonl parser', () => {
  it('normalizes the shell-turn stream', () => {
    const events = collectEvents(
      createParser('codex'),
      readFixture('codex', 'shell-turn'),
    );
    expect(events).toEqual([
      {
        type: 'turn-started',
        harness: 'codex',
        sessionId: '019f3b0c-4531-7313-877c-fd1078c809a4',
      },
      {
        type: 'tool-use',
        toolUseId: 'item_0',
        toolName: 'Bash',
        input: { command: "/bin/bash -lc 'echo hello-from-codex'" },
      },
      {
        type: 'tool-result',
        toolUseId: 'item_0',
        isError: false,
        output: { output: 'hello-from-codex\n', exitCode: 0 },
      },
      { type: 'text', text: 'Done: printed hello-from-codex.' },
      {
        type: 'turn-ended',
        status: 'completed',
        sessionId: '019f3b0c-4531-7313-877c-fd1078c809a4',
        finalText: 'Done: printed hello-from-codex.',
        // The thread's count so far, a resumed one's earlier turns included:
        // never the turn's own. input_tokens already includes the cached ones.
        conversationUsage: [
          { inputTokens: 320, cachedInputTokens: 60, outputTokens: 37 },
        ],
      },
    ]);
  });

  it('reads the written and reasoned shares of a thread’s count', () => {
    const events = collectEvents(
      createParser('codex'),
      `${JSON.stringify({
        type: 'turn.completed',
        usage: {
          input_tokens: 4_000,
          cached_input_tokens: 300,
          cache_write_input_tokens: 30,
          output_tokens: 440,
          reasoning_output_tokens: 90,
        },
      })}\n`,
    );
    expect(events.at(-1)).toEqual({
      type: 'turn-ended',
      status: 'completed',
      conversationUsage: [
        {
          inputTokens: 4_000,
          cachedInputTokens: 300,
          cacheWriteInputTokens: 30,
          outputTokens: 440,
          reasoningTokens: 90,
        },
      ],
    });
  });

  it('parses the shell-turn identically when fed in 7-byte chunks', () => {
    const text = readFixture('codex', 'shell-turn');
    expect(collectEvents(createParser('codex'), text, 7)).toEqual(
      collectEvents(createParser('codex'), text),
    );
  });

  it('maps turn.failed to an error and an errored turn-ended', () => {
    const text = `${[
      { type: 'thread.started', thread_id: 'thr-1' },
      { type: 'turn.failed', error: { message: 'model exploded' } },
    ]
      .map((l) => JSON.stringify(l))
      .join('\n')}\n`;
    expect(collectEvents(createParser('codex'), text)).toEqual([
      { type: 'turn-started', harness: 'codex', sessionId: 'thr-1' },
      {
        type: 'error',
        message: 'model exploded',
        raw: { type: 'turn.failed', error: { message: 'model exploded' } },
      },
      {
        type: 'turn-ended',
        status: 'error',
        isError: true,
        sessionId: 'thr-1',
      },
    ]);
  });

  it('reads the provider status and sentence out of a gateway refusal', () => {
    // The pinned CLI hands the gateway's 400 body back verbatim as the
    // failure message (a Codex + DeepSeek tool loop, 2026-09-26).
    const body = JSON.stringify({
      is_bifrost_error: false,
      status_code: 400,
      error: {
        type: 'invalid_request_error',
        code: 'invalid_request_error',
        message:
          'The `reasoning_content` in the thinking mode must be passed back to the API. (request_id: afc488e0)',
      },
      extra_fields: {
        routing_info: { provider: 'org__deepseek__deepseek-flash' },
      },
    });
    const text = `${[
      { type: 'thread.started', thread_id: 'thr-1' },
      { type: 'error', message: body },
      { type: 'turn.failed', error: { message: body } },
    ]
      .map((l) => JSON.stringify(l))
      .join('\n')}\n`;
    const events = collectEvents(createParser('codex'), text);
    expect(events.filter((e) => e.type === 'error')).toEqual([
      {
        type: 'error',
        message:
          'The `reasoning_content` in the thinking mode must be passed back to the API. (request_id: afc488e0) (API status 400)',
        raw: { type: 'turn.failed', error: { message: body } },
      },
    ]);
    expect(events.at(-1)).toEqual({
      type: 'turn-ended',
      status: 'error',
      isError: true,
      sessionId: 'thr-1',
      apiErrorStatus: 400,
    });
  });

  it('describes a failure from whatever the CLI wrote', () => {
    expect(describeTurnFailure(undefined)).toEqual({
      message: 'Codex turn failed',
    });
    expect(
      describeTurnFailure('stream disconnected before completion'),
    ).toEqual({ message: 'stream disconnected before completion' });
    // A body wrapped in the CLI's own prose still yields its status.
    expect(
      describeTurnFailure(
        'unexpected status 429 Too Many Requests: {"status_code":429,"error":{"message":"rate limited"}}',
      ),
    ).toEqual({
      message: 'rate limited (API status 429)',
      apiErrorStatus: 429,
    });
    // A status without a sentence, and a sentence without a status.
    expect(describeTurnFailure('{"status_code":502}')).toEqual({
      message: 'The model request failed (API status 502)',
      apiErrorStatus: 502,
    });
    expect(describeTurnFailure('{"message":"upstream closed"}')).toEqual({
      message: 'upstream closed',
    });
    // Braces that are not a refusal body pass through untouched.
    expect(describeTurnFailure('bad config {model}')).toEqual({
      message: 'bad config {model}',
    });
  });

  it('reads the plan usage limit as a usage limit another sign-in can take', () => {
    const message =
      "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Jan 1st, 2100 1:00 AM.";
    expect(describeTurnFailure(message)).toEqual({
      message,
      apiErrorStatus: 429,
      providerErrorKind: 'usage_limit',
    });
  });

  it.each([
    ['unexpected status 429 Too Many Requests: retry later', 429],
    ['unexpected status 401 Unauthorized: invalid token', 401],
  ])(
    'preserves the pinned CLI vendor failure status: %s',
    (message, status) => {
      expect(describeTurnFailure(message)).toEqual({
        message,
        apiErrorStatus: status,
      });
      const events = collectEvents(
        createParser('codex'),
        `${JSON.stringify({ type: 'turn.failed', error: { message } })}\n`,
      );
      expect(events.at(-1)).toMatchObject({
        type: 'turn-ended',
        isError: true,
        apiErrorStatus: status,
      });
    },
  );

  it('preserves the status of the exhausted HTTP retry envelope', () => {
    const message =
      'exceeded retry limit, last status: 429 Too Many Requests, request id: req-1';
    expect(describeTurnFailure(message)).toEqual({
      message,
      apiErrorStatus: 429,
      providerErrorKind: 'model_capacity',
    });
    const events = collectEvents(
      createParser('codex'),
      `${JSON.stringify({ type: 'turn.failed', error: { message } })}\n`,
    );
    expect(events.at(-1)).toMatchObject({
      type: 'turn-ended',
      isError: true,
      apiErrorStatus: 429,
      providerErrorKind: 'model_capacity',
    });
    for (const other of [
      `Tool said: ${message}`,
      message.replace('429', '4290'),
      'exceeded retry limit, last status: 502 Bad Gateway',
    ]) {
      expect(describeTurnFailure(other)).not.toHaveProperty(
        'providerErrorKind',
      );
    }
  });

  it('classifies only the pinned terminal model-capacity sentence without inventing HTTP429', () => {
    const message =
      'Selected model is at capacity. Please try a different model.';
    const events = collectEvents(
      createParser('codex'),
      `${JSON.stringify({ type: 'turn.failed', error: { message } })}\n`,
    );
    expect(events.at(-1)).toMatchObject({
      type: 'turn-ended',
      isError: true,
      providerErrorKind: 'model_capacity',
    });
    expect(events.at(-1)).not.toHaveProperty('apiErrorStatus');
    for (const other of [
      message.toLowerCase(),
      `Tool said: ${message}`,
      `${message} (details)`,
    ]) {
      expect(describeTurnFailure(other)).not.toHaveProperty(
        'providerErrorKind',
      );
    }
    for (const event of [
      { type: 'error', message },
      {
        type: 'item.completed',
        item: { id: 'msg-1', type: 'agent_message', text: message },
      },
      {
        type: 'item.completed',
        item: {
          id: 'tool-1',
          type: 'command_execution',
          command: 'echo',
          aggregated_output: message,
          exit_code: 1,
          status: 'completed',
        },
      },
    ]) {
      expect(
        collectEvents(createParser('codex'), `${JSON.stringify(event)}\n`),
      ).not.toContainEqual(
        expect.objectContaining({ providerErrorKind: 'model_capacity' }),
      );
    }
  });

  it('does not turn incidental status numbers into a vendor error', () => {
    expect(describeTurnFailure('The tool exited with code 429')).toEqual({
      message: 'The tool exited with code 429',
    });
  });

  it('passes transient stream errors through as raw, never as error rows', () => {
    const line = { type: 'error', message: 'Reconnecting... 1/5' };
    expect(
      collectEvents(createParser('codex'), `${JSON.stringify(line)}\n`),
    ).toEqual([{ type: 'raw', harness: 'codex', payload: line }]);
  });

  it('synthesizes the tool-use for items that only ever complete', () => {
    const item = {
      id: 'item_9',
      type: 'mcp_tool_call',
      server: 'playwright',
      tool: 'browser_click',
      arguments: { ref: 'e1' },
      result: { ok: true },
      status: 'completed',
    };
    const text = `${[
      { type: 'thread.started', thread_id: 'thr-2' },
      { type: 'item.completed', item },
    ]
      .map((l) => JSON.stringify(l))
      .join('\n')}\n`;
    expect(collectEvents(createParser('codex'), text)).toEqual([
      { type: 'turn-started', harness: 'codex', sessionId: 'thr-2' },
      {
        type: 'tool-use',
        toolUseId: 'item_9',
        toolName: 'mcp__playwright__browser_click',
        input: { ref: 'e1' },
      },
      {
        type: 'tool-result',
        toolUseId: 'item_9',
        isError: false,
        output: { ok: true },
      },
    ]);
  });

  it('passes reasoning items and unknown event types through as raw', () => {
    const reasoning = {
      type: 'item.started',
      item: { id: 'item_3', type: 'reasoning', text: 'thinking…' },
    };
    const unknown = { type: 'brand.new', x: 1 };
    const text = `${[reasoning, unknown]
      .map((l) => JSON.stringify(l))
      .join('\n')}\n`;
    expect(collectEvents(createParser('codex'), text)).toEqual([
      // First item event also seeds the turn (no thread.started seen).
      { type: 'turn-started', harness: 'codex' },
      { type: 'raw', harness: 'codex', payload: reasoning.item },
      { type: 'raw', harness: 'codex', payload: unknown },
    ]);
  });
});
