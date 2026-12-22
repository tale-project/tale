'use node';

import type { PiiConfig } from '@tale/shared/schemas/pii';
import type {
  ApiFormat,
  ModelCatalogEntry,
  ProviderDefinition,
  WireDialect,
} from '@tale/shared/schemas/providers';

import { composeToolExecutors } from '../../../lib/agent/compose';
import type { WorkLoadout } from '../../../lib/agent/ladder';
import type { SkillCatalogEntry } from '../../../lib/agent/skills-block';
import {
  chatAgentFor,
  chatAssistantFor,
  type ConversationAgent,
} from '../../../lib/chat/assistant';
import {
  buildAudioTranscriptAppendix,
  stripAudioTranscriptAppendix,
} from '../../../lib/chat/audio-transcript';
import { resolveEffectiveWindow } from '../../../lib/chat/budget';
import type { ToolDoc } from '../../../lib/chat/context';
import {
  buildDocumentAppendix,
  buildImageAppendix,
  type DocumentAppendixEntry,
  type ImageAppendixEntry,
  type ImageReading,
} from '../../../lib/chat/document-appendix';
import {
  fitSamplingToWindow,
  resolveTurnSampling,
  type ReasoningEffort,
} from '../../../lib/chat/effort';
import {
  mergeServedBy,
  regionalEndpoint,
  sameServedBy,
} from '../../../lib/chat/serving';
import {
  CHAT_TOOL_DOCS,
  type ChatToolExecutor,
  type ToolCallRequest,
} from '../../../lib/chat/tools';
import {
  MAX_WORK_TOOL_ROUNDS,
  runTurn,
  userTurnParts,
} from '../../../lib/chat/turn';
import type {
  ModelCall,
  ResolvedAgent,
  ModelStreamChunk,
  TurnAttachment,
  TurnDeps,
  TurnOutcome,
  TurnRequest,
  TurnReroute,
} from '../../../lib/chat/turn';
import {
  messageText,
  type ChatMessage,
  type MessagePart,
  type ServedBy,
  type TurnFinishReason,
  type TurnUsage,
  type WorkToolsUnavailableReason,
} from '../../../lib/chat/types';
import {
  explodeMessagesForWire,
  type ChatWireMessage,
  type WireImage,
} from '../../../lib/chat/wire-parts';
import { checkProviderHostPolicy } from '../../../lib/net/host-policy';
import { EMBEDDING_SLUG } from '../../../lib/shared/constants/usage';
import { AppError } from '../../../lib/shared/errors/app-error';
import {
  CHAT_IMAGE_MODEL_MAX_SIZE,
  CHAT_MAX_FILE_COUNT,
  CHAT_UPLOAD_ALLOWED_TYPES,
  isAudioOrVideo,
  isDocument,
  isImage,
} from '../../../lib/shared/file-types';
import { providerAttributionHeaders } from '../../../lib/shared/providers/attribution';
import type { CredentialAuth } from '../../../lib/shared/providers/resolve_execution';
import { chosenSkills, leadingSkillNames } from '../../../lib/skills/slash';
import { settled, unwrap } from '../../../lib/utils/settled';
import { isTextBasedFile } from '../../../lib/utils/text-file-types';
import {
  buildChatRequest,
  type ChatWireRequest,
} from '../automations_builder/chat_wire';
import { createBuilderModel } from '../automations_builder/model_call';
import type { EmbeddingMeter } from '../knowledge/embedding';
import {
  RAG_ERROR_PII_SCAN_FAILED,
  READ_REFUSED_RAG_ERROR_CODES,
} from '../knowledge/rag_error_codes';
import type { ActionCtx } from '../lib/ctx';
import { internal } from '../lib/handler_names';
import { orgSlugFromIdOrNull } from '../lib/helpers/org_slug';
import { GATEWAY_REFUSAL_STATUSES } from '../lib/providers/gateway_refusal';
import { sniffRasterMediaType } from '../lib/providers/image_wire';
import {
  resolveChatModel,
  type ChatAutoResolutionRefusal,
} from '../lib/providers/resolve_chat_model';
import { resolveModel } from '../lib/providers/resolve_model';
import { resolveOrgVisionModel } from '../lib/providers/resolve_vision_model';
import { getOrgProviderCatalog } from '../lib/providers/servable_catalog';
import { readBlobBytes } from '../lib/storage/blob_access';
import { sanitizeError } from '../lib/utils/sanitize_secrets';
import { resolveProviderCredential } from '../provider_credentials/resolve_credential';
import {
  createChatToolExecutor,
  type ChatToolContext,
} from './assistant_tools';
import type { CallMeter } from './call_meter';
import { readCustomInstructions } from './custom_instructions';
import {
  gatewayResponsesPick,
  gatewayResponsesReasoning,
  isOpenAiGateway,
  noteArgumentsLost,
  noteResponsesRefused,
  toolMissingInput,
  type GatewayModel,
} from './gateway_wire';
import {
  buildTurnGuardrails,
  mandatoryInstructionsFor,
  readTurnPolicies,
} from './guardrails';
import {
  createImageReader,
  IMAGE_READ_AGENT_SLUG,
  IMAGE_READ_MAX_OUTPUT_TOKENS,
  type ImageToRead,
} from './image_reading';
import { resolveProjectContext } from './project_context';
import {
  readEvent,
  readServedBy,
  readServedByHeaders,
  readStreamFailure,
  type StreamDecodeState,
  type StreamDialect,
  type StreamFailure,
  type ToolCallDraft,
} from './stream_decode';
import { createStallGuard, type StallGuard } from './stream_stall';
import { readTaskHandover } from './task_handover';

/** The stored excerpt of an upstream error body. This is the ONLY record of
 * the provider's answer anywhere (nothing logs the full body), so it must fit
 * a whole pretty-printed provider error — secrets are handled by redaction
 * (`sanitizeError`), not by cutting the text short. */
const ERROR_EXCERPT = 2000;

/** How much of a gateway's refusal of the Responses API the log line keeps:
 * enough to tell a missing route from a field it does not take. */
const REFUSAL_EXCERPT = 300;

// ------------------------------------------------------------- the model call

export interface DirectWire {
  readonly apiFormat: ApiFormat;
  readonly wireDialect?: WireDialect;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly attribution: Record<string, string>;
}

/** Resolve the credential and endpoint for a direct call, refusing anything a
 * direct chat turn cannot serve. Mirrors the one resolution every direct model
 * call shares: a subscription credential is bound to a vendor harness — the
 * vendors permit subscription tokens only in their own agent runtime — and
 * cannot answer a chat endpoint. */
async function resolveDirectWire(
  ctx: ActionCtx,
  organizationId: string,
  connector: ProviderDefinition,
): Promise<DirectWire> {
  const credential = await resolveProviderCredential(ctx, {
    organizationId,
    providerSlug: connector.name,
  });
  if (credential.authMethod !== 'api-key' && credential.authMethod !== 'env') {
    throw new AppError({
      code: 'CHAT_CREDENTIAL_UNSUPPORTED',
      message: `The default "${connector.name}" credential is a ${credential.authMethod} credential. The vendor permits subscription tokens only in its own agent runtime, so it runs in tasks and automations, never in chat. Configure an API-key or environment-variable credential to chat with this model.`,
    });
  }
  const baseUrl = credential.endpointUrl ?? connector.baseUrl;
  if (!baseUrl) {
    throw new AppError({
      code: 'CHAT_PROVIDER_ENDPOINT_MISSING',
      message: `Provider "${connector.name}" has no API endpoint configured.`,
    });
  }
  return {
    apiFormat: connector.apiFormat,
    ...(connector.wireDialect !== undefined
      ? { wireDialect: connector.wireDialect }
      : {}),
    baseUrl,
    apiKey: credential.secret,
    attribution: providerAttributionHeaders({
      providerName: connector.name,
      baseUrl,
    }),
  };
}

/** Settle the accumulated tool-call drafts into parsed requests, in the
 * order of their keys: the provider's block or output index, and on Chat
 * Completions the order the calls were announced. Arguments that fail to
 * parse become `{}` with the raw string kept, so the executor can answer
 * with a correctable error. */
function settleToolCalls(
  drafts: Map<number, ToolCallDraft>,
): ToolCallRequest[] {
  const ordered = [...drafts.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, draft]) => draft)
    .filter((draft) => draft.name.length > 0);
  return ordered.map((draft, position) => {
    const id = draft.id.length > 0 ? draft.id : `call_${position}`;
    if (draft.argumentsJson.trim().length === 0) {
      return { id, name: draft.name, input: {} };
    }
    try {
      return { id, name: draft.name, input: JSON.parse(draft.argumentsJson) };
    } catch {
      // Not fatal: the executor reads `rawInput` and answers with a
      // structured invalid-arguments result the model can correct.
      return {
        id,
        name: draft.name,
        input: {},
        rawInput: draft.argumentsJson,
      };
    }
  });
}

/** Whether the drafts hold anything the model wrote: a tool's name, or bytes
 * of its arguments. A fragment that carries only the provider's id or index,
 * or nothing at all, is bookkeeping, not an answer. */
