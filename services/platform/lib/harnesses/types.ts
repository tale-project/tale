// The harness exec-glue contract: what the platform asks of a sandbox
// harness (`HarnessRunSpec`), what the sandbox session-exec API runs
// (`HarnessExec`), and the one normalized event union every harness's native
// stdout stream maps into (`HarnessEvent`).
//
// The harness layer is CONFIG-FIRST: everything declarative — credential
// policy, credential env keys, model-id dialect, prompt transport,
// capabilities, pinned CLI version, AND the full exec construction facts —
// lives in `configs/platform/system/harnesses/<slug>/harness.yml` and validates
// through `harnessDefinitionSchema`. One generic interpreter
// (`exec-builder.ts`) turns those facts plus a `HarnessRunSpec` into a
// `HarnessExec`; the YAML's `parser` field keys the stream-parser family
// (`parsers/`), the one genuinely stateful part that stays code. The
// registry composes the two into a `HarnessGlue` per slug — there are no
// per-slug code modules.
//
// Changed from the retired v1 adapter contract (`lib/agent-adapters`):
//
//  - No deadline or timeout fields. Per-agent execution timeouts are removed
//    by design — the platform is a duration-independent I/O conduit. Lifecycle
//    mechanics (stdin idle grace, drain EOF, orphan GC) live in the runner,
//    never in this spec.
//  - `model` is caller-supplied and already resolved. The execution-resolution
//    case split picks the model and translates it into the dialect the harness
//    credential speaks (the YAML's `modelIdDialect`); the glue passes it
//    through verbatim.
//  - Credentials arrive resolved as one `credential` case: managed carries the
//    platform-gateway coordinates, byo carries the env map the caller built
//    from the resolved credential (keyed within the YAML's
//    `credentialEnvKeys`). The v1 `authMode` + optional-`gateway` pair and the
//    session-level credential injection are gone.
//  - Model fallback chains are retired: no `fallbackModel`, no Claude Code
//    `--fallback-model`, no OpenClaw `fallbacks` list. The turn runs entirely
//    on the selected model.
//  - No `maxTurns` knob. Where a CLI has a real turn cap it is pinned to the
//    fixed runaway backstop (`DEFAULT_MAX_TURNS`), not caller-tunable.
//  - MCP mounting is explicit (`mcp`): absent means no servers, replacing the
//    v1 default-on `browserMcp` flag. The `nativeWebTools` opt-in is dropped —
//    managed runs always deny the CLI's native web tools and route web access
//    through the platform capability surface; byo keeps the native toolset.
//  - `interactionMode` is dropped — no adapter ever consumed it.

import type { TokenCounts } from '../shared/pricing/token-cost';
import type { ModelUsage } from '../shared/pricing/usage-report';

/**
 * The shipped harness choices. Base fact files under
 * `configs/platform/system/harnesses/` carry the complete declarative
 * surface; env-only variants inherit it and the registry composes each
 * resolved choice into a `HarnessGlue`.
 */
export const HARNESS_SLUGS = [
  'claude-code',
  'claude-code-compact',
  'codex',
  'cursor',
  'gemini',
  'hermes',
  'openclaw',
  'opencode',
  'pi',
  'qwen-code',
] as const;
export type HarnessSlug = (typeof HARNESS_SLUGS)[number];

/** The harness whose program a variant runs: a variant only changes the
 * environment (`variants:` in its base's harness.yml), so a machine that has
 * the base's program runs it. `registry.test.ts` holds this map to the
 * variants the fact files declare. */
export const HARNESS_VARIANT_BASES: Readonly<Record<string, HarnessSlug>> = {
  'claude-code-compact': 'claude-code',
};

/** The harness a machine must have installed to run `slug`'s turns — what a
 * raw sandbox device reports it found (services/sandbox/docs/raw.md). */
export function installedHarness(slug: string): string {
  return HARNESS_VARIANT_BASES[slug] ?? slug;
}

/** Narrow an arbitrary string to a harness slug. */
export function isHarnessSlug(value: unknown): value is HarnessSlug {
  return (
    typeof value === 'string' &&
    (HARNESS_SLUGS as readonly string[]).includes(value)
  );
}

