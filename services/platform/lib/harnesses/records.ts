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
 *    compactions included (verified on the pinned 2.1.285);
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
 * The filter runs IN the session (`sh`, over its exec channel): a transcript
 * can be far larger than a file read allows, and a device that runs the
 * machine's own harness may have no Node. It prints usage lines only — no
 * prompt, answer or tool output leaves the session.
 */

import { z } from 'zod/v4';

import { addTokenCounts, type TokenCounts } from '../shared/pricing/token-cost';
import type { ModelUsage } from '../shared/pricing/usage-report';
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
  parse(output: string, from: RecordsStart): HarnessRecords;
}

/** Where a read starts: where the last one of this conversation stopped, or
 * — for a conversation nobody has read before, but that is older than this
 * turn — how long ago the turn began, in milliseconds. Neither: everything
 * in it is this turn's. */
export interface RecordsStart {
  cursor?: string;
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
  /** Claude Code: how many `cost-state` lines had been read. */
  costs: z.number().int().nonnegative().optional(),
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
 * The instant after which a call is this turn's. A conversation read before
 * says so itself. One that is not, but is older than the turn, is cut where
 * the turn began BY THE SESSION'S CLOCK: a device's may be minutes off the
 * server's, so the script prints its own and the age of the turn is taken
 * from that.
 */
function floorOf(
  start: RecordsStart,
  cursor: Cursor | undefined,
  now: string | undefined,
): string {
  if (cursor !== undefined) return cursor.at;
  if (start.startedAgoMs === undefined || now === undefined) return '';
  const instant = Date.parse(now) - start.startedAgoMs;
  return Number.isFinite(instant) ? new Date(instant).toISOString() : '';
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
 * turns run: Tale's hooks need it. */
const CLAUDE_SCRIPT = `set -u
export LC_ALL=C
printf '{"now":"%s"}\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
for main in ${HOME}/.claude/projects/*/"$1".jsonl; do
  [ -f "$main" ] || continue
  { printf '%s\\n' "$main"; find "\${main%.jsonl}" -type f -name '*.jsonl' 2>/dev/null; } |
  while IFS= read -r file; do
    grep -a -e '"type":"assistant"' -e '"type":"cost-state"' "$file" | jq -Rrc --arg since "$2" '
      fromjson? |
      if .type == "cost-state" then {cost: .modelUsage}
      elif .type == "assistant" and .message.usage != null and .message.id != null
        and ($since == "" or .timestamp > $since)
      then {at: .timestamp, id: .message.id, model: .message.model,
            usage: (.message.usage | {input_tokens, output_tokens,
              cache_read_input_tokens, cache_creation_input_tokens,
              hour: .cache_creation.ephemeral_1h_input_tokens,
              thinking: .output_tokens_details.thinking_tokens})}
      else empty end'
  done
done
exit 0`;

interface ClaudeCall {
  model: string | undefined;
  counts: TokenCounts;
  at: string;
}

/** What the conversation had used by one `cost-state` line and not by an
 * earlier one, per model. */
function costSince(
  now: readonly ModelUsage[],
  before: readonly ModelUsage[],
): ModelUsage[] {
  return now.map((usage) => {
    const known = before.find((entry) => entry.model === usage.model);
    if (known === undefined) return usage;
    const less = (a = 0, b = 0) => Math.max(0, a - b);
    return {
      model: usage.model,
      inputTokens: less(usage.inputTokens, known.inputTokens),
      outputTokens: less(usage.outputTokens, known.outputTokens),
      ...shares(
        less(usage.cachedInputTokens, known.cachedInputTokens),
        less(usage.cacheWriteInputTokens, known.cacheWriteInputTokens),
        less(usage.reasoningTokens, known.reasoningTokens),
      ),
    };
  });
}

function parseClaude(output: string, from: RecordsStart): HarnessRecords {
  const lines = linesOf(output);
  const cursor = readCursor(from.cursor);
  const floor = floorOf(from, cursor, asString(lines[0]?.now));
  // One message is written once per content block, its counts growing with
  // the answer: the last line of an id is the final one.
  const messages = new Map<string, ClaudeCall>();
  const costs: ModelUsage[][] = [];
  /** `cost-state` lines written before this turn's first message. */
  let costsBefore: number | undefined;
  for (const line of lines) {
    if ('cost' in line) {
      costs.push(claudeModelUsage(line.cost));
      continue;
    }
    const at = asString(line.at);
    const id = asString(line.id);
    const usage = asRecord(line.usage);
    if (at === undefined || id === undefined || usage === undefined) continue;
    if (!isAfter(at, floor)) continue;
    costsBefore ??= costs.length;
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
  // What no message line shows — a compaction, a call of the CLI's own — is
  // in the running total its process left: this turn's part of it, less the
  // messages counted above.
  const before = cursor?.costs ?? costsBefore ?? 0;
  const total = costs.length > before ? costs.at(-1) : from.latestTotal;
  if (total !== undefined) {
    for (const used of costSince(total, costs[before - 1] ?? [])) {
      const seen = calls.sum(used.model);
      const [rest] = costSince([used], [{ ...seen, model: used.model }]);
      if (rest !== undefined) {
        const { model, ...counts } = rest;
        calls.add(model, counts);
      }
    }
  }
  return {
    models: calls.models(),
    cursor: JSON.stringify({ at, costs: costs.length } satisfies Cursor),
  };
}

// ------------------------------------------------------------------- Codex

/** `$1` is the thread. `last_token_usage` and `total_token_usage` are flat
 * objects, so a stream editor can lift them out: a machine with Codex may
 * have no jq. */
const CODEX_SCRIPT = `set -u
export LC_ALL=C
printf '{"now":"%s"}\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
find ${HOME}/.codex/sessions -type f -name 'rollout-*.jsonl' -exec grep -la -- "$1" {} + 2>/dev/null |
while IFS= read -r file; do
  printf '{"thread":true}\\n'
  sed -n \\
    -e 's/^{"timestamp":"\\([^"]*\\)".*"type":"token_count".*"total_token_usage":\\({[^}]*}\\).*"last_token_usage":\\({[^}]*}\\).*/{"at":"\\1","total":\\2,"last":\\3}/p' \\
    -e 's/.*"type":"turn_context".*"model":"\\([^"]*\\)".*/{"model":"\\1"}/p' "$file"
done
exit 0`;

function parseCodex(output: string, from: RecordsStart): HarnessRecords {
  const lines = linesOf(output);
  const floor = floorOf(from, readCursor(from.cursor), asString(lines[0]?.now));
  const calls = new ModelCalls();
  let at = floor;
  let model: string | undefined;
  let total: string | undefined;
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
printf '{"now":"%s"}\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
for main in ${HOME}/.gemini/tmp/*/chats/*.jsonl; do
  [ -f "$main" ] || continue
  head -n 1 "$main" | grep -qF -- "\\"sessionId\\":\\"$1\\"" || continue
  { printf '%s\\n' "$main"; find "$(dirname "$main")/$1" -type f -name '*.jsonl' 2>/dev/null; } |
  while IFS= read -r file; do
    grep -a '"tokens":{' "$file" | jq -Rrc --arg since "$2" '
      fromjson? | (.["$set"].messages // [.])[] |
      select(.type == "gemini" and .tokens != null and .id != null) |
      select($since == "" or .timestamp > $since) |
      {at: .timestamp, id, model, tokens}'
  done
done
exit 0`;

function parseGemini(output: string, from: RecordsStart): HarnessRecords {
  const lines = linesOf(output);
  const floor = floorOf(from, readCursor(from.cursor), asString(lines[0]?.now));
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
  parse: (output) => ({
    models: linesOf(output).flatMap((line) => hermesModelUsage(line.models)),
  }),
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