function toolCallBegun(drafts: ReadonlyMap<number, ToolCallDraft>): boolean {
  for (const draft of drafts.values()) {
    if (draft.name.length > 0 || draft.argumentsJson.length > 0) return true;
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

/** A promise that rejects with the signal's reason once it aborts — the
 * stall clock's side of the per-read race below. Marked handled here, so a
 * stream that ends before the clock fires never leaves an unhandled
 * rejection behind. */
function rejectOnAbort(signal: AbortSignal): Promise<never> {
  const rejection = new Promise<never>((_, reject) => {
    const fail = (): void => {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new Error(String(signal.reason)),
      );
    };
    if (signal.aborted) fail();
    else signal.addEventListener('abort', fail, { once: true });
  });
  rejection.catch(() => undefined);
  return rejection;
}

/**
 * The error a failure reported INSIDE an opened stream ends the round with:
 * the provider's own sentence, secret-redacted, under the status and code it
 * stands for — so the chat-error classifier buckets an upstream rate limit
 * or overload exactly as it does the same failure sent as an HTTP status.
 */
function streamFailureError(failure: StreamFailure): Error {
  const named =
    failure.code !== undefined && !failure.message.includes(failure.code)
      ? `(${failure.code})`
      : '';
  const detail = [failure.message, named].filter(Boolean).join(' ');
  return Object.assign(
    new Error(
      detail.length > 0
        ? `The model provider ended the reply with an error: ${sanitizeError(detail, ERROR_EXCERPT)}`
        : 'The model provider ended the reply with an error and gave no reason.',
    ),
    {
      ...(failure.status !== undefined ? { status: failure.status } : {}),
      ...(failure.code !== undefined ? { code: failure.code } : {}),
    },
  );
}

/** What a settled stream knows that its chunks do not carry. */
export interface StreamSettlement {
  /** The tools called with no argument bytes at all, in a reply the output
   * cap did not cut. The settle chunk hands such a call on with `{}`, as it
   * does one whose model sent `{}`; a gateway that lost the arguments on the
   * way shows only here. */
  readonly toolsCalledWithoutArguments: readonly string[];
}

/** Read a provider's Server-Sent Events stream line by line, yielding each
 * `data:` payload as a chunk of cleared text (and the final usage when it
 * arrives). With a stall guard, every byte restarts its silence clock and
 * every read races it, so a provider that stops sending ends the round with
 * the guard's error even where the runtime would leave the read pending. A
 * failure the provider reports on the stream itself ends the round with its
 * words ({@link streamFailureError}), whatever had streamed before it. A tool
 * call is handed on whole, on the settle chunk; that the model began one is
 * said once, as soon as it shows (`toolCallStarted`), so a round that fails
 * before its settle still reads as answered. A stream that ends returns what
 * its settle chunk cannot say ({@link StreamSettlement}). */
export async function* streamSse(
  response: Response,
  dialect: StreamDialect,
  stall?: StallGuard,
): AsyncGenerator<ModelStreamChunk, StreamSettlement> {
  const body = response.body;
  if (!body) throw new Error('the model returned no response body to stream');
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const state: StreamDecodeState = {
    running: { input: 0, output: 0 },
    drafts: new Map(),
  };
  let buffer = '';
  let lastUsage: TurnUsage | undefined;
  let lastFinishReason: TurnFinishReason | undefined;
  /** Where the answer is served, as the body has said so far — reported
   * when it changes, not on every chunk that repeats it. */
  let served: ServedBy | undefined;
  /** The model began a tool call on this stream, and a chunk said so. */
  let toolCallStarted = false;
  const stalled = stall === undefined ? undefined : rejectOnAbort(stall.signal);

  while (true) {
    const pending = reader.read();
    let next: Awaited<typeof pending>;
    if (stalled === undefined) {
      next = await pending;
    } else {
      try {
        next = await Promise.race([pending, stalled]);
      } catch (error) {
        // The abandoned read settles later (the aborted fetch fails it) and
        // must not surface as an unhandled rejection; the reader itself is
        // released so the connection does not linger.
        void pending.then(
          () => undefined,
          () => undefined,
        );
        void reader.cancel().then(
          () => undefined,
          () => undefined,
        );
        throw stall?.stalled === true ? stall.error(error) : error;
      }
    }
    const { done, value } = next;
    if (done) break;
    stall?.touch();
    buffer += decoder.decode(value, { stream: true });
    let newline = buffer.indexOf('\n');
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data.length === 0 || data === '[DONE]') continue;
      let event: Record<string, unknown> | null;
      try {
        event = asRecord(JSON.parse(data));
      } catch {
        // A malformed keep-alive or partial frame is not fatal to a stream;
        // skip it rather than abandoning a turn mid-answer.
        continue;
      }
      if (!event) continue;
      const failure = readStreamFailure(dialect, event);
      if (failure !== undefined) {
        // Usage the failure event itself reports is what the round had
        // consumed: hand it on before the round ends, so it is booked. A
        // count of nothing is no evidence of consumption, and stays behind.
        const { usage } = readEvent(dialect, event, state);
        if (
          usage !== undefined &&
          (usage.inputTokens > 0 || usage.outputTokens > 0)
        ) {
          yield { text: '', usage };
        }
        // Nothing the provider sends after its own error belongs to the
        // reply; leave the connection rather than drain it.
        void reader.cancel().then(
          () => undefined,
          () => undefined,
        );
        throw streamFailureError(failure);
      }
      const { text, reasoning, usage, finishReason } = readEvent(
        dialect,
        event,
        state,
      );
      if (usage) lastUsage = usage;
      if (finishReason !== undefined) lastFinishReason = finishReason;
      const said = mergeServedBy(served, readServedBy(dialect, event));
      const serving = sameServedBy(said, served) ? undefined : said;
      served = said;
      // The first event that gives a tool call its name or argument bytes
      // says so at once: the call runs only from the settle chunk, whole,
      // and a failure before then would otherwise leave the round looking
      // unanswered. The failure event's own fragments never count — it is
      // read for its usage alone.
      const startsToolCall = !toolCallStarted && toolCallBegun(state.drafts);
      if (startsToolCall) toolCallStarted = true;
      // A usage frame is yielded the moment it arrives, not only on the
      // settle chunk below: a stream cut by a cancel never reaches the
      // settle, and the counts it had already reported must survive.
      if (
        text.length > 0 ||
        reasoning !== undefined ||
        usage !== undefined ||
        serving !== undefined ||
        startsToolCall
      ) {
        yield {
          text,
          ...(reasoning !== undefined ? { reasoning } : {}),
          ...(usage !== undefined ? { usage } : {}),
          ...(serving !== undefined ? { serving } : {}),
          ...(startsToolCall ? { toolCallStarted: true } : {}),
        };
      }
    }
  }
  // The stream's settle chunk: the final usage, the reason the model
  // stopped, and any tool calls it ended on, decoded from the accumulated
  // fragments.
  const toolCalls = settleToolCalls(state.drafts);
  if (
    lastUsage !== undefined ||
    lastFinishReason !== undefined ||
    toolCalls.length > 0
  ) {
    yield {
      text: '',
      ...(lastUsage !== undefined ? { usage: lastUsage } : {}),
      ...(lastFinishReason !== undefined
        ? { finishReason: lastFinishReason }
        : {}),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
    };
  }
  return {
    // A reply the output cap cut may end on a call it never wrote the
    // arguments of: that is the cap, not a loss.
    toolsCalledWithoutArguments:
      lastFinishReason === 'length'
        ? []
        : [...state.drafts.values()]
            .filter(
              (draft) =>
                draft.name.length > 0 &&
                draft.argumentsJson.trim().length === 0,
            )
            .map((draft) => draft.name),
  };
}

/** Ceiling for one inlined image: the largest picture a chat model is shown.
 * The composer fits what it uploads under it; an image over it (an animated
 * GIF, which the composer never redraws, or an upload from before it fitted
 * images) reads as its text surface and the reason, instead of becoming a
 * request body the provider would reject. */
const INLINE_IMAGE_MAX_BYTES = CHAT_IMAGE_MODEL_MAX_SIZE;

const BYTES_PER_MB = 1024 * 1024;

/** The text surface an image attachment falls back to when it cannot ride
 * the wire as pixels — the same spelling `messageText` uses everywhere. */
function attachmentSurface(name: string): string {
  return `[attachment: ${name}]`;
}

/** The surface of an image a vision model was meant to see and is not
 * sent: the attachment's own spelling and why, so the model can tell the
 * sender what happened instead of answering that it cannot read the
 * picture. */
function imageNotSentSurface(name: string, reason: string): string {
  return `[attachment: ${name} — not sent to you: ${reason}]`;
}

const IMAGE_UNREADABLE = 'the image could not be read';

/** One image attachment settled for the wire: its bytes, or why it is not
 * sent, in the words the model reads in its place. */
type WireImageLoad =
  | { readonly image: WireImage }
  | { readonly notSent: string };

function appendWireContent(message: ChatWireMessage, text: string): void {
  message.content =
    message.content.length > 0 ? `${message.content}\n\n${text}` : text;
}

/** Read one attachment's bytes and encode them for the wire, or say why
 * they cannot ride (unresolvable org, missing blob, over the inline bound) —
 * the caller then sends the text surface with that reason. Never throws: a
 * broken attachment must degrade the message, not end the turn. */
async function loadWireImage(
  ctx: ActionCtx,
  organizationId: string,
  ref: { fileId: string; name: string; mediaType: string },
): Promise<WireImageLoad> {
  const orgSlug = await orgSlugFromIdOrNull(ctx, organizationId);
  if (orgSlug === null) {
    console.warn(
      `[chat] org ${organizationId} unresolvable; attachment "${ref.name}" not inlined`,
    );
    return { notSent: IMAGE_UNREADABLE };
  }
  try {
    const bytes = await readBlobBytes(orgSlug, ref.fileId);
    if (bytes.byteLength > INLINE_IMAGE_MAX_BYTES) {
      console.warn(
        `[chat] attachment "${ref.name}" is ${bytes.byteLength} bytes — over the ${INLINE_IMAGE_MAX_BYTES}-byte inline bound; sending its text surface instead`,
      );
      return {
        notSent: `the image is ${(bytes.byteLength / BYTES_PER_MB).toFixed(2)} MB, over the ${INLINE_IMAGE_MAX_BYTES / BYTES_PER_MB} MB limit for one image`,
      };
    }
    return {
      image: {
        // The type the bytes are, before the one recorded with the file: an
        // image the composer redrew as a JPEG used to keep the type it was
        // picked with, and a provider may refuse bytes labelled otherwise.
        mediaType: sniffRasterMediaType(bytes) ?? ref.mediaType,
        dataBase64: Buffer.from(bytes).toString('base64'),
      },
    };
  } catch (error) {
    console.warn(
      `[chat] attachment "${ref.name}" could not be read for the wire: ${error instanceof Error ? error.message : 'unknown'}`,
    );
    return { notSent: IMAGE_UNREADABLE };
  }
}

/**
 * Settle every lifted attachment ref on the exploded wire: a vision model
 * gets the image inlined as bytes (fetched once per turn per file — the
 * cache spans tool rounds), or, when the image cannot be sent (missing blob,
 * oversize image), its text surface and the reason; a model without vision
 * gets the text surface, so it still knows a file was there. Exported for
 * its tests.
 */
export async function settleWireAttachments(
  ctx: ActionCtx,
  organizationId: string,
  messages: ChatWireMessage[],
  options: { vision: boolean; cache: Map<string, WireImageLoad> },
): Promise<void> {
  for (const message of messages) {
    const refs = message.attachmentRefs;
    if (refs === undefined || refs.length === 0) continue;
    const images: WireImage[] = [];
    for (const ref of refs) {
      if (!options.vision) {
        appendWireContent(message, attachmentSurface(ref.name));
        continue;
      }
      let load = options.cache.get(ref.fileId);
      if (load === undefined) {
        load = await loadWireImage(ctx, organizationId, ref);
        options.cache.set(ref.fileId, load);
      }
      if ('notSent' in load) {
        appendWireContent(message, imageNotSentSurface(ref.name, load.notSent));
        continue;
      }
      images.push(load.image);
    }
    if (images.length > 0) message.images = images;
  }
}

