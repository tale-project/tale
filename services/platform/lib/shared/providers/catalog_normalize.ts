/**
 * Normalizes raw model listings from live catalog endpoints into
 * `ModelCatalogEntry` — the one model vocabulary downstream code reads.
 *
 * One tolerant reader covers both wire dialects, because their fields are
 * near-aliases of each other:
 *
 *  - OpenRouter `/api/v1/models`: `context_length`,
 *    `architecture.{input,output}_modalities`, `pricing.{prompt,completion}`
 *    (dollars per token, as strings), `top_provider.max_completion_tokens`,
 *    `supported_parameters`.
 *  - OpenAI-compatible `/models` listings with capability metadata (e.g. the
 *    Vercel AI Gateway): `context_window`, `max_tokens`,
 *    `modalities.{input,output}`, `pricing.{input,output}`, `type`,
 *    `supported_parameters`. A model server such as vLLM names the window it
 *    serves the model with as `max_model_len`, and nothing else.
 *  - Both spell the prompt-cache prices `pricing.input_cache_read` /
 *    `pricing.input_cache_write` (dollars per token) — read into the entry's
 *    `cacheRead` / `cacheWrite` cents so the gateway bills a cache hit at
 *    the vendor's hit price instead of the plain input rate. OpenRouter adds
 *    `input_cache_write_1h` and `overrides`, the prices of a long prompt
 *    ({@link readTokenPricing}).
 *
 * The capability facts come from the source — or, for an entry the source
 * names without describing (a gateway's row for a vendor model), from what
 * Tale's own catalogs know about that model (`knownModel`), and otherwise
 * from neutral assumptions. Two facts are inferred locally. One is the
 * reasoning KNOB — sources report reasoning yes/no but not which wire
 * parameter the model accepts — and it is always `effort`: a named level is
 * what every wire spells (`reasoning_effort` on an OpenAI-compatible body,
 * `output_config.effort` on the Anthropic one), whatever the model family.
 * The thinking-token budget is the Anthropic wire's legacy manual mode — the
 * generation that only took a budget is behind us, and the current one
 * refuses it outright — so a live listing never infers it; a static catalog
 * declares it deliberately, for a model known to take nothing else. Keying
 * the knob on the model's name instead is how every Claude on OpenRouter
 * ended up declaring a knob its connector could not spell, which silently
 * dropped the user's pick from the body. The other is what a model is when
 * its listing row describes nothing and none of Tale's catalogs knows it: an
 * image generator when its id says so ({@link namesImageGenerator} —
 * `gemini-3.1-flash-image`, `gpt-image-2`), the way vendors name the models
 * that draw. Read as the neutral chat model instead, it would be offered to
 * every chat, which sends it tools it cannot use, and never to the image
 * tool, which it can serve.
 *
 * No embedding model's vector width is read from a listing. A gateway's row
 * for a model one of Tale's shipped catalogs curates a width for takes that
 * width (`embeddingWidth`), so choosing it needs no lookup by hand; any
 * other embedding entry carries none, and its width is typed.
 *
 * Chat and embedding entries require a positive context window. Pure STT
 * listings and image generators that write no text may publish zero or no
 * token window; 0 preserves that absence without inventing a conversational
 * budget. STT pricing may be per audio duration, so its generic
 * prompt/completion fields are not token prices.
 *
 * OpenRouter publishes what each image model accepts in a listing of its own
 * (`/api/v1/images/models`), whose `supported_parameters` is an object of
 * descriptors rather than a list of names: {@link readImageGenerationFacts}
 * reads it into the entry's `imageGeneration` facts.
 */

import {
  IMAGE_ASPECT_RATIO_PATTERN,
  IMAGE_GENERATION_TAG,
  modelCatalogEntrySchema,
  modelCatalogImageGenerationSchema,
  modelPricingSchema,
  type ModelCatalogEntry,
  type ModelCatalogImageGeneration,
  type ModelPricing,
} from '@tale/shared/schemas/providers';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

