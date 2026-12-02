// Parser family `codex-jsonl` — the `codex exec --json` JSONL dialect.
// Families are keyed by the harness YAML's `parser` field; the slug is bound
// at creation so events attribute to the harness that ran.
//
// Native shapes (verified against pinned-CLI live runs + the
// @openai/codex-sdk ThreadEvent/ThreadItem typings, which are versioned with
// the CLI):
//   { type: "thread.started", thread_id }
//   { type: "turn.started" }
//   { type: "item.started" | "item.updated" | "item.completed", item }
//     item: { id, type: "agent_message" | "reasoning" | "command_execution"
//             | "file_change" | "mcp_tool_call" | "web_search" | "todo_list"
//             | "error", ... }
//   { type: "turn.completed", usage: { input_tokens, cached_input_tokens,
//     output_tokens, reasoning_output_tokens } }
//   { type: "turn.failed", error: { message } }
//   { type: "error", message }   // includes TRANSIENT stream reconnects

import { z } from 'zod';

import {
  asNumber,
  asString,
  isRecord,
  BoundedIdLedger,
  LineReassembler,
  parseJsonLine,
} from '../jsonl';
import type { HarnessEvent, HarnessEventParser, HarnessSlug } from '../types';

/** Item types that render as a tool call in the timeline. */
const TOOL_ITEM_TYPES = new Set([
  'command_execution',
  'file_change',
  'mcp_tool_call',
  'web_search',
  'todo_list',
]);

/** Codex item type → the timeline tool name. Claude-style names where the
 * concept matches (the UI already renders those); MCP calls keep the
 * `mcp__<server>__<tool>` convention. */
function toolName(item: Record<string, unknown>): string {
  const type = asString(item.type);
  if (type === 'command_execution') return 'Bash';
  if (type === 'file_change') return 'Edit';
  if (type === 'web_search') return 'WebSearch';
  if (type === 'todo_list') return 'TodoWrite';
  if (type === 'mcp_tool_call') {
    const server = asString(item.server) ?? 'mcp';
    const tool = asString(item.tool) ?? '';
    return `mcp__${server}__${tool}`;
  }
  return type ?? '';
}

function toolInput(item: Record<string, unknown>): unknown {
  const type = asString(item.type);
  if (type === 'command_execution') return { command: item.command };
  if (type === 'file_change') return { changes: item.changes };
  if (type === 'web_search') return { query: item.query };
  if (type === 'todo_list') return { todos: item.items };
  if (type === 'mcp_tool_call') return item.arguments;
  return undefined;
}

function toolOutput(item: Record<string, unknown>): unknown {
  const type = asString(item.type);
  if (type === 'command_execution') {
    return {
      output: item.aggregated_output,
      ...(asNumber(item.exit_code) !== undefined && {
        exitCode: item.exit_code,
      }),
    };
  }
  if (type === 'file_change') return { changes: item.changes };
  if (type === 'mcp_tool_call') return item.error ?? item.result;
  return undefined;
}

const checkpointSchema = z.object({
  lines: z.string(),
  started: z.boolean(),
  sessionId: z.string().optional(),
  finalText: z.string().optional(),
  toolStarted: z.array(z.string()),
});

class CodexJsonlParser implements HarnessEventParser {
  private readonly lines = new LineReassembler();
  private started = false;
  private sessionId: string | undefined;
  private finalText: string | undefined;
  /** Item ids whose `tool-use` has been emitted (item.started dedup). */
  private readonly toolStarted = new BoundedIdLedger();

  constructor(private readonly slug: HarnessSlug) {}

  snapshot(): Record<string, unknown> {
    return {
      lines: this.lines.snapshot(),
      started: this.started,
      sessionId: this.sessionId,
      finalText: this.finalText,
      toolStarted: [...this.toolStarted],
    };
  }

  restore(value: unknown): void {
    const state = checkpointSchema.parse(value);
    this.lines.restore(state.lines);
    this.started = state.started;
    this.sessionId = state.sessionId;
    this.finalText = state.finalText;
    this.toolStarted.clear();
    for (const item of state.toolStarted) this.toolStarted.add(item);
  }

  feed(chunk: string): HarnessEvent[] {
    return this.lines.push(chunk).flatMap((line) => this.line(line));
  }

