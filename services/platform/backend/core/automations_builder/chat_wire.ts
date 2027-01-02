/**
 * Shared chat wire shaping: a conversation in, an HTTP request out,
 * and a provider payload back into text.
 *
 * Kept separate from the call itself (`model_call.ts`) because this part is
 * pure data mapping and deserves to be tested without a network, a
 * credential, or a Node runtime. Two formats exist because provider
 * connectors declare exactly two: OpenAI-compatible chat completions and
 * Anthropic messages. An OpenAI-compatible connector speaks a third body for
 * a model whose catalog entry says its function tools work only on the
 * Responses API (`toolCallingApi: responses`), and a gateway for an OpenAI
 * model whose vendor serves its tools only there (`chat/gateway_wire.ts`).
 *
 * Two shape rules matter and are easy to get wrong:
 *  - Anthropic takes the system prompt as a top-level parameter, not as a
 *    message (the Responses API too, as `instructions`). Consecutive
 *    Anthropic messages of the same role are merged here.
 *  - `max_tokens` is mandatory for Anthropic and caps the reply on OpenAI.
 */

import type {
  ApiFormat,
  ModelCatalogEntry,
  WireDialect,
} from '@tale/shared/schemas/providers';

import type { TurnSampling } from '../../../lib/chat/effort';
import type { WireTool } from '../../../lib/chat/tools';
import type { ChatWireMessage } from '../../../lib/chat/wire-parts';
import type { CallUsage } from '../../../lib/shared/pricing/token-cost';
import { isRecord } from '../../../lib/utils/type-utils';
import {
  failureWords,
  readAnswerUsage,
  readStreamFailure,
} from '../chat/stream_decode';
import { sanitizeError } from '../lib/utils/sanitize_secrets';

export interface ChatWireRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/** What a reply used and, where it says so, what it cost. */
export interface ReplyUsage extends CallUsage {
  /** Both counts came from the provider: a zero is then a zero, never a
   * count it left out. */
  reported?: boolean;
}

export interface ChatWireReply {
  content: string;
  usage: ReplyUsage;
}

/** The stored excerpt of an upstream error body — sized for a whole
 * pretty-printed provider error; secrets are handled by redaction
 * (`sanitizeError`), not by cutting the text short. */
export const ERROR_EXCERPT = 2000;

const NO_TEXT = 'the model returned no text content';

/**
 * A well-formed reply that carries no text — a thinking-by-default model
 * that spent its whole output cap reasoning, say. Distinct from a malformed
 * payload: the call happened and was billed, so the counts ride the error
 * for the caller to book, and a caller that can use nothing else still
 * learns what it paid. The message is the one every consumer already
 * matches on.
 */
export class EmptyReplyError extends Error {
  readonly usage: ChatWireReply['usage'];
  constructor(usage: ChatWireReply['usage'], message = NO_TEXT) {
    super(message);
    this.name = 'EmptyReplyError';
    this.usage = usage;
  }
}

export type {
  ChatWireMessage,
  WireToolCall,
  WireToolResult,
} from '../../../lib/chat/wire-parts';