/**
 * The resolved credential a turn runs with — exactly one of the two cases the
 * harness YAML `credentialPolicy` can accept:
 *
 *  - `managed`: the platform LLM gateway with a session-scoped virtual key.
 *    The glue wires the harness-specific route (`/anthropic`, `/openai/v1`,
 *    `/genai`) onto `baseUrl` and places the key where the CLI reads it.
 *  - `byo`: the user's own provider credentials, built by the caller as an
 *    env map (the variables the harness reads them from — the YAML's
 *    `credentialEnvKeys`). The glue merges the map into the exec env verbatim.
 */
export type HarnessCredential =
  | {
      readonly mode: 'managed';
      readonly gateway: {
        /** Gateway root, no trailing slash, e.g. http://sandbox-llm-gateway:8080 */
        readonly baseUrl: string;
        /** Session virtual key minted at session create. */
        readonly token: string;
        /** The gateway's per-stream idle budget in milliseconds: how long it
         * waits for the next upstream byte before it aborts a stream. A CLI
         * with its own client-side idle watchdog must wait at least this
         * long, or it gives up on — and sends again — a request the gateway
         * is still serving. */
        readonly streamIdleTimeoutMs: number;
        /** The gateway's per-request timeout in milliseconds: how long it
         * waits for a whole answer (at least its stream idle budget). A CLI
         * with its own request timeout must wait at least this long. */
        readonly requestTimeoutMs: number;
      };
    }
  | {
      readonly mode: 'byo';
      readonly env: Readonly<Record<string, string>>;
    };

/**
 * MCP servers to mount into the turn. Absent = mount nothing. Delivery is
 * harness-specific (argv config, staged file, env-injected config) and owned
 * by each glue module; harnesses whose YAML declares `capabilities.mcp: false`
 * ignore this entirely.
 */
export interface HarnessMcpConfig {
  /** Start an isolated headless Chromium through the in-container Playwright server. */
  readonly browser?: 'headless';
  /**
   * Platform base URL of the capability-dispatch bridge. When set on a
   * managed run, the glue mounts the in-image `tale-connectors-mcp` server,
   * authenticated with the session key — credentials stay server-side; the
   * bridge only relays dispatch requests. Managed-only: byo runs carry no
   * session key, so the bridge is not mounted.
   */
  readonly bridgeUrl?: string;
}