  end(): HarnessEvent[] {
    return this.lines.flush().flatMap((line) => this.line(line));
  }

  private maybeStart(ev: Record<string, unknown>): HarnessEvent[] {
    const sid = asString(ev.thread_id);
    if (sid) this.sessionId = sid;
    if (this.started) return [];
    this.started = true;
    const out: HarnessEvent = { type: 'turn-started', harness: this.slug };
    if (this.sessionId) out.sessionId = this.sessionId;
    return [out];
  }

  private item(
    phase: 'started' | 'updated' | 'completed',
    item: Record<string, unknown>,
  ): HarnessEvent[] {
    const type = asString(item.type);
    const id = asString(item.id);

    if (type === 'agent_message') {
      // Assistant text arrives as ONE completed block (no deltas in the exec
      // JSONL stream); updates carry partial text we would double-render, so
      // only the completed block is surfaced.
      if (phase !== 'completed') return [];
      const text = asString(item.text);
      if (!text) return [];
      this.finalText = text;
      return [{ type: 'text', text }];
    }

    if (type === 'error') {
      const message = asString(item.message);
      return message ? [{ type: 'error', message, raw: item }] : [];
    }

    if (type && id && TOOL_ITEM_TYPES.has(type)) {
      const events: HarnessEvent[] = [];
      if (!this.toolStarted.has(id)) {
        // Some item kinds surface only as item.completed (no started phase)
        // — synthesize the tool-use so the result always has its call.
        this.toolStarted.add(id);
        events.push({
          type: 'tool-use',
          toolUseId: id,
          toolName: toolName(item),
          input: toolInput(item),
        });
      }
      if (phase === 'completed') {
        const out: HarnessEvent = {
          type: 'tool-result',
          toolUseId: id,
          isError: asString(item.status) === 'failed',
        };
        const output = toolOutput(item);
        if (output !== undefined) out.output = output;
        events.push(out);
      }
      return events;
    }

    // reasoning summaries + unknown item kinds: forward-compat passthrough.
    return [{ type: 'raw', harness: this.slug, payload: item }];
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

    if (type === 'thread.started' || type === 'turn.started') {
      return this.maybeStart(ev);
    }

    const itemPhase =
      type === 'item.started'
        ? ('started' as const)
        : type === 'item.updated'
          ? ('updated' as const)
          : type === 'item.completed'
            ? ('completed' as const)
            : undefined;
    if (itemPhase) {
      const events = this.maybeStart(ev);
      if (isRecord(ev.item)) {
        events.push(...this.item(itemPhase, ev.item));
      }
      return events;
    }

    if (type === 'turn.completed') {
      const events = this.maybeStart(ev);
      const usage = isRecord(ev.usage) ? ev.usage : undefined;
      const inputTokens = asNumber(usage?.input_tokens) ?? 0;
      const outputTokens = asNumber(usage?.output_tokens) ?? 0;
      const cacheReadTokens = asNumber(usage?.cached_input_tokens) ?? 0;
      // Zero-token turns emit NO usage event — a zero row would only pollute
      // metering.
      if (inputTokens > 0 || outputTokens > 0) {
        events.push({
          type: 'usage',
          inputTokens,
          outputTokens,
          ...(cacheReadTokens > 0 && { cacheReadTokens }),
        });
      }
      const result: HarnessEvent = { type: 'turn-ended', status: 'completed' };
      if (this.sessionId) result.sessionId = this.sessionId;
      if (this.finalText) result.finalText = this.finalText;
      // Vendor-direct subscription turns have no gateway usage to book.
      // Codex's input total already includes cache reads.
      if (usage !== undefined) {
        result.usageTotals = { inputTokens, outputTokens };
      }
      events.push(result);
      return events;
    }

    if (type === 'turn.failed') {
      const events = this.maybeStart(ev);
      const failure = describeTurnFailure(
        isRecord(ev.error) ? asString(ev.error.message) : undefined,
      );
      events.push({ type: 'error', message: failure.message, raw: ev });
      const result: HarnessEvent = {
        type: 'turn-ended',
        status: 'error',
        isError: true,
      };
      if (this.sessionId) result.sessionId = this.sessionId;
      if (failure.apiErrorStatus !== undefined) {
        result.apiErrorStatus = failure.apiErrorStatus;
      }
      if (failure.providerErrorKind !== undefined) {
        result.providerErrorKind = failure.providerErrorKind;
      }
      events.push(result);
      return events;
    }

    if (type === 'error') {
      // TRANSIENT stream errors too ("Reconnecting... 1/5" while the CLI
      // retries — observed live); a terminal failure always follows as
      // turn.failed, so these pass through as raw rather than spamming the
      // timeline with error rows.
      return [{ type: 'raw', harness: this.slug, payload: ev }];
    }

    return [{ type: 'raw', harness: this.slug, payload: ev }];
  }
}