/**
 * Live catalogs price in dollars PER TOKEN, usually as strings
 * (`"0.000003"`). Cents per million tokens = $/token × 1e6 tokens × 100
 * cents = ×1e8, rounded to 6 decimals to shed binary-float noise (the
 * sources publish at most that much decimal precision). `undefined` for
 * missing or unparseable values; a `"0"` price means free and is kept as 0.
 */
function priceToCentsPerMillion(raw: unknown): number | undefined {
  if (typeof raw !== 'string' && typeof raw !== 'number') return undefined;
  const dollarsPerToken =
    typeof raw === 'string' ? Number.parseFloat(raw) : raw;
  if (!Number.isFinite(dollarsPerToken) || dollarsPerToken < 0)
    return undefined;
  return Math.round(dollarsPerToken * 1e8 * 1e6) / 1e6;
}

/** The prices one `pricing` record — or one of its `overrides` — names, each
 * left out when it is missing or unreadable. */
function readPrices(raw: Record<string, unknown>): Partial<ModelPricing> {
  const prices: Partial<ModelPricing> = {};
  const read = (
    key: keyof Omit<ModelPricing, 'tiers' | 'imageInputCentsPerMillion'>,
    value: unknown,
  ) => {
    const cents = priceToCentsPerMillion(value);
    if (cents !== undefined) prices[key] = cents;
  };
  read('inputCentsPerMillion', raw.prompt ?? raw.input);
  read('outputCentsPerMillion', raw.completion ?? raw.output);
  read('cacheReadCentsPerMillion', raw.input_cache_read);
  read('cacheWriteCentsPerMillion', raw.input_cache_write);
  read('cacheWrite1hCentsPerMillion', raw.input_cache_write_1h);
  return prices;
}

/** Without a hit price above the plain input price: a listing glitch, not a
 * rate, so the hit bills at the input rate rather than above it. The write
 * price is kept as published (Anthropic-style writes cost MORE than input by
 * design). */
function withoutDearerHits<T extends Partial<ModelPricing>>(
  prices: T,
  inputCentsPerMillion: number,
): T {
  const hit = prices.cacheReadCentsPerMillion;
  if (hit === undefined || hit <= inputCentsPerMillion) return prices;
  const { cacheReadCentsPerMillion: _dearer, ...rest } = prices;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- T without one of its optional prices is still a T
  return rest as T;
}

/**
 * What a listing charges per token, from the `pricing` record both dialects
 * publish (dollars per token). `undefined` unless it names an input and an
 * output price. OpenRouter's `overrides` change the prices of a long prompt
 * (`min_prompt_tokens`) and become the price's tiers; the few that change
 * them by the hour of the day are not carried, so such a model is priced at
 * its base rate.
 */
export function readTokenPricing(raw: unknown): ModelPricing | undefined {
  const record = asRecord(raw);
  if (record === null) return undefined;
  const { inputCentsPerMillion, outputCentsPerMillion, ...cache } =
    readPrices(record);
  if (inputCentsPerMillion === undefined || outputCentsPerMillion === undefined)
    return undefined;
  const base = withoutDearerHits(
    { inputCentsPerMillion, outputCentsPerMillion, ...cache },
    inputCentsPerMillion,
  );
  const overrides = Array.isArray(record.overrides) ? record.overrides : [];
  const tiers = overrides
    .flatMap((entry) => {
      const override = asRecord(entry);
      const abovePromptTokens = positiveInt(override?.min_prompt_tokens);
      if (override === null || abovePromptTokens === undefined) return [];
      const prices = readPrices(override);
      return [
        {
          abovePromptTokens,
          ...withoutDearerHits(
            prices,
            prices.inputCentsPerMillion ?? inputCentsPerMillion,
          ),
        },
      ];
    })
    .toSorted((a, b) => a.abovePromptTokens - b.abovePromptTokens);
  const priced = { ...base, ...(tiers.length > 0 ? { tiers } : {}) };
  // A listing that publishes more tiers than the schema knows keeps its
  // base prices rather than losing the model its price altogether.
  const parsed = modelPricingSchema.safeParse(priced);
  return parsed.success ? parsed.data : base;
}