export interface ChatWireArgs {
  apiFormat: ApiFormat;
  /**
   * The connector's declared dialect refinement (see `wireDialectSchema`).
   * `openai-modern` (api.openai.com, Azure v1) spells the output cap
   * `max_completion_tokens` and sends a custom temperature only for models
   * KNOWN not to reason. Absent keeps the classic OpenAI-compatible body
   * byte-identical to what it always was.
   */
  wireDialect?: WireDialect;
  /**
   * Whether the model declares a reasoning capability in its catalog entry —
   * absent when no catalog entry exists (credential-allowlist connectors like
   * Azure, or a free-typed model id). Two surfaces read it, and both treat
   * unknown as reasoning: the `openai-modern` dialect, where reasoning models
   * reject any non-default temperature, and the Anthropic wire, where every
   * model after Claude Opus 4.6 does (and an older one does while it thinks).
   */
  reasoningModel?: boolean;
  /**
   * The model's tool API, from its catalog entry — or, for an OpenAI model
   * on a gateway, the direct chat call's pick (`chat/gateway_wire.ts`).
   * `responses` builds the OpenAI Responses API body (`POST
   * <base>/responses`) instead of Chat Completions — the one wire on which
   * such a model's function tools work, and on which a gateway relays the
   * vendor's stream untranslated. Only an OpenAI-compatible connector can
   * spell it. Absent keeps the connector's own format.
   */
  toolCallingApi?: ModelCatalogEntry['toolCallingApi'];
  /** The connector's API origin, with or without a trailing slash. */
  baseUrl: string;
  modelId: string;
  apiKey: string;
  messages: ChatWireMessage[];
  /** The tool definitions to offer. Absent omits the parameter entirely, so
   * a tool-free body is byte-identical to what it was before tools existed
   * (the prompt-cache prefix must not move). */
  tools?: readonly WireTool[];
  /**
   * The round may call no tool — its budget is spent and the model must
   * answer — while its transcript still carries the earlier rounds' calls.
   * The Anthropic wire refuses tool blocks without tool definitions (400
   * "Requests must define tools when including 'tool_use' or 'tool_result'
   * blocks"), so it keeps `tools` and forbids calls with `tool_choice:
   * none`; the OpenAI-format wires accept such a transcript without tools
   * and leave them out, as before.
   */
  toolsWithheld?: boolean;
  /** Absent OMITS the parameter from the body — a thinking-enabled request
   * must not carry a custom temperature. */
  temperature?: number;
  maxTokens: number;
  /**
   * The turn's reasoning control, when one was resolved. EVERY body spells
   * an effort level — `reasoning_effort` on Chat Completions,
   * `reasoning.effort` on the Responses API, `output_config.effort` on the
   * Anthropic wire — each folding the step to its own vocabulary. A
   * thinking-token budget is an Anthropic-wire control alone; an OpenAI body
   * cannot spell it and drops it loudly.
   */
  reasoning?: TurnSampling['reasoning'];
  /** Provider attribution headers the platform sends where they apply. */
  extraHeaders?: Record<string, string>;
  /**
   * The request is one of a conversation that sends it again, grown: the
   * next tool round, the next turn. The Anthropic wire caches nothing it is
   * not told to, so it marks the system prompt's parts — `systemParts`, the
   * instructions every user of the agent shares and then the person's own,
   * which joined with a blank line are the system message — and the
   * conversation up to the newest message as cache breakpoints. The other
   * wires cache a repeated prefix on their own and send the same body as
   * without it — unless `contentBreakpoints` says the gateway passes the
   * breakpoints through to a vendor that needs them (Claude on OpenRouter):
   * then the Chat Completions body marks them on its content parts, the
   * spelling such a gateway reads. Absent, nothing is marked: a one-off call
   * would pay the cache write and never read it.
   */
  promptCache?: {
    systemParts: readonly string[];
    contentBreakpoints?: boolean;
  };
}

/** The Anthropic messages API is versioned by header, not by path. */
const ANTHROPIC_VERSION = '2023-06-01';

/** The effort values a resolved turn can carry — the user's five steps plus
 * the catalog's off literals. */
type EffortValue = Extract<
  NonNullable<TurnSampling['reasoning']>,
  { kind: 'effort' }
>['value'];

/**
 * The effort step as each surface spells it — the fold the resolver
 * deliberately does NOT apply, so neither endpoint is capped by the other's
 * vocabulary.
 *
 * OpenAI-compatible endpoints take three levels, so the top three steps all
 * land on `high`; the `off` literals a catalog may declare (`none`,
 * `minimal`) pass straight through, which is the whole point of declaring
 * them. Anthropic's `output_config.effort` takes all five, spelling the
 * fourth `xhigh` — but has no off literal at all, so an `off` declaration on
 * an Anthropic-wire model resolves to `undefined` and the parameter is left
 * off the body rather than guessed at. The Responses API takes all five too
 * (`xhigh`, `max`: the vendor's pages for the models that need this wire
 * list both) and passes the off literals through.
 */
const OPENAI_EFFORT_LEVELS = {
  none: 'none',
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  extra: 'high',
  max: 'high',
} as const satisfies Record<EffortValue, string>;

const RESPONSES_EFFORT_LEVELS = {
  none: 'none',
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  extra: 'xhigh',
  max: 'max',
} as const satisfies Record<EffortValue, string>;

const ANTHROPIC_EFFORT_LEVELS = {
  none: undefined,
  minimal: undefined,
  low: 'low',
  medium: 'medium',
  high: 'high',
  extra: 'xhigh',
  max: 'max',
} as const satisfies Record<EffortValue, string | undefined>;

