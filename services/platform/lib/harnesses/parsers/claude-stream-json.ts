// Parser family `claude-stream-json` — Claude Code's `--output-format
// stream-json` dialect, both directions: the stdout stream parser and the
// stream-json stdin line builders (initial prompt + mid-run steer pushes).
// Families are keyed by the harness YAML's `parser` field; the slug is bound
// at creation so events attribute to the harness that ran.
//
// Native shapes (verified against the headless docs + live pinned-CLI runs):
//   { type: "system", subtype: "init", session_id, model, data?: { model } }
//   { type: "stream_event", event: { delta: { type: "text_delta", text } } }
//   { type: "assistant", message: { id, usage, content: [ {type:"text"...},
//                                    {type:"tool_use", id, name, input} ] } }
//   { type: "user", message: { content: [ {type:"tool_result",
//                                          tool_use_id, is_error} ] } }
//   { type: "result", subtype: "success"|"error_max_turns"|..., session_id,
//                      total_cost_usd, usage, result }
//   { type: "system", subtype: "api_retry", error_status, retry_delay_ms }
//     → model-capacity-retry on a 503 or 529 (Claude Code), else raw
//
// Usage rides on assistant messages and is deduped by message.id: when the
// model uses tools in parallel the same message id repeats, and counting each
// would double-bill. A streamed assistant event carries its call's OPENING
// usage stamp (0 or 1 output tokens), not the final count. The final counts
// are the result's: `usage` for the main loop's calls since the last result,
// `modelUsage` for every call of the session, a resumed one's past included.

import { z } from 'zod';

import {
  addTokenCounts,
  type TokenCounts,
} from '../../shared/pricing/token-cost';
import {
  tokenCountsSchema,
  type ModelUsage,
} from '../../shared/pricing/usage-report';
import {
  asArray,
  asNumber,
  asRecord,
  asString,
  BoundedIdLedger,
  LineReassembler,
  parseJsonLine,
} from '../jsonl';
import type {
  HarnessEvent,
  HarnessEventParser,
  HarnessSlug,
  HarnessTurnStatus,
} from '../types';

// ---------------------------------------------------------------------------
// stdin line shapes (stream-json input)
// ---------------------------------------------------------------------------
// Single source for the NDJSON user-message line so the initial prompt and
// the platform's mid-run steer pushes can't drift. Verified on the pinned
// CLI: it accepts {type:"user", message:{role, content:[{type:"text",…}]}}
// lines; a malformed line exits the whole process (the runner re-validates).

/** One newline-terminated stream-json user message. */
export function buildStdinUserMessage(text: string): string {
  return `${JSON.stringify({
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text }] },
  })}\n`;
}

// ---------------------------------------------------------------------------
// stdout stream parser
// ---------------------------------------------------------------------------

function mapResultStatus(subtype: string | undefined): HarnessTurnStatus {
  switch (subtype) {
    case 'success':
      return 'completed';
    case 'error_max_turns':
      return 'max-turns';
    default:
      return subtype ? 'error' : 'completed';
  }
}

// Terminal background-task statuses. A `task_notification` carries
// completed|failed|stopped; a `task_updated` patch can carry any of these
// plus `killed` (its full enum, verified in the pinned CLI bundle). The
// non-terminal pending|running|paused states must NOT settle the ledger
// entry.
const TERMINAL_TASK_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'stopped',
  'killed',
]);

const checkpointSchema = z.object({
  lines: z.string(),
  seenUsageMsgIds: z.array(z.string()),
  // Absent on a checkpoint an earlier release wrote mid-turn.
  turn: tokenCountsSchema.optional(),
});

/** The result text Claude Code ends a turn with when the subscription's
 * usage limit is reached (code.claude.com/docs/en/errors: "You've hit your
 * session limit · resets 3:45pm", and the weekly, Opus and Sonnet ones). */
