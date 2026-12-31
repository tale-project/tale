// opencode-jsonl family tests. Parser expectations derive from the
// captured fixtures/opencode/ streams. Exec construction is covered by the
// golden fixtures + interpreter tests, not here.

import { describe, expect, it } from 'vitest';

import { collectEvents, readFixture } from '../test-helpers';
import { createParser } from './opencode-jsonl';

describe('opencode-jsonl parser', () => {
  it('normalizes the issue-to-pr stream (per-step usage, terminal stop)', () => {
    const events = collectEvents(
      createParser('opencode'),
      readFixture('opencode', 'issue-to-pr'),
    );
    expect(events).toEqual([
      { type: 'turn-started', harness: 'opencode', sessionId: 'ses_xyz' },
      { type: 'text', text: 'Implementing the fix.' },
      {
        type: 'tool-use',
        toolUseId: 'call_1',
        toolName: 'bash',
        input: { command: 'git checkout -b fix/issue-1' },
      },
      {
        type: 'tool-result',
        toolUseId: 'call_1',
        output: 'Switched to a new branch',
      },
      // The CLI may publish only the settled phase. Keep its input and
      // name so the transcript can render the result against its call.
      {
        type: 'tool-use',
        toolUseId: 'call_2',
        toolName: 'edit',
        input: { path: 'missing.ts' },
      },
      {
        type: 'tool-result',
        toolUseId: 'call_2',
        output: 'file not found',
        isError: true,
      },
      // Mid-run step_finish (reason tool-calls): usage only, no turn end.
      {
        type: 'usage',
        inputTokens: 900,
        outputTokens: 50,
        cacheReadTokens: 500,
        cacheWriteTokens: 0,
        costEstimateUsd: 0.0042,
      },
      { type: 'text', text: 'Opening the PR.' },
      {
        type: 'usage',
        inputTokens: 1100,
        outputTokens: 55,
        cacheReadTokens: 800,
        cacheWriteTokens: 0,
        costEstimateUsd: 0.0061,
      },
      {
        type: 'turn-ended',
        status: 'completed',
        sessionId: 'ses_xyz',
        finalText: 'Opening the PR.',
        // The turn is both steps, cache included: (900 + 500) + (1100 +
        // 800) in, (40 + 10 reasoning) + 55 out, 0.0042 + 0.0061 USD.
        usageTotals: {
          inputTokens: 3300,
          cachedInputTokens: 1300,
          outputTokens: 105,
          reasoningTokens: 10,
          costEstimateUsd: expect.closeTo(0.0103, 10),
        },
      },
    ]);
  });

  it('normalizes the simple-turn stream', () => {
    const events = collectEvents(
      createParser('opencode'),
      readFixture('opencode', 'simple-turn'),
    );
    expect(events).toEqual([
      {
        type: 'turn-started',
        harness: 'opencode',
        sessionId: 'ses_0c666f713ffeSANITIZED0001',
      },
      { type: 'text', text: 'Mock turn complete: 2 + 2 = 4.' },
      {
        type: 'usage',
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costEstimateUsd: 0,
      },
      {
        type: 'turn-ended',
        status: 'completed',
        sessionId: 'ses_0c666f713ffeSANITIZED0001',
        finalText: 'Mock turn complete: 2 + 2 = 4.',
        usageTotals: { inputTokens: 0, outputTokens: 0, costEstimateUsd: 0 },
      },
    ]);
  });

  it('preserves a real CLI tool call that arrives only after completion', () => {
    const events = collectEvents(
      createParser('opencode'),
      readFixture('opencode', 'completed-tool-turn'),
      7,
    );

    expect(
      events.filter(
        (event) => event.type === 'tool-use' || event.type === 'tool-result',
      ),
    ).toEqual([
      {
        type: 'tool-use',
        toolUseId: 'part-audit',
        toolName: 'bash',
        input: {
          command: 'printf TOOL_OK',
          description: 'Verify isolated shell tool',
        },
      },
      { type: 'tool-result', toolUseId: 'part-audit', output: 'TOOL_OK' },
    ]);
    expect(events.at(-1)).toMatchObject({
      type: 'turn-ended',
      status: 'completed',
      finalText: 'HARNESS_OK',
    });
  });

  it('keeps the CLI error text on a failed tool call', () => {
    // A real `read` of a missing file publishes state.error, not state.output.
    const events = collectEvents(
      createParser('opencode'),
      JSON.stringify({
        type: 'tool_use',
        part: {
          id: 'part-read',
          tool: 'read',
          state: {
            status: 'error',
            input: { filePath: '/agent/workspace/missing-audit-file' },
            error: 'File not found: /agent/workspace/missing-audit-file',
          },
        },
      }),
    );

    expect(events.at(-1)).toEqual({
      type: 'tool-result',
      toolUseId: 'part-read',
      isError: true,
      output: 'File not found: /agent/workspace/missing-audit-file',
    });
  });

  it.each([
    'issue-to-pr',
    'simple-turn',
    'compacted-turn',
    'overflow-compacted-turn',
    'refused-turn',
    'length-turn',
  ])('parses %s identically when fed in 7-byte chunks', (name) => {
    const text = readFixture('opencode', name);
    expect(collectEvents(createParser('opencode'), text, 7)).toEqual(
      collectEvents(createParser('opencode'), text),
    );
  });

  it('maps the error envelope and keeps id-less tool events as raw', () => {
    const noId = { type: 'tool_use', part: { tool: 'bash', state: {} } };
    const unknown = { type: 'novel_opencode_event', q: 4 };
    const text = `${[
      {
        type: 'error',
        error: { name: 'UnknownError', data: { message: 'provider down' } },
      },
      noId,
      unknown,
    ]
      .map((l) => JSON.stringify(l))
      .join('\n')}\n`;
    const events = collectEvents(createParser('opencode'), text);
    expect(events[0]).toMatchObject({
      type: 'error',
      message: 'provider down',
    });
    // The id-less tool event seeds the turn, then passes through raw.
    expect(events[1]).toEqual({ type: 'turn-started', harness: 'opencode' });
    expect(events[2]).toEqual({
      type: 'raw',
      harness: 'opencode',
      payload: noId,
    });
    expect(events[3]).toEqual({
      type: 'raw',
      harness: 'opencode',
      payload: unknown,
    });
  });

  it('ends the turn only when the stream ends', () => {
    const parser = createParser('opencode');
    const fed = parser.feed(`${readFixture('opencode', 'simple-turn')}\n`);
    expect(fed.some((event) => event.type === 'turn-ended')).toBe(false);
    expect(parser.end()).toEqual([
      {
        type: 'turn-ended',
        status: 'completed',
        sessionId: 'ses_0c666f713ffeSANITIZED0001',
        finalText: 'Mock turn complete: 2 + 2 = 4.',
        usageTotals: { inputTokens: 0, outputTokens: 0, costEstimateUsd: 0 },
      },
    ]);
  });

  it('keeps a compacted turn running past the summary that stops', () => {
    const events = collectEvents(
      createParser('opencode'),
      readFixture('opencode', 'compacted-turn'),
    );
    // One end, after the step that answers — not at the summary's stop.
    expect(events.filter((event) => event.type === 'turn-ended')).toEqual([
      {
        type: 'turn-ended',
        status: 'completed',
        sessionId: 'ses_compacted',
        finalText: 'LAB_FINAL_ANSWER',
        // All three model calls: the tool step, the summary, the answer.
        usageTotals: {
          inputTokens: 190_200,
          outputTokens: 70,
          costEstimateUsd: 0,
        },
      },
    ]);
    expect(events.at(-1)?.type).toBe('turn-ended');
    // The synthetic prompt that resumes the work is OpenCode's own, not
    // the agent's words.
    const texts = events.flatMap((event) =>
      event.type === 'text' ? [event.text] : [],
    );
    expect(texts).toEqual(['LAB_COMPACTION_SUMMARY', 'LAB_FINAL_ANSWER']);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'raw',
        payload: expect.objectContaining({
          part: expect.objectContaining({ synthetic: true }),
        }),
      }),
    );
  });

  it('never reports the summary a compacted turn went on from', () => {
    // The work after the summary ends in a step that writes no text.
    const lines = readFixture('opencode', 'compacted-turn').split('\n');
    const answer = lines.findIndex((line) =>
      line.includes('"LAB_FINAL_ANSWER"'),
    );
    const events = collectEvents(
      createParser('opencode'),
      lines.filter((_, index) => index !== answer).join('\n'),
    );
    const ended = events.at(-1);
    expect(ended).toMatchObject({ type: 'turn-ended', status: 'completed' });
    expect(ended).not.toHaveProperty('finalText');
  });

  it('keeps a turn running past a refusal OpenCode compacts away', () => {
    const events = collectEvents(
      createParser('opencode'),
      readFixture('opencode', 'overflow-compacted-turn'),
    );
    expect(events).toContainEqual({
      type: 'error',
      message: expect.stringContaining('maximum context length'),
      raw: expect.anything(),
    });
    expect(events.filter((event) => event.type === 'turn-ended')).toEqual([
      expect.objectContaining({
        status: 'completed',
        finalText: 'LAB_FINAL_ANSWER',
      }),
    ]);
    expect(events.at(-1)).not.toHaveProperty('isError');
  });

  it('ends a refused turn with the refusal and its status', () => {
    const events = collectEvents(
      createParser('opencode'),
      readFixture('opencode', 'refused-turn'),
    );
    expect(events).toEqual([
      {
        type: 'error',
        message: 'Budget exceeded for this key',
        raw: expect.anything(),
      },
      {
        type: 'turn-ended',
        status: 'error',
        isError: true,
        apiErrorStatus: 402,
      },
    ]);
  });

  it.each([429, 503, 529])(
    'waits on the model when OpenCode gives up on a %i',
    (status) => {
      const refusal = readFixture('opencode', 'refused-turn').replace(
        '"statusCode":402',
        `"statusCode":${status}`,
      );
      expect(collectEvents(createParser('opencode'), refusal).at(-1)).toEqual({
        type: 'turn-ended',
        status: 'error',
        isError: true,
        apiErrorStatus: status,
        providerErrorKind: 'model_capacity',
      });
    },
  );

  it('ends a turn whose answer reached the output limit as answered', () => {
    const events = collectEvents(
      createParser('opencode'),
      readFixture('opencode', 'length-turn'),
    );
    expect(events.at(-1)).toMatchObject({
      type: 'turn-ended',
      status: 'completed',
      finalText: 'LAB_TRUNCATED_ANSWER',
    });
  });

  it('keeps a held end across a checkpoint', () => {
    const lines = readFixture('opencode', 'compacted-turn').split('\n');
    // Up to and including the summary's stop, which a window may checkpoint
    // before the stream goes on.
    const summaryStop = lines.findIndex(
      (line) => line.includes('"step_finish"') && line.includes('"stop"'),
    );
    const first = createParser('opencode');
    first.feed(`${lines.slice(0, summaryStop + 1).join('\n')}\n`);
    const second = createParser('opencode');
    second.restore(JSON.parse(JSON.stringify(first.snapshot())));
    // The stream went on after the summary: its held end must not survive.
    const rest = [
      ...second.feed(`${lines.slice(summaryStop + 1).join('\n')}\n`),
      ...second.end(),
    ];
    expect(rest.filter((event) => event.type === 'turn-ended')).toEqual([
      expect.objectContaining({ finalText: 'LAB_FINAL_ANSWER' }),
    ]);

    // And a stop that IS the last event is still emitted after a restore.
    const held = createParser('opencode');
    held.feed(`${readFixture('opencode', 'simple-turn')}\n`);
    const restored = createParser('opencode');
    restored.restore(JSON.parse(JSON.stringify(held.snapshot())));
    expect(restored.end()).toEqual([
      expect.objectContaining({
        type: 'turn-ended',
        status: 'completed',
        finalText: 'Mock turn complete: 2 + 2 = 4.',
      }),
    ]);
  });
});
