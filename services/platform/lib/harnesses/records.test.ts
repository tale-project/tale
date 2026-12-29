// What a harness's own records say it used. The fixtures are what the reader's
// program printed for real conversations of the pinned CLIs against a mock
// vendor whose n-th call counts 2^n times a base of 100 uncached, 1,000 read,
// 10 written and 10 output tokens: a call left out, or counted twice, shows in
// the sum. The programs themselves run here against files laid out as the CLIs
// lay theirs out; Hermes's is part of its wrapper
// (services/sandbox-runtime/daemon/src/tale-hermes-run.test.ts).

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { totalUsage } from '../shared/pricing/usage-report';
import {
  HARNESS_RECORDS,
  type HarnessRecords,
  type HarnessRecordsReader,
  type RecordsStart,
} from './records';
import { readFixture } from './test-helpers';

function readerOf(harness: string): HarnessRecordsReader {
  const reader = HARNESS_RECORDS[harness];
  if (reader === undefined) throw new Error(`no records reader: ${harness}`);
  return reader;
}

/** `calls` times the vendor's base counts. */
const used = (calls: number) => ({
  inputTokens: 1_110 * calls,
  outputTokens: 10 * calls,
  cachedInputTokens: 1_000 * calls,
  cacheWriteInputTokens: 10 * calls,
});

const sumOf = (records: HarnessRecords) => totalUsage(records);

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('Claude Code’s records', () => {
  const claude = readerOf('claude-code');
  const lines = readFixture('claude-code', 'records-subagent-resumed').split(
    '\n',
  );
  // The clock, the first turn's three calls and its total, and — last, from
  // a file of its own — the call of the agent it launched.
  const firstTurn = [...lines.slice(0, 5), lines.at(-1)].join('\n');

  it('counts a turn’s calls and the ones of the agents it launched', () => {
    const records = claude.parse(firstTurn, {});
    expect(sumOf(records)).toEqual(used(1 + 2 + 4 + 8));
    // Each call stands alone, so each is priced at its own prompt's length.
    expect(
      records.models
        .flatMap((model) => model.calls ?? [])
        .map((call) => call.inputTokens),
    ).toEqual([1_110, 4_440, 8_880, 2_220]);
    // The model without the window it ran at.
    expect(records.models.map((model) => model.model)).toEqual([
      'claude-sonnet-5-5',
    ]);
  });

  it('counts a resumed turn alone, from where the last read stopped', () => {
    const first = claude.parse(firstTurn, {});
    const second = claude.parse(lines.join('\n'), { cursor: first.cursor });
    expect(sumOf(second)).toEqual(used(1));
    // And nothing at all when no call was made since.
    const third = claude.parse(lines.join('\n'), { cursor: second.cursor });
    expect(third.models).toEqual([]);
    expect(third.cursor).toBe(second.cursor);
  });

  it('cuts a conversation nobody read before at the turn’s own start, by the session’s clock', () => {
    // The clock line says 18:11:16; the resumed turn's call was at 17:19:08.
    const now = JSON.parse(lines[0] ?? '').now;
    const startedAgoMs =
      Date.parse(now) - Date.parse('2026-12-29T17:19:07.800Z');
    expect(sumOf(claude.parse(lines.join('\n'), { startedAgoMs }))).toEqual(
      used(1),
    );
  });

  it('counts what no message shows — a compaction — out of the running total', () => {
    const records = claude.parse(
      readFixture('claude-code', 'records-compaction'),
      {},
    );
    // Calls 0 to 12, the compaction (2^11) among them; every message stands
    // there twice, and three of them once more in the compacted transcript.
    expect(sumOf(records)).toEqual({
      ...used(2 ** 13 - 1),
      cacheWrite1hInputTokens: 30_715,
    });
  });

  it('takes the last result’s total where the process ended before it wrote one', () => {
    const withoutTotal = readFixture('claude-code', 'records-compaction')
      .split('\n')
      .filter((line) => !line.includes('"cost"'))
      .join('\n');
    const latestTotal = [{ model: 'claude-sonnet-5-5', ...used(2 ** 13 - 1) }];
    expect(sumOf(claude.parse(withoutTotal, { latestTotal }))).toMatchObject(
      used(2 ** 13 - 1),
    );
    // Nothing said it: the messages alone, which lack the compaction.
    expect(sumOf(claude.parse(withoutTotal, {}))).toMatchObject(
      used(2 ** 13 - 1 - 2 ** 11),
    );
  });

  it('reads on time when a cursor is not one it knows, and skips a line that is none', () => {
    const records = claude.parse(`${firstTurn}\n{"cut sho`, {
      cursor: '12',
    });
    expect(sumOf(records)).toEqual(used(15));
  });

  it('serves the compact variant the same way', () => {
    expect(HARNESS_RECORDS['claude-code-compact']).toEqual(claude);
  });
});

