/**
 * The turn pipeline — one conversation turn, in a fixed order of named steps:
 *
 *   input guardrails → resolve agent + execution → assemble context → stream
 *   → output guardrails → usage ledger → done
 *
 * Each step is its own function and each records itself in the result, so the
 * sequence is readable here and observable from a test rather than inferred
 * from a call graph. A refusal at any step short-circuits: the steps after it
 * do not run, and the result says which step refused and why.
 *
 * Everything the turn touches from the outside is injected — the model call,
 * the store, the usage ledger, the clock — so the pipeline runs end to end in
 * a unit test with no Convex, no network, and no provider. What is left is the
 * ORDER, which is the part worth protecting: guardrails before the model sees
 * anything, context assembled from one contract, output filtered before it
 * reaches a client, usage recorded whether or not the answer was good.
 *
 * The model is ALWAYS concrete inside this pipeline. There is no routing, no
 * tiering, and no failover here: the caller hands a resolved catalog entry
 * and a credential, and {@link resolveExecution} decides only HOW that pair
 * may run — a credential whose auth method binds it to a vendor's own
 * tooling forces sandbox mode with that harness, and refuses anything else.
 * The chat lane's opt-in Auto is a step BEFORE this pipeline
 * (`backend/core/lib/providers/resolve_chat_model.ts`): it resolves to a
 * concrete pair or refuses. Its one way in is {@link TurnDeps.reroute}: when
 * the provider refuses the first round before accepting it (a spent credit,
 * a rate limit, a refused key), the host may name another concrete pair —
 * {@link MAX_TURN_CANDIDATES} in all — and the turn runs on that one
 * instead, stamped with the model that answered.
 */

import type { ModelCatalogEntry } from '@tale/shared/schemas/providers';

import type { SkillCatalogEntry } from '../agent/skills-block';
import {
  classifyChatErrorCode,
  describeChatError,
  encodeChatError,
  isAccountRefusal,
  isProviderRequestRefusal,
} from '../shared/chat-errors';
import {
  resolveExecution,
  type CredentialAuth,
  type ExecutionMode,
  type ExecutionResolution,
  type HarnessTable,
} from '../shared/providers/resolve_execution';
import { languageDisplayName } from '../shared/utils/language-name';
import { withoutLeadingSkillNames } from '../skills/slash';
import {
  assembleContext,
  type AssembledContext,
  type ProjectContext,
} from './context';
import type { AgentInstructions, ContextBudget, ToolDoc } from './context';
import {
  fitSamplingToWindow,
  resolveTurnSampling,
  type ReasoningEffort,
  type TurnSampling,
} from './effort';
import { fileNotAttached } from './file-claim';
import {
  createOutputTransform,
  runGuardrailChain,
  type GuardrailChainOptions,
  type GuardrailFilter,
  type GuardrailRefusal,
} from './guardrails';
import type { TaskHandover } from './handover';
import { createServingTally, mergeServedBy } from './serving';
import { runToolBatch } from './tool-batch';
import {
  toolOutputArtifacts,
  type ChatToolExecutor,
  type ToolCallRequest,
  type WireTool,
} from './tools';
import {
  estimateJsonTokens,
  estimateMessageTokens,
  estimateTokens,
  type ChatMessage,
  type MessagePart,
  type ServedBy,
  type TurnAuthor,
  type TurnFinishReason,
  type TurnUsage,
  type WorkToolsUnavailableReason,
} from './types';

/** The pipeline, in order. A step is recorded when it runs, so the result
 * carries the actual sequence. */
export const TURN_STEPS = [
  'input-guardrails',
  'resolve-execution',
  'assemble-context',
  'stream',
  'output-guardrails',
  'usage-ledger',
  'done',
] as const;

export type TurnStep = (typeof TURN_STEPS)[number];

/** The empty harness table a direct-only host resolves against. */
const NO_HARNESSES: HarnessTable = new Map();

/**
 * How many rounds of a turn may end in tool calls before the loop stops
 * offering tools and the model must answer. An execution ceiling is a
 * property of THIS host, never a persona setting (the agent schema rejects
 * `max-steps` for exactly that reason). Three retrieval tools need a
 * search, a fetch or two — a round executes its calls in parallel, so
 * breadth is free — and an answer; four rounds is headroom for one
 * follow-up, not a target. A turn that hits the cap is stamped
 * `stepLimitHit` for the UI's notice.
 */
export const MAX_TOOL_ROUNDS = 4;

/**
 * The round budget of a turn that also offers WORK tools — writing a file,
 * running code in a sandbox, loading a skill. Making a document takes more
 * steps than looking something up: load the skill, run the program, read
 * the error, run it again, answer. Twelve rounds is room for that loop and
 * one correction, still a ceiling the host sets, not the model.
 */
export const MAX_WORK_TOOL_ROUNDS = 12;

/**
 * Wire-only budget notices, appended as a trailing user turn on the round
 * they describe (user role for the same reason as the context truncation
 * notice: the Anthropic wire hoists system-role messages out of position).
 * Neither is ever persisted — they steer the model, they are not transcript.
 *
 * Without the SPENT notice the withheld tools are invisible: a model
 * mid-plan announces its next lookup and stops instead of answering. The
 * LAST notice spends the final round wide — a round's calls execute in
 * parallel, but an unprompted model issues one call per round. Both open
 * the exit that `rag_fetch`'s keep-fetching steer otherwise holds shut:
 * say what was actually read, offer to continue.
 */
export const LAST_TOOL_ROUND_NOTICE =
  '[Last tool round for this reply: issue every remaining call now, as ' +
  'parallel tool calls in this one response — after their results you ' +
  'must answer.]';

export const TOOL_BUDGET_SPENT_NOTICE =
  '[The tool budget for this reply is spent; no further tool calls will ' +
  'run. Answer now from what you have gathered. If you could not finish, ' +
  'say exactly what you did and what is left, and offer to continue in a ' +
  'follow-up reply — do not announce further tool calls.]';

/**
 * The fixed-reply-language notice, appended to the newest user message on
 * the wire when the caller fixed `locale` (the REST send that named it).
 * The system prompt already carries the directive; this puts it where a
 * reasoning model on a short prompt actually looks — on the message it is
 * answering. Never stored: the row keeps what the person typed (the same
 * seam as the transcript and document appendixes). It rides every tool
 * round, because every round starts from the assembled context.
 */
export function fixedLocaleNotice(locale: string): string {
  const name = languageDisplayName(locale);
  return `\n\n[Write your entire reply in ${name} (${locale}), whatever language this message is written in — the caller fixed the reply language.]`;
}

/**
 * The turn's clock, appended to the newest user message on the wire — the
 * one fact of the prompt that changes on every turn. It used to open the
 * system prompt's per-person part, where it made the provider read the
 * whole conversation after it afresh on every turn: a prefix cache serves
 * a request only up to its first changed byte. On the newest message, the
 * system prompt and the history before it are what the person's previous
 * turn sent, and a provider serves them from its cache. Never stored, like
 * the other notices: the row keeps what the person typed, so the next turn
 * reads the message as it was, without the clock. It rides every tool round
 * of the turn, which shares the turn's one clock.
 */
export function turnClockNotice(now: Date): string {
  return `\n\n[Current time: ${now.toISOString()} (UTC).]`;
}

// ------------------------------------------------------------------- ports

/** One chunk of model output. A provider that reports real token counts
 * attaches them (usually on its last chunk); the pipeline prefers those over
 * its own estimate, so the ledger records what was actually billed. */
export interface ModelStreamChunk {
  readonly text: string;
  /** A reasoning ("thinking") delta, when the turn requested reasoning. */
  readonly reasoning?: string;
  readonly usage?: TurnUsage;
  /** The tool calls the model ended this response with, decoded and parsed
   * by the host. Yielded at most once, at the end of the stream — a chunk
   * carrying these carries no new text. */
  readonly toolCalls?: readonly ToolCallRequest[];
  /** The model began writing a tool call: its name or the first bytes of
   * its arguments arrived. Evidence that the round answered, so a failure
   * before the settle chunk still books the round — never a call to run,
   * which only `toolCalls` carries. Yielded at most once per stream. */
  readonly toolCallStarted?: true;
  /** Why the model stopped, when the dialect said — on the settle chunk. */
  readonly finishReason?: TurnFinishReason;
  /** Where the answer is served, when the response said: its headers before
   * the first byte, its body when a chunk names something new. A chunk
   * carrying only this carries no answer. */
  readonly serving?: ServedBy;
}

export interface ModelCallRequest {
  readonly organizationId: string;
  readonly model: string;
  readonly providerSlug: string;
  readonly system: string;
  /** `system` in its cacheable parts, in order — the instructions every user
   * of the agent shares, then the person's own — which joined with a blank
   * line are `system`. A host whose wire marks what a provider may cache
   * (Anthropic's breakpoints) marks each; one that caches prefixes on its
   * own sends `system` as it is. */
  readonly systemParts?: readonly string[];
  readonly messages: readonly ChatMessage[];
  /** The tool definitions to put on the wire. Absent means the model is not
   * offered tools for this call. */
  readonly tools?: readonly WireTool[];
  /** The loop's final round, after the round budget is spent: the model may
   * call none of `tools` and must answer. They are still listed for a wire
   * that refuses a transcript of tool calls without their definitions. */
  readonly toolsWithheld?: boolean;
  /** How the turn runs — direct API call, or the harness in a sandbox. */
  readonly execution: ExecutionResolution;
  /** The turn's resolved sampling — maxTokens, temperature (absent while
   * thinking is enabled), and the reasoning control, per
   * {@link resolveTurnSampling}. */
  readonly sampling: TurnSampling;
  /** The model can SEE images (catalog `vision` tag): the host inlines image
   * attachments as content blocks. Without it they read as text surfaces. */
  readonly vision?: boolean;
  /** The model's function tools work only on the Responses API (catalog
   * `toolCallingApi`): a direct host speaks that API for the call instead of
   * Chat Completions. */
  readonly toolCallingApi?: ModelCatalogEntry['toolCallingApi'];
  readonly signal?: AbortSignal;
  /** The host calls this once the provider ACCEPTED the request: it answered
   * with a success status and its stream opened. From then on the round has
   * consumed its prompt, and a failure later in the stream still books what
   * the round used. A refusal answered as an HTTP status never calls it, so
   * a request the provider turned away books nothing. */
  readonly onAccepted?: () => void;
}

/** The model seam. Injected so the pipeline is testable without a provider,
 * and so the sandbox path is the same call with a different execution. */
export type ModelCall = (
  request: ModelCallRequest,
) => AsyncIterable<ModelStreamChunk>;

/**
 * The thread store, as the pipeline needs it. Mirrors the chat tables: a
 * generation row exists exactly while a turn is in flight, and its heartbeat
 * is what distinguishes a live stream from a crashed one.
 */
