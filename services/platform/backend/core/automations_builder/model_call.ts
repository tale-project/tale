'use node';

/**
 * The shared direct model call for thread titles and automation LLM nodes.
 *
 * The model is ALWAYS explicit: the caller names the provider connector and
 * the model id, and nothing here substitutes a "best" one. Model choice
 * remains the caller's decision.
 *
 * Only `api-key` and `env` credentials can serve this call. Both subscription
 * flavors carry execution constraints binding them to a specific vendor
 * harness — pointing them at a chat endpoint would be using someone's coding
 * subscription as a raw API key — so they are refused with a message that
 * says which credential to configure instead.
 *
 * The credential and connector are resolved once for each reusable call.
 */

import type {
  ApiFormat,
  ModelCatalogEntry,
  WireDialect,
} from '@tale/shared/schemas/providers';

import type { WireImage } from '../../../lib/chat/wire-parts';
import { privateProviderHostsAllowed } from '../../../lib/net/host-policy';
import { safeFetch, SafeFetchError } from '../../../lib/net/safe-fetch';
import { AppError } from '../../../lib/shared/errors/app-error';
import { providerAttributionHeaders } from '../../../lib/shared/providers/attribution';
import type { ActionCtx } from '../lib/ctx';
import { resolveProvidersForOrgId } from '../lib/providers/org_providers';
import { getOrgProviderCatalog } from '../lib/providers/servable_catalog';
import { sanitizeError } from '../lib/utils/sanitize_secrets';
import { resolveProviderCredential } from '../provider_credentials/resolve_credential';
import { buildChatRequest, parseChatReply } from './chat_wire';

export interface BuilderMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
  /** Pictures riding a user turn, as bytes the caller already read and
   * bounded. Every wire dialect spells them as the image blocks it takes
   * (`chat_wire.ts`); the call itself never fetches or resizes one. */
  images?: WireImage[];
}

/** A direct text-model call with an explicit provider and model. */
export type BuilderModel = ((request: {
  messages: BuilderMessage[];
  temperature: number;
  turn: number;
  signal?: AbortSignal;
}) => Promise<{
  content: string;
  usage?: { prompt: number; completion: number; reported?: boolean };
}>) & {
  /** Resolve local credentials/catalog before a caller reserves paid work. */
  prepare?: () => Promise<void>;
};

/** A model, named the way the platform names models everywhere else. */
export interface BuilderModelTarget {
  providerSlug: string;
  modelId: string;
}

/** Default output allowance for an LLM node; title calls provide a lower cap. */
const MAX_REPLY_TOKENS = 8000;
/** Direct calls may produce a full document. */
const REQUEST_TIMEOUT_MS = 180_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
/** The stored excerpt of an upstream error body — sized for a whole
 * pretty-printed provider error; secrets are handled by redaction
 * (`sanitizeError`), not by cutting the text short. */
const ERROR_EXCERPT = 2000;

interface WireTarget {
  apiFormat: ApiFormat;
  wireDialect?: WireDialect;
  /** Whether the model declares reasoning per its catalog entry — absent
   * when no entry exists (Azure deployment names, free-typed ids). Read by
   * the `openai-modern` dialect and the Anthropic wire: unknown counts as
   * reasoning, so a custom temperature is never sent at a model that might
   * reject it. */
  reasoningModel?: boolean;
  /** The catalog's declared reasoning-OFF value, when the model has one. The
   * direct text call does not request a thinking pass, and a
   * thinks-by-default model may burn the whole reply budget on reasoning
   * (a 48-token title turn returns no text at all) — so the off value goes
   * on the wire exactly as the chat Default step sends it. */
  reasoningOff?: NonNullable<ModelCatalogEntry['reasoning']>['off'];
  baseUrl: string;
  apiKey: string;
  attribution: Record<string, string>;
}

