/**
 * The vocabulary the chat layer shares between the turn pipeline, the context
 * contract, and the capability surface.
 *
 * Message content is a list of ORDERED PARTS rather than a string, because the
 * context contract replays a conversation whole: a tool call, its result, an
 * approval card, and an attachment are all things the model saw, so they are
 * all parts of the record instead of being flattened into prose at write time
 * and guessed at on read.
 *
 * Pure data — no `node:*`, no Convex, no I/O — so every consumer (a node
 * action, a V8 query, a test) speaks the same shapes.
 */

/** One piece of a message, in the order it was authored. */
export type MessagePart =
  | { readonly type: 'text'; readonly text: string }
  | {
      /** The model's reasoning ("thinking") for the reply it precedes.
       * Displayed collapsibly; NEVER replayed to the model on later turns —
       * every wire/sizing surface reads it as empty. */
      readonly type: 'reasoning';
      readonly text: string;
    }
  | {
      readonly type: 'attachment';
      readonly name: string;
      readonly mediaType: string;
      /** The blob reference (a Convex `_storage` id or an `s3:` ref) the
       * bytes live under — how the wire inlines an image for a vision model
       * and how the client resolves a display URL. */
      readonly fileId?: string;
      /** Byte size at upload, for the transcript's file chip. */
      readonly sizeBytes?: number;
      /** Where the bytes live, for a model that fetches them itself. */
      readonly url?: string;
      /** Extracted text, for a model that cannot. */
      readonly text?: string;
    }
  | {
      /** A file the assistant produced during the turn — a document, an
       * image, a chart — stored as one of the organization's blobs and bound
       * to the conversation, so it reads for exactly the people who can read
       * the conversation. Rides the assistant message beside the tool call
       * that made it. */
      readonly type: 'artifact';
      /** The blob reference the bytes live under — what the client resolves
       * a download URL from and what a later tool call names to read the
       * file again. */
      readonly fileId: string;
      readonly name: string;
      readonly mediaType: string;
      readonly sizeBytes: number;
      /** The tool call that produced it. */
      readonly callId?: string;
    }
  | {
      readonly type: 'tool-call';
      readonly callId: string;
      readonly capabilityId: string;
      readonly input: unknown;
    }
  | {
      readonly type: 'tool-result';
      readonly callId: string;
      readonly capabilityId: string;
      readonly output: unknown;
      /** False when the capability declares no output schema. */
      readonly structured: boolean;
    }
  | {
      readonly type: 'approval';
      readonly approvalId: string;
      readonly question: string;
      readonly decision?: 'approved' | 'rejected';
    };

export type MessageRole = 'user' | 'assistant' | 'tool' | 'system';

/**
 * Why the model stopped writing, in one vocabulary over both wire dialects
 * (OpenAI `finish_reason`, Anthropic `stop_reason`): `stop` is a natural
 * end, `length` the output cap (the reply is cut short — the row still
 * settles `complete`, so this is the only signal a client has), `tool-calls`
 * a round that ended on tool calls, `content-filter` the provider's — or
 * the platform's own — filter, `cancelled` a user stop, `other` a reason
 * the dialect names that has no bucket here.
 */
export const TURN_FINISH_REASONS = [
  'stop',
  'length',
  'tool-calls',
  'content-filter',
  'cancelled',
  'other',
] as const;

export type TurnFinishReason = (typeof TURN_FINISH_REASONS)[number];

/** One message as the pipeline reads and writes it. Mirrors the `messages`
 * table without importing Convex, so the pipeline stays testable. */
export interface ChatMessage {
  readonly role: MessageRole;
  readonly parts: readonly MessagePart[];
  /** Monotonic within a thread; absent on a message not yet persisted. */
  readonly sequence?: number;
  readonly model?: string;
  readonly providerSlug?: string;
  /** Set when a guardrail refused, so the UI explains rather than showing an
   * empty turn. */
  readonly blockedReason?: string;
}

/** Token accounting for one turn. The timing fields ride along for the
 * message-info panel; ledger consumers read the token counts only. Optional
 * fields are stamped only when a turn actually measured them, so the panel
 * hides rather than zero-fills what a lane could not know. */