/**
 * What a failed turn says, in one line. Codex hands the gateway's refusal
 * back VERBATIM as the failure message — the whole JSON body
 * (`{"is_bifrost_error":…,"status_code":400,"error":{"message":"…"}}`), so
 * the run's reason read like a log dump and the kick could not tell a 400
 * (a transcript the provider refuses — start fresh) from a 429 (wait and
 * resume). Read the status and the provider's own sentence out of such a
 * body; any other message passes through as is (`Codex turn failed` when
 * the CLI gave none).
 */
export function describeTurnFailure(message: string | undefined): {
  message: string;
  apiErrorStatus?: number;
  providerErrorKind?: 'model_capacity' | 'usage_limit';
} {
  const text = message?.trim() ?? '';
  if (text === '') return { message: 'Codex turn failed' };
  // Pinned Codex 0.160.0: protocol/src/error.rs renders ServerOverloaded
  // with this exact sentence. exec's ThreadErrorEvent exports only message,
  // dropping codex_error_info; ServerOverloaded has no internal retry delay.
  // Match its terminal channel only, not assistant/tool text or an invented
  // HTTP 429. Unknown variants remain ordinary errors.
  if (text === 'Selected model is at capacity. Please try a different model.') {
    return { message: text, providerErrorKind: 'model_capacity' };
  }
  // Vendor errors do not carry the gateway's status_code envelope. Pinned
  // Codex 0.142.5 prints ordinary HTTP failures as `unexpected status NNN`;
  // a ChatGPT usage_limit_reached 429 instead becomes this exact prose prefix.
  // Recover the status from the CLI's error channel, never assistant text.
  // Codex also wraps an exhausted HTTP retry loop in this terminal envelope
  // (observed on 0.160.0). Preserve its 429 as capacity so the application
  // waits instead of immediately repeating the exhausted request loop, and
  // so a 503 (a gateway with no account free; sub2api answers "No available
  // accounts") and a 529 (an overloaded Anthropic) that Codex retried itself.
  const exhaustedStatus =
    /^exceeded retry limit, last status: ([45]\d{2})\b/i.exec(text)?.[1];
  const exhaustedAtCapacity =
    exhaustedStatus === '429' ||
    exhaustedStatus === '503' ||
    exhaustedStatus === '529';
  const httpStatus = /^unexpected status ([45]\d{2})\b/i.exec(text)?.[1];
  const nativeStatus =
    exhaustedStatus !== undefined
      ? Number(exhaustedStatus)
      : httpStatus !== undefined
        ? Number(httpStatus)
        : text.startsWith("You've hit your usage limit.")
          ? 429
          : undefined;
  const fallback = {
    message: text,
    ...(nativeStatus !== undefined ? { apiErrorStatus: nativeStatus } : {}),
    ...(exhaustedAtCapacity
      ? { providerErrorKind: 'model_capacity' as const }
      : text.startsWith("You've hit your usage limit.")
        ? // The ChatGPT plan's limit: another sign-in can take the run.
          { providerErrorKind: 'usage_limit' as const }
        : {}),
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
  if (!isRecord(body)) return fallback;
  const status =
    typeof body.status_code === 'number' && Number.isInteger(body.status_code)
      ? body.status_code
      : nativeStatus;
  const detail =
    (isRecord(body.error) ? asString(body.error.message) : undefined) ??
    asString(body.message);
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
    ...(exhaustedAtCapacity && status === Number(exhaustedStatus)
      ? { providerErrorKind: 'model_capacity' as const }
      : {}),
  };
}

export function createParser(slug: HarnessSlug): HarnessEventParser {
  return new CodexJsonlParser(slug);
}