/**
 * The reasoning parameter for one body, or `{}` when this dialect cannot
 * spell the resolved knob.
 *
 * A drop is a MISCONFIGURATION, never a routine outcome: the catalog entry
 * declares a knob the connector's wire has no parameter for, so the user's
 * pick reaches the endpoint as nothing at all. The shipped catalogs are held
 * to the pairing by a guard over the shipped tree
 * (`lib/providers/load_system_config.test.ts`); a custom org catalog is not,
 * so a drop says so on the console rather than degrading in silence — which
 * is exactly how both shipped mismatches went unnoticed.
 */
function reasoningParameter(
  body: ApiFormat | 'responses',
  reasoning: TurnSampling['reasoning'],
  modelId: string,
): Record<string, unknown> {
  if (reasoning === undefined) return {};
  if (body === 'anthropic') {
    if (reasoning.kind === 'thinking') {
      return {
        thinking: { type: 'enabled', budget_tokens: reasoning.budgetTokens },
      };
    }
    const effort = ANTHROPIC_EFFORT_LEVELS[reasoning.value];
    if (effort === undefined) {
      console.warn(
        `[chat-wire] model "${modelId}" resolved reasoning to "${reasoning.value}", which the Anthropic messages wire has no effort level for — the turn runs at the endpoint's own default`,
      );
      return {};
    }
    return { output_config: { effort } };
  }
  if (reasoning.kind === 'thinking') {
    console.warn(
      `[chat-wire] model "${modelId}" declares the budget-tokens knob, which an OpenAI-compatible wire cannot spell — the turn runs at the endpoint's own default; the catalog entry should declare the effort knob for this connector`,
    );
    return {};
  }
  if (body === 'responses') {
    return { reasoning: { effort: RESPONSES_EFFORT_LEVELS[reasoning.value] } };
  }
  return { reasoning_effort: OPENAI_EFFORT_LEVELS[reasoning.value] };
}

function stripTrailingSlash(url: string): string {
  return url.endsWith('/') ? url.slice(0, -1) : url;
}

/** Fold consecutive same-role turns into one, preserving order and text. */
function mergeAdjacentRoles(
  messages: Array<{ role: 'user' | 'assistant'; content: string }>,
): Array<{ role: 'user' | 'assistant'; content: string }> {
  const merged: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  for (const message of messages) {
    const previous = merged.at(-1);
    if (previous && previous.role === message.role) {
      previous.content = `${previous.content}\n\n${message.content}`;
      continue;
    }
    merged.push({ ...message });
  }
  return merged;
}

/** True when the request carries any tool material — definitions on offer or
 * tool turns in the transcript. A tool-free request keeps the exact body
 * shape it had before tools existed (string contents), so prompt caches and
 * golden tests never move. */
function carriesToolMaterial(args: ChatWireArgs): boolean {
  if (args.tools !== undefined && args.tools.length > 0) return true;
  return args.messages.some(
    (message) =>
      (message.toolCalls !== undefined && message.toolCalls.length > 0) ||
      (message.toolResults !== undefined && message.toolResults.length > 0),
  );
}

/** True when any user turn carries a resolved image — images only exist in
 * BLOCK form on both dialects, so their presence switches the body shape the
 * same way tool material does. A message with only unresolved
 * `attachmentRefs` does NOT count: the host either resolved them into
 * `images` or already textualized them. */
function carriesImages(args: ChatWireArgs): boolean {
  return args.messages.some(
    (message) => message.images !== undefined && message.images.length > 0,
  );
}

/** A prompt-cache breakpoint: the request up to and including the block
 * that carries it is kept for the next request that starts the same way. */
const CACHE_BREAKPOINT = { type: 'ephemeral' } as const;

/** An Anthropic content block — text, an image, a tool call, or a result —
 * any of which may carry a cache breakpoint. */
type AnthropicBlock = (
  | { type: 'text'; text: string }
  | {
      type: 'image';
      source: { type: 'base64'; media_type: string; data: string };
    }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | {
      type: 'tool_result';
      tool_use_id: string;
      content: string;
    }
) & { cache_control?: typeof CACHE_BREAKPOINT };

/** One Anthropic message: blocks, or the plain string of a body that carries
 * neither tool material nor images. */
interface AnthropicTurn {
  role: 'user' | 'assistant';
  content: AnthropicBlock[] | string;
}

