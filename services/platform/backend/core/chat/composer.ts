'use node';

/**
 * What the composer's model picker offers, resolved for one organization.
 *
 * The picker shows two groups. MODELS lists the models a turn can call
 * directly; a model appears only when the org has an ACTIVE credential for the
 * connector that lists it — resolved through the SAME connector set and
 * catalog a turn resolves (`resolveProvidersForOrgId` + `getProviderCatalog`)
 * — so the picker never offers a model no configured credential could serve.
 * Each model carries the credential's auth shape in the exact form
 * `resolveExecution` reads, so the composer's sandbox toggle locks (or stays
 * free) by asking the resolver, never by re-deriving the rule in the UI.
 *
 * There is deliberately NO agent, harness, or capability listing here: the
 * chat page offers model selection only (the Chat·Task·Automation boundary),
 * and the sandbox/skill surfaces live on tasks and automations.
 *
 * `'use node'` by necessity — reading the model catalogs and the org's
 * custom connectors is filesystem work.
 */

import {
  relaysChatRequests,
  statesNoTools,
} from '../../../lib/shared/providers/chat_turn_models';
import { servedByAnthropicApi } from '../lib/providers/anthropic_api';
import { walkChatCatalog } from '../lib/providers/chat_catalog';

/** The vendor names a model id spells in lower case. */
const BRANDS: Readonly<Record<string, string>> = {
  deepseek: 'DeepSeek',
  glm: 'GLM',
  gpt: 'GPT',
  claude: 'Claude',
  qwen: 'Qwen',
  gemini: 'Gemini',
  grok: 'Grok',
  kimi: 'Kimi',
};

/**
 * A display name from a model id, for a catalog that publishes none: the
 * vendor prefix dropped (`z-ai/glm-5.3` → `glm-5.3`), the dash-separated
 * tokens spaced, a brand token spelled the way its vendor spells it, a
 * version token like `v4` upper-cased, a number kept as it is, and any
 * other word capitalised — `deepseek-v4-flash` reads "DeepSeek V4 Flash",
 * `glm-5v-turbo` "GLM 5v Turbo", `gpt-4o-mini` "GPT 4o Mini". A version a
 * vendor spells with dashes reads with a dot, the way it is said:
 * `claude-sonnet-5-5` is "Claude Sonnet 5.5", `claude-3-5-haiku` "Claude
 * 3.5 Haiku" — a number of one or two digits takes the one-digit numbers
 * after it, while a longer number (a date stamp like `20250514`) stays
 * apart. A fallback every integrator's picker was hand-rolling; a catalog
 * `label` will replace it where a source declares one.
 */
export function humaniseModelId(id: string): string {
  const bare = id.includes('/') ? id.slice(id.lastIndexOf('/') + 1) : id;
  const tokens: string[] = [];
  for (const token of bare.split(/[-_\s]+/)) {
    if (token.length === 0) continue;
    const previous = tokens.at(-1);
    if (
      previous !== undefined &&
      /^\d{1,2}(?:\.\d)*$/.test(previous) &&
      /^\d$/.test(token)
    ) {
      tokens[tokens.length - 1] = `${previous}.${token}`;
    } else {
      tokens.push(token);
    }
  }
  const words = tokens.map((token) => {
    const brand = BRANDS[token.toLowerCase()];
    if (brand !== undefined) return brand;
    if (/^v\d+(?:\.\d+)*$/i.test(token)) return token.toUpperCase();
    if (/^\d/.test(token)) return token;
    return token.charAt(0).toUpperCase() + token.slice(1);
  });
  return words.length > 0 ? words.join(' ') : id;
}

/** The forced-execution constraints a subscription credential carries. */
interface ExecutionConstraints {
  execution: 'sandbox';
  harness: string;
}

/**
 * The credential facts execution resolution reads, mirroring
 * {@link CredentialAuth}: the plain methods carry only their name; the
 * subscription methods carry the harness they are bound to.
 */
type ComposerCredentialAuth =
  | { authMethod: 'api-key' }
  | { authMethod: 'env' }
  | { authMethod: 'subscription-key'; constraints: ExecutionConstraints }
  | { authMethod: 'subscription-broker'; constraints: ExecutionConstraints }
  | { authMethod: 'device-login'; constraints: ExecutionConstraints };

