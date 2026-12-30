/**
 * A harness's own record of its model calls, read from the files it keeps in
 * the session. A turn on a provider subscription, or on a device's own
 * sign-in, never passes Tale's gateway, so no meter of ours sees its calls —
 * and what a harness prints about them leaves things out: Claude Code's
 * result counts neither its subagents nor its compactions, Codex's prints the
 * thread's running total and never the threads it spawned, and a turn that was
 * stopped prints nothing at all. Each of these writes every call down as it
 * completes, with the vendor's own counts:
 *
 *  - Claude Code: the conversation's transcript and one file per subagent,
 *    a line per message with its final `usage`; and, as its process ends, a
 *    `cost-state` line with every call the conversation ever made per model,
 *    compactions included (verified on the pinned 2.1.285,
 *    {@link parseClaude});
 *  - Codex: a rollout file per thread, with a `token_count` event per call,
 *    and the spawned threads' files naming the thread they belong to (0.160.0);
 *  - Gemini CLI: a file per conversation and one per subagent, a line per
 *    message with its `tokens` (0.62.0). Its closing report holds the few
 *    calls no message shows as well, so the fuller of the two counts;
 *  - Hermes: a table of tokens per model in its state.db, which Tale's own
 *    wrapper reads (`tale-hermes-run --usage`, 0.19.0).
 *
 * The first three stay with the conversation, so each read says how far it
 * came (`cursor`) and the next turn's reads on from there: no call is counted
 * twice, and one a cancelled or crashed turn made is counted by whichever
 * turn reads next. The Hermes wrapper notes where each run began itself.
 *
 * A read that finds the conversation and no new call is an answer: the turn
 * made none. One that does not find the conversation is no answer (`null`).
 *
 * The filter runs IN the session (`sh`, over its exec channel): a transcript
 * can be far larger than a file read allows, and a device that runs the
 * machine's own harness may have no Node. It prints usage lines only — no
 * prompt, answer or tool output leaves the session.
 */

import { z } from 'zod/v4';

import { addTokenCounts, type TokenCounts } from '../shared/pricing/token-cost';
import {
  countsOf,
  mergeModels,
  modelKeyOf,
  modelUsageSchema,
  tokensIn,
  usageBeyond,
  type ModelUsage,
} from '../shared/pricing/usage-report';
import { asNumber, asRecord, asString } from './jsonl';
import { claudeModelUsage } from './parsers/claude-stream-json';

/** What one read of a harness's records found. */
export interface HarnessRecords {
  /** What the calls since the last read used, per model. */
  models: ModelUsage[];
  /** Hand this to the next read of the same conversation. A harness whose
   * records tell the runs apart themselves has none. */
  cursor?: string;
}

export interface HarnessRecordsReader {
  /** The command to run in the session for one conversation. */
  command(conversationId: string, from: RecordsStart): string[];
  /** `null` when the harness has no record of the conversation, or none that
   * can be read. */
  parse(output: string, from: RecordsStart): HarnessRecords | null;
}

/** Where a read starts. With neither a cursor nor a time, the conversation is
 * this turn's from its first call. */
export interface RecordsStart {
  /** Where the last read of this conversation stopped. */
  cursor?: string;
  /** How long ago, in milliseconds, the first turn began whose calls nobody
   * has counted: this one, or an earlier one that left no account. What is
   * older is not to be counted, unless a cursor says where to go on from. */
  startedAgoMs?: number;
  /** The conversation's total as the turn's last result gave it: stands in
   * for the total Claude Code writes as its process ends, when the process
   * was ended before it could. */
  latestTotal?: readonly ModelUsage[];
}

const HOME = '/agent/.runtime/home';

const cursorSchema = z.object({
  /** The latest call counted, by the session's own clock. */
  at: z.string(),
  /** Claude Code: the conversation's running total as far as it has been
   * counted. Left out where that is not known. */
  total: z.array(modelUsageSchema).optional(),
});
type Cursor = z.infer<typeof cursorSchema>;

function readCursor(text: string | undefined): Cursor | undefined {
  if (text === undefined) return undefined;
  try {
    return cursorSchema.parse(JSON.parse(text));
  } catch (error) {
    console.warn(
      '[harness-records] unreadable cursor, reading on time:',
      error,
    );
    return undefined;
  }
}