export interface TurnStore {
  appendMessage(message: {
    organizationId: string;
    threadId: string;
    role: ChatMessage['role'];
    parts: ChatMessage['parts'];
    model?: string;
    providerSlug?: string;
    usage?: TurnUsage;
    blockedReason?: string;
    /** A hard failure (provider error, stream timeout) — distinct from a
     * guardrail block; rendered as an error and counted as one. */
    error?: string;
    /** Older history was dropped assembling this turn's context — recorded
     * silently on the reply row for telemetry; never rendered. */
    truncation?: { droppedMessages: number };
    /** The API key that sent a user message: naming the thread it opens is
     * the key's spend too. */
    apiKeyId?: string;
    /** A guardrail refused this user message: a thread it opens is named
     * from its own words, never by sending them to a model. */
    nameWithoutModel?: boolean;
  }): Promise<{ id: string; sequence: number }>;
  /** Persist streaming progress: the full cleared text (and reasoning) so
   * far, which doubles as the turn's proof of life. Called once per cleared
   * chunk; the store throttles its writes and the finalize call carries the
   * authoritative text, so a skipped or failed write can never lose the
   * tail. */
  streamProgress(update: {
    organizationId: string;
    threadId: string;
    messageId?: string;
    text: string;
    reasoning?: string;
    /** Bypass the store's write throttle — the first non-empty persist, the
     * flush after transform.flush(), and the tail RESET at a tool-round
     * boundary, which must land before the round's text lands on the parts. */
    flush?: boolean;
    /** A stalled stream asking whether the user hit Stop: held only to the
     * store's shortest write gap, never the longer one a long reply earns. */
    poll?: boolean;
  }): Promise<void | { cancelRequested?: boolean }>;
  /**
   * Persist the turn's settled parts so far — the text segments, tool calls,
   * and tool results earlier rounds produced. Called once per settled part
   * batch (a few times a turn, never per chunk), with the AUTHORITATIVE
   * parts-so-far, so a repeated write is idempotent and a crash keeps
   * everything already settled.
   */
  updateAssistantParts(update: {
    organizationId: string;
    threadId: string;
    messageId: string;
    parts: readonly MessagePart[];
  }): Promise<void>;
  /** Settle the placeholder assistant message the turn streamed into. An
   * absent `text` keeps whatever the throttled streaming writes persisted —
   * the shape a mid-stream failure wants. */
  finalizeAssistantMessage(message: {
    organizationId: string;
    threadId: string;
    messageId: string;
    text?: string;
    /** The model's reasoning, settled as a display-only part. */
    reasoning?: string;
    /** The COMPLETE ordered parts of the settled message — text segments,
     * tool calls, and tool results included. When present it is authoritative
     * and `text`/`reasoning` are display metadata only. */
    parts?: readonly MessagePart[];
    model?: string;
    providerSlug?: string;
    usage?: TurnUsage;
    blockedReason?: string;
    error?: string;
    /** The user stopped the turn: the row settles as `cancelled` with what
     * streamed (parts, text, usage), never as `complete`. */
    cancelled?: true;
  }): Promise<void>;
  /**
   * Open the turn in ONE transaction: append the user's message, create the
   * assistant placeholder the turn streams into, and begin the generation
   * row. A single store round-trip where three ran before — every round-trip
   * from the action host is an authenticated syscall, and the setup wait the
   * message-info panel reports is their sum. Atomic, so a failure can never
   * strand a user message whose reply will not arrive, or a placeholder with
   * no generation row.
   *
   * The generation row IS the at-most-one-turn gate: opening it is a claim,
   * and a thread whose row already exists rejects with {@link
   * ThreadBusyError} — the whole open rolls back, so the loser leaves no
   * message behind and never touches the winner's row. A read-before-write
   * check in the caller is only a fast path; this is the guard.
   */
  beginTurn(setup: {
    organizationId: string;
    threadId: string;
    /** The user turn's parts. Absent on a regenerate — the trailing user
     * row already exists and the turn only re-answers it. */
    userParts?: ChatMessage['parts'];
    /** Older history was dropped assembling this turn's context — recorded
     * silently on the reply row for telemetry; never rendered. */
    truncation?: { droppedMessages: number };
    /** What the turn may spend in its first round. A host that enforces
     * budget caps holds it for as long as the generation row lives, and
     * refuses the open when a cap that binds the sender is already reached,
     * counting what every other live turn holds. */
    spend?: TurnSpend;
    /** What names the conversation when this message opens it, where that
     * is not the message as written: its words after the skills it chose. */
    titleText?: string;
  }): Promise<{
    userMessage?: { id: string; sequence: number };
    /** The placeholder the turn streams into. */
    assistantMessage: { id: string; sequence: number };
  }>;
  /**
   * Raise the turn's hold before a further tool round: the opening held the
   * first round's worst case, and every round is booked only when the turn
   * settles, so each later round adds its own — the transcript as it now
   * stands plus the round's output reserve — and a send racing this turn
   * counts what it may still spend. A turn admitted at its open runs to its
   * end; the hold is not a second admission. Optional: a host that enforces
   * no budget caps holds nothing.
   */
  holdNextRound?(round: {
    organizationId: string;
    threadId: string;
    tokens: number;
    costCents: number;
  }): Promise<void>;
  /** Deletes the row: its absence is what tells every reader the turn
   * settled. Runs whether the turn succeeded, refused, or threw. */
  endGeneration(generation: {
    organizationId: string;
    threadId: string;
  }): Promise<void>;
}

/** What an opening turn may spend, on whose behalf. An estimate, not a
 * bill: the prompt as assembled plus the output reserve, at the model's
 * catalog rates (0 cents for a model the catalog does not price). The
 * booked usage replaces it once the turn settles. */
export interface TurnSpend {
  readonly userId: string;
  /** The projects captured with this request, also used by its settlement.
   * An empty array is authoritative: refiling never changes a live bill. */
  readonly projectIds?: readonly string[];
  /** The API key that authenticated the turn, when one did. */
  readonly apiKeyId?: string;
  readonly tokens: number;
  readonly costCents: number;
}

/** The one sentence every lane answers a concurrent send with. */
export const THREAD_BUSY_REASON =
  'This conversation is already generating a response.';

/**
 * `beginTurn` found another turn's generation row on the thread and opened
 * nothing: its transaction rolled back, so the losing send leaves no user
 * message, no placeholder, and never rebinds or deletes the winner's row.
 * Raised BEFORE the pipeline's settle block, so the loser never runs the
 * `endGeneration` that would close the winner's turn. Hosts answer it as a
 * refusal, never as an internal error.
 */
export class ThreadBusyError extends Error {
  readonly code = 'THREAD_BUSY' as const;
  readonly threadId: string;
  constructor(threadId: string) {
    super(THREAD_BUSY_REASON);
    this.name = 'ThreadBusyError';
    this.threadId = threadId;
  }
}

export interface UsageLedgerEntry {
  readonly organizationId: string;
  readonly userId: string;
  /** The API key that authenticated the turn — booked so the key's own
   * budget caps see its spend. Absent for a session turn. */
  readonly apiKeyId?: string;
  readonly agentSlug?: string;
  readonly model: string;
  readonly provider: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  /** The prompt-cache hits among `inputTokens`, when the provider reported
   * them — priced at the catalog's cache-hit rate by the ledger. */
  readonly cachedInputTokens?: number;
  /** The prompt-cache writes among `inputTokens`, when the provider bills
   * them apart — priced at the catalog's cache-write rate by the ledger. */
  readonly cacheWriteInputTokens?: number;
  /** The projects the spend belongs to — a chat's thread's, an automation
   * step's run's: it is theirs too, which their `project` budget rules
   * measure. */
  readonly projectIds?: readonly string[];
}

export interface UsageLedger {
  record(entry: UsageLedgerEntry): Promise<void>;
}

/** The agent the turn talks to, already loaded and validated by the host. */
export interface ResolvedAgent extends AgentInstructions {
  readonly slug: string;
}

// ---------------------------------------------------------------- requests

/** One file riding the user's message — already uploaded and org-verified by
 * the host; the pipeline persists it as an attachment part and the wire
 * inlines it for a vision model. */
export interface TurnAttachment {
  /** Blob reference: a Convex `_storage` id or an `s3:` ref. */
  readonly fileId: string;
  readonly fileName: string;
  readonly fileType: string;
  readonly fileSize: number;
}

export interface TurnRequest {
  readonly organizationId: string;
  readonly userId: string;
  /** The API key that authenticated the turn (REST); absent in the app. */
  readonly apiKeyId?: string;
  readonly threadId: string;
  /** The project the thread belongs to, when it belongs to one: the turn's
   * spend is booked as the project's too. */
  readonly projectId?: string;
  /** What the user just sent. */
  readonly userText: string;
  /** Files riding the user's message, oldest gesture first. The HOST owns
   * validating them (org ownership, count, type) before the turn starts. */
  readonly attachments?: readonly TurnAttachment[];
  /** The conversation so far, oldest first, excluding `userText`. */
  readonly history: readonly ChatMessage[];
  readonly locale: string;
  /** The caller fixed the reply language (see `ContextInput.localeFixed`):
   * the reply is written in `locale` whatever language the user writes in. */
  readonly localeFixed?: boolean;
  readonly agent?: ResolvedAgent;
  /** A sub-agent turn skips the org's mandatory instructions — the turn that
   * spawned it already applied them. */
  readonly isSubAgentTurn?: boolean;
  readonly mandatoryInstructions?: string;
  /** The person's own standing instructions, already gated by the host (see
   * `ContextInput.customInstructions`); they ride after the cache breakpoint. */
  readonly customInstructions?: string;
  /** How this person hands work to an agent (`ContextInput.taskHandover`);
   * the app's chat only. */
  readonly taskHandover?: TaskHandover;
  readonly toolDocs?: readonly ToolDoc[];
  /** The skills the turn may load (`ContextInput.skillCatalog`); only a
   * turn that offers the skill tools passes any. */
  readonly skillCatalog?: readonly SkillCatalogEntry[];
  /** The skills the person chose for this reply (`lib/skills/slash.ts`),
   * already kept to what the catalog holds. Each is read with `load_skill`
   * before the model's first round — a step on the reply like any other,
   * which costs no round of the model's — unless the conversation already
   * shows it read; the context then names the choice. */
  readonly chosenSkills?: readonly string[];
  /** The project a project-bound thread belongs to — named in the prompt as
   * the scope its tools work inside (the executor enforces that boundary
   * server-side). Absent for an unbound thread. */
  readonly project?: ProjectContext;
  /** The explicitly chosen model. Never inferred. */
  readonly model: ModelCatalogEntry;
  /** The user's reasoning-effort pick for this turn. Absent — and any pick on
   * a model with no reasoning capability — samples the default. */
  readonly reasoningEffort?: ReasoningEffort;
  /** The caller's own reply ceiling in tokens — a per-turn cap under the
   * model's declared one (never above it), so a machine caller can bound
   * what one turn may spend. Absent samples the model's default. */
  readonly maxOutputTokens?: number;
  readonly credential: CredentialAuth;
  readonly executionMode: ExecutionMode;
  /**
   * False when the user message ALREADY sits at the end of the thread — a
   * regenerate re-runs it rather than appending it twice. The guardrails
   * still run on `userText` (policy applies to re-runs too); only the
   * persistence of the user turn is skipped.
   */
  readonly appendUserMessage?: boolean;
  /**
   * Audio/video transcript appendix for the MODEL-facing newest user turn.
   * Appended after the (filtered) typed text in context assembly only — the
   * stored bubble keeps `userText` so the optimistic send can adopt by exact
   * text and the reader sees what they typed.
   */
  readonly audioTranscriptAppendix?: string;
  /**
   * Attachment appendix for the MODEL-facing newest user turn: names each
   * attached document and the knowledge-tool ref that reads it, and each
   * attached image and the ref a tool that takes files is handed. Same
   * contract as `audioTranscriptAppendix` — context assembly only, never
   * stored.
   */
  readonly attachmentAppendix?: string;
  /** Requested harness for sandbox mode; a subscription credential brings its
   * own and refuses any other. */
  readonly harness?: string;
  readonly budget?: ContextBudget;
  /** Turns the bounded history read already omitted — folded into the
   * truncation notice. */
  readonly historyOmittedCount?: number;
  readonly signal?: AbortSignal;
  /** The host meant to offer work tools and could not (`TurnUsage`): the
   * settled reply carries the reason. */
  readonly workToolsUnavailable?: WorkToolsUnavailableReason;
  /** The project agent the reply speaks as, when it is not the chat
   * assistant: stamped on the reply's usage (`TurnUsage.agent`). */
  readonly author?: TurnAuthor;
}