/**
 * Whether the connector is a gateway that hands a request's cache
 * breakpoints to a vendor that caches only what it is told: OpenRouter, for
 * Anthropic's models (its other vendors cache a repeated prefix on their
 * own, and Gemini's single system instruction caches only whole).
 */
function passesCacheBreakpoints(
  connector: Pick<ProviderDefinition, 'apiFormat' | 'catalog'>,
  modelId: string,
): boolean {
  return (
    connector.apiFormat === 'openai' &&
    connector.catalog.source === 'openrouter-api' &&
    modelId.startsWith('anthropic/')
  );
}

/** Build the real streaming model call for direct execution over a wire
 * the host resolved UP FRONT (`resolveDirectWire`) — so a credential fault
 * is a pre-turn refusal, never a failed bubble inside the stream. Exported
 * for its tests, which drive it against a stubbed `fetch`. */
export function createDirectModelCall(
  ctx: ActionCtx,
  organizationId: string,
  connector: ProviderDefinition,
  wire: DirectWire,
): ModelCall {
  /** Whether the model declares reasoning, per its catalog entry — resolved
   * once per turn, only when the connector's dialect needs the fact. */
  let reasoningModel: boolean | undefined;
  let reasoningResolved = false;
  /** Attachment bytes resolved this turn, by blob ref — a tool loop replays
   * the same user images every round and must not refetch them. */
  const imageCache = new Map<string, WireImageLoad>();
  return async function* directModelCall(
    request,
  ): AsyncGenerator<ModelStreamChunk> {
    // Provider files may name a private-http endpoint (self-hosted model
    // server, e2e mock gateway) — the schema admits the shape, and THIS is
    // the request boundary that decides reachability: metadata endpoints are
    // refused always, private hosts unless the operator opted in with
    // TALE_ALLOW_PRIVATE_PROVIDER_HOSTS=1.
    checkProviderHostPolicy(wire.baseUrl);

    // A model whose function tools work only on the Responses API (its
    // catalog entry says so) is called there. So is an OpenAI model on a
    // gateway whose vendor serves its tools only there: the gateway's own
    // translation back into Chat Completions can lose a call's arguments,
    // and a gateway that refuses is asked on Chat Completions instead
    // (`gateway_wire.ts`). Everything else keeps the connector's own wire.
    const required = request.toolCallingApi === 'responses';
    const gatewayModel: GatewayModel = {
      organizationId,
      provider: connector.name,
      baseUrl: wire.baseUrl,
      modelId: request.model,
    };
    const pick = required
      ? undefined
      : gatewayResponsesPick(connector, gatewayModel);
    const viaGateway = pick !== undefined;

    // The modern OpenAI dialect, the Responses API and the Anthropic wire
    // send a custom temperature only for a model KNOWN not to reason; that
    // fact lives on the catalog entry (absent for credential-allowlist
    // connectors like Azure, where unknown must count as reasoning).
    if (
      (wire.wireDialect !== undefined ||
        wire.apiFormat === 'anthropic' ||
        required ||
        viaGateway) &&
      !reasoningResolved
    ) {
      const entry = (
        await getOrgProviderCatalog(ctx, organizationId, connector)
      ).find((candidate) => candidate.id === request.model);
      reasoningModel =
        entry === undefined ? undefined : entry.reasoning !== undefined;
      reasoningResolved = true;
    }

    // Explode the parts, then settle attachments: image refs become inline
    // bytes for a vision model, text surfaces for everything else.
    const messages = explodeMessagesForWire(request.system, request.messages);
    await settleWireAttachments(ctx, organizationId, messages, {
      vision: request.vision === true,
      cache: imageCache,
    });

    // The sampling arrives fully resolved from the pipeline (`lib/chat/
    // effort.ts`): maxTokens as the reply ceiling, temperature only when the
    // turn may carry one (a thinking-enabled request must not), and the
    // reasoning control for the dialect shaping to spell.
    const requestOn = (responses: boolean): ChatWireRequest => {
      const reasoning =
        responses && viaGateway
          ? gatewayResponsesReasoning(request.sampling.reasoning)
          : request.sampling.reasoning;
      const base = buildChatRequest({
        apiFormat: wire.apiFormat,
        ...(wire.wireDialect !== undefined
          ? { wireDialect: wire.wireDialect }
          : {}),
        ...(reasoningModel !== undefined ? { reasoningModel } : {}),
        ...(responses ? { toolCallingApi: 'responses' as const } : {}),
        baseUrl: wire.baseUrl,
        modelId: request.model,
        apiKey: wire.apiKey,
        messages,
        ...(request.tools !== undefined && request.tools.length > 0
          ? { tools: request.tools }
          : {}),
        ...(request.toolsWithheld === true ? { toolsWithheld: true } : {}),
        ...(request.sampling.temperature !== undefined
          ? { temperature: request.sampling.temperature }
          : {}),
        maxTokens: request.sampling.maxTokens,
        ...(reasoning !== undefined ? { reasoning } : {}),
        extraHeaders: wire.attribution,
        // A chat turn's prompt is sent again, grown, by its next round and
        // its next turn: the wire marks what the provider may keep.
        ...(request.systemParts !== undefined
          ? {
              promptCache: {
                systemParts: request.systemParts,
                ...(passesCacheBreakpoints(connector, request.model)
                  ? { contentBreakpoints: true }
                  : {}),
              },
            }
          : {}),
      });
      // Reuse the dialect shaping, then flip streaming on. Chat Completions
      // endpoints must be asked for a usage frame explicitly; the Responses
      // API reports usage on its closing event and refuses the option.
      const parsed: unknown = JSON.parse(base.body);
      return {
        ...base,
        body: JSON.stringify({
          ...(isRecord(parsed) ? parsed : {}),
          stream: true,
          ...(!responses && wire.apiFormat === 'openai'
            ? { stream_options: { include_usage: true } }
            : {}),
        }),
      };
    };

    // The round's only clock is a SILENCE clock — never a whole-request
    // deadline. A reply that keeps streaming is never cut, however long it
    // runs (a high reasoning effort with a large output ceiling routinely
    // passes three minutes while perfectly healthy); only a provider that
    // stops sending for the whole window ends the round. The first byte
    // gets the same allowance: a slow-thinking model is not a hung one.
    const stall = createStallGuard();
    const signal = request.signal
      ? AbortSignal.any([request.signal, stall.signal])
      : stall.signal;
    const send = async (sent: ChatWireRequest): Promise<Response> => {
      try {
        return await fetch(sent.url, {
          method: 'POST',
          headers: sent.headers,
          body: sent.body,
          signal,
        });
      } catch (error) {
        stall.dispose();
        if (stall.stalled) throw stall.error(error);
        throw new Error(
          `The model provider was unreachable: ${sanitizeError(error, ERROR_EXCERPT)}`,
          { cause: error },
        );
      }
    };

    let responses = required || viaGateway;
    let sent = requestOn(responses);
    let response = await send(sent);
    if (viaGateway && GATEWAY_REFUSAL_STATUSES.has(response.status)) {
      // The gateway takes no Responses request for this model: the round
      // asks it on Chat Completions, as before the gateway rule. The refusal
      // consumed nothing.
      const detail = await response.text().catch(() => '');
      console.warn(
        `[chat] provider "${connector.name}" refused the Responses API for model "${request.model}" (${response.status}: ${sanitizeError(detail, REFUSAL_EXCERPT)}); asking it on Chat Completions`,
      );
      stall.touch();
      responses = false;
      sent = requestOn(false);
      response = await send(sent);
      // The next rounds go there directly for a while — but only when Chat
      // Completions took what the Responses API refused: a request both
      // refuse (a prompt over the window, say) failed for itself, and the
      // wire stays as it was.
      if (response.ok) noteResponsesRefused(gatewayModel);
    }
    const dialect: StreamDialect = responses
      ? 'openai-responses'
      : wire.apiFormat;
    // A documented regional endpoint says where the request is processed
    // before any response does.
    const endpoint = regionalEndpoint(sent.url);
    try {
      const settlement = yield* streamProviderAnswer(
        response,
        dialect,
        stall,
        request.onAccepted,
        endpoint !== undefined ? { endpoint } : undefined,
      );
      const lost =
        dialect === 'openai' && isOpenAiGateway(connector)
          ? toolMissingInput(
              settlement.toolsCalledWithoutArguments,
              request.tools,
            )
          : undefined;
      if (lost !== undefined) {
        // The round's call runs as it came, and its tool asks for the input
        // it lacks; the model calls again, on the Responses API if the
        // gateway serves one.
        const next = noteArgumentsLost(gatewayModel)
          ? 'later rounds ask its Responses API'
          : 'it refused the Responses API, so later rounds stay on Chat Completions';
        console.warn(
          `[chat] provider "${connector.name}" streamed a "${lost}" call from model "${request.model}" without its arguments on Chat Completions; ${next}`,
        );
      }
    } catch (error) {
      // A Responses round only a lost call picked, which the gateway took
      // and then failed: its Responses API does not serve the model after
      // all, and later rounds go back to Chat Completions for a while. A
      // cancel is the user's, not the gateway's.
      if (
        responses &&
        pick === 'lost-arguments' &&
        response.ok &&
        request.signal?.aborted !== true
      ) {
        noteResponsesRefused(gatewayModel);
        console.warn(
          `[chat] provider "${connector.name}" failed a Responses API round for model "${request.model}" after a lost call moved it there (${sanitizeError(error, REFUSAL_EXCERPT)}); later rounds ask it on Chat Completions`,
        );
      }
      throw error;
    } finally {
      stall.dispose();
    }
  };
}

/**
 * The provider's answer to one round's request, read as the round's stream.
 * A refusal answered as an HTTP status throws before anything streams: the
 * provider turned the request away, and the round consumed nothing. A
 * success status means it accepted the prompt — `onAccepted` tells the
 * pipeline so before the first byte is read, and a failure from there on
 * (an error event on the stream, a stall, a dropped connection) still books
 * what the round used, unless the stream's first word is a refusal of its
 * own (`runTurn`).
 */
