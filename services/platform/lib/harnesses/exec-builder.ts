// The ONE exec builder: interprets a harness YAML's declarative `exec` facts
// (`harnessDefinitionSchema.exec` — see the vocabulary header in
// `@tale/shared/schemas/providers`) over a `HarnessRunSpec` and produces the
// `HarnessExec` the sandbox session-exec API runs. There is no per-harness
// build code; the golden fixtures under `fixtures/exec/` prove this
// interpreter reproduces the retired per-slug glue modules byte for byte.
//
// What stays code, by design:
//  - the named transforms the YAML may reference (claude's 1M-context model
//    marker, ultrathink prompt keyword, baseline house rules) — they read
//    operator env knobs and do content-dependent rewrites;
//  - the MCP server shapes (the in-container Playwright launcher command and
//    its headless arguments, the capability-bridge command) — these
//    are platform facts shared by every harness, not per-harness facts;
//  - stream parsing (`parsers/`, keyed by the YAML's `parser` field).

import type {
  ConversationStoreFacts,
  HarnessDefinition,
  HarnessExecFacts,
} from '@tale/shared/schemas/providers';

import { buildStdinUserMessage } from './stdin-user-message';
import type { HarnessExec, HarnessRunSpec } from './types';
import { DEFAULT_MAX_TURNS } from './types';

// ---------------------------------------------------------------------------
// Named transforms
// ---------------------------------------------------------------------------

/** Model families whose context window Claude Code expands to 1M when the
 * model string carries a trailing `[1m]` marker. Haiku is 200K-only and is
 * left untouched (it would just ignore the marker). */
const CONTEXT_1M_FAMILIES = ['opus', 'sonnet', 'fable'] as const;

/** True when the model id is a gateway ref (`provider/model…`) rather than a
 * vendor-native Claude Code id (`claude-*`). The `[1m]` window marker only
 * applies to the latter — the CLI strips it via its own model normalization
 * before the request, but gateway refs are passed through verbatim to the
 * virtual-key allowlist; appending `[1m]` breaks resolution and no completion
 * reaches the gateway. */
function isGatewayModelRef(model: string): boolean {
  return model.includes('/');
}

/** Default the in-sandbox agent to the maximum (1M) context window. Claude
 * Code gates its 1M window on a `[1m]` suffix on the model string and strips
 * that suffix BEFORE the request — so the provider / single-model virtual-key
 * allowlist only ever sees the bare model id (appending it cannot 404 the
 * key). Gateway-routed refs (`openrouter/…`) skip the marker — the CLI does
 * not strip it from slash-qualified ids. 1M carries no long-context premium
 * on current Opus, so it is on by default; an operator can force the 200K
 * default back with TALE_SANDBOX_CONTEXT_1M=0, and a model string that
 * already encodes a window (`…[1m]`) is left as-is. (Reasoning depth is the
 * separate CLAUDE_CODE_EFFORT_LEVEL knob — set as an overridable env floor in
 * the sandbox image. An explicit TALE_SANDBOX_CLAUDE_EFFORT operator setting
 * overrides it per exec; unset preserves the user's session env.) */
function withMaxContext(model: string): string {
  if (process.env.TALE_SANDBOX_CONTEXT_1M === '0') return model;
  if (isGatewayModelRef(model)) return model;
  const lower = model.toLowerCase();
  if (lower.includes('[1m]')) return model; // caller already chose a window
  if (!CONTEXT_1M_FAMILIES.some((family) => lower.includes(family))) {
    return model; // e.g. haiku — 200K only
  }
  return `${model}[1m]`;
}

/** The header a Claude Code exec on a foreign model sends through the managed
 * gateway, which forwards it upstream as `X-Tale-Cache-Affinity`. */
export const CACHE_AFFINITY_GATEWAY_HEADER = 'x-bf-eh-x-tale-cache-affinity';

/** True for a Claude model reference in ANY spelling the exec can carry — a
 * vendor-native id (`claude-*`), a gateway path (`anthropic/claude-…`), a
 * rolling alias (`~anthropic/claude-…`) — plus the shapes that resolve to
 * the CLI's own (Claude) default: no model at all, or the literal
 * `default`. The maximum-reasoning levers below are Claude levers; a
 * foreign model reached through a gateway's dialect translation does NOT
 * ignore them (the design assumption of the image's effort floor), and a
 * weak one collapses under them. Exported for its unit test, and for the
 * serving rule that keeps a Claude model off a harness whose tools do not
 * survive Anthropic's API (`backend/core/lib/providers/anthropic_api.ts`). */
export function isClaudeModelRef(model: string | undefined): boolean {
  if (model === undefined || model === 'default') return true;
  return model.toLowerCase().includes('claude');
}

/** Prepend Claude Code's `ultrathink` keyword to the turn prompt so every
 * turn requests maximum reasoning depth. On adaptive-thinking (Opus-class)
 * models the keyword is SAFE: the CLI injects a "reason thoroughly" reminder
 * for the turn — it does NOT set a `budget_tokens` (which would 400 there).
 * Complementary to CLAUDE_CODE_EFFORT_LEVEL=max (the primary depth lever).
 * Default-on for Claude models; a foreign gateway model is left alone (the
 * keyword pairs with the forced-effort floor that collapses weak models —
 * see the env override in `buildHarnessExec`). Disable with
 * TALE_SANDBOX_ULTRATHINK=0; skipped when the prompt already asks. */
function withUltrathink(prompt: string, model: string | undefined): string {
  if (process.env.TALE_SANDBOX_ULTRATHINK === '0') return prompt;
  const effort = process.env.TALE_SANDBOX_CLAUDE_EFFORT || undefined;
  if (effort !== undefined && effort !== 'max') return prompt;
  if (!isClaudeModelRef(model)) return prompt;
  if (/\bultrathink\b/i.test(prompt)) return prompt; // caller already asked
  return `Ultrathink: ${prompt}`;
}