/** The most models one turn may run on: the first and the replacements
 * {@link TurnDeps.reroute} names after a refusal. */
export const MAX_TURN_CANDIDATES = 3;

/** A model whose provider refused this turn before accepting it. */
export interface RefusedCandidate {
  readonly providerSlug: string;
  readonly modelId: string;
  /** The refusal as the provider said it, redacted (`describeChatError`). */
  readonly reason: string;
}

/** Another concrete pair to run the turn on: its catalog entry, the context
 * budget fitted to it, and the call that reaches it. */
export interface TurnReroute {
  readonly model: ModelCatalogEntry;
  readonly budget: ContextBudget;
  readonly call: ModelCall;
}

/** A first round's worst case: the prompt as assembled plus the output
 * reserve, priced at the model's rates — what a turn holds against the caps
 * before the round runs. */
function firstRoundWorstCase(
  request: TurnRequest,
  promptTokens: number,
): { tokens: number; costCents: number } {
  const reserveOutput = request.budget?.reserveOutputTokens ?? 0;
  return {
    tokens: promptTokens + reserveOutput,
    costCents: estimateCostCents(
      promptTokens,
      reserveOutput,
      request.model.pricing,
    ),
  };
}

export interface TurnDeps {
  /** The harness catalog a SANDBOX host resolves execution against. A
   * direct-only host (chat) omits it — the direct arm never consults it. */
  readonly harnesses?: HarnessTable;
  readonly inputFilters?: readonly GuardrailFilter[];
  readonly outputFilters?: readonly GuardrailFilter[];
  readonly guardrailOptions?: GuardrailChainOptions;
  readonly model: ModelCall;
  readonly store: TurnStore;
  readonly usage: UsageLedger;
  /** The tool executor, when this lane equips tools. Absent runs the turn
   * as a plain single-shot answer. */
  readonly tools?: ChatToolExecutor;
  /** How many rounds may end in tool calls before the tools are withheld —
   * {@link MAX_TOOL_ROUNDS} unless the host's loadout needs more (a lane
   * with work tools passes {@link MAX_WORK_TOOL_ROUNDS}). */
  readonly maxToolRounds?: number;
  readonly now?: () => Date;
  /** Called with every cleared chunk — how a host forwards the stream. */
  readonly onChunk?: (text: string) => void;
  /**
   * Another model for a turn whose provider refused its first round before
   * accepting it, for the account ({@link isAccountRefusal}), given every
   * model refused so far, the newest last; `undefined` when none is left.
   * Only the chat lane's Auto passes it: a model the person named is the one
   * they asked for, and its refusal ends the turn.
   */
  readonly reroute?: (
    refused: readonly RefusedCandidate[],
  ) => Promise<TurnReroute | undefined>;
}

export type TurnOutcome =
  | {
      readonly status: 'completed';
      readonly steps: readonly TurnStep[];
      readonly text: string;
      readonly usage: TurnUsage;
      readonly context: AssembledContext;
      readonly execution: ExecutionResolution;
      /** The user stopped the turn; `text` holds what had streamed and the
       * row settled as `cancelled`. */
      readonly cancelled?: true;
    }
  | {
      readonly status: 'refused';
      readonly steps: readonly TurnStep[];
      /** Where it stopped. */
      readonly step: TurnStep;
      readonly reason: string;
      readonly refusal?: GuardrailRefusal;
      /**
       * Whether the transcript recorded the exchange — the user's message
       * and a blocked (or failed) assistant row. Every refusal the pipeline
       * itself makes is on the record; a host that refuses BEFORE the
       * pipeline (model resolution, access policy) writes nothing, and its
       * caller still holds the only copy of the text.
       */
      readonly persisted: boolean;
    };

// -------------------------------------------------------------------- steps

/**
 * Step 1. Everything the user sent passes the fixed chain before the model or
 * any tool sees it; the chain may rewrite the text (a PII mask), and a refusal
 * ends the turn here.
 */
async function runInputGuardrails(
  text: string,
  deps: TurnDeps,
): Promise<{ text: string; refusal?: GuardrailRefusal }> {
  const result = await runGuardrailChain(
    text,
    'input',
    deps.inputFilters ?? [],
    deps.guardrailOptions,
  );
  return { text: result.text, refusal: result.refusal };
}

/**
 * Step 2. The agent is already resolved by the host (it owns config loading);
 * what this step decides is EXECUTION — whether the chosen (model, credential)
 * pair runs directly or in a sandbox harness, per the one case split every
 * caller shares.
 */
function resolveAgentAndExecution(
  request: TurnRequest,
  deps: TurnDeps,
): { agent?: ResolvedAgent; execution: ExecutionResolution } {
  const execution = resolveExecution(
    {
      model: request.model,
      credential: request.credential,
      mode: request.executionMode,
      harness: request.harness,
    },
    deps.harnesses ?? NO_HARNESSES,
  );
  return { agent: request.agent, execution };
}

/**
 * Step 3. One contract, one order — see `context.ts`. The user's (already
 * filtered) message is appended to the history as the newest turn.
 */
/** The newest user turn's parts: the (filtered) text plus one attachment
 * part per file. Images share this derivation between the stored bubble and
 * the model wire; audio/video transcripts ride `audioTranscriptAppendix` on
 * the model-facing turn only. */
export function userTurnParts(
  filteredUserText: string,
  attachments: readonly TurnAttachment[] | undefined,
): MessagePart[] {
  return [
    { type: 'text', text: filteredUserText },
    ...(attachments ?? []).map((attachment): MessagePart => ({
      type: 'attachment',
      name: attachment.fileName,
      mediaType: attachment.fileType,
      fileId: attachment.fileId,
      sizeBytes: attachment.fileSize,
    })),
  ];
}

function assembleTurnContext(
  request: TurnRequest,
  filteredUserText: string,
  now: Date,
  /** Input a round carries beside the context (the chosen skills, then the
   * reply's own calls and results): the history gives it room. */
  reservedTokens = 0,
): AssembledContext {
  const appendix =
    (request.audioTranscriptAppendix ?? '') +
    (request.attachmentAppendix ?? '') +
    (request.localeFixed === true ? fixedLocaleNotice(request.locale) : '') +
    turnClockNotice(now);
  const modelFacingText =
    appendix.length > 0 ? filteredUserText + appendix : filteredUserText;
  const history: ChatMessage[] = [
    ...request.history,
    {
      role: 'user',
      parts: userTurnParts(modelFacingText, request.attachments),
    },
  ];
  return assembleContext({
    organizationId: request.organizationId,
    mandatoryInstructions: request.mandatoryInstructions,
    isSubAgentTurn: request.isSubAgentTurn,
    agent: request.agent,
    locale: request.locale,
    ...(request.localeFixed === true ? { localeFixed: true } : {}),
    toolDocs: request.toolDocs,
    ...(request.project !== undefined ? { project: request.project } : {}),
    ...(request.customInstructions !== undefined
      ? { customInstructions: request.customInstructions }
      : {}),
    ...(request.taskHandover !== undefined
      ? { taskHandover: request.taskHandover }
      : {}),
    ...(request.skillCatalog !== undefined
      ? { skillCatalog: request.skillCatalog }
      : {}),
    ...(request.chosenSkills !== undefined && request.chosenSkills.length > 0
      ? { chosenSkills: request.chosenSkills }
      : {}),
    history,
    ...(request.historyOmittedCount !== undefined
      ? { historyOmittedCount: request.historyOmittedCount }
      : {}),
    budget: lessInput(
      request.budget ?? {
        maxTokens: request.model.contextWindow,
        // The reserve mirrors what the wire will actually request, so budget
        // and reality can never disagree.
        reserveOutputTokens: fitSamplingToWindow(
          resolveTurnSampling(
            request.model,
            request.reasoningEffort,
            outputCap(request.maxOutputTokens),
          ),
          request.model.contextWindow,
        ).maxTokens,
      },
      reservedTokens,
    ),
  });
}

/** `budget` with `tokens` of its window already spoken for. */
function lessInput(budget: ContextBudget, tokens: number): ContextBudget {
  return tokens === 0
    ? budget
    : { ...budget, maxTokens: Math.max(0, budget.maxTokens - tokens) };
}

/** The caller's reply ceiling as `resolveTurnSampling` takes it — an empty
 * option set when none was given. */
function outputCap(maxOutputTokens: number | undefined): {
  maxOutputTokens?: number;
} {
  return maxOutputTokens === undefined ? {} : { maxOutputTokens };
}

/** What one model round may carry beyond the shared request: the working
 * transcript (which grows as tool rounds settle), the tools on offer, and the
 * cancel channel. */
interface StreamRoundOptions {
  /** The transcript for THIS round. The first round streams the assembled
   * history; later rounds append the turn's settled parts. */
  readonly messages: readonly ChatMessage[];
  readonly tools?: readonly WireTool[];
  /** `tools` are listed but may not be called ({@link
   * ModelCallRequest.toolsWithheld}). */
  readonly toolsWithheld?: boolean;
  readonly signal?: AbortSignal;
  /** Invoked once when the store reports a user cancel; the caller aborts
   * the round's signal in response. */
  readonly onCancelRequested?: () => void;
  /** Filled in as the round streams, so a round that throws still tells the
   * caller what it consumed. */
  readonly observed?: RoundObservation;
}

/**
 * What one round's stream has shown so far. The round's own result carries
 * the same figures when it returns; this copy is for the round that THROWS
 * instead — an error the provider reported inside an opened stream, a stall,
 * a dropped connection — whose prompt the provider read and whose partial
 * answer it wrote all the same.
 */
interface RoundObservation {
  /** The provider accepted the request (`onAccepted`), or a chunk arrived. */
  accepted: boolean;
  /** Nonempty answer data (text, reasoning, a tool call begun or settled)
   * or positive reported usage arrived. */
  answered: boolean;
  /** The model's text as it arrived, before the output guardrails. */
  text: string;
  reasoning: string;
  /** The last usage the provider reported on this round. */
  reportedUsage?: TurnUsage;
  /** Where the round was served, as far as the response said. */
  servedBy?: ServedBy;
}

/** How often a stalled stream re-asks the store whether the user hit Stop.
 * Longer than the store's shortest write gap — which is all a poll is held
 * to, however long the reply — so nearly every poll is a real read; short
 * enough that Stop answers within a second even when the provider is
 * between bytes. */
const CANCEL_POLL_INTERVAL_MS = 750;

const CANCEL_POLL_TICK = Symbol('cancel-poll-tick');

/** Race one pending chunk read against the cancel-poll clock. The pending
 * read is REUSED across ticks (never re-issued — a dropped read would lose
 * its chunk), and the timer clears the moment the chunk wins so a fast
 * stream never accumulates timers. */