/** The output's lines as records; a line that is none is skipped. */
function linesOf(output: string): Record<string, unknown>[] {
  return output.split('\n').flatMap((line) => {
    if (line.trim() === '') return [];
    try {
      const record = asRecord(JSON.parse(line));
      return record === undefined ? [] : [record];
    } catch {
      console.warn('[harness-records] skipping an unreadable line', {
        length: line.length,
      });
      return [];
    }
  });
}

/**
 * When the turns to count began, BY THE SESSION'S CLOCK: a device's may be
 * minutes off the server's, so the script prints its own (epoch ms) and the
 * age of the turn is taken from that. It must never say a moment too early:
 * the turn before, counted already, may have ended just then. So a program
 * that knows whole seconds alone prints the last moment of the one it is.
 * Empty when the read was given no time.
 */
function startOf(from: RecordsStart, now: number | undefined): string {
  if (from.startedAgoMs === undefined || now === undefined) return '';
  return new Date(now - from.startedAgoMs).toISOString();
}

/** The instant after which a call is to be counted: the last one counted, or
 * where the turns to count began. */
function floorOf(
  from: RecordsStart,
  cursor: Cursor | undefined,
  now: number | undefined,
): string {
  return cursor !== undefined ? cursor.at : startOf(from, now);
}

/** Compares two ISO instants whatever their precision (`…:07Z` and
 * `…:07.147Z` do not sort as text). */
function isAfter(at: string, floor: string): boolean {
  if (floor === '') return true;
  return Date.parse(at) > Date.parse(floor);
}

function later(a: string, b: string): string {
  return a === '' || isAfter(b, a) ? b : a;
}

/** Collects calls per model, keeping each one so it can be priced alone. */
class ModelCalls {
  private readonly byModel = new Map<string | undefined, TokenCounts[]>();

  add(model: string | undefined, call: TokenCounts): void {
    if (call.inputTokens + call.outputTokens === 0) return;
    const calls = this.byModel.get(model);
    if (calls === undefined) this.byModel.set(model, [call]);
    else calls.push(call);
  }

  sum(model: string | undefined): TokenCounts {
    return (this.byModel.get(model) ?? []).reduce<TokenCounts>(addTokenCounts, {
      inputTokens: 0,
      outputTokens: 0,
    });
  }

  models(): ModelUsage[] {
    return [...this.byModel].map(([model, calls]) =>
      Object.assign(
        model !== undefined ? { model, calls } : { calls },
        this.sum(model),
      ),
    );
  }
}

const shares = (
  read: number | undefined,
  written: number | undefined,
  reasoning: number | undefined,
): Partial<TokenCounts> => ({
  ...(read ? { cachedInputTokens: read } : {}),
  ...(written ? { cacheWriteInputTokens: written } : {}),
  ...(reasoning ? { reasoningTokens: reasoning } : {}),
});

// ------------------------------------------------------------- Claude Code

/** `$1` is the conversation, `$2` the instant the last read came to, so a
 * long conversation prints only what is new. A subagent's file sits below a
 * folder named after the conversation. jq is there wherever Claude Code's
 * turns run: Tale's hooks need it. Without one, or with one that fails, the
 * program fails too: a list that is cut short would read as "no more calls". */
const CLAUDE_SCRIPT = `set -u
export LC_ALL=C
command -v jq >/dev/null || exit 3
jq -nc '{now: (now * 1000 | floor)}'
for main in ${HOME}/.claude/projects/*/"$1".jsonl; do
  [ -f "$main" ] || continue
  printf '{"conversation":true}\\n'
  { printf '%s\\n' "$main"; find "\${main%.jsonl}" -type f -name '*.jsonl' 2>/dev/null; } |
  while IFS= read -r file; do
    [ "$file" = "$main" ] || printf '{"agent":true}\\n'
    grep -a -e '"type":"assistant"' -e '"type":"cost-state"' "$file" | jq -Rrc --arg since "$2" '
      fromjson? |
      if .type == "cost-state" then {cost: .modelUsage, began: .startTime}
      elif .type == "assistant" and .message.usage != null and .message.id != null
        and ($since == "" or .timestamp > $since)
      then {at: .timestamp, id: .message.id, model: .message.model,
            usage: (.message.usage | {input_tokens, output_tokens,
              cache_read_input_tokens, cache_creation_input_tokens,
              hour: .cache_creation.ephemeral_1h_input_tokens,
              thinking: .output_tokens_details.thinking_tokens})}
      else empty end' || exit 4
  done || exit 4
done
exit 0`;

