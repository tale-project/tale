// Parser family `opencode-jsonl` — the `opencode run --format json` JSONL
// dialect. Families are keyed by the harness YAML's `parser` field; the slug
// is bound at creation so events attribute to the harness that ran.
//
// Native shapes:
//   { type: "step_start", sessionID }
//   { type: "text", part: { text, synthetic? } }
//   { type: "tool_use", part: { tool, state: { status, input, output } } }
//   { type: "step_finish", part: { cost, tokens: { input, output, reasoning,
//        cache: { read, write } }, reason: "stop"|"length"|"tool-calls" },
//        sessionID }
//   { type: "error", error: { name, data: { message, statusCode? } } }
//
// The first event carrying a sessionID seeds `turn-started`, and the turn's
// accounting is the sum of every `step_finish` (one per model call).
//
// The turn ends where the stream does. A step that stops is not always the
// last: when OpenCode compacts a conversation, the summary is a step of its
// own that stops, then a synthetic part asks the model to go on and the work
// continues; a provider's refusal of a too-long request is an `error` that
// the same compaction follows. A refusal that does end the turn is an
// `error` with no step after it (OpenCode retries a 429 or 5xx itself
// first, about 75 s). So the parser HOLDS the end the stream last reported —
// the last stopping step's text, or the last error with its status — drops
// it when the stream goes on, and emits it at `end()`, once the process has
// exited. Ending the turn on the compaction's stop handed the summary over
// as the report and had the process reaped mid-work (observed on 1.18.34
// against a local stand-in for the chat API).

import { z } from 'zod';

import {
  addTokenCounts,
  type TokenCounts,
} from '../../shared/pricing/token-cost';
import { tokenCountsSchema } from '../../shared/pricing/usage-report';
import {
  asNumber,
  asRecord,
  asString,
  BoundedIdLedger,
  LineReassembler,
  parseJsonLine,
} from '../jsonl';
import type { HarnessEvent, HarnessEventParser, HarnessSlug } from '../types';

/** The end the stream last reported, held until it ends (see header). */
const heldEndSchema = z.union([
  z.object({ kind: z.literal('completed'), finalText: z.string().optional() }),
  z.object({
    kind: z.literal('error'),
    message: z.string(),
    apiErrorStatus: z.number().int().optional(),
    providerErrorKind: z.literal('model_capacity').optional(),
  }),
]);
type HeldEnd = z.infer<typeof heldEndSchema>;
type HeldError = Extract<HeldEnd, { kind: 'error' }>;

const checkpointSchema = z.object({
  lines: z.string(),
  started: z.boolean(),
  sessionId: z.string().optional(),
  lastText: z.string().optional(),
  toolStarted: z.array(z.string()),
  // The pair the previous image reads and writes mid-roll; `turn` has every
  // share of it.
  turnInput: z.number(),
  turnOutput: z.number(),
  turn: tokenCountsSchema.optional(),
  turnCostUsd: z.number().optional(),
  heldEnd: heldEndSchema.optional(),
});

/** The refusal a terminal `error` carries: the provider's sentence and HTTP
 * status. OpenCode retries a 429 and a 5xx itself before it gives up, so a
 * 429 here is one its own retries exhausted, which waits on the model like a
 * 503 or 529 at capacity (as Codex's exhausted 429 does). */
function heldError(error: Record<string, unknown> | undefined): HeldError {
  const data = asRecord(error?.data);
  const status = asNumber(data?.statusCode);
  const apiErrorStatus =
    status !== undefined && Number.isInteger(status) ? status : undefined;
  return {
    kind: 'error',
    message:
      asString(data?.message) ?? asString(error?.name) ?? 'opencode error',
    ...(apiErrorStatus !== undefined ? { apiErrorStatus } : {}),
    ...(apiErrorStatus === 429 ||
    apiErrorStatus === 503 ||
    apiErrorStatus === 529
      ? { providerErrorKind: 'model_capacity' as const }
      : {}),
  };
}