const USAGE_LIMIT_RESULT =
  /^(?:You've hit your (?:session|weekly|opus|sonnet|usage) limit|Claude AI usage limit reached)\b/i;

/** Older releases: "Claude AI usage limit reached|<epoch seconds>". */
const LEGACY_USAGE_LIMIT = /^Claude AI usage limit reached\|(\d{9,11})$/;

/** A reset time as the event gives it: epoch seconds (milliseconds when it
 * is already that large). */
function resetsAtMs(value: number): number {
  return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
}

/**
 * A `modelUsage` record — a result's, or a transcript's `cost-state` line's —
 * as counts per model. Its `inputTokens` is the uncached remainder, like the
 * vendor's. One model can stand there twice, with and without the window it
 * ran at (`claude-sonnet-5-5[1m]`): the same model at the same price.
 */
export function claudeModelUsage(value: unknown): ModelUsage[] {
  const byModel = new Map<string, TokenCounts>();
  for (const [name, entry] of Object.entries(asRecord(value) ?? {})) {
    const usage = asRecord(entry);
    if (usage === undefined) continue;
    const read = asNumber(usage.cacheReadInputTokens) ?? 0;
    const written = asNumber(usage.cacheCreationInputTokens) ?? 0;
    const thinking = asNumber(usage.thinkingTokens) ?? 0;
    const counts: TokenCounts = {
      inputTokens: (asNumber(usage.inputTokens) ?? 0) + read + written,
      outputTokens: asNumber(usage.outputTokens) ?? 0,
      ...(read > 0 ? { cachedInputTokens: read } : {}),
      ...(written > 0 ? { cacheWriteInputTokens: written } : {}),
      ...(thinking > 0 ? { reasoningTokens: thinking } : {}),
    };
    const model = name.replace(/\[[^\]]*\]$/, '');
    const known = byModel.get(model);
    byModel.set(
      model,
      known === undefined ? counts : addTokenCounts(known, counts),
    );
  }
  return [...byModel]
    .filter(([, counts]) => counts.inputTokens + counts.outputTokens > 0)
    .map(([model, counts]) => Object.assign({ model }, counts));
}

class ClaudeStreamJsonParser implements HarnessEventParser {
  /** A `rejected` rate-limit event came in this turn, and the reset it named
   * (epoch ms): what the result reports as its usage limit. */
  private usageLimitSeen = false;
  private usageLimitResetsAtMs: number | undefined;
  private readonly lines = new LineReassembler();
  private readonly seenUsageMsgIds = new BoundedIdLedger();
  /** The turn's own calls so far: a turn ends in more than one result when a
   * background agent finishes after the first, and each result's `usage`
   * counts the main loop's calls since the one before it alone. */
  private turn: TokenCounts = { inputTokens: 0, outputTokens: 0 };

  constructor(private readonly slug: HarnessSlug) {}

  snapshot(): Record<string, unknown> {
    return {
      lines: this.lines.snapshot(),
      seenUsageMsgIds: [...this.seenUsageMsgIds],
      turn: this.turn,
    };
  }

  restore(value: unknown): void {
    const state = checkpointSchema.parse(value);
    this.lines.restore(state.lines);
    this.seenUsageMsgIds.clear();
    for (const item of state.seenUsageMsgIds) this.seenUsageMsgIds.add(item);
    this.turn = state.turn ?? { inputTokens: 0, outputTokens: 0 };
  }

  feed(chunk: string): HarnessEvent[] {
    return this.lines.push(chunk).flatMap((line) => this.line(line));
  }

  end(): HarnessEvent[] {
    return this.lines.flush().flatMap((line) => this.line(line));
  }

  /** The counts of one `usage` object. Claude Code reports Anthropic's split
   * — `input_tokens` is only the uncached remainder, and cache reads and
   * writes are counted apart — so the three add up. Qwen Code's
   * `input_tokens` is its whole prompt count already, its cache reads a
   * share of it. */
  private countsOf(usage: Record<string, unknown>): TokenCounts {
    const input = asNumber(usage.input_tokens) ?? 0;
    const read = asNumber(usage.cache_read_input_tokens) ?? 0;
    const written = asNumber(usage.cache_creation_input_tokens) ?? 0;
    const forAnHour = asNumber(
      asRecord(usage.cache_creation)?.ephemeral_1h_input_tokens,
    );
    const thinking = asNumber(
      asRecord(usage.output_tokens_details)?.thinking_tokens,
    );
    return {
      inputTokens: this.slug === 'qwen-code' ? input : input + read + written,
      outputTokens: asNumber(usage.output_tokens) ?? 0,
      ...(read > 0 ? { cachedInputTokens: read } : {}),
      ...(written > 0 ? { cacheWriteInputTokens: written } : {}),
      ...(forAnHour !== undefined && forAnHour > 0
        ? { cacheWrite1hInputTokens: forAnHour }
        : {}),
      ...(thinking !== undefined && thinking > 0
        ? { reasoningTokens: thinking }
        : {}),
    };
  }

