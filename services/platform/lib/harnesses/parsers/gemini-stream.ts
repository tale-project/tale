// Parser family `gemini-stream` — the Gemini CLI `--output-format
// stream-json` NDJSON dialect, shared by the gemini harness and by qwen-code
// (a gemini-cli fork emitting the same stream shapes). Families are keyed by
// the harness YAML's `parser` field; the slug is bound at creation so events
// attribute to the harness that ran.
//
// Native shapes (verified against the pinned CLI's output types + real
// captured runs; see fixtures/gemini/shell-turn.yml):
//   { type: "init", timestamp, session_id, model }
//   { type: "message", timestamp, role: "user"|"assistant", content, delta? }
//   { type: "tool_use", timestamp, tool_name, tool_id, parameters }
//   { type: "tool_result", timestamp, tool_id, status: "success"|"error",
//     output?, error?: { type, message } }
//   { type: "error", timestamp, severity: "warning"|"error", message }
//   { type: "result", timestamp, status: "success"|"error", error?,
//     stats?: { total_tokens, input_tokens, output_tokens, cached, input,
//               duration_ms, tool_calls, models } }

import { z } from 'zod';

import type { TokenCounts } from '../../shared/pricing/token-cost';
import {
  appendHarnessAnswer,
  asNumber,
  asString,
  isRecord,
  LineReassembler,
  parseJsonLine,
} from '../jsonl';
import type {
  HarnessEvent,
  HarnessEventParser,
  HarnessSlug,
  HarnessTurnStatus,
} from '../types';

/** The CLI's turn-cap error (FatalTurnLimitedError, exit code 53): "Reached
 * max session turns for this session. …". Deliberately narrow so a model
 * error mentioning "max_tokens" never reads as an exhausted loop. */
const MAX_TURNS_ERROR = /reached max session turns/i;

/** The sentence the CLI appends to a 429 and to nothing else
 * (`utils/errorParsing.ts` `getRateLimitMessage`, one variant per auth
 * type) — its only tell for a rate limit whose body it does not relay: the
 * SDK's retry path re-throws a bare message, so the `{"code":429}` body
 * that every other status keeps is gone by the time the result is written
 * (verified on the pinned 0.59.0). */
const RATE_LIMIT_PROSE =
  /Please wait and try again later\.|Possible quota limitations in place/;

/**
 * What a failed turn says, in one line, and the HTTP status behind it when
 * the CLI relays one. The CLI's `result.error.message` for a provider
 * refusal is `[API Error: {"error":{"code":400,"message":"…","status":"…"}}]`
 * — the gateway's whole JSON body inside the brackets — so the run's
 * reason read like a log dump and the kick could not tell a 400 (a
 * transcript the provider refuses — start fresh) from a 429 (wait and
 * resume) or a 401 on a brokered turn (the token rotated — vend again).
 * Read the provider's own sentence and the code out of such a body; a 429
 * is recognised by the prose the CLI adds; any other message passes
 * through as is.
 */
export function describeTurnFailure(message: string): {
  message: string;
  apiErrorStatus?: number;
} {
  const text = message.trim();
  const rateLimited = RATE_LIMIT_PROSE.test(text);
  const fallback = {
    message: text,
    ...(rateLimited ? { apiErrorStatus: 429 } : {}),
  };
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return fallback;
  let body: unknown;
  try {
    body = JSON.parse(text.slice(start, end + 1));
  } catch {
    return fallback;
  }
  if (!isRecord(body) || !isRecord(body.error)) return fallback;
  const code = body.error.code;
  const status =
    typeof code === 'number' &&
    Number.isInteger(code) &&
    code >= 400 &&
    code <= 599
      ? code
      : rateLimited
        ? 429
        : undefined;
  const detail = asString(body.error.message);
  if (detail === undefined && status === undefined) return fallback;
  const line =
    detail !== undefined
      ? status !== undefined
        ? `${detail} (API status ${status})`
        : detail
      : `The model request failed (API status ${status})`;
  return {
    message: line,
    ...(status !== undefined ? { apiErrorStatus: status } : {}),
  };
}

function mapRunStatus(
  status: string | undefined,
  error?: string,
): HarnessTurnStatus {
  if (status === 'success') return 'completed';
  if (error !== undefined && MAX_TURNS_ERROR.test(error)) return 'max-turns';
  return status ? 'error' : 'completed';
}

const checkpointSchema = z.object({
  lines: z.string(),
  started: z.boolean(),
  sessionId: z.string().optional(),
  assistantText: z.string(),
});

class GeminiStreamParser implements HarnessEventParser {
  private readonly lines = new LineReassembler();
  private started = false;
  private sessionId: string | undefined;
  /** Assistant text accumulated across the turn — the `result` event carries
   * no final text of its own, so the deltas ARE the reply. */
  private assistantText = '';

  constructor(private readonly slug: HarnessSlug) {}

  snapshot(): Record<string, unknown> {
    return {
      lines: this.lines.snapshot(),
      started: this.started,
      sessionId: this.sessionId,
      assistantText: this.assistantText,
    };
  }

  restore(value: unknown): void {
    const state = checkpointSchema.parse(value);
    this.lines.restore(state.lines);
    this.started = state.started;
    this.sessionId = state.sessionId;
    this.assistantText = appendHarnessAnswer('', state.assistantText);
  }

  feed(chunk: string): HarnessEvent[] {
    return this.lines.push(chunk).flatMap((line) => this.line(line));
  }

  end(): HarnessEvent[] {
    return this.lines.flush().flatMap((line) => this.line(line));
  }