function raceCancelPoll<T>(
  pending: Promise<T>,
  intervalMs: number,
): Promise<T | typeof CANCEL_POLL_TICK> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    pending.finally(() => clearTimeout(timer)),
    new Promise<typeof CANCEL_POLL_TICK>((resolve) => {
      timer = setTimeout(() => resolve(CANCEL_POLL_TICK), intervalMs);
    }),
  ]);
}

/**
 * Steps 4 and 5. The stream and the output guardrails interleave by design:
 * each buffered segment is filtered BEFORE it is handed to the client, because
 * text already on the wire cannot be taken back. The stream step pulls chunks;
 * the output-guardrails step settles the final segment and the verdict.
 *
 * One call is ONE model round. The tool loop in `runTurn` calls it again with
 * an extended transcript after executing the round's tool calls.
 */
async function streamWithOutputGuardrails(
  request: TurnRequest,
  context: AssembledContext,
  execution: ExecutionResolution,
  /** The sampling for THIS round: the turn's, or a later tool round's
   * re-fit to what the caller's per-turn cap has left — see `runTurn`. */
  sampling: TurnSampling,
  deps: TurnDeps,
  /** The placeholder assistant message the cleared text streams into. */
  assistantMessageId?: string,
  round: StreamRoundOptions = { messages: context.messages },
): Promise<{
  text: string;
  /** The model's accumulated reasoning ("thinking") text, when any. */
  reasoning?: string;
  /** The tool calls the model ended the round with, when any. */
  toolCalls?: readonly ToolCallRequest[];
  refusal?: GuardrailRefusal;
  /** The user asked the turn to stop; `text` holds what streamed. */
  cancelled?: boolean;
  reportedUsage?: TurnUsage;
  /** Why the model stopped this round, when the provider said. */
  finishReason?: TurnFinishReason;
  /** When the first provider text SSE arrived — the TTFT anchor. */
  firstChunkAtMs?: number;
  /** When the first reasoning delta arrived, when the round produced any. */
  firstReasoningAtMs?: number;
  /** When this round dispatched its model call — the setup boundary. */
  roundStartedAtMs: number;
  /** Where the round was served, when the response said. */
  servedBy?: ServedBy;
}> {
  const transform = createOutputTransform(deps.outputFilters ?? [], {
    ...deps.guardrailOptions,
  });
  const now = deps.now ?? (() => new Date());
  const roundStartedAtMs = now().getTime();
  let cleared = '';
  let reasoning = '';
  let toolCalls: readonly ToolCallRequest[] | undefined;
  let reportedUsage: TurnUsage | undefined;
  let finishReason: TurnFinishReason | undefined;
  let firstChunkAtMs: number | undefined;
  let firstReasoningAtMs: number | undefined;
  let servedBy: ServedBy | undefined;
  let cancelled = false;
  let persistedNonEmpty = false;
  const observed: RoundObservation = round.observed ?? {
    accepted: false,
    answered: false,
    text: '',
    reasoning: '',
  };

  const emit = (chunk: {
    text: string;
    refusal?: GuardrailRefusal;
  }): boolean => {
    if (chunk.text.length > 0) {
      cleared += chunk.text;
      deps.onChunk?.(chunk.text);
    }
    return chunk.refusal === undefined;
  };

  /** Stream the accumulated text into the generation row. One throttled
   * write doubles as the turn's heartbeat AND the cancel channel — the store
   * answers with the row's cancel flag. The finalize call is the
   * authoritative write, so a failure here must not end the turn. */
  const persistProgress = async (
    options: { flush?: boolean; poll?: boolean } = {},
  ): Promise<void> => {
    const isNonEmpty = cleared.length > 0 || reasoning.length > 0;
    if (!options.poll && !options.flush && !isNonEmpty) {
      return;
    }
    try {
      const flush =
        options.flush === true || (isNonEmpty && !persistedNonEmpty);
      const progress = await deps.store.streamProgress({
        organizationId: request.organizationId,
        threadId: request.threadId,
        messageId: assistantMessageId,
        text: cleared,
        ...(reasoning.length > 0 ? { reasoning } : {}),
        ...(flush ? { flush: true } : {}),
        ...(options.poll === true ? { poll: true } : {}),
      });
      if (isNonEmpty) persistedNonEmpty = true;
      if (progress?.cancelRequested === true && !cancelled) {
        cancelled = true;
        round.onCancelRequested?.();
      }
    } catch (error) {
      console.warn(
        `[chat] streaming progress write failed: ${error instanceof Error ? error.message : 'unknown'}`,
      );
    }
  };

  try {
    const stream = deps.model({
      organizationId: request.organizationId,
      model: request.model.id,
      providerSlug: request.model.provider,
      system: context.system,
      systemParts: [context.stablePrefix, context.volatileSuffix].filter(
        (part) => part.length > 0,
      ),
      messages: round.messages,
      ...(round.tools !== undefined ? { tools: round.tools } : {}),
      ...(round.toolsWithheld === true ? { toolsWithheld: true } : {}),
      execution,
      sampling,
      // The catalog's own capability flag decides whether image attachments
      // are inlined on the wire — the pipeline resolves it here so the host
      // never re-derives capability from a model id. The tool API likewise.
      vision: request.model.supportsVision,
      ...(request.model.toolCallingApi !== undefined
        ? { toolCallingApi: request.model.toolCallingApi }
        : {}),
      signal: round.signal ?? request.signal,
      onAccepted: () => {
        observed.accepted = true;
      },
    });
    // A manual iterator instead of `for await`: each next() races the
    // cancel poll below, so Stop stays responsive while the provider is
    // BETWEEN bytes — the first-byte wait and long thinking stalls are
    // exactly when a user reaches for it, and a per-chunk check alone
    // would leave the click unanswered until the stream resumed.
    const iterator = stream[Symbol.asyncIterator]();
    let pending = iterator.next();
    for (;;) {
      const winner = await raceCancelPoll(pending, CANCEL_POLL_INTERVAL_MS);
      if (winner === CANCEL_POLL_TICK) {
        // The progress write doubles as the cancel read; between real
        // writes the store's throttle answers from its last verdict.
        // Empty polls still write — Stop must land while the provider
        // is between bytes, including before any text exists.
        await persistProgress({ poll: true });
        if (!cancelled) continue;
        // The abort is already in flight (persistProgress fired the
        // round's cancel hook). Silence the abandoned read and close the
        // stream WITHOUT awaiting either — a provider that ignores the
        // abort must not be able to hold the stop hostage.
        void pending.then(
          () => undefined,
          () => undefined,
        );
        void iterator.return?.().then(
          () => undefined,
          () => undefined,
        );
        break;
      }
      if (winner.done === true) break;
      const chunk = winner.value;
      // A chunk proves the stream opened. Empty metadata (including a
      // zero-count usage frame) does not prove the request consumed tokens:
      // a provider can still refuse it before any answer. Once some answer
      // — a tool call the model only began included — or positive usage
      // arrived, later metadata cannot undo that evidence.
      observed.accepted = true;
      if (
        chunk.text.length > 0 ||
        (chunk.reasoning?.length ?? 0) > 0 ||
        (chunk.toolCalls?.length ?? 0) > 0 ||
        chunk.toolCallStarted === true ||
        (chunk.usage?.inputTokens ?? 0) > 0 ||
        (chunk.usage?.outputTokens ?? 0) > 0
      ) {
        observed.answered = true;
      }
      observed.text += chunk.text;
      if (chunk.reasoning !== undefined) observed.reasoning += chunk.reasoning;
      if (chunk.usage) observed.reportedUsage = chunk.usage;
      if (chunk.usage) reportedUsage = chunk.usage;
      if (chunk.serving !== undefined) {
        servedBy = mergeServedBy(servedBy, chunk.serving);
        observed.servedBy = servedBy;
      }
      if (chunk.finishReason !== undefined) finishReason = chunk.finishReason;
      if (chunk.toolCalls !== undefined) toolCalls = chunk.toolCalls;
      // Reasoning bypasses the output guardrails: it is display-only, never
      // wire-replayed, and holding the answer hostage to filtered thinking
      // would block replies whose visible text is clean.
      if (chunk.reasoning !== undefined) {
        firstReasoningAtMs ??= now().getTime();
        reasoning += chunk.reasoning;
      }
      // TTFT is first provider text SSE, before the output transform.
      // A no-op filter must not delay the stamp; a filtering host still
      // records when the model spoke, not when the buffer cleared.
      if (chunk.text.length > 0) {
        firstChunkAtMs ??= now().getTime();
      }
      const checked = await transform.push(chunk.text);
      if (!emit(checked)) {
        await iterator.return?.().then(
          () => undefined,
          () => undefined,
        );
        return {
          text: cleared,
          ...(reasoning.length > 0 ? { reasoning } : {}),
          refusal: checked.refusal,
          reportedUsage,
          firstChunkAtMs,
          firstReasoningAtMs,
          roundStartedAtMs,
          ...(servedBy !== undefined ? { servedBy } : {}),
        };
      }
      await persistProgress();
      if (cancelled) {
        await iterator.return?.().then(
          () => undefined,
          () => undefined,
        );
        break;
      }
      // Pull the next chunk only AFTER the body finished — the same
      // lockstep `for await` kept, so the producer never runs ahead of
      // the guardrail/persist work on the chunk before it.
      pending = iterator.next();
    }
  } catch (error) {
    // A cancel aborts the in-flight fetch; the resulting AbortError is the
    // stop working, not a failure. Anything else stays fatal to the round.
    if (!cancelled) throw error;
  }

  if (cancelled) {
    return {
      text: cleared,
      ...(reasoning.length > 0 ? { reasoning } : {}),
      cancelled: true,
      reportedUsage,
      firstChunkAtMs,
      firstReasoningAtMs,
      roundStartedAtMs,
      ...(servedBy !== undefined ? { servedBy } : {}),
    };
  }

  const tail = await transform.flush();
  if (!emit(tail)) {
    return {
      text: cleared,
      ...(reasoning.length > 0 ? { reasoning } : {}),
      refusal: tail.refusal,
      reportedUsage,
      firstChunkAtMs,
      firstReasoningAtMs,
      roundStartedAtMs,
      ...(servedBy !== undefined ? { servedBy } : {}),
    };
  }
  // Flush may have just cleared a short tail that never hit minFlushChars.
  // Persist the accumulated text so the UI sees it before finalize, and
  // so a throw after this point still has streamText for rescue. The write
  // is also a cancel read: a Stop it reports ends the round here, so the
  // tool loop never settles calls for a turn the user already stopped.
  await persistProgress({ flush: true });
  return {
    text: cleared,
    ...(reasoning.length > 0 ? { reasoning } : {}),
    ...(toolCalls !== undefined && toolCalls.length > 0 ? { toolCalls } : {}),
    ...(cancelled ? { cancelled: true } : {}),
    reportedUsage,
    ...(finishReason !== undefined ? { finishReason } : {}),
    firstChunkAtMs,
    firstReasoningAtMs,
    roundStartedAtMs,
    ...(servedBy !== undefined ? { servedBy } : {}),
  };
}

/**
 * The result a tool call gets when the user stopped the reply before it
 * ran. Every call the model made MUST be answered on the record: both wire
 * dialects reject a transcript whose tool call has no result, so one
 * unanswered call would fail every later send and regenerate on the
 * thread with a provider 400 the user cannot repair.
 */
export const TOOL_CALL_STOPPED_OUTPUT = {
  status: 'cancelled',
  message: 'The user stopped the reply before this tool ran.',
} as const;