/** The most a duration-priced transcription can plausibly cost per second
 * of audio, in USD — a listing above it means some other unit, and the
 * entry stays unpriced rather than mispriced. */
const MAX_TRANSCRIPTION_USD_PER_SECOND = 0.01;

/**
 * A speech-to-text entry's price per audio minute, in cents, when its
 * listing bills by duration: OpenRouter publishes such a model's USD per
 * second of audio as its `prompt` price, with a zero `completion` price.
 * A token-billed model (a non-zero `completion`), an implausible per-second
 * figure, or no price at all leaves the entry unpriced: its transcriptions
 * count toward request limits only.
 */
function transcriptionCentsPerAudioMinute(
  pricing: Record<string, unknown> | null,
): number | undefined {
  if (pricing === null) return undefined;
  const perSecond = Number.parseFloat(String(pricing.prompt ?? ''));
  const completion = Number.parseFloat(String(pricing.completion ?? '0'));
  if (
    !Number.isFinite(perSecond) ||
    perSecond <= 0 ||
    perSecond > MAX_TRANSCRIPTION_USD_PER_SECOND ||
    !Number.isFinite(completion) ||
    completion !== 0
  ) {
    return undefined;
  }
  return Math.round(perSecond * 60 * 100 * 1e6) / 1e6;
}

function positiveInt(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined;
}

/**
 * Role tags derived from the source's modality/type signals. A listing with
 * no signal at all is assumed to be a chat model — these are LLM catalog
 * endpoints, and chat is their default population.
 */
function deriveTags(args: {
  inputModalities: string[];
  outputModalities: string[];
  entryType: string | undefined;
  supportsVision: boolean;
  isTranscription: boolean;
}): string[] {
  if (args.isTranscription) return ['transcription'];
  // An image GENERATOR — the fact the image-generation resolver and its
  // settings picker select on. Additive: a model that also writes text keeps
  // its chat tag below; the chat Auto pick skips it on `outputsMedia`, and
  // the model lists skip it when it takes no tools (`relaysChatRequests`).
  const generatesImages = args.outputModalities.includes('image');
  const tags: string[] = [];
  // OpenRouter spells the output modality PLURAL ('embeddings'); other
  // sources and the entry-type vocabulary use the singular. Accept both —
  // missing this is how an embedding model ends up invisible or, worse,
  // offered as a chat model.
  const isEmbedding =
    args.entryType === 'embedding' ||
    args.outputModalities.includes('embedding') ||
    args.outputModalities.includes('embeddings');
  const emitsText =
    args.outputModalities.includes('text') || args.entryType === 'language';
  const noSignal =
    args.outputModalities.length === 0 && args.entryType === undefined;
  if (isEmbedding) {
    tags.push('embedding');
  } else if (emitsText || noSignal) {
    tags.push('chat');
  }
  if (args.supportsVision) tags.push('vision');
  if (generatesImages) tags.push(IMAGE_GENERATION_TAG);
  return tags;
}

/**
 * Whether a model id names an image generator the way vendors name them:
 * the last part of the id has `image` as a word (`gemini-3.1-flash-image`,
 * `gpt-image-2`, `grok-2-image`, `qwen-image`) or `imagen`, Google's image
 * family — unless the image is what the model takes rather than makes
 * (`image-to-video`, while `text-to-image` and `image-to-image` draw), or
 * the id names an embedding or a captioning model as well
 * (`amazon.titan-embed-image-v1`, `blip-image-captioning-large`).
 */
function namesImageGenerator(id: string): boolean {
  const words = (id.slice(id.lastIndexOf('/') + 1) || id)
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  if (
    words.some((word) => word.startsWith('embed') || word.startsWith('caption'))
  ) {
    return false;
  }
  return words.some(
    (word, index) =>
      (word === 'image' || word === 'imagen') &&
      (words[index + 1] !== 'to' || words[index - 1] === 'to'),
  );
}