  private line(line: string): HarnessEvent[] {
    const ev = parseJsonLine(line);
    if (!ev) {
      // A malformed/truncated line (e.g. the process died mid-record on the
      // end() flush) is dropped — but log it so a real truncation isn't
      // silent.
      console.warn(`[${this.slug} parse] dropping unparseable line`, {
        len: line.length,
        head: line.slice(0, 120),
      });
      return [];
    }
    const type = asString(ev.type);

    // The subscription's own rate-limit state, which the CLI reports before
    // a call (`rate_limit_event`, Agent SDK `SDKRateLimitEvent`): `rejected`
    // with a reset time is the usage limit the turn is about to end on. The
    // latest one is kept for the result to name when the limit resets.
    if (type === 'rate_limit_event') {
      const info = asRecord(ev.rate_limit_info);
      const status = asString(info?.status);
      const resetsAt = asNumber(info?.resetsAt);
      if (status === 'rejected') {
        this.usageLimitResetsAtMs =
          resetsAt !== undefined && resetsAt > 0
            ? resetsAtMs(resetsAt)
            : undefined;
        this.usageLimitSeen = true;
      }
      return [{ type: 'raw', harness: this.slug, payload: ev }];
    }

    if (type === 'system') {
      const subtype = asString(ev.subtype);
      if (subtype === 'init') {
        const data = asRecord(ev.data);
        const out: HarnessEvent = { type: 'turn-started', harness: this.slug };
        const sid = asString(ev.session_id);
        if (sid) out.sessionId = sid;
        // The pinned CLI reports the model at the TOP level of the init
        // event (verified on a real 2.1.173 capture); the Agent-SDK shape
        // nests it under `data`. Read both so neither stream loses it.
        const model = asString(ev.model) ?? asString(data?.model);
        if (model) out.model = model;
        return [out];
      }
      // Background-task ledger: task_started opens an entry;
      // task_notification (status completed|stopped) settles it. The runner
      // balances these to know whether a post-result process is lingering on
      // background work (no stdin EOF yet) or safe to close.
      if (subtype === 'task_started') {
        const taskId = asString(ev.task_id);
        if (taskId) {
          const out: HarnessEvent = { type: 'task-started', taskId };
          const description = asString(ev.description);
          if (description) out.description = description;
          return [out];
        }
      }
      if (subtype === 'task_notification') {
        const taskId = asString(ev.task_id);
        if (taskId) {
          const out: HarnessEvent = { type: 'task-settled', taskId };
          const status = asString(ev.status);
          if (status) out.status = status;
          return [out];
        }
      }
      // A background task can report completion ONLY via task_updated (whose
      // `patch.status` reached a terminal state) without ever emitting a
      // task_notification — the Agent SDK documents this explicitly. Without
      // settling on it, a finished task lingers in the pending ledger forever
      // and the runner never sends stdin EOF, so the run hangs until its
      // budget. `patch` is a delta, so `status` is present only when it
      // changed; a non-terminal change (running/pending/paused) leaves the
      // entry open.
      if (subtype === 'task_updated') {
        const taskId = asString(ev.task_id);
        const status = asString(asRecord(ev.patch)?.status);
        if (taskId && status && TERMINAL_TASK_STATUSES.has(status)) {
          return [{ type: 'task-settled', taskId, status }];
        }
      }
      // A call refused with 503 or 529, which the CLI retries itself before
      // it gives up on the turn (the result's `model_capacity` below): the
      // model is still at capacity, so a probe of its hold proves nothing
      // yet (TASK-R40). `retry_delay_ms` is the wait before the next
      // attempt: 0.5 s doubling to about 40 s, or the refusal's
      // `retry-after` up to 60 s (the pinned CLI ends the turn on a longer
      // one).
      const retryStatus = ev.error_status;
      if (
        subtype === 'api_retry' &&
        (this.slug === 'claude-code' || this.slug === 'claude-code-compact') &&
        (retryStatus === 503 || retryStatus === 529)
      ) {
        const delay = asNumber(ev.retry_delay_ms);
        return [
          {
            type: 'model-capacity-retry',
            apiErrorStatus: retryStatus,
            retryDelayMs: delay !== undefined && delay > 0 ? delay : 0,
          },
        ];
      }
      // Other api_retry and system events: pass through for observability.
      return [{ type: 'raw', harness: this.slug, payload: ev }];
    }

    if (type === 'stream_event') {
      const inner = asRecord(ev.event);
      const delta = asRecord(inner?.delta);
      if (asString(delta?.type) === 'text_delta') {
        const text = asString(delta?.text);
        if (text) {
          // Sub-agent deltas carry the parent task's tool_use id at top
          // level, same as the completed assistant/user events — propagate it
          // so the runner doesn't count sub-agent streaming as main-loop
          // activity.
          const parentToolUseId = asString(ev.parent_tool_use_id);
          return [
            {
              type: 'text-delta',
              text,
              ...(parentToolUseId ? { parentToolUseId } : {}),
            },
          ];
        }
      }
      return [];
    }

    if (type === 'assistant') {
      const message = asRecord(ev.message);
      const events: HarnessEvent[] = [];
      // Top-level (sibling of `message`): the parent task's tool_use id when
      // a sub-agent emitted this message, `null`/absent for the main agent.
      // asString coalesces `null` → undefined, so main-agent events carry no
      // field.
      const parentToolUseId = asString(ev.parent_tool_use_id);
      for (const block of asArray(message?.content)) {
        const b = asRecord(block);
        const bt = asString(b?.type);
        if (bt === 'text') {
          const text = asString(b?.text);
          if (text) {
            events.push({
              type: 'text',
              text,
              ...(parentToolUseId ? { parentToolUseId } : {}),
            });
          }
        } else if (bt === 'tool_use') {
          events.push({
            type: 'tool-use',
            toolUseId: asString(b?.id) ?? '',
            toolName: asString(b?.name) ?? '',
            input: b?.input,
            ...(parentToolUseId ? { parentToolUseId } : {}),
          });
        }
      }
      // Usage, deduped by message id.
      const msgId = asString(message?.id);
      const usage = asRecord(message?.usage);
      if (usage && (!msgId || !this.seenUsageMsgIds.has(msgId))) {
        if (msgId) this.seenUsageMsgIds.add(msgId);
        const model = asString(message?.model);
        events.push({
          type: 'usage',
          ...(model ? { model } : {}),
          inputTokens: asNumber(usage.input_tokens) ?? 0,
          outputTokens: asNumber(usage.output_tokens) ?? 0,
          cacheReadTokens: asNumber(usage.cache_read_input_tokens) ?? 0,
          cacheWriteTokens: asNumber(usage.cache_creation_input_tokens) ?? 0,
          // Sub-agent usage must not read as main-loop activity (quiet-idle).
          ...(parentToolUseId ? { parentToolUseId } : {}),
        });
      }
      return events;
    }

    if (type === 'user') {
      const message = asRecord(ev.message);
      const events: HarnessEvent[] = [];
      // A sub-agent's tool results arrive on a `user` event carrying the
      // parent task's tool_use id at top level (same as the matching
      // assistant events).
      const parentToolUseId = asString(ev.parent_tool_use_id);
      for (const block of asArray(message?.content)) {
        const b = asRecord(block);
        const bt = asString(b?.type);
        if (bt === 'tool_result') {
          const out: HarnessEvent = {
            type: 'tool-result',
            toolUseId: asString(b?.tool_use_id) ?? '',
          };
          if (b?.content !== undefined) out.output = b.content;
          if (typeof b?.is_error === 'boolean') out.isError = b.is_error;
          if (parentToolUseId) out.parentToolUseId = parentToolUseId;
          events.push(out);
        } else if (bt === 'text') {
          // Steer-hook injection surfacing as a synthetic user message. Only
          // the Stop-hook path emits this ("Stop hook feedback:\n[TALE_STEER
          // ids=...] ...") — PostToolUse additionalContext never reaches
          // stdout. Non-matching user text blocks are dropped (they are the
          // CLI echoing synthetic input, not agent output).
          const text = asString(b?.text);
          const match = text?.match(/\[TALE_STEER ids=([^\]]*)\]/);
          if (text && match?.[1]) {
            events.push({
              type: 'steer-injected',
              messageIds: match[1].split(',').filter(Boolean),
              text,
            });
          }
        }
      }
      return events;
    }