describe('Codex’s records', () => {
  const codex = readerOf('codex');

  it('counts the threads a turn spawned with its own', () => {
    const records = codex.parse(readFixture('codex', 'records-subagent'), {});
    expect(sumOf(records)).toEqual({ ...used(7), reasoningTokens: 21 });
  });

  it('counts a resumed turn alone, not the thread’s running total', () => {
    const lines = readFixture('codex', 'records-resumed').split('\n');
    const first = codex.parse(lines.slice(0, 5).join('\n'), {});
    expect(sumOf(first)).toEqual({ ...used(3), reasoningTokens: 9 });
    const second = codex.parse(lines.join('\n'), { cursor: first.cursor });
    expect(sumOf(second)).toEqual({ ...used(1), reasoningTokens: 3 });
  });

  it('counts an event once that only repeats the total', () => {
    const lines = readFixture('codex', 'records-resumed').split('\n');
    const last = lines.at(-1) ?? '';
    // A moved rate limit prints the same counts once more, a little later.
    const repeated = last.replace('17:21:11.217Z', '17:21:11.900Z');
    expect(repeated).not.toBe(last);
    expect(sumOf(codex.parse([...lines, repeated].join('\n'), {}))).toEqual({
      ...used(4),
      reasoningTokens: 12,
    });
  });
});

describe('Gemini CLI’s records', () => {
  const gemini = readerOf('gemini');
  const lines = readFixture('gemini', 'records-stopped').split('\n');
  /** Gemini reports no tokens written to its cache. */
  const counted = (calls: number) => {
    const { cacheWriteInputTokens: _none, ...counts } = used(calls);
    return { ...counts, reasoningTokens: 3 * calls };
  };

  it('counts a stopped turn’s calls and the ones of the agent it invoked, each once', () => {
    const records = gemini.parse(lines.join('\n'), {});
    expect(sumOf(records)).toEqual(counted(1 + 2));
    expect(records.models).toMatchObject([
      { model: 'gemini-2.5-pro', calls: [{}, {}] },
    ]);
  });

  it('counts on from where the last read stopped', () => {
    const first = gemini.parse(lines.slice(0, 3).join('\n'), {});
    expect(sumOf(first)).toEqual(counted(1));
    const second = gemini.parse(lines.join('\n'), { cursor: first.cursor });
    expect(sumOf(second)).toEqual(counted(2));
  });
});

describe('Hermes’s records', () => {
  const hermes = readerOf('hermes');

  it('asks the wrapper what the conversation’s latest run used', () => {
    expect(hermes.command('20261229_194916_70df56', {})).toEqual([
      'tale-hermes-run',
      '--usage',
      '20261229_194916_70df56',
    ]);
    // Of a conversation older than the turn, only this turn's run may answer.
    expect(
      hermes.command('conv-1', { startedAgoMs: 90_000.4 }).slice(-2),
    ).toEqual(['--since-ms', '90001']);
    // What it printed for a real run of the pinned SDK (0.19.0) that was
    // stopped: its own call and the one of the subagent it had launched.
    const records = hermes.parse(
      '{"models": [{"model": "probe/probe-model", "input": 300, "cache_read": 3000, "cache_write": 30, "output": 30, "reasoning": 9}]}\n',
      {},
    );
    expect(sumOf(records)).toEqual({ ...used(3), reasoningTokens: 9 });
    // The wrapper tells the runs apart: no later read needs to be told where
    // this one came to.
    expect(records.cursor).toBeUndefined();
  });

  it('is no account when the wrapper has none', () => {
    expect(hermes.parse('', {}).models).toEqual([]);
    expect(hermes.parse('{"models": []}\n', {}).models).toEqual([]);
  });
});