export interface TurnUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  /** Input tokens served from the provider's prompt cache, when reported. */
  readonly cachedInputTokens?: number;
  /** Input tokens the provider wrote to its prompt cache, when it bills them
   * apart (Anthropic, at its cache-write price) — a share of `inputTokens`,
   * never of `cachedInputTokens`. */
  readonly cacheWriteInputTokens?: number;
  /** The share of `cacheWriteInputTokens` kept for an hour, which Anthropic
   * bills above the five-minute default. */
  readonly cacheWrite1hInputTokens?: number;
  /** Output tokens the model spent reasoning ("thinking"), when the provider
   * reports them separately — a share of `outputTokens`. */
  readonly reasoningTokens?: number;
  /** What the provider said a model round cost, in US dollars, when its
   * usage frame reports a charge (OpenRouter, a gateway that prices its
   * calls). On a round alone: the settled reply carries
   * `costEstimateCents`. */
  readonly chargedUsd?: number;
  /** Cost in (fractional) US cents: what the provider reported it charged,
   * else the tokens at the model's catalog price — the same figure the org
   * usage ledger records. Absent when neither is known. The external lane stamps `costEstimateUsd`
   * (USD) instead; the frontend projection normalizes the two. */
  readonly costEstimateCents?: number;
  /** Wall-clock from turn start to the assistant message settling. */
  readonly durationMs?: number;
  /** Wall-clock from turn start to the first provider text SSE delta. */
  readonly timeToFirstTokenMs?: number;
  /** Client send → first painted answer glyph. A duration, never a pair of
   * timestamps — stamped by the watching browser, not the action host. */
  readonly perceivedWaitMs?: number;
  /** Wall-clock from turn start to the first model round dispatching — the
   * guardrail/context/store work before any byte could flow. */
  readonly setupMs?: number;
  /** Wall-clock from turn start to the first reasoning ("thinking") delta,
   * when the turn produced any. */
  readonly timeToFirstReasoningMs?: number;
  /** True when the tool loop spent its whole round budget and the final
   * round had tools withheld — the answer may have been forced. The field
   * name is a UI contract; the client renders a notice from it. */
  readonly stepLimitHit?: boolean;
  /** Why the final round stopped, when the dialect said (or the platform
   * decided: a stop, a filter). Stamped here, beside the counters, because
   * the settled row's `usage` JSON is the pipeline's record of the turn. */
  readonly finishReason?: TurnFinishReason;
  /** True when any round's counts are the platform's own estimate — the
   * provider's frame was lost (a cancelled OpenAI stream sends usage last)
   * or never sent — so the cost is an estimate of an estimate. Absent when
   * every round reported. */
  readonly estimated?: boolean;
  /** Where the turn's model rounds were served, as the providers' own
   * responses said. Absent when no response named anything. */
  readonly serving?: TurnServing;
  /** Why the turn ran without the work tools it was meant to have — the
   * organization's Chat tools policy could not be read, or setting the
   * tools up failed. The client says so under the reply instead of leaving
   * a missing file unexplained. Absent whenever the tools were what the
   * policy says, switched off ones included. */
  readonly workToolsUnavailable?: WorkToolsUnavailableReason;
  /** True when the reply speaks of a file it does not carry — no file rides
   * it, and it called a file tool, or it ran code while its text claims an
   * attachment (`lib/chat/file-claim.ts`). Words alone mark nothing. The
   * client says under the reply that no file was attached. Absent whenever
   * the reply carries a file or speaks of none, when `workToolsUnavailable`
   * already says why it could make none, and on a reply the guardrails
   * blocked. */
  readonly fileNotAttached?: boolean;
  /** The project agent the reply spoke as, when it was not the chat
   * assistant: its id and its name at the time, so the transcript says who
   * wrote each reply after a switch, a rename or a delete. */
  readonly agent?: TurnAuthor;
}

/** Who wrote a reply, when a project agent did. */
export interface TurnAuthor {
  readonly id: string;
  readonly name: string;
}

/** Why a turn's work tools could not be offered as its organization's
 * policy says: the policy could not be read, or setting them up failed. */
export type WorkToolsUnavailableReason = 'policy_unreadable' | 'setup_failed';

/**
 * What one model response said about where it was served: the upstream a
 * gateway routed the request to (OpenRouter's `provider`), the region that
 * answered (Azure's `x-ms-region`), and the model id the provider reports
 * serving. Each field is a provider's own statement, read off the response
 * and bounded (`lib/chat/serving.ts`) — never inferred from a provider's
 * name or headquarters.
 */
export interface ServedBy {
  readonly provider?: string;
  readonly region?: string;
  readonly model?: string;
  /** The documented regional endpoint the request was sent to — the one
   * fact here that configuration sets rather than the response. */
  readonly endpoint?: RegionalEndpoint;
}

/**
 * A provider endpoint whose vendor commits to processing requests in one
 * region (`eu.openrouter.ai`, `eu.api.openai.com`): the host, and the region
 * it stands for. Known only for the hosts `lib/chat/serving.ts` lists.
 */
export interface RegionalEndpoint {
  readonly host: string;
  readonly region: EndpointRegion;
}