/**
 * The conversation's cache breakpoint, on the last block of the newest turn
 * the NEXT request will send unchanged. A round answering tool calls ends on
 * their results, which the next round sends again: the breakpoint goes
 * there. A round ending on the person's newest message (or a notice to the
 * model) goes on the turn before it — that message carries the turn's clock
 * and notices, which the next turn does not send again, so a breakpoint on
 * it would be a write nobody reads. A turn whose content is a plain string
 * becomes one text block, the same message in the dialect's other spelling.
 */
function markConversationBreakpoint(turns: AnthropicTurn[]): void {
  const lastIndex = turns.length - 1;
  const last = turns[lastIndex];
  if (last === undefined) return;
  const answersTools =
    Array.isArray(last.content) &&
    last.content.length > 0 &&
    last.content.every((block) => block.type === 'tool_result');
  const target = turns[answersTools ? lastIndex : lastIndex - 1];
  if (target === undefined) return;
  const blocks: AnthropicBlock[] =
    typeof target.content === 'string'
      ? target.content.length > 0
        ? [{ type: 'text', text: target.content }]
        : []
      : target.content;
  const final = blocks.at(-1);
  if (final === undefined) return;
  blocks[blocks.length - 1] = { ...final, cache_control: CACHE_BREAKPOINT };
  target.content = blocks;
}

/**
 * Cache breakpoints on a Chat Completions body, for a gateway that hands
 * them to a vendor that caches only what it is told (Claude on OpenRouter):
 * the system message as its parts, each marked, and the last user message
 * the next request sends unchanged. Such a gateway reads a breakpoint on a
 * system or user text part only. A round answering tool calls marks the
 * turn's newest message, which every later round of the turn sends again; a
 * round ending on the newest message (or a notice to the model) marks the
 * user message before it, since the newest one carries the turn's clock and
 * notices, which the next turn does not send again.
 */
function markContentBreakpoints(
  messages: Array<Record<string, unknown>>,
  systemParts: readonly string[],
): void {
  const parts = systemParts.filter((part) => part.length > 0);
  const system = messages[0];
  if (
    system?.role === 'system' &&
    parts.length > 0 &&
    system.content === parts.join('\n\n')
  ) {
    system.content = parts.map((text) => ({
      type: 'text',
      text,
      cache_control: CACHE_BREAKPOINT,
    }));
  }
  const users = messages.filter((message) => message.role === 'user');
  const target = messages.at(-1)?.role === 'tool' ? users.at(-1) : users.at(-2);
  if (target === undefined) return;
  const content = target.content;
  const blocks: Array<Record<string, unknown>> =
    typeof content === 'string'
      ? content.length > 0
        ? [{ type: 'text', text: content }]
        : []
      : Array.isArray(content)
        ? content.filter(
            (block): block is Record<string, unknown> =>
              typeof block === 'object' && block !== null,
          )
        : [];
  const lastText = blocks.findLastIndex((block) => block.type === 'text');
  const marked = blocks[lastText];
  if (marked === undefined) return;
  blocks[lastText] = { ...marked, cache_control: CACHE_BREAKPOINT };
  target.content = blocks;
}

/** The Anthropic `system` parameter: the parts as text blocks, each a cache
 * breakpoint, when the request is marked for the cache and its parts are
 * the system prompt; the plain string otherwise. */
function anthropicSystem(
  system: string,
  promptCache: ChatWireArgs['promptCache'],
): string | AnthropicBlock[] {
  const parts = promptCache?.systemParts.filter((part) => part.length > 0);
  if (parts === undefined || parts.length === 0) return system;
  // Parts that are not the system prompt are a caller's mistake: sending
  // them would change what the model reads. The string goes out as it is.
  if (parts.join('\n\n') !== system) return system;
  return parts.map((text) => ({
    type: 'text',
    text,
    cache_control: CACHE_BREAKPOINT,
  }));
}

/** Anthropic turns in BLOCK form, for a transcript that carries tool calls.
 * Tool results ride in USER turns (that is the dialect), and adjacent
 * same-role turns merge by concatenating their blocks. */