/**
 * What a call in a round the output cap cut settles with, in place of an
 * execution. The cap truncated the model's output mid-call: the arguments
 * are whatever fitted — `{}` with the raw text kept when they no longer
 * parse, a call that looks whole when the cut fell after it — and neither
 * is a request the model finished making. Running it answered a question
 * nobody asked and then let the next round settle `stop` over a cut reply.
 * Same shape as the executor's own `invalid_args`, so the model reads it
 * the way it reads any correctable failure.
 */
export const CAP_CUT_CALL_OUTPUT = {
  status: 'invalid_args',
  message:
    'The arguments were cut by the reply cap (maxOutputTokens, or the ' +
    'model’s own ceiling); the call did not run.',
} as const;

/**
 * The same withholding for a call whose arguments DID parse whole: the cap
 * ended the round right after them, so the request was never finished —
 * but nothing about the arguments was cut, and the record said it was
 * (2026-09-14 evaluation, g6-3), sending a reader after a tokenizer bug
 * that does not exist. Same `invalid_args` status: the model reads it as
 * correctable and re-issues the call if it still wants it.
 */
export const CAP_WITHHELD_CALL_OUTPUT = {
  status: 'invalid_args',
  message:
    'The reply cap (maxOutputTokens, or the model’s own ceiling) ended this ' +
    'round right after these arguments were complete; the call was withheld ' +
    'and did not run — re-issue it if it is still needed.',
} as const;

/** Cost of a turn in cents from the model's catalog pricing — fractional
 * cents, so a sub-cent turn keeps its precision. Absent pricing yields zero
 * rather than guessing a rate — an under-count is honest where a fabricated
 * one is not. The ONE cost formula: the usage ledger and the per-message
 * stamp both call it, so the two figures can never drift. The cached share
 * of the input (`cachedInputTokens`, what the provider reported as
 * prompt-cache hits) bills at the catalog's cache-hit price when it has one
 * — every vendor that reports hits discounts them, some a hundredfold —
 * and at the input rate otherwise. The share the provider wrote to its cache
 * (`cacheWriteInputTokens`, which Anthropic bills apart and above the input
 * rate) bills at the catalog's cache-write price when it has one, and at the
 * input rate otherwise. */
export function estimateCostCents(
  inputTokens: number,
  outputTokens: number,
  pricing: ModelCatalogEntry['pricing'] | undefined,
  cachedInputTokens = 0,
  cacheWriteInputTokens = 0,
): number {
  if (!pricing) return 0;
  // Clamped: a provider payload that reports more hits (or writes) than input
  // tokens must not bill negative input.
  const cached = Math.min(Math.max(cachedInputTokens, 0), inputTokens);
  const written = Math.min(
    Math.max(cacheWriteInputTokens, 0),
    inputTokens - cached,
  );
  const cacheReadCentsPerMillion =
    pricing.cacheReadCentsPerMillion ?? pricing.inputCentsPerMillion;
  const cacheWriteCentsPerMillion =
    pricing.cacheWriteCentsPerMillion ?? pricing.inputCentsPerMillion;
  const cents =
    ((inputTokens - cached - written) / 1_000_000) *
      pricing.inputCentsPerMillion +
    (cached / 1_000_000) * cacheReadCentsPerMillion +
    (written / 1_000_000) * cacheWriteCentsPerMillion +
    (outputTokens / 1_000_000) * pricing.outputCentsPerMillion;
  // Rounded to a millionth of a cent: the doubles the rates produce carry
  // binary noise (`0.042601999999999994`) that reached the wire and the
  // ledger alike, and a booked figure means a fixed scale.
  return Math.round(cents * 1e6) / 1e6;
}

/**
 * One round's counts: what the provider reported, else the platform's own
 * estimate at the rates the context assembly uses — the system prompt,
 * every message on the wire, and the tool schemas the round offered (the
 * assistant's retrieval tools are most of a short turn's prompt; an
 * estimate that skipped them under-billed a cancelled turn by half). A
 * cancelled round is the mixed case: the abort cuts the stream before an
 * OpenAI usage frame (sent last) and after an Anthropic `message_start`
 * (input only), so each side is taken from the provider where it reported
 * a count and estimated where it did not. A round that failed inside its
 * stream is cut the same way. The estimated output is the text and
 * reasoning the round streamed, never a tool call's name or arguments — one
 * boundary for a finished round and a cut one, so a round that failed while
 * the model wrote a tool call is estimated at its prompt alone. `estimated`
 * marks any round that carries an estimate, so the stamp never passes one
 * off as a fact.
 */
function roundUsage(
  streamed: {
    text: string;
    reasoning?: string;
    cancelled?: boolean;
    /** The stream failed before its settle chunk: cut, like a cancel. */
    failed?: boolean;
    reportedUsage?: TurnUsage;
  },
  wire: {
    system: string;
    messages: readonly ChatMessage[];
    tools: readonly WireTool[] | undefined;
  },
): {
  input: number;
  output: number;
  cached?: number;
  cacheWrite?: number;
  reasoning?: number;
  estimated: boolean;
} {
  const reported = streamed.reportedUsage;
  const detail = {
    ...(reported?.cachedInputTokens !== undefined
      ? { cached: reported.cachedInputTokens }
      : {}),
    ...(reported?.cacheWriteInputTokens !== undefined
      ? { cacheWrite: reported.cacheWriteInputTokens }
      : {}),
    ...(reported?.reasoningTokens !== undefined
      ? { reasoning: reported.reasoningTokens }
      : {}),
  };
  if (
    reported !== undefined &&
    streamed.cancelled !== true &&
    streamed.failed !== true
  ) {
    return {
      input: reported.inputTokens,
      output: reported.outputTokens,
      ...detail,
      estimated: false,
    };
  }
  const inputReported = reported !== undefined && reported.inputTokens > 0;
  const outputReported = reported !== undefined && reported.outputTokens > 0;
  const estimatedInput =
    estimateTokens(wire.system) +
    wire.messages.reduce(
      (sum, message) => sum + estimateMessageTokens(message),
      0,
    ) +
    (wire.tools !== undefined && wire.tools.length > 0
      ? estimateJsonTokens(wire.tools)
      : 0);
  const estimatedOutput =
    estimateTokens(streamed.text) + estimateTokens(streamed.reasoning ?? '');
  return {
    input: inputReported ? reported.inputTokens : estimatedInput,
    output: outputReported ? reported.outputTokens : estimatedOutput,
    ...detail,
    estimated: !inputReported || !outputReported,
  };
}

/** The rounds' counts summed — see `summed` in `runTurn`. */
interface RoundSum {
  input: number;
  output: number;
  cached?: number;
  cacheWrite?: number;
  reasoning?: number;
  estimated?: true;
}

/** The counts a turn books and stamps for its summed rounds, priced at the
 * catalog rate by the ONE cost formula. The finish reason, timings and the
 * step-limit flag are the settle's to add. */
function summedUsage(
  summed: RoundSum,
  pricing: ModelCatalogEntry['pricing'] | undefined,
): TurnUsage {
  return {
    inputTokens: summed.input,
    outputTokens: summed.output,
    totalTokens: summed.input + summed.output,
    ...(summed.cached !== undefined
      ? { cachedInputTokens: summed.cached }
      : {}),
    ...(summed.cacheWrite !== undefined
      ? { cacheWriteInputTokens: summed.cacheWrite }
      : {}),
    ...(summed.reasoning !== undefined
      ? { reasoningTokens: summed.reasoning }
      : {}),
    ...(pricing !== undefined
      ? {
          costEstimateCents: estimateCostCents(
            summed.input,
            summed.output,
            pricing,
            summed.cached,
            summed.cacheWrite,
          ),
        }
      : {}),
    ...(summed.estimated === true ? { estimated: true } : {}),
  };
}

/**
 * Step 6. Usage is recorded for every turn that reached the model, refused
 * output included: the tokens were spent either way, and a ledger that only
 * counts good answers under-reports what the org is paying for.
 */
async function recordUsage(
  request: TurnRequest,
  usage: TurnUsage,
  deps: TurnDeps,
): Promise<void> {
  await deps.usage.record({
    organizationId: request.organizationId,
    userId: request.userId,
    ...(request.apiKeyId !== undefined ? { apiKeyId: request.apiKeyId } : {}),
    ...(request.projectId !== undefined
      ? { projectIds: [request.projectId] }
      : {}),
    agentSlug: request.agent?.slug,
    model: request.model.id,
    provider: request.model.provider,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    ...(usage.cachedInputTokens !== undefined
      ? { cachedInputTokens: usage.cachedInputTokens }
      : {}),
    ...(usage.cacheWriteInputTokens !== undefined
      ? { cacheWriteInputTokens: usage.cacheWriteInputTokens }
      : {}),
  });
}

// ----------------------------------------------------------------- the turn

/**
 * The call id of the turn's own read of a chosen skill: nine letters and
 * digits — the strictest spelling a provider accepts — from the reply's id
 * and the skill's place, so the turn's ids never meet another reply's.
 */
export function chosenSkillCallId(replyId: string, index: number): string {
  const tail = replyId
    .replace(/[^a-zA-Z0-9]/g, '')
    .slice(-6)
    .padStart(6, '0');
  return `sk${tail}${index % 10}`;
}

/** What the read of a chosen skill answered, kept until the reply exists
 * to carry it. */
interface ChosenSkillRead {
  readonly name: string;
  readonly output: unknown;
}

/**
 * Read each chosen skill. Every reply reads them again: a read earlier in
 * the conversation reaches the model only as the short copy the history
 * keeps of a tool result, too little to work from. A skill gone since it
 * was chosen answers not found, as any read would.
 */
async function readChosenSkills(
  names: readonly string[],
  executor: ChatToolExecutor,
  signal: AbortSignal | undefined,
): Promise<ChosenSkillRead[]> {
  const reads: ChosenSkillRead[] = [];
  for (const [index, name] of names.entries()) {
    const output = await executor.execute(
      { id: chosenSkillCallId('', index), name: 'load_skill', input: { name } },
      signal !== undefined ? { signal } : {},
    );
    reads.push({ name, output });
  }
  return reads;
}

/** The reads as the parts of the reply's opening step: a `load_skill` call
 * and its result per skill, with ids from the reply's own. */
function chosenSkillParts(
  reads: readonly ChosenSkillRead[],
  replyId: string,
): MessagePart[] {
  return reads.flatMap(({ name, output }, index): MessagePart[] => {
    const callId = chosenSkillCallId(replyId, index);
    return [
      {
        type: 'tool-call',
        callId,
        capabilityId: 'load_skill',
        input: { name },
      },
      {
        type: 'tool-result',
        callId,
        capabilityId: 'load_skill',
        output,
        structured: true,
      },
    ];
  });
}

/** The refs of the files `parts` show. */
function artifactRefs(parts: readonly MessagePart[]): string[] {
  return parts.flatMap((part) =>
    part.type === 'artifact' ? [part.fileId] : [],
  );
}

/**
 * Put a produced file on the reply. A document the reply already carries
 * under the same name was revised by a later call: the new version takes
 * the earlier one's place, so the person gets the file once, as it ended
 * up. Images are each a result of their own and always add.
 */
export function attachArtifact(
  parts: MessagePart[],
  artifact: Extract<MessagePart, { type: 'artifact' }>,
): void {
  if (!artifact.mediaType.startsWith('image/')) {
    const earlier = parts.findIndex(
      (part) =>
        part.type === 'artifact' &&
        part.name === artifact.name &&
        !part.mediaType.startsWith('image/'),
    );
    if (earlier !== -1) {
      parts[earlier] = artifact;
      return;
    }
  }
  parts.push(artifact);
}