class OpenCodeJsonlParser implements HarnessEventParser {
  private readonly lines = new LineReassembler();
  private started = false;
  private sessionId: string | undefined;
  /** The most recent completed text part. The terminal step_finish carries
   * no text of its own, so the LAST text part IS the reply (the same
   * semantics as Codex's final agent_message). */
  private lastText: string | undefined;
  /** The CLI usually emits only a completed tool part; a running phase is
   * optional. Every result still needs one named call in the transcript. */
  private readonly toolStarted = new BoundedIdLedger();
  /** The turn's totals so far. Every step (one model call) finishes with
   * its own counts, so the turn's are their sum — the terminal step alone
   * is only the last call. */
  private turn: TokenCounts = { inputTokens: 0, outputTokens: 0 };
  private turnCostUsd: number | undefined;
  /** The end the stream last reported, emitted once it ends (see header). */
  private heldEnd: HeldEnd | undefined;

  constructor(private readonly slug: HarnessSlug) {}

  snapshot(): Record<string, unknown> {
    return {
      lines: this.lines.snapshot(),
      started: this.started,
      sessionId: this.sessionId,
      lastText: this.lastText,
      toolStarted: [...this.toolStarted],
      turnInput: this.turn.inputTokens,
      turnOutput: this.turn.outputTokens,
      turn: this.turn,
      turnCostUsd: this.turnCostUsd,
      heldEnd: this.heldEnd,
    };
  }

  restore(value: unknown): void {
    const state = checkpointSchema.parse(value);
    this.lines.restore(state.lines);
    this.started = state.started;
    this.sessionId = state.sessionId;
    this.lastText = state.lastText;
    this.toolStarted.clear();
    for (const item of state.toolStarted) this.toolStarted.add(item);
    this.turn = state.turn ?? {
      inputTokens: state.turnInput,
      outputTokens: state.turnOutput,
    };
    this.turnCostUsd = state.turnCostUsd;
    this.heldEnd = state.heldEnd;
  }

  feed(chunk: string): HarnessEvent[] {
    return this.lines.push(chunk).flatMap((line) => this.line(line));
  }

  end(): HarnessEvent[] {
    const events = this.lines.flush().flatMap((line) => this.line(line));
    const held = this.heldEnd;
    if (held === undefined) return events;
    this.heldEnd = undefined;
    const result: HarnessEvent = {
      type: 'turn-ended',
      status: held.kind === 'completed' ? 'completed' : 'error',
    };
    if (this.sessionId) result.sessionId = this.sessionId;
    if (held.kind === 'completed') {
      if (held.finalText) result.finalText = held.finalText;
    } else {
      result.isError = true;
      if (held.apiErrorStatus !== undefined) {
        result.apiErrorStatus = held.apiErrorStatus;
      }
      if (held.providerErrorKind !== undefined) {
        result.providerErrorKind = held.providerErrorKind;
      }
    }
    if (this.turnCostUsd !== undefined) {
      result.usageTotals = {
        ...this.turn,
        costEstimateUsd: this.turnCostUsd,
      };
    }
    events.push(result);
    return events;
  }

  private maybeStart(ev: Record<string, unknown>): HarnessEvent[] {
    const sid = asString(ev.sessionID);
    if (sid) this.sessionId = sid;
    if (this.started) return [];
    this.started = true;
    const out: HarnessEvent = { type: 'turn-started', harness: this.slug };
    if (this.sessionId) out.sessionId = this.sessionId;
    return [out];
  }