function anthropicBlockTurns(
  messages: ChatWireMessage[],
): Array<{ role: 'user' | 'assistant'; content: AnthropicBlock[] }> {
  const turns: Array<{
    role: 'user' | 'assistant';
    content: AnthropicBlock[];
  }> = [];
  const push = (role: 'user' | 'assistant', blocks: AnthropicBlock[]) => {
    if (blocks.length === 0) return;
    const previous = turns.at(-1);
    if (previous && previous.role === role) {
      previous.content.push(...blocks);
      return;
    }
    turns.push({ role, content: blocks });
  };
  for (const message of messages) {
    if (message.role === 'system') continue;
    if (message.role === 'tool') {
      push(
        'user',
        (message.toolResults ?? []).map((result) => ({
          type: 'tool_result' as const,
          tool_use_id: result.callId,
          content: result.content,
        })),
      );
      continue;
    }
    const blocks: AnthropicBlock[] = [];
    if (message.content.length > 0) {
      blocks.push({ type: 'text', text: message.content });
    }
    for (const image of message.images ?? []) {
      blocks.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: image.mediaType,
          data: image.dataBase64,
        },
      });
    }
    if (message.role === 'assistant') {
      for (const call of message.toolCalls ?? []) {
        blocks.push({
          type: 'tool_use',
          id: call.id,
          name: call.name,
          input: call.input ?? {},
        });
      }
    }
    push(message.role === 'assistant' ? 'assistant' : 'user', blocks);
  }
  return turns;
}

/** The transcript as Responses API `input` items. System turns are left to
 * `instructions`. A user turn is a message (its images `input_image` parts),
 * an assistant turn its text as a message followed by one `function_call`
 * item per call, and each tool result a `function_call_output` item, paired
 * by `call_id`. No item carries a stored id: the request is `store: false`,
 * so each round sends the whole transcript, as Chat Completions does. */
function responsesInput(
  messages: ChatWireMessage[],
): Array<Record<string, unknown>> {
  const input: Array<Record<string, unknown>> = [];
  for (const message of messages) {
    if (message.role === 'system') continue;
    if (message.role === 'tool') {
      for (const result of message.toolResults ?? []) {
        input.push({
          type: 'function_call_output',
          call_id: result.callId,
          output: result.content,
        });
      }
      continue;
    }
    if (message.role === 'user') {
      // Images force the content-parts array; a text-only turn keeps the
      // plain string, as on Chat Completions.
      const images = message.images ?? [];
      input.push({
        role: 'user',
        content:
          images.length > 0
            ? [
                ...(message.content.length > 0
                  ? [{ type: 'input_text', text: message.content }]
                  : []),
                ...images.map((image) => ({
                  type: 'input_image',
                  image_url: `data:${image.mediaType};base64,${image.dataBase64}`,
                })),
              ]
            : message.content,
      });
      continue;
    }
    if (message.content.length > 0) {
      input.push({ role: 'assistant', content: message.content });
    }
    for (const call of message.toolCalls ?? []) {
      input.push({
        type: 'function_call',
        call_id: call.id,
        name: call.name,
        arguments: JSON.stringify(call.input ?? {}),
      });
    }
  }
  return input;
}

/**
 * The OpenAI Responses API request, for a model whose function tools work
 * only there (and for an OpenAI model on a gateway that serves the API, see
 * `chat/gateway_wire.ts`). The system prompt rides `instructions`; the output cap is
 * `max_output_tokens`, the surface's only spelling; a custom temperature
 * rides only a model KNOWN not to reason, as on the `openai-modern` dialect.
 * Function tools are declared flat and NOT strict: the Responses API
 * validates strictly unless told otherwise, and the chat's tool schemas were
 * written for Chat Completions, which does not. `store: false` keeps the
 * conversation off the vendor's side.
 */
