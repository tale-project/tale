/**
 * Which catalog entries a conversation can be sent to. Two boundaries, because
 * two kinds of caller send different requests:
 *
 *  - {@link relaysChatRequests}: the model holds a conversation. The model
 *    endpoints for API keys and an automation's `llm` step send the caller's
 *    own request, with or without tools, so a model without tools serves them.
 *  - {@link answersChatTurns}: the model can also answer a turn of Tale's own.
 *    A turn always offers the model its tools (a chat message at least
 *    knowledge search), and a provider sends a request with tools to no
 *    endpoint of a model that takes none: OpenRouter answers 404 "No endpoints
 *    found that support tool use" before the model sees a word.
 *
 * Every chat listing and every explicit model reference share the second, so
 * a picker never offers a model a turn then refuses.
 *
 * Pure: shared by the backend's walks and the settings pickers.
 */

import type { ModelCatalogEntry } from '@tale/shared/schemas/providers';

type ToolSupport = Pick<
  ModelCatalogEntry,
  'supportsTools' | 'toolSupportStated'
>;

/**
 * Whether the entry's source SAYS the model takes no tools. An entry whose
 * listing does not say (a custom server that publishes a window and no
 * parameters) is not refused: its models may well take them.
 */
export function statesNoTools(entry: ToolSupport): boolean {
  return entry.toolSupportStated === true && !entry.supportsTools;
}

/** The code an explicit reference to a model without tools is refused with. */
export const MODEL_TOOLS_UNSUPPORTED_CODE = 'CHAT_MODEL_TOOLS_UNSUPPORTED';

/** Why such a reference is refused, naming the model. */
export function modelToolsRefusal(modelId: string): string {
  return `Model "${modelId}" takes no tools, and Tale's chat and agents always offer the model theirs. Pick a model that takes tools.`;
}

/** The refusal as an error whose sentence a run records and whose code a
 * save door and the chat error classifier read. */
export class ModelToolsRefusedError extends Error {
  readonly code = MODEL_TOOLS_UNSUPPORTED_CODE;

  constructor(modelId: string) {
    super(modelToolsRefusal(modelId));
    this.name = 'ModelToolsRefusedError';
  }
}

/**
 * A conversational model carries the `chat` tag. A media generator that also
 * writes text carries it as well (Gemini 2.5 Flash Image describes what it
 * drew); one that takes no tools draws through the image tool, as the
 * organization's image model, and is never a model a conversation runs on.
 */
export function relaysChatRequests(
  entry: Pick<ModelCatalogEntry, 'tags' | 'outputsMedia' | 'supportsTools'>,
): boolean {
  if (!entry.tags.includes('chat')) return false;
  return entry.outputsMedia !== true || entry.supportsTools;
}

export function answersChatTurns(
  entry: Pick<ModelCatalogEntry, 'tags' | 'outputsMedia'> & ToolSupport,
): boolean {
  return relaysChatRequests(entry) && !statesNoTools(entry);
}