export async function* streamProviderAnswer(
  response: Response,
  dialect: StreamDialect,
  stall: StallGuard,
  onAccepted?: () => void,
  /** What the host knows about where the request went — the regional
   * endpoint it was sent to. */
  requestServedBy?: ServedBy,
): AsyncGenerator<ModelStreamChunk, StreamSettlement> {
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    // The HTTP status rides on the error so the chat-error classifier can
    // bucket it precisely (401/402/429…) instead of regexing the text.
    throw Object.assign(
      new Error(
        `The model provider answered ${response.status}: ${sanitizeError(detail, ERROR_EXCERPT)}`,
      ),
      { status: response.status },
    );
  }
  // Headers count as the first sign of life; the body's bytes take over.
  stall.touch();
  onAccepted?.();
  // Where the request went and what the headers say about where it is
  // served ride ahead of the body, so a round that fails mid-stream still
  // knows them. Only now, after the provider accepted the request: a chunk
  // tells the pipeline the round consumed its prompt.
  const serving = mergeServedBy(
    requestServedBy,
    readServedByHeaders(response.headers),
  );
  if (serving !== undefined) yield { text: '', serving };
  return yield* streamSse(response, dialect, stall);
}

// ----------------------------------------------------------------- the turn

export interface ExecuteTurnArgs {
  readonly organizationId: string;
  readonly userId: string;
  /** REST: the API key that authenticated the send — booked with the turn's
   * usage so the key's own caps see its spend. */
  readonly apiKeyId?: string;
  readonly threadId: string;
  /** Detached REST turns pin their URL project; the host's store validates
   * this scope again when it opens the turn. Undefined reads the thread. */
  readonly expectedProjectId?: string | null;
  readonly userText: string;
  /** Uploaded files riding the message — image and audio/video blob
   * references the caller staged through the composer. Validated here
   * (count, type, org ownership) before anything reads their bytes.
   * Images ride the vision wire; audio/video become transcript text. */
  readonly attachments?: readonly TurnAttachment[];
  /** The concrete model to run. Exactly one of `modelId` and
   * `modelSelection: 'auto'` is present. */
  readonly modelId?: string;
  readonly providerSlug?: string;
  /** REST: the named provider is a CHOICE, not a hint — resolution never
   * falls back to another connector serving the same id, and a pair that
   * no longer resolves refuses the turn. The composer leaves this unset;
   * its hint semantics stand. */
  readonly providerStrict?: boolean;
  /** Auto — the chat lane's opt-in per-message pick: the server resolves a
   * concrete (provider, model) pair for THIS message before anything binds.
   * The REST and arena lanes never pass it; they stay explicit. */
  readonly modelSelection?: 'auto';
  /** The user's reasoning-effort pick; absent samples the default. */
  readonly reasoningEffort?: ReasoningEffort;
  /** The caller's reply ceiling for this turn, under the model's own (the
   * REST door refuses one above it); absent samples the model's default. */
  readonly maxOutputTokens?: number;
  readonly locale: string;
  /** REST: the caller named `locale` on the send, so the reply is written in
   * it whatever language the prompt uses. The app lane never sets it — its
   * `locale` is the UI's, and the prompt's own language wins there. */
  readonly localeFixed?: boolean;
  /** Re-run the thread's trailing user message (a regenerate): `userText` is
   * that message's text and the pipeline must not append it again. */
  readonly resend?: boolean;
}

/** Overridable ports — tests swap the model call and stores, and the
 * deferred-send lane decorates the store so its parked row settles when the
 * user message posts. The same seam `lib/chat/backends.ts` uses to swap the
 * connector dispatcher. */
export interface ExecuteTurnOverrides {
  readonly model?: ModelCall;
  /** The host's write ports — the Postgres turn store and usage ledger —
   * plus any pipeline dep a test wants to swap. Required: this host has no
   * store of its own. */
  readonly deps: Partial<TurnDeps> & Pick<TurnDeps, 'store' | 'usage'>;
  /** The host's embedding meter, for whoever a search's query embedding is
   * the spend of — this host holds and books no call of its own. */
  readonly meterEmbeddings?: (subject: {
    userId: string;
    agentSlug: string;
    apiKeyId?: string;
    projectIds?: readonly string[];
  }) => EmbeddingMeter;
  /** The host's meter for the reads of a turn's pictures, for whoever the
   * turn is the spend of: a model that cannot see a picture is told what the
   * organization's vision model read in it, one direct call per picture
   * (`image_reading.ts`). Absent, no picture is read: this host holds and
   * books no call of its own, and a read nobody meters is never made. */
  readonly meterImageReads?: (subject: {
    userId: string;
    agentSlug: string;
    apiKeyId?: string;
    projectIds?: readonly string[];
  }) => CallMeter;
  /** The host's work tools for this turn (`domains/agent_tools`), built once
   * the conversation is known: the lineage the files bind to and the project
   * the thread is filed in. Absent, or answering `undefined`, the turn
   * offers the retrieval tools alone, exactly as before work tools existed.
   * A host that meant to offer them and could not answers why
   * ({@link WorkToolsUnavailable}), with whatever it can still offer. */
  readonly workTools?: (turn: {
    rootThreadId: string;
    threadIds: readonly string[];
    projectId: string | null;
    /** The project agent the conversation answers as, when it has one
     * ({@link ExecuteTurnOverrides.conversationAgent}): its equipped skills
     * are the turn's to load. */
    agent?: ConversationAgent;
    /** With an agent, the skills the person named at the start of the
     * message: their choice, which the agent's turn may load too. */
    namedSkills?: readonly string[];
  }) => Promise<TurnWorkTools | WorkToolsUnavailable | undefined>;
  /** Who the turn speaks as, given the loadout its work tools gave it. A
   * task run speaks as its project agent; absent, the chat assistant — or
   * the agent the conversation answers as ({@link conversationAgent}). */
  readonly persona?: (loadout: WorkLoadout | undefined) => ResolvedAgent;
  /** The project agent a chat conversation answers as, read once its root
   * and project are known; undefined for the chat assistant. A read that
   * fails answers as the assistant, logged: a chat never fails over who
   * speaks in it. Ignored when {@link persona} names the speaker. */
  readonly conversationAgent?: (turn: {
    rootThreadId: string;
    projectId: string | null;
  }) => Promise<ConversationAgent | undefined>;
  /** The host's tools for the workspace's projects and agents — the chat's
   * read and proposal tools (`domains/chat/proposals.ts`), for a person who
   * may change projects. Built once the conversation's root is known; a
   * build that fails is logged and the turn runs without them. */
  readonly settingsTools?: (turn: {
    rootThreadId: string;
    projectId: string | null;
  }) => Promise<
    { executor: ChatToolExecutor; toolDocs: readonly ToolDoc[] } | undefined
  >;
  /** Aborts the turn from outside: a task run whose task was stopped,
   * moved or retired while it works, or a worker shutting down. The turn
   * ends at its next boundary, settling what it has. */
  readonly signal?: AbortSignal;
  /** Whether the person's own standing instructions and the note on how they
   * hand work to an agent ride the turn. They belong to a chat with that
   * person; an agent working a task for its project does not carry them.
   * Absent, they ride. */
  readonly personalContext?: boolean;
  /** The host's budget admission, already under way: it is measured beside
   * the turn's own reads and judged before every one of their verdicts, so
   * a reached cap still refuses first and before anything is written. */
  readonly admission?: Promise<PromiseSettledResult<void>>;
}

/** The host meant to offer work tools and could not: the organization's
 * Chat tools policy cannot be read, or setting them up failed. `tools` is
 * what it still offers — images, which that policy does not govern. The
 * turn runs without the rest and its reply says so. */
export interface WorkToolsUnavailable {
  readonly unavailable: WorkToolsUnavailableReason;
  readonly tools?: TurnWorkTools;
}

/** A turn's work tools as the pipeline reads them: what it offers, and why
 * it offers less than its policy says, when it does. */
export interface WorkToolsSetup {
  readonly tools?: TurnWorkTools;
  readonly unavailable?: WorkToolsUnavailableReason;
}

export function workToolsSetup(
  answer: TurnWorkTools | WorkToolsUnavailable | undefined,
): WorkToolsSetup {
  if (answer === undefined) return {};
  if (!('unavailable' in answer)) return { tools: answer };
  return answer.tools === undefined
    ? { unavailable: answer.unavailable }
    : { tools: answer.tools, unavailable: answer.unavailable };
}

/** What a turn's work tools add to it: the executor, its tool docs, the
 * loadout the persona's ladder is written for, and the skill catalog. */
export interface TurnWorkTools {
  readonly executor: ChatToolExecutor;
  readonly toolDocs: readonly ToolDoc[];
  readonly loadout: WorkLoadout;
  readonly skillCatalog: readonly SkillCatalogEntry[];
  /** The skills the conversation uses, chosen in the composer: each reply
   * reads them before the model answers, as it does the skills a message
   * names (`lib/skills/slash.ts`). */
  readonly conversationSkills?: readonly string[];
}

/** Auto-resolution refusals, verbatim in the user's face — same voice as
 * the neighbouring refusals in this file. */
const AUTO_REFUSAL_REASONS: Record<ChatAutoResolutionRefusal, string> = {
  'no-chat-model':
    'No chat model is available for automatic selection — connect a provider with a direct credential, or pick a model explicitly.',
  'no-accessible-model':
    "Your organization's model-access policy leaves no model available for automatic selection.",
  'no-vision-model':
    'None of the available models can view images. Remove the image attachments or pick a vision-capable model.',
};

/**
 * The text + attachment facts the Auto pick reads: the message being sent,
 * or — on a regenerate — the thread's trailing user message, fetched
 * narrowly here because the full history read is budgeted by the resolved
 * model's context window, which does not exist yet on the Auto path. The
 * text decides the band; an image only narrows the pool to vision models.
 */
async function autoPromptFacts(
  ctx: ActionCtx,
  args: ExecuteTurnArgs,
): Promise<{ text: string; hasImages: boolean }> {
  if (args.resend !== true) {
    const attachments = args.attachments ?? [];
    return {
      text: args.userText,
      hasImages: attachments.some((attachment) => isImage(attachment.fileType)),
    };
  }
  const { messages } = await ctx.runQuery(
    internal.chat.messages.listRecentForTurnInternal,
    {
      organizationId: args.organizationId,
      threadId: args.threadId,
      maxChars: 32_000,
      maxRows: 1,
    },
  );
  const trailing = messages.at(-1);
  if (trailing === undefined || trailing.role !== 'user') {
    return { text: args.userText, hasImages: false };
  }
  const attachments = attachmentsFromParts(trailing.parts);
  return {
    text: typedTextFromParts(trailing.parts),
    hasImages: attachments.some((attachment) => isImage(attachment.fileType)),
  };
}

/**
 * The skills the person named at the start of the message a turn answers —
 * the one sent, or on a regenerate the thread's trailing one: their choice,
 * which an agent's turn may load beside the agent's own (`CHAT-R41`).
 */