/** The program as a device without containers runs it: the contract's root
 * replaced by the session's own directory. */
function run(
  harness: string,
  root: string,
  conversationId: string,
  from: RecordsStart,
): string {
  const [command, ...args] = readerOf(harness)
    .command(conversationId, from)
    .map((arg) => arg.replaceAll('/agent/', `${root}/`));
  if (command === undefined) throw new Error('no command');
  return execFileSync(command, args, { encoding: 'utf8' });
}

describe('the programs that read them', () => {
  let root: string;
  const write = (file: string, records: unknown[]) => {
    const target = path.join(root, '.runtime/home', file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(
      target,
      `${records.map((record) => JSON.stringify(record)).join('\n')}\n`,
    );
  };

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'tale-harness-records-'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const assistant = (id: string, timestamp: string, input: number) => ({
    type: 'assistant',
    timestamp,
    message: {
      id,
      model: 'claude-sonnet-5-5',
      content: [{ type: 'text', text: 'a private answer' }],
      usage: {
        input_tokens: input,
        output_tokens: 5,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 20,
        cache_creation: { ephemeral_1h_input_tokens: 20 },
        output_tokens_details: { thinking_tokens: 2 },
      },
    },
  });

  // jq runs wherever Claude Code's turns do; a developer's machine may lack it.
  const hasJq = spawnSync('jq', ['--version']).status === 0;

  it.skipIf(!hasJq)(
    'reads one Claude Code conversation with its agents’ files, and no word of it',
    () => {
      const project = '.claude/projects/-agent-workspace';
      write(`${project}/conv-1.jsonl`, [
        {
          type: 'user',
          message: { content: 'a private "type":"assistant" ask' },
        },
        assistant('msg_1', '2026-12-29T10:00:00.500Z', 100),
        assistant('msg_2', '2026-12-29T10:00:05.500Z', 200),
      ]);
      write(`${project}/conv-1/subagents/agent-a.jsonl`, [
        assistant('msg_3', '2026-12-29T10:00:03.500Z', 400),
      ]);
      write(`${project}/conv-2.jsonl`, [
        assistant('msg_9', '2026-12-29T10:00:06.500Z', 9_000),
      ]);

      const whole = run('claude-code', root, 'conv-1', {});
      expect(whole).not.toContain('private');
      const first = readerOf('claude-code').parse(whole, {});
      expect(first.models).toMatchObject([
        {
          model: 'claude-sonnet-5-5',
          inputTokens: 760,
          outputTokens: 15,
          cacheWriteInputTokens: 60,
          cacheWrite1hInputTokens: 60,
          reasoningTokens: 6,
        },
      ]);

      // The next turn prints only what came after.
      write(`${project}/conv-1/subagents/agent-b.jsonl`, [
        assistant('msg_4', '2026-12-29T10:07:00.000Z', 800),
      ]);
      const next = run('claude-code', root, 'conv-1', {
        cursor: first.cursor,
      });
      expect(
        next.split('\n').filter((line) => line.includes('msg_')),
      ).toHaveLength(1);
      expect(
        sumOf(readerOf('claude-code').parse(next, { cursor: first.cursor })),
      ).toMatchObject({ inputTokens: 820 });
    },
  );

  it('reads one Codex thread with the threads it spawned, and no word of them', () => {
    const count = (timestamp: string, input: number, total: number) => ({
      timestamp,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: total, output_tokens: 7 },
          last_token_usage: { input_tokens: input, output_tokens: 7 },
          model_context_window: 272_000,
        },
        rate_limits: { primary: { used_percent: 4 } },
      },
    });
    const day = '.codex/sessions/2026/12/29';
    write(`${day}/rollout-a.jsonl`, [
      { type: 'session_meta', payload: { id: 'thread-1' } },
      {
        type: 'turn_context',
        payload: { cwd: '/agent', model: 'gpt-5.6-sol' },
      },
      { type: 'response_item', payload: { text: 'a private answer' } },
      count('2026-12-29T10:00:00.500Z', 1_000, 1_000),
    ]);
    write(`${day}/rollout-b.jsonl`, [
      { type: 'session_meta', payload: { id: 'child', parent: 'thread-1' } },
      { type: 'turn_context', payload: { model: 'gpt-5.6-luna' } },
      count('2026-12-29T10:00:02.500Z', 300, 300),
    ]);
    write(`${day}/rollout-c.jsonl`, [
      { type: 'session_meta', payload: { id: 'another-thread' } },
      { type: 'turn_context', payload: { model: 'gpt-5.6-sol' } },
      count('2026-12-29T10:00:03.500Z', 50_000, 50_000),
    ]);

    const output = run('codex', root, 'thread-1', {});
    expect(output).not.toContain('private');
    const { models } = readerOf('codex').parse(output, {});
    expect(
      models
        .map(({ model, inputTokens }) => ({ model, inputTokens }))
        .toSorted((a, b) => b.inputTokens - a.inputTokens),
    ).toEqual([
      { model: 'gpt-5.6-sol', inputTokens: 1_000 },
      { model: 'gpt-5.6-luna', inputTokens: 300 },
    ]);
  });

  it.skipIf(!hasJq)(
    'reads one Gemini CLI conversation with its agents’ files, and no word of it',
    () => {
      const message = (id: string, second: number, input: number) => ({
        id,
        timestamp: `2026-12-29T10:00:0${second}.500Z`,
        type: 'gemini',
        content: 'a private answer',
        tokens: {
          input,
          output: 5,
          cached: 40,
          thoughts: 2,
          tool: 0,
          total: input + 7,
        },
        model: 'gemini-2.5-pro',
        toolCalls: [{ args: { text: 'a private "tokens":{ ask' } }],
      });
      const chats = '.gemini/tmp/workspace/chats';
      const mine = '55ba5bbf-0e76-4509-81a8-ed83c202d9e7';
      // Another conversation whose file is named alike: the name carries the
      // id's first eight characters only.
      const other = '55ba5bbf-ffff-4509-81a8-ed83c202d9e7';
      write(`${chats}/session-2026-12-29T10-00-55ba5bbf.jsonl`, [
        { sessionId: mine, kind: 'main' },
        { id: 'u1', type: 'user', content: [{ text: 'a private ask' }] },
        { ...message('m1', 1, 100), toolCalls: undefined },
        { $set: { lastUpdated: '2026-12-29T10:00:01.600Z' } },
        message('m1', 1, 100),
        // A rewritten history holds its messages whole.
        { $set: { messages: [message('m1', 1, 100), message('m2', 2, 200)] } },
      ]);
      write(`${chats}/${mine}/agent-a.jsonl`, [
        { sessionId: 'agent-a', kind: 'subagent' },
        message('m3', 3, 400),
      ]);
      write(`${chats}/session-2026-12-29T10-01-55ba5bbf.jsonl`, [
        { sessionId: other, kind: 'main' },
        message('m9', 4, 9_000),
      ]);

      const whole = run('gemini', root, mine, {});
      expect(whole).not.toContain('private');
      const first = readerOf('gemini').parse(whole, {});
      expect(first.models).toMatchObject([
        {
          model: 'gemini-2.5-pro',
          inputTokens: 700,
          outputTokens: 21,
          cachedInputTokens: 120,
          reasoningTokens: 6,
        },
      ]);

      write(`${chats}/${mine}/agent-b.jsonl`, [
        { sessionId: 'agent-b', kind: 'subagent' },
        message('m4', 5, 800),
      ]);
      const from = { cursor: first.cursor };
      const next = run('gemini', root, mine, from);
      expect(next.trim().split('\n')).toHaveLength(2);
      expect(sumOf(readerOf('gemini').parse(next, from))).toMatchObject({
        inputTokens: 800,
      });
    },
  );

  it('answers with the clock alone where the session keeps no records', () => {
    const readers = ['claude-code', 'codex', 'gemini'];
    for (const harness of hasJq ? readers : ['codex']) {
      const output = run(harness, root, 'conv-1', {});
      expect(readerOf(harness).parse(output, {}).models).toEqual([]);
    }
  });

  it('passes the conversation’s id as an argument, never as part of the program', () => {
    const [shell, flag, program, name, id] = readerOf('codex').command(
      '$(touch /tmp/x)',
      {},
    );
    expect([shell, flag, name, id]).toEqual([
      'sh',
      '-c',
      'tale-usage',
      '$(touch /tmp/x)',
    ]);
    expect(program).not.toContain('touch');
  });
});