interface ClaudeCall {
  model: string | undefined;
  counts: TokenCounts;
  at: string;
}

/** A `cost-state` line: what the conversation had used when a process of it
 * ended, and since when that counts (epoch ms, by the session's clock). */
interface RunningTotal {
  models: ModelUsage[];
  began: number | undefined;
}

/**
 * Claude Code's messages, and what its running total holds beyond them.
 *
 * What no message line shows — a compaction, a call of the CLI's own — is
 * only in the total. A resumed process goes on with the last total in the
 * file, so it holds every turn before as well, and what is new in it is what
 * lies beyond the total the turn began with:
 *
 *  - nothing, where the total began to count with the turns read here;
 *  - what the last read had counted (`cursor.total`);
 *  - or the last total written before the first of these turns spoke, where
 *    that is less: a killed process wrote none, and the next one went on from
 *    the total before.
 *
 * Where none of them is known, the total is left alone: a compaction may then
 * go uncounted, but no turn is counted twice. The total lines cannot be
 * counted off instead, because the CLI rewrites a long transcript and keeps
 * only the last of them.
 */
function parseClaude(
  output: string,
  from: RecordsStart,
): HarnessRecords | null {
  const lines = linesOf(output);
  if (!lines.some((line) => line.conversation === true)) return null;
  const now = asNumber(lines[0]?.now);
  const cursor = readCursor(from.cursor);
  const floor = floorOf(from, cursor, now);
  const start = startOf(from, now);
  // One message is written once per content block, its counts growing with
  // the answer: the last line of an id is the final one.
  const messages = new Map<string, ClaudeCall>();
  let last: RunningTotal | undefined;
  let before: RunningTotal | undefined;
  let spoken = false;
  let ofAgent = false;
  for (const line of lines) {
    if (line.conversation === true || line.agent === true) {
      ofAgent = line.agent === true;
      continue;
    }
    if ('cost' in line) {
      last = {
        models: claudeModelUsage(line.cost),
        began: asNumber(line.began),
      };
      continue;
    }
    const at = asString(line.at);
    const id = asString(line.id);
    const usage = asRecord(line.usage);
    if (at === undefined || id === undefined || usage === undefined) continue;
    if (!spoken && !ofAgent && start !== '' && isAfter(at, start)) {
      spoken = true;
      before = last;
    }
    if (!isAfter(at, floor)) continue;
    const read = asNumber(usage.cache_read_input_tokens) ?? 0;
    const written = asNumber(usage.cache_creation_input_tokens) ?? 0;
    const hour = asNumber(usage.hour) ?? 0;
    const previous = messages.get(id);
    messages.set(id, {
      model: asString(line.model)?.replace(/\[[^\]]*\]$/, ''),
      at,
      counts: {
        inputTokens: (asNumber(usage.input_tokens) ?? 0) + read + written,
        outputTokens: Math.max(
          asNumber(usage.output_tokens) ?? 0,
          previous?.counts.outputTokens ?? 0,
        ),
        ...shares(read, written, asNumber(usage.thinking)),
        ...(hour > 0 ? { cacheWrite1hInputTokens: hour } : {}),
      },
    });
  }

  const calls = new ModelCalls();
  let at = floor;
  for (const message of messages.values()) {
    calls.add(message.model, message.counts);
    at = later(at, message.at);
  }

  const isNew =
    (cursor === undefined && from.startedAgoMs === undefined) ||
    (floor !== '' && (last?.began ?? 0) > Date.parse(floor));
  const base = isNew ? [] : least(cursor?.total, before?.models);
  const total = [last?.models ?? [], from.latestTotal ?? []].toSorted(
    (a, b) => tokensIn(b) - tokensIn(a),
  )[0];
  if (base !== undefined && total !== undefined) {
    const seen = calls.models();
    for (const rest of usageBeyond(total, [...base, ...seen])) {
      // Under the name its messages have, where the two spell it apart.
      const named = seen.find(
        (usage) => modelKeyOf(usage) === modelKeyOf(rest),
      );
      calls.add(named?.model ?? rest.model, countsOf(rest));
    }
  }
  const models = calls.models();
  return {
    models,
    cursor: JSON.stringify({
      at,
      ...(base !== undefined
        ? { total: mergeModels([...base, ...models]) }
        : {}),
    } satisfies Cursor),
  };
}