async function resolveWireTarget(
  ctx: ActionCtx,
  organizationId: string,
  target: BuilderModelTarget,
): Promise<WireTarget> {
  const connector = (await resolveProvidersForOrgId(ctx, organizationId)).find(
    (entry) => entry.name === target.providerSlug,
  );
  if (!connector) {
    throw new AppError({
      code: 'PROVIDER_UNKNOWN',
      message: `Unknown provider "${target.providerSlug}" — no shipped or org-defined connector by that name.`,
    });
  }

  const credential = await resolveProviderCredential(ctx, {
    organizationId,
    providerSlug: target.providerSlug,
  });
  if (credential.authMethod !== 'api-key' && credential.authMethod !== 'env') {
    throw new AppError({
      code: 'BUILDER_MODEL_CREDENTIAL_UNSUPPORTED',
      message: `The default "${target.providerSlug}" credential is a ${credential.authMethod} credential, which is bound to a vendor harness and cannot serve a direct model call. Configure an API-key or environment-variable credential for this provider.`,
    });
  }

  const baseUrl = credential.endpointUrl ?? connector.baseUrl;
  if (!baseUrl) {
    throw new AppError({
      code: 'PROVIDER_ENDPOINT_MISSING',
      message: `Provider "${target.providerSlug}" has no API endpoint — a per-credential connector needs the endpoint stored on the credential.`,
    });
  }

  // Resolved once per reusable call, like the credential: which models reason is a
  // catalog fact, and the catalog is cached anyway. The off literal is read
  // for EVERY connector — a classic OpenAI-compatible wire spells it as
  // `reasoning_effort` too, and a direct call that must not
  // think depends on it being sent; the reasoning fact itself only matters
  // to the dialects that gate temperature on it.
  let reasoningModel: boolean | undefined;
  const entry = (
    await getOrgProviderCatalog(ctx, organizationId, connector)
  ).find((candidate) => candidate.id === target.modelId);
  if (
    connector.wireDialect !== undefined ||
    connector.apiFormat === 'anthropic'
  ) {
    reasoningModel =
      entry === undefined ? undefined : entry.reasoning !== undefined;
  }
  const reasoningOff: WireTarget['reasoningOff'] = entry?.reasoning?.off;

  return {
    apiFormat: connector.apiFormat,
    ...(connector.wireDialect !== undefined
      ? { wireDialect: connector.wireDialect }
      : {}),
    ...(reasoningModel !== undefined ? { reasoningModel } : {}),
    ...(reasoningOff !== undefined ? { reasoningOff } : {}),
    baseUrl,
    apiKey: credential.secret,
    attribution: providerAttributionHeaders({
      providerName: connector.name,
      baseUrl,
    }),
  };
}

export interface BuilderModelArgs {
  organizationId: string;
  target: BuilderModelTarget;
  /** Ceiling for one reply; defaults to a full document's worth. */
  maxTokens?: number;
  /** The caller's own deadline: when it fires the provider request is torn
   * down at once instead of running on to the client's request timeout. */
  signal?: AbortSignal;
}

/**
 * Build a reusable model call. Failures surface as thrown errors with the
 * upstream detail redacted and truncated; callers own recovery.
 */
export function createBuilderModel(
  ctx: ActionCtx,
  args: BuilderModelArgs,
): BuilderModel {
  let wire: WireTarget | null = null;

  const call: BuilderModel = async ({ messages, temperature, signal }) => {
    wire ??= await resolveWireTarget(ctx, args.organizationId, args.target);
    const request = buildChatRequest({
      apiFormat: wire.apiFormat,
      ...(wire.wireDialect !== undefined
        ? { wireDialect: wire.wireDialect }
        : {}),
      ...(wire.reasoningModel !== undefined
        ? { reasoningModel: wire.reasoningModel }
        : {}),
      ...(wire.reasoningOff !== undefined
        ? { reasoning: { kind: 'effort' as const, value: wire.reasoningOff } }
        : {}),
      baseUrl: wire.baseUrl,
      modelId: args.target.modelId,
      apiKey: wire.apiKey,
      messages,
      temperature,
      maxTokens: args.maxTokens ?? MAX_REPLY_TOKENS,
      extraHeaders: wire.attribution,
    });

    let response;
    try {
      response = await safeFetch(request.url, {
        allowPrivateAddresses: privateProviderHostsAllowed(),
        method: 'POST',
        headers: request.headers,
        body: request.body,
        timeoutMs: REQUEST_TIMEOUT_MS,
        maxResponseBytes: MAX_RESPONSE_BYTES,
        ...(args.signal !== undefined || signal !== undefined
          ? {
              signal: AbortSignal.any([
                ...(args.signal ? [args.signal] : []),
                ...(signal ? [signal] : []),
              ]),
            }
          : {}),
      });
    } catch (error) {
      if (error instanceof SafeFetchError) {
        throw new Error(
          `${args.target.providerSlug} was unreachable (${error.kind}): ${sanitizeError(error, ERROR_EXCERPT)}`,
          { cause: error },
        );
      }
      throw error;
    }

    if (response.status < 200 || response.status >= 300) {
      throw new Error(
        `${args.target.providerSlug} answered ${response.status}: ${sanitizeError(response.body, ERROR_EXCERPT)}`,
      );
    }

    let payload: unknown;
    try {
      payload = JSON.parse(response.body);
    } catch (error) {
      throw new Error(
        `${args.target.providerSlug} returned a non-JSON body: ${sanitizeError(error, ERROR_EXCERPT)}`,
        { cause: error },
      );
    }
    return parseChatReply(wire.apiFormat, payload);
  };
  call.prepare = async () => {
    wire ??= await resolveWireTarget(ctx, args.organizationId, args.target);
  };
  return call;
}