export type EndpointRegion = 'europe' | 'united-states';

/**
 * Where a turn was served, across its rounds: the distinct values the
 * responses reported, in the order they first appeared. A tool loop calls
 * the model once per round, and a gateway may route each call to another
 * upstream, so each field is a list. `models` holds only ids that differ
 * from the model the turn requested — a dated snapshot behind an alias, the
 * pick of an auto-router, the model behind an Azure deployment name.
 */
export interface TurnServing {
  readonly providers?: readonly string[];
  readonly regions?: readonly string[];
  readonly models?: readonly string[];
  /** The regional endpoint the turn was sent to, when its host is one. */
  readonly endpoint?: RegionalEndpoint;
}

/** Concatenate the text parts of a message — what token estimation and the
 * guardrail chain read. Non-text parts contribute their human-readable
 * surface so an attachment name or a tool result still counts. */
export function messageText(message: ChatMessage): string {
  const pieces: string[] = [];
  for (const part of message.parts) {
    switch (part.type) {
      case 'text':
        pieces.push(part.text);
        break;
      case 'reasoning':
        // Thinking is display-only: it never re-enters the context.
        break;
      case 'attachment':
        pieces.push(part.text ?? `[attachment: ${part.name}]`);
        break;
      case 'artifact':
        // The ref rides along: it is how a later turn hands the file back
        // to a tool (run_code reads it into its sandbox by this value).
        pieces.push(
          `[file: ${part.name} (${part.mediaType}) — ref ${part.fileId}]`,
        );
        break;
      case 'tool-call':
        pieces.push(`${part.capabilityId}(${safeJson(part.input)})`);
        break;
      case 'tool-result':
        pieces.push(safeJson(part.output));
        break;
      case 'approval':
        pieces.push(part.question);
        break;
      default: {
        // A new part kind must decide how it reads before it can ship.
        const exhaustive: never = part;
        throw new Error(
          `[chat] unhandled message part: ${JSON.stringify(exhaustive)}`,
        );
      }
    }
  }
  return pieces.join('\n');
}

/** JSON that never throws on a cycle — sizing and logging must not be able to
 * break a turn. */
function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch (error) {
    console.warn(
      `[chat] value could not be serialized for sizing: ${error instanceof Error ? error.name : 'unknown'}`,
    );
    return '';
  }
}

/**
 * Approximate characters per token by content type. Latin text averages ~4;
 * CJK characters often become 1-2 tokens EACH, so a flat ratio under-counts a
 * Chinese/Japanese/Korean conversation by more than 2× and the window
 * overflows before the budget reacts; JSON carries structural overhead.
 */
const CHARS_PER_TOKEN_LATIN = 4;
const CHARS_PER_TOKEN_CJK = 1.5;
const CHARS_PER_TOKEN_JSON = 3;

/** Per-message structural overhead (role, formatting) in tokens. */
const MESSAGE_OVERHEAD_TOKENS = 4;

/** CJK Unified Ideographs (+ Ext A), Hiragana, Katakana, Hangul. */
const CJK_PATTERN =
  /[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u309f\u30a0-\u30ff\uac00-\ud7af]/g;

/**
 * Approximate token count. Deliberately an estimator rather than a real
 * tokenizer: every provider tokenizes differently, and the only decision this
 * feeds is "does the conversation still fit", which is guarded by an output
 * reserve. CJK-aware, because that is where a flat character ratio is not
 * merely 10% off but 2.6× off.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjkCount = text.match(CJK_PATTERN)?.length ?? 0;
  const latinCount = text.length - cjkCount;
  return (
    Math.ceil(cjkCount / CHARS_PER_TOKEN_CJK) +
    Math.ceil(latinCount / CHARS_PER_TOKEN_LATIN)
  );
}

/** Token estimate for a structured value (tool payloads, the tool schemas
 * a round offers) at the JSON rate. */
export function estimateJsonTokens(value: unknown): number {
  return Math.ceil(safeJson(value).length / CHARS_PER_TOKEN_JSON);
}

/** Token estimate for a whole message: its readable surface plus the
 * structural overhead, with tool payloads charged at the JSON rate. */
export function estimateMessageTokens(message: ChatMessage): number {
  let tokens = MESSAGE_OVERHEAD_TOKENS;
  for (const part of message.parts) {
    switch (part.type) {
      case 'tool-call':
        tokens +=
          estimateJsonTokens(part.input) + estimateTokens(part.capabilityId);
        break;
      case 'tool-result':
        tokens += estimateJsonTokens(part.output);
        break;
      default:
        tokens += estimateTokens(
          messageText({ role: message.role, parts: [part] }),
        );
    }
  }
  return tokens;
}