export async function skillsNamedIn(
  ctx: ActionCtx,
  args: ExecuteTurnArgs,
): Promise<string[]> {
  return leadingSkillNames((await autoPromptFacts(ctx, args)).text);
}

/**
 * An Auto turn's replacement for a model whose provider refused it before
 * accepting the first round (`TurnDeps.reroute`): Auto resolves again for
 * the same message with every refused provider left out, so the next model
 * passes the same governance, the same access check and the same strict
 * connector as the first did; `undefined` when none is left. A test's model
 * override serves the replacement too.
 */
export function autoReroute(
  ctx: ActionCtx,
  args: Pick<ExecuteTurnArgs, 'organizationId' | 'userId'>,
  prompt: { text: string; hasImages: boolean },
  budgetFor: (entry: ModelCatalogEntry) => TurnReroute['budget'],
  modelOverride: ModelCall | undefined,
): NonNullable<TurnDeps['reroute']> {
  return async (refused) => {
    const resolution = await resolveChatModel(ctx, {
      organizationId: args.organizationId,
      userId: args.userId,
      promptText: prompt.text,
      requiresVision: prompt.hasImages,
      excludeProviders: [
        ...new Set(refused.map((candidate) => candidate.providerSlug)),
      ],
    });
    if (!resolution.ok) return undefined;
    const { pick } = resolution;
    const access = await ctx.runQuery(
      internal.governance.queries.checkModelAccessInternal,
      {
        organizationId: args.organizationId,
        userId: args.userId,
        modelId: pick.modelId,
      },
    );
    if (!access.allowed) return undefined;
    // Strict: the connector the pick names serves it, or nothing does —
    // a fallback could land on the very provider that just refused.
    const resolved = await resolveModel(
      ctx,
      args.organizationId,
      pick.modelId,
      pick.providerSlug,
      true,
    );
    const call =
      modelOverride ??
      createDirectModelCall(
        ctx,
        args.organizationId,
        resolved.connector,
        await resolveDirectWire(ctx, args.organizationId, resolved.connector),
      );
    return { model: resolved.entry, budget: budgetFor(resolved.entry), call };
  };
}

/**
 * The attachment gate: images (vision wire), audio/video (transcription
 * → text), documents and text-based files (RAG-indexed, retrieved through
 * the knowledge tools) — strictly the 0.3 upload family — the composer's
 * count cap re-enforced server-side, and — the part that matters — every
 * blob reference must be one the SENDER may read (their own upload, or a
 * parent they can read), in this organization and not trashed. Without the
 * ownership walk a crafted call could name any blob on the deployment —
 * another member's document, whose ref every reader holds — and exfiltrate
 * it through the model's eyes.
 */
export async function validateTurnAttachments(
  ctx: Pick<ActionCtx, 'runQuery'>,
  organizationId: string,
  userId: string,
  attachments: readonly TurnAttachment[],
): Promise<string | null> {
  if (attachments.length > CHAT_MAX_FILE_COUNT) {
    return `A message can carry at most ${CHAT_MAX_FILE_COUNT} attachments.`;
  }
  // The type ceiling mirrors the composer's client-side validation
  // (`useConvexFileUpload`): the CHAT allowlist plus any text-based file.
  // Org upload policy is narrower and already enforced at upload time.
  const unsupported = attachments.find(
    (attachment) =>
      !isImage(attachment.fileType) &&
      !isAudioOrVideo(attachment.fileType) &&
      !CHAT_UPLOAD_ALLOWED_TYPES.includes(attachment.fileType) &&
      !isTextBasedFile(attachment.fileName, attachment.fileType),
  );
  if (unsupported !== undefined) {
    return `"${unsupported.fileName}" is not a supported attachment type — chat accepts images, documents, text files, and audio/video.`;
  }
  const owned = new Set(
    await ctx.runQuery(
      internal.file_metadata.internal_queries.filterStorageIdsReadable,
      {
        organizationId,
        userId,
        storageIds: attachments.map((attachment) => attachment.fileId),
      },
    ),
  );
  const foreign = attachments.find(
    (attachment) => !owned.has(attachment.fileId),
  );
  if (foreign !== undefined) {
    return `Attachment "${foreign.fileName}" was not found. Remove it and try again.`;
  }
  return null;
}

/** Recheck stored references under the current reader before any model use. */
export async function readableTurnAttachments(
  ctx: Pick<ActionCtx, 'runQuery'>,
  organizationId: string,
  userId: string,
  attachments: readonly TurnAttachment[],
): Promise<TurnAttachment[]> {
  if (attachments.length === 0) return [];
  const readable = new Set<string>(
    await ctx.runQuery(
      internal.file_metadata.internal_queries.filterStorageIdsReadable,
      {
        organizationId,
        userId,
        storageIds: attachments.map((attachment) => attachment.fileId),
      },
    ),
  );
  return attachments.filter((attachment) => readable.has(attachment.fileId));
}

/**
 * Load the model-only transcript appendix for audio/video attachments.
 * Empty when none of the files are audio/video. Images are left alone for
 * the vision wire. The appendix is NEVER persisted on the user bubble —
 * only handed to `runTurn` as `audioTranscriptAppendix` (and re-hydrated
 * onto prior history turns the same way).
 */
async function loadAudioTranscriptAppendix(
  ctx: Pick<ActionCtx, 'runQuery' | 'runMutation'>,
  organizationId: string,
  userId: string,
  attachments: readonly TurnAttachment[],
): Promise<string> {
  const media = attachments.filter((attachment) =>
    isAudioOrVideo(attachment.fileType),
  );
  if (media.length === 0) return '';

  const entries = await Promise.all(
    media.map(async (attachment) => {
      const meta = await ctx.runQuery(
        internal.file_metadata.internal_queries.getByStorageId,
        { organizationId, userId, storageId: attachment.fileId },
      );
      return {
        fileName: attachment.fileName,
        status: meta?.transcriptionStatus,
        transcript: meta?.transcript,
        durationSec: meta?.transcriptionDurationSec,
        error: meta?.transcriptionError,
      };
    }),
  );
  return buildAudioTranscriptAppendix(entries);
}

/**
 * Load the model-only appendix for document / text and image attachments:
 * where a document's content lives (the knowledge tools) and the `ref` to
 * fetch it by, and the `ref` of each image — which reaches the model as
 * pixels that name no file — for a tool that starts from it. Empty when the
 * message carries neither. Like the audio appendix it is NEVER persisted on
 * the user bubble — only injected into the model-facing turn (and
 * re-hydrated onto prior history turns the same way).
 */
async function loadAttachmentAppendix(
  ctx: Pick<ActionCtx, 'runQuery' | 'runMutation'>,
  organizationId: string,
  userId: string,
  attachments: readonly TurnAttachment[],
  /** What the organization's vision model read in each picture, by its blob
   * ref, for a model that cannot see them. */
  readings?: ReadonlyMap<string, ImageReading>,
): Promise<string> {
  // The stored row: its type and size are the store's own, never the
  // figures the client sent along with the message.
  const lookup = (attachment: TurnAttachment): Promise<StoredAttachment> =>
    ctx.runQuery(internal.file_metadata.internal_queries.getByStorageId, {
      organizationId,
      userId,
      storageId: attachment.fileId,
    });
  const images = buildImageAppendix(
    await Promise.all(
      attachments
        .filter((attachment) => isImage(attachment.fileType))
        .map(async (attachment): Promise<ImageAppendixEntry> =>
          imageEntry(
            attachment,
            await lookup(attachment),
            readings?.get(attachment.fileId),
          ),
        ),
    ),
  );
  const documents = attachments.filter((attachment) =>
    isDocument(attachment.fileType),
  );
  if (documents.length === 0) return images;

  const entries = await Promise.all(
    documents.map(async (attachment) => {
      const meta = await lookup(attachment);
      if (meta === null) return null;
      // No status at all means nothing ever started indexing this file —
      // rows an instance carries from before registration queued it. Telling
      // the model the content is unreadable would make that permanent, since
      // chat offers no retry: start the run instead, and say so — or, for a
      // file no extractor reads, land it on the terminal state it would have
      // had from a fresh chat, and say that.
      const ragStatus =
        meta?.ragStatus ??
        (await ctx.runMutation(
          internal.file_metadata.internal_mutations.queueRagIndexIfUnstarted,
          { storageId: attachment.fileId },
        )) ??
        undefined;
      return {
        fileName: attachment.fileName,
        fileId: attachment.fileId,
        contentType: meta.contentType,
        sizeBytes: meta.size,
        ragStatus,
        reading: documentReading({ ...meta, ragStatus }),
      };
    }),
  );
  return (
    buildDocumentAppendix(entries.filter((entry) => entry !== null)) + images
  );
}

/** One attachment's stored row as the turn's lookup answers it, or `null`
 * when the sender may not read it. */
type StoredAttachment = {
  readonly fileName: string;
  readonly contentType: string;
  readonly size: number;
  readonly ragStatus?: DocumentAppendixEntry['ragStatus'];
  readonly ragErrorCode?: string;
  /** The read for the assistant (`domains/knowledge/read-text.ts`). */
  readonly textStatus?: string;
} | null;

/** One picture's entry of the attachment appendix: its name and ref, the
 * stored file's own type and size when the sender may read the row, and what
 * read it for a model that cannot see it. */
function imageEntry(
  attachment: TurnAttachment,
  meta: StoredAttachment,
  reading: ImageReading | undefined,
): ImageAppendixEntry {
  const { fileName, fileId } = attachment;
  return {
    fileName,
    fileId,
    ...(meta !== null
      ? { contentType: meta.contentType, sizeBytes: meta.size }
      : {}),
    ...(reading !== undefined ? { reading } : {}),
  };
}

/**
 * How the assistant can read a document now: through its index once it is
 * indexed; through the text its read checked and kept before that (CHAT-R48);
 * through a read still to come, which `rag_fetch` waits for — a message
 * waits for its documents' reads, so that is a file from before reads
 * existed, read when it is fetched; never one the organization's secret scan
 * or PII policy refuses. A document too large to read before its index waits
 * for the index.
 */