/** What the platform asks a harness to run — one turn in a sandbox session. */
export interface HarnessRunSpec {
  /** The turn prompt (already composed by the platform). */
  readonly prompt: string;
  /**
   * Caller-resolved model ref, already in the dialect this harness's
   * credential speaks (managed = the gateway model id; byo = the YAML
   * `modelIdDialect` translation). Absent lets the CLI's own default apply.
   */
  readonly model?: string;
  /**
   * The effective context window of `model` in tokens (the catalog window,
   * narrowed by the organization's context limit), when the caller could
   * resolve it. Absent lets the CLI size its conversation on its own —
   * which, for a model the CLI does not know, can far exceed what the model
   * serves.
   */
  readonly contextWindow?: number;
  /**
   * The most tokens one answer of `model` may take (the catalog's output
   * limit, never more than `contextWindow`), when the caller could resolve
   * it. Absent lets the CLI cap its answers on its own — OpenCode asks
   * every model it does not know for 32,000.
   */
  readonly maxOutputTokens?: number;
  /**
   * `model` can be told how hard to think on a turn that carries tools: its
   * catalog entry declares a reasoning knob, and its endpoint does not
   * refuse one beside tools (`toolsRequireOff`). The `model-reasoning`
   * condition of a harness YAML; absent counts as no — OpenCode then asks
   * for no reasoning effort at all.
   */
  readonly reasoning?: boolean;
  /** The resolved credential case (see {@link HarnessCredential}). */
  readonly credential: HarnessCredential;
  /** Working directory inside the session (e.g. /agent/workspace). */
  readonly workdir: string;
  /**
   * Absolute directories OUTSIDE `workdir` the harness must be able to reach
   * (e.g. the chat-upload staging dir /agent/uploads). Only harnesses whose
   * file tools are cwd-scoped need per-dir grants; the rest ignore this.
   */
  readonly additionalDirs?: readonly string[];
  /**
   * Resume handle captured from a prior turn's `turn-started`/`turn-ended`
   * events. Continues the same harness conversation in the same workspace.
   */
  readonly resume?: string;
  /**
   * The conversation family the turn works for: one name per task, or per
   * agent step of an automation run, the same for each of its turns — a
   * retry, a resume and a fresh start alike — and never another's in the same
   * workspace. A harness that would keep every conversation of a workspace in
   * one file (its YAML's `conversationStore`) gets a file per family from it;
   * the rest ignore it. Letters, digits, `_` and `-` only: it names a file.
   */
  readonly conversation?: string;
  /**
   * `resume` names a conversation begun before its family had a file of its
   * own: the harness opens the file all conversations of the workspace
   * shared instead, the only one that holds it.
   */
  readonly inSharedStore?: boolean;
  /**
   * Turn posture. `plan` = read-only exploration that ends with a proposed
   * plan; `act` (default / absent) = full access. Only Claude Code has the
   * concept (its YAML declares `capabilities.planMode`); the rest ignore it.
   */
  readonly posture?: 'plan' | 'act';
  /**
   * System-prompt addendum composed by the platform (org instructions, trust
   * rules, skills guidance). Every harness delivers it through its own
   * append-not-replace channel; never dropped. A resumed conversation may
   * keep the addendum of the turn that started it (Codex records it into the
   * thread once, Claude Code into its transcript's prompt snapshot), so the
   * task host opens a resumed turn's `prompt` with what that turn must see:
   * where the harness facts' resume slot says `instructions: recorded` the
   * whole current addendum, elsewhere the turn's execution identity.
   */
  readonly instructions?: string;
  /** MCP servers to mount (see {@link HarnessMcpConfig}). */
  readonly mcp?: HarnessMcpConfig;
  /**
   * Managed only: the sandbox's vision lane. `model` is the gateway model id
   * the in-image tools (`tale-vision`, `tale-vision-transcribe`) call, armed
   * for every managed gateway turn that resolved one. `polyfillReads` is
   * true for a TEXT-ONLY serving model: the `tale-vision-read-hook` then
   * transcribes the model's own image reads and denies native PDF reads,
   * and browser tools save screenshots to disk. A text-only serving model
   * whose organization has no vision model to reach gets the polyfill with
   * no `model`: the hook still hands it a PDF's text and refuses its images,
   * which it could only answer with an error. Only Claude Code wires it;
   * the rest ignore it.
   */
  readonly vision?: {
    readonly model?: string;
    readonly polyfillReads: boolean;
  };
  /**
   * Platform exec id of this turn. Harnesses that support mid-turn steering
   * key their per-exec queue dir on it, and per-exec staged files use it so
   * concurrent turns sharing a workspace never read each other's inputs.
   */
  readonly execId?: string;
  /**
   * A subscription key or broker token for harnesses whose YAML declares a
   * `subscription` delivery: the interpreter injects
   * `secret` under the declared env var or stages it as the declared file,
   * and `baseUrl` (when the delivery names a base-URL var) points the CLI at
   * the subscription endpoint. Broker delivery preserves its configured
   * token channel and the selected vendor account identity.
   */
  readonly subscription?: {
    readonly secret: string;
    readonly baseUrl?: string;
    readonly targetEnvVar?: string;
    readonly accountId?: string;
  };
}

/**
 * The generic exec request the sandbox session-exec API accepts. The prompt
 * rides stdin wherever the CLI has a stdin prompt channel — process lists
 * leak argv — with Cursor and OpenCode as the documented argv exceptions.
 */