  private line(line: string): HarnessEvent[] {
    const ev = parseJsonLine(line);
    if (!ev) {
      // Drop a malformed/truncated line, but log it so a real truncation
      // (e.g. the process died mid-record) isn't silently lost.
      console.warn(`[${this.slug} parse] dropping unparseable line`, {
        len: line.length,
        head: line.slice(0, 120),
      });
      return [];
    }
    const type = asString(ev.type);
    const part = asRecord(ev.part);

    if (type === 'step_start') {
      this.heldEnd = undefined;
      return this.maybeStart(ev);
    }

    if (type === 'text') {
      const events = this.maybeStart(ev);
      // A synthetic part is OpenCode's own words to the model, not the
      // agent's. After a step that stopped, it is the prompt that resumes a
      // compacted conversation, and that step's text was the summary
      // OpenCode wrote for itself to go on from — never the turn's report.
      if (part?.synthetic === true) {
        if (this.heldEnd?.kind === 'completed') this.lastText = undefined;
        this.heldEnd = undefined;
        events.push({ type: 'raw', harness: this.slug, payload: ev });
        return events;
      }
      this.heldEnd = undefined;
      const text = asString(part?.text);
      if (text) {
        this.lastText = text;
        events.push({ type: 'text', text });
      }
      return events;
    }

    if (type === 'tool_use') {
      const events = this.maybeStart(ev);
      this.heldEnd = undefined;
      const state = asRecord(part?.state);
      const status = asString(state?.status);
      const toolUseId = asString(part?.id) ?? asString(part?.callID);
      if (!toolUseId) {
        // No correlation id — emitting a normalized tool-use/tool-result
        // with an empty id would corrupt downstream pairing. Forward
        // verbatim instead so nothing is silently dropped.
        events.push({ type: 'raw', harness: this.slug, payload: ev });
        return events;
      }
      if (!this.toolStarted.has(toolUseId)) {
        this.toolStarted.add(toolUseId);
        events.push({
          type: 'tool-use',
          toolUseId,
          toolName: asString(part?.tool) ?? '',
          input: state?.input,
        });
      }
      if (status === 'completed' || status === 'error') {
        const out: HarnessEvent = { type: 'tool-result', toolUseId };
        const output = state?.output ?? state?.error;
        if (output !== undefined) out.output = output;
        if (status === 'error') out.isError = true;
        events.push(out);
      }
      return events;
    }

    if (type === 'step_finish') {
      const events = this.maybeStart(ev);
      const tokens = asRecord(part?.tokens);
      const cache = asRecord(tokens?.cache);
      const costUsd = typeof part?.cost === 'number' ? part.cost : undefined;
      const inputTokens = asNumber(tokens?.input) ?? 0;
      const cacheReadTokens = asNumber(cache?.read) ?? 0;
      const cacheWriteTokens = asNumber(cache?.write) ?? 0;
      // Reasoning tokens are billed output — fold them in.
      const outputTokens =
        (asNumber(tokens?.output) ?? 0) + (asNumber(tokens?.reasoning) ?? 0);
      events.push({
        type: 'usage',
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        ...(costUsd !== undefined ? { costEstimateUsd: costUsd } : {}),
      });
      // OpenCode's `input` is the uncached remainder (1.17.3 reports a
      // 1000-token prompt with 400 cached as input 600, cache read 400). The
      // steps of an agent it launched run in a session of their own and are
      // not printed: the gateway's log has them.
      const reasoning = asNumber(tokens?.reasoning) ?? 0;
      this.turn = addTokenCounts(this.turn, {
        inputTokens: inputTokens + cacheReadTokens + cacheWriteTokens,
        outputTokens,
        ...(cacheReadTokens > 0 ? { cachedInputTokens: cacheReadTokens } : {}),
        ...(cacheWriteTokens > 0
          ? { cacheWriteInputTokens: cacheWriteTokens }
          : {}),
        ...(reasoning > 0 ? { reasoningTokens: reasoning } : {}),
      });
      if (costUsd !== undefined) {
        this.turnCostUsd = (this.turnCostUsd ?? 0) + costUsd;
      }
      // A step that stops — or that the output limit cut ("length", after
      // which OpenCode ends the session too) — may be the turn's last. Any
      // other step goes on to its tool calls.
      const reason = asString(part?.reason);
      this.heldEnd =
        reason === 'stop' || reason === 'length'
          ? {
              kind: 'completed',
              ...(this.lastText !== undefined
                ? { finalText: this.lastText }
                : {}),
            }
          : undefined;
      return events;
    }

    if (type === 'error') {
      const held = heldError(asRecord(ev.error));
      this.heldEnd = held;
      return [{ type: 'error', message: held.message, raw: ev }];
    }

    return [{ type: 'raw', harness: this.slug, payload: ev }];
  }
}

export function createParser(slug: HarnessSlug): HarnessEventParser {
  return new OpenCodeJsonlParser(slug);
}