function buildResponsesRequest(
  args: ChatWireArgs,
  base: string,
  extra: Record<string, string>,
): ChatWireRequest {
  const instructions = args.messages
    .filter((message) => message.role === 'system')
    .map((message) => message.content)
    .join('\n\n');
  const sendTemperature =
    args.temperature !== undefined && args.reasoningModel === false;
  return {
    url: `${base}/responses`,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${args.apiKey}`,
      ...extra,
    },
    body: JSON.stringify({
      model: args.modelId,
      ...(instructions ? { instructions } : {}),
      max_output_tokens: args.maxTokens,
      ...(sendTemperature ? { temperature: args.temperature } : {}),
      ...reasoningParameter('responses', args.reasoning, args.modelId),
      ...(args.tools !== undefined &&
      args.tools.length > 0 &&
      args.toolsWithheld !== true
        ? {
            tools: args.tools.map((tool) => ({
              type: 'function',
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters,
              strict: false,
            })),
          }
        : {}),
      input: responsesInput(args.messages),
      store: false,
    }),
  };
}

export function buildChatRequest(args: ChatWireArgs): ChatWireRequest {
  const base = stripTrailingSlash(args.baseUrl);
  const extra = args.extraHeaders ?? {};
  // Tool material and images each force BLOCK form; a body carrying neither
  // keeps the exact string-content shape it had before either existed, so
  // prompt caches and golden tests never move.
  const toolMode = carriesToolMaterial(args) || carriesImages(args);

  if (args.toolCallingApi === 'responses') {
    // The Responses API is an OpenAI surface; an Anthropic-format connector
    // has nothing to send such a model's tools on. The chat host refuses
    // that pairing before the turn starts — this is the last line.
    if (args.apiFormat !== 'openai') {
      throw new Error(
        `model "${args.modelId}" needs the Responses API for its tools, which an ${args.apiFormat} connector cannot speak`,
      );
    }
    return buildResponsesRequest(args, base, extra);
  }

  if (args.apiFormat === 'anthropic') {
    const system = args.messages
      .filter((message) => message.role === 'system')
      .map((message) => message.content)
      .join('\n\n');
    const turns: AnthropicTurn[] = toolMode
      ? anthropicBlockTurns(args.messages)
      : mergeAdjacentRoles(
          args.messages
            .filter((message) => message.role !== 'system')
            .map((message) => ({
              role: message.role === 'assistant' ? 'assistant' : 'user',
              content: message.content,
            })),
        );
    if (args.promptCache !== undefined) markConversationBreakpoint(turns);
    const systemParam = anthropicSystem(system, args.promptCache);
    // Models released after Claude Opus 4.6 refuse every temperature but the
    // default (400: "Models released after Claude Opus 4.6 do not support
    // setting temperature"), and the older ones refuse it while thinking is
    // on. The catalog's reasoning declaration is the wire's only handle on
    // the generation, so the platform's default temperature rides only a
    // model KNOWN not to reason — unknown counts as reasoning, exactly as on
    // the openai-modern dialect.
    const sendTemperature =
      args.temperature !== undefined && args.reasoningModel === false;
    return {
      url: `${base}/v1/messages`,
      headers: {
        'content-type': 'application/json',
        'x-api-key': args.apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
        ...extra,
      },
      body: JSON.stringify({
        model: args.modelId,
        max_tokens: args.maxTokens,
        ...(sendTemperature ? { temperature: args.temperature } : {}),
        ...reasoningParameter('anthropic', args.reasoning, args.modelId),
        ...(system ? { system: systemParam } : {}),
        ...(args.tools !== undefined && args.tools.length > 0
          ? {
              tools: args.tools.map((tool) => ({
                name: tool.name,
                description: tool.description,
                input_schema: tool.parameters,
              })),
              ...(args.toolsWithheld === true
                ? { tool_choice: { type: 'none' } }
                : {}),
            }
          : {}),
        messages: turns,
      }),
    };
  }

  const openAiMessages: Array<Record<string, unknown>> = [];
  for (const message of args.messages) {
    if (message.role === 'tool') {
      // One wire message per result: the dialect pairs each `tool_call_id`
      // with its own `role: 'tool'` turn.
      for (const result of message.toolResults ?? []) {
        openAiMessages.push({
          role: 'tool',
          tool_call_id: result.callId,
          content: result.content,
        });
      }
      continue;
    }
    const calls = message.role === 'assistant' ? (message.toolCalls ?? []) : [];
    // Images force the content-parts array; a text-only message keeps the
    // plain string so image-free bodies stay byte-identical.
    const images = message.images ?? [];
    const content =
      images.length > 0
        ? [
            ...(message.content.length > 0
              ? [{ type: 'text', text: message.content }]
              : []),
            ...images.map((image) => ({
              type: 'image_url',
              image_url: {
                url: `data:${image.mediaType};base64,${image.dataBase64}`,
              },
            })),
          ]
        : message.content;
    openAiMessages.push({
      role: message.role,
      content,
      ...(calls.length > 0
        ? {
            tool_calls: calls.map((call) => ({
              id: call.id,
              type: 'function',
              function: {
                name: call.name,
                arguments: JSON.stringify(call.input ?? {}),
              },
            })),
          }
        : {}),
    });
  }

  if (args.promptCache?.contentBreakpoints === true) {
    markContentBreakpoints(openAiMessages, args.promptCache.systemParts);
  }

  // The modern surface (api.openai.com, Azure v1) renamed the cap and made
  // reasoning models reject a custom temperature; the classic body must stay
  // byte-identical for every connector that does not declare the dialect.
  const modern = args.wireDialect === 'openai-modern';
  const sendTemperature =
    args.temperature !== undefined &&
    (!modern || args.reasoningModel === false);
  return {
    url: `${base}/chat/completions`,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${args.apiKey}`,
      ...extra,
    },
    body: JSON.stringify({
      model: args.modelId,
      ...(modern
        ? { max_completion_tokens: args.maxTokens }
        : { max_tokens: args.maxTokens }),
      ...(sendTemperature ? { temperature: args.temperature } : {}),
      ...reasoningParameter('openai', args.reasoning, args.modelId),
      ...(args.tools !== undefined &&
      args.tools.length > 0 &&
      args.toolsWithheld !== true
        ? {
            tools: args.tools.map((tool) => ({
              type: 'function',
              function: {
                name: tool.name,
                description: tool.description,
                parameters: tool.parameters,
              },
            })),
          }
        : {}),
      messages: openAiMessages,
    }),
  };
}