export interface NormalizedCatalog {
  entries: ModelCatalogEntry[];
  /** Listing entries skipped for a missing id/context window or a shape the
   * catalog schema rejected. Callers surface the count; the entries never
   * reach model selection. */
  droppedCount: number;
}

/** What Tale's own catalogs say about a model, by id — the facts a listing
 * that names the model without describing it leaves out. */
export type KnownModel = Pick<
  ModelCatalogEntry,
  'tags' | 'supportsTools' | 'supportsVision' | 'reasoning' | 'maxOutputTokens'
> &
  Partial<Pick<ModelCatalogEntry, 'contextWindow'>>;

export interface NormalizeCatalogOptions {
  /**
   * The context window for a BARE entry — one the listing describes by id
   * alone, with no window at all. That is what `/v1/models` looks like on
   * api.openai.com and on most OpenAI-compatible servers (DashScope,
   * DeepSeek, Ollama): `id`, `object`, `created`, `owned_by`. It is assumed
   * only for a model Tale does not know: one {@link knownModel} knows has
   * its own window. Without this option such an entry is dropped, which is
   * right for a catalog that always publishes the window (OpenRouter) and
   * wrong for a custom provider's own listing, whose every model would
   * vanish. It is offered for such a listing only, and also lets an
   * undescribed entry read as tool-capable (see {@link normalizeCatalogModel}).
   */
  readonly defaultContextWindow?: number;
  /**
   * What Tale knows about a model the listing names without describing it
   * (see {@link normalizeCatalogModel}): a gateway lists the vendor models it
   * routes by id, window and price only. Only facts of the MODEL are taken —
   * whether it sees images, takes tools, whether its reasoning effort can be
   * set, and how long a reply it gives (asked for any chat row without a
   * usable limit) — never how one vendor's wire spells them (a reasoning-off value,
   * a Responses-only tool API): a gateway translates the wire its own way.
   * The direct chat call still reads those vendor facts to ask a gateway's
   * own Responses API for such a model, since a gateway's translation back
   * into Chat Completions can lose a tool call's arguments
   * (`backend/core/chat/gateway_wire.ts`).
   */
  readonly knownModel?: (id: string) => KnownModel | undefined;
  /**
   * The vector width Tale's shipped catalogs curate for the embedding model a
   * listing names by this id, or `undefined` when they curate none for it.
   * Asked only for an entry that is an embedding model here, whether the
   * listing says so or Tale's catalogs do (see {@link normalizeCatalogModel}).
   * Only the width is taken, never whether a catalog recommends the model:
   * that is a choice about the catalog's own provider.
   */
  readonly embeddingWidth?: (id: string) => number | undefined;
}

/**
 * Normalize one raw listing entry for `provider`. Returns `null` when the
 * entry lacks a usable id or the context its declared model kind requires.
 */