/** Baseline working rules every Claude Code session carries, independent of
 * the per-agent (org-editable) instructions: git-attribution hygiene,
 * formatter-hook etiquette, the empty-catch ban, and honoring the working
 * repo's own AGENTS.md. Applied in code, so it reaches every Claude Code run
 * in every org and an org admin cannot drop it by editing their agent
 * config. */
const CLAUDE_CODE_HOUSE_RULES = [
  '## Notes',
  '',
  '- If the repository you are working in contains an AGENTS.md file, read it and follow its instructions.',
  "- Respect hooks that change formatting; don't hand-format or re-run a formatter.",
  '',
  '## Git',
  '',
  '- **Never** add `Co-Authored-By` to commit messages.',
  '- **Never** add "Generated with Claude Code" or any similar attribution to commits or PR descriptions.',
  '',
  '## Other',
  '',
  '- **Never** use an empty catch block — log (`console.warn`/`console.error`) or re-throw.',
].join('\n');

/** Prepend the baseline house rules to the composed instructions so they ride
 * on every session ahead of the turn's posture/safety addenda (the composed
 * payload ends with the untrusted-content block, which stays last).
 * Default-on; idempotent (skipped when already present); disabled with
 * TALE_SANDBOX_HOUSE_RULES=0. Returns the rules alone when nothing was
 * composed, so they apply even to an agent with empty instructions. */
function withHouseRules(instructions: string | undefined): string {
  const base = instructions ?? '';
  if (process.env.TALE_SANDBOX_HOUSE_RULES === '0') return base;
  if (base.includes(CLAUDE_CODE_HOUSE_RULES)) return base;
  return base
    ? `${CLAUDE_CODE_HOUSE_RULES}\n\n${base}`
    : CLAUDE_CODE_HOUSE_RULES;
}

const MODEL_TRANSFORMS = {
  'claude-max-context': withMaxContext,
} as const;

const PROMPT_TRANSFORMS = {
  'claude-ultrathink': withUltrathink,
} as const;

/** The repository's AGENTS.md as guidance to read, for a CLI that no longer
 * loads it itself: Codex runs with its working directory untrusted, which
 * keeps the workspace's own Codex configuration out and its project docs
 * with it. Prepended like the house rules, and delivered alone when nothing
 * was composed. */
const WORKSPACE_AGENTS_MD =
  'If the repository you are working in contains an AGENTS.md file, read it and follow its instructions.';

function withWorkspaceAgentsMd(instructions: string | undefined): string {
  const base = instructions ?? '';
  if (base.includes(WORKSPACE_AGENTS_MD)) return base;
  return base ? `${WORKSPACE_AGENTS_MD}\n\n${base}` : WORKSPACE_AGENTS_MD;
}

const INSTRUCTIONS_TRANSFORMS = {
  'claude-house-rules': withHouseRules,
  'workspace-agents-md': withWorkspaceAgentsMd,
} as const;

// ---------------------------------------------------------------------------
// MCP server shapes (platform facts shared by every harness)
// ---------------------------------------------------------------------------

/** In-container Playwright MCP launcher shim — it bridges the container's
 * HTTPS_PROXY/NO_PROXY into --proxy-server/--proxy-bypass (Chromium ignores
 * the env vars; the sandbox network is internal-only). */
const PLAYWRIGHT_MCP_COMMAND = 'tale-playwright-mcp';

/** Self-launch headless flags.
 * --browser chromium: the image ships chromium, not the default Google
 *   Chrome channel.
 * --isolated: in-memory profile — the default persistent profile dir lives
 *   under PLAYWRIGHT_BROWSERS_PATH, read-only at runtime.
 * --no-sandbox: the session container (cap-drop=ALL, no-new-privileges) has
 *   no unprivileged userns, so Chromium's zygote sandbox aborts at launch;
 *   the container itself is the isolation boundary.
 * --ignore-https-errors: this browser exists to test the apps the agent
 *   builds, which routinely serve over localhost with a self-signed cert or
 *   no TLS at all; without it, navigating to such a dev server fails closed
 *   with ERR_CERT_AUTHORITY_INVALID and there is no per-navigation override.
 *   The sandbox is isolated and egress-filtered, so this is not a
 *   general-purpose secure browser. */
const PLAYWRIGHT_MCP_ARGS = [
  '--headless',
  '--browser',
  'chromium',
  '--isolated',
  '--no-sandbox',
  '--ignore-https-errors',
] as const;

/** Vision polyfill (text-only model): force the browser tools to SAVE images
 * (screenshots) to disk instead of returning them inline. An inline image
 * bypasses the Read hook and 400s on the text-only model; a saved file is
 * read via Read, where the vision hook transcribes it.
 * `browser_take_screenshot` still writes the file and its text result names
 * the path, so the agent reads it as usual. */
const PLAYWRIGHT_VISION_ARGS = ['--image-responses', 'omit'] as const;

/** Every argument set a turn may start the Playwright MCP server with. The
 * runtime image records the server's answers to the start of a turn for each
 * of them (services/sandbox-runtime/playwright-mcp-args.json, held equal by
 * this module's test), so a turn that never opens a browser never starts the
 * server; a set it has no record for starts the server at once. */
export const PLAYWRIGHT_MCP_ARG_SETS: readonly (readonly string[])[] = [
  PLAYWRIGHT_MCP_ARGS,
  [...PLAYWRIGHT_MCP_ARGS, ...PLAYWRIGHT_VISION_ARGS],
];

/** The capability-dispatch bridge — lets the agent use the org's connected
 * connectors. The credential stays server-side; the bridge only relays
 * dispatch requests to the platform, authed by the session key. Because it
 * is authed by the minted session key it is managed-only: byo runs carry no
 * session key and therefore no bridge. */
const BRIDGE_MCP_COMMAND = 'tale-connectors-mcp';