export interface HarnessExec {
  readonly argv: string[];
  readonly env: Record<string, string>;
  readonly cwd: string;
  readonly stdin?: string;
  /**
   * `hold` keeps the process stdin open so the platform can push further
   * NDJSON lines mid-run (Claude Code stream-json steering); the runner
   * closes it (EOF) once the turn's terminal event arrived and no background
   * tasks or queued messages remain. Default `close`.
   */
  readonly stdinMode?: 'close' | 'hold';
  /**
   * Files the exec depends on, written into the session (`path` relative to
   * the /agent mount) BEFORE the process is spawned — for inputs the CLI has
   * no flag for (e.g. OpenCode's instructions file). The runner MUST fail the
   * turn when staging fails: a silently missing file would silently drop the
   * input.
   */
  readonly stagedFiles?: Array<{ path: string; content: string }>;
}

export type HarnessTurnStatus =
  | 'completed'
  | 'error'
  | 'max-turns'
  | 'cancelled';

export interface HarnessUsage {
  model?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Client-side estimate only; informational, never the billing source of
   * truth — the gateway meters authoritatively. */
  costEstimateUsd?: number;
}

/** A turn's tokens as its harness reports them, and per model where it says
 * which model used them. */
export interface HarnessUsageTotals extends TokenCounts {
  models?: ModelUsage[];
  /** Client-side estimate only; informational. */
  costEstimateUsd?: number;
}

/** What a harness said on its stream about what it used, as a turn's host
 * hands it to the turn's settlement. */
export interface StreamedUsage {
  /** The turn's own tokens. */
  usageTotals?: HarnessUsageTotals;
  /** The whole conversation's, earlier turns included. */
  conversationUsage?: ModelUsage[];
}

/**
 * The normalized event union every harness's native stdout maps into, so
 * entry points render progress and meter usage identically regardless of
 * which harness ran. Grouped: turn lifecycle (`turn-started`/`turn-ended`),
 * message parts (`text-delta`/`text`), tool activity
 * (`tool-use`/`tool-result`), accounting (`usage`), errors, steering,
 * background tasks, and the verbatim `raw` passthrough.
 *
 * `parentToolUseId`, where present, marks an event that streamed from a
 * sub-agent (it holds the parent task's `toolUseId`); absent for the main
 * agent. It lets the timeline nest sub-agent activity and lets the drain
 * treat it as non-main activity for quiet-idle detection.
 */