export function normalizeCatalogModel(
  raw: unknown,
  provider: string,
  options: NormalizeCatalogOptions = {},
): ModelCatalogEntry | null {
  const m = asRecord(raw);
  if (!m || typeof m.id !== 'string' || m.id.length === 0) return null;

  const architecture = asRecord(m.architecture);
  const modalities = asRecord(m.modalities);
  const inputModalities = [
    ...asStringArray(architecture?.input_modalities),
    ...asStringArray(modalities?.input),
  ];
  const outputModalities = [
    ...asStringArray(architecture?.output_modalities),
    ...asStringArray(modalities?.output),
  ];
  // A media GENERATOR (Lyria music, image/video models) — often listed with
  // image input, text among its outputs, and a 0 token price (billing is per
  // artifact), so without this fact it reads as a free vision chat model.
  const outputsMedia = ['audio', 'image', 'video'].some((modality) =>
    outputModalities.includes(modality),
  );
  const entryType = typeof m.type === 'string' ? m.type : undefined;
  // Audio input with text output also describes multimodal chat. Only an
  // explicit STT type or exclusively transcription output declares ASR.
  const isTranscription =
    !outputsMedia &&
    entryType !== 'embedding' &&
    !outputModalities.some(
      (modality) => modality === 'embedding' || modality === 'embeddings',
    ) &&
    (entryType === 'transcription' ||
      (outputModalities.length > 0 &&
        outputModalities.every((modality) => modality === 'transcription')));
  const absentTokenWindow = [m.context_length, m.context_window].every(
    (value) => value === undefined || value === 0 || value === '0',
  );
  // `max_model_len` is what a model server was told to serve the model with,
  // often less than the vendor gives it, so it is a published window too.
  const publishedWindow =
    positiveInt(m.context_length) ??
    positiveInt(m.context_window) ??
    positiveInt(m.max_model_len);
  // A bare entry: the listing names the model and nothing about its window.
  // With a default on offer, the window Tale's catalogs know for the model
  // stands in for the one the server did not publish, and the default for a
  // model they do not know; without one the entry is unusable and dropped.
  const bareEntry =
    !isTranscription &&
    publishedWindow === undefined &&
    absentTokenWindow &&
    options.defaultContextWindow !== undefined;
  // An image generator that writes no text reads a prompt and nothing else,
  // so a listing may publish no window for it (OpenRouter lists Seedream 5.0
  // with 0): kept with 0, like transcription, instead of being dropped.
  const drawsOnly =
    outputModalities.includes('image') &&
    !outputModalities.includes('text') &&
    entryType !== 'language';
  const contextWindow =
    publishedWindow ??
    (isTranscription && absentTokenWindow
      ? 0
      : bareEntry
        ? (positiveInt(options.knownModel?.(m.id)?.contextWindow) ??
          options.defaultContextWindow)
        : drawsOnly && absentTokenWindow
          ? 0
          : undefined);
  if (contextWindow === undefined) return null;

  // An UNDESCRIBED entry: no type, no modalities, no parameters — the listing
  // names the model and says nothing about what it is or takes. A server's
  // bare `/v1/models` row looks like this, and so does a gateway's row for a
  // vendor model it routes (Bifrost publishes a window and a price only).
  // In a custom provider's listing such an entry reads as tool-capable, the
  // same neutral assumption an allowlist entry carries (a server that refuses
  // tools fails loudly on the wire, never silently), and as unable to see
  // images (unknown must read as "cannot", so images reach it as text). Where
  // Tale's own catalogs know the model, their facts replace both assumptions
  // — and a model they know is not a chat model (an embedding, speech or
  // image model) is not offered as one. One they know as an embedding model
  // is offered as that: the embeddings call it serves is the same on every
  // OpenAI-compatible endpoint, and the width of each vector it answers is
  // checked. One they know as an image generator is offered as that too, and
  // so is a model they do not know whose id names one (see the module doc):
  // the image call asks the endpoint's images API, and its chat completions
  // where that API refuses (`backend/core/lib/providers/image_generation.ts`),
  // so it takes no fact about the endpoint that the row does not carry. Such
  // a generator sees images only where Tale's catalogs say it does. A speech
  // model is offered as nothing, since using one takes facts about the
  // endpoint's own speech API that its row does not carry.
  const undescribed =
    entryType === undefined &&
    architecture === null &&
    modalities === null &&
    m.supported_parameters === undefined;
  const customListing = options.defaultContextWindow !== undefined;
  const known = undescribed ? options.knownModel?.(m.id) : undefined;
  const knownNotChat = known !== undefined && !known.tags.includes('chat');
  const knownEmbedding = knownNotChat && known.tags.includes('embedding');
  const imageGenerator =
    known !== undefined
      ? knownNotChat && known.tags.includes(IMAGE_GENERATION_TAG)
      : undescribed && customListing && namesImageGenerator(m.id);
  const notChat = knownNotChat || imageGenerator;

  const supportsVision =
    !isTranscription &&
    (imageGenerator
      ? known?.supportsVision === true
      : !knownNotChat &&
        (inputModalities.includes('image') || known?.supportsVision === true));

  const supportedParameters = asStringArray(m.supported_parameters);
  const supportsTools =
    !isTranscription &&
    !notChat &&
    (supportedParameters.includes('tools') ||
      supportedParameters.includes('tool_choice') ||
      (undescribed && (known?.supportsTools ?? customListing)));
  // Whether that is a fact or an assumption: a listing that publishes the
  // model's parameters says which it takes, and Tale's own catalogs say it for
  // a model they know. Anything else (a custom server's window without
  // parameters) has not said, and must not cost the model its place in chat.
  const toolSupportStated =
    Array.isArray(m.supported_parameters) || known !== undefined;
  const reportsReasoning =
    !isTranscription &&
    !notChat &&
    (supportedParameters.includes('reasoning') ||
      supportedParameters.includes('reasoning_effort') ||
      supportedParameters.includes('include_reasoning') ||
      // Effort is spelled on every wire; a thinking-token budget is not.
      known?.reasoning?.knob === 'effort');

  const topProvider = asRecord(m.top_provider);
  const rawMaxOutput =
    positiveInt(m.max_output_tokens) ??
    positiveInt(m.max_tokens) ??
    positiveInt(topProvider?.max_completion_tokens);
  // Some catalogs report a "max completion" equal to (or above) the full
  // context window; sending that as max output makes every non-trivial
  // request fail (input + output > context), so treat it as unreported.
  const publishedMaxOutput =
    !isTranscription &&
    rawMaxOutput !== undefined &&
    rawMaxOutput < contextWindow
      ? rawMaxOutput
      : undefined;
  // A chat model the listing gives no usable limit takes the one Tale's
  // catalogs know, however much else the row says about it: without it a
  // reply is capped at the fallback (`lib/chat/effort.ts`).
  const knownMaxOutput =
    publishedMaxOutput === undefined && !isTranscription && !notChat
      ? (known ?? options.knownModel?.(m.id))
      : undefined;
  // The listed window may be smaller than the one the shipped limit was
  // written for; a limit that does not fit it would fail requests.
  const maxOutputTokens =
    publishedMaxOutput ??
    (knownMaxOutput?.tags.includes('chat') &&
    knownMaxOutput.maxOutputTokens !== undefined
      ? knownMaxOutput.maxOutputTokens < contextWindow
        ? knownMaxOutput.maxOutputTokens
        : Math.floor(contextWindow / 2)
      : undefined);

  const pricing = isTranscription ? undefined : readTokenPricing(m.pricing);
  const centsPerAudioMinute = isTranscription
    ? transcriptionCentsPerAudioMinute(asRecord(m.pricing))
    : undefined;

  const tags = imageGenerator
    ? [...(supportsVision ? ['vision'] : []), IMAGE_GENERATION_TAG]
    : knownNotChat
      ? knownEmbedding
        ? ['embedding']
        : []
      : deriveTags({
          inputModalities,
          outputModalities,
          entryType,
          supportsVision,
          isTranscription,
        });
  // The width a shipped catalog curates for this very model — asked only of
  // an entry that is an embedding model here (see the module doc).
  const embeddingWidth = tags.includes('embedding')
    ? options.embeddingWidth?.(m.id)
    : undefined;

  const candidate: ModelCatalogEntry = {
    id: m.id,
    provider,
    tags,
    supportsTools,
    ...(toolSupportStated && { toolSupportStated: true }),
    supportsVision,
    ...((outputsMedia || imageGenerator) && { outputsMedia: true }),
    // The named-level knob, whatever the family — see the module doc.
    ...(reportsReasoning && { reasoning: { knob: 'effort' as const } }),
    contextWindow,
    ...(maxOutputTokens !== undefined && { maxOutputTokens }),
    ...(centsPerAudioMinute !== undefined && {
      transcription: { centsPerAudioMinute },
    }),
    ...(embeddingWidth !== undefined && {
      embedding: { dimensions: embeddingWidth },
    }),
    ...(pricing !== undefined && { pricing }),
  };
  const parsed = modelCatalogEntrySchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

/**
 * Normalize a whole listing payload (`{ data: [...] }` or a bare array) for
 * `provider`. Ids are deduplicated first-wins so a duplicated listing row
 * cannot produce two catalog entries.
 */
export function normalizeCatalogPayload(
  payload: unknown,
  provider: string,
  options: NormalizeCatalogOptions = {},
): NormalizedCatalog {
  const root = asRecord(payload);
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray(root?.data)
      ? root.data
      : [];
  const entries: ModelCatalogEntry[] = [];
  const seen = new Set<string>();
  let droppedCount = 0;
  for (const raw of list) {
    const entry = normalizeCatalogModel(raw, provider, options);
    if (entry === null) {
      droppedCount += 1;
      continue;
    }
    if (seen.has(entry.id)) {
      droppedCount += 1;
      continue;
    }
    seen.add(entry.id);
    entries.push(entry);
  }
  return { entries, droppedCount };
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
    ? value
    : undefined;
}

/**
 * The image facts one entry of OpenRouter's image model listing
 * (`/api/v1/images/models`) publishes, or `null` when it names no model. Its
 * `supported_parameters` maps each request parameter to a descriptor —
 * `{type: 'enum', values}`, `{type: 'range', min, max}` or
 * `{type: 'boolean'}`. Only the facts the image wire acts on are read, and a
 * fact the entry leaves out stays unknown rather than read as "unsupported":
 * the listing omits parameters some models still take (Meta's Muse Image
 * lists none and draws every aspect ratio asked of it).
 */
export function readImageGenerationFacts(
  raw: unknown,
): { id: string; facts: ModelCatalogImageGeneration } | null {
  const m = asRecord(raw);
  if (!m || typeof m.id !== 'string' || m.id.length === 0) return null;
  const parameters = asRecord(m.supported_parameters);
  // Each fact stands on its own: one out of the bounds the schema knows is
  // left unknown, and never takes the others with it — the formats that
  // mark a vector model, say, whatever its list of shapes looks like.
  const shape = modelCatalogImageGenerationSchema.shape;
  const facts: ModelCatalogImageGeneration = {};
  const ratios = asRecord(parameters?.aspect_ratio);
  if (ratios?.type === 'enum') {
    const read = shape.aspectRatios.safeParse([
      ...new Set(
        asStringArray(ratios.values).filter((value) =>
          IMAGE_ASPECT_RATIO_PATTERN.test(value),
        ),
      ),
    ]);
    if (read.success && read.data !== undefined) facts.aspectRatios = read.data;
  }
  const references = asRecord(parameters?.input_references);
  if (references?.type === 'range') {
    const min = nonNegativeInt(references.min) ?? 0;
    const max = nonNegativeInt(references.max);
    const read = shape.referenceImages.safeParse(
      max === undefined ? { min } : { min, max },
    );
    if (read.success && read.data !== undefined) {
      facts.referenceImages = read.data;
    }
  }
  const formats = asRecord(parameters?.output_format);
  if (formats?.type === 'enum') {
    const read = shape.outputFormats.safeParse([
      ...new Set(
        asStringArray(formats.values)
          .map((value) => value.trim().toLowerCase())
          .filter((value) => value !== ''),
      ),
    ]);
    if (read.success && read.data !== undefined) {
      facts.outputFormats = read.data;
    }
  }
  return { id: m.id, facts };
}

/** Every model's image facts in one OpenRouter image model listing
 * (`{ data: [...] }`), keyed by model id; the first entry of an id decides
 * it, and a model that publishes none is left out. */
export function readImageGenerationFactsListing(
  payload: unknown,
): Map<string, ModelCatalogImageGeneration> {
  const root = asRecord(payload);
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray(root?.data)
      ? root.data
      : [];
  const facts = new Map<string, ModelCatalogImageGeneration>();
  const seen = new Set<string>();
  for (const raw of list) {
    const read = readImageGenerationFacts(raw);
    if (read === null || seen.has(read.id)) continue;
    seen.add(read.id);
    if (Object.keys(read.facts).length === 0) continue;
    facts.set(read.id, read.facts);
  }
  return facts;
}