/** The account with the fewer tokens of the ones there are. */
function least(
  ...accounts: (ModelUsage[] | undefined)[]
): ModelUsage[] | undefined {
  return accounts
    .filter((models) => models !== undefined)
    .toSorted((a, b) => tokensIn(a) - tokensIn(b))[0];
}

// ------------------------------------------------------------------- Codex

/** `$1` is the thread. `last_token_usage` and `total_token_usage` are flat
 * objects, so a stream editor can lift them out: a machine with Codex may
 * have no jq, and its `date` may know whole seconds only ({@link startOf}). */
const CODEX_SCRIPT = `set -u
export LC_ALL=C
printf '{"now":%s999}\\n' "$(date +%s)"
find ${HOME}/.codex/sessions -type f -name 'rollout-*.jsonl' -exec grep -la -- "$1" {} + 2>/dev/null |
while IFS= read -r file; do
  printf '{"thread":true}\\n'
  sed -n \\
    -e 's/^{"timestamp":"\\([^"]*\\)".*"type":"token_count".*"total_token_usage":\\({[^}]*}\\).*"last_token_usage":\\({[^}]*}\\).*/{"at":"\\1","total":\\2,"last":\\3}/p' \\
    -e 's/.*"type":"turn_context".*"model":"\\([^"]*\\)".*/{"model":"\\1"}/p' "$file"
done
exit 0`;

function parseCodex(output: string, from: RecordsStart): HarnessRecords | null {
  const lines = linesOf(output);
  if (!lines.some((line) => line.thread === true)) return null;
  const floor = floorOf(from, readCursor(from.cursor), asNumber(lines[0]?.now));
  const calls = new ModelCalls();
  let at = floor;
  let model: string | undefined;
  let total: string | undefined;
  let counted = false;
  for (const line of lines) {
    if (line.thread === true) {
      model = undefined;
      total = undefined;
      continue;
    }
    if (line.model !== undefined) {
      model = asString(line.model);
      continue;
    }
    const instant = asString(line.at);
    const last = asRecord(line.last);
    if (instant === undefined || last === undefined) continue;
    counted = true;
    // The event also repeats when only the rate limits moved: the thread's
    // total then stands where it was.
    const now = JSON.stringify(line.total);
    const repeated = now === total;
    total = now;
    if (repeated || !isAfter(instant, floor)) continue;
    calls.add(model, {
      inputTokens: asNumber(last.input_tokens) ?? 0,
      outputTokens: asNumber(last.output_tokens) ?? 0,
      ...shares(
        asNumber(last.cached_input_tokens),
        asNumber(last.cache_write_input_tokens),
        asNumber(last.reasoning_output_tokens),
      ),
    });
    at = later(at, instant);
  }
  // A thread that says it used tokens and shows no call it ever made writes
  // them down in a way this does not know: a machine may run a later CLI.
  if (!counted && tokensIn(from.latestTotal ?? []) > 0) return null;
  return {
    models: calls.models(),
    cursor: JSON.stringify({ at } satisfies Cursor),
  };
}

// -------------------------------------------------------------- Gemini CLI

/** `$1` is the conversation, `$2` the instant the last read came to. The file
 * is named after the conversation's first eight characters alone, so its
 * first line decides; a subagent's file sits in a folder named after it. */