export interface ComposerModelOption {
  id: string;
  label: string;
  providerSlug: string;
  /** The provider's human name (`displayName` in its yml) — pickers show it
   * next to each model so two providers serving the same id are tellable
   * apart. */
  providerLabel: string;
  credential: ComposerCredentialAuth;
  /** Present when the model's reasoning depth is controllable — the effort
   * picker renders only for these. `toolsRequireOff` marks a model whose
   * endpoint refuses tools+effort together: the picker offers no levels and
   * says why (the resolver sends the catalog's off value regardless). */
  reasoning?: {
    knob: 'effort' | 'budget-tokens';
    toolsRequireOff?: boolean;
  };
  /** The model can see images (catalog `vision` tag) — the composer warns
   * when attachments are staged for a model without it. */
  vision?: boolean;
  /** The model accepts function tools (catalog `supportsTools`). */
  tools: boolean;
  /** `tools` is what the model's listing states, not an assumption about a
   * listing that does not say (catalog `toolSupportStated`). */
  toolsStated?: true;
  /** Its function tools work only on the Responses API (catalog
   * `toolCallingApi`): direct chat calls it there, an agent harness only
   * when it speaks that wire, and the Chat Completions model endpoints not
   * at all. */
  toolCallingApi?: 'responses';
  /** A harness calling it reaches Anthropic's Messages API (the connector
   * speaks Anthropic, or it is a Claude model — `servedByAnthropicApi`): an
   * agent harness whose tools do not survive that API is not offered it. */
  anthropicApi?: true;
  /** Total context window in tokens (catalog `contextWindow`). */
  contextWindow: number;
  maxOutputTokens?: number;
  /** The catalog price, when its source publishes one. */
  pricing?: { inputCentsPerMillion: number; outputCentsPerMillion: number };
  /** The catalog's capability tags (`chat`, `vision`, …) — open vocabulary. */
  tags: readonly string[];
}

/** Whether a listed model can answer a turn of Tale's own, which always
 * offers tools: `answersChatTurns` for an entry this projection already
 * took. Every chat and agent listing applies it; the model endpoints for API
 * keys and an automation's `llm` step, which send the caller's own request,
 * do not. */
export function optionAnswersChatTurns(
  option: Pick<ComposerModelOption, 'tools' | 'toolsStated'>,
): boolean {
  return !statesNoTools({
    supportsTools: option.tools,
    toolSupportStated: option.toolsStated,
  });
}

/** Whether a listed model is served by a direct credential (api-key/env) —
 * the only credentials a call outside a sandbox can use (the REST chat send,
 * the model endpoints for API keys): a subscription model runs only inside
 * its vendor's harness. */
export function servedByDirectCredential(option: ComposerModelOption): boolean {
  return (
    option.credential.authMethod === 'api-key' ||
    option.credential.authMethod === 'env'
  );
}

/**
 * The per-hit projection behind the model picker — pure, so the 0.5 backend
 * runs it over its own catalog walk. Keyed by (provider, id), first-wins per
 * pair (the caller sorts direct-capable credentials first): an org with two
 * providers serving the same model sees BOTH copies, grouped by provider in
 * the picker. A TTS-tagged entry on a DIRECT credential enables synthesis.
 * Transcription availability is resolved separately by the shared audio
 * router, including the organization's explicit model policy.
 */
export function collectComposerOptions(
  hits: readonly Awaited<ReturnType<typeof walkChatCatalog>>[number][],
): {
  byId: Map<string, ComposerModelOption>;
  ttsAvailable: boolean;
} {
  const byId = new Map<string, ComposerModelOption>();
  let ttsAvailable = false;
  for (const { connector, credential, credentialAuth, entry } of hits) {
    if (
      entry.tags.includes('text-to-speech') &&
      (credential.authMethod === 'api-key' || credential.authMethod === 'env')
    ) {
      ttsAvailable = true;
    }
    // Conversational models only: a TTS or embedding entry is a capability,
    // not something a conversation can be sent to, and nor is an image
    // generator that takes no tools. A text model without tools stays, for
    // the callers that relay a request of their own; the chat listings leave
    // it out (`optionAnswersChatTurns`).
    if (!relaysChatRequests(entry)) continue;
    const key = `${connector.name} ${entry.id}`;
    if (byId.has(key)) continue;
    byId.set(key, {
      id: entry.id,
      label: humaniseModelId(entry.id),
      providerSlug: connector.name,
      providerLabel: connector.displayName,
      credential: credentialAuth,
      ...(entry.reasoning !== undefined
        ? {
            reasoning: {
              knob: entry.reasoning.knob,
              ...(entry.reasoning.toolsRequireOff === true
                ? { toolsRequireOff: true }
                : {}),
            },
          }
        : {}),
      ...(entry.supportsVision ? { vision: true } : {}),
      tools: entry.supportsTools,
      ...(entry.toolSupportStated === true ? { toolsStated: true } : {}),
      ...(entry.toolCallingApi !== undefined
        ? { toolCallingApi: entry.toolCallingApi }
        : {}),
      ...(servedByAnthropicApi(connector, entry.id)
        ? { anthropicApi: true as const }
        : {}),
      contextWindow: entry.contextWindow,
      ...(entry.maxOutputTokens !== undefined
        ? { maxOutputTokens: entry.maxOutputTokens }
        : {}),
      ...(entry.pricing !== undefined ? { pricing: entry.pricing } : {}),
      tags: entry.tags,
    });
  }
  return { byId, ttsAvailable };
}