/** The sentence a guardrail refusal is reported with — the chat turn's and
 * the model endpoints' alike (`backend/domains/model_api/guardrails.ts`). */
export function refusalReason(refusal: GuardrailRefusal): string {
  if (refusal.stepError) {
    return `The ${refusal.filterName} guardrail failed (${refusal.stepError}) and the policy is to refuse rather than let the message through.`;
  }
  const categories =
    refusal.categoryIds.length > 0
      ? ` (${refusal.categoryIds.join(', ')})`
      : '';
  return `Blocked by the ${refusal.filterName} guardrail${categories}.`;
}

/**
 * Run one turn. The generation row is created before the model call and
 * removed in a `finally`, so a thread can never be left looking like it is
 * still generating because a turn threw.
 */
export async function runTurn(
  request: TurnRequest,
  deps: TurnDeps,
): Promise<TurnOutcome> {
  const now = deps.now ?? (() => new Date());
  const turnStartedAtMs = now().getTime();
  const steps: TurnStep[] = [];

  /**
   * A pre-model refusal. The transcript still records the exchange: the
   * user's message lands first (as the chain left it — a mask applied by an
   * earlier step stays applied), then the refusal as a blocked assistant
   * row — so what was refused is visible, not silently dropped. A
   * regenerate (`appendUserMessage: false`) re-runs a message that is
   * already the thread's tail and appends only the refusal.
   */
  const refuse = async (
    step: TurnStep,
    reason: string,
    userText: string,
    refusal?: GuardrailRefusal,
  ): Promise<TurnOutcome> => {
    if (request.appendUserMessage !== false) {
      await deps.store.appendMessage({
        organizationId: request.organizationId,
        threadId: request.threadId,
        role: 'user',
        parts: userTurnParts(userText, request.attachments),
        ...(request.apiKeyId !== undefined
          ? { apiKeyId: request.apiKeyId }
          : {}),
        // What a guardrail refused never reaches a model, a title's either.
        ...(refusal !== undefined ? { nameWithoutModel: true } : {}),
      });
    }
    await deps.store.appendMessage({
      organizationId: request.organizationId,
      threadId: request.threadId,
      role: 'assistant',
      parts: [],
      blockedReason: reason,
    });
    return { status: 'refused', steps, step, reason, refusal, persisted: true };
  };

  steps.push('input-guardrails');
  const input = await runInputGuardrails(request.userText, deps);
  if (input.refusal) {
    return refuse(
      'input-guardrails',
      refusalReason(input.refusal),
      input.text,
      input.refusal,
    );
  }

  steps.push('resolve-execution');
  let { execution } = resolveAgentAndExecution(request, deps);
  if (execution.mode === 'refused') {
    return refuse('resolve-execution', execution.reason, input.text);
  }

  // The skills the person chose are read before the context is fitted:
  // their instructions ride the first round, so the history makes room for
  // them and the round's hold counts them.
  const chosenReads =
    deps.tools !== undefined
      ? await readChosenSkills(
          request.chosenSkills ?? [],
          deps.tools,
          request.signal,
        )
      : [];
  const chosenTokens =
    chosenReads.length === 0
      ? 0
      : estimateMessageTokens({
          role: 'assistant',
          parts: chosenSkillParts(chosenReads, ''),
        });

  steps.push('assemble-context');
  // One clock for every fit of this turn: a history that still fits a later
  // round goes out byte-identical, so a provider's prefix cache still holds.
  const assembledAt = now();
  let context = assembleTurnContext(
    request,
    input.text,
    assembledAt,
    chosenTokens,
  );

  // The assistant message exists BEFORE the stream starts: the turn streams
  // its cleared text into this row, so a reader watching the thread sees the
  // reply grow, and a mid-stream failure keeps the partial text it managed.
  // User message, placeholder, and generation row commit as ONE transaction —
  // the setup wait is a single authenticated round-trip, and no partial
  // combination of the three can survive a failure.
  // The skills a message chose say how to make the reply, not what the
  // conversation is about: its name comes from the words after them.
  const titleText = withoutLeadingSkillNames(
    input.text,
    new Set(request.chosenSkills ?? []),
  );
  // What the first round holds: the opening's worst case, raised when a
  // replacement model's is larger.
  let firstRoundHeld = firstRoundWorstCase(
    request,
    context.estimatedTokens + chosenTokens,
  );
  const opened = await deps.store.beginTurn({
    organizationId: request.organizationId,
    threadId: request.threadId,
    ...(request.appendUserMessage !== false
      ? { userParts: userTurnParts(input.text, request.attachments) }
      : {}),
    ...(request.appendUserMessage !== false && titleText !== input.text
      ? { titleText }
      : {}),
    // Silent observability: the reply records that its context was fitted
    // by dropping history. Never rendered — telemetry and debugging only.
    ...(context.truncation !== undefined
      ? { truncation: { droppedMessages: context.truncation.droppedMessages } }
      : {}),
    // The first round's worst case — the prompt as assembled plus the output
    // reserve — so parallel turns cannot all pass a cap the booked usage
    // alone says has room.
    spend: {
      userId: request.userId,
      projectIds: request.projectId !== undefined ? [request.projectId] : [],
      ...(request.apiKeyId !== undefined ? { apiKeyId: request.apiKeyId } : {}),
      ...firstRoundHeld,
    },
  });
  const placeholder = opened.assistantMessage;

  /** Timings for the message-info panel, all anchored at runTurn start —
   * the action host beginning the reply, not the user's click. Setup is
   * the wait before the first model round; TTFT is first provider text
   * SSE; duration is settle. Perceived wait is a separate client stamp. */
  const timings = (anchors: {
    firstChunkAtMs?: number;
    firstReasoningAtMs?: number;
    firstRoundStartedAtMs?: number;
  }) => ({
    durationMs: now().getTime() - turnStartedAtMs,
    ...(anchors.firstChunkAtMs !== undefined
      ? { timeToFirstTokenMs: anchors.firstChunkAtMs - turnStartedAtMs }
      : {}),
    ...(anchors.firstReasoningAtMs !== undefined
      ? {
          timeToFirstReasoningMs: anchors.firstReasoningAtMs - turnStartedAtMs,
        }
      : {}),
    ...(anchors.firstRoundStartedAtMs !== undefined
      ? { setupMs: anchors.firstRoundStartedAtMs - turnStartedAtMs }
      : {}),
  });

  /** Usage summed across rounds — every round bills its own full prompt.
   * A round that reports nothing is estimated at the same rates the
   * context assembly uses (`roundUsage`), and marks the sum estimated.
   * Cache and reasoning counts stay undefined until a round actually
   * reports one, so the stamp never invents a zero. Kept outside the `try`:
   * a turn that fails still owes what its rounds consumed. */
  const summed: RoundSum = { input: 0, output: 0 };
  let roundsSummed = 0;
  /** Where the rounds were served, as their responses said — stamped beside
   * the counts, on a failed reply too. */
  let serving = createServingTally(request.model.id);
  const servingStamp = (): { serving?: NonNullable<TurnUsage['serving']> } => {
    const stamp = serving.stamp();
    return stamp !== undefined ? { serving: stamp } : {};
  };
  const addRound = (round: ReturnType<typeof roundUsage>): void => {
    summed.input += round.input;
    summed.output += round.output;
    if (round.cached !== undefined) {
      summed.cached = (summed.cached ?? 0) + round.cached;
    }
    if (round.cacheWrite !== undefined) {
      summed.cacheWrite = (summed.cacheWrite ?? 0) + round.cacheWrite;
    }
    if (round.reasoning !== undefined) {
      summed.reasoning = (summed.reasoning ?? 0) + round.reasoning;
    }
    if (round.estimated) summed.estimated = true;
    roundsSummed += 1;
  };
  /** The round streaming right now, with the wire it was sent: what a
   * round that throws had consumed when it did. */
  let inFlight:
    | {
        observed: RoundObservation;
        wire: Parameters<typeof roundUsage>[1];
      }
    | undefined;
  /** The turn's usage went to the ledger (or was attempted) on the way to
   * a settle — a failure after that books nothing a second time. */
  let usageBooked = false;
  /** The models whose providers refused this turn before the one running
   * now, in the order they ran (`deps.reroute`). */
  const refused: RefusedCandidate[] = [];

  try {
    steps.push('stream');
    // The FIRST round's sampling, resolved before any chunk flows: the model
    // call, and nothing else, decides how to spell it on the wire. Fitted to
    // the same effective window the context budget used, so the reserve the
    // history made room for and the ceiling the wire requests never
    // disagree. A later tool round re-fits it to what the caller's per-turn
    // cap has left — see `roundSampling` in the loop.
    const sampling = fitSamplingToWindow(
      resolveTurnSampling(
        request.model,
        request.reasoningEffort,
        outputCap(request.maxOutputTokens),
      ),
      request.budget?.maxTokens ?? request.model.contextWindow,
    );

    // The turn's cancel channel: every throttled progress write reports the
    // row's cancel flag back; aborting the controller cuts the in-flight
    // provider fetch, and the turn settles with whatever streamed.
    const cancel = new AbortController();
    const roundSignal = request.signal
      ? AbortSignal.any([request.signal, cancel.signal])
      : cancel.signal;

    const executor = deps.tools;
    const maxToolRounds = deps.maxToolRounds ?? MAX_TOOL_ROUNDS;
    /** The files the turn's history already shows, by ref — known only
     * when the history holds the whole conversation: a trimmed window leaves
     * out replies that may still show a file above it. */
    const historyFileRefs =
      (request.historyOmittedCount ?? 0) > 0
        ? undefined
        : request.history.flatMap((message) => artifactRefs(message.parts));
    /** Parts settled by finished tool rounds, in authored order. */
    const settledParts: MessagePart[] = [];
    /** The TTFT anchor is the FIRST round's first provider text SSE;
     * reasoning and setup anchor the same way (first round wins). */
    let firstChunkAtMs: number | undefined;
    let firstReasoningAtMs: number | undefined;
    let firstRoundStartedAtMs: number | undefined;

    const persistSettledParts = async (): Promise<void> => {
      await deps.store.updateAssistantParts({
        organizationId: request.organizationId,
        threadId: request.threadId,
        messageId: placeholder.id,
        parts: [...settledParts],
      });
    };

    // The chosen skills' reads open the reply: a `load_skill` the turn made
    // for each, on the reply like the model's own, so the first round reads
    // their instructions and the step shows it.
    if (chosenReads.length > 0) {
      settledParts.push(...chosenSkillParts(chosenReads, placeholder.id));
      await persistSettledParts();
    }

    // The tool loop. Each pass is one model round: a round that ends in tool
    // calls settles its parts on the placeholder, executes the calls, and
    // streams again with the turn's parts appended to the transcript. Once
    // the round budget is spent the tools are withheld, so the model's only
    // move is to answer.
    let streamed: Awaited<ReturnType<typeof streamWithOutputGuardrails>>;
    let toolRounds = 0;
    /**
     * The CURRENT round's text and reasoning are already in `settledParts`.
     *
     * The loop settles a round before running its tools, then usually streams
     * again — so at finalize `streamed` holds the NEXT round's output and the
     * two never overlap. A round that breaks out AFTER settling (a cancel
     * mid-execution) leaves `streamed` pointing at what was just
     * settled, and appending it again printed the model's whole pre-tool
     * paragraph twice.
     */
    let roundSettled = false;
    /** The caller's per-turn reply cap ran out across the rounds: the round
     *  that would have started with nothing left was not run. */
    let capExhausted = false;
    /** Some round hit the output cap — the caller's or the model's own — so
     *  its text, or a tool call's arguments, were cut. */
    let anyRoundLength = false;
    /** This round's sampling: the turn's for the first round; for a later
     *  tool round, re-fitted at the end of the previous pass to what the
     *  caller's per-turn cap has left. */
    let roundSampling = sampling;
    for (;;) {
      // Each round starts un-settled; only the settle block below flips it,
      // and only for the round that is about to run its tools.
      roundSettled = false;
      const offeredTools =
        executor !== undefined && toolRounds < maxToolRounds
          ? executor.wireTools
          : undefined;
      // The round after the budget is spent may call nothing. Its transcript
      // still holds the earlier calls, and a wire that refuses those without
      // their definitions keeps them listed, with calls forbidden.
      const withheldTools =
        executor !== undefined && toolRounds >= maxToolRounds
          ? executor.wireTools
          : undefined;
      const toolsWithheld = withheldTools !== undefined;
      // The notice rides the wire only, never the store: the transcript
      // shows the answer, not the host steering the model toward it.
      const budgetNotice =
        executor === undefined
          ? undefined
          : toolRounds >= maxToolRounds
            ? TOOL_BUDGET_SPENT_NOTICE
            : toolRounds === maxToolRounds - 1
              ? LAST_TOOL_ROUND_NOTICE
              : undefined;
      const roundMessages: ChatMessage[] = [...context.messages];
      if (settledParts.length > 0) {
        roundMessages.push({ role: 'assistant', parts: [...settledParts] });
      }
      if (budgetNotice !== undefined) {
        roundMessages.push({
          role: 'user',
          parts: [{ type: 'text', text: budgetNotice }],
        });
      }
      const wire = {
        system: context.system,
        messages: roundMessages,
        tools: offeredTools,
      };
      const observed: RoundObservation = {
        accepted: false,
        answered: false,
        text: '',
        reasoning: '',
      };
      inFlight = { observed, wire };
      try {
        streamed = await streamWithOutputGuardrails(
          request,
          context,
          execution,
          roundSampling,
          deps,
          placeholder.id,
          {
            messages: roundMessages,
            ...(offeredTools !== undefined ? { tools: offeredTools } : {}),
            ...(withheldTools !== undefined
              ? { tools: withheldTools, toolsWithheld: true }
              : {}),
            signal: roundSignal,
            onCancelRequested: () => cancel.abort(),
            observed,
          },
        );
      } catch (err) {
        // A refusal before the provider accepted the first round: nothing
        // was read, written or billed, so another provider's model may
        // answer the same turn. Anything later, or any other failure, is
        // the turn's failure.
        if (
          deps.reroute === undefined ||
          roundsSummed > 0 ||
          observed.accepted ||
          roundSignal.aborted ||
          refused.length + 1 >= MAX_TURN_CANDIDATES ||
          !isAccountRefusal(err)
        ) {
          throw err;
        }
        const current: RefusedCandidate = {
          providerSlug: request.model.provider,
          modelId: request.model.id,
          reason: describeChatError(err, 'The model provider refused.'),
        };
        const next = await deps
          .reroute([...refused, current])
          .catch((rerouteError: unknown) => {
            console.warn(
              `[chat] no model could replace ${current.providerSlug}/${current.modelId}:`,
              rerouteError,
            );
            return undefined;
          });
        if (next === undefined) throw err;
        const nextRequest: TurnRequest = {
          ...request,
          model: next.model,
          budget: next.budget,
        };
        const nextDeps: TurnDeps = { ...deps, model: next.call };
        const nextExecution = resolveAgentAndExecution(
          nextRequest,
          nextDeps,
        ).execution;
        if (nextExecution.mode === 'refused') throw err;
        console.warn(
          `[chat] ${current.providerSlug}/${current.modelId} refused the turn before accepting it (${classifyChatErrorCode(err)}); trying ${next.model.provider}/${next.model.id}`,
        );
        refused.push(current);
        request = nextRequest;
        deps = nextDeps;
        execution = nextExecution;
        context = assembleTurnContext(
          request,
          input.text,
          assembledAt,
          chosenTokens,
        );
        roundSampling = fitSamplingToWindow(
          resolveTurnSampling(
            request.model,
            request.reasoningEffort,
            outputCap(request.maxOutputTokens),
          ),
          request.budget?.maxTokens ?? request.model.contextWindow,
        );
        serving = createServingTally(request.model.id);
        // A refused round spent nothing, so the hold covers the costliest
        // candidate's worst case, never their sum: the replacement raises it
        // only by what its own exceeds it, and a send racing this turn
        // counts what it may spend and no more. Best-effort, like every
        // later round's hold.
        const worst = firstRoundWorstCase(
          request,
          context.estimatedTokens + chosenTokens,
        );
        const raise = {
          tokens: Math.max(0, worst.tokens - firstRoundHeld.tokens),
          costCents: Math.max(0, worst.costCents - firstRoundHeld.costCents),
        };
        firstRoundHeld = {
          tokens: Math.max(worst.tokens, firstRoundHeld.tokens),
          costCents: Math.max(worst.costCents, firstRoundHeld.costCents),
        };
        if (
          deps.store.holdNextRound !== undefined &&
          (raise.tokens > 0 || raise.costCents > 0)
        ) {
          await deps.store
            .holdNextRound({
              organizationId: request.organizationId,
              threadId: request.threadId,
              ...raise,
            })
            .catch((error: unknown) => {
              console.warn(
                `[chat] raising the hold of thread ${request.threadId} for its replacement model failed:`,
                error,
              );
            });
        }
        continue;
      }
      inFlight = undefined;
      if (streamed.finishReason === 'length') anyRoundLength = true;
      firstChunkAtMs ??= streamed.firstChunkAtMs;
      firstReasoningAtMs ??= streamed.firstReasoningAtMs;
      firstRoundStartedAtMs ??= streamed.roundStartedAtMs;
      addRound(roundUsage(streamed, wire));
      serving.add(streamed.servedBy);

      const calls = streamed.toolCalls ?? [];
      if (toolsWithheld && calls.length > 0) {
        // A provider that ignored the withheld tools still gets no call run:
        // the budget is spent, and the reply ends with what it wrote.
        console.warn(
          `[chat] ${calls.length} tool call(s) after the tool budget was spent were not run`,
        );
      }
      if (
        streamed.refusal !== undefined ||
        streamed.cancelled === true ||
        calls.length === 0 ||
        executor === undefined ||
        toolsWithheld
      ) {
        break;
      }

      // Settle this round BEFORE the tools run: the client sees the call
      // while the tool executes, and a crash keeps the record of what was
      // asked.
      if (streamed.reasoning !== undefined && streamed.reasoning.length > 0) {
        settledParts.push({ type: 'reasoning', text: streamed.reasoning });
      }
      if (streamed.text.length > 0) {
        settledParts.push({ type: 'text', text: streamed.text });
      }
      for (const call of calls) {
        settledParts.push({
          type: 'tool-call',
          callId: call.id,
          capabilityId: call.name,
          input: call.input,
        });
      }
      roundSettled = true;
      // Order matters for the reader: the live tail resets BEFORE the same
      // text lands on the row's parts. A reader between the two writes holds
      // its last text (its view never shrinks mid-stream); the other order
      // would briefly show the round's text twice — once from the parts,
      // once from the not-yet-reset tail.
      const boundary = await deps.store.streamProgress({
        organizationId: request.organizationId,
        threadId: request.threadId,
        messageId: placeholder.id,
        text: '',
        reasoning: '',
        flush: true,
      });
      await persistSettledParts();
      // The boundary flush is also a cancel read: a Stop that landed while
      // the round streamed its tool calls must not start the tools — but
      // the calls are already on the record, so each gets its stopped
      // result before the turn settles (see TOOL_CALL_STOPPED_OUTPUT).
      if (boundary?.cancelRequested === true) {
        for (const call of calls) {
          settledParts.push({
            type: 'tool-result',
            callId: call.id,
            capabilityId: call.name,
            output: TOOL_CALL_STOPPED_OUTPUT,
            structured: true,
          });
        }
        await persistSettledParts();
        streamed = { ...streamed, cancelled: true };
        break;
      }

      // Execute the round's calls CONCURRENTLY, deduplicated and
      // supervised (`runToolBatch`): at most a round's worth of calls run,
      // the turn's heartbeat is written and its Stop read while they do, and
      // a Stop, the round's time or the turn's own end tells every call to
      // stop. Every callId still settles its own tool-result (both wire
      // dialects pair each call with a result; a missing one fails the next
      // round). The executor's contract is to never throw — a failed call
      // comes back as a structured result the model reads and can recover
      // from — and the batch enforces it once more, so no executor bug (or
      // test fake) can end the whole turn over one call.
      // A round the output cap cut does not run its calls: the cap fell in
      // the middle of what the model was asking, so every call of the round
      // settles `CAP_CUT_CALL_OUTPUT` instead — the record still pairs each
      // call with a result, and the loop's budget decides whether another
      // round follows.
      let stoppedByBatch = false;
      const runBatch = async (): Promise<readonly unknown[]> => {
        // What the conversation shows at this step: the files its history
        // carries and those earlier steps of this reply attached. Unknown
        // past a trimmed history, where a tool keeps to what it delivered.
        const shownFiles =
          historyFileRefs === undefined
            ? undefined
            : new Set([...historyFileRefs, ...artifactRefs(settledParts)]);
        const batch = await runToolBatch({
          calls,
          execute: (call, options) =>
            executor.execute(
              call,
              shownFiles === undefined ? options : { ...options, shownFiles },
            ),
          signal: request.signal,
          poll: async () => {
            // The same write that keeps a streaming reply alive and reads
            // its Stop, with nothing new to store: between the tools' start
            // and their end it is the turn's only sign of life.
            const verdict = await deps.store.streamProgress({
              organizationId: request.organizationId,
              threadId: request.threadId,
              messageId: placeholder.id,
              text: '',
              reasoning: '',
              poll: true,
            });
            return verdict?.cancelRequested === true;
          },
        });
        stoppedByBatch = batch.stopped;
        return batch.outputs;
      };
      const outputs: readonly unknown[] =
        streamed.finishReason === 'length'
          ? // `rawInput` is kept only when the arguments failed to parse —
            // so it is what tells a genuinely cut call from one the cap fell
            // after; both are withheld, the message says which.
            calls.map((call) =>
              call.rawInput === undefined
                ? CAP_WITHHELD_CALL_OUTPUT
                : CAP_CUT_CALL_OUTPUT,
            )
          : await runBatch();
      for (const [index, call] of calls.entries()) {
        const output = outputs[index];
        settledParts.push({
          type: 'tool-result',
          callId: call.id,
          capabilityId: call.name,
          output,
          structured: true,
        });
      }
      // The files the round's calls produced ride the reply itself, after
      // the results that name them: they are what the person downloads, and
      // the record keeps them whether or not the model mentions them. A
      // duplicate call shares its twin's output — its files are one set.
      const attached = new Set<string>();
      for (const [index, call] of calls.entries()) {
        for (const artifact of toolOutputArtifacts(outputs[index])) {
          if (attached.has(artifact.ref)) continue;
          attached.add(artifact.ref);
          attachArtifact(settledParts, {
            type: 'artifact',
            fileId: artifact.ref,
            name: artifact.name,
            mediaType: artifact.mediaType,
            sizeBytes: artifact.sizeBytes,
            callId: call.id,
          });
        }
      }
      await persistSettledParts();
      // One cancel read for the whole batch: a Stop that landed while the
      // tools ran must not start another round. The finished batch keeps
      // its settled record either way.
      const verdict = await deps.store.streamProgress({
        organizationId: request.organizationId,
        threadId: request.threadId,
        messageId: placeholder.id,
        text: '',
        reasoning: '',
      });
      // A Stop the batch itself heard ended its tools already; it stands
      // whether or not the row's flag reads true again here.
      if (verdict?.cancelRequested === true || stoppedByBatch) {
        streamed = { ...streamed, cancelled: true };
      }
      if (streamed.cancelled === true) break;
      toolRounds += 1;
      // The reply's own results go out whole, so the history makes room for
      // them: fitted again around what the reply now holds, the history
      // shortens its oldest results first instead of overflowing the window
      // (#5356).
      const replyTokens = estimateMessageTokens({
        role: 'assistant',
        parts: [...settledParts],
      });
      context = assembleTurnContext(
        request,
        input.text,
        assembledAt,
        replyTokens,
      );
      // The next round spends on top of what is held: its worst case joins
      // the turn's hold before it runs. Best-effort — the reply is never
      // cut over its own bookkeeping.
      if (deps.store.holdNextRound !== undefined) {
        const promptTokens = context.estimatedTokens + replyTokens;
        const reserveOutput = request.budget?.reserveOutputTokens ?? 0;
        await deps.store
          .holdNextRound({
            organizationId: request.organizationId,
            threadId: request.threadId,
            tokens: promptTokens + reserveOutput,
            costCents: estimateCostCents(
              promptTokens,
              reserveOutput,
              request.model.pricing,
            ),
          })
          .catch((error: unknown) => {
            console.warn(
              `[chat] raising the hold of thread ${request.threadId} for its next round failed:`,
              error,
            );
          });
      }
      // The caller's `maxOutputTokens` bounds the TURN, not each round: the
      // next round gets what this one and its predecessors left of the cap,
      // and a round that would start with nothing left is not run — the
      // turn settles as cut (`finishReason: length`) on the parts it has.
      // Decided here, with this round settled, so the finalize below sees
      // the last round as settled and does not print its text twice. (A
      // thinking model's floor can lift a small remainder back to the
      // provider minimum — `capSampling` documents that; the cap is a
      // ceiling on the request, not a meter.)
      if (request.maxOutputTokens !== undefined) {
        const remaining = request.maxOutputTokens - summed.output;
        if (remaining < 1) {
          capExhausted = true;
          break;
        }
        roundSampling = fitSamplingToWindow(
          resolveTurnSampling(request.model, request.reasoningEffort, {
            maxOutputTokens: remaining,
          }),
          request.budget?.maxTokens ?? request.model.contextWindow,
        );
      }
    }

    steps.push('output-guardrails');
    // The settled record of the whole turn: earlier rounds' parts, then the
    // final round's reasoning and text. A reply that produced no text has NO
    // text part — the contract promises exactly that for a cap-emptied reply
    // (`finishReason: "length"`, no text part), and a cancel before any text
    // settles `parts: []` like a stop of a queued send; an empty `{type:
    // "text", text: ""}` used to be written for both, so the documented
    // detection ("did the reply carry a text part?") never fired
    // (2026-09-14 evaluation, g6-2). The row itself is what says "settled".
    const finalParts: MessagePart[] = [
      ...settledParts,
      ...(!roundSettled &&
      streamed.reasoning !== undefined &&
      streamed.reasoning.length > 0
        ? [{ type: 'reasoning', text: streamed.reasoning } as const]
        : []),
      ...(!roundSettled && streamed.text.length > 0
        ? [{ type: 'text', text: streamed.text } as const]
        : []),
    ];

    // What the providers reported beats what we estimated; either way the
    // rounds are summed, because every round was billed. The cost stamp is
    // the ledger's own formula on the same counts, so the message and the
    // ledger always tell the same story; `stepLimitHit` marks a turn whose
    // final round had tools withheld because the round budget was spent;
    // `fileNotAttached` marks a reply that speaks of a file it does not
    // carry, read off the settled parts — unless the reply already says why
    // it could make none (`workToolsUnavailable`), or shows a guardrail
    // block in place of its text; `estimated` marks counts the
    // platform had to guess. The finish reason: the platform's own verdicts
    // first (a stop, a guardrail block), then `length` when ANY round hit
    // the cap or the turn's budget ran out before a round could start — a
    // cut tool round whose final round then ended cleanly is still a cut
    // reply — and otherwise what the provider said about the FINAL round.
    const finishReason: TurnFinishReason | undefined =
      streamed.refusal !== undefined
        ? 'content-filter'
        : streamed.cancelled === true
          ? 'cancelled'
          : capExhausted || anyRoundLength
            ? 'length'
            : streamed.finishReason;
    const usage: TurnUsage = {
      ...summedUsage(summed, request.model.pricing),
      ...(toolRounds >= maxToolRounds ? { stepLimitHit: true } : {}),
      ...(request.workToolsUnavailable !== undefined
        ? { workToolsUnavailable: request.workToolsUnavailable }
        : {}),
      ...(streamed.refusal === undefined &&
      request.workToolsUnavailable === undefined &&
      fileNotAttached(finalParts)
        ? { fileNotAttached: true }
        : {}),
      ...(finishReason !== undefined ? { finishReason } : {}),
      ...timings({ firstChunkAtMs, firstReasoningAtMs, firstRoundStartedAtMs }),
      ...servingStamp(),
      ...(request.author !== undefined ? { agent: request.author } : {}),
    };

    if (streamed.refusal) {
      const reason = refusalReason(streamed.refusal);
      steps.push('usage-ledger');
      usageBooked = true;
      await recordUsage(request, usage, deps);
      await deps.store.finalizeAssistantMessage({
        organizationId: request.organizationId,
        threadId: request.threadId,
        messageId: placeholder.id,
        text: streamed.text,
        ...(streamed.reasoning !== undefined
          ? { reasoning: streamed.reasoning }
          : {}),
        parts: finalParts,
        model: request.model.id,
        providerSlug: request.model.provider,
        usage,
        blockedReason: reason,
      });
      return {
        status: 'refused',
        steps,
        step: 'output-guardrails',
        reason,
        refusal: streamed.refusal,
        persisted: true,
      };
    }

    steps.push('usage-ledger');
    usageBooked = true;
    await recordUsage(request, usage, deps);
    // A stop is a clean terminal, not a completion: the row says
    // `cancelled` and keeps what streamed — a reader who cancelled a turn
    // used to find it recorded as a complete, empty reply.
    const cancelled = streamed.cancelled === true;
    await deps.store.finalizeAssistantMessage({
      organizationId: request.organizationId,
      threadId: request.threadId,
      messageId: placeholder.id,
      text: streamed.text,
      ...(streamed.reasoning !== undefined
        ? { reasoning: streamed.reasoning }
        : {}),
      parts: finalParts,
      model: request.model.id,
      providerSlug: request.model.provider,
      usage,
      ...(cancelled ? { cancelled: true } : {}),
    });

    steps.push('done');
    return {
      status: 'completed',
      steps,
      text: streamed.text,
      usage,
      context,
      execution,
      ...(cancelled ? { cancelled: true } : {}),
    };
  } catch (err) {
    // The stream threw — a provider error mid-reply, or the stream timeout.
    // Settle the placeholder carrying the failure so the thread is never left
    // with a question and no answer, and the failure is a countable error
    // (not a silent lost turn or a guardrail block). No `text` is passed, so
    // whatever partial text the streaming writes persisted survives. The
    // `finally` still settles the generation; returning `refused` surfaces
    // the reason on the seam.
    const reason = describeChatError(err, 'The model response failed.');
    // The message row is the only durable record of this failure — the log
    // line is the operator's copy of it (the reason text was already
    // secret-redacted and truncated where it was thrown).
    console.error('[chat] turn failed:', reason);
    // A failure does not undo what the turn consumed: every round that
    // finished, and the failing round once the provider had accepted it —
    // its prompt was read and its partial answer written, so it is booked
    // like a cut round (`roundUsage`: reported counts where the stream gave
    // them, estimated where it did not). A round the provider refused adds
    // nothing: one refused before its stream opened (an HTTP status, an
    // unreachable provider), and one whose stream reports a refusal — a
    // 4xx status or documented code: a rate limit, a refused key or payment, a request too
    // large — before any of the answer (text, reasoning, a tool call the
    // model began), which is the same refusal from a provider that commits
    // its 200 early (OpenRouter, while it waits on the upstream). A turn
    // with no consumed round books no row at all. Booked
    // once, and stamped on the failed reply so the message and the ledger
    // tell one story.
    let consumed: TurnUsage | undefined;
    if (!usageBooked) {
      const refusedOnStream =
        inFlight?.observed.answered === false && isProviderRequestRefusal(err);
      if (inFlight?.observed.accepted === true && !refusedOnStream) {
        addRound(
          roundUsage(
            {
              text: inFlight.observed.text,
              reasoning: inFlight.observed.reasoning,
              failed: true,
              ...(inFlight.observed.reportedUsage !== undefined
                ? { reportedUsage: inFlight.observed.reportedUsage }
                : {}),
            },
            inFlight.wire,
          ),
        );
        serving.add(inFlight.observed.servedBy);
      }
      if (roundsSummed > 0) {
        consumed = {
          ...summedUsage(summed, request.model.pricing),
          ...servingStamp(),
          ...(request.author !== undefined ? { agent: request.author } : {}),
        };
        try {
          await recordUsage(request, consumed, deps);
        } catch (bookingError) {
          // The failure still settles; an unbooked spend is the operator's
          // to see, never a reason to leave the reply unsettled.
          console.error(
            '[chat] the failed turn’s usage was not booked:',
            bookingError instanceof Error ? bookingError.message : bookingError,
          );
        }
      }
    }
    // Stored as the structured envelope: the code the classifier derives
    // here is what lets the client render a localized, actionable hint
    // instead of the raw provider sentence. `decodeChatError` degrades
    // gracefully, so every reader of the raw string keeps working.
    await deps.store.finalizeAssistantMessage({
      organizationId: request.organizationId,
      threadId: request.threadId,
      messageId: placeholder.id,
      model: request.model.id,
      providerSlug: request.model.provider,
      ...(consumed !== undefined ? { usage: consumed } : {}),
      // A turn that ran out of replacements names the model that refused
      // last; the details keep every refusal, in the order they came.
      error: encodeChatError({
        code: classifyChatErrorCode(err),
        provider: request.model.provider,
        model: request.model.id,
        ...(refused.length > 0
          ? {
              triedCount: refused.length + 1,
              raw: [
                ...refused.map(
                  (candidate) =>
                    `${candidate.providerSlug}/${candidate.modelId}: ${candidate.reason}`,
                ),
                `${request.model.provider}/${request.model.id}: ${reason}`,
              ].join('\n'),
            }
          : { raw: reason }),
      }),
    });
    return {
      status: 'refused',
      steps,
      step: 'stream',
      reason,
      persisted: true,
    };
  } finally {
    await deps.store.endGeneration({
      organizationId: request.organizationId,
      threadId: request.threadId,
    });
  }
}