/** Missing/invalid counts must remain distinguishable from reported zero. */
function usageReported(usage: unknown, input: string, output: string): boolean {
  return (
    isRecord(usage) &&
    [usage[input], usage[output]].every(
      (value) =>
        typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
    )
  );
}

/**
 * Why a payload has no text. A server that sends its `200` before the work is
 * done, to show that it is alive, can refuse only in the body; that refusal is
 * the cause then, in the words a stream's would have. It stands for a server
 * error unless its code names another status: what went wrong after the
 * request was taken is the provider's trouble, not its author's mistake.
 */
function noTextError(
  apiFormat: ApiFormat,
  payload: Record<string, unknown>,
  usage: ReplyUsage,
  hasMessage: boolean,
): Error {
  const failure = readStreamFailure(apiFormat, payload);
  if (failure === undefined)
    return hasMessage ? new EmptyReplyError(usage) : new Error(NO_TEXT);
  const words = failureWords(failure) || 'it gave no reason';
  const message = `the model provider answered with an error: ${sanitizeError(words, ERROR_EXCERPT)}`;
  return Object.assign(
    // Only counts the provider sent are an amount to book.
    usage.reported === true
      ? new EmptyReplyError(usage, message)
      : new Error(message),
    {
      status: failure.status ?? 500,
      ...(failure.code !== undefined ? { code: failure.code } : {}),
    },
  );
}

/** What the answer used, every share included, zero where it says nothing. */
function countsOf(
  apiFormat: ApiFormat,
  answer: Record<string, unknown>,
): CallUsage {
  const usage = readAnswerUsage(apiFormat, answer);
  if (usage === undefined) return { inputTokens: 0, outputTokens: 0 };
  const { totalTokens: _total, ...counts } = usage;
  return counts;
}

/** Join the text parts of a content value that may be a string or blocks. */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      return isRecord(part) && typeof part.text === 'string' ? part.text : '';
    })
    .join('');
}

/**
 * Pull the reply text out of a provider payload. A payload with no text at
 * all is an error rather than a usable text result. A WELL-FORMED message with no text
 * (a reasoning-only reply) throws {@link EmptyReplyError} with the usage it
 * cost; a payload with no message at all throws a plain error, with the
 * provider's own reason when it gives one ({@link noTextError}).
 */
export function parseChatReply(
  apiFormat: ApiFormat,
  payload: unknown,
): ChatWireReply {
  if (!isRecord(payload))
    throw new Error('the model returned a non-object payload');
  const root = payload;

  if (apiFormat === 'anthropic') {
    const usage = {
      ...countsOf('anthropic', root),
      reported: usageReported(root.usage, 'input_tokens', 'output_tokens'),
    };
    const content = textOf(root.content);
    if (!content)
      throw noTextError(apiFormat, root, usage, Array.isArray(root.content));
    return { content, usage };
  }

  const choices = Array.isArray(root.choices) ? root.choices : [];
  const first = choices[0];
  const message =
    isRecord(first) && isRecord(first.message) ? first.message : null;
  const usage = {
    ...countsOf('openai', root),
    reported: usageReported(root.usage, 'prompt_tokens', 'completion_tokens'),
  };
  const content = textOf(message?.content);
  if (!content) throw noTextError(apiFormat, root, usage, message !== null);
  return { content, usage };
}