const GEMINI_SCRIPT = `set -u
export LC_ALL=C
command -v jq >/dev/null || exit 3
jq -nc '{now: (now * 1000 | floor)}'
for main in ${HOME}/.gemini/tmp/*/chats/*.jsonl; do
  [ -f "$main" ] || continue
  head -n 1 "$main" | grep -qF -- "\\"sessionId\\":\\"$1\\"" || continue
  printf '{"conversation":true}\\n'
  { printf '%s\\n' "$main"; find "$(dirname "$main")/$1" -type f -name '*.jsonl' 2>/dev/null; } |
  while IFS= read -r file; do
    grep -a '"tokens":{' "$file" | jq -Rrc --arg since "$2" '
      fromjson? | (.["$set"].messages // [.])[] |
      select(.type == "gemini" and .tokens != null and .id != null) |
      select($since == "" or .timestamp > $since) |
      {at: .timestamp, id, model, tokens}' || exit 4
  done || exit 4
done
exit 0`;

function parseGemini(
  output: string,
  from: RecordsStart,
): HarnessRecords | null {
  const lines = linesOf(output);
  if (!lines.some((line) => line.conversation === true)) return null;
  const floor = floorOf(from, readCursor(from.cursor), asNumber(lines[0]?.now));
  // A message is written again once its tools have answered: one id, one call.
  const messages = new Map<string, Record<string, unknown>>();
  for (const line of lines) {
    const at = asString(line.at);
    const id = asString(line.id);
    if (at !== undefined && id !== undefined && isAfter(at, floor)) {
      messages.set(id, line);
    }
  }
  const calls = new ModelCalls();
  let at = floor;
  for (const message of messages.values()) {
    const tokens = asRecord(message.tokens);
    const count = (name: string) => asNumber(tokens?.[name]) ?? 0;
    // `input` holds the cached share and `output` leaves the thinking out; a
    // tool's own prompt stands beside both.
    calls.add(asString(message.model), {
      inputTokens: count('input') + count('tool'),
      outputTokens: count('output') + count('thoughts'),
      ...shares(count('cached'), undefined, count('thoughts')),
    });
    at = later(at, asString(message.at) ?? at);
  }
  return {
    models: calls.models(),
    cursor: JSON.stringify({ at } satisfies Cursor),
  };
}

// ------------------------------------------------------------------ Hermes

/** One model's tokens as `tale-hermes-run` gives them, on its stream and to
 * whoever asks it later: `input` is the uncached remainder. */
export function hermesCounts(usage: Record<string, unknown>): TokenCounts {
  const count = (name: string) => asNumber(usage[name]) ?? 0;
  return {
    inputTokens: count('input') + count('cache_read') + count('cache_write'),
    outputTokens: count('output'),
    ...shares(count('cache_read'), count('cache_write'), count('reasoning')),
  };
}

/** The models of one run's usage, as the wrapper lists them. */
export function hermesModelUsage(models: unknown): ModelUsage[] {
  return (Array.isArray(models) ? models : []).flatMap((entry) => {
    const usage = asRecord(entry);
    if (usage === undefined) return [];
    const model = asString(usage.model);
    return [
      {
        ...(model !== undefined ? { model } : {}),
        ...hermesCounts(usage),
      },
    ];
  });
}

const HERMES: HarnessRecordsReader = {
  command: (conversationId, from) => [
    'tale-hermes-run',
    '--usage',
    conversationId,
    ...(from.startedAgoMs !== undefined
      ? ['--since-ms', String(Math.ceil(from.startedAgoMs))]
      : []),
  ],
  parse: (output) => {
    const lines = linesOf(output);
    return lines.length === 0
      ? null
      : { models: lines.flatMap((line) => hermesModelUsage(line.models)) };
  },
};

function inShell(script: string): HarnessRecordsReader['command'] {
  return (conversationId, from) => [
    'sh',
    '-c',
    script,
    'tale-usage',
    conversationId,
    readCursor(from.cursor)?.at ?? '',
  ];
}

const CLAUDE_CODE: HarnessRecordsReader = {
  command: inShell(CLAUDE_SCRIPT),
  parse: parseClaude,
};

/** The harnesses whose records are read, by slug. The others either serve
 * managed turns alone, which the gateway meters call by call, or keep no
 * record per call. */
export const HARNESS_RECORDS: Readonly<
  Partial<Record<string, HarnessRecordsReader>>
> = {
  'claude-code': CLAUDE_CODE,
  'claude-code-compact': CLAUDE_CODE,
  codex: { command: inShell(CODEX_SCRIPT), parse: parseCodex },
  gemini: { command: inShell(GEMINI_SCRIPT), parse: parseGemini },
  hermes: HERMES,
};