    if (type === 'result') {
      const out: HarnessEvent = {
        type: 'turn-ended',
        status: mapResultStatus(asString(ev.subtype)),
      };
      const sid = asString(ev.session_id);
      if (sid) out.sessionId = sid;
      const finalText = asString(ev.result);
      if (finalText) out.finalText = finalText;
      // The CLI reports a turn-terminating API error via `is_error` +
      // `api_error_status` while LEAVING `subtype:'success'` — surface both
      // so a caller can classify: on a brokered turn a 429 cools the account
      // down and a 401 (`credential_rotated`) resumes on a fresh vend. The
      // status code is absent (null) for mid-stream failures.
      if (typeof ev.is_error === 'boolean') out.isError = ev.is_error;
      if (typeof ev.api_error_status === 'number') {
        out.apiErrorStatus = ev.api_error_status;
      }
      // Only the CLI's terminal provider envelope has authority here. An
      // ordinary quotation or arbitrary 403 must not cool an account.
      const claudeRefusal =
        (this.slug === 'claude-code' || this.slug === 'claude-code-compact') &&
        ev.is_error === true;
      if (
        claudeRefusal &&
        ev.api_error_status === 403 &&
        finalText?.trim() ===
          'Your organization has disabled Claude subscription access for Claude Code · Use an Anthropic API key instead, or ask your admin to enable access'
      ) {
        out.providerErrorKind = 'subscription_access_disabled';
      }
      // A 503 or 529 says the model cannot be served, whichever account
      // asks: a gateway answers 503 when every account behind it is at its
      // limit (sub2api: "No available accounts"), Anthropic 529 when it is
      // overloaded. The run waits on the model instead of failing
      // (TASK-R40). A 429 stays one account's rate limit, which the broker
      // cools down.
      if (
        claudeRefusal &&
        (ev.api_error_status === 503 || ev.api_error_status === 529)
      ) {
        out.providerErrorKind = 'model_capacity';
      }
      // The subscription reached its usage limit: the CLI said so with a
      // `rejected` rate-limit event before the refusal, or in the result's
      // own words ("You've hit your session limit · resets 3:45pm"; older
      // releases "Claude AI usage limit reached|<epoch seconds>"). Another
      // sign-in can take the run; this one only after it resets.
      const limitText = finalText?.trim() ?? '';
      const legacyReset = LEGACY_USAGE_LIMIT.exec(limitText)?.[1];
      if (
        claudeRefusal &&
        out.providerErrorKind === undefined &&
        (this.usageLimitSeen ||
          legacyReset !== undefined ||
          USAGE_LIMIT_RESULT.test(limitText))
      ) {
        out.providerErrorKind = 'usage_limit';
        const reset =
          this.usageLimitResetsAtMs ??
          (legacyReset !== undefined ? Number(legacyReset) * 1000 : undefined);
        if (reset !== undefined) out.usageLimitResetsAtMs = reset;
      }
      if (typeof ev.duration_ms === 'number') out.durationMs = ev.duration_ms;
      // A streamed assistant event carries only its call's opening stamp (the
      // pinned CLI streamed 0 output tokens for a call its result counts 483
      // for); the result has the final counts.
      const usage = asRecord(ev.usage);
      if (this.slug === 'qwen-code') {
        // One running count for the session: a resumed turn's repeats every
        // turn before it (0.24.7: 42,180 tokens for a turn of 34,410).
        if (usage !== undefined) {
          out.conversationUsage = [this.countsOf(usage)];
        }
      } else {
        // `usage` is the main loop's calls alone. `modelUsage` has every call
        // the session made — its subagents' and compactions' included — but
        // starts from what a resumed conversation had used before.
        if (usage !== undefined) {
          this.turn = addTokenCounts(this.turn, this.countsOf(usage));
        }
        const cost = asNumber(ev.total_cost_usd);
        if (usage !== undefined || cost !== undefined) {
          out.usageTotals = {
            ...this.turn,
            ...(cost !== undefined ? { costEstimateUsd: cost } : {}),
          };
        }
        const conversation = claudeModelUsage(ev.modelUsage);
        if (conversation.length > 0) out.conversationUsage = conversation;
      }
      // Qwen 0.23.3 wraps a rejected API call as assistant text and reports
      // success even for HTTP 401 (including exit 0). Its generated error
      // envelope has zero output tokens; a model-authored quotation with
      // real output usage remains ordinary text. Claude's flags stay its
      // authority: this compatibility path belongs only to the Qwen fork.
      const qwenError =
        this.slug === 'qwen-code' && asNumber(usage?.output_tokens) === 0
          ? finalText?.match(/^\[API Error:\s*([\s\S]+)\]$/)?.[1]
          : undefined;
      if (qwenError !== undefined) {
        out.status = 'error';
        out.isError = true;
        const status = qwenError.match(/^([45]\d{2})(?:\s|:)/)?.[1];
        if (status !== undefined) out.apiErrorStatus = Number(status);
        return [{ type: 'error', message: qwenError, raw: ev }, out];
      }
      return [out];
    }

    // Unmapped event type — forward verbatim so nothing is silently dropped.
    return [{ type: 'raw', harness: this.slug, payload: ev }];
  }
}

export function createParser(slug: HarnessSlug): HarnessEventParser {
  return new ClaudeStreamJsonParser(slug);
}