/** How long a CLI lets one bridge call run, in seconds, where its own
 * default is shorter. Codex, OpenClaw and OpenCode give up on an MCP call
 * after 60 s by default, without counting the bridge's progress reports
 * (OpenCode would reset its timer on progress, but asks for none), and a
 * platform-side image generation can take minutes; this sits just past the
 * bridge's own bound for its longest tool (300 s), so the bridge's timeout
 * sentence — not the CLI's — reaches the agent. Every other bridge call keeps
 * the bridge's 30 s bound. */
const BRIDGE_TOOL_TIMEOUT_SEC = 330;

// ---------------------------------------------------------------------------
// Placeholder substitution
// ---------------------------------------------------------------------------

/** Everything a placeholder can resolve to for one build. Absent fields make
 * a REFERENCING template an error — shipped YAMLs guard every reference with
 * the matching condition/slot gate, so a miss is a config defect. */
interface Substitutions {
  readonly [key: string]: string | undefined;
}

/** The closed placeholder set. `model.raw`, `model.contextWindow`,
 * `model.maxOutputTokens` and `model.readMaxTokens` are listed before
 * `model`, and `workdir.toml`
 * before `workdir`, so the longer name wins the alternation; unknown
 * `${…}` sequences fall outside the pattern and pass through
 * byte-identically (several CLIs resolve their own `${VAR}`/`{env:VAR}`/
 * `$VAR` templates from staged config). */
const PLACEHOLDER_PATTERN =
  /\$\{(gateway\.baseUrl|gateway\.token|gateway\.streamIdleTimeoutMs|gateway\.requestTimeoutMs|subscription\.baseUrlToml|model\.raw|model\.contextWindow|model\.maxOutputTokens|model\.readMaxTokens|model|workdir\.toml|workdir|execId|conversation|prompt|vision\.model|vision\.polyfill|bridgeUrl)\}/g;

/** A token count of the spec as placeholder text: a whole, positive count —
 * below `below`, when given — else ''. `${model.contextWindow}` passes the
 * window through the exec's declared gate; `${model.maxOutputTokens}` takes
 * the output limit without one. */
function tokenCountText(tokens: number | undefined, below?: number): string {
  if (tokens === undefined || !Number.isSafeInteger(tokens) || tokens <= 0) {
    return '';
  }
  if (below !== undefined && tokens >= below) return '';
  return String(tokens);
}

/** The most one file read may hand the model, as placeholder text: an
 * eighth of a window below `below` — the room a read can take once the
 * harness compacts the conversation inside a small window — and never more
 * than `cap`, the CLI's own per-read default; '' for no window or one the
 * gate leaves to the CLI. */
function readMaxTokensText(
  window: number | undefined,
  below: number | undefined,
  cap: number,
): string {
  const text = tokenCountText(window, below);
  if (text === '' || below === undefined) return '';
  return String(Math.max(1, Math.min(cap, Math.floor(Number(text) / 8))));
}

/** Claude Code's own limit on one Read's result, in tokens, when nothing
 * sets one (2.1.285). */
const CLAUDE_CODE_DEFAULT_READ_MAX_TOKENS = 25_000;

/** SINGLE-PASS substitution: `String.replace` never rescans replacement
 * text, so a spec value containing `${gateway.token}` stays those literal
 * characters — user-influenced content can never pull a second substitution. */
function substitute(template: string, subs: Substitutions): string {
  return template.replace(PLACEHOLDER_PATTERN, (_, name: string) => {
    const value = subs[name];
    if (value === undefined) {
      throw new Error(
        `[harness exec] placeholder \${${name}} has no value in this build — gate the template on the matching condition`,
      );
    }
    return value;
  });
}

/** The session-relative file an exec's instructions addendum is staged to,
 * for a harness that stages one (`exec.stagedInstructions`); undefined for a
 * harness that hands its instructions over another way. */
function instructionsPathFor(
  exec: HarnessExecFacts,
  subs: Substitutions,
): string | undefined {
  return exec.stagedInstructions === undefined
    ? undefined
    : substitute(exec.stagedInstructions.pathTemplate, subs);
}

/** Where the builder stages one exec's instructions addendum (OpenCode's
 * `.runtime/tale/instructions/<execId>.md`), so the turn that staged it can
 * remove it when it ends: the file is per exec, and a standing workspace
 * would otherwise keep one for every turn it ever ran. Throws when the
 * harness's template names a placeholder other than `${execId}`. */
export function stagedInstructionsPathForExec(
  fact: HarnessDefinition,
  execId: string,
): string | undefined {
  return instructionsPathFor(fact.exec, { execId });
}

/** What names a conversation family: it becomes part of a file name. */
const CONVERSATION_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** The name of the file a harness keeps one family's conversations in. */
export function conversationStoreFile(
  store: ConversationStoreFacts,
  conversation: string,
): string {
  if (!CONVERSATION_RE.test(conversation)) {
    throw new Error(
      '[harness exec] a conversation is named by letters, digits, _ and - alone',
    );
  }
  return substitute(store.file, { conversation });
}

/** Whose file `name` is, of the ones a harness keeps in its conversation
 * folder: a family's own, or one its database keeps beside it
 * (`conversation-<name>.db-wal`). Undefined for anything else there. */
export function conversationOfStoreFile(
  store: ConversationStoreFacts,
  name: string,
): string | undefined {
  const [prefix = '', extension = ''] = store.file.split('${conversation}');
  const end = name.indexOf('.', prefix.length);
  if (!name.startsWith(prefix) || end < 0) return undefined;
  const conversation = name.slice(prefix.length, end);
  const rest = name.slice(end);
  return CONVERSATION_RE.test(conversation) &&
    (rest === extension || rest.startsWith(`${extension}-`))
    ? conversation
    : undefined;
}