  private maybeStart(ev: Record<string, unknown>): HarnessEvent[] {
    const sid = asString(ev.session_id);
    if (sid) this.sessionId = sid;
    if (this.started) return [];
    this.started = true;
    const out: HarnessEvent = { type: 'turn-started', harness: this.slug };
    if (this.sessionId) out.sessionId = this.sessionId;
    const model = asString(ev.model);
    if (model) out.model = model;
    return [out];
  }

  private line(line: string): HarnessEvent[] {
    const ev = parseJsonLine(line);
    if (!ev) {
      console.warn(`[${this.slug} parse] dropping unparseable line`, {
        len: line.length,
        head: line.slice(0, 120),
      });
      return [];
    }

    const type = asString(ev.type);

    if (type === 'init') {
      return this.maybeStart(ev);
    }

    if (type === 'message') {
      const events = this.maybeStart(ev);
      // The user message is the CLI echoing our own prompt back — not agent
      // output; emitting it would duplicate the user's bubble in the thread.
      if (asString(ev.role) !== 'assistant') return events;
      const text = asString(ev.content);
      if (text) {
        this.assistantText = appendHarnessAnswer(this.assistantText, text);
        events.push(
          ev.delta === true
            ? { type: 'text-delta', text }
            : { type: 'text', text },
        );
      }
      return events;
    }

    if (type === 'tool_use') {
      const events = this.maybeStart(ev);
      const toolUseId = asString(ev.tool_id);
      if (!toolUseId) {
        events.push({ type: 'raw', harness: this.slug, payload: ev });
        return events;
      }
      events.push({
        type: 'tool-use',
        toolUseId,
        toolName: asString(ev.tool_name) ?? '',
        input: ev.parameters,
      });
      return events;
    }

    if (type === 'tool_result') {
      const events = this.maybeStart(ev);
      const toolUseId = asString(ev.tool_id);
      if (!toolUseId) {
        events.push({ type: 'raw', harness: this.slug, payload: ev });
        return events;
      }
      const out: HarnessEvent = {
        type: 'tool-result',
        toolUseId,
        isError: asString(ev.status) === 'error',
      };
      const output =
        ev.output ??
        (isRecord(ev.error) ? asString(ev.error.message) : undefined);
      if (output !== undefined) out.output = output;
      events.push(out);
      return events;
    }

    if (type === 'error') {
      const events = this.maybeStart(ev);
      const message = asString(ev.message);
      if (message) events.push({ type: 'error', message, raw: ev });
      return events;
    }

    if (type === 'result') {
      const events = this.maybeStart(ev);
      const stats = isRecord(ev.stats) ? ev.stats : undefined;
      const totals = statsCounts(stats);
      // Zero-token runs emit NO usage event — a zero row would only pollute
      // metering (the gateway meters authoritatively either way).
      if (totals !== undefined) {
        events.push({
          type: 'usage',
          inputTokens: totals.inputTokens,
          outputTokens: totals.outputTokens,
          ...(totals.cachedInputTokens !== undefined
            ? { cacheReadTokens: totals.cachedInputTokens }
            : {}),
        });
      }
      const err = isRecord(ev.error) ? asString(ev.error.message) : undefined;
      const status = mapRunStatus(asString(ev.status), err);
      const result: HarnessEvent = { type: 'turn-ended', status };
      if (this.sessionId) result.sessionId = this.sessionId;
      if (this.assistantText) result.finalText = this.assistantText;
      const durationMs = asNumber(stats?.duration_ms);
      if (durationMs !== undefined) result.durationMs = durationMs;
      if (totals !== undefined) {
        const models = Object.entries(
          isRecord(stats?.models) ? stats.models : {},
        ).flatMap(([model, entry]) => {
          const counts = statsCounts(isRecord(entry) ? entry : undefined);
          return counts === undefined ? [] : [{ model, ...counts }];
        });
        result.usageTotals = {
          ...totals,
          ...(models.length > 0 ? { models } : {}),
        };
      }
      if (err) {
        result.isError = true;
        const failure = describeTurnFailure(err);
        if (failure.apiErrorStatus !== undefined) {
          result.apiErrorStatus = failure.apiErrorStatus;
        }
        events.push({ type: 'error', message: failure.message, raw: ev });
      }
      events.push(result);
      return events;
    }

    return [{ type: 'raw', harness: this.slug, payload: ev }];
  }
}

/**
 * The counts of one `stats` object, the run's or one model's; `undefined`
 * when nothing was used. The CLI's `output_tokens` is the visible answer
 * alone: what the model spent thinking is only in `total_tokens`, so the
 * output is the total less the input (0.62.0 reported 21 output tokens of a
 * 30-token answer, 9 of them thinking). What a search of Google's own read
 * for the model is in that total too, and nothing here tells it apart.
 */
function statsCounts(
  stats: Record<string, unknown> | undefined,
): TokenCounts | undefined {
  const inputTokens = asNumber(stats?.input_tokens) ?? 0;
  const answer = asNumber(stats?.output_tokens) ?? 0;
  const total = asNumber(stats?.total_tokens) ?? 0;
  const outputTokens = Math.max(answer, total - inputTokens);
  if (inputTokens + outputTokens === 0) return undefined;
  const cached = asNumber(stats?.cached) ?? 0;
  return {
    inputTokens,
    outputTokens,
    ...(cached > 0 ? { cachedInputTokens: cached } : {}),
    ...(outputTokens > answer
      ? { reasoningTokens: outputTokens - answer }
      : {}),
  };
}

export function createParser(slug: HarnessSlug): HarnessEventParser {
  return new GeminiStreamParser(slug);
}