export type HarnessEvent =
  | {
      type: 'turn-started';
      harness: HarnessSlug;
      sessionId?: string;
      model?: string;
    }
  /** The conversation the harness books its calls under, named before there
   * is one to resume: where they are counted if the turn is stopped. */
  | { type: 'usage-conversation'; sessionId: string }
  /** A streaming assistant text delta. */
  | { type: 'text-delta'; text: string; parentToolUseId?: string }
  /** A completed assistant text block (as opposed to streaming deltas). */
  | { type: 'text'; text: string; parentToolUseId?: string }
  | {
      type: 'tool-use';
      toolUseId: string;
      toolName: string;
      input: unknown;
      parentToolUseId?: string;
    }
  | {
      type: 'tool-result';
      toolUseId: string;
      output?: unknown;
      isError?: boolean;
      parentToolUseId?: string;
    }
  | ({ type: 'usage'; parentToolUseId?: string } & HarnessUsage)
  | {
      type: 'turn-ended';
      status: HarnessTurnStatus;
      sessionId?: string;
      finalText?: string;
      durationMs?: number;
      /** What this turn used as the harness itself reports it, in the
       * ledger's convention: `inputTokens` is all input — the uncached part,
       * cache reads and cache writes alike — and `outputTokens` all output.
       * A parser that sums the turn's model calls itself (OpenCode, Pi)
       * checkpoints its counters alongside the acknowledged stream position
       * across drain windows. `classifyHarnessEnd` reads its output tokens
       * as model output. The settlement books it only where no better record
       * of the turn exists (`domains/sandbox/turn-usage.ts`): a harness's
       * own account often leaves its subagents out. */
      usageTotals?: HarnessUsageTotals;
      /** What the whole CONVERSATION has used, this turn and every turn it
       * resumed from included: all that a harness with one running count
       * across `--resume` says (Codex, Qwen Code), and what Claude Code says
       * beside the turn's own figures — there with its subagents and
       * compactions. Never booked as it is. */
      conversationUsage?: ModelUsage[];
      /** The harness reported a turn-terminating API error. `status` may
       * still read `completed` (Claude Code leaves `subtype:'success'` on an
       * errored result) — classify on this, not `status`. */
      isError?: boolean;
      /** Numeric HTTP status from the API error (e.g. 429/401), when the CLI
       * surfaces one. Absent for mid-stream failures. Lets a caller decide
       * whether to rotate credentials / retry. */
      apiErrorStatus?: number;
      /** A semantic failure from the harness's terminal provider channel.
       * Account feedback also requires its matching HTTP status.
       * `usage_limit`: the subscription the turn ran on reached its usage
       * limit (Claude's five-hour or weekly window, Codex's plan limit) —
       * another sign-in can take the run, the same one only after it resets. */
      providerErrorKind?:
        | 'model_capacity'
        | 'subscription_access_disabled'
        | 'usage_limit';
      /** When the limit resets, epoch ms, where the harness said so (Claude
       * Code's `rate_limit_event` before the refusal, or the legacy
       * `…usage limit reached|<epoch>` result). */
      usageLimitResetsAtMs?: number;
    }
  | { type: 'error'; message: string; raw?: unknown }
  /** The provider refused a call because the model is at capacity, and the
   * harness retries the call itself after `retryDelayMs` instead of ending
   * the turn (Claude Code's `api_retry` on a 503 or 529): the turn is still
   * being refused (TASK-R40). */
  | {
      type: 'model-capacity-retry';
      apiErrorStatus: number;
      retryDelayMs: number;
    }
  /** A queued user message was injected into the RUNNING turn by the
   * in-sandbox steer hook. Only the Stop-hook delivery path surfaces in the
   * output stream — the platform's terminal reconciliation stays
   * authoritative; this event just flips the UI pill early when it appears. */
  | { type: 'steer-injected'; messageIds: string[]; text: string }
  /** A background task the harness launched started/settled. The platform
   * balances these as a ledger: a turn whose `turn-ended` arrived but whose
   * ledger is non-empty is LINGERING — the process stays alive and the runner
   * must not close the held-open stdin yet. `task-settled` covers completed
   * AND stopped/abandoned. */
  | { type: 'task-started'; taskId: string; description?: string }
  | { type: 'task-settled'; taskId: string; status?: string }
  /** Forward-compat: an unmapped native event, passed through verbatim so a
   * new harness-side event type is never silently dropped. */
  | { type: 'raw'; harness: HarnessSlug; payload: unknown };

/** Incremental stream parser. Feed decoded stdout chunks (any size, including
 * mid-line splits); `feed` returns the events newly completed by that chunk,
 * `end` flushes any final buffered line. */
export interface HarnessEventParser {
  /** Complete resumable state, including an unfinished JSONL line. */
  snapshot(): Record<string, unknown>;
  /** Validate and restore a state emitted by this parser family. */
  restore(state: unknown): void;
  feed(chunk: string): HarnessEvent[];
  end(): HarnessEvent[];
}

/** The per-harness glue surface. Composed by the registry from the YAML
 * facts: `buildExec` is the generic interpreter bound to the harness's
 * declarative exec facts, `createParser` the slug-bound parser family. */
export interface HarnessGlue {
  readonly slug: HarnessSlug;
  buildExec(spec: HarnessRunSpec): HarnessExec;
  createParser(): HarnessEventParser;
}

// Fixed per-turn tool-iteration backstop passed to CLIs that support a cap.
// This is a runaway-loop backstop, NOT a work budget: real autonomous tasks —
// browser automation (every click/snapshot/retry is a turn), multi-service
// bring-ups, long debugging sessions — routinely need hundreds of iterations,
// and hitting the cap ends the turn mid-task (looks like a silent freeze). A
// high ceiling keeps the platform a duration-independent I/O conduit (it
// never proactively kills a healthy agent) while still bounding a true
// infinite loop.
export const DEFAULT_MAX_TURNS = 200;