function documentReading(
  row: NonNullable<StoredAttachment>,
): DocumentAppendixEntry['reading'] {
  if (row.ragStatus === 'completed') return 'fetch';
  // An index the organization's checks refused speaks over a read — except
  // a PII scan that could not run there, when a read checked the text since.
  if (
    row.textStatus === 'refused' ||
    (row.ragStatus === 'failed' &&
      row.ragErrorCode !== undefined &&
      READ_REFUSED_RAG_ERROR_CODES.has(row.ragErrorCode) &&
      !(
        row.ragErrorCode === RAG_ERROR_PII_SCAN_FAILED &&
        row.textStatus === 'ready'
      ))
  ) {
    return 'refused';
  }
  if (row.textStatus === 'ready') return 'fetch';
  if (row.textStatus === 'unreadable' || row.ragStatus === 'unsupported') {
    return 'unreadable';
  }
  if (row.textStatus === 'deferred') {
    return row.ragStatus === 'queued' || row.ragStatus === 'running'
      ? 'indexing'
      : 'unreadable';
  }
  return 'fetch';
}

/** Typed text on a stored user row — strips a legacy baked-in appendix so
 * regenerate and later turns never double-inject. */
function typedTextFromParts(parts: readonly MessagePart[]): string {
  return stripAudioTranscriptAppendix(
    messageText({
      role: 'user',
      parts: parts.filter((part) => part.type === 'text'),
    }),
  );
}

/** Rebuild a stored user message for the model wire: typed text + fresh
 * appendix from readable `fileMetadata` + currently readable attachment parts. */
export async function modelFacingUserMessage(
  ctx: Pick<ActionCtx, 'runQuery' | 'runMutation'>,
  organizationId: string,
  userId: string,
  parts: readonly MessagePart[],
  /** What the vision model read in the pictures of a turn whose model cannot
   * see them, by blob ref (`readTurnImages`). */
  readings?: ReadonlyMap<string, ImageReading>,
): Promise<ChatMessage> {
  const attachments = await readableTurnAttachments(
    ctx,
    organizationId,
    userId,
    attachmentsFromParts(parts),
  );
  const typed = typedTextFromParts(parts);
  const appendix = await loadAudioTranscriptAppendix(
    ctx,
    organizationId,
    userId,
    attachments,
  );
  const attachmentAppendix = await loadAttachmentAppendix(
    ctx,
    organizationId,
    userId,
    attachments,
    readings,
  );
  return {
    role: 'user',
    parts: userTurnParts(typed + appendix + attachmentAppendix, attachments),
  };
}

/** The direct call to a vision model, built and made ready: its connector and
 * credential resolved, so a call that cannot be made fails here, before a read
 * is held. */
async function visionCallFor(
  ctx: ActionCtx,
  organizationId: string,
  target: { providerSlug: string; modelId: string },
): Promise<ReturnType<typeof createBuilderModel>> {
  const call = createBuilderModel(ctx, {
    organizationId,
    target,
    maxTokens: IMAGE_READ_MAX_OUTPUT_TOKENS,
  });
  await call.prepare?.();
  return call;
}

/**
 * What the organization's vision model reads in the pictures of a turn whose
 * model cannot see them, by blob ref: the pictures of the message being
 * answered, then those of the earlier ones, newest message first — the order
 * a turn's cap on reads falls in. Only a picture the sender may still read is
 * asked for; the reads are held and booked through the host's meter as the
 * sender's, with the key that sent the message and the chat's project.
 * Nothing is read for a model that sees pictures, for a host that holds no
 * meter for the reads, or for a turn that carries no picture.
 */
async function readTurnImages(
  ctx: ActionCtx,
  turn: {
    organizationId: string;
    userId: string;
    apiKeyId?: string;
    projectId: string | null;
    modelSeesImages: boolean;
    meterImageReads: ExecuteTurnOverrides['meterImageReads'];
    piiConfig: PiiConfig | null;
    signal?: AbortSignal;
    /** The message being answered, already filtered to what its sender may
     * read. */
    attachments: readonly TurnAttachment[];
    /** The thread's earlier messages, oldest first. */
    historyRows: readonly ChatMessage[];
  },
): Promise<ReadonlyMap<string, ImageReading> | undefined> {
  if (turn.modelSeesImages || turn.meterImageReads === undefined) {
    return undefined;
  }
  const earlier: TurnAttachment[] = [];
  for (const row of [...turn.historyRows].reverse()) {
    if (row.role === 'user') earlier.push(...attachmentsFromParts(row.parts));
  }
  const readable = await readableTurnAttachments(
    ctx,
    turn.organizationId,
    turn.userId,
    earlier.filter((attachment) => isImage(attachment.fileType)),
  );
  const images: ImageToRead[] = [...turn.attachments, ...readable]
    .filter((attachment) => isImage(attachment.fileType))
    .map((attachment) => ({
      fileId: attachment.fileId,
      name: attachment.fileName,
      mediaType: attachment.fileType,
    }));
  if (images.length === 0) return undefined;

  // One call is built for the turn's vision model and got ready once: its
  // connector and credential resolve once, however many pictures are read at
  // the same time, and before any read takes a hold.
  let preparedCall: ReturnType<typeof visionCallFor> | undefined;
  const visionCall = (target: { providerSlug: string; modelId: string }) => {
    preparedCall ??= visionCallFor(ctx, turn.organizationId, target);
    return preparedCall;
  };
  const reader = createImageReader({
    organizationId: turn.organizationId,
    resolveVisionModel: () => resolveOrgVisionModel(ctx, turn.organizationId),
    loadImage: (image) => loadWireImage(ctx, turn.organizationId, image),
    prepareVisionModel: async (target) => {
      await visionCall(target);
    },
    askVisionModel: async (target, call) =>
      (await visionCall(target))({
        messages: call.messages,
        temperature: call.temperature,
        turn: 1,
        signal: call.signal,
      }),
    meter: turn.meterImageReads({
      userId: turn.userId,
      agentSlug: IMAGE_READ_AGENT_SLUG,
      ...(turn.apiKeyId !== undefined ? { apiKeyId: turn.apiKeyId } : {}),
      ...(turn.projectId !== null ? { projectIds: [turn.projectId] } : {}),
    }),
    piiConfig: turn.piiConfig,
    ...(turn.signal !== undefined ? { signal: turn.signal } : {}),
  });
  return reader.read(images);
}

/** Rebuild the turn-attachment list from a stored user message's parts — how
 * a regenerate re-runs an image-carrying message without dropping its
 * images. The reader check drops deleted or newly unreadable refs before
 * the model wire is built. */
function attachmentsFromParts(parts: readonly MessagePart[]): TurnAttachment[] {
  const attachments: TurnAttachment[] = [];
  for (const part of parts) {
    if (part.type === 'attachment' && part.fileId !== undefined) {
      attachments.push({
        fileId: part.fileId,
        fileName: part.name,
        fileType: part.mediaType,
        fileSize: part.sizeBytes ?? 0,
      });
    }
  }
  return attachments;
}

/**
 * Run one turn end to end: load the thread's history, resolve the model and
 * ports, and hand everything to the pure pipeline. Kept as a plain async
 * function so a test can drive it with a fake model call and a supplied action
 * context — the whole turn runs against the real tables without a Node
 * runtime or a network.
 */
/**
 * Who the turn's tools run for — the executor's context, built from the
 * thread facts the turn already resolved. Kept as its own seam so the one
 * invariant that decides the tools' reach is stated (and tested) in one
 * place: the project comes from the THREAD (its row, or the REST door's
 * pinned URL project), never from the access-gated prompt block — a thread
 * whose user lost project access keeps the project as its boundary and
 * degrades to the organization hub, rather than widening to every project.
 */
export function chatToolContextForTurn(args: {
  organizationId: string;
  userId: string;
  threadIds: readonly string[];
  projectId: string | null;
  apiKeyId?: string;
  embeddingMeter?: EmbeddingMeter;
}): ChatToolContext {
  return {
    organizationId: args.organizationId,
    userId: args.userId,
    threadIds: args.threadIds,
    projectId: args.projectId,
    ...(args.apiKeyId !== undefined ? { apiKeyId: args.apiKeyId } : {}),
    ...(args.embeddingMeter !== undefined
      ? { embeddingMeter: args.embeddingMeter }
      : {}),
  };
}

/**
 * A model's effective window and first-round sampling for a turn: the
 * catalog's window, shrunk by governance, and the sampling resolved against
 * the model's declarations, then re-fitted in case governance shrank the
 * window under what the declaration assumed. The history read is bounded by
 * the same budget the context assembly fits into, so a long thread never
 * materializes whole.
 */
function turnWindow(
  entry: ModelCatalogEntry,
  governanceMaxContext: number | null | undefined,
  args: Pick<ExecuteTurnArgs, 'reasoningEffort' | 'maxOutputTokens'>,
) {
  const windowTokens = resolveEffectiveWindow({
    contextWindow: entry.contextWindow,
    governanceMaxContext,
  });
  const sampling = fitSamplingToWindow(
    resolveTurnSampling(
      entry,
      args.reasoningEffort,
      args.maxOutputTokens === undefined
        ? {}
        : { maxOutputTokens: args.maxOutputTokens },
    ),
    windowTokens,
  );
  return { windowTokens, sampling };
}

/**
 * One turn of an agent, end to end — the engine both lanes run on. A chat
 * reply runs it as the chat assistant over the person's conversation; a
 * task run runs it as the project agent over the run's own transcript
 * thread, with the task's brief as the message (`domains/tasks/native-turn.ts`).
 * What differs between the lanes is injected through `overrides`: the write
 * ports, the work tools, the persona, and whether the person's own context
 * rides. Everything else — model resolution, access policy, the window, the
 * guardrails, the retrieval tools, the loop — is this one function.
 */