function substituteMap(
  map: Readonly<Record<string, string>>,
  subs: Substitutions,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(map)) {
    out[key] = substitute(value, subs);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Config-document assembly
// ---------------------------------------------------------------------------

type DocTree = { [key: string]: unknown };

/** The ordered fragment list of one config document (schema-derived). */
type DocFragments = NonNullable<
  HarnessExecFacts['envDocs']
>[string]['fragments'];

function isTree(v: unknown): v is DocTree {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** A number template of a `set` tree (`{ $number: '${model.contextWindow}' }`):
 * an object holding the template under `$number`, and beside it at most the
 * number its `default` stands for. */
interface NumberTemplate {
  readonly $number: string;
  readonly default?: number;
}

function isNumberTemplate(value: unknown): value is NumberTemplate {
  return (
    isTree(value) &&
    typeof value.$number === 'string' &&
    Object.keys(value).every((key) => key === '$number' || key === 'default') &&
    (value.default === undefined || typeof value.default === 'number')
  );
}

/** What a number template that resolves to nothing becomes without a
 * default: its key, or its array slot, is left out of the document. */
const LEFT_OUT = Symbol('left out');

/** The whole number a number template resolves to. When it resolves to
 * nothing (`${model.contextWindow}` for an unknown window), its `default`,
 * or {@link LEFT_OUT} without one. Any other text is a config defect,
 * refused without repeating it: the template may have pulled it from a
 * secret. */
function substituteNumber(
  template: NumberTemplate,
  subs: Substitutions,
): number | typeof LEFT_OUT {
  const text = substitute(template.$number, subs);
  if (text === '') return template.default ?? LEFT_OUT;
  const value = Number(text);
  if (!/^(?:0|[1-9][0-9]*)$/.test(text) || !Number.isSafeInteger(value)) {
    throw new Error(
      '[harness exec] a $number template resolved to something other than a whole number',
    );
  }
  return value;
}

/** The condition atoms a `when` list ANDs over (schema-derived). */
type ExecCondition = NonNullable<
  Extract<DocFragments[number], { set: unknown }>['when']
>[number];

/** Whether every atom of a `when` list holds for this build. */
type Holds = (when: readonly ExecCondition[] | undefined) => boolean;

/** A conditional value of a `set` tree
 * (`{ $when: [model-images], value: [text, image], else: [text] }`): an
 * object holding its condition atoms under `$when`, the value they pick
 * under `value`, and at most the value a failed condition picks under
 * `else`. */
interface WhenValue {
  readonly $when: readonly ExecCondition[];
  readonly value: unknown;
  readonly else?: unknown;
}

function isWhenValue(value: unknown): value is WhenValue {
  return (
    isTree(value) &&
    Array.isArray(value.$when) &&
    'value' in value &&
    Object.keys(value).every(
      (key) => key === '$when' || key === 'value' || key === 'else',
    )
  );
}

/** Clone a literal fragment tree, substituting placeholders in every string
 * — map KEYS included (opencode keys its per-model entry by `${model}`) —
 * resolving its number templates, and choosing the branch of each
 * conditional value that this build's conditions pick (a failed condition
 * without an `else` leaves its key, or its array slot, out). */
function substituteTree(
  value: unknown,
  subs: Substitutions,
  holds: Holds,
): unknown {
  if (typeof value === 'string') return substitute(value, subs);
  if (Array.isArray(value)) {
    return value
      .map((v) => substituteTree(v, subs, holds))
      .filter((v) => v !== LEFT_OUT);
  }
  if (isNumberTemplate(value)) return substituteNumber(value, subs);
  if (isWhenValue(value)) {
    const chosen = holds(value.$when) ? value.value : value.else;
    return chosen === undefined
      ? LEFT_OUT
      : substituteTree(chosen, subs, holds);
  }
  if (isTree(value)) return substituteRecord(value, subs, holds);
  return value;
}

/** The record-shaped case of {@link substituteTree}, typed as a tree so
 * fragment roots merge without an assertion. */
function substituteRecord(
  value: Readonly<Record<string, unknown>>,
  subs: Substitutions,
  holds: Holds,
): DocTree {
  const out: DocTree = {};
  for (const [key, v] of Object.entries(value)) {
    const resolved = substituteTree(v, subs, holds);
    if (resolved === LEFT_OUT) continue;
    out[substitute(key, subs)] = resolved;
  }
  return out;
}

/** Deep-merge `src` into `target`: objects merge recursively, arrays and
 * scalars replace. JSON key order is first-insertion order — replacing an
 * existing key keeps its position — which the golden fixtures pin. */
function mergeTree(target: DocTree, src: DocTree): void {
  for (const [key, value] of Object.entries(src)) {
    const existing = target[key];
    if (isTree(existing) && isTree(value)) {
      mergeTree(existing, value);
    } else {
      target[key] = value;
    }
  }
}

/** Set `value` at a dotted `path`, creating objects along the way. */
function setPath(target: DocTree, path: string, value: unknown): void {
  const segments = path.split('.');
  let node = target;
  for (const segment of segments.slice(0, -1)) {
    const next = node[segment];
    if (isTree(next)) {
      node = next;
    } else {
      const created: DocTree = {};
      node[segment] = created;
      node = created;
    }
  }
  node[segments[segments.length - 1]] = value;
}

export function buildHarnessExec(
  fact: HarnessDefinition,
  spec: HarnessRunSpec,
): HarnessExec {
  const exec: HarnessExecFacts = fact.exec;
  const managed = spec.credential.mode === 'managed';
  const gateway = managed ? spec.credential.gateway : undefined;

  const delivery = fact.subscription;
  if (spec.subscription && delivery === undefined) {
    throw new Error(`${fact.displayName} has no subscription delivery.`);
  }
  const subscriptionTokenVar =
    delivery?.kind === 'env'
      ? (spec.subscription?.targetEnvVar ?? delivery.tokenVar)
      : undefined;
  if (spec.subscription && delivery?.kind === 'env') {
    if (
      subscriptionTokenVar !== delivery.tokenVar &&
      !delivery.tokenVarOverrides?.includes(subscriptionTokenVar ?? '')
    ) {
      throw new Error(
        `${fact.displayName} does not support the configured subscription environment variable.`,
      );
    }
    if (delivery.accountIdVar && !spec.subscription.accountId?.trim()) {
      throw new Error(
        `${fact.displayName} subscription account identity is required.`,
      );
    }
  }

  if (spec.credential.mode === 'byo' && !fact.credentialPolicy.byo) {
    // Managed-only harnesses (opencode) reject a byo credential outright; a
    // managed spec against a byo-only harness (cursor) builds inert instead
    // — it simply has no managed exec sections — matching the retired glue.
    throw new Error(
      `${fact.displayName} requires the managed gateway; a byo credential is not supported for ${fact.displayName}.`,
    );
  }

  if (spec.resume !== undefined && !fact.capabilities.resume) {
    // The planners (task kick, automation retry, answered ask) start a
    // fresh conversation on such a harness; a handle reaching here is a
    // planner that bypassed the capability. Refusing beats building a fresh
    // process that believes it is mid-conversation (a delta prompt without
    // the assignment it continues).
    throw new Error(
      `${fact.displayName} does not resume conversations; the caller must plan a fresh turn.`,
    );
  }

  // The condition atoms a `when` list ANDs over.
  const conditions: Record<ExecCondition, boolean> = {
    managed,
    byo: spec.credential.mode === 'byo',
    model: spec.model !== undefined,
    'no-model': spec.model === undefined,
    // The serving model reads images itself: the vision lane armed no
    // polyfill for its reads (a text-only model's are routed through the
    // vision model; a turn with no vision lane at all is text-only).
    'model-images': spec.vision?.polyfillReads === false,
    'model-reasoning': spec.reasoning === true,
  };
  const holds: Holds = (when) => (when ?? []).every((atom) => conditions[atom]);

  const subs: Substitutions = {
    'gateway.baseUrl': gateway?.baseUrl,
    'gateway.token': gateway?.token,
    // Milliseconds as text; absent without a gateway (byo), like the pair
    // above, so only a managed-gated template may reference it.
    'gateway.streamIdleTimeoutMs':
      gateway === undefined ? undefined : String(gateway.streamIdleTimeoutMs),
    'gateway.requestTimeoutMs':
      gateway === undefined ? undefined : String(gateway.requestTimeoutMs),
    model: spec.model,
    'model.raw': spec.model,
    // Tokens as text, or '' — never absent, unlike the values above: an
    // unknown window is an ordinary state, not a config defect, and the
    // empty value leaves the CLI to size the conversation on its own.
    'model.contextWindow': tokenCountText(
      spec.contextWindow,
      exec.contextWindow?.below,
    ),
    // The output limit the same way: '' leaves the CLI to cap its answers.
    'model.maxOutputTokens': tokenCountText(spec.maxOutputTokens),
    'model.readMaxTokens': readMaxTokensText(
      spec.contextWindow,
      exec.contextWindow?.below,
      CLAUDE_CODE_DEFAULT_READ_MAX_TOKENS,
    ),
    workdir: spec.workdir,
    // The working directory as a TOML basic string (JSON.stringify is TOML
    // basic-string encoding for a path), for a `-c` value that names it.
    'workdir.toml': JSON.stringify(spec.workdir),
    execId: spec.execId,
    conversation: spec.conversation,
    prompt: spec.prompt,
    // Empty when the lane has no model (a text-only serving model whose
    // organization reaches none): the hook still polyfills its reads.
    'vision.model':
      spec.vision === undefined ? undefined : (spec.vision.model ?? ''),
    // '1' when the harness must polyfill the serving model's own image
    // reads, '' when the lane serves the in-sandbox tools alone — never
    // absent once a vision lane exists, so `vision.env` may reference it.
    'vision.polyfill':
      spec.vision === undefined
        ? undefined
        : spec.vision.polyfillReads
          ? '1'
          : '',
    bridgeUrl: spec.mcp?.bridgeUrl,
    'subscription.baseUrlToml':
      spec.subscription?.baseUrl === undefined
        ? undefined
        : JSON.stringify(spec.subscription.baseUrl),
  };

  // Staged instructions path — computed up front so instructionsRef doc
  // fragments can reference it. Per-exec (keyed like the steer queue dir) so
  // concurrent turns from other threads sharing the workspace never read
  // each other's instructions; `${execId}` falls back to `default` here (a
  // missing exec id must not drop the instructions file).
  const stagedInstructionsPath = spec.instructions
    ? instructionsPathFor(exec, {
        ...subs,
        execId: spec.execId ?? 'default',
      })
    : undefined;

  /** The requested MCP server table in one harness dialect, or undefined
   * when nothing mounts. Browser first, then the managed-only bridge —
   * matching the retired per-slug insertion order. `serverFields` close
   * every server's entry (Pi's `exposure`). */
  const buildMcpServers = (
    serverShape: 'command-args' | 'opencode-local',
    bridgeEnvField: string,
    bridgeEnv: Readonly<Record<string, string>>,
    visionOmitsImages: boolean,
    bridgeCallTimeout?: { field: string; unit: 'ms' | 's' },
    serverFields: Readonly<Record<string, unknown>> = {},
  ): DocTree | undefined => {
    const servers: DocTree = {};
    if (spec.mcp?.browser) {
      const args = [
        ...PLAYWRIGHT_MCP_ARGS,
        ...(visionOmitsImages && spec.vision?.polyfillReads === true
          ? PLAYWRIGHT_VISION_ARGS
          : []),
      ];
      servers.playwright =
        serverShape === 'command-args'
          ? { command: PLAYWRIGHT_MCP_COMMAND, args, ...serverFields }
          : {
              type: 'local',
              command: [PLAYWRIGHT_MCP_COMMAND, ...args],
              enabled: true,
              ...serverFields,
            };
    }
    if (spec.mcp?.bridgeUrl && managed) {
      const env = substituteMap(bridgeEnv, subs);
      const timeout =
        bridgeCallTimeout === undefined
          ? {}
          : {
              [bridgeCallTimeout.field]:
                bridgeCallTimeout.unit === 'ms'
                  ? BRIDGE_TOOL_TIMEOUT_SEC * 1000
                  : BRIDGE_TOOL_TIMEOUT_SEC,
            };
      servers.connectors =
        serverShape === 'command-args'
          ? {
              command: BRIDGE_MCP_COMMAND,
              [bridgeEnvField]: env,
              ...timeout,
              ...serverFields,
            }
          : {
              type: 'local',
              command: [BRIDGE_MCP_COMMAND],
              [bridgeEnvField]: env,
              enabled: true,
              ...timeout,
              ...serverFields,
            };
    }
    return Object.keys(servers).length > 0 ? servers : undefined;
  };

  /** Assemble one config document from its ordered fragments. */
  const buildDoc = (fragments: DocFragments): DocTree => {
    const doc: DocTree = {};
    for (const fragment of fragments) {
      if ('set' in fragment) {
        if (!holds(fragment.when)) continue;
        mergeTree(doc, substituteRecord(fragment.set, subs, holds));
      } else if ('maxTurns' in fragment) {
        setPath(doc, fragment.maxTurns.path, DEFAULT_MAX_TURNS);
      } else if ('mcpServers' in fragment) {
        const f = fragment.mcpServers;
        // Doc-borne MCP never applies the vision image-omit flags — only the
        // argv-borne claude delivery declares that behavior.
        const servers = buildMcpServers(
          f.serverShape,
          f.bridgeEnvField,
          f.bridgeEnv,
          false,
          f.bridgeCallTimeout,
          f.serverFields,
        );
        if (servers) setPath(doc, f.path, servers);
      } else if ('instructionsRef' in fragment) {
        const ref = fragment.instructionsRef;
        const files = [
          ...(stagedInstructionsPath === undefined
            ? []
            : [`${ref.prefix}${stagedInstructionsPath}`]),
          ...(ref.also ?? []).map((file) => substitute(file, subs)),
        ];
        if (files.length > 0) setPath(doc, ref.path, files);
      }
    }
    return doc;
  };

  // -------------------------------------------------------------------------
  // argv — the ordered slot walk
  // -------------------------------------------------------------------------
  const argv: string[] = [exec.bin];
  /** Env contributions collected while walking argv slots (model env maps,
   * the codex bridge env) — applied into the env assembly below. */
  const slotEnv: Record<string, string> = {};

  for (const slot of exec.argv) {
    if ('args' in slot) {
      argv.push(...slot.args.map((a) => substitute(a, subs)));
    } else if ('managedArgs' in slot) {
      if (managed) {
        argv.push(...slot.managedArgs.map((a) => substitute(a, subs)));
      }
    } else if ('byoArgs' in slot) {
      if (spec.credential.mode === 'byo') {
        argv.push(...slot.byoArgs.map((a) => substitute(a, subs)));
      }
    } else if ('subscriptionArgs' in slot) {
      if (spec.subscription) {
        argv.push(...slot.subscriptionArgs.map((a) => substitute(a, subs)));
      }
    } else if ('posture' in slot) {
      const chunk =
        spec.posture === 'plan' ? slot.posture.plan : slot.posture.act;
      argv.push(...chunk.map((a) => substitute(a, subs)));
    } else if ('maxTurns' in slot) {
      argv.push(slot.maxTurns.flag, String(DEFAULT_MAX_TURNS));
    } else if ('additionalDirs' in slot) {
      for (const dir of spec.additionalDirs ?? []) {
        argv.push(slot.additionalDirs.flag, dir);
      }
    } else if ('resume' in slot) {
      if (spec.resume) argv.push(slot.resume.flag, spec.resume);
    } else if ('model' in slot) {
      const m = slot.model;
      if (spec.model && !m.omitValues?.includes(spec.model)) {
        const delivered = m.transform
          ? MODEL_TRANSFORMS[m.transform](spec.model)
          : spec.model;
        const modelSubs: Substitutions = { ...subs, model: delivered };
        if (managed && m.managedPrefixArgs) {
          argv.push(...m.managedPrefixArgs.map((a) => substitute(a, subs)));
        }
        argv.push(m.flag, m.value ? substitute(m.value, modelSubs) : delivered);
        if (m.env) Object.assign(slotEnv, substituteMap(m.env, modelSubs));
        if (managed && m.managedEnv) {
          Object.assign(slotEnv, substituteMap(m.managedEnv, modelSubs));
        }
      }
    } else if ('instructions' in slot) {
      const s = slot.instructions;
      const text = s.transform
        ? INSTRUCTIONS_TRANSFORMS[s.transform](spec.instructions)
        : (spec.instructions ?? '');
      if (text) {
        argv.push(
          s.flag,
          // `configKey` emits `<key>=<TOML basic string>` (codex `-c`);
          // JSON.stringify IS TOML basic-string encoding for our payloads.
          s.configKey ? `${s.configKey}=${JSON.stringify(text)}` : text,
        );
      }
    } else if ('mcp' in slot) {
      const m = slot.mcp;
      if (m.delivery === 'config-json-flag') {
        const servers = buildMcpServers(
          'command-args',
          'env',
          m.bridgeEnv,
          m.omitImagesOnVision === true,
        );
        if (servers) {
          argv.push(
            m.flag,
            JSON.stringify({ mcpServers: servers }),
            ...(m.trailingArgs ?? []),
          );
        }
      } else {
        // codex-config-flags: `-c mcp_servers.*` TOML pairs; the bridge
        // child env rides codex's env_vars whitelist — codex forwards ONLY
        // whitelisted vars from its own process env to MCP stdio servers —
        // so the session key stays out of argv and lands in the exec env.
        const tomlStringArray = (values: readonly string[]): string =>
          `[${values.map((v) => JSON.stringify(v)).join(',')}]`;
        if (spec.mcp?.browser) {
          argv.push(
            '-c',
            `mcp_servers.playwright.command=${JSON.stringify(PLAYWRIGHT_MCP_COMMAND)}`,
            '-c',
            `mcp_servers.playwright.args=${tomlStringArray(
              PLAYWRIGHT_MCP_ARGS,
            )}`,
          );
        }
        if (spec.mcp?.bridgeUrl && managed) {
          argv.push(
            '-c',
            `mcp_servers.connectors.command=${JSON.stringify(BRIDGE_MCP_COMMAND)}`,
            '-c',
            `mcp_servers.connectors.env_vars=${tomlStringArray(Object.keys(m.bridgeEnv))}`,
            '-c',
            `mcp_servers.connectors.tool_timeout_sec=${BRIDGE_TOOL_TIMEOUT_SEC}`,
          );
          Object.assign(slotEnv, substituteMap(m.bridgeEnv, subs));
        }
      }
    } else if ('toolDeny' in slot) {
      const d = slot.toolDeny;
      const denied = [
        ...(d.always ?? []),
        ...(managed ? (d.managed ?? []) : []),
      ];
      if (denied.length > 0) argv.push(d.flag, denied.join(','));
    } else if ('prompt' in slot) {
      argv.push(spec.prompt);
    }
  }

  // -------------------------------------------------------------------------
  // stdin
  // -------------------------------------------------------------------------
  let stdin: string | undefined;
  let stdinMode: 'close' | 'hold' = 'close';
  if (exec.stdin.mode === 'prompt-text') {
    stdin = spec.prompt;
  } else if (exec.stdin.mode === 'ndjson-user-message') {
    const prompt = exec.stdin.promptTransform
      ? PROMPT_TRANSFORMS[exec.stdin.promptTransform](spec.prompt, spec.model)
      : spec.prompt;
    stdin = buildStdinUserMessage(prompt);
    // Held open: the platform pushes steer messages as further NDJSON lines
    // while the process lingers; the runner sends EOF once the turn's
    // terminal event arrived and no background tasks remain.
    stdinMode = 'hold';
  } else if (exec.stdin.mode === 'json-envelope') {
    const envelope: DocTree = {};
    for (const entry of exec.stdin.envelope) {
      if ('prompt' in entry) {
        envelope.prompt = spec.prompt;
      } else if ('instructions' in entry) {
        if (spec.instructions) {
          envelope[entry.instructions.key] = spec.instructions;
        }
      } else if ('doc' in entry) {
        if (!holds(entry.doc.when)) continue;
        envelope[entry.doc.key] = buildDoc(entry.doc.fragments);
      }
    }
    stdin = JSON.stringify(envelope);
  }

  // -------------------------------------------------------------------------
  // env
  // -------------------------------------------------------------------------
  const env: Record<string, string> = {};
  if (exec.env?.base) Object.assign(env, substituteMap(exec.env.base, subs));
  if (managed && exec.env?.managed) {
    Object.assign(env, substituteMap(exec.env.managed, subs));
  }
  if (spec.credential.mode === 'byo') {
    // The caller-built credential env map merges VERBATIM — the caller keyed
    // it within the YAML's credentialEnvKeys; the interpreter neither
    // renames nor substitutes user credential values.
    Object.assign(env, spec.credential.env);
  }
  Object.assign(env, slotEnv);
  if (exec.vision && spec.vision && managed) {
    Object.assign(env, substituteMap(exec.vision.env, subs));
  }
  if (exec.steering && spec.execId) {
    Object.assign(env, substituteMap(exec.steering.env, subs));
  }
  if (
    exec.conversationStore &&
    spec.conversation !== undefined &&
    spec.inSharedStore !== true
  ) {
    env[exec.conversationStore.fileVar] = conversationStoreFile(
      exec.conversationStore,
      spec.conversation,
    );
  }
  for (const [varName, doc] of Object.entries(exec.envDocs ?? {})) {
    env[varName] = JSON.stringify(buildDoc(doc.fragments));
  }
  // The runtime image floors CLAUDE_CODE_EFFORT_LEVEL=max +
  // CLAUDE_CODE_ALWAYS_ENABLE_EFFORT=1 for the in-sandbox agent — a
  // Claude-tuned default whose rationale assumed a foreign model ignores
  // effort. Through a gateway's dialect translation the forced effort DOES
  // reach foreign models, and a weak one collapses mid-turn (observed live:
  // deepseek-flash answering ONE completion token at a 42k-token prompt,
  // ending its turn between two file reads). For a non-Claude model, turn
  // the reasoning request OFF for this exec: the explicit disable switches
  // are the levers the CLI honours regardless of value semantics (the
  // ALWAYS_ENABLE floor is set-means-on — overriding it to '0' was verified
  // NOT to strip the effort param on 2.1.173; on 2.1.283 the switches still
  // leave `thinking` off the request). Per-exec env overrides the image
  // floor; recognised Claude ids keep full adaptive thinking — which Opus 5.5
  // and the Fable models require: they refuse a disabled `thinking`.
  //
  // The CLI also opens every system prompt with an attribution line
  // (`x-anthropic-billing-header: …`). On 2.1.173 it carried a checksum
  // (`cch=…`) that changed on every request. Anthropic's API reads that
  // line; a foreign model's server sees plain text at the top of the system
  // prompt, so its prefix cache ended there and every turn prefilled the
  // whole conversation again (observed live on a split local GLM: 16,276
  // tokens cached per turn — the tool definitions its template renders first
  // — at any context size). 2.1.283 sends no per-request checksum, and an
  // explicit '0' still drops the line, which a foreign model never needs;
  // Claude models keep it, and the subscription lane only ever serves Claude.
  // Env-only variants run the same CLI and need the same adaptations.
  // The parser family alone is not enough: Qwen shares its JSON dialect.
  if (
    exec.bin === 'claude' &&
    isClaudeModelRef(spec.model) &&
    Boolean(process.env.TALE_SANDBOX_CLAUDE_EFFORT)
  ) {
    env.CLAUDE_CODE_EFFORT_LEVEL =
      process.env.TALE_SANDBOX_CLAUDE_EFFORT ?? 'max';
  }
  if (exec.bin === 'claude' && !isClaudeModelRef(spec.model)) {
    env.CLAUDE_CODE_DISABLE_THINKING = '1';
    env.CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING = '1';
    env.CLAUDE_CODE_ATTRIBUTION_HEADER = '0';
    // A self-hosted model served by several replicas keeps each
    // conversation's prompt prefix in ONE replica's cache, so a turn the
    // balancer sends to another replica prefills the whole conversation again
    // (observed live: one 42-turn agent exec changed replica 20 times and
    // spent a seventh of its model time re-reading its own context). Name
    // the exec in every request so a balancer can keep it on one replica: the
    // managed gateway forwards an `x-bf-eh-<name>` header upstream as
    // `<name>`. A balancer that does not hash it is unaffected.
    if (spec.execId && spec.credential.mode === 'managed') {
      env.ANTHROPIC_CUSTOM_HEADERS = [
        env.ANTHROPIC_CUSTOM_HEADERS,
        `${CACHE_AFFINITY_GATEWAY_HEADER}: ${spec.execId}`,
      ]
        .filter(Boolean)
        .join('\n');
    }
  }

  // -------------------------------------------------------------------------
  // staged files + subscription delivery
  // -------------------------------------------------------------------------
  const stagedFiles: Array<{ path: string; content: string }> = [];
  if (stagedInstructionsPath !== undefined && spec.instructions) {
    stagedFiles.push({
      path: stagedInstructionsPath,
      content: spec.instructions,
    });
  }
  if (spec.subscription && delivery) {
    if (delivery.kind === 'env' && subscriptionTokenVar !== undefined) {
      // Empty overrides also clear credentials inherited from the session.
      // Deleting an entry would leave the inherited value in effect.
      for (const key of delivery.clearEnv ?? []) env[key] = '';
      env[subscriptionTokenVar] = spec.subscription.secret;
      if (delivery.baseUrlVar && spec.subscription.baseUrl) {
        env[delivery.baseUrlVar] = spec.subscription.baseUrl;
      }
      if (delivery.accountIdVar && spec.subscription.accountId) {
        env[delivery.accountIdVar] = spec.subscription.accountId;
      }
    } else if (delivery.kind === 'staged-file') {
      stagedFiles.push({
        path: delivery.path,
        content: spec.subscription.secret,
      });
    }
  }

  markHarnessKeys(fact, env, [
    ...(subscriptionTokenVar === undefined ? [] : [subscriptionTokenVar]),
    ...(spec.credential.mode === 'byo' ? Object.keys(spec.credential.env) : []),
  ]);

  return {
    argv,
    env,
    cwd: spec.workdir,
    ...(stdin !== undefined && { stdin }),
    stdinMode,
    ...(stagedFiles.length > 0 && { stagedFiles }),
  };
}

/** The key variables a turn's harness may carry besides its own
 * `credentialEnvKeys`: the session's gateway key, under the names the
 * vision tools and the connectors bridge read it by. */
const SESSION_KEY_ENV = ['TALE_GATEWAY_TOKEN', 'TALE_CONNECTORS_TOKEN'];

/** The names runnerd moves onto the harness guard's descriptor, and the
 * program that takes them (`harnessDefinitionSchema.keysGuard`). */
const HARNESS_KEYS_ENV = 'TALE_HARNESS_KEYS';
const HARNESS_KEYS_EXE_ENV = 'TALE_HARNESS_KEYS_EXE';
const HARNESS_KEYS_SCRIPT_ENV = 'TALE_HARNESS_KEYS_SCRIPT';
const HARNESS_KEYS_VIA_ENV = 'TALE_HARNESS_KEYS_VIA';

/**
 * Name the exec's keys for the harness guard: every credential, subscription
 * and session key variable the exec sets to a value, and every variable of a
 * person's own credential, but a `*_URL`. An emptied variable
 * stays in the environment, where it overrides one the session carries.
 * Names only: the values stay where they are, and runnerd, where the image
 * has the guard, moves them onto its descriptor (exec-manager.ts).
 */
function markHarnessKeys(
  fact: HarnessDefinition,
  env: Record<string, string>,
  /** The subscription's token variable and a person's own credential
   * variables, when the turn has them. */
  turnKeys: readonly string[],
): void {
  if (fact.keysGuard === undefined) return;
  const candidates = new Set([
    ...fact.credentialEnvKeys,
    ...SESSION_KEY_ENV,
    ...turnKeys,
  ]);
  // A base URL a credential list names beside its key is no secret.
  const names = Object.keys(env).filter(
    (name) =>
      candidates.has(name) && !name.endsWith('_URL') && env[name] !== '',
  );
  if (names.length === 0) return;
  env[HARNESS_KEYS_ENV] = names.join(',');
  env[HARNESS_KEYS_EXE_ENV] = fact.keysGuard.exe.join(',');
  if (fact.keysGuard.script !== undefined)
    env[HARNESS_KEYS_SCRIPT_ENV] = fact.keysGuard.script;
  if (fact.keysGuard.via !== undefined)
    env[HARNESS_KEYS_VIA_ENV] = fact.keysGuard.via.join(',');
}