export async function executeTurn(
  ctx: ActionCtx,
  args: ExecuteTurnArgs,
  overrides: ExecuteTurnOverrides,
): Promise<TurnOutcome> {
  // Nothing has been written yet at any of these refusals — the caller
  // still holds the only copy of the message.
  const refuse = (reason: string): TurnOutcome => ({
    status: 'refused',
    steps: [],
    step: 'input-guardrails',
    reason,
    persisted: false,
  });
  /** The host's budget verdict, judged ahead of every refusal below. */
  const admitted = async (): Promise<void> => {
    if (overrides.admission !== undefined) unwrap(await overrides.admission);
  };

  // The reads a turn makes whatever model answers, started before the model
  // is even known — an Auto pick walks every provider's catalog — and judged
  // after it in the order the sequential code awaited them. Every syscall
  // from this action is an authenticated round-trip, so their SUM would be
  // the caller's wait. All are pure reads (lineage, project, blob
  // ownership, context cap, guardrail policies, the person's instructions
  // and hand-over note); the one side effect (the retroactive attachment
  // bind) stays behind the verdicts below.
  const sentAttachments = args.attachments ?? [];
  const pendingLineage = settled(
    ctx.runQuery(internal.chat.branches.getThreadLineageIds, {
      organizationId: args.organizationId,
      threadId: args.threadId,
    }),
  );
  // A project-bound thread's project, for the prompt. Rides the same
  // wall-clock slot as the other reads — every syscall here is an
  // authenticated round-trip, so a serial read would add to the caller's wait
  // for a field most threads do not have.
  const pendingProjectId = settled(
    args.expectedProjectId !== undefined
      ? Promise.resolve(args.expectedProjectId)
      : ctx.runQuery(internal.projects.internal_queries.getProjectIdForThread, {
          threadId: args.threadId,
        }),
  );
  const pendingAttachmentProblem =
    sentAttachments.length > 0
      ? settled(
          validateTurnAttachments(
            ctx,
            args.organizationId,
            args.userId,
            sentAttachments,
          ),
        )
      : null;
  const pendingGovernanceCap = settled(
    ctx.runQuery(internal.governance.queries.getContextCapInternal, {
      organizationId: args.organizationId,
      userId: args.userId,
    }),
  );
  // The org's guardrail and mandatory-instruction policies: the chain the
  // user's text and the model's reply pass through, and the first block of
  // the system prompt. Read here so a policy file is one wall-clock slot,
  // not four serial ones.
  const pendingPolicies = settled(readTurnPolicies(ctx, args.organizationId));
  // The person's own standing instructions, already gated by their toggle
  // over the org default (a failed read degrades to none inside the helper).
  const personalContext = overrides.personalContext !== false;
  const pendingCustomInstructions = settled(
    personalContext
      ? readCustomInstructions(ctx, {
          organizationId: args.organizationId,
          userId: args.userId,
        })
      : Promise.resolve(undefined),
  );
  // How this person hands work to an agent (the app's chat only).
  const pendingTaskHandover = settled(
    personalContext
      ? readTaskHandover(ctx, {
          organizationId: args.organizationId,
          userId: args.userId,
          locale: args.locale,
          ...(args.apiKeyId !== undefined ? { apiKeyId: args.apiKeyId } : {}),
        })
      : Promise.resolve(undefined),
  );
  /** The project's prompt block (access-gated), once the thread names it. */
  const pendingProjectContext = settled(
    pendingProjectId.then((result) =>
      resolveProjectContext(ctx, {
        organizationId: args.organizationId,
        userId: args.userId,
        projectId: unwrap(result),
      }),
    ),
  );

  // Auto resolves FIRST, into a concrete (provider, model) pair — so every
  // check below, starting with the access policy, judges the model that
  // will actually run. An unresolvable Auto is an explicit refusal with the
  // reason in the user's face, never a silent fallback. A provider that
  // refuses the pick before accepting it gets the next pick instead
  // (`autoReroute`), judged the same way, and the reply names it.
  let modelId: string;
  let providerSlug = args.providerSlug;
  /** What the Auto pick read — read again when a refusal asks for another
   * model (`autoReroute`). Unset for a model the person named. */
  let autoPrompt: { text: string; hasImages: boolean } | undefined;
  if (args.modelSelection === 'auto') {
    if (args.modelId !== undefined) {
      await admitted();
      return refuse('Pass either a model id or Auto — not both.');
    }
    const prompt = await autoPromptFacts(ctx, args);
    autoPrompt = prompt;
    const resolution = await resolveChatModel(ctx, {
      organizationId: args.organizationId,
      userId: args.userId,
      promptText: prompt.text,
      requiresVision: prompt.hasImages,
    });
    await admitted();
    if (!resolution.ok) {
      return refuse(AUTO_REFUSAL_REASONS[resolution.refusal]);
    }
    modelId = resolution.pick.modelId;
    providerSlug = resolution.pick.providerSlug;
  } else if (args.modelId === undefined) {
    await admitted();
    return refuse('A model is required — name one, or send with Auto.');
  } else {
    modelId = args.modelId;
  }

  // The reads that need the model: the sender's access to it and its
  // catalog entry, beside the reads above.
  const pendingAccess = settled(
    ctx.runQuery(internal.governance.queries.checkModelAccessInternal, {
      organizationId: args.organizationId,
      userId: args.userId,
      modelId,
    }),
  );
  const pendingResolved = settled(
    resolveModel(
      ctx,
      args.organizationId,
      modelId,
      providerSlug,
      args.providerStrict === true,
    ),
  );
  // The reads that wait on one of the reads above start the moment it
  // answers, beside the rest, rather than after every verdict: the turn's
  // setup is the longest chain of round trips, not their sum. Each is still
  // unwrapped where the sequential code awaited it.
  /** The history, bounded by the model's window, once the model and the
   * governance cap are known. */
  const pendingHistory = settled(
    Promise.all([pendingResolved, pendingGovernanceCap]).then(
      ([resolvedResult, capResult]) => {
        const { windowTokens, sampling } = turnWindow(
          unwrap(resolvedResult).entry,
          unwrap(capResult),
          args,
        );
        const historyTokenBudget = Math.max(
          0,
          windowTokens - sampling.maxTokens,
        );
        return ctx.runQuery(internal.chat.messages.listRecentForTurnInternal, {
          organizationId: args.organizationId,
          threadId: args.threadId,
          // Twice the token budget at ~4 chars/token: enough slack that the
          // token-exact fit happens in assembly, not here.
          maxChars: historyTokenBudget * 4 * 2,
          maxRows: 500,
        });
      },
    ),
  );
  /** The credential and endpoint, once the model is known and the turn
   * passed the verdicts before them — a refused turn resolves none (a token
   * broker's pick is a write). A test's model override brings its own. */
  const pendingWire =
    overrides.model !== undefined
      ? null
      : settled(
          Promise.all([
            admitted(),
            pendingAccess,
            pendingAttachmentProblem ??
              Promise.resolve({ status: 'fulfilled' as const, value: null }),
            pendingResolved,
          ]).then(async ([, accessResult, attachmentResult, resolvedResult]) =>
            unwrap(accessResult).allowed && unwrap(attachmentResult) === null
              ? resolveDirectWire(
                  ctx,
                  args.organizationId,
                  unwrap(resolvedResult).connector,
                )
              : null,
          ),
        );

  // Verdicts in the serial order the reads used to run, so refusal
  // precedence is unchanged. The model-access policy holds at the boundary,
  // not just in the picker: a crafted call (or a stale saved selection) is
  // refused with the policy's own wording before any credential resolution
  // or history read. (An Auto pick was already governance-filtered
  // upstream; this re-check is the same boundary every explicit id passes.)
  await admitted();
  const access = unwrap(await pendingAccess);
  if (!access.allowed) {
    return refuse(
      access.reason ?? `Model "${modelId}" is not available for your account.`,
    );
  }

  // The thread lineage: a regenerate runs on a hidden sibling while uploads
  // bind against the visible root, so both the retroactive bind target and
  // the knowledge-tool scope speak in lineage terms, not one thread id.
  const lineage = unwrap(await pendingLineage);
  // The thread's project, from its row (or the REST door's pinned URL
  // project) — the scope boundary of the turn's tools whether or not the
  // user may still read it; the prompt block below is the part access gates.
  const threadProjectId = unwrap(await pendingProjectId);
  // The project agent the conversation answers as, when it has one: its
  // skills ride the work tools, its instructions the persona below.
  const pendingConversationAgent: Promise<ConversationAgent | undefined> =
    overrides.persona !== undefined || overrides.conversationAgent === undefined
      ? Promise.resolve(undefined)
      : overrides
          .conversationAgent({
            rootThreadId: lineage.rootId,
            projectId: threadProjectId,
          })
          .catch((error: unknown) => {
            console.error(
              `[chat] the agent of thread ${args.threadId} could not be read; the turn answers as the assistant:`,
              error,
            );
            return undefined;
          });
  const buildSettingsTools = overrides.settingsTools;
  const pendingSettingsTools =
    buildSettingsTools === undefined
      ? Promise.resolve(undefined)
      : buildSettingsTools({
          rootThreadId: lineage.rootId,
          projectId: threadProjectId,
        }).catch((error: unknown) => {
          console.error(
            `[chat] settings tools for thread ${args.threadId} could not be set up; the turn runs without them:`,
            error,
          );
          return undefined;
        });
  // The work tools — files, images, skills, the light sandbox — when the
  // host offers them, set up beside the reads below: built against the
  // conversation's lineage, the root every produced file binds to. A failure
  // to build them never fails the turn: it runs with the retrieval tools
  // alone, and its reply says the file tools were unavailable.
  const buildWorkTools = overrides.workTools;
  const pendingWorkTools: Promise<WorkToolsSetup> =
    buildWorkTools === undefined
      ? Promise.resolve({})
      : pendingConversationAgent
          .then(async (conversationAgent) =>
            buildWorkTools({
              rootThreadId: lineage.rootId,
              threadIds: lineage.threadIds,
              projectId: threadProjectId,
              ...(conversationAgent !== undefined
                ? {
                    agent: conversationAgent,
                    namedSkills: await skillsNamedIn(ctx, args),
                  }
                : {}),
            }),
          )
          .then(workToolsSetup)
          .catch((error: unknown): WorkToolsSetup => {
            console.error(
              `[chat] work tools for thread ${args.threadId} could not be set up; the turn runs without them:`,
              error,
            );
            return { unavailable: 'setup_failed' };
          });
  const projectContext = unwrap(await pendingProjectContext);

  // Attachments are refused before anything touches them: a foreign blob
  // reference must never get as far as a byte fetch (bytes are only read
  // inside the model round, well behind this verdict).
  if (pendingAttachmentProblem !== null) {
    const attachmentProblem = unwrap(await pendingAttachmentProblem);
    if (attachmentProblem !== null) {
      return refuse(attachmentProblem);
    }
    // A file staged on the chat index uploaded before this thread existed —
    // bind it now (to the ROOT, the conversation the user sees) so the
    // thread-scoped retrieval the send advertises to the model can actually
    // reach it. No-op for rows already bound.
    await ctx.runMutation(
      internal.file_metadata.internal_mutations.bindStorageIdsToThread,
      {
        organizationId: args.organizationId,
        userId: args.userId,
        threadId: lineage.rootId,
        storageIds: sentAttachments.map((attachment) => attachment.fileId),
      },
    );
  }

  const resolved = unwrap(await pendingResolved);
  const policies = unwrap(await pendingPolicies);
  const mandatoryInstructions = mandatoryInstructionsFor(policies);
  const customInstructions = unwrap(await pendingCustomInstructions);
  const taskHandover = unwrap(await pendingTaskHandover);

  // The credential and endpoint are known HERE, ahead of any row being
  // written: a disabled, deleted, rotated or unsupported default credential
  // throws its own code, which the send route answers as a composer-visible
  // refusal — never a persisted user message with a generic failed bubble
  // under it. A test's model override brings its own wire.
  let model: ModelCall;
  const wire = pendingWire === null ? null : unwrap(await pendingWire);
  if (overrides.model !== undefined) {
    model = overrides.model;
  } else {
    if (wire === null) {
      // Unreachable: the wire is resolved for every turn that got here.
      throw new Error('The turn reached its model call without a wire.');
    }
    model = createDirectModelCall(
      ctx,
      args.organizationId,
      resolved.connector,
      wire,
    );
  }

  // The effort → sampling and the effective window (`turnWindow`) bound the
  // history read, started above. The internal read also frees the
  // scheduled API-key lane from session auth the public query demands.
  const governanceCap = unwrap(await pendingGovernanceCap);
  /** One model's effective window and first-round sampling — the turn's
   * model's here, and a replacement's after a refusal (`autoReroute`). */
  const windowFor = (entry: ModelCatalogEntry) =>
    turnWindow(entry, governanceCap, args);
  const { windowTokens, sampling } = windowFor(resolved.entry);
  const { messages: stored, omittedCount } = unwrap(await pendingHistory);
  // A resend re-runs the trailing user message: its text becomes the turn's
  // input, it leaves the history (the context assembly re-appends the input
  // as the newest turn), and the pipeline skips persisting it again.
  const trailing = stored.at(-1);
  if (args.resend === true && (!trailing || trailing.role !== 'user')) {
    return {
      status: 'refused',
      steps: [],
      step: 'input-guardrails',
      reason:
        'Nothing to regenerate — the conversation does not end with your message.',
      persisted: false,
    };
  }
  // A resend rebuilds the trailing message from its parts: the TYPED text
  // becomes the input (legacy baked-in appendices are stripped; attachment
  // `[attachment: …]` surfaces must not leak into the resent prose), and
  // the attachment parts ride again — a regenerate must not drop images or
  // audio. Transcripts are re-loaded from `fileMetadata` for the model only.
  const trailingParts: readonly MessagePart[] =
    args.resend === true && trailing !== undefined ? trailing.parts : [];
  const userText =
    args.resend === true && trailing !== undefined
      ? typedTextFromParts(trailingParts)
      : args.userText;
  const attachments = await readableTurnAttachments(
    ctx,
    args.organizationId,
    args.userId,
    args.resend === true
      ? attachmentsFromParts(trailingParts)
      : (args.attachments ?? []),
  );
  // The resend lane re-carries stored attachments — a row from a pre-thread
  // send (or a legacy row) may still be unbound; give it the same retroactive
  // root binding the direct lane gets. Idempotent: bound rows no-op, and
  // the mutation itself skips org mismatches.
  if (args.resend === true && attachments.length > 0) {
    await ctx.runMutation(
      internal.file_metadata.internal_mutations.bindStorageIdsToThread,
      {
        organizationId: args.organizationId,
        userId: args.userId,
        threadId: lineage.rootId,
        storageIds: attachments.map((attachment) => attachment.fileId),
      },
    );
  }
  const historyRows = args.resend === true ? stored.slice(0, -1) : stored;
  // A model that cannot see a picture is told what the organization's vision
  // model read in it: the pictures of this message and of the earlier ones,
  // read here once, ahead of both appendices that carry them.
  const imageReadings = await readTurnImages(ctx, {
    organizationId: args.organizationId,
    userId: args.userId,
    ...(args.apiKeyId !== undefined ? { apiKeyId: args.apiKeyId } : {}),
    projectId: threadProjectId,
    modelSeesImages: resolved.entry.supportsVision,
    meterImageReads: overrides.meterImageReads,
    piiConfig: policies.pii,
    ...(overrides.signal !== undefined ? { signal: overrides.signal } : {}),
    attachments,
    historyRows,
  });
  const audioTranscriptAppendix = await loadAudioTranscriptAppendix(
    ctx,
    args.organizationId,
    args.userId,
    attachments,
  );
  const attachmentAppendix = await loadAttachmentAppendix(
    ctx,
    args.organizationId,
    args.userId,
    attachments,
    imageReadings,
  );
  // Prior user turns may still carry a legacy baked-in appendix, or only
  // attachment parts + typed text. Either way the model wire is rebuilt
  // from typed text + fresh `fileMetadata` so regenerate and later turns
  // see the same words without doubling.
  const history: ChatMessage[] = await Promise.all(
    historyRows.map(async (message: ChatMessage) => {
      if (message.role !== 'user') {
        return { role: message.role, parts: message.parts };
      }
      return modelFacingUserMessage(
        ctx,
        args.organizationId,
        args.userId,
        message.parts,
        imageReadings,
      );
    }),
  );

  const workSetup = await pendingWorkTools;
  const workTools = workSetup.tools;
  // The skills the person chose — named at the start of the message, or
  // used by the conversation — that their library holds: the turn reads
  // them before the model answers.
  const chosen =
    workTools !== undefined && workTools.loadout.skills
      ? chosenSkills(
          userText,
          workTools.conversationSkills ?? [],
          new Set(workTools.skillCatalog.map((entry) => entry.slug)),
        )
      : [];
  const conversationAgent = await pendingConversationAgent;
  const settingsTools = await pendingSettingsTools;
  const toolsUnavailable = workSetup.unavailable !== undefined;
  const agent =
    overrides.persona !== undefined
      ? overrides.persona(workTools?.loadout)
      : conversationAgent !== undefined
        ? chatAgentFor(conversationAgent, workTools?.loadout, {
            toolsUnavailable,
          })
        : chatAssistantFor(workTools?.loadout, { toolsUnavailable });

  const retrievalTools = createChatToolExecutor(
    ctx,
    chatToolContextForTurn({
      organizationId: args.organizationId,
      userId: args.userId,
      threadIds: lineage.threadIds,
      projectId: threadProjectId,
      // A tool call is the turn's: its member, the key that sent the
      // message, the thread's project — its search's embedding too.
      ...(args.apiKeyId !== undefined ? { apiKeyId: args.apiKeyId } : {}),
      ...(overrides.meterEmbeddings !== undefined
        ? {
            embeddingMeter: overrides.meterEmbeddings({
              userId: args.userId,
              agentSlug: EMBEDDING_SLUG,
              ...(args.apiKeyId !== undefined
                ? { apiKeyId: args.apiKeyId }
                : {}),
              ...(threadProjectId !== null
                ? { projectIds: [threadProjectId] }
                : {}),
            }),
          }
        : {}),
    }),
  );
  const deps: TurnDeps = {
    model,
    // The org's guardrail chain, both directions, with its event log.
    ...buildTurnGuardrails(ctx, {
      organizationId: args.organizationId,
      threadId: args.threadId,
      agentSlug: agent.slug,
      policies,
    }),
    // The retrieval tools, joined by the work tools when the host offers
    // them. A test that wants a tool-free turn overrides `tools` with
    // undefined.
    tools: composeToolExecutors([
      retrievalTools,
      workTools?.executor,
      settingsTools?.executor,
    ]),
    ...(workTools !== undefined ? { maxToolRounds: MAX_WORK_TOOL_ROUNDS } : {}),
    // Auto alone may answer on another model when the provider refuses
    // before accepting; a model the person named is the one they asked for.
    ...(autoPrompt !== undefined
      ? {
          reroute: autoReroute(
            ctx,
            args,
            autoPrompt,
            (entry) => {
              const next = windowFor(entry);
              return {
                maxTokens: next.windowTokens,
                reserveOutputTokens: next.sampling.maxTokens,
              };
            },
            overrides.model,
          ),
        }
      : {}),
    ...overrides.deps,
  };

  const request: TurnRequest = {
    organizationId: args.organizationId,
    userId: args.userId,
    ...(args.apiKeyId !== undefined ? { apiKeyId: args.apiKeyId } : {}),
    threadId: args.threadId,
    ...(threadProjectId !== null ? { projectId: threadProjectId } : {}),
    userText,
    ...(audioTranscriptAppendix.length > 0 ? { audioTranscriptAppendix } : {}),
    ...(attachmentAppendix.length > 0 ? { attachmentAppendix } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    history,
    // The one persona the chat page talks to — hardcoded, never a config
    // file — and the docs block for its fixed tool loadout. The org's
    // mandatory instructions, when the policy carries any, come first; the
    // person's own custom instructions ride behind the cache breakpoint.
    agent,
    ...(mandatoryInstructions !== undefined ? { mandatoryInstructions } : {}),
    ...(customInstructions !== undefined ? { customInstructions } : {}),
    ...(taskHandover !== undefined ? { taskHandover } : {}),
    toolDocs: [
      ...CHAT_TOOL_DOCS,
      ...(workTools?.toolDocs ?? []),
      ...(settingsTools?.toolDocs ?? []),
    ],
    ...(workTools !== undefined && workTools.skillCatalog.length > 0
      ? { skillCatalog: workTools.skillCatalog }
      : {}),
    ...(chosen.length > 0 ? { chosenSkills: chosen } : {}),
    ...(projectContext !== undefined ? { project: projectContext } : {}),
    locale: args.locale,
    ...(args.localeFixed === true ? { localeFixed: true } : {}),
    model: resolved.entry,
    ...(args.reasoningEffort !== undefined
      ? { reasoningEffort: args.reasoningEffort }
      : {}),
    ...(args.maxOutputTokens !== undefined
      ? { maxOutputTokens: args.maxOutputTokens }
      : {}),
    budget: {
      maxTokens: windowTokens,
      reserveOutputTokens: sampling.maxTokens,
    },
    ...(omittedCount > 0 ? { historyOmittedCount: omittedCount } : {}),
    // Chat is the DIRECT lane: it serves platform-managed credentials over
    // the provider wire, and `resolveDirectWire` refuses a subscription
    // credential before any model call. The pipeline's sandbox arm belongs
    // to the task-agent hosts, which bring their own harness table.
    credential: { authMethod: 'api-key' } satisfies CredentialAuth,
    executionMode: 'direct',
    ...(args.resend === true ? { appendUserMessage: false } : {}),
    ...(overrides.signal !== undefined ? { signal: overrides.signal } : {}),
    ...(workSetup.unavailable !== undefined
      ? { workToolsUnavailable: workSetup.unavailable }
      : {}),
    ...(conversationAgent !== undefined
      ? {
          author: { id: conversationAgent.id, name: conversationAgent.name },
        }
      : {}),
  };

  return runTurn(request, deps);
}
